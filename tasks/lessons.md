# Lessons

## 2026-11-17 Prisma 关系可选性与标量字段必须一致

- 问题：09-实施步骤.md 第 2 步的 File 模型代码把方案本体的 `resource Resource?` 誊成 `resource Resource`，用户照抄后 `prisma migrate dev` 报 P1012（标量字段 resourceId 可选时关系字段必须同样可选）。
- 规则：凡是从方案本体誊写 schema/代码片段到实施步骤文档，誊完必须逐字符 diff 关键行（尤其 `?`、`@map`、`onDelete` 这类单字符语义标记），不能凭记忆重打。给出模型代码时自查一条：每个关系字段的可选性 == 其标量外键的可选性。

## 2026-11-18 实施文档代码片段必须「照抄即可编译」

- 问题：用户照 09-实施步骤.md 实现 files.service，誊写时把 if 外的共享逻辑挪进了 if 块内、create 缺 tenantId 类型处理，产生 TS2366/TS2322。文档自身也有两处缺陷：`let resourceOk + void resourceOk` 的别扭占位诱导误抄；create 片段直接写 `data: {...}` 原样照抄必报 TS2322（Prisma create 输入静态要求 tenantId，运行时才由租户扩展注入）。
- 规则：给用户的代码片段交付前必须先在真实文件里跑过 typecheck；涉及「扩展注入」的字段（tenantId 等）必须在片段里写全 Omit + satisfies + 断言的完整模式，并注明为什么；共享逻辑离开 if 块时用注释显式标注「在 if 外，N 种情况共用」。

## 2026-11-26 api 起不来连锁排障（登录报错的真实根因）

- ①直接 import 的包必须声明为直接依赖：setup-app.ts 新增 import express，express 只存在于 @types/express（仅类型）与 @nestjs/platform-express 的传递依赖里，TS 编译过、Node ESM 运行时 ERR_MODULE_NOT_FOUND。规则：凡在 src 里写了 import 的第三方包，装依赖时必须 pnpm --filter <name> add。
- ②Nest 模块里 provide 的自定义令牌必须同时 exports：StorageModule 只 providers 不 exports，STORAGE 是模块私有，消费方 import 后注入仍报 UnknownDependenciesException，且报错指向消费方模块（误导排查方向）。
- ③watch 进程僵死无自愈：tsc watch 在运行时崩溃（模块未找到）后即使依赖修复也不恢复，改动文件不触发重编译，必须杀进程重启。
- ④后台跑 dev 服务禁止 `| head` 管道：head 读满退出触发 SIGPIPE 把应用带崩，日志一律落文件（> /tmp/xxx.log 2>&1）。
- ⑤同一 dev 服务绝不能双实例：turbo 终端与我后台各起一个 nest watch，文件变更同时重启抢 3000，EADDRINUSE 掩盖真实状态。接管前先 pkill -f "nest.js start" 清场。

## 2026-11-26 出实施代码前必须先核对「响应信封」与「错误码真值」

- 修订第 8 步发现两处自伤：①downloadBlob 走 request() 会拆信封（res.data.data），但 download 接口 @Res() 直写不套 TransformInterceptor，Blob 取不到——凡非 JSON 响应（blob/流/302）必须绕过统一拆包；②文档写的错误码 FILE_NOT_UPLOADED 在 shared 里根本不存在（真值 FILE_NOT_UPLOAD，值还有大小写笔误）。规则：给前端代码引用后端错误码前先 grep errors.ts 真值；给取流代码前先确认该路由是否套信封。
- 本地模式 uploadUrl 是带鉴权的站内端点，「COS 用裸 fetch」的规则不能一刀切照搬到本地模式（必 401），按 uploadUrl 形态分流。
- 替换 markdown 标题做锚点插入时，old_string 是标题本身会把标题吃掉——new_string 必须把标题带回来（这次坑清单标题丢失后补回）。

## 2026-11-26 拿设计稿写 UI 前先做「契约能力对照」

- 用户给了资源详情设计稿（含上传时间列、进度条+取消、状态「已向量化」、>10MB 分片/200MB）。写码前逐项对照当前契约：createdAt 出参缺失（契约+后端三处小改）；进度/取消 fetch 不支持（必须 axios XHR + AbortController）；「已向量化」「200MB 分片」是后端不存在的能力——归入「设计稿前瞻项」如实标注暂不实现，而不是照抄文案或假装有数据。
- 规则：设计稿 → 实现前输出「能力对照表」（能做/需小改/做不了及原因），把做不了的信息显式交还用户决策，避免实现出「界面有列、数据永远是空」的假功能。
- 流程注意：文档被 prettier 重排后表格空格会变，Edit 的 old_string 必须先 Read 精确文本；大代码块替换用 python 按唯一标题锚点 splice 比长 old_string 稳。

## 2026-12-14 页面代码必须先对齐 ProComponents 既有用法

- 问题：11-通知偏好实施材料里，设置页直接给了纯 antd Form/Switch 写法，用户指出项目约定「组件优先 ProComponents」并已自己用 ProForm/ProFormSwitch 重写。
- 规则：给前端页面代码前，先 `grep -rn "pro-components" apps/web/src/pages` 查仓库既有用法（哪些页面用什么壳：PageContainer / ProForm / ModalForm / ProTable），新页面照同款模式写；antd 基础组件只作 ProComponents 没有对应能力时的补充（如 Tabs）。
- 附带确认的三处 ProForm 细节：① 异步初值用「isLoading 门控 + initialValues」保证首次挂载即带上数据；② ProFormSwitch 的 disabled 直接传 prop（内部 Switch 受控值默认 checked，无需 valuePropName）；③ submitter 要显式配置（默认是「提交+重置」双按钮，方案要单「保存」时用 searchConfig + resetButtonProps: { hidden: true }）。

## 2026-12-15 antd 6 Select 在 jsdom 单测里的两条坑

- 问题：给 ProTable 查询区写下拉筛选交互测试时连翻四次——①按序号取 combobox 点到被折叠隐藏的 Select（隐藏元素不进无障碍树，`getAllByRole('combobox')` 序号错位）；②以为列名是占位符，实际 ProTable 查询区占位符是通用「请选择」，列名在 `label[for]` 上；③选项的 `click`/`pointerDown` 事件在 antd 6 + React 19 下不触发选中，只有键盘路径（ArrowDown + Enter）稳定；④数按键次数不可靠——初始激活位在不同挂载里不一致，数出来会差一位。
- 规则：antd 6 Select 交互测试固定套路——`label[for="<dataIndex>"]` 锚点到 form-item → mouseDown 内部 `input[role="combobox"]` → 循环 ArrowDown 并逐次读 `aria-activedescendant` 直到目标选项成为激活项（不数次数）→ Enter 选中 → 断言 `.ant-select-content` 展示文本确认值进了表单。另外 ProTable 查询区超过 3 个字段会把后面的折叠隐藏（`ant-form-item-hidden`），筛选项少时页面直接 `search={{ defaultCollapsed: false }}` 平铺，用户少点一次「展开」。
