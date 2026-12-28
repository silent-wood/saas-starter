# 功能技术方案（目录说明）

按**功能点**组织的技术方案，一篇文档覆盖一个功能从需求到测试的全链路。与按端组织的文档正交，不重复它们的内容。

## 与既有文档的分工

| 文档 | 回答什么 | 本目录如何对待 |
|------|---------|--------------|
| `../需求文档.md` | 做不做、给谁做、业务范围 | 只引用章节，不复述 |
| `../技术方案设计.md` | 为什么这么选（架构与选型） | 引用对应章节（如 §5.3 认证设计） |
| `../数据库设计与数据字典.md` | 表结构定义 | 只写本功能新增/变更的字段 |
| `../前端开发规范.md` | 代码怎么写 | 引用，不重写规范 |
| `../后端实施指南.md` | 从零怎么搭 | 引用，不重写步骤 |
| `../测试计划与用例.md` | 全局测试策略 | 只列本功能的用例矩阵 |
| `../知识点/` | 原理讲解 | 遇到关键技术点直接链过去 |

**纪律：引用不复制。** 本目录只写「这个功能特有」的内容。

## 命名与编号

- 文件名：`NN-功能名.md`，两位序号，从 `01` 开始递增
- 不用 `M2-01` 这类里程碑编号——`知识点/` 已占用该格式，同号不同义会混淆
- 一个功能 = 一条能独立验收的用户路径。不要拆到「登录」「登出」各一篇
- 单篇超过约 400 行，或本身含多个子流程（订阅状态机、RAG）时，升级为目录：`03-订阅与支付/{index,前端,后端}.md`，拆的是子流程，不是前后端

## 写文档前：先出决策清单

**方案文档不是提问的地方。** 提不出决策内容的稿子只会变成 TODO 集合，写的人填不上、看的人不敢签。所以顺序固定为：

```
需求 → 决策清单（对话里，不落文件）→ 用户确认 → 写 NN-xxx.md（即定稿）→ 开发
```

决策清单每行写成三列，一次性列全，不要挤牙膏：

```md
| 编号 | 问题 | 推荐 | 不定的后果 |
|------|------|------|-----------|
| D-01 | 未验证邮箱重复注册怎么处理 | 覆盖密码 + 重发验证邮件，返回 201 | 影响 §2 分支与 e2e 用例拆分 |
```

判定标准：**这个点定错要不要返工？** 要返工（接口形状、表结构、错误码、鉴权方式、会话策略）就必须进清单；只影响实现细节（变量名、循环写法）的，自己定，不问。

清单确认后写文档，**决策结论直接落进正文对应小节**（验收标准、异常表、关键约束、测试矩阵），不留决策编号表，也不设「未决项与风险」章节。

## 文档模板

新功能复制以下骨架。前后端写在**同一篇**的 §3 / §4，不拆文件——契约、异常码、时序图都是跨端的，拆开必然不同步。

```md
# NN 功能名

> 版本 v1.0 ｜ 更新 YYYY-MM-DD ｜ 状态：已确认
> 确认：李顺 · YYYY-MM-DD ｜ 变更：—
> 关联：《需求文档》§x、《技术方案设计》§x
>
> 一页速览
> 接口：METHOD /path · METHOD /path
> 前端落点：pages/Xxx、shared/api/xxx
> 后端落点：src/modules/xxx/{controller,service}.ts
> 关键异常：CODE_A / CODE_B

## 1. 需求
### 1.1 用户故事
### 1.2 验收标准（编号 AC-01…，必须可断言）
### 1.3 范围外（明确不做什么）

## 2. 交互逻辑
### 2.1 主流程时序图（Mermaid sequenceDiagram）
### 2.2 分支流程图（Mermaid flowchart）
### 2.3 异常分支表：触发条件 → HTTP → 错误码 → 前端表现

## 3. 前端改动
### 3.1 现状（已有什么）
### 3.2 待改动（文件级）
### 3.3 错误码 → 文案映射

## 4. 后端接口
### 4.1 接口清单（方法/路径/入参/出参/状态码/鉴权）
### 4.2 数据模型变更（表/字段/索引/迁移文件）
### 4.3 关键约束（事务边界、限流、审计、安全）

## 5. 测试
### 5.1 单测
### 5.2 e2e 用例矩阵（正常/边界/异常/越权）
### 5.3 手工验证清单
```

### 验收标准的写法

「注册功能正常」不算标准，无法判定完成。「未验证邮箱登录返回 400 + `EMAIL_NOT_VERIFIED`」才算。每条标准都应该能直接翻译成一条测试用例；反之，§5 里出现没有对应 AC 的用例，说明需求漏写了。

### 图的写法

统一用 Mermaid（IDE 与 GitHub 直接渲染，纯文本可 diff、可 review），不产出 PNG。交互链路用 `sequenceDiagram`，把浏览器 / 前端状态 / API / DB / 外部服务全部画进去；条件分支用 `flowchart`。

## 状态机与确认记录

```
决策清单 → 已确认 v1.0 → 实现中 → 已实现
                        ↘ 变更需求 → 升版本（v1.1…），回到「已确认」
```

- **决策清单未确认时，不建文档、不动业务代码**，这是本流程唯一的卡点
- 方案落盘即定稿（状态「已确认」），不产出带 TODO 的草案。仅当用户明确要求「先出个稿看看」时才用「草案」，且不得据此开发
- 确认后在文档头部记一行：`确认：李顺 · YYYY-MM-DD`，避免口头确认后无据可查
- 开发中方案要改：先改文档升版本，再改代码。**不允许代码先行、文档事后补**
- 全部测试通过后改「已实现」，并补一节「实际与方案的偏差」，把偏离如实写下来

## 豁免清单

**必须写方案**：新功能、接口契约变更、数据模型变更、权限 / 多租户相关、跨端联动。

**直接做，不写方案**：纯 bug 修复、样式与文案调整、依赖升级、注释补充、测试补充。

这条清单是为了让流程活得久。一旦小改动也要走完整流程，人就会开始偷偷跳过，然后整个流程失效。

## 索引

每新增一篇加一行。

| 编号 | 功能 | 状态 | 版本 | 涉及接口 |
|------|------|------|------|---------|
| 01 | 注册与登录 | 已实现 | v1.4 | POST /auth/register（可带 `inviteToken`）、/auth/verify-email（**验证即登录**，同 `login` 下发双令牌）、/auth/login、/auth/refresh、/auth/logout、GET /auth/me、GET /tenants |
| 02 | 找回密码 | 已确认 | v1.1 | POST /auth/forgot-password、/auth/reset-password |
| 03 | 多租户行级隔离 | 已实现 | v1.0 | 无新增接口（机制层） |
| 04 | 租户创建与切换 | 已确认 | v1.0 | 无新增接口（切换为纯前端行为，复用 GET /tenants；创建进版本池） |
| 05 | 成员与邀请 | 已实现 | v1.2 | GET /members、POST /invites、DELETE /invites/:id、POST /invites/:id/resend、GET /invites/:token、POST /invites/accept、PATCH /members/:id、POST /members/:id/{disable,enable,transfer-owner}、DELETE /members/:id |
| 06 | RBAC 与审计 | 已实现 | v1.3 | v1.1 无新增接口（机制层）；v1.2 新增 `GET /audit-logs`（仅 owner/admin，按租户过滤）；v1.3 契约补 `actorRole`（写入时快照） |
| 07 | 资源 CRUD + 回收站 | 已确认 | v1.5 | GET/POST /resources、GET/PATCH/DELETE /resources/:id、GET /trash、POST /trash/:id/restore、DELETE /trash/:id |
| 08 | 异步任务队列 | 已实现 | v1.2 | 无新增接口（机制层）：BullMQ + Redis 队列基建，回收站/令牌/审计到期清理 |
| 09 | 文件存储 | 已实现 | v1.4 | POST /files/presign、POST /files/:id/confirm、GET /files/:id/download、DELETE /files/:id、POST /resources/:id/attachments、PATCH /auth/me/avatar；实施步骤见 [`09-实施步骤.md`](./09-实施步骤.md) |
| 10 | 大文件分片上传 | 已实现 | v1.2 | POST /files/multipart/init、PUT /files/multipart/:fileId/chunks/:partNumber、POST /files/multipart/:fileId/complete、POST /files/multipart/:fileId/abort、GET /files/multipart/:fileId/parts（v1.2 断点续传）；实施步骤见 [`10-实施步骤.md`](./10-实施步骤.md) |
| 11 | 通知偏好 | 已实现 | v1.0 | GET/PUT /settings/notification-preferences |
| 12 | 消息通知 | 已实现 | v1.0 | GET /notifications（status/category/from-to 筛选）、GET /notifications/unread-count、PATCH /notifications/:id/read、POST /notifications/read-all |
| 13 | 租户设置 | 已实现 | v1.0 | GET/PATCH /settings/tenant（owner/admin；名称/Logo/品牌主色） |
| 14 | 知识库问答（RAG） | 已确认 | v1.1 | POST/GET/DELETE /ai/documents、POST /ai/ask（SSE）、GET /ai/usage、GET /ai/conversations(/:id/messages)；v1.1 增会话历史管理：DELETE /ai/conversations/:id（硬删级联 + Popconfirm）、新建对话纯前端（首问隐式建会话，§9）；实施步骤见 [`14-实施步骤.md`](./14-实施步骤.md) |
| 15 | 用量与配额 | 已确认（M4 范围） | v1.0 | GET /ai/usage；usage_monthly 条件 UPDATE 原子扣减；存储/席位随 M5（施工与 14 合并在同一份实施步骤） |
| 16 | 知识库列表搜索、分页与表格化 | 已实现 | v1.2 | GET /ai/documents（query `keyword/page/pageSize/fileType/sortBy/sortOrder`，响应加 `total` 与 `sizeBytes/mimeType/uploaderName`）；前端 List → ProTable，页码分页 + 类型筛选 + 时间/大小排序；预览入口占位暂不实现（未来立 17 号） |
| 17 | 知识库文档预览 | 已实现 | v1.0 | 纯前端方案：复用 downloadBlob 双模式取流（零后端改动，AC-09 断言），pdf 走 blob URL + iframe 原生渲染、txt/md 纯文本（不引渲染库）+ 1MB 截断；错误态重试/下载兜底；施工代码见 17-实施步骤.md |
| 18 | 订阅与支付 | 已确认 | v1.0 | GET /billing/plans、GET /billing/subscription、POST /billing/{trial,subscribe,cancel,refund}、GET /billing/invoices(/:id)、GET/POST /billing/reconcile-diffs(/:id/explain)；多子流程升级为目录 [`18-订阅与支付/`](./18-订阅与支付/index.md)（index + 后端 + 前端）；实施步骤见 [`18-实施步骤.md`](./18-实施步骤.md) |
| 19 | 实时协作（SSE 降级） | 已确认 | v1.0 | GET /events/stream（SSE）；事件类型 notification / resources.changed / ai.document.ready / heartbeat；前端 EventSource 封装（退避重连 + 30s 轮询兜底）+ presence 降级（last_active_at 节流 5min）；实施步骤见 [`19-实施步骤.md`](./19-实施步骤.md) |
| 20 | 支付宝沙箱支付接入 | 已确认 | v1.0 | POST /billing/notify/alipay（回调验签）、GET /billing/orders/:txnNo（查单轮询）、POST dev/billing/notify-simulate；改造 POST /billing/subscribe 同步 charge → 统一异步化（createOrder → processing → 回调确认）；PaymentGateway v2（createOrder/handleNotify/refund/queryBill + channel）；gateway_txn_status 与 invoice_status 各加 processing |

> 编号按《01-注册与登录》§1.3 的规划序列固定，**不等于落地顺序**。06 提前于 04/05 落地，是为了让后面所有业务接口都能直接用上角色判定与审计留痕，避免先写接口再回头补权限。
>
> 05 另外配了一份 [`05-实施步骤.md`](./05-实施步骤.md)：方案讲「做什么」，步骤讲「按什么顺序改哪些文件、每步怎么自证、哪里容易踩坑」。
>
> 06 的 v1.2（审计日志查询）同样配了 [`06-实施步骤.md`](./06-实施步骤.md)：九步，含「按出错概率排序的坑」一节。

