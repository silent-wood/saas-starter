/**
 * 文档预览 Modal 行为单测（17 方案 §5.1）。
 *
 * mock 策略：file.ts 整模块 mock（fileApi.downloadBlob 是唯一的取流出口，双存储模式差异
 * 已封在它内部）；errorText mock 成固定文案，断言不依赖真实错误映射。
 * URL.createObjectURL/revokeObjectURL 在 jsdom 不存在，测试里手工 stub，
 * 并以 mock 函数断言 AC-08 的 revoke 时机。
 */
import { render, screen, waitFor } from '@testing-library/react';
import { App as AntdApp } from 'antd';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiDocument } from '@saas/shared';
import DocumentPreviewModal, { TEXT_RENDER_LIMIT } from './preview';

const downloadBlob = vi.fn<(fileId: string) => Promise<Blob>>();

vi.mock('@/shared/api/file', () => ({
  fileApi: { downloadBlob: (fileId: string) => downloadBlob(fileId) },
}));

vi.mock('@/shared/api/errorText', () => ({
  errorText: () => '文件不存在或已被清理',
}));

function makeDoc(overrides: Partial<AiDocument> = {}): AiDocument {
  return {
    id: 'doc-1',
    fileId: 'file-1',
    fileName: '产品白皮书.pdf',
    mimeType: 'application/pdf',
    status: 'ready',
    chunkCount: 5,
    errorMessage: null,
    sizeBytes: 100,
    uploaderName: 'lishun',
    createdAt: '2026-12-21T00:00:00.000Z',
    ...overrides,
  };
}

function renderModal(props: Partial<Parameters<typeof DocumentPreviewModal>[0]> = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <AntdApp>
        <DocumentPreviewModal doc={makeDoc()} open onClose={() => {}} {...props} />
      </AntdApp>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  // jsdom 不实现 blob URL API，手工 stub（configurable 便于 vi.clearAllMocks 后重挂）
  Object.defineProperty(URL, 'createObjectURL', {
    value: vi.fn<() => string>(),
    writable: true,
    configurable: true,
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    value: vi.fn(),
    writable: true,
    configurable: true,
  });
});

describe('DocumentPreviewModal', () => {
  it('AC-02 pdf：blob URL 进 iframe，浏览器原生渲染', async () => {
    vi.mocked(URL.createObjectURL).mockReturnValue('blob:mock-url');
    downloadBlob.mockResolvedValue(new Blob(['%PDF-1.4'], { type: 'application/pdf' }));
    renderModal();
    await waitFor(() => {
      expect(screen.getByTitle('预览 产品白皮书.pdf')).toHaveAttribute('src', 'blob:mock-url');
    });
  });

  it('AC-03 txt：纯文本渲染，正文可见', async () => {
    downloadBlob.mockResolvedValue(new Blob(['第一行\n第二行']));
    renderModal({ doc: makeDoc({ fileName: 'notes.txt', mimeType: 'text/plain' }) });
    await waitFor(() => {
      // testing-library 默认折叠空白，换行断言用 \s* 兜
      expect(screen.getByText(/第一行\s*第二行/)).toBeInTheDocument();
    });
  });

  it('AC-07 超 1MB 文本截断并提示', async () => {
    downloadBlob.mockResolvedValue(new Blob(['x'.repeat(TEXT_RENDER_LIMIT + 10)]));
    renderModal({ doc: makeDoc({ fileName: 'big.md', mimeType: 'text/markdown' }) });
    await waitFor(() => {
      expect(screen.getByText('文件过大，仅展示前 1MB')).toBeInTheDocument();
    });
  });

  it('AC-06 取流失败：错误态 + 重试 / 下载到本地', async () => {
    downloadBlob.mockRejectedValue({ code: 'FILE_NOT_FOUND', message: 'x' });
    renderModal();
    await waitFor(() => {
      expect(screen.getByText('预览加载失败')).toBeInTheDocument();
    });
    // 两字按钮的可访问名带空格（antd 既有坑：「重 试」），断言用正则兜
    expect(screen.getByRole('button', { name: /重\s*试/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '下载到本地' })).toBeInTheDocument();
  });

  it('AC-08 关闭 Modal 后 revokeObjectURL 释放 blob URL', async () => {
    vi.mocked(URL.createObjectURL).mockReturnValue('blob:mock-url');
    downloadBlob.mockResolvedValue(new Blob(['%PDF-1.4'], { type: 'application/pdf' }));
    const { rerender } = renderModal();
    await waitFor(() => {
      expect(vi.mocked(URL.createObjectURL)).toHaveBeenCalled();
    });
    rerender(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <AntdApp>
          <DocumentPreviewModal doc={makeDoc()} open={false} onClose={() => {}} />
        </AntdApp>
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(vi.mocked(URL.revokeObjectURL)).toHaveBeenCalledWith('blob:mock-url');
    });
  });
});
