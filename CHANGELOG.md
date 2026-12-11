# Changelog

## Unreleased

### 生命周期信号整体退役：wire 只剩 journal 行帧 + 宿主投影 status 帧（Orca 同构收尾）

- 删除 wire 契约中的 9 种生命周期事件（received/running/awaiting_approval/progress/done/failed/cancelled/rejected/recovery_required）及其载荷形态维度（eventType）；`event.push` 更名为 `frame.push`，协议版本 bump 至 4（两端同仓）。wire 上只剩两种 `ExecutionFrame`：**journal 帧**（item 键快照行 rows + 瞬时附加 session/usage/activity）与 **status 帧**（宿主投影的单一状态）。
- 投影语义参照 Orca 的 working/attention/idle 三值，按 agentkit 的 run 语义定为 `starting/working/attention/exited`，exited 附 outcome（completed/failed/cancelled/rejected/interrupted）；status 帧是完整当前态（含 prompt/runtime/toolName/approvalRequestId/policyApproval/runtimeSessionId），下游可随时中途接入。审批门（requireRunApproval）与工具确认都投影为 attention（后者带 toolName+approvalRequestId），决定落 journal 审批行。
- Hub 的 run 去重/退休重写：某执行的首帧退休 run offer（证明 client 已接令），phase=exited 的 status 帧取消 cancel offer——不再有任何分支引用生命周期事件。Issues 调度、console 执行视图、可观察 store 全部改读帧。
- 「Only turn.open creates turns / assembler owns identities」落到契约与实现：turn/item 身份与生命周期规则唯一收敛在 JournalAssembler，translator 只认领 provider key（此前 capability 进度由 supervisor 直接记账，现也 mint 成 status 行）。
- 下游同步：console 时间线/徽章改按帧（journal·tool-call / status·attention），审批卡读审批行与 attention 状态帧；session recorder 改记归一化运行流本身（无生命周期视图）。
- site 事件模型章节同步；3 个 web host dev:false 跳过用例原因不变（无 .next 构建产物时跳过）。

### wire 内容收敛为 item 键快照行（对齐 Orca 上层取证）

- 取证 Orca journal 之上的上层（`agent-session-wire.ts`）：wire 上流动的是 **journal 行批量**（`AgentSessionJournalBatch`：「cursor-qualified current reduced states, not deltas」，item 键快照行）+ **主机投影状态**（`working/attention/idle` 单值），没有「生命周期 × 内容维度」矩阵；远程轨（orcad/runtime RPC）也走同一订阅。
- 据此收敛 wire 内容维度：progress 的 eventType 从 8 种匿名内容类型收敛为 4 种载荷形态 **row / usage / activity / session**；text_delta/thinking_delta/tool/approval_request/provider.frame/init 退役。文本不再以裸 delta 上网，改发累计修订的 message 行；tool/diff/审批/轮次/frame 全部为 item 键快照行（`WireJournalRow`：itemId · turn · revision · body，settled 附加标志）；审批行带 `requestId`，决定落为 resolved/withdrawn 行（新增 `request.resolved` RuntimeEvent，补齐「决定不落 journal」的缺口）。
- 9 种执行生命周期信号保留为 run offer 状态机传输信号（Hub 水位去重/offer 退休依赖；Orca 无 run 概念，诚实标注为 agentkit 自创、暂无对应物）。协议版本 bump 至 3（两端同仓）。
- Console 审批卡直接读审批行 body；时间线徽章改用 `progress·row`。
- site 文档事件模型章节按上述取证结论重写，保留/调整结论附 Orca 源码出处。

### P3 运行时重构：窄腰契约面 + 四轨协议接入（旧 CLI adapter 与 hooks 审批整体退役）

- `packages/client/src/runtime/` 重排为「契约面 + 共享层 + 每轨一个目录」：`contract/`（AgentCapabilities/AgentDefinition 能力声明、统一 RuntimeEvent 词汇表 15 种判别联合、journal 行模型 8 种 body）、`shared/`（JournalAssembler 唯一管理 turn/item 身份与生命周期、RuntimeEvent→传输事件投影、有界 BoundedPayload head+sha256+truncated）、`codex/`、`pi/`、`claude/`、`zcode/`。
- PlatformEvent 从「7 类 + 无类型 payload」升级为判别联合；`vendor` 裸透传退役，改为有界 `provider.frame`（head + byteLength + sha256 + truncated）。新增 `approval_request`/`usage`/`activity` 传输事件类型。
- 带内审批全面替代外挂钩子：Codex 走 app-server `item/commandExecution|fileChange/requestApproval` 请求-响应；Pi 走 `--mode rpc` 的 `extension_ui` 请求/响应事件对；Claude 走 claude-agent-sdk `canUseTool`；zcode 维持 fail-closed（拒绝危险操作并如实上报，不伪造审批）。删除 claude-hooks、codex-hooks、codex-hooks-trust、pi-approval-extension 与 tool-approval HTTP bridge（control-http）；system-plugin 不再携带任何 hook 组件并清理旧安装的遗留 hook 文件。控制台决策链路不变：respond_tool_approval → supervisor → runner → adapter 协议回复。
- 会话恢复：Codex `thread/resume`、Pi `--session`、Claude SDK `resume`；新增 `workspace/session-replay.ts`，recorder 的 events.jsonl 作为主机侧重放事实源（provider 原生恢复为主、重放兜底）。
- RunnerManager：`approval_request` 挂起期间 stall/total 看门狗让位，可配 `approvalTimeoutMs`；`respondToolApproval` 路由进 owning adapter 的协议回复路径。
- 模型列举：`AgentSessionModelOption` 行模型 + 各轨协议级 probe（Codex `model/list` 分页、Pi `get_available_models`），库形态不做缓存/TTL。
- 删除旧 CLI adapter（claude/codex/pi + 三个 *-cli 事件映射文件）。Claude 改走 claude-agent-sdk（传输层可注入，协议级测试用 fake transport）。

### 测试基建

- 测试运行器从 node:test 迁移到 vitest 5：测试文件统一 vitest 入口（断言保留 `node:assert/strict`），新增根级 `vitest.config.ts`（30s 超时、forks 池），`pnpm test` / `pnpm test:web` 改为 `vitest run`。web host 的 dev:false 用例在没有 next 生产构建（`.next`）的 checkout 上自动跳过，跑一次 `pnpm build` 后恢复执行。
- 新增协议级测试：Codex app-server JSON-RPC（请求-响应/审批/取消/模型分页，node stub server）、Pi rpc（turn 流/extension_ui 审批/--session、rpc stub）、Claude（canUseTool/resume，fake transport）、zcode fail-closed、assembler 快照语义。

## 0.6.1 — 2026-10-04

- 重写项目首页介绍，按七组使用场景说明主要功能、解决的问题与提供的方案。
- 统一官网、完整文档和插件文档的项目定位、功能分组与操作指引。
- 补充 CLI 使用示例与配置说明，修正移动端文档导航布局。
- 更新 Hub 与 Client npm 包说明及所有当前版本标记。

## 0.6.0 — 2026-10-04

- 将原 `@allin-ai/agentkit` 拆分为两个独立公开包：`@allin-ai/agentkit-hub` 提供 Hub SDK、Console、Issues、React UI 与预构建 Next.js 控制台；`@allin-ai/agentkit-client` 提供本地 Client、执行器、插件与 CLI。
- Hub 主入口仅加载 SDK 与协议。Client 的生产依赖仅包含 `ws`；两个包没有相互的生产依赖，公共协议源码分别编译，不发布第三个共享包。
- Hub 控制台改用 `allinai-agentkit-hub web`，支持 `--port`、`--host`、绝对路径 `--config-dir` 与源码开发用的 `--dev`。原 `agentkit-web` 合并到 Hub 包。
- 官方控制台将授权和 Issues 分别保存到 `tokens.db`、`issues.db`，重启后保留授权、Issue 状态与评论。
- 修复 Console 对 SSE 观察消息的解析，使 Client 注册、心跳、项目清单与执行事件在页面实时更新。
- 更新安装脚本、CLI 手册和 Pages 文档，增加双包产物校验与同一提交的发布重试检查。

### 从旧包迁移

```bash
npm uninstall -g @allin-ai/agentkit @allin-ai/agentkit-web
npm install -g @allin-ai/agentkit-client @allin-ai/agentkit-hub
allinai-agentkit-hub web
```

Hub、Console、Issues 的导入改为 `@allin-ai/agentkit-hub/...`；本地 Client 的导入改为 `@allin-ai/agentkit-client/...`。将 `allinai-agentkit web` 替换为 `allinai-agentkit-hub web`。其他 Client 命令、v2 wire 协议与默认数据目录 `~/.allinai/agent` 保持兼容。
