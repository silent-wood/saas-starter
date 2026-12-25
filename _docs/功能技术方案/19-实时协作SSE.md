# 19 实时协作（SSE 降级实现）

> 版本 v1.1 ｜ 更新 2026-12-25 ｜ 状态：已实现（2026-12-25 收口）
> 确认：李顺 · 2026-12-21 ｜ 变更：v1.1（2026-12-22）——v1.0 的 EventSource 取流在 Authorization header 鉴权体系下不可行（本项目 JWT 走 Authorization header，M4 的 ai.controller 已明确 EventSource 带不了该头），v1.1 改为 **fetch 长连接消费 GET /events/stream**（复用 consumeSse 半帧缓冲思路泛化成「持续消费不随 done 结束」的版本），重连/轮询兜底语义不变
> 关联：《需求文档》§5.5、《技术方案设计》§5.10、《测试计划》§4.8、[12-消息通知](../12-消息通知.md)（通知事件源）
>
> 一页速览
> 接口：GET /events/stream（SSE，认证 + 租户上下文）
> 前端落点：shared/api/events.ts（fetch 长连接封装）、各业务页事件订阅
> 后端落点：src/modules/events/{controller,hub}.ts
> 关键异常：401（未认证）/ 403（无 membership）；断线走自动重连 + 轮询兜底

## 1. 需求

### 1.1 用户故事

1. 作为团队成员，他人给我的站内通知实时出现，无需刷新。
2. 作为团队成员，他人增删改资源时我看到「数据已变更」提示条，点击刷新。
3. 作为团队成员，成员页能看到每个人的最近活跃时间。

### 1.2 验收标准

| 编号 | 标准 |
|------|------|
| AC-01 | 无凭证连接 `GET /events/stream` → 401；无本租户 membership → 403（TC-SSE-001） |
| AC-02 | 站内信落库后同租户在线连接 ≤1s 收到 `notification` 事件，含通知体，未读计数同步（TC-NTF-001） |
| AC-03 | 资源 create/update/delete 后同租户在线成员收到 `resources.changed` 事件（只含实体类型与动作，不含内容） |
| AC-04 | AI 文档摄入完成 → `ai.document.ready` 推送，AI 页停止该文档轮询；SSE 不可用时轮询兜底仍生效 |
| AC-05 | 服务端每 30s 发 `heartbeat` 事件保活（TC-SSE-002） |
| AC-06 | 连接断开后前端指数退避重连（1s→2s→4s…上限 30s），重连成功后补偿拉取离线期间通知（TC-NTF-006） |
| AC-07 | SSE 连接失败（如代理不支持）时前端自动降级 30s 轮询，恢复后自动升级回 SSE |
| AC-08 | 认证链路更新 `memberships.last_active_at`，节流 5min（TC-SSE-004；v1.1 接线点为 TenantGuard，见 §4.2） |
| AC-09 | 客户端断开（正常/异常）后服务端连接集合无残留（TC-SSE-003，100 并发连接不泄漏） |
| AC-10 | 租户 A 的资源变更/通知不推送到租户 B 的连接（隔离回归） |

### 1.3 范围外

- WebSocket 全双工 / presence 心跳 / 乐观更新冲突提示（v2 版本池，事件总线接口预留替换位）
- files 变更推送（高频且有上传进度反馈，接入属噪音）
- 跨标签页 BroadcastChannel（版本池）

## 2. 交互逻辑

### 2.1 事件推送时序

```mermaid
sequenceDiagram
    participant B as 浏览器(fetch 长连接)
    participant C as EventsController
    participant H as SseHubService
    participant E as 业务侧(hub.publish)
    participant DB as PostgreSQL

    B->>C: GET /events/stream (Authorization + X-Tenant-Id)
    C->>H: register(tenantId, userId, response)
    C-->>B: 200 + SSE 响应头（无 retry 帧——那是 EventSource 专用语义）
    loop 每 30s（hub 单一定时器）
        H-->>B: event: heartbeat
    end
    E->>H: publish(tenantId, {type, payload})
    H-->>B: event: notification / resources.changed / ai.document.ready
    B->>DB: (提示条场景) 用户点击刷新 → 常规 REST 重取
    B->>C: 断开/页面卸载 → fetch abort → 连接关闭
    C->>H: res.on('close') → unregister(tenantId, userId, response)
```

### 2.2 事件类型表

| type | 载荷 | 前端表现 | 触发源 |
|------|------|---------|--------|
| notification | 通知对象（无 readAt，推送时刻必然未读） | 顶栏未读计数 +1，通知中心列表头部插入 | 通知服务落库后 |
| resources.changed | {entity:'resource', action, resourceId} | 全局提示条「数据已更新，点击刷新」，同一提示 30s 去重 | resources 五个写方法 |
| ai.document.ready | {documentId, status} | AI 文档列表该项转 ready，停止轮询 | 摄入终态（Worker 与队列降级同步路径两处） |
| heartbeat | — | 忽略（保活） | hub 定时器 |

### 2.3 异常分支表

| 触发条件 | 表现 |
|---------|------|
| 未认证连接 | 401，前端封装不建连直接走轮询 |
| 无 membership / 跨租户 X-Tenant-Id | 403 |
| SSE 中途断开 | 指数退避重连；重连成功先 `GET /notifications` 补偿拉取 |
| 服务端不可用持续 >2min | 降级 30s 轮询通知接口，后台静默探测 SSE 恢复 |
| Worker 内发布事件 | 同进程内存直达（08 号架构约定），无需跨进程通道 |

## 3. 前端改动

- 新增 `shared/api/events.ts`：**fetch 长连接封装**（v1.1 修正：不用 EventSource——本项目 JWT 走 Authorization header，原生 EventSource 带不了自定义头，不可用；fetch 可带 Authorization + X-Tenant-Id）。帧解析复用 `sse.ts` consumeSse 的半帧缓冲思路，**泛化**成「持续消费、不随 done 结束」的版本（原函数 done 即 resolve，长连接场景不适用，不直接复用该函数）。能力：指数退避重连（1s→30s 封顶）、事件分发（回调注册表）、连接状态暴露（`connected | reconnecting | degraded`）、连续失败 ≥3 次自动降级 30s 轮询（复用 notifications unreadCount 既有 query）、探测成功自动升级回 SSE。**不引第三方库**。
- 顶栏通知组件：订阅 `notification` 事件 → `invalidateQueries(['notification-unread', 'notifications'])`（不在事件回调里手写 setState，走 react-query 失效刷新；既有 30s 轮询保留作兜底）。
- 全局提示条：Layout 层订阅 `resources.changed`，antd message/notification 轻提示 + 刷新按钮。
- AI 页：`ai.document.ready` 替换既有轮询的「提前停止」路径（该页走 ProTable，回调用 `actionRef.current?.reload()`，属既有取数出口的例外；ProTable polling 保留作兜底）。
- 成员页：展示 `last_active_at`（「x 分钟前活跃」，dayjs relativeTime，已有依赖）。

## 4. 后端接口

### 4.1 接口清单

| 方法 | 路径 | 入参 | 出参 | 鉴权 |
|------|------|------|------|------|
| GET | /events/stream | header `Authorization` + `X-Tenant-Id`（fetch 显式带头，无 EventSource 的自定义头限制） | `text/event-stream`，事件见 §2.2 | 登录 + 本租户 membership |

无新增 REST 端点；`memberships.last_active_at` 列复用既有表（数据字典 §3.1 该字段已预留），无新迁移。

### 4.2 关键约束

- **SseHubService**：`Map<tenantId, Map<userId, Set<Response>>>`（v1.1 加 userId 层：定向推送 notification 只达目标用户，租户级广播走第二层遍历）；注册/注销在请求生命周期内配对（`res.on('close')` 钩子注销，防泄漏）；publish 对空集合直接返回不报错。
- 响应头：`Content-Type: text/event-stream`、`Cache-Control: no-cache`、`Connection: keep-alive`、`X-Accel-Buffering: no`（平台代理缓冲防护，M6 部署实测项）。
- **不发 `retry:` 帧**（v1.1：那是 EventSource 专用语义，fetch 消费下无意义；重连节奏完全由前端退避策略控制）。
- heartbeat：**单一定时器** 30s 向全部连接写帧（每连接一个 timer 在并发下会放大成性能问题）；写前检查 `writable`，写失败即注销该连接。
- 事件载荷**不含敏感内容**：resources.changed 只带类型与动作；通知体经通知服务既有出参投影（无 readAt）。
- last_active_at 更新节流：内存 Map 记上次写入时间，<5min 跳过，避免每请求写库。**v1.1 接线点修正：放 TenantGuard 而非认证中间件**——Nest 生命周期里中间件先于守卫执行，中间件阶段 JWT 尚未验证、`req.user` 不存在；在中间件里自行验签等于把 JWT 链路跑两遍。TenantGuard 已同时持有 `req.user.sub` 与已校验的 tenantId，且 fire-and-forget 不增加请求时延。
- 租户隔离：publish 以 tenantId 为首层 key；连接注册时 membership 校验复用既有租户守卫逻辑，无额外校验面。

## 5. 测试

- 单测：hub 注册/注销/publish 广播范围（模拟 Response 集）；退避序列；去重窗口。
- e2e：AC-01~AC-05、AC-09、AC-10 对齐 TC-SSE-001~004 与 TC-NTF-001/006（Supertest/原生 http 持流断言，逐事件解析 text/event-stream 帧；heartbeat 用例直调 hub 触发，不等 35s）。
- 手工：双浏览器双租户隔离演示；断网 10s 恢复后补偿拉取。

## 6. 实际与方案的偏差（2026-12-25 实现后补）

- 主体按 v1.1 原文落地：fetch 长连接消费 `GET /events/stream`、hub 两层 Map（租户 + userId）、单一定时器 30s heartbeat（`SseHubService.HEARTBEAT_INTERVAL_MS`）、不发 `retry:` 帧、`last_active_at` 节流接线 TenantGuard，均无偏差。
- heartbeat 的 e2e 用例按 §5 约定直调 hub 触发一帧断言，不等真实 30s 定时器（`heartbeat` 方法公开供测试直调，AC-05）。
- 事件源自然扩展：20 号支付宝接入后新增 `billing.order.updated` 订单终态推送事件（经同一 hub 通道，前端命中后 invalidate 查单查询），不在本方案 §2.2 事件清单内，随 20 号方案修订流转。
