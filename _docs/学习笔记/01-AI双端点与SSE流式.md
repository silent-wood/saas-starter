# 学习笔记 01 · AI 双端点接入与 SSE 流式

> 对应 M4 知识库问答（方案 14/15）。关联决策：D-02 双端点解耦、D-03 SSE 选型、D-05 队列降级、D-06 pgvector 检索、D-08 失败回退。
> 关联代码：`apps/api/src/modules/ai/`（ai-llm.service / ai.service / ingest / quota）、`apps/web/src/shared/api/`（ai.ts / sse.ts）。

---

## 一、DeepSeek vs SiliconFlow：模型公司与推理平台

### 1. 一句话定位

- **DeepSeek = 模型公司（造模型的）**：模型实验室，自研 DeepSeek-V3 系列（API 名 `deepseek-chat`），自己提供推理服务 `api.deepseek.com`。只做对话/推理类模型。
- **SiliconFlow = 推理平台（卖算力的）**：Model-as-a-Service 聚合商，自己不训练主流大模型，把开源模型托管起来统一卖 API（BAAI/bge-m3、Qwen、DeepSeek 开源版等），类 OpenRouter。

### 2. 共同点（能配合的前提）

两家都实现 **OpenAI 兼容协议**（`/chat/completions`、`/embeddings`）→ 代码里同一套请求形状，只换 `BASE_URL` 和 `MODEL`。

### 3. 项目为什么两家各取所长

- chat 要生成质量 → **DeepSeek 官方端点**
- 检索要向量化 → **bge-m3 只在 SiliconFlow 有**（DeepSeek 平台不提供 embedding 能力；bge-m3 是智源 BAAI 的开源 embedding 模型，输出 1024 维）

### 4. 代码里的体现（三处）

| 位置 | 内容 |
|---|---|
| `.env` 六键 | `LLM_BASE_URL`（deepseek）+ `LLM_MODEL`（deepseek-chat）管生成；`EMBEDDING_BASE_URL`（siliconflow）+ `EMBEDDING_MODEL`（BAAI/bge-m3）管向量化。前缀区分供应商 |
| `ai-llm.service.ts` | `this.llm` / `this.embedding` 两个独立 `OpenAiLikeConfig`；`chatReady` / `embedReady` **互不绑定**——只配 embedding 也能摄入（回答走模板），只配 chat 也能问答（检索退化词面） |
| 调用点分离 | `embed()` → `/embeddings`（摄入切片 + 提问前向量化）；`streamAnswer()` → `/chat/completions`（拿到检索片段后流式生成） |

### 5. 注意点（踩过的坑）

- **同一份数据不能混用真向量 / devMode 伪向量**：FNV-1a 伪向量（`fakeEmbedding`）与真实向量不在同一空间，切模式前必须清 `AiChunk` 存量，否则检索结果全错且**不报错**。
- **OpenAI 协议的 `data` 数组不保证有序**：embed 响应必须按 `index` 排序归位，否则向量与切片错位（同样不报错）。
- 鉴权头是 `Bearer`（RFC 6750），拼成 `Bear` 直接 401。

---

## 二、类似 SiliconFlow 的平台盘点

### 国内（2026-12 检索）

| 平台 | 定位 | 适合 |
|---|---|---|
| **阿里云百炼** | 大厂生态型，模型货架最全（200+，含 DeepSeek/GLM/Kimi） | 深度使用阿里云生态的企业 |
| **火山引擎方舟** | 豆包系列 + Coding Plan，工程化强 | AI 编程团队、字节生态 |
| **百度千帆** | 文心一体化 + 微调部署 | 中文 NLP / 政企 |
| **腾讯云 TI / TokenHub** | 微信生态集成 / 全品类 + 3D 生成 | 小程序、腾讯云存量客户 |
| **七牛云** | 多模态 + 存储 CDN 一体 | 图片视频处理重的业务 |
| **优刻得 AstraFlow** | 企业治理型（预算熔断、Key 级计费） | 规模化、强合规团队 |

### 国际

| 平台 | 特点 |
|---|---|
| **OpenRouter** | 聚合端点最多、统一 OpenAI 格式、按量付费；海外主体国内直连有延迟 |
| **Together AI** | 开源模型托管，性能调优好 |
| **Fireworks AI** | 推理速度快，函数调用优化 |
| **Groq** | LPU 极低延迟（token 飞速） |
| **DeepInfra / Replicate** | 按量便宜 / 模型多样易部署 |
| **Hugging Face Inference** | 与模型仓库一体 |

### 选型口诀

> 大厂生态看绑定，独立聚合看中立；成本敏感看免费档，企业治理看计费与合规。
> 本项目选 SiliconFlow 的原因：**bge-m3 免费档 + OpenAI 兼容 + 中立聚合**，个人开发成本 ≈ 0。

---

## 三、流式传输与 SSE

### 1. 流式传输是什么

- **非流式**：服务器把响应全部生成完再一次性返回。LLM 生成 800 字要 20~40 秒，用户白等。
- **流式**：生成一个 token 立刻推一个，HTTP 连接保持打开，响应体像持续注水的管子。首字延迟从几十秒降到 1~2 秒，前端呈现「打字机」效果。

### 2. SSE（Server-Sent Events）

基于 HTTP 的**单向**服务器推送：`Content-Type: text/event-stream`，连接不关，服务器往响应体持续写文本。帧格式：

```
event: <事件类型>\n
data: <JSON 载荷>\n
\n            ← 空行 = 帧边界
```

本项目自定义四种事件（`AiStreamEvent` 判别联合，shared 契约）：

| 事件 | 时机 | 前端动作 |
|---|---|---|
| `citation` | 检索完成、生成开始前 | 渲染引用卡片骨架 |
| `delta` | 每个 token 增量 | 追加文本（打字机） |
| `done` | 回答完成 | 收尾 + 展示余量（usage 随帧下发，省一次 GET） |
| `error` | 失败终帧（AC-4） | 按 code 提示 |

### 3. 两段式时序（D-03 关键纪律）

1. **SSE 头打开前**：预扣配额——超限此时还能抛普通 403 JSON 走统一错误信封，前端按 `QUOTA_EXCEEDED_AI` 弹升级引导
2. **SSE 头打开后**：HTTP 状态码已 201 落定，业务失败一律走 `error` 帧，不再抛异常

### 4. 为什么 POST + fetch 而不是 EventSource

浏览器原生 `EventSource` **只支持 GET、不能自定义请求头** → JWT 体系带不了 `Authorization` → 不可用。所以：
- 前端：裸 `fetch`（`ai.ts` askStream）拿到 `res.body`（ReadableStream）自己解析帧（`sse.ts`）
- 后端：`@Res()` 直写 Express 响应（`ai.controller` ask），绕开 Nest 信封（同 download 模式）

### 5. 半帧缓冲（网络层 ≠ 帧层）

网络 chunk 与帧边界不对齐：一帧可能被 TCP 劈成两半。消费循环 = 字节攒进 buffer → 循环切 `\n\n` → 剩余半帧留到下一次。注意三点：
- `decode(value, { stream: true })`：多字节字符（中文 3 字节）跨 chunk 时保留半截状态，否则乱码
- 切片必须 `slice(idx + 2)` 跳过分隔符，写 `slice(0, 2)` 会无限重复解析同一半帧
- `streamAnswer` 解析 DeepSeek 的 SSE 是同款逻辑，多一个 `[DONE]` 终止哨兵

### 6. SSE vs WebSocket

| | SSE | WebSocket |
|---|---|---|
| 协议 | 纯 HTTP，代理/CDN 天然兼容 | 独立协议，需 Upgrade 握手 |
| 方向 | 服务器 → 客户端单向 | 双向 |
| 断线重连 | 浏览器自动（EventSource） | 自己实现 |
| 适用 | 请求-推送形态（LLM 问答） | 聊天室、协同编辑 |

LLM 问答 = 「一次请求 + 一段单向推送」，SSE 不是妥协，是恰到好处。

### 7. 一个精妙的视角

NestJS 在中间做的是 **SSE 翻译器**：`streamAnswer` 消费 DeepSeek 上游的 SSE（拆出 `delta.content`），`ask` 生产下游的 SSE（重新包装 citation/delta/done 信封写给前端）。同一种协议，两个方向，同一个文件链路。

---

## 四、一次提问的全链路（8 步 + 1 条失败分支）

### 前端侧（① ⑧）

**① 发起请求**：页面提交问题 → `askStream(input, onEvent, signal)`（`ai.ts`）。动态 import auth store 取**调用时刻**最新的 token/tenantId，裸 `fetch` 发 `POST /api/v1/ai/ask`，手拼 `Bearer` + `X-Tenant-Id`（拦截器够不着，手动同源），透传 AbortController 的 signal 供取消。

**⑧ 逐帧渲染**：`res.body`（字节流）交给 `consumeSse`（`sse.ts`）——循环 `reader.read()` 攒 buffer，`decode(value, { stream: true })` 防中文劈半，按 `\n\n` 切帧、半帧留到下一轮。逐帧回调页面：`citation` → 引用卡片，`delta` → 追加文字（打字机），`done` → 收尾 + 余量，`error` → 失败提示。

### 后端侧（②~⑦，ai.controller + ai.service）

| 步 | 内容 | 关键点 |
|---|---|---|
| ② | 限流 + 预扣配额 | `@Throttle` 10/min；`reserveOrThrow` 条件 UPDATE 原子预扣。**必须在开流前**——超限还能走 403 JSON 统一信封；头一开就只剩帧一种表达 |
| ③ | 会话 + 占位消息 | 开 SSE 头后进 `ask()`：`findFirst(conversationId + userId)` 校验归属（防越权/信息泄露，没传则新建，标题取问题前 100 字）；落 user 行（succeeded）+ assistant **空内容 streaming 占位行**（先拿 `assistantId`，崩溃也能精确定位置 failed） |
| ④ | 问题向量化 | `embed([question])` → SiliconFlow bge-m3，1024 维 |
| ⑤ | pgvector 检索 | `$queryRaw`：`ORDER BY embedding <=> ${literal}::vector LIMIT topK`（绕过租户扩展，`tenant_id` 写死 SQL）；`score = 1 - distance`，滤 `< 0.15` 弱相关（防编造）→ **立刻 emit `citation` 帧**（生成开始前用户先看到来源） |
| ⑥ | 流式生成 | system prompt（只依据资料）+ excerpts + 问题 → DeepSeek `stream:true`；`streamAnswer` AsyncGenerator 解析上游帧取 `delta.content`，遇 `[DONE]` 哨兵结束；主循环每 delta：`answer +=` 累积 + emit `delta` 帧。chatReady=false 走模板回答，同样推 delta |
| ⑦ | 收尾回写 | assistant 占位行 update 为 `{content, status:'succeeded', citations}`；emit `done`（带 `getUsage()` 最新用量）；`finally { res.end() }` 关流 |

### 失败分支（catch 块，对应 D-08）

任一步抛错（检索失败 / 上游 5xx / DB 异常）：

1. `quota.refund(tenantId)` 回退预扣——`used > 0` 条件 decrement，天然幂等（失败不白扣）
2. assistant 占位行置 `failed`（update 本身失败也吞掉，不掩盖原始错误）
3. emit `error` 终帧——前端拿到结构化错误而非连接中断

### 三个值得记住的点

1. **时序纪律**：预扣在开流前、失败回退在 catch 里——顺序错了，超限就变成半截 SSE，体验和错误处理都崩
2. **占位消息模式**：先落空行拿 id，是为了流式过程崩溃也能精确定位那一条消息置 failed，不留孤儿流
3. **两级 SSE**：DeepSeek → NestJS 是消费上游 SSE（`streamAnswer`），NestJS → 前端是生产下游 SSE（`serializeSse`）——后端本质是帧格式翻译器，把 OpenAI 的 `delta.content` 重新包上 citation/delta/done 信封

---

## 五、从零到接入（第 1~6 步）

> 从零把 AI 双端点接通的全过程：准备（密钥 / 接线 / 数据库）→ 冒烟 → 验收 → 排障。
> 额度与赠送政策基于 2026-12 检索，平台活动随时调整，以注册当时页面实际展示为准。
> 每步末尾附「📌 知识点」提示块；全文着重点（必须吃透）以 ⭐ 标出，汇总见第 6 步末尾。

![六步总览](assets/00-roadmap.svg)

### 第 1 步：密钥准备（注册 → 免费额度 → 拿 key）

![密钥准备全景](assets/01-keys.svg)

#### 1. 全景：两个账号、两把 key、互不通用

| | DeepSeek | SiliconFlow |
|---|---|---|
| 注册入口 | platform.deepseek.com | cloud.siliconflow.cn |
| key 里的角色 | `LLM_API_KEY`（chat 生成） | `EMBEDDING_API_KEY`（向量化） |
| 免费额度形态 | 新用户一次性赠金 | 赠金 + 永久免费模型档 |
| 实名认证 | 充值前置 | **调免费模型的硬前置** |

容易混淆的点：DeepSeek 有两套入口——网页聊天（chat.deepseek.com，免费但与 API 无关）和开放平台（platform.deepseek.com，本文目标）。网页端聊得再多，也不消耗 API 账户余额；反过来 API 余额也用不到网页版。

#### 2. DeepSeek：注册 → 实名 → 建 key → 充值

1. **注册**：platform.deepseek.com，支持手机号 / 邮箱 / 微信扫码。微信扫码会沿用微信的实名信息，省去单独认证。
2. **实名认证（强制）**：个人认证上传身份证，通常几分钟通过。不实名就无法充值——赠金虽可直接调用，但额度用完即断供。
3. **建 key**：左侧「API Keys」（platform.deepseek.com/api_keys）→ 创建 → 生成 `sk-` 开头密钥。**只在创建弹窗完整显示一次**，关闭即永久不可见，立即复制存入密码管理器。丢了只能删除重建，所有用到它的地方同步改。
4. **额度**：新用户注册送一次性赠金（第三方口径 500 万 tokens / 30 天有效或 ¥10 档，以实际发放为准）。赠金与充值余额并存时**优先扣赠金**。
5. **充值**：预付费模式，余额为零调用直接报错（402 类）。支付宝 / 微信扫码，即时到账；余额不过期。个人项目充 ¥10~20 就能调很久，建议顺手设余额预警。余额可调 `/user/balance` 接口查询（区分充值余额与赠金余额）。

#### 3. SiliconFlow：注册 → 实名 → 建 key

1. **注册**：cloud.siliconflow.cn（国内手机号 / 邮箱 / GitHub / Google）。海外无 +86 手机号走国际站 cloud.siliconflow.com——**两站的 key 不互通**，`.cn` 的 key 打 `.com` 端点（或反过来）直接 401。
2. **实名认证（硬前置）**：与 DeepSeek「只卡充值」不同，SiliconFlow **免费模型必须实名后才能调用**，否则 403。bge-m3 是免费模型，所以实名是本项目 embedding 链路的必经步骤。认证通常即时通过。
3. **额度**：2025-11 起赠金从「余额」改为**代金券**形式（不可提现）：注册赠约 ¥14（≈2000 万 tokens），实名后再领一笔代金券（2026 口径约 ¥16、180 天有效）。代金券只能试付费模型——**本项目核心依赖的不是它**，而是永久免费模型档（见下）。
4. **永久免费模型档**：≤9B 的开源模型与部分 embedding / reranker / OCR / ASR 模型费用恒为 0、不扣任何余额（限流为固定 RPM/TPM 档）。**bge-m3 在这一档**——这就是「个人开发 embedding 成本 ≈ 0」的真正来源，赠金耗尽也不影响摄入与检索。
5. **建 key**：左侧「API 密钥」（cloud.siliconflow.cn/account/ak）→ 新建 → `sk-` 开头，同样**仅显示一次**。

#### 4. 两家的坑（注册阶段就该知道的）

- **bge-m3 免费，`Pro/BAAI/bge-m3` 收费**（¥0.07/M tokens，且仅充值余额支付）。带 `Pro/` 前缀的是同名付费版——模型 ID 抄错一个前缀就开始烧钱。本项目用 `BAAI/bge-m3`。
- **一把 key 只对应一个用途**：泄漏了删哪把、用量归谁一目了然。
- **key 当密码管**：不进代码仓库（本项目落 `apps/api/.env`，`.env*` 不入库）、不进聊天窗口、不进客户端代码。泄漏后立即在平台删除重建。

#### 5. 落到 env：六键对照（`.env.example` AI 段）

```
# DeepSeek 三键（chat）
LLM_API_KEY="sk-..."                              # platform.deepseek.com
LLM_BASE_URL="https://api.deepseek.com/v1"
LLM_MODEL="deepseek-chat"

# SiliconFlow 三键（embedding）
EMBEDDING_API_KEY="sk-..."                        # cloud.siliconflow.cn
EMBEDDING_BASE_URL="https://api.siliconflow.cn/v1"
EMBEDDING_MODEL="BAAI/bge-m3"                     # 1024 维，对应方案 S-02 的 ALTER
```

两个抄写纪律：**base_url 都带 `/v1`**（OpenAI 兼容路径，漏了会 404）；**模型名照抄平台「模型广场」的完整 ID**——SiliconFlow 带命名空间前缀（`BAAI/`），DeepSeek 用平台文档给的调用名。六键填齐即第 1 步完成；键怎么被代码消费、降级怎么判定，见第 2 步。

> **📌 知识点 · 前置层（服务与账号）**：模型公司 vs 聚合平台的分野（双端点架构 D-02 的选型依据）· **OpenAI 兼容协议——换供应商 = 换 BASE_URL 和 MODEL** · 计费三形态：预付费余额 / 赠金代金券 / 永久免费档（bge-m3 在免费档，决定项目成本结构）· 实名合规（两家卡的位置不同）· key 生命周期（仅显示一次、一把一用途、泄漏即删重建）。

### 第 2 步：env 接线与 devMode 判定

![env 接线与降级判定](assets/02-env-wiring.svg)

**加载规则**（`load-env.ts`，唯一入口）：`NODE_ENV=production` 只读 `.env.production`，其余只读 `.env`，两份文件互不兜底；`override: false` 使容器 / 平台 Secrets 注入的真实环境变量始终优先于文件值。

**判定逻辑**（`ai-llm.service.ts` 构造器）：`chatReady = Boolean(LLM_API_KEY)`、`embedReady = Boolean(EMBEDDING_API_KEY)`——两个布尔互不绑定，构成 2×2 降级矩阵：

| chatReady | embedReady | 实际形态 |
|---|---|---|
| ✓ | ✓ | 全真调：SSE 流式 + bge-m3 语义检索 |
| ✓ | ✗ | 回答真调，检索走 FNV-1a 伪向量（词面相似） |
| ✗ | ✓ | 摄入真向量，回答走 `templateAnswer` 拼 excerpts（仍记 succeeded） |
| ✗ | ✗ | 全 devMode——零 key 也能跑通「摄入 → 检索 → 回答 → 计量」全链路 |

**自证**：`pnpm --filter @saas/api dev` 能启动即 env 校验通过；key 未配时启动日志打出两条 `[AI 降级]` warn——看到它，说明接线生效且降级路径已就位。

**纪律**（S-03）：AI 键名三处同步——`env.schema`（zod 校验）/ `configuration.ts`（ConfigService 映射）/ `.env.example`（清单）。漏一处要么启动即挂，要么 `config.get` 静默读空串。另两个可调参数：`AI_RETRIEVAL_TOP_K`（默认 5）、`SIM_THRESHOLD = 0.15`（devMode 宽松值，真调后可上调 0.3+）。

> **📌 知识点 · 地基层（配置）**：12-factor env——配置与代码分离、`.env` 不入库、zod fail fast（宁启动即挂不带错值上线）· **接口形状不变的优雅降级**（伪向量与真向量同形状，缺 key 不崩、调用方无感——本项目最值得学的工程模式）。

### 第 3 步：数据库前置

![数据库前置](assets/03-db-prereq.svg)

**pgvector 不用手动开**：init 迁移第一行就是 `CREATE EXTENSION IF NOT EXISTS vector`——AI 域模型预先写进 schema，就是为了让首个 migration 把扩展一并装上。跑 `prisma migrate deploy` 即可。

**三张新表 + embedding 列**：迁移 `20261216043500_m4_ai_domain` 一次建 5 张表（ai_documents / ai_chunks / ai_conversations / ai_messages / usage_monthly）。`ai_chunks.embedding` **建表即 `vector(1024)`**——方案曾预埋 1536（OpenAI 口径），因 bge-m3 输出 1024 维由 S-02 决定改维；本库在 baseline 修复时直接建成 1024，原计划的手写 ALTER 未再需要（过程留档见 14-实施步骤 §2）。

**两个迁移层纪律**：
- **ivfflat 别和 migrate dev 对抗**：schema 外手补的索引会被 migrate dev 的 diff 自动 DROP（实际产物 `20261216044428`）。演示量级（数百 chunk）顺序扫描够用；生产用 `migrate deploy`（不做 diff 回收）后手工重建。
- **换 embedding 模型 = 三处同步**：`EMBED_DIMS`（ai-llm.service）+ schema 的 `vector(N)` + 新迁移，漏一处真调写库即报 `expected 1024 dimensions, got xxx`。embedding 是 Unsupported 列，Prisma 写不进去，落库走 `$executeRaw ... ::vector` 参数化 UPDATE。

**自证**：`pnpm --filter @saas/api exec prisma migrate status` 全部 applied；或查库确认 `ai_chunks.embedding` 类型为 `vector(1024)`。

> **📌 知识点 · 地基层（向量存储）**：维度语义（向量维度 = 模型属性，换模型必改维）· 余弦距离 `<=>` ⇄ 相似度换算 `1 - distance` · **Prisma Unsupported 列走 `$executeRaw ::vector`** · migrate dev 的 diff 回收行为（schema 外的东西留不住）· 嵌入的检索是语义相似，词面过滤只是 devMode 权宜。

### 第 4 步：curl 冒烟验 key

![curl 冒烟](assets/04-curl-smoke.svg)

「先 curl 后接线」的纪律：key 的问题（抄错、空格、未实名、余额为零）全部在**进业务代码之前**用两条 curl 排除掉——之后业务链路报错时，可以笃定问题在代码而不在 key。

```bash
# 验 chat（DeepSeek）：期待 200，choices[0].message.content 有字
curl https://api.deepseek.com/v1/chat/completions \
  -H "Authorization: Bearer $LLM_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek-chat","messages":[{"role":"user","content":"冒烟"}]}'

# 验 embedding（SiliconFlow）：期待 200，data[0].embedding 长度 === 1024
curl https://api.siliconflow.cn/v1/embeddings \
  -H "Authorization: Bearer $EMBEDDING_API_KEY" \
  -d '{"model":"BAAI/bge-m3","input":["冒烟测试"]}'
```

错误码速查：**401** key 抄错 / 首尾空格 / `Bearer` 拼成 `Bear` / `.cn` 与 `.com` key 混用；**403** SiliconFlow 未实名（免费模型硬前置）；**404** base_url 漏 `/v1` 或模型名不是完整 ID；**402** DeepSeek 余额为零；**429** 免费档限流（等一分钟重试，不是 key 坏了）。两把 key 都通过，才把值填进 `apps/api/.env`。

### 第 5 步：两次验收点——「接入成功」的可观察定义

![两次验收](assets/05-acceptance.svg)

**验收一 · 首次摄入**。上传后 `ai_documents` 先落 `processing`，任务进 ai-ingest 队列；未配 `REDIS_URL` 时队列整体降级，管线**在上传接口内同步执行**（D-05），接口返回即终态；配了 REDIS_URL 则由 Worker 异步消费，前端列表轮询状态。终态只有两个：`ready`（带 `chunkCount = N`）或 `failed`（带可读 `errorMessage`，扫描件抽不出文本也是这条路径）。肉眼验真向量：

```sql
SELECT count(*), count(embedding) FROM "ai_chunks" WHERE "document_id" = '…';
-- 两值相等 = 每个切片都带上了向量
SELECT vector_dims(embedding) FROM "ai_chunks" LIMIT 1;  -- 期待 1024
```

**验收二 · 首次问答**。把「接入成功」定义成帧序列而非感觉：**`citation` 帧先到且带来源** = embed + pgvector 检索真通；**`delta` 帧打字机** = DeepSeek 真调 + SSE 链路真通；**`done` 帧带 usage** = 预扣计量落库（`usage_monthly.used` +1）。devMode 也有各自的「成功形态」：模板回答（无 chat key）、词面检索（无 embed key）——流程完整即算验收通过，只是质量降级。帧顺序 `citation → delta → done` 固定不变；开流后的失败只有 `error` 帧，按 code 提示。

> **📌 知识点 · 链路层（第 4~5 步，理论详见 §三 / §四）**：Bearer 鉴权（RFC 6750）与状态码语义（401 鉴权坏 / 403 无资格 / 404 路径或模型名 / 402 余额 / 429 限流）· **⭐ SSE 半帧缓冲三要素**（攒 buffer → 切 `\n\n` → `slice(idx+2)`；网络层 ≠ 帧层）· 摄入管线五步（抽文本 → 切分 → 向量化 → 落库 → 回填状态）· 队列异步与降级同步共用同一管线函数（D-05）· **验收思维：成功 = 状态机 + 帧序列 + 计量落库，而非「感觉通了」**。

### 第 6 步：排障实录（接入过程真实踩的坑）

![排障实录](assets/06-troubleshooting.svg)

按「症状 → 根因 → 修法」归档，全部来自 M4 施工当日实录（2026-12-18）：

1. **`pdfParse is not a function`**：pdf-parse v2 删了 v1 的默认函数导出，改命名导出 `PDFParse` 类。修法：`createRequire` 取类引用，实例化（`data` 传 buffer）→ `getText()` → `finally destroy()`（destroy 释放 pdf.js worker 线程，漏了每次摄入泄漏一个）。
2. **摄入成功但列表 / 会话侧栏空白**：`renderItem` 箭头函数块体漏 `return`，每项渲染 undefined。同款坑连踩三处（documents 列表、conversations 列表），全改表达式体。属于「后端没错、前端白屏」类，先查渲染函数再怀疑接口。
3. **上传 / 删除后列表不刷新**：`queryKey` 手误 `'aii-documents'`，与 invalidate 的 `'ai-documents'` 对不上，失效错对象。修法：统一 key 并加注释——queryKey 与 invalidate 必须成对检查。
4. **Neon 连接挂起报 P1001**：免费档自动休眠，冷启动首连易挂。控制台访问一次预热或直接重试，不是连接串错了。
5. **切真 key 后检索结果全错且不报错**：devMode 伪向量与真实向量不在同一空间，存量混用所致。切模式前清 `AiChunk` 存量重新摄入——最阴险的一类，靠验收一的 SQL（`count(embedding)` 与创建时间对照）才能发现。
6. **`.md` 上传必 422**：浏览器对 `.md` 给空 mimeType，前端不按扩展名推断就直接被类型白名单拦下，且只在用户手上复现。

> **📌 知识点 · 方法层（排障素养）**：症状 → 根因 → 修法的归档习惯 · **先 curl 后接线**（隔离 key 问题与代码问题，接入类工作通用纪律）· 警惕「不报错但结果错」的语义型 bug · 依赖升级先读 changelog（pdf-parse v1→v2 默认导出被删）。
>
> **⭐ 全文着重点（三个必须吃透，时间有限只背这三个）**
> ① **SSE 半帧缓冲**（§三-5）：网络层 ≠ 帧层，`stream: true` + 攒 buffer + `slice(idx+2)`——漏了不报错，只是中文变乱码；
> ② **降级矩阵**（第 2 步）：chatReady / embedReady 互不绑定，接口形状不变是优雅降级的核心；
> ③ **向量空间一致性**（§一-5 + 本步坑 5）：伪向量与真向量混库检索全错且不报错——切模式必须清存量，靠验收 SQL 才能发现。

---

## 六、自测题（复习用）

1. DeepSeek 和 SiliconFlow 的本质区别？为什么 RAG 项目要接两家？
2. `chatReady` / `embedReady` 各自缺 key 时，链路各自怎么表现？（提示：D-02 降级互不绑定）
3. 预扣配额为什么必须在 SSE 头打开之前？头打开后失败怎么通知前端？
4. `EventSource` 为什么不可用？裸 fetch 要手动补哪些请求头？
5. 半帧缓冲的三要素？（buffer / 切 \n\n / slice(idx+2)）漏了 decode 的 `stream: true` 会怎样？
6. embed 响应为什么必须按 `index` 排序？错了会怎样？
7. `used: { lt: limit }` 写进 UPDATE 的 WHERE 解决什么并发问题？
8. `score = 1 - distance` 在转换什么语义？SIM_THRESHOLD 过滤防的是什么？

### 参考答案

先自己答，答不上再对照。每题末尾标注了对应的代码/方案锚点。

**1. 本质区别？为什么要接两家？**
DeepSeek 是模型公司（自研 DeepSeek-V3 系列，只做对话/推理模型）；SiliconFlow 是推理聚合平台（自己不训主流模型，托管开源模型统一卖 API）。接两家是因为能力互补：chat 要生成质量 → DeepSeek 官方端点；检索要向量化 → bge-m3 只在 SiliconFlow 有，DeepSeek 平台根本不提供 embedding。能配合的前提是两家都实现了 OpenAI 兼容协议。（§一；`ai-llm.service.ts` 两个 `OpenAiLikeConfig`）

**2. 两个 Ready 缺 key 时各自怎么表现？**
互不绑定，独立降级（D-02）：
- `embedReady=false`（缺 EMBEDDING_API_KEY）：摄入走 FNV-1a 伪向量也能建索引；提问检索在伪向量空间里词面相似度排序，结果可能不准但流程完整。
- `chatReady=false`（缺 LLM_API_KEY）：检索正常（若 embed 配了真 key），回答走 `templateAnswer` 模板拼接 excerpts，状态仍记 succeeded。
最差情况（都没配）也能跑通全链路——这正是 devMode 设计的目的：额度/流程联调不依赖任何外部 key。（`ai-llm.service.ts` / `ai.service.ts`）

**3. 预扣为什么在开流前？开流后失败怎么通知？**
开流前 HTTP 状态码还没落定，超限可以抛普通 403 + JSON 统一错误信封，前端按 `QUOTA_EXCEEDED_AI` code 弹升级引导——这是错误表达最丰富的窗口。SSE 头一旦发出（`flushHeaders`），201 已落定、响应体已承诺为 event-stream，只能用帧表达：`error` 终帧（AC-4）。（§三-3、§四-②）

**4. EventSource 为什么不可用？fetch 要补哪些头？**
EventSource 只支持 GET、不能自定义请求头 → JWT 体系带不了 `Authorization` → 直接不可用。裸 fetch 要手动补与 `client.ts` 拦截器同源的两件：`Authorization: Bearer <token>`、`X-Tenant-Id`，外加 `Content-Type: application/json`。（§三-4；`ai.ts` askStream）

**5. 半帧缓冲三要素 + 漏 stream:true 的后果？**
三要素：① 字节攒进 buffer 不急着切；② 循环切 `\n\n`（一次 chunk 可能带多帧）；③ 剩余半帧 `slice(idx + 2)` 留到下一轮。漏了 `decode(value, { stream: true })`：中文是 3 字节 UTF-8，跨 chunk 的多字节字符会被各截一半，`decode` 默认把残缺字节替换成乱码 U+FFFD——帧本身没坏，**载荷里的中文坏了**，且不报错。（§三-5；`sse.ts`）

**6. embed 响应为什么按 index 排序？错了会怎样？**
OpenAI 协议不保证 `data` 数组顺序与输入顺序一致（并行处理批次时顺序可能打乱），只有 `data[i].index` 标明它对应第几个输入。不排序就归位 → 向量与切片错位 → 存进库的向量和 content 对不上 → 检索结果完全错误，**且全程不报错**——属于最阴险的一类 bug。（§一-5；`ai-llm.service.ts` embed）

**7. `lt: limit` 写进 WHERE 解决什么并发问题？**
check-then-update 的竞态：如果先 `SELECT used` 判断再 UPDATE，两个并发请求都读到 `used = limit - 1`，都通过检查，各 +1 → 超卖。把 `used < limit` 写进 UPDATE 的 WHERE，让「检查 + 扣减」成为数据库端一次原子操作——并发下只有一个事务能命中该行（`count === 1`），另一个命中 0 行即视为超限。（§四-②；`quota.service.ts` reserve）

**8. `score = 1 - distance` 转换什么？阈值防什么？**
pgvector 的 `<=>` 是**余弦距离**（0 = 完全同向，2 = 完全反向），而业务语义要的是**相似度**（越大越好），`1 - distance` 就是这层换算。SIM_THRESHOLD = 0.15 过滤弱相关 chunk：低于阈值的片段与问题几乎无关，喂给模型只会诱导它对着无关资料硬编——过滤是「宁缺勿滥」防编造的一部分，配合 system prompt「资料不足时明确说明」。（§四-⑤；`ai.service.ts` ask）

---

*创建：2026-12-18 · 来源：M4 施工 + 排障实录 · 平台盘点与额度政策基于 2026-12 检索 · 修订：2026-12-21 第五章扩为「从零到接入」六步（配图 assets/00~06），各步末尾补「📌 知识点」提示块，⭐ 标出全文三个着重点，自测题顺延为第六章*
