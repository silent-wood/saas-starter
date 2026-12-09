/**
 * 新建 / 编辑资源弹窗（07 方案 §3.2，v1.4 分类枚举；附件 v2：表单内可选上传）
 *
 * 新建与编辑都是单阶段，附件以「可选字段」形态出现在表单里：
 * - 新建：选中附件只进本地列表（不发请求）；点「保存」先创建资源拿到 id，
 *   再逐个上传附件，全部完成后才关弹窗。一个保存动作完成全部事情。
 * - 编辑：基本信息 + 下方附件面板并存（面板内上传/删除即时生效）。
 *
 * 为什么不能「选了文件就先传」：附件 presign 契约要求 resourceId，资源没建
 * 就无法归属。表单内上传本质仍是「先建后传」，只是把两步藏进一次提交——
 * 用户感知是一个表单，实现顺序是 create → 逐个 uploadFile。
 *
 * 附件非必填：不选任何文件，保存即纯创建。
 * 上传失败的语义与后端一致（附件是独立资源，不回滚）：资源已创建，失败的
 * 附件提示后可在编辑弹窗/详情页重试，不因附件失败让用户重填整个表单。
 *
 * 校验规则与 shared 契约同源（trim 后必填、长度上限逐条对齐），
 * 服务端 422 的 details.path 回填为字段级红字。
 */
import { App, Form, Input, Progress, Upload } from 'antd';
import { InboxOutlined } from '@ant-design/icons';
import { ModalForm, ProFormSelect, ProFormText, ProFormTextArea } from '@ant-design/pro-components';
import { useState, useLayoutEffect } from 'react';
import {
  ATTACHMENT_MIMES,
  ERROR_CODES,
  MAX_FILE_SIZE,
  MULTIPART_THRESHOLD,
  RESOURCE_CATEGORIES,
  RESOURCE_CATEGORY_OPTIONS,
} from '@saas/shared';
import type { ResourceCategory, ResourceItem } from '@saas/shared';
import { usePermission } from '@/hooks/usePermission';
import { errorText } from '@/shared/api/errorText';
import type { ApiError } from '@/shared/api/client';
import { resourceApi } from '@/shared/api/resource';
import { isUploadCanceled, uploadFile, uploadFileMultipart } from '@/shared/api/file';
import { ResourceAttachments } from './ResourceAttachments';

export interface CreateModalProps {
  open: boolean;
  /** 编辑模式传入待编辑记录；null 表示新建 */
  record: ResourceItem | null;
  onClose: () => void;
  /** 保存成功后的回调（父组件负责刷新列表 / 详情） */
  onSaved: () => void;
}

/** whitespace 规则：纯空串在契约里 trim 后即「必填缺失」，提前拦在前端 */
const trimRequired = (message: string) => ({
  required: true,
  whitespace: true,
  message,
});

/** 表单值：category 是枚举码，与契约 `resourceCreateSchema` 的取值一致 */
interface ResourceFormValues {
  name: string;
  category: ResourceCategory;
  description?: string;
}

/** 待上传附件的本地条目：uid 供列表渲染/进度更新定位，percent 在提交阶段推进 */
interface PendingFile {
  uid: string;
  file: File;
  percent: number;
}

export function CreateModal({ open, record, onClose, onSaved }: CreateModalProps) {
  const [form] = Form.useForm<ResourceFormValues>();
  const { message } = App.useApp();
  const { can } = usePermission();
  const canWrite = can('resource.write');

  const isEdit = record !== null;

  /**
   * 新建模式的待上传附件。走组件状态而非表单字段：File 对象不需要参与
   * 校验/回填，也避免 ModalForm 在 submit 时把 File 塞进 values 里。
   */
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([]);

  /**
   * 渲染期对齐状态（React 官方「根据 props 变化调整 state」模式）：
   * 弹窗关闭的瞬间清掉待上传列表，下次打开必然是空的。
   *
   * 不放在 useEffect / useLayoutEffect 里做：react-hooks/set-state-in-effect
   * lint 规则会拦截 effect 内 setState；渲染期条件 setState 是该场景的推荐写法
   * （触发一次立即重渲染，不产生循环）。
   *
   * 「每次打开都重置表单」的原因见原注释：form 实例由本组件持有，弹窗关闭再打开
   * 不换新实例（destroyOnHidden 只销毁字段 DOM，不销毁 store），编辑 → 取消 → 新建
   * 会把上一条记录的内容带进「新建资源」。open 翻 true 的瞬间统一 resetFields + 灌初值，
   * 用 layout effect 是为了在首次绘制前完成，避免弹窗动画里闪一下上一条数据。
   */
  const [wasOpen, setWasOpen] = useState(false);
  if (wasOpen && !open) {
    setWasOpen(false);
    setPendingFiles([]);
  } else if (open && !wasOpen) {
    setWasOpen(true);
  }

  const recordName = record?.name;
  const recordDescription = record?.description ?? undefined;

  useLayoutEffect(() => {
    if (!open) return;
    form.resetFields();
    if (recordName === undefined) return;
    form.setFieldsValue({
      name: recordName,
      category:
        record?.category && (RESOURCE_CATEGORIES as readonly string[]).includes(record.category)
          ? (record.category as ResourceCategory)
          : undefined,
      description: recordDescription,
    });
  }, [open, form, recordName, recordDescription, record]);

  /** 选中即预校验（与契约同源）：不合格的文件红字拒收，合格的进本地列表 */
  const addFiles = (candidates: File[]) => {
    for (const file of candidates) {
      if (file.size > MAX_FILE_SIZE) {
        message.error(`「${file.name}」超过 10MB 上限`);
        continue;
      }
      if (!(ATTACHMENT_MIMES as readonly string[]).includes(file.type)) {
        message.error(`「${file.name}」类型不支持`);
        continue;
      }
      const uid = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      setPendingFiles((fs) => [...fs, { uid, file, percent: 0 }]);
    }
  };

  return (
    <ModalForm<ResourceFormValues>
      title={isEdit ? '编辑资源' : '新建资源'}
      width={520}
      form={form}
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      modalProps={{
        destroyOnHidden: true,
        mask: { closable: false },
        onCancel: () => onClose(),
      }}
      submitter={{ searchConfig: { submitText: '保存', resetText: '取消' } }}
      onFinish={async (values) => {
        try {
          const payload = {
            name: values.name.trim(),
            category: values.category,
            description: values.description?.trim() || undefined,
          };
          if (isEdit) {
            await resourceApi.update(record.id, payload);
            message.success('已保存');
            onSaved();
            return true;
          }

          // ── 新建：先建资源，再把选中的附件逐个上传（presign 需要 resourceId）
          const created = await resourceApi.create(payload);
          if (pendingFiles.length > 0) {
            const failed: string[] = [];
            for (const item of pendingFiles) {
              try {
                // presign(attachment + resourceId) 已完成绑定，confirm 即落定
                const uploadOpts = {
                  resourceId: created.id,
                  onProgress: (percent: number) =>
                    setPendingFiles((fs) =>
                      fs.map((f) => (f.uid === item.uid ? { ...f, percent } : f)),
                    ),
                };
                if (item.file.size > MULTIPART_THRESHOLD) {
                  await uploadFileMultipart(item.file, 'attachment', uploadOpts);
                } else {
                  await uploadFile(item.file, 'attachment', uploadOpts);
                }
              } catch (err) {
                // 取消与失败同样归入「未完成」：资源已创建，不回滚、不中断后续文件
                if (!isUploadCanceled(err)) {
                  failed.push(`${item.file.name}（${errorText(err)}）`);
                } else {
                  failed.push(`${item.file.name}（已取消）`);
                }
              }
            }
            if (failed.length > 0) {
              message.warning(`资源已创建，${failed.length} 个附件未上传成功，可在编辑中重试`);
            } else {
              message.success('创建成功');
            }
          } else {
            message.success('创建成功');
          }
          onSaved();
          return true;
        } catch (err) {
          const apiErr = err as ApiError;
          if (apiErr?.code === ERROR_CODES.VALIDATION_FAILED && apiErr.details?.length) {
            // 422 字段级错误按 details.path 回填红字
            form.setFields(
              apiErr.details.map((d) => ({
                name: d.path as 'name' | 'category' | 'description',
                errors: [d.message],
              })),
            );
          } else {
            message.error(errorText(err));
          }
          return false;
        }
      }}
    >
      <>
        <ProFormText
          name="name"
          label="资源名称"
          placeholder="请输入资源名称"
          rules={[trimRequired('请输入资源名称'), { max: 50, message: '资源名称不超过 50 个字符' }]}
        />
        <ProFormSelect
          name="category"
          label="分类"
          placeholder="请选择分类"
          options={[...RESOURCE_CATEGORY_OPTIONS]}
          // 选择器不适用 whitespace 规则（那是给文本输入用的），只判必填
          rules={[{ required: true, message: '请选择分类' }]}
        />
        <ProFormTextArea
          name="description"
          label="描述"
          placeholder="请输入描述（可选）"
          fieldProps={{
            autoSize: {
              minRows: 4,
              maxRows: 6,
            },
            maxLength: 200,
            showCount: true,
            allowClear: true,
          }}
          rules={[{ max: 200, message: '描述不超过 200 个字符' }]}
        >
          <Input.TextArea />
        </ProFormTextArea>

        {isEdit ? (
          // ── 编辑模式：基本信息下方并排附件面板（上传/删除即时生效）。
          // record.id 在编辑模式恒存在；面板的查询与详情页共用缓存，
          // 在这里上传/删除，详情页的附件卡片同步刷新
          <div className="mt-2">
            <div className="mb-2 text-sm text-gray-500">附件</div>
            <ResourceAttachments resourceId={record.id} canDelete={canWrite} />
          </div>
        ) : (
          // ── 新建模式：可选附件区。customRequest 里 beforeUpload 返回 false 的
          // 效果由「不调 onSuccess」等价实现——文件只进本地列表，等保存时统一上传
          <div className="mt-2">
            <div className="mb-2 text-sm text-gray-500">附件（可选）</div>
            <Upload.Dragger
              multiple
              showUploadList={false}
              // accept 只优化文件选择器的默认过滤；拖拽仍可能带入不符合的文件，
              // 真正的拦截在 addFiles 的预校验 + 后端契约双重兜底
              accept={ATTACHMENT_MIMES.join(',')}
              customRequest={({ file }) => addFiles([file as File])}
            >
              <p className="ant-upload-drag-icon">
                <InboxOutlined />
              </p>
              <p className="ant-upload-text">点击或拖拽文件到此处添加附件</p>
              <p className="ant-upload-hint">
                可不添加；单个文件不超过 10MB，支持图片 / PDF / TXT / CSV / ZIP
              </p>
            </Upload.Dragger>

            {/* 待上传清单：保存前可移除，保存中展示进度 */}
            {pendingFiles.map((item) => (
              <div key={item.uid} className="flex items-center gap-3 border-b border-gray-100 py-2">
                <span className="min-w-0 flex-1 truncate text-sm">{item.file.name}</span>
                {item.percent > 0 ? (
                  <Progress percent={item.percent} size="small" className="mb-0 w-32" />
                ) : (
                  <a
                    className="shrink-0"
                    onClick={() => setPendingFiles((fs) => fs.filter((f) => f.uid !== item.uid))}
                  >
                    移除
                  </a>
                )}
              </div>
            ))}
          </div>
        )}
      </>
    </ModalForm>
  );
}

export default CreateModal;
