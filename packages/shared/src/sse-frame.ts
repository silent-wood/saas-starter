/**
 * SSE 线格式契约（前后端共享）：`event: <name>\ndata: <json>\n\n`。
 *
 * 帧的「切分 + 拆行」与「组帧」各只有一个实现，供五处消费方共用：
 * web 侧 sse.ts（ai/ask 一次性流）与 events.ts（长连接 + 重连）、
 * api 侧 sse-hub（广播组帧）、ai.controller（流式应答组帧）、
 * events e2e（持流断言解析）。消费策略（结束语义 / 重连 / 回调去向）
 * 属各调用方自身逻辑，不在此抽象——重复的只是纯函数层。
 *
 * 语义约定（与 19 实施时各处实现逐字节一致）：
 * - 帧边界是空行 `\n\n`（调用方负责切分，本模块只处理单帧原文）；
 * - `event:` 与 `data:` 前缀行取值后 trim，其余行（注释 / id / retry）忽略；
 * - 一帧多 data 行按 `\n` 拼接；无 data 行的帧（纯注释帧）返回 null；
 * - event 行缺省时按 SSE 规范取默认事件名 `message`。
 */

export interface SseFrame {
  event: string;
  data: string;
}

/** 逐行解析一帧的 event/data；无 data 行的帧返回 null */
export function parseSseFrame(raw: string): SseFrame | null {
  let event = 'message';
  const dataLines: string[] = [];
  for (const line of raw.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
  }
  if (dataLines.length === 0) return null;
  return { event, data: dataLines.join('\n') };
}

/** 组一帧线格式：event + data 两行一帧，空行结束；data 由调用方给任意可 JSON 化的值 */
export function serializeSseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}
