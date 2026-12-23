/**
 * SSE 帧格式契约测试（shared sse-frame 纯函数 + consumeSse 消费循环）。
 *
 * parseSseFrame / serializeSseFrame 是五处消费方（web sse.ts、web events.ts、
 * api sse-hub、api ai.controller、events e2e）共用的唯一实现，这里的行为
 * 断言对所有端同时生效；半帧劈开与多帧 chunk 是网络分片下最容易翻车的场景。
 */
import { describe, expect, it, vi } from 'vitest';
import { parseSseFrame, serializeSseFrame } from '@saas/shared';
import { consumeSse } from './sse';

describe('parseSseFrame', () => {
  it('标准帧：event + data 两行', () => {
    expect(parseSseFrame('event: notification\ndata: {"id":"n1"}')).toEqual({
      event: 'notification',
      data: '{"id":"n1"}',
    });
  });

  it('无 event 行 → 默认 message', () => {
    expect(parseSseFrame('data: 1')).toEqual({ event: 'message', data: '1' });
  });

  it('一帧多 data 行按 \\n 拼接（SSE 规范的多行文本语义）', () => {
    expect(parseSseFrame('event: x\ndata: a\ndata: b')).toEqual({ event: 'x', data: 'a\nb' });
  });

  it('无 data 行的帧（纯注释/心跳占位）返回 null', () => {
    expect(parseSseFrame('event: x')).toBeNull();
    expect(parseSseFrame(': comment')).toBeNull();
    expect(parseSseFrame('')).toBeNull();
  });

  it('注释行 / id 行 / retry 行被忽略，不影响 event/data', () => {
    const frame = parseSseFrame(': keep-alive\nid: 42\nretry: 3000\nevent: x\ndata: 1');
    expect(frame).toEqual({ event: 'x', data: '1' });
  });

  it('取值两侧空白被 trim', () => {
    expect(parseSseFrame('event:  x \ndata:  1 ')).toEqual({ event: 'x', data: '1' });
  });
});

describe('serializeSseFrame', () => {
  it('组帧格式：event + data 两行 + 空行结束，data 走 JSON.stringify', () => {
    expect(serializeSseFrame('notification', { id: 'n1' })).toBe(
      'event: notification\ndata: {"id":"n1"}\n\n',
    );
  });

  it('与 parseSseFrame 往返一致（组帧端 api / 解析端 web 的契约闭环）', () => {
    const payload = { type: 'resources.changed', payload: { action: 'create', resourceId: 'r1' } };
    expect(parseSseFrame(serializeSseFrame('resources.changed', payload))).toEqual({
      event: 'resources.changed',
      data: JSON.stringify(payload),
    });
  });
});

describe('consumeSse 消费循环', () => {
  /** 构造 fetch 风格的 ReadableStream：按给定 chunk 序列逐段吐出 */
  function streamOf(chunks: string[]): ReadableStream {
    const encoder = new TextEncoder();
    let i = 0;
    return new ReadableStream({
      pull(controller) {
        if (i < chunks.length) controller.enqueue(encoder.encode(chunks[i++]));
        else controller.close();
      },
    });
  }

  it('半帧劈开：一帧被两个 chunk 从中间切开仍能解析', async () => {
    const frames: unknown[] = [];
    await consumeSse(streamOf(['event: notification\nda', 'ta: {"id":1}\n\n']), (f) =>
      frames.push(f),
    );
    expect(frames).toEqual([{ event: 'notification', data: '{"id":1}' }]);
  });

  it('一个 chunk 带多帧 + 结尾残留半帧', async () => {
    const frames: unknown[] = [];
    await consumeSse(
      streamOf(['event: a\ndata: 1\n\nevent: b\ndata: 2\n\nevent: c\nda', 'ta: 3\n\n']),
      (f) => frames.push(f),
    );
    expect(frames).toEqual([
      { event: 'a', data: '1' },
      { event: 'b', data: '2' },
      { event: 'c', data: '3' },
    ]);
  });

  it('无 data 行的帧被跳过，不触发回调', async () => {
    const onFrame = vi.fn();
    await consumeSse(streamOf(['event: x\n\n: comment\n\ndata: 1\n\n']), onFrame);
    expect(onFrame).toHaveBeenCalledTimes(1);
    expect(onFrame).toHaveBeenCalledWith({ event: 'message', data: '1' });
  });
});
