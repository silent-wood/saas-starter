/**
 * 资源附件面板（实施步骤第 12 步，v1.2 对齐资源详情设计稿）
 *
 * 两处复用：详情页（variant="card"，设计稿形态）/ 弹窗（默认 plain，无卡片外壳）。
 * 数据单一来源是 ['resource', resourceId] 查询（详情接口返回 attachments），
 * 上传/删除成功后 invalidate 该 key——详情页与弹窗共享缓存、自动同步，
 * 本组件不持有列表状态。
 *
 * 权限语义与后端对齐：上传是所有登录成员；删除仅 owner/admin（canDelete）。
 * 上传即生效：presign(attachment + resourceId) 在 create 事务里已写归属，
 * confirm 后立即可见，不受弹窗「取消」影响——这是后端有意的设计。
 *
 * 设计稿前瞻项（§12.0 决策表）暂不实现：向量化状态列（原「>10MB 分片」前瞻项
 * 已随 10 号方案落地——>256KB 走分片，上限仍 1MB）。表格结构留了扩展位，后续加列即可。
 */

import { errorText } from '@/shared/api/errorText';
import { fileApi, isUploadCanceled, uploadFile, uploadFileMultipart } from '@/shared/api/file';
import { resourceApi } from '@/shared/api/resource';
import { InboxOutlined } from '@ant-design/icons';
import { ATTACHMENT_MIMES, MAX_FILE_SIZE, MULTIPART_THRESHOLD, type FileMeta } from '@saas/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Button, Card, Progress, Space, Table, Upload } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import dayjs from 'dayjs';
import { useState } from 'react';

interface ResourceAttachmentsProps {
  resourceId: string;
  /** owner/admin 才显示删除按钮（与 DELETE /files/:id 的 @Roles 对齐） */
  canDelete?: boolean;
  /** 详情页传 'card'：带「附件 (N)」标题与卡片外壳；弹窗内用默认 plain */
  variant?: 'plain' | 'card';
}

interface UploadTask {
  uid: string;
  name: string;
  percent: number;
  controller: AbortController;
}

/** B/KB/MB/GB */
function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

export function ResourceAttachments({
  resourceId,
  canDelete = false,
  variant = 'plain',
}: ResourceAttachmentsProps) {
  const { message, modal } = App.useApp();
  const queryClient = useQueryClient();

  // 与详情页共用同一 queryKey（'resource' + id）：这里 invalidate，那边自动刷新
  const { data } = useQuery({
    queryKey: ['resource', resourceId],
    queryFn: () => resourceApi.detail(resourceId),
  });
  const attachments = data?.attachments ?? [];

  const [tasks, setTasks] = useState<UploadTask[]>([]);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['resource', resourceId] });

  const startUpload = async (file: File) => {
    // 前端预校验与契约同源：超限/类型不对直接红字，不发任何请求
    if (file.size > MAX_FILE_SIZE) {
      message.error(`「${file.name}」超过 1MB 上限`);
      return;
    }
    if (!(ATTACHMENT_MIMES as readonly string[]).includes(file.type)) {
      message.error(`「${file.name}」类型不支持`);
      return;
    }
    const controller = new AbortController();
    const uid = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setTasks((ts) => [...ts, { uid, name: file.name, percent: 0, controller }]);
    try {
      // presign(attachment + resourceId) 已完成绑定，confirm 即落定，无需 bind 调用
      const uploadOpts = {
        resourceId,
        signal: controller.signal,
        onProgress: (percent: number) =>
          setTasks((ts) => ts.map((t) => (t.uid === uid ? { ...t, percent } : t))),
      };
      if (file.size > MULTIPART_THRESHOLD) {
        await uploadFileMultipart(file, 'attachment', uploadOpts);
      } else {
        await uploadFile(file, 'attachment', uploadOpts);
      }
      message.success(`「${file.name}」已上传`);
      await refresh();
    } catch (err) {
      // 主动取消不算错误：静默移除即可（pending 行由 08 清理任务兜底）
      if (!isUploadCanceled(err)) message.error(errorText(err));
    } finally {
      setTasks((ts) => ts.filter((t) => t.uid !== uid));
    }
  };

  const handleDownload = async (item: FileMeta) => {
    setDownloadingId(item.id);
    try {
      // downloadBlob 内部两步走：先取票据，cos 模式直连预签名地址取流（不走 302）
      const blob = await fileApi.downloadBlob(item.id);
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = item.originalName;
      a.click();
      URL.revokeObjectURL(objectUrl);
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setDownloadingId(null);
    }
  };

  const handleDelete = (item: FileMeta) => {
    modal.confirm({
      title: '删除附件',
      content: `确定删除「${item.originalName}」吗？删除后不可恢复。`,
      okText: '删除',
      okButtonProps: { danger: true },
      onOk: async () => {
        setDeletingId(item.id);
        try {
          await fileApi.remove(item.id);
          message.success('附件已删除');
          await refresh();
        } catch (err) {
          message.error(errorText(err));
        } finally {
          setDeletingId(null);
        }
      },
    });
  };

  /** Upload 与 Upload.Dragger 共用一套上传参数（设计稿：右上按钮 + 拖拽框双入口） */
  const uploadCommon = {
    multiple: true,
    showUploadList: false,
    // accept 只优化文件选择器的默认过滤；拖拽仍可能带入不符合的文件，
    // 真正的拦截在 startUpload 的预校验 + 后端契约双重兜底
    accept: ATTACHMENT_MIMES.join(','),
    customRequest: ({ file }: { file: unknown }) => {
      void startUpload(file as File);
    },
  };

  const columns: ColumnsType<FileMeta> = [
    {
      title: '文件名',
      dataIndex: 'originalName',
      ellipsis: true,
    },
    {
      title: '大小',
      dataIndex: 'sizeBytes',
      width: 90,
      render: (v: number) => formatSize(v),
    },
    {
      title: '上传时间',
      dataIndex: 'createdAt',
      width: 160,
      render: (v: string) => dayjs(v).format('YYYY-MM-DD HH:mm'),
    },
    {
      title: '操作',
      key: 'actions',
      width: 180,
      render: (_, item) => {
        const isDownloading = downloadingId === item.id;
        const isDeleting = deletingId === item.id;
        return (
          <Space size={12}>
            <Button
              style={{
                margin: 2,
              }}
              type="link"
              disabled={isDownloading}
              onClick={() => handleDownload(item)}
            >
              {isDownloading ? '下载中…' : '下载'}
            </Button>
            {canDelete && (
              <Button type="link" disabled={isDeleting} danger onClick={() => handleDelete(item)}>
                {isDeleting ? '删除中…' : '删除'}
              </Button>
            )}
          </Space>
        );
      },
    },
  ];

  const body = (
    <div className="flex flex-col gap-3">
      <Upload.Dragger {...uploadCommon}>
        <p className="ant-upload-drag-icon">
          <InboxOutlined />
        </p>
        <p className="ant-upload-text">点击或拖拽文件到此处上传</p>
        <p className="ant-upload-hint">单个文件不超过 1MB，支持图片 / PDF / TXT / CSV / ZIP</p>
      </Upload.Dragger>

      {/* 上传中的行（进度 + 取消），完成后随 refresh 进入下方表格 */}
      {tasks.map((t) => (
        <div key={t.uid} className="flex items-center gap-3 border-b border-gray-100 pb-2">
          <span className="w-44 shrink-0 truncate text-sm">{t.name}</span>
          <Progress percent={t.percent} size="small" className="mb-0" />
          <a className="shrink-0" onClick={() => t.controller.abort()}>
            取消
          </a>
        </div>
      ))}

      <Table<FileMeta>
        rowKey="id"
        size="small"
        columns={columns}
        dataSource={attachments}
        pagination={false}
        locale={{ emptyText: '暂无附件' }}
      />
    </div>
  );

  if (variant === 'card') {
    return <Card title={`附件 (${attachments.length})`}>{body}</Card>;
  }
  return body;
}
