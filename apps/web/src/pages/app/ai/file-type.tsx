/**
 * 知识库文件类型码的展示层映射（17 步骤 1 提取）：knowledge.tsx 与 preview.tsx
 * 共用的单一来源。枚举值只取 shared FILE_TYPES，展示文案属前端职责，不进 shared。
 */

import { FileMarkdownOutlined, FilePdfOutlined, FileTextOutlined } from '@ant-design/icons';
import { FILE_TYPE_MIME_MAP, FILE_TYPES, type AiFileType } from '@saas/shared';
import type { ReactElement } from 'react';

/** 类型码 -> 中文标签 */
export const TYPE_LABELS: Record<AiFileType, string> = {
  pdf: 'PDF',
  md: 'Markdown',
  txt: '文本',
};

/** 类型码 -> 图标 */
export const TYPE_ICONS: Record<AiFileType, ReactElement> = {
  pdf: <FilePdfOutlined />,
  md: <FileMarkdownOutlined />,
  txt: <FileTextOutlined />,
};

/** 列头筛选选项：value 取 shared 枚举码，发请求时原样传 fileType */
export const TYPE_FILTERS = FILE_TYPES.map((t) => ({ text: TYPE_LABELS[t], value: t }));

/** mimeType -> 类型码(FILE_TYPE_MIME_MAP 反查)；未映射类型返回 null，展示 - */
export function mimeToFileType(mime: string | null | undefined): AiFileType | null {
  if (!mime) return null;
  const hit = (Object.entries(FILE_TYPE_MIME_MAP) as [AiFileType, string[]][]).find(([, mimes]) =>
    mimes.includes(mime),
  );

  return hit?.[0] ?? null;
}
