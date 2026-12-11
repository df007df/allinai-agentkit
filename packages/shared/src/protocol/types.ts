export const CLIENT_RUNTIME_IDS = ["codex", "claude", "pi", "zcode"] as const;

export type RuntimeId = (typeof CLIENT_RUNTIME_IDS)[number];

/** Structured input passed to a platform adapter; runtime-specific validation is adapter-owned. */
export type AgentInput = Record<string, unknown>;

export type ClientCommand =
  | {
      kind: "agent.run";
      commandId: string;
      executionId: string;
      taskId: string;
      attempt: number;
      runtime: RuntimeId;
      payload: AgentInput;
    }
  | {
      kind: "capability.invoke";
      commandId: string;
      executionId: string;
      taskId: string;
      attempt: number;
      capabilityId: string;
      input: Record<string, unknown>;
    }
  | { kind: "cancel"; commandId: string; executionId: string }
  | {
      kind: "respond_tool_approval";
      commandId: string;
      executionId: string;
      requestId: string;
      decision: "allow" | "deny";
      reason?: string;
    }
  | {
      /** Approver UI verdict on a locally policy-gated execution. */
      kind: "respond_policy_approval";
      commandId: string;
      executionId: string;
      decision: "allow" | "deny";
      reason?: string;
    };

/**
 * Host-projected execution lifecycle, Orca 同构：内容全部住在 journal 行里，
 * 生命周期是宿主投影出的单一 status，独立帧供下游读状态。值域参照 Orca 的
 * working/attention（agentkit 用 starting/exited 替换无业的 idle——run 有终局）。
 */
export const EXECUTION_PHASES = [
  "starting",
  "working",
  "attention",
  "exited",
] as const;

export type ExecutionPhase = (typeof EXECUTION_PHASES)[number];

/** Terminal outcomes; present only on phase "exited". */
export const EXECUTION_OUTCOMES = [
  "completed",
  "failed",
  "cancelled",
  "rejected",
  "interrupted",
] as const;

export type ExecutionOutcome = (typeof EXECUTION_OUTCOMES)[number];

/**
 * The single projected status for one execution: derived by the host from the
 * journal rows and its own run state — never a journal row itself (Orca:
 * "Host-projected list status avoids client transcript replay").
 */
export type ProjectedExecutionStatus = {
  phase: ExecutionPhase;
  /** Present only on phase "exited". */
  outcome?: ExecutionOutcome;
  /** Human-readable reason (policy denial, failure, interruption). */
  reason?: string;
  /** What the run was asked to do (Orca carries latestPrompt on status). */
  prompt?: string;
  runtime?: RuntimeId;
  /** working/attention: the tool the run is currently inside. */
  toolName?: string;
  /** attention: the pending in-band approval's requestId. */
  approvalRequestId?: string;
  /** attention: run-approval policy gate descriptor. */
  policyApproval?: { runtime: RuntimeId; prompt: string };
  /** Platform session descriptor (resume handle) once the provider reports one. */
  runtimeSessionId?: string;
};

/** Additive ephemeral state riding journal frames (Orca rides the same class of
 * additive fields — activity, contextUsage — on its batches). */
export type ExecutionEphemerals = {
  session?: {
    runtimeSessionId: string;
    resumed?: boolean;
    cwd?: string;
    model?: string;
  };
  usage?: { inputTokens: number; outputTokens: number };
  activity?: { text: string };
};

/**
 * One sequenced frame for an execution. Two kinds only: journal frames carry
 * item-keyed snapshot rows plus additive ephemerals; status frames carry the
 * host-projected single status. `(executionId, eventSeq)` deduplicates.
 */
export type ExecutionFrame =
  | {
      executionId: string;
      eventSeq: number;
      kind: "journal";
      occurredAt: string;
      rows: ExecutionRow[];
      ephemerals?: ExecutionEphemerals;
    }
  | {
      executionId: string;
      eventSeq: number;
      kind: "status";
      occurredAt: string;
      status: ProjectedExecutionStatus;
    };

/** Structurally validated journal row on the wire (body is track-contract data). */
export type ExecutionRow = {
  itemId: string;
  turn: string;
  revision: number;
  observedAt: number;
  settled?: true;
  body: Record<string, unknown>;
};

export type ExecutionFrameBatch = {
  type: "frame.push";
  frames: ExecutionFrame[];
};

/** Hub desired plugin state; installation remains a local client concern. */
export type PluginConfig = {
  id: string;
  gitUrl: string;
  ref?: string;
  enabled: boolean;
  runtimes?: RuntimeId[];
};

export type HubDownlink =
  | { type: "task.offer"; command: ClientCommand }
  | {
      type: "plugin.sync";
      revision: string;
      plugins: PluginConfig[];
      /** Query-only downlink: report inventory, apply no side effects. */
      inventoryQuery?: true;
    };

export type PluginSyncStatus = "applied" | "already_applied" | "failed";

/** Per-plugin sync result carried on plugin.sync.ack. */
export type PluginSyncEntry = {
  id: string;
  resolvedCommit: string;
  /** Local working-repository HEAD (differs from resolvedCommit when diverged). */
  localHead?: string;
  /** True when tracked edits or local commits blocked an automatic update. */
  diverged?: boolean;
  /** Commits the local HEAD is ahead of the target (0 when not ahead). */
  aheadCount?: number;
};

/** Local acknowledgement of a desired-state revision; it never carries a pluginSet task field. */
export type PluginSyncAcknowledgement = {
  type: "plugin.sync.ack";
  revision: string;
  status: PluginSyncStatus;
  plugins: PluginSyncEntry[];
  error?: { code: "plugin_sync_failed"; message: string };
};

/** Optional embedded-Hub registration surface for node health reporting. */
export type HubRuntimeRegistration = {
  runtimeId: string;
  displayName: string;
  protocolVersion: number;
};

export type HubRuntimeHeartbeat = { runtimeId: string };

/** A non-executing embedded Hub audit event. Client executions use ExecutionFrame. */
export type HubRuntimeEvent = {
  sessionId: string;
  seq: number;
  kind: string;
  ts: string;
  payload: unknown;
};

export type PlatformInventoryEntry = {
  platform: RuntimeId;
  installed: boolean;
  version: string | null;
  reason?: string;
};

/** One platform's dispatch outcome for a synced plugin, as reported in inventory. */
export type PluginDeliveryInventoryEntry = {
  platform: "claude" | "codex" | "pi" | "zcode";
  state: "installed" | "removed" | "skipped" | "failed";
  detail?: string;
};

export type PluginInventoryEntry = {
  id: string;
  gitUrl: string;
  ref?: string;
  enabled: boolean;
  status: "active" | "blocked" | "failed";
  resolvedCommit: string;
  installedAt: string;
  lastError?: string;
  /** Local working-repository HEAD (differs from resolvedCommit when diverged). */
  localHead?: string;
  /** True when tracked edits or local commits blocked an automatic update. */
  diverged?: boolean;
  /** Commits the local HEAD is ahead of the target (0 when not ahead). */
  aheadCount?: number;
  /** Per-platform dispatch outcome of the last sync (one entry per platform). */
  delivery?: PluginDeliveryInventoryEntry[];
};

/**
 * A locally registered project name as reported in inventory. Only the name
 * crosses the wire: Hub selection is by name, and the path stays client-local.
 */
export type ProjectInventoryEntry = {
  name: string;
};

export type InventoryReport = {
  type: "inventory.report";
  reportedAt: string;
  platforms: PlatformInventoryEntry[];
  plugins: PluginInventoryEntry[];
  projects: ProjectInventoryEntry[];
};
