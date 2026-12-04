/**
 * CreateModal 回归测试（07 方案 §3.2；附件 v2：表单内可选上传）
 *
 * 锁住三类行为：
 * 1. 弹窗关闭后再以「新建」模式打开，必须清空上一条编辑记录的内容（复用 form
 *    实例的历史问题，见首个用例注释）；
 * 2. 新建时附件非必填：不选文件只调 create，不触发上传；
 * 3. 新建带附件：create 拿到 id 后逐个 uploadFile（presign 契约要求 resourceId），
 *    上传失败不回滚资源、仍关闭弹窗并提示可编辑重试。
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App as AntdApp } from 'antd';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResourceItem } from '@saas/shared';

// 上传链路与资源接口都 mock：单测不碰网络，只断言调用序列
vi.mock('@/shared/api/file', () => ({
  uploadFile: vi.fn(),
  isUploadCanceled: vi.fn(() => false),
  fileApi: { presign: vi.fn(), confirm: vi.fn(), remove: vi.fn(), downloadBlob: vi.fn() },
}));
vi.mock('@/shared/api/resource', () => ({
  resourceApi: {
    create: vi.fn(),
    update: vi.fn(),
    list: vi.fn(),
    detail: vi.fn(),
    remove: vi.fn(),
  },
}));

import { CreateModal } from './CreateModal';
import { resourceApi } from '@/shared/api/resource';
import { uploadFile } from '@/shared/api/file';

const item: ResourceItem = {
  id: 'r_1',
  name: '产品需求清单 v3',
  description: '季度规划与评审记录',
  category: 'doc',
  createdBy: 'u_1',
  createdByName: '李顺',
  createdAt: '2026-11-09T00:00:00.000Z',
  updatedAt: '2026-11-09T00:00:00.000Z',
};

const created: ResourceItem = { ...item, id: 'r_new', name: '新资源' };

/** 还原列表页的模态控制方式：编辑传入 record，取消后父组件清空 record */
function Harness({ onSaved = () => {} }: { onSaved?: () => void }) {
  const [open, setOpen] = useState(true);
  const [record, setRecord] = useState<ResourceItem | null>(item);

  return (
    <>
      <button
        onClick={() => {
          setOpen(false);
          setRecord(null);
        }}
      >
        关闭并转新建
      </button>
      <button onClick={() => setOpen(true)}>打开</button>
      <CreateModal open={open} record={record} onClose={() => setOpen(false)} onSaved={onSaved} />
    </>
  );
}

/** 编辑模式会渲染 ResourceAttachments（内部 useQueryClient），测试需补 Provider */
function renderHarness(onSaved?: () => void) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <AntdApp>
        <Harness onSaved={onSaved} />
      </AntdApp>
    </QueryClientProvider>,
  );
}

/** 走「关闭并转新建 → 打开」进入新建模式，返回表单容器 */
async function enterCreateMode() {
  fireEvent.click(screen.getByText('关闭并转新建'));
  await waitFor(() => expect(screen.queryByText('编辑资源')).not.toBeInTheDocument());
  fireEvent.click(screen.getByText('打开'));
  await screen.findByText('新建资源');
}

function fillForm() {
  fireEvent.change(screen.getByLabelText('资源名称'), { target: { value: '新资源' } });
  fireEvent.mouseDown(screen.getByLabelText('分类').closest('.ant-select')!);
  fireEvent.click(screen.getByText('文档'));
}

function addAttachment(name = 'spec.pdf') {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  expect(input).not.toBeNull();
  fireEvent.change(input, {
    target: { files: [new File(['pdf-bytes'], name, { type: 'application/pdf' })] },
  });
}

describe('CreateModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(resourceApi.create).mockResolvedValue(created);
    vi.mocked(uploadFile).mockResolvedValue({
      id: 'f_1',
      url: '/files/f_1/download',
      originalName: 'spec.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 9,
      createdAt: '2026-11-27T00:00:00.000Z',
    });
  });

  it('取消编辑后再新建，表单里不残留上一次编辑的内容', async () => {
    renderHarness();

    // 编辑模式回填记录值
    const nameInput = await screen.findByLabelText<HTMLInputElement>('资源名称');
    await waitFor(() => expect(nameInput.value).toBe(item.name));
    expect(screen.getByText('编辑资源')).toBeInTheDocument();

    // 取消 → 此时父组件把 record 置空，弹窗关闭
    fireEvent.click(screen.getByText('关闭并转新建'));
    await waitFor(() => expect(screen.queryByText('编辑资源')).not.toBeInTheDocument());

    // 再以新建模式打开，三个字段都应回到空
    fireEvent.click(screen.getByText('打开'));
    expect(await screen.findByText('新建资源')).toBeInTheDocument();
    expect(screen.getByLabelText<HTMLInputElement>('资源名称').value).toBe('');
    expect(screen.getByLabelText<HTMLTextAreaElement>('描述').value).toBe('');
    expect(screen.getByLabelText('分类')).toHaveProperty('value', '');
  });

  it('新建不选附件：只调 create，不触发上传，保存后回调父组件', async () => {
    const onSaved = vi.fn();
    renderHarness(onSaved);
    await enterCreateMode();
    fillForm();

    fireEvent.click(screen.getByText('保 存'));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));

    expect(resourceApi.create).toHaveBeenCalledTimes(1);
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it('新建带附件：create 后逐个上传（带 resourceId），完成后回调父组件', async () => {
    const onSaved = vi.fn();
    renderHarness(onSaved);
    await enterCreateMode();
    fillForm();
    addAttachment('spec.pdf');
    // 待上传清单出现，且可移除（非必填的自证：进列表不发请求）
    expect(await screen.findByText('spec.pdf')).toBeInTheDocument();
    expect(uploadFile).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('保 存'));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));

    expect(resourceApi.create).toHaveBeenCalledTimes(1);
    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(uploadFile).toHaveBeenCalledWith(
      expect.any(File),
      'attachment',
      expect.objectContaining({ resourceId: 'r_new' }),
    );
  });

  it('附件上传失败：资源不回滚，仍关闭弹窗（可在编辑中重试）', async () => {
    const onSaved = vi.fn();
    vi.mocked(uploadFile).mockRejectedValueOnce({
      code: 'FILE_NOT_UPLOAD',
      message: '上传失败，请重试',
      httpStatus: 0,
    });
    renderHarness(onSaved);
    await enterCreateMode();
    fillForm();
    addAttachment('bad.pdf');
    // rc-upload 异步处理文件，必须等清单渲染出来再提交
    expect(await screen.findByText('bad.pdf')).toBeInTheDocument();

    fireEvent.click(screen.getByText('保 存'));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));

    // 失败不中断流程：create 已成功，uploadFile 被调用过，弹窗照常关闭
    expect(resourceApi.create).toHaveBeenCalledTimes(1);
    expect(uploadFile).toHaveBeenCalledTimes(1);
  });
});
