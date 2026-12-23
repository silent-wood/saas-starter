import { usePermission } from '@/hooks/usePermission';
import { aiApi } from '@/shared/api/ai';
import { errorText } from '@/shared/api/errorText';
import { uploadFile, uploadFileMultipart } from '@/shared/api/file';
import {
  FileMarkdownOutlined,
  FilePdfOutlined,
  FileTextOutlined,
  SearchOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import { ProTable } from '@ant-design/pro-components';
import type { ActionType, ProColumns } from '@ant-design/pro-components';
import {
  FILE_TYPE_MIME_MAP,
  FILE_TYPES,
  MULTIPART_THRESHOLD,
  type AiDocument,
  type AiFileType,
} from '@saas/shared';
import { useMutation } from '@tanstack/react-query';
import { App, Button, Input, Popconfirm, Tag, Tooltip, Upload } from 'antd';
import dayjs from 'dayjs';
import { useEffect, useRef, useState, type ReactElement } from 'react';
import DocumentPreviewModal from './preview';
import { connectEvents } from '@/shared/api/events';

/** 类型码 → 中文标签与图标（枚举值取 shared FILE_TYPES，展示文案属前端职责） */
const TYPE_LABELS: Record<AiFileType, string> = { pdf: 'PDF', md: 'Markdown', txt: '文本' };
const TYPE_ICONS: Record<AiFileType, ReactElement> = {
  pdf: <FilePdfOutlined />,
  md: <FileMarkdownOutlined />,
  txt: <FileTextOutlined />,
};

/** 列头筛选选项：value 取 shared 枚举码，发请求时原样传 fileType */
const TYPE_FILTERS = FILE_TYPES.map((t) => ({ text: TYPE_LABELS[t], value: t }));

/** mimeType → 类型码（FILE_TYPE_MIME_MAP 反查）；未映射类型返回 null，展示 — */
function mimeToFileType(mime: string | null): AiFileType | null {
  if (!mime) return null;
  const hit = (Object.entries(FILE_TYPE_MIME_MAP) as [AiFileType, string[]][]).find(([, mimes]) =>
    mimes.includes(mime),
  );
  return hit?.[0] ?? null;
}

/** 字节 → 展示文案；null/undefined（孤文档或后端未返回）显示 — */
function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 值防抖（16 §3.2）：300ms 内的连续输入只取最后一个值。
 * setTimeout 回调里 setState（非 effect 同步 setState），不触犯
 * react-hooks/set-state-in-effect；防抖后的值经 ProTable params 注入，
 * 原始输入只驱动输入框自身。
 */
function useDebouncedValue<T>(value: T, delay = 300): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(t);
  }, [value, delay]);
  return debounced;
}

function KnowledgeTab() {
  const { message } = App.useApp();
  const perm = usePermission();
  const canManage = perm.can('knowledge.manage');

  const actionRef = useRef<ActionType | undefined>(undefined);
  const [keyword, setKeyword] = useState('');
  const debouncedKeyword = useDebouncedValue(keyword.trim(), 300);
  const [hasProcessing, setHasProcessing] = useState(false);

  const [previewDoc, setPreviewDoc] = useState<AiDocument | null>(null);

  const bind = useMutation({
    mutationFn: async (file: File) => {
      const meta =
        file.size > MULTIPART_THRESHOLD
          ? await uploadFileMultipart(file, 'knowledge', {})
          : await uploadFile(file, 'knowledge');
      return aiApi.bindDocument({ fileId: meta.id });
    },
    onSuccess: () => {
      message.success('文档已提交摄入');
      actionRef.current?.reload();
    },
    onError: (err) => message.error(errorText(err)),
  });

  useEffect(() => {
    return connectEvents({
      'ai.document.ready': () => actionRef.current?.reload(),
    });
  }, []);

  const confirmDelete = async (record: AiDocument) => {
    try {
      await aiApi.removeDocument(record.id);
      message.success('文档已删除');
      actionRef.current?.reload();
    } catch (err) {
      message.error(errorText(err));
    }
  };

  const columns: ProColumns<AiDocument>[] = [
    {
      title: '文件名',
      dataIndex: 'fileName',
      minWidth: 180,
      ellipsis: true,
      render: (_, record) => {
        const t = mimeToFileType(record.mimeType);
        return (
          <span className="flex items-center gap-2">
            <span className="text-ink-3">{t ? TYPE_ICONS[t] : <FileTextOutlined />}</span>
            <a onClick={() => setPreviewDoc(record)}>{record.fileName}</a>
          </span>
        );
      },
    },
    {
      title: '类型',
      dataIndex: 'mimeType',
      width: 100,
      // 服务端筛选：有 filters 无 onFilter → pro-table 把选中值作为 request 第 3 参转发
      filters: TYPE_FILTERS,
      filterMultiple: false,
      render: (_, record) => {
        const t = mimeToFileType(record.mimeType);
        return t ? TYPE_LABELS[t] : '—';
      },
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 110,
      render: (_, record) => {
        if (record.status === 'processing') return <Tag color="processing">摄入中</Tag>;
        if (record.status === 'failed') {
          return (
            <Tooltip title={record.errorMessage ?? '摄入失败'}>
              <Tag color="error">失败</Tag>
            </Tooltip>
          );
        }
        return <Tag color="success">已就绪</Tag>;
      },
    },
    {
      title: '大小',
      dataIndex: 'sizeBytes',
      width: 100,
      // sorter: true = 服务端排序，排向作为 request 第 2 参转发
      sorter: true,
      render: (_, record) => formatBytes(record.sizeBytes),
    },
    {
      title: '切片数',
      dataIndex: 'chunkCount',
      width: 90,
      render: (_, record) => (record.status === 'ready' ? record.chunkCount : '—'),
    },
    {
      title: '上传者',
      dataIndex: 'uploaderName',
      width: 120,
      ellipsis: true,
      render: (_, record) => record.uploaderName ?? '—',
    },
    {
      title: '上传时间',
      dataIndex: 'createdAt',
      width: 150,
      sorter: true,
      render: (_, record) => dayjs(record.createdAt).format('YYYY-MM-DD HH:mm'),
    },
    {
      title: '操作',
      valueType: 'option',
      width: 120,
      render: (_, record) => [
        <a key="preview" onClick={() => setPreviewDoc(record)}>
          预览
        </a>,
        ...(canManage
          ? [
              <Popconfirm
                key="del"
                title="删除文档将同时删除其全部切片，确定？"
                onConfirm={() => confirmDelete(record)}
              >
                <a key="del" style={{ color: '#ff4d4f' }}>
                  删除
                </a>
              </Popconfirm>,
            ]
          : []),
      ],
    },
  ];

  return (
    <div className="flex h-full flex-col">
      {/* 工具行：搜索框（防抖经 params 注入）+ 上传按钮 */}
      <div className="flex shrink-0 items-center gap-3 pb-3">
        <Input
          allowClear
          value={keyword}
          maxLength={100}
          onChange={(e) => setKeyword(e.target.value)}
          prefix={<SearchOutlined style={{ color: 'var(--color-ink-3)' }} />}
          placeholder="搜索文档名…"
          style={{ width: 240 }}
        />
        <Upload
          accept=".txt,.md,.pdf"
          showUploadList={false}
          maxCount={1}
          disabled={bind.isPending}
          beforeUpload={(_file, fileList) => {
            const file = fileList[0];
            if (file) bind.mutate(file);
            return false;
          }}
        >
          <Button type="primary" icon={<UploadOutlined />} loading={bind.isPending}>
            上传知识库文档（txt / md / pdf）
          </Button>
        </Upload>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <ProTable<AiDocument>
          rowKey="id"
          actionRef={actionRef}
          columns={columns}
          search={false}
          options={false}
          cardBordered
          params={{ keyword: debouncedKeyword || undefined }}
          onLoad={(data) => setHasProcessing(data.some((d) => d.status === 'processing'))}
          polling={hasProcessing ? 2000 : undefined}
          onChange={(_pg, _filters, _sorter, extra) => {
            // 筛选/排序变化时页码回 1（pro-table 内部只对 params/reset 重置页码）
            if (extra.action === 'filter' || extra.action === 'sort') {
              actionRef.current?.setPageInfo?.({ current: 1 });
            }
          }}
          request={async (params, sort, filter) => {
            try {
              // sort 形如 { createdAt: 'descend' }；filter 以列 dataIndex 为 key（类型列是 mimeType）
              const sortKey = Object.keys(sort ?? {}).find(
                (k): k is 'createdAt' | 'sizeBytes' => k === 'createdAt' || k === 'sizeBytes',
              );
              const order = sortKey ? sort[sortKey] : undefined;
              const fileType = (filter?.mimeType ?? [])[0] as AiFileType | undefined;
              const res = await aiApi.listDocuments({
                keyword: debouncedKeyword || undefined,
                page: params.current ?? 1,
                pageSize: params.pageSize ?? 20,
                fileType,
                // 排序缺省回落到契约默认值（createdAt desc），与后端 zod default 一致
                sortBy: sortKey ?? 'createdAt',
                sortOrder: order === 'ascend' ? 'asc' : 'desc',
              });
              return { data: res.documents, total: res.total, success: true };
            } catch (err) {
              message.error(errorText(err));
              return { data: [], total: 0, success: false };
            }
          }}
        />
      </div>
      <DocumentPreviewModal
        doc={previewDoc}
        open={previewDoc !== null}
        onClose={() => setPreviewDoc(null)}
      />
    </div>
  );
}

export default KnowledgeTab;
