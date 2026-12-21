/**
 * SSE 帧解析（14 D-03：POST /ai/ask 的 fetch 流消费）。
 *
 * 网络层不保证一帧一个 chunk：半帧（一帧被两个 chunk 劈开）由内部 buffer 兜住，
 * 这是 web 单测的重点场景。后端线格式见 ai.controller.ts 的 serializeSse：
 * `event: <name>\ndata: <json>\n\n`
 */
export interface SseFrame {
  event: string;
  data: string;
}

/** 逐行解析一帧的 event/data；无 data 行的帧（注释/心跳）返回 null */
function parseFrame(raw: string): SseFrame | null {
  let event = 'message';
  const dataLines: string[] = [];
  for (const line of raw.split('\n')) {
    if (line.startsWith('event:')) {
      event = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trim());
    }
    // 其余行（帧内空行不会出现——帧已被 \n\n 切开）直接忽略
  }
  if (dataLines.length === 0) return null;
  return { event, data: dataLines.join('\n') };
}

/**
 * 把响应体流解析为 SSE 帧并逐帧回调；流结束（done）后 resolve。
 *
 * 消费循环三步：read 取字节 → decode 成字符串追加进 buffer（`stream: true` 保留
 * 多字节字符跨 chunk 的半截状态）→ 循环切 `\n\n` 直到没有完整帧，剩余半帧留给
 * 下一次。注意切片必须从 idx+2 开始跳过分隔符本身，否则半帧会无限重复。
 */
export async function consumeSse(
  body: ReadableStream,
  onFrame: (frame: SseFrame) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    // 阻塞式读下一段字节：fetch 流没有「读满 N 字节」的拉取语义，
    // 每次返回多少取决于网络分片，帧边界完全靠下面的 buffer 自行还原
    const { done, value } = await reader.read();
    if (done) break;
    // stream: true：多字节字符（中文 3 字节）被 chunk 劈开时保留半截状态，
    // 直接 decode 会产出乱码字符
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    // 一次 chunk 可能带多帧：循环切到没有完整帧为止，剩余半帧留给下一次
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      // idx 之前是完整帧原文（event + data 行），交给 parseFrame 拆行
      const frame = parseFrame(buffer.slice(0, idx));
      // 从分隔符之后继续：idx+2 跳过 '\n\n' 本身，写 slice(0,2) 会死循环
      buffer = buffer.slice(idx + 2);
      if (frame) onFrame(frame);
    }
  }
}
