/**
 * 知识库文档预览 Modal（17 方案）。
 *
 * 取流复用 fileApi.downloadBlob（local=鉴权实例含 401 刷新 / cos=预签名裸 fetch，
 * 双模式统一返回 Blob），零后端改动。pdf 用 blob URL 塞 iframe——不能直接 iframe
 * ticket.url：iframe 无法带 Authorization 头，local 模式必 401；且本地流式端点
 * Content-Disposition: attachment 会触发下载而非渲染。blob: URL 的行为由 MIME 决定，
 * 两头都绕开。txt/md 取 blob.text() 纯文本展示（17 决策 2：不引 markdown 渲染库，
 * 预览定位是摄入质量排查，纯文本保留标记本身）。
 *
 * 取流走 useQuery（enabled 随 open），不在 effect 手写 loading（web 取数约定）。
 * blob URL 生命周期：effect cleanup 在 url 变化 / open 翻转 / 卸载三个时机 revoke；
 * queryFn 每次执行都新建 URL，重开必重新取流，不存在「缓存里的 URL 已被 revoke」
 * 被复用的问题（重开瞬间 iframe 短暂空白属预期，新流到位即恢复）。
 */

import { fileApi } from '@/shared/api/file';
import type { AiDocument } from '@saas/shared';
import { useQuery } from '@tanstack/react-query';
import { Alert, App, Button, Modal, Result, Spin, Tag } from 'antd';
import { mimeToFileType, TYPE_LABELS } from './file-type';
import { useEffect, type ReactNode } from 'react';
import { errorText } from '@/shared/api/errorText';

/** 纯文本渲染上线：分片上传的knowledge 文档可超 MAX_FILE_SIZE,必须截断 */
export const TEXT_RENDER_LIMIT = 1024 * 1024;

/**预览内容：pdf = blob URL (iframe 消费)；text = 截断后的纯文本 */
type PreviewContent =
  { kind: 'pdf'; url: string } | { kind: 'text'; text: string; truncated: boolean };

interface DocumentPreviewModelProps {
  /** 预览目标：null: 关闭态 */
  doc: AiDocument | null;
  open: boolean;
  onClose: () => void;
}

/** 状态 Tag （与列表同语义） */
function StatusTag({ status }: { status: AiDocument['status'] }) {
  if (status === 'processing') return <Tag color="processing">摄入中</Tag>;
  if (status === 'failed') return <Tag color="error">失败</Tag>;
  return <Tag color="success">已就绪</Tag>;
}

export default function DocumentPreviewModal({ doc, open, onClose }: DocumentPreviewModelProps) {
  const { message } = App.useApp();

  const query = useQuery({
    queryKey: ['ai-doc-preview', 'doc?.fileId'],
    enabled: open && doc !== null,
    queryFn: async (): Promise<PreviewContent> => {
      const current = doc;
      if (!current) throw new Error('预览未指定文档');
      const blob = await fileApi.downloadBlob(current.fileId);
      if (mimeToFileType(current.mimeType) === 'pdf') {
        return { kind: 'pdf', url: URL.createObjectURL(blob) };
      }
      const full = await blob.text();
      return {
        kind: 'text',
        text: full.length > TEXT_RENDER_LIMIT ? full.slice(0, TEXT_RENDER_LIMIT) : full,
        truncated: full.length > TEXT_RENDER_LIMIT,
      };
    },
  });

  // blob URL 生命周期：deps 任一变化先跑上一次 cleanup（revoke 旧 url），
  // 关闭 / 换文档 / 卸载 三个世纪全覆盖；open = false 时本层不再注册 cleanup
  const pdfUrl = query.data?.kind === 'pdf' ? query.data.url : null;
  useEffect(() => {
    if (!open) return;
    return () => {
      // 如果之前有通过URL.createObjectURL创建的临时对象URL，这里需要释放掉
      if (pdfUrl) URL.revokeObjectURL(pdfUrl);
    };
  }, [pdfUrl, open]);

  /** 下载都低：重走取链路出发浏览器保存，失败经 messge 提示 */
  const downloadFallback = async () => {
    if (!doc) return;
    try {
      const blob = await fileApi.downloadBlob(doc.fileId);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = doc.fileName;
      a.click();
      URL.revokeObjectURL(url);
      message.success('开始下载');
    } catch (err) {
      message.error(errorText(err));
    }
  };

  let body: ReactNode;
  if (query.isPending) {
    body = (
      <div className="flex h-[60vh] flex-col items-center justify-center gap-3">
        <Spin size="large" />
        <span className="textinnk-3">正在加载预览……</span>
      </div>
    );
  } else if (query.isError) {
    body = (
      <Result
        status="warning"
        title="预览加载失败"
        subTitle={errorText(query.error)}
        extra={[
          <Button key="retry" onClick={() => void query.refetch()}>
            重试
          </Button>,
          <Button key="download" type="primary" onClick={() => downloadFallback()}>
            下载到本地
          </Button>,
        ]}
      />
    );
  } else if (query.data?.kind === 'pdf') {
    body = (
      <iframe
        title={`预览 ${doc?.fileName ?? ''}`}
        src={query.data.url}
        className="h-[70vh] w-full rounded-md border border-line"
      />
    );
  } else if (query.data) {
    body = (
      <div className="flex h-[70vh] flex-col gap-2 overflow-y-auto">
        {query.data.truncated && <Alert showIcon type="warning" message="文件过大，仅展示前 1MB" />}
        <pre className="whitespace-pre-wrap break-all font-mono text-sm text-ink-2">
          {query.data.text}
        </pre>
      </div>
    );
  }

  const typeCode = mimeToFileType(doc?.mimeType);

  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={null}
      width={800}
      title={
        doc ? (
          <span className="flex items-center gap-2">
            <span className="truncate">{doc.fileName}</span>
            <Tag>{typeCode ? TYPE_LABELS[typeCode] : '未知'}</Tag>
            <StatusTag status={doc.status} />
          </span>
        ) : (
          '预览'
        )
      }
    >
      {body}
    </Modal>
  );
}
