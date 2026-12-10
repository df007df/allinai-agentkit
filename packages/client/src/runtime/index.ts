// Contract face: capabilities, unified event vocabulary, journal rows.
export {
  AGENT_DEFINITIONS,
  type AgentCapabilities,
  type AgentDefinition,
  type AgentSessionModelOption,
  type ModelCatalogResult,
} from "./contract/agent-definition.js";
export { boundedPayload, isBoundedPayload, DEFAULT_PAYLOAD_HEAD_BYTES, type BoundedPayload } from "./contract/bounded-payload.js";
export {
  isJournalItemBody,
  isRuntimeEvent,
  RUNTIME_EVENT_TYPES,
  type ApprovalRequestBody,
  type JournalApprovalBody,
  type JournalDiffBody,
  type JournalFrameBody,
  type JournalItemBody,
  type JournalMessageBody,
  type JournalQuestionBody,
  type JournalStatusBody,
  type JournalToolCallBody,
  type JournalTurnBody,
  type RuntimeEvent,
  type RuntimeEventType,
} from "./contract/events.js";

// Shared: assembler (only owner of journal identities/lifecycle), projection.
export {
  JournalAssembler,
  type AssembledApproval,
  type AssembledRow,
  type AssembledSessionUsage,
  type AssembledTurn,
  type JournalSnapshot,
} from "./shared/assembler.js";
export { projectRuntimeEvent, runtimeOutcomeEvents } from "./shared/projection.js";
export { EventQueue } from "./shared/event-queue.js";
export {
  PLATFORM_EVENT_TYPES,
  isPlatformEvent,
  isTerminalPlatformEvent,
  platformErrorEvent,
} from "./shared/platform-event.js";
export {
  probeCli,
  defaultWhich,
  type WhichFn,
} from "./shared/cli-probe.js";

// Transport types + manager.
export {
  PLATFORM_IDS,
  type PlatformAdapter,
  type PlatformEvent,
  type PlatformId,
  type PlatformProbe,
  type PlatformRunInput,
  type RunnerManager,
  type ToolEventPayload,
  type ApprovalRequestPayload,
} from "./types.js";
export {
  createRunnerManager,
  InProcessRunnerManager,
  platformChildEnv,
  type PlatformAdapterLookup,
  type RunnerManagerOptions,
} from "./runner-manager.js";

// Track adapters.
export {
  createCodexAdapter,
  handshake as codexAppServerHandshake,
  type CodexAdapter,
  type CodexAdapterRunInput,
  type CreateCodexAdapterDeps,
} from "./codex/adapter.js";
export {
  openCodexAppServer,
  readLines as readJsonLines,
  type AppServerConnection,
  type CodexServerRequest,
} from "./codex/app-server-connection.js";
export {
  CODEX_APPROVAL_METHODS,
  codexApprovalRequest,
  codexItemBody,
  readThreadId,
  readTurnId,
  translateCodexNotification,
} from "./codex/translator.js";
export {
  createClaudeAdapter,
  type ClaudeAdapter,
  type ClaudeAdapterRunInput,
  type CreateClaudeAdapterDeps,
} from "./claude/adapter.js";
export {
  defaultClaudeSdkTransport,
  type ClaudePermissionResult,
  type ClaudeQueryOptions,
  type ClaudeSdkTransport,
} from "./claude/sdk-transport.js";
export { translateClaudeMessage } from "./claude/translator.js";
export {
  createPiAdapter,
  type CreatePiAdapterDeps,
  type PiAdapter,
  type PiAdapterRunInput,
} from "./pi/adapter.js";
export {
  openPiRpc,
  readPiLines,
  type PiCommand,
  type PiExtensionUiRequest,
  type PiRecord,
  type PiRpcConnection,
} from "./pi/rpc-connection.js";
export { piApprovalRequest, translatePiEvent } from "./pi/translator.js";
export { ZCODE_UNAVAILABLE_REASON, createZCodeAdapter, type ZCodeAdapter } from "./zcode/adapter.js";

// Registry.
export {
  createPlatformAdapterRegistry,
  type CreatePlatformAdapterRegistryDeps,
  type PlatformAdapterFor,
  type PlatformAdapterRegistry,
  type RegisteredPlatformAdapter,
} from "./registry.js";
