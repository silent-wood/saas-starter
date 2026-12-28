# 18 订阅与支付

> 版本 v1.1 ｜ 更新 2026-12-25 ｜ 状态：已实现（2026-12-25 收口）
> 确认：李顺 · 2026-12-21 ｜ 变更：v1.1 浏览器实测修订（2026-12-23）——① 幂等键回归 §3.1 原设计：`Idempotency-Key` 头落地为请求体 `idempotencyKey`（客户端 UUID，一次支付意图一个值，重试复用）；服务端月粒度键无法区分「同笔支付重试」与「退款后重订」，实测重订被错误回放首者快照，已废除。② 状态机表以代码为准修订：`canceled: ['active','expired']`、`expired: ['active','past_due']`（重新订阅必须可达，expired 非死终态）。③ targetPatch 之外，transition 落库统一补 `status: to` 与 `cancelMode`（漏写两坑实测发现）。
> 关联：《需求文档》§5.3/§5.6、《技术方案设计》§5.6/§5.8、《数据字典》§3.4、《测试计划》§3.2/§3.3、[15-用量配额](../15-用量配额.md)（权益联动收口）
> 子文档：[后端](./后端.md)（状态机 / 三件套 / 队列 / dev 端点）｜ [前端](./前端.md)（订阅页 / 账单中心）
>
> 一页速览
> 接口：GET /billing/plans · GET /billing/subscription · POST /billing/trial · POST /billing/subscribe · POST /billing/cancel · POST /billing/refund · GET /billing/invoices · GET /billing/invoices/:id · GET /billing/reconcile-diffs · POST /billing/reconcile-diffs/:id/explain
> 前端落点：pages/subscription、pages/billing（订阅页子 Tab）、shared/api/billing
> 后端落点：src/modules/billing/、src/modules/dev/、src/queue/（billing-retry、reconcile）
> 关键异常：TRIAL_ALREADY_USED / SUBSCRIPTION_STATE_INVALID / IDEMPOTENCY_CONFLICT / REFUND_NOT_ALLOWED / BILLING_FORBIDDEN

## 1. 需求

### 1.1 用户故事

1. 作为 owner，我想发起 14 天 Pro 试用并模拟支付转正，让租户用上完整权益。
2. 作为 owner，我想在续费失败后有 3 天宽限期补缴，期间权益不被打断。
3. 作为 owner，我能期末取消、立即取消或全额退款（均二次确认），随时掌控支出。
4. 作为 member，我能查看当前套餐与用量看板，超额时知道去哪升级。

### 1.2 验收标准（可断言）

| 编号 | 标准 |
|------|------|
| AC-01 | 新租户 `GET /billing/subscription` 返回 status=none、权益 Free（3 席 / 20 次 / 100MB） |
| AC-02 | 发起试用 → trialing，trial_ends_at=now+14d，权益即时同 Pro；已有试用记录的租户再发起返回 409 `TRIAL_ALREADY_USED` |
| AC-03 | 试用期内携带 `Idempotency-Key` 模拟支付 → active，写 invoice(paid) + gateway_transactions(charge) |
| AC-04 | 同一幂等键并发 3 次（并发 2 + 串行 1）→ 仅 1 条入账 + 1 张 invoice，3 次响应均为首次结果快照（对齐 TC-FUND-001） |
| AC-05 | active 下模拟续费失败 → past_due，grace_deadline=now+3d，宽限期内权益保留 |
| AC-06 | 宽限期内重试成功 → active；billing-retry 任务同幂等键重试仅扣一次 |
| AC-07 | 宽限期满定时扫描 → expired，权益回 Free，数据保留 |
| AC-08 | 试用到期未支付扫描 → expired |
| AC-09 | 期末取消（owner/admin）→ canceled(period_end)，权益保留至 current_period_end，到期扫描转 expired |
| AC-10 | 立即取消（仅 owner，二次确认）→ canceled(immediate)，即时降级 Free |
| AC-11 | 退款（仅 owner，二次确认）→ canceled(refund) 即时降级，invoice→refunded，写 gateway_transactions(refund)，站内通知送达 |
| AC-12 | 迁移表外流转（如 expired→active、active→trialing）→ 409 `SUBSCRIPTION_STATE_INVALID`，subscription_events 无新行，回跳类触发资损告警 |
| AC-13 | 日终对账产出差异行（channel_only / system_only / amount_mismatch / status_mismatch），`POST /dev/reconcile/run` 可手动触发 |
| AC-14 | 资损四类异常（重复入账 / 负金额 / 状态回跳 / 对账差异 pending>24h）触发告警：站内必达 + 邮件必发，不受通知偏好开关限制 |
| AC-15 | Pro 生效后权益解析返回 20 席 / 500 次 / 5120MB；AI 问答、上传、邀请三处拦截随套餐执行（对齐 15 号方案超额策略表） |
| AC-16 | 金额全链路整数分存储；amount_cents≤0 的入账请求 422 拒绝（资损规则前置） |
| AC-17 | 租户 B 的 token 读 A 的订阅/账单、对 A 发起退款 → 403（对齐 TC-XAUTH-005） |
| AC-18 | 存量 usage_monthly.limit_snapshot 按 Free 回填；订阅变更事件写新快照，当月已用口径不变 |

### 1.3 范围外

- 真实支付网关（策略模式预留接入位，进版本池）
- WebSocket 全双工、presence 心跳（v2）
- 真实发票/税务语义（模拟发票页仅展示）
- 自动扣款的真实代扣协议；续费即「重新发起一笔模拟支付」

## 2. 交互逻辑

### 2.1 主流程时序图（试用转正 + 幂等）

```mermaid
sequenceDiagram
    participant U as 前端(订阅页)
    participant C as BillingController
    participant S as SubscriptionService
    participant I as 幂等管道
    participant G as MockPaymentGateway
    participant DB as PostgreSQL

    U->>C: POST /billing/subscribe (Idempotency-Key: t1:pro:2026-12:mock)
    C->>S: subscribe(planId)
    S->>I: 查 payment_idempotency
    alt 命中
        I-->>U: 返回首次响应快照（不重复入账）
    else 未命中
        I->>I: 落 processing 记录(request_hash)
        S->>G: charge(price_cents=2900)
        G->>DB: 写 gateway_transactions(charge)
        G-->>S: txn_no / success|failed
        alt 成功
            S->>DB: 事务：subscriptions→active + invoice(paid) + subscription_events
            S->>DB: usage_monthly.limit_snapshot 写 Pro 快照
            S->>I: completed + result_snapshot
            S-->>U: 200 {status:'active', invoiceNo}
            S-->>S: 广播事件（通知/审计/权益失效）
        else 失败
            S->>DB: 事务：subscriptions→past_due + grace_deadline(+3d)
            S->>I: failed
            S-->>U: 409 BILLING_PAYMENT_FAILED
        end
    end
```

### 2.2 分支流程图

状态机全图见《技术方案设计》§5.6（已含全部迁移边与到期出口），此处不再复制；实现侧的迁移表常量见[后端](./后端.md) §1。要点：单向无回跳；`past_due → active` 仅限宽限期内；所有 `*→expired` 由定时扫描触发（trigger_source=job）。

### 2.3 异常分支表

| 触发条件 | HTTP | 错误码 | 前端表现 |
|---------|------|--------|---------|
| 已有试用记录再发起试用 | 409 | `TRIAL_ALREADY_USED` | 试用按钮置灰，文案「试用机会已使用」 |
| none 状态直接支付（未试用可付，trialing 重复支付） | 409 | `SUBSCRIPTION_STATE_INVALID` | 错误提示，刷新订阅状态 |
| 迁移表外流转 / 状态回跳 | 409 | `SUBSCRIPTION_STATE_INVALID` | 错误提示 + 自动刷新（后端同时触发资损告警） |
| 同幂等键但请求体不同 | 409 | `IDEMPOTENCY_CONFLICT` | 提示「请求与原操作不一致，请刷新重试」 |
| 支付模拟失败 | 409 | `BILLING_PAYMENT_FAILED` | 显示宽限期说明（3 天，权益保留） |
| member/admin 发起取消或退款 | 403 | `BILLING_FORBIDDEN` | 按钮不渲染（权限渲染兜底拦截） |
| 无可退账单 / 已退款再退 | 409 | `REFUND_NOT_ALLOWED` | 退款入口按 invoice 状态渲染，此为兜底 |
| 金额≤0 / 套餐参数非法 | 422 | `VALIDATION_FAILED` | 表单内联校验文案（按 code 分支，不按状态码） |
| 跨租户访问订阅/账单 | 403 | 资源不存在口径 | 与既有越权响应一致 |

## 3. 接口契约

| 方法 | 路径 | 入参 | 出参 | 鉴权 |
|------|------|------|------|------|
| GET | /billing/plans | — | 套餐列表（price_cents / 各项限额 / trial_days） | 登录 |
| GET | /billing/subscription | — | 当前订阅状态 + 权益解析结果 + 本租户试用是否已用 | 登录（member 只读） |
| POST | /billing/trial | — | {status:'trialing', trialEndsAt} | owner/admin |
| POST | /billing/subscribe | header `Idempotency-Key`；body {planCode} | {status, invoiceNo} 或 409 | owner/admin |
| POST | /billing/cancel | {mode:'period_end'\|'immediate', reason?} | {status:'canceled', cancelMode} | period_end: owner/admin；immediate: owner |
| POST | /billing/refund | {invoiceId, confirm: true} | {status:'canceled', invoiceStatus:'refunded'} | owner（二次确认由 confirm 字段 + 前端 Modal 双保险） |
| GET | /billing/invoices | 分页/筛选 | 账单列表（invoice_no/period/amount_cents/status/idem_key） | 登录（member 只读） |
| GET | /billing/invoices/:id | — | 单张账单（模拟发票页数据） | 登录（本租户） |
| GET | /billing/reconcile-diffs | 分页/状态筛选 | 对账差异列表 | owner/admin |
| POST | /billing/reconcile-diffs/:id/explain | {note} | {status:'explained'} | owner/admin |

幂等键格式：`tenantId:planCode:period(YYYY-MM):mock`（invoices.idem_key 唯一约束同源）。dev 演示端点（tick / fail-next / reconcile/run / alerts/simulate）不进业务契约表，见[后端](./后端.md) §6。zod schema 全部落 `packages/shared`，前后端共用。

## 4. 测试

单测与 e2e 矩阵的分布：状态机矩阵 30 条为纯函数表驱动单测（TC-SUB-001~030），状态机场景与资金三件套走 e2e（TC-FUND / TC-SUB-031~040）。用例矩阵详见[后端](./后端.md) §8 与《测试计划》§3.2/§3.3，此处不重复列表。手工验证清单见[前端](./前端.md) §5。

## 5. 实际与方案的偏差（2026-12-25 实现后补）

- **幂等键契约改版**：§3 写的 header `Idempotency-Key` + 月粒度服务端键 `tenantId:planCode:period:mock` 已废除——实测月粒度键无法区分「同笔支付重试」与「退款后重订」，重订被错误回放首者快照。落地为请求体 `idempotencyKey`（客户端 UUID，一次支付意图一个值，重试复用），键格式去渠道后缀（20 号渠道无关化）。v1.1 变更记录已载，契约以本文 §3 表格的 20 号修订为准。
- **状态机迁移表以代码为准修订**：`canceled: ['active','expired']`、`expired: ['active','past_due']`——`expired` 非死终态，重新订阅必须可达（实测发现 v1.0 迁移表两处缺失，后端篇 §1 已同步）。
- **transition 落库统一补字段**：`targetPatch` 之外统一补 `status: to` 与 `cancelMode`，否则账单与取消模式漏写（实测两坑，v1.1 已载）。
- **网关接口升级 v2 两段式**（`createOrder` / `handleNotify` / `queryBill`，订单与账单新增 `processing` 中间态）：超出本方案 Mock 单网关设计，由 [20-支付宝沙箱支付接入](../20-支付宝沙箱支付接入.md)承接；e2e `billing.e2e-spec` 共 22 用例，含 20 号扩展场景（processing 查单、回调验签、关单、渠道对账）。
