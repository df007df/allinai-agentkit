/**
 * 转发到 `@allin-ai/agentkit-console`。
 *
 * 控制台 UI 已经搬成独立包（Hub 与桌面端共用同一份）。这里保留转发是为了
 * 不动 web 端的 import 路径 —— 那是 Next.js 的页面，拆包对它没有收益，
 * 多改一处就多一处会漂移的地方。
 *
 * 新代码请直接依赖 `@allin-ai/agentkit-console`。
 */
export {
  deriveExecutions,
  framesForExecution,
  type ExecutionView,
} from "@allin-ai/agentkit-console";
export {
  connectAgentEvents,
  type AgentEventStream,
  type AgentEventStreamOptions,
} from "@allin-ai/agentkit-console";
export {
  ConsoleApp,
  type ConsoleSection,
  PluginPanel,
  ExecutionList,
  ExecutionDetail,
  AuthorizeCard,
  ApprovalList,
  ExecutionApprovalList,
  RunForm,
  useAgentEvents,
  type ConsoleSnapshotFrame,
  type StreamStatus,
  type ToolApprovalView,
  type ToolApprovalObservationFrame,
  type ExecutionApprovalView,
  type ExecutionApprovalObservationFrame,
} from "@allin-ai/agentkit-console";
export { IssuesPanel, type IssuePanelStrings } from "@allin-ai/agentkit-console";
