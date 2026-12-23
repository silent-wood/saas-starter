/**
 * 文本切分（14 方案 §3：段落 + 标题边界，800 字/片）。
 *
 * 三级策略：① markdown 标题行是天然语义边界，按它先切；② 块内按空行拆段、
 * 预算内聚合；③ 单段仍超长按句读硬切（尽量在句号后断，不腰斩句子）。
 * 纯函数无 IO，单测直接覆盖边界。
 */

export const CHUNK_MAX_CHARS = 800;

/** 单片预算内的硬切：优先在句读处断（搜索窗 60%~100%），找不到才按 max 硬切 */
function hardSlice(text: string, max: number): string[] {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = -1;
    for (let i = max; i >= Math.floor(max * 0.6); i--) {
      if ('。！？；.?;'.includes(rest[i - 1] ?? '')) {
        cut = i;
        break;
      }
    }
    if (cut <= 0) cut = max;
    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut);
  }
  if (rest.trim()) pieces.push(rest.trim());
  return pieces;
}

export function chunkText(raw: string, max: number = CHUNK_MAX_CHARS): string[] {
  const text = raw.replace(/\r\n/g, '\n').trim();
  if (!text) return [];
  // ① 一级切分：标题行（# 开头）作为块起点，前瞻切分保留分隔符
  const blocks = text.split(/(?=^#{1,6}\s)/m);
  const chunks: string[] = [];
  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    if (trimmed.length <= max) {
      chunks.push(trimmed);
      continue;
    }
    // ② 二级切分：按空行拆段、预算内聚合；单段超长走 ③ 硬切
    let buf = '';
    for (const para of trimmed.split(/\n{2,}/)) {
      const p = para.trim();
      if (!p) continue;
      if (p.length > max) {
        if (buf) {
          chunks.push(buf);
          buf = '';
        }
        chunks.push(...hardSlice(p, max));
        continue;
      }
      if (buf && buf.length + 2 + p.length > max) {
        chunks.push(buf);
        buf = p;
      } else {
        buf = buf ? `${buf}\n\n${p}` : p;
      }
    }
    if (buf) chunks.push(buf);
  }
  return chunks;
}
