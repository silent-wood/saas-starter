# 14 知识库问答（RAG）

> 状态：已实现 ｜ 版本：v1.1（2026-12-21 修订：§9 会话历史管理，当日实现并全绿）｜ 关联里程碑：M4
> 关联：09-文件存储（purpose=knowledge 复用上传链路）、08-异步任务队列（ai-ingest）、03-多租户行级隔离（检索过滤）
> 确认记录：v1.0 李顺 · 2026-12-15 ｜ v1.1 李顺 · 2026-12-21（§9 决策 7 项：2/4 显式拍板「硬删除 + 二次确认」，其余按推荐）

## 1. 目标与范围

租户内文档（txt/md/pdf）上传后自动「切分 → 向量化 → 落库」，全员可基于知识库提问；回答流式（SSE）返回并附引用片段。配套用量闸门见 15-用量配额。

## 2. 决策记录（D-xx）

| # | 决策 | 结论 |
|---|------|------|
| D-01 | 方案拆分 | 14-RAG + 15-用量配额 两份文档，RAG 先行 |
| D-02 | LLM/embedding 接入 | 双端点解耦：chat 走 DeepSeek（OpenAI 兼容），embedding 走 SiliconFlow `BAAI/bge-m3`（1024 维）。**任一 key 缺失即该能力降级 devMode**（伪向量/模板回答），本地零成本可演示全链路 |
| D-03 | 流式接口形态 | `POST /ai/ask` 返回 SSE 流，前端 fetch + ReadableStream 消费。**不用 GET + EventSource**——EventSource 无法携带 Authorization header，JWT 鉴权体系下不可用 |
| D-04 | 知识库文件 | purpose 新增 `knowledge`（与 attachment 区分）；格式 v1 支持 txt/md/pdf（pdf 用 pdf-parse）；删除文档只删 chunks，原 files 文件保留 |
| D-05 | 摄入管线 | BullMQ 新队列 `ai-ingest`；队列降级（无 REDIS_URL）时**同步执行同一份管线**，不标 failed |
| D-06 | 检索口径 | topK=5（`AI_RETRIEVAL_TOP_K`）、余弦相似度、相似度下限 0.15；`$queryRaw` 参数化 SQL，**tenant_id 过滤写死在 SQL 里**（raw SQL 不经过租户扩展，宁粗勿漏） |
| D-07 | 计量口径 | `ai_messages.status='succeeded'` 且自然月（UTC）；预扣/回退模型保证并发原子（见 15） |
| D-08 | 配额原子性 | `usage_monthly` 条件 UPDATE 预扣（`used+1 WHERE used<limit`），流式失败回退；稳态 used = 当月成功次数 |
| D-09 | 配额范围 | M4 只装 AI 闸门 + AI 用量；存储/席位执行点随 M5 订阅权益联动 |
| D-10 | 权限 | 知识库上传/删除 owner/admin；问答全员 |
| D-11 | SSE 范围 | M4 的 SSE 仅限 AI 流式回答；通知实时推送归 M5 |
| D-12 | 前端 | 单页双 Tab（问答/知识库），知识库 Tab 按角色显隐；复用既有路由与 robot 图标 |

## 3. 架构与数据流

```
上传（presign purpose=knowledge）→ POST /ai/documents → ai-ingest 队列
  → Worker：读原文（local 直读 / COS presign fetch）→ 抽文本（txt/md/pdf-parse）
  → chunkText 切分（段落+标题边界，800 字/片）→ 批量 embed → $queryRaw 落 ai_chunks
  → 回填 status=ready + chunk_count；失败 → failed + errorMessage

POST /ai/ask：配额预扣（usage_monthly 条件 UPDATE）
  → 会话归属校验/建会话（title=首问截断）→ ai_message(streaming)
  → 问题向量 → pgvector 余弦 topK（SQL 显式 tenant_id 过滤）→ citations
  → SSE：citation → delta×N（AiLlmService.streamAnswer）→ done（回填 answer/succeeded + 余量）
  → 失败：message=failed + 配额回退 + error 帧
```

## 4. 契约要点（`packages/shared/src/contracts/ai.ts`）

- `AiStreamEvent` 判别联合：`citation`（conversationId/messageId/citations）→ `delta`（text）→ `done`（messageId/usage）；`error`（code/message）为失败终帧
- `AiCitation { documentId, chunkId, score, excerpt }`；历史消息经 `GET /ai/conversations/:id/messages` 回读
- `QUOTA_LIMITS.aiQueriesPerMonth.free = 20`（M5 扩展套餐档位）

## 5. 端点

| 端点 | 权限 | 说明 |
|------|------|------|
| `POST /ai/documents` | owner/admin | 绑定 knowledge 文件并启动摄入 |
| `GET /ai/documents` | 全员 | 列表（fileName join files） |
| `DELETE /ai/documents/:id` | owner/admin | chunks 级联删 + 审计 |
| `GET /ai/usage` | 全员 | `{used, limit}` |
| `GET /ai/conversations` · `GET /ai/conversations/:id/messages` | 全员 | 本人会话/消息 |
| `POST /ai/ask` | 全员 | SSE 流式问答（201 + text/event-stream） |

## 6. 验收（AC）

1. 上传 txt/md/pdf 后列表出现 processing → ready（chunkCount>0）
2. 提问返回的答案引用了文档片段（citations.excerpt 可回指原文）
3. 租户 B 的内容绝不进入租户 A 的检索结果（e2e 锁：词面完全一致也命中不了）
4. SSE 事件时序固定 citation → delta → done；error 为失败终帧且不计用量
5. 配额超限 403 `QUOTA_EXCEEDED_AI`，文案含升级引导
6. 会话历史与消息可回读，会话归属他人 → 404
7. 无 AI key 时全链路可演示（devMode），chat/embedding 互不绑定
8. 队列降级时摄入同步完成，不标 failed

## 7. 测试

- api 单测 14 例：chunkText 边界（标题/硬切/空文本）、文档管理 404 语义、配额预扣/回退、会话归属、SQL tenant_id 静态断言、SSE 事件序列
- web 单测 2 例：SSE 跨块半帧解析、403 归一错误
- e2e 5 例：摄入全链路、SSE 帧序与用量 +1、跨租户隔离、历史回读、配额 403

## 8. 实现约束与既知事项

1. **ivfflat 索引未建**：Prisma 把 Unsupported(vector) 列上的索引当「未知索引」，每次 `migrate dev` 会生成 DROP 迁移反复删除。演示量级（数百 chunk）顺序扫描足够；量级增大后按部署手册手工重建（migration 内已注释说明）。
2. **向量维度 1536 → 1024**：bge-m3 输出 1024 维，趁零数据期改列（migration 手写 ALTER）。
3. **tokensIn/tokensOut 暂为 null**：真调模式的 usage 统计留待后续（字典允许 null）。
4. **devMode 口径**：伪向量是「词面相似」而非语义相似；模板回答记 `succeeded`（额度耗尽流程可演示）。
5. **e2e 强制 devMode**：`test/setup-env.ts` 用空串覆盖 AI key（ConfigModule 会回填被 delete 的键）；并行下队列任务可能被任意 spec 进程的 Worker 消费，必须全进程 devMode。
6. **租户扩展陷阱**：无 where 的 `findMany` 会被扩展当 create 注入 data——`listDocuments` 显式 `where: {}`。

## 9. 修订 v1.1：会话历史管理（删除对话 + 新建对话）

背景：M4 已交付会话历史侧栏（搜索 + 按时间分组 + `take: 50`）与 `GET /ai/conversations(/:id/messages)`；本修订补「删除对话」「新建对话」两个缺口。会话标题仍为首问前 100 字符截断，不做重命名。

### 9.1 决策记录（D-xx，2026-12-21 确认）

| # | 决策 | 结论 | 要点 |
|---|------|------|------|
| 1 | 新建对话形态 | **不建接口，纯前端** | 「新建」按钮仅将 `conversationId` 置 null 进入新会话态，首问时由 ask 隐式创建（复用现有机制）。不预建空会话，避免侧栏积累无内容脏会话 |
| 2 | 删除方式 | **硬删除** | 会话与消息级联删除，无回收站语义。用户级轻数据，软删成本不成比例 |
| 3 | 归属校验 | 沿用既有语义 | `where { id, userId }`，非本人与不存在同一 404 不泄露存在性；租户隔离由 scope 白名单自动带上 |
| 4 | 删除交互 | **Popconfirm 二次确认** | 会话项 hover 显示删除图标 + Popconfirm；删除当前打开的会话 → `conversationId` 置 null 回新会话空态，侧栏 invalidateQueries 刷新 |
| 5 | 审计 | **不记 audit_logs** | 会话是用户级轻数据、无合规语义；documents 删除记审计是因涉及存储资产与摄入数据 |
| 6 | 列表上限与搜索 | 不动 | `take: 50` + 前端本地 title 过滤保持现状；后端搜索/分页如需另立项 |
| 7 | 测试范围 | api 单测 + e2e，web 不加单测 | api：归属校验 / 级联删除；e2e：删他人 404、删后 messages 404、列表不再含该会话 |

### 9.2 接口

- `DELETE /ai/conversations/:id`：
  - 先 `findFirst({ where: { id, userId } })` 定归属 → 未命中 404 `NOT_FOUND`；
  - 命中后 `delete` 会话单语句完成——ai_messages 的 FK 已是 `ON DELETE CASCADE`（m4_ai_domain 迁移实锤），消息由数据库级联清空，无需显式 deleteMany/事务；
  - 不加 `@Roles`（会话是用户级数据，本人即可删，与 GET conversations 同口径）；不记 `@Audit`。

### 9.3 验收补充（AC-9 ~ AC-11）

9. 删除本人会话后：列表不再含；`GET /conversations/:id/messages` 404
10. 删除他人会话 → 404，且不产生任何删除副作用
11. 「新建对话」后首问创建新会话，旧 conversationId 不再续写

### 9.4 测试

- api 单测 +2 例：删除归属校验（他人 404）、级联删除（messages 清空）
- e2e +2 例：删除后列表与 messages 状态、跨用户删除 404 无副作用
- web：不加单测（hover/Popconfirm 交互轻，e2e 与手测覆盖）

### 9.5 实际与方案的偏差（v1.1 实施后补）

1. §9.2 落定即按实现修正：删除用 DB 级联单语句（FK ON DELETE CASCADE 实锤），弃「显式 deleteMany + 事务」——更简且语义相同；单元测试锁 `delete({ where: { id } })` 形态。
2. 新建对话按钮在流式回答进行中禁用（`disabled={streaming}`）：避免中断流后「收养会话」竞态；停止流式后可点。
3. 删除图标用 `opacity-0 → group-hover:opacity-100`（而非 invisible/visible）：保留占位避免 hover 时标题挤压跳动。
4. e2e 实际 3 例（比 §9.4 的 2 例多一例）：补「member 删自己的会话（无 @Roles 门槛）」——同租户跨 userId 与本人删除各一例已覆盖，第三例锁用户级数据的口径。
5. 验证结果：lint+typecheck 6/6、单测 api 7/7（该文件）、web 全绿、e2e 39/39（含新增 ai-conversations 3 例）。
