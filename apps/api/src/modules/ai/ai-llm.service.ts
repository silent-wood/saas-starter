import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/** 单词 embeddiing 批量上限 （SiliconFlow 单请求上限远大于此，保守取 16）*/
const EMBED_BATCH = 16;
/** 余弦相似度下限（D-06）：低于它的片段视为不相关，不进引用 */
export const SIM_THRESHOLD = 0.15;
/** bge-m3 输出维度（migration 已把列改到 1024，14 §8-2） */
export const EMBED_DIMS = 1024;

/**
 * devMode 伪向量（D-02）：FNV-1a 词哈希撒到固定维度再归一化。
 * 词面相同的文本得到相同向量，余弦相似度 ≈ 词重合度——是「词面相似」而非
 * 语义相似（14 §8-4 明示口径）。纯确定性、无网络依赖，本地可演示全链路。
 */
export function fakeEmbedding(text: string, dims = EMBED_DIMS): number[] {
  const vec = new Array<number>(dims).fill(0);
  // 分词：按 Unicode 字母/数字切，中文整词连续不切分——词面相同的 query/chunk
  // 会命中同一批 bucket，这正是伪向量能「词面相似」的来源
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const token of tokens) {
    // FNV-1a 逐字符哈希：确定性（同词恒同桶）、零依赖；>>> 0 把符号位转无符号
    let h = 2166136261;
    for (let i = 0; i < token.length; i++) {
      h ^= token.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    // 哈希对 dims 取模 = 撒到固定维度的某个桶，词频累加——TF 加权的裸向量
    vec[(h >>> 0) % dims] += 1;
  }
  // L2 归一化：让余弦相似度只看方向（词面重合比例），不受文本长度影响
  const norm = Math.hypot(...vec) || 1;
  return vec.map((v) => v / norm);
}

interface OpenAiLikeConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
}

/**
 * LLM / embedding 双端点服务（D-02）。chatReady / embedReady 互相独立——
 * 只配 embedding 也能摄入，chat 走模板回答；反之只配 chat 则检索退化为词面。
 */
@Injectable()
export class AiLlmService {
  private readonly logger: Logger = new Logger(AiLlmService.name);

  /** chat 能力是否真调 (key缺失 = devMode模板回答) */
  readonly chatReady: boolean;
  /** embedding能力是否真调 （key 缺失 = 伪向量） */
  readonly embedReady: boolean;
  /** 检索条数（AI_RETRIEVAL_TOP_K） */
  readonly retrievalTopK: number;

  private readonly llm: OpenAiLikeConfig;
  private readonly embedding: OpenAiLikeConfig;

  constructor(config: ConfigService) {
    this.llm = {
      apiKey: config.get<string>('ai.llm.apiKey') ?? '',
      baseUrl: config.get<string>('ai.llm.baseUrl') ?? 'https://api.deepseek.com/v1',
      model: config.get<string>('ai.llm.model') ?? 'deepseek-chat',
    };
    this.embedding = {
      apiKey: config.get<string>('ai.embedding.apiKey') ?? '',
      baseUrl: config.get<string>('ai.embedding.baseUrl') ?? 'https://api.siliconflow.cn/v1',
      model: config.get<string>('ai.embedding.model') ?? 'BAAI/bge-m3',
    };
    this.chatReady = Boolean(this.llm.apiKey);
    this.embedReady = Boolean(this.embedding.apiKey);
    this.retrievalTopK = config.get<number>('ai.retrievalTopK') ?? 5;
    if (!this.chatReady) this.logger.warn('[AI 降级] LLM_API_KEY 缺失，chat 走 devMode 模板回答');
    if (!this.embedReady) this.logger.warn('[AI 降级] EMBEDDING_API_KEY 缺失，embedding 走伪向');
  }

  /** 向量化：真调OpenAI 兼容 /embeddings; devMode 伪向量 */
  async embed(texts: string[]): Promise<number[][]> {
    // 未配 key：同步伪向量，接口形状与真调完全一致（调用方无感降级）
    if (!this.embedReady) return texts.map((t) => fakeEmbedding(t));
    const out: number[][] = [];
    // 按 EMBED_BATCH 分批：文档切片动辄上百条，一次全发既可能超服务端
    // 单请求上限，失败也是整批重来；16 一批失败半径最小
    for (let i = 0; i < texts.length; i += EMBED_BATCH) {
      const batch = texts.slice(i, i + EMBED_BATCH);
      const res = await fetch(`${this.embedding.baseUrl}/embeddings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // 注意是 Bearer（RFC 6750），拼错成 Bear 服务端直接 401
          Authorization: `Bearer ${this.embedding.apiKey}`,
        },
        body: JSON.stringify({ model: this.embedding.model, input: batch }),
      });
      if (!res.ok) {
        // 带上响应体前 200 字：SiliconFlow 的限流/鉴权错误信息都在 body 里
        throw new Error(`embedding HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      }
      const body = (await res.json()) as { data: Array<{ embedding: number[]; index: number }> };
      // OpenAI 兼容协议不保证 data 数组有序：必须按 index 归位，
      // 否则向量与切片错位，检索结果完全不可信且不报错
      for (const d of [...body.data].sort((a, b) => a.index - b.index)) {
        out.push(d.embedding);
      }
    }
    return out;
  }

  /**
   * 流式问答：真调 /chat/completions（stream: true），逐 delta 产出；
   * devMode 直接 return（模板回答由调用方用 citations 生成，见 templateAnswer）。
   * 解析 OpenAI 的 SSE（data: {...} / data: [DONE]），半帧缓冲兜底。
   */
  async *streamAnswer(question: string, contextBlocks: string[]): AsyncGenerator<string> {
    // devMode：generator 直接 return = 立即 done、零产出——调用方凭 answer
    // 为空走模板回答分支，这里不负责生成模板内容
    if (!this.chatReady) return;
    const res = await fetch(`${this.llm.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // 注意是 Bearer（RFC 6750），拼错成 Bear 服务端直接 401
        Authorization: `Bearer ${this.llm.apiKey}`,
      },
      body: JSON.stringify({
        model: this.llm.model,
        // stream: true = SSE 增量返回；不传则等全文生成完一次性返回，
        // 打字机效果就没了
        stream: true,
        messages: [
          // system 定角色 + 防幻觉约束：只准依据资料、不足要明说——
          // RAG 场景的第一道防线，比后置过滤便宜得多
          {
            role: 'system',
            content: '你是租户知识库助手，只依据提供的资料回答。资料不足时明确说明，不要编造。',
          },
          // 资料 + 问题拼成单条 user 消息：上下文用 \n--\n 分隔片段边界，
          // 模型能感知「这是多段独立资料」而不是一篇连续文章
          {
            role: 'user',
            content: `资料：\n${contextBlocks.join('\n--\n')}\n\n问题：${question}`,
          },
        ],
      }),
    });
    if (!res.ok || !res.body) {
      const detail = (await res.text().catch(() => '')).slice(0, 200);
      throw new Error(`chat HTTP ${res.status}: ${detail}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      // stream: true：多字节字符（中文 3 字节）被 chunk 劈开时保留半截状态，
      // 直接 decode 会产出乱码字符
      buffer += decoder.decode(value, { stream: true });
      // split('\n\n') 切完整帧；pop() 把最后一段（无空行结尾 = 半帧）留回 buffer
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        // OpenAI 的 SSE 帧只关心 data 行（无 event 字段），role/收尾帧没有 data 就跳过
        const dataLine = frame.split('\n').find((l) => l.startsWith('data:'));
        if (!dataLine) continue;
        const payload = dataLine.slice(5).trim();
        // [DONE] 是 OpenAI 流的终止哨兵：收到即结束整个 generator
        if (payload === '[DONE]') return;
        const json = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: string } }> };
        // 增量文本在 choices[0].delta.content；role 帧 / 空增量帧 content 缺省，跳过
        const text = json.choices?.[0]?.delta?.content;
        if (text) yield text;
      }
    }
  }

  /** devMode 模板回答（D-02）：拼引用片段成固定格式；记 succeeded（14 §8-4） */
  templateAnswer(question: string, excerpts: string[]): string {
    if (excerpts.length === 0) {
      return `（devMode 演示回答）知识库中没有与「${question}」相关的片段。可上传相关文档，或配置 LLM_API_KEY 启用真实问答。`;
    }
    return [
      `（devMode 演示回答）针对「${question}」，从知识库检索到 ${excerpts.length} 个相关片段：`,
      '',
      ...excerpts.map((e, i) => `${i + 1}. ${e.slice(0, 200)}`),
      '',
      '配置 LLM_API_KEY 后将改由大模型生成正式回答。',
    ].join('\n');
  }
}
