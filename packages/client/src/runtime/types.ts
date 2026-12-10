import type { AgentSessionModelOption, ModelCatalogResult } from "./contract/agent-definition.js";
import type { BoundedPayload } from "./contract/bounded-payload.js";

/** The supported local execution platforms. */
export const PLATFORM_IDS = ["codex", "claude", "pi", "zcode"] as const;

export type PlatformId = (typeof PLATFORM_IDS)[number];

/**
 * Vendor-neutral input for one platform run. Runtime adapters own any further
 * platform-specific validation; this transport never turns these values into
 * executable arguments. `sessionDir` is a host hint naming where the session
 * recorder mirrors this run's records; adapters ignore it.
 */
export type PlatformRunInput = {
  platform: PlatformId;
  prompt: string;
  cwd?: string;
  sessionDir?: string;
  /** Provider-native session id from a previous run: resume instead of a fresh session. */
  sessionId?: string;
  model?: string;
  /** Maximum agent turns for this run. */
  maxTurns?: number;
  context?: Record<string, unknown>;
  /**
   * Active plugin repositories to deliver to the platform for this run.
   * Ignored by tracks whose plugins are preinstalled by the dispatcher.
   */
  pluginDirs?: string[];
};

/** Tool call progress on the transport stream. */
export type ToolEventPayload = {
  toolName: string;
  callId?: string;
  state: "running" | "completed" | "failed";
  toolInput?: unknown;
  output?: BoundedPayload;
  exitCode?: number | null;
};

/**
 * An in-band approval request. The human decision arrives later through
 * `RunnerManager.respondToolApproval` keyed by `requestId`; the adapter
 * owns the protocol reply. Nothing here decides on its own.
 */
export type ApprovalRequestPayload = {
  requestId: string;
  toolName: string;
  toolInput?: unknown;
  title?: string;
  detail?: string | null;
};

/**
 * The normalized transport event stream, a discriminated union. Every
 * adapter emits the same vocabulary; dialect specifics stay inside the
 * track translator. `provider.frame` is the bounded fallback for vendor
 * traffic with no precise counterpart — head + digest, never a raw
 * passthrough.
 */
export type PlatformEvent =
  | {
      type: "init";
      payload: {
        runtimeSessionId: string;
        resumed?: boolean;
        cwd?: string;
        model?: string;
      };
    }
  | { type: "text_delta"; payload: { text: string } }
  | { type: "thinking_delta"; payload: { text: string } }
  | { type: "tool"; payload: ToolEventPayload }
  /** An in-band approval request; the run parks until the decision lands. */
  | { type: "approval_request"; payload: ApprovalRequestPayload }
  | { type: "usage"; payload: { inputTokens: number; outputTokens: number } }
  | { type: "activity"; payload: { text: string } }
  | {
      type: "provider.frame";
      payload: { frameKind: string } & BoundedPayload;
    }
  | { type: "done"; payload?: { text?: string; runtimeSessionId?: string } & Record<string, unknown> }
  | { type: "error"; payload: { reason: string; message: string } & Record<string, unknown> };

export type PlatformProbe = {
  installed: boolean;
  version: string | null;
  reason?: string;
};

/** Platform track implementations are isolated from the Supervisor. */
export interface PlatformAdapter {
  readonly id: PlatformId;
  probe(): Promise<PlatformProbe>;
  start(
    input: PlatformRunInput,
    signal: AbortSignal,
  ): AsyncIterable<PlatformEvent>;
  /**
   * Delivers an in-band approval decision to a pending request this adapter
   * emitted. Unknown or already-settled request ids return false. Adapters
   * without in-band approval (fail-closed) may omit it.
   */
  respondApproval?(
    requestId: string,
    decision: "allow" | "deny",
    reason?: string,
  ): boolean;
  /**
   * Protocol-level model listing (AgentSessionModelOption rows). Adapters
   * without a listing probe may omit it.
   */
  listModels?(input?: { cwd?: string }): Promise<ModelCatalogResult>;
}

export type { AgentSessionModelOption, ModelCatalogResult };

/** Public execution boundary consumed by the Client Supervisor. */
export interface RunnerManager {
  start(
    executionId: string,
    input: PlatformRunInput,
  ): AsyncIterable<PlatformEvent>;
  cancel(executionId: string): Promise<void>;
  /**
   * Delivers a human tool-approval decision to the in-flight run. Unknown
   * or already-settled request ids are ignored; runs without in-band
   * approval support may omit it.
   */
  respondToolApproval?(
    executionId: string,
    requestId: string,
    decision: "allow" | "deny",
    reason?: string,
  ): void;
  /**
   * Finds the execution that owns a pending tool approval request id, for
   * callers that only know the id. Implementations without in-band
   * approval support may omit it.
   */
  ownerOfToolApproval?(requestId: string): string | null;
  /**
   * Resolves when every child owned by this manager has emitted close and
   * its process resources have been released. Older test doubles may omit it.
   */
  waitForIdle?(): Promise<void>;
}
