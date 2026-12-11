import type { BoundedPayload } from "./bounded-payload.js";
import { isBoundedPayload } from "./bounded-payload.js";

/**
 * Unified journal row vocabulary — the narrow waist every track translator
 * folds its dialect into. Item bodies are full snapshots: an update replaces
 * the body wholesale, and a settled (closed) row never regresses.
 * Shape mirrors Orca's agent journal model, sized for agentkit runs.
 */

/** Bounded, typed fallback for vendor traffic the translator has no row for. */
export type JournalFrameBody = {
  kind: "frame";
  frameKind: string;
  payload: BoundedPayload;
};

export type JournalMessageBody = {
  kind: "message";
  role: "user" | "assistant";
  text: string;
};

export type JournalToolCallBody = {
  kind: "tool-call";
  name: string;
  callId?: string;
  state: "running" | "completed" | "failed";
  input?: unknown;
  output?: BoundedPayload;
  /** Exit code for command executions that report one. */
  exitCode?: number | null;
};

export type JournalDiffBody = {
  kind: "diff";
  path: string;
  patch: BoundedPayload;
};

export type JournalApprovalBody = {
  kind: "approval";
  /** The protocol request id a decision answers; rows stay self-identifying on replay. */
  requestId: string;
  title: string;
  toolName?: string;
  /** Tool input snapshot for the deciding human, bounded like any payload. */
  input?: unknown;
  detail: string | null;
  /** In-band approval lifecycle: pending until answered or withdrawn. */
  state: "pending" | "resolved" | "withdrawn";
  decision?: "allow" | "deny";
  reason?: string;
};

export type JournalQuestionBody = {
  kind: "question";
  question: string;
  options: readonly string[];
  state: "pending" | "resolved" | "withdrawn";
  answer?: string;
};

export type JournalStatusBody = {
  kind: "status";
  text: string;
};

export type JournalTurnBody = {
  kind: "turn";
  state: "running" | "completed" | "interrupted";
  durationMs?: number;
};

export type JournalItemBody =
  | JournalFrameBody
  | JournalMessageBody
  | JournalToolCallBody
  | JournalDiffBody
  | JournalApprovalBody
  | JournalQuestionBody
  | JournalStatusBody
  | JournalTurnBody;

export function isJournalItemBody(value: unknown): value is JournalItemBody {
  if (typeof value !== "object" || value === null) return false;
  return ["frame", "message", "tool-call", "diff", "approval", "question", "status", "turn"].includes(
    (value as JournalItemBody).kind,
  );
}

/**
 * Approval request carried on `request.open`. `request` is the in-band
 * request id a host answers with allow/deny; the track adapter owns the
 * protocol reply and never fabricates an answer on its own.
 */
export type ApprovalRequestBody = {
  title: string;
  toolName?: string;
  /** Tool input snapshot for the deciding human. */
  input?: unknown;
  detail?: string | null;
  /** Question-style asks carry options; approvals leave it empty. */
  options?: readonly string[];
};

/**
 * The unified runtime event vocabulary. Track translators emit these;
 * the shared assembler is the only component that owns turn/item
 * identities and lifecycle rules. Only `turn.open` creates turns.
 */
export type RuntimeEvent =
  | { type: "input.accepted"; clientMessageId: string; at: number }
  /** Mints a turn; the assembler rejects items before the first turn.open. */
  | { type: "turn.open"; turn?: string; at: number }
  | {
      type: "turn.end";
      turn?: string;
      at: number;
      state: "completed" | "interrupted";
      durationMs?: number;
    }
  | { type: "item.open"; item: string; body: JournalItemBody; at: number }
  /** Full snapshot; settled items ignore late updates. */
  | { type: "item.update"; item: string; body: JournalItemBody; at: number }
  /** Terminal snapshot; settles the item. */
  | { type: "item.close"; item: string; body: JournalItemBody; at: number }
  | {
      type: "text.delta";
      /** Absent: an anonymous assistant stream; the assembler mints one item per stream. */
      item?: string;
      channel: "assistant" | "reasoning";
      text: string;
      at: number;
    }
  /** Final text overrides accumulated deltas. */
  | { type: "text.close"; item?: string; text?: string; at: number }
  | { type: "request.open"; request: string; body: ApprovalRequestBody; at: number }
  /** Withdraws only unanswered requests. */
  | { type: "request.withdrawn"; request: string; at: number }
  /** The human's decision landed; journals the approval row's outcome. */
  | {
      type: "request.resolved";
      request: string;
      decision: "allow" | "deny";
      reason?: string;
      at: number;
    }
  | {
      type: "context.usage";
      inputTokens: number;
      outputTokens: number;
      at: number;
    }
  | { type: "activity"; text: string; at: number }
  /** Bounded fallback for unmodeled vendor traffic — never a raw passthrough. */
  | { type: "provider.frame"; frameKind: string; payload: BoundedPayload; at: number }
  | {
      type: "session.ended";
      verdict: "completed" | "failed" | "interrupted";
      message?: string;
      at: number;
    };

export const RUNTIME_EVENT_TYPES = [
  "input.accepted",
  "turn.open",
  "turn.end",
  "item.open",
  "item.update",
  "item.close",
  "text.delta",
  "text.close",
  "request.open",
  "request.withdrawn",
  "request.resolved",
  "context.usage",
  "activity",
  "provider.frame",
  "session.ended",
] as const;

export type RuntimeEventType = (typeof RUNTIME_EVENT_TYPES)[number];

export function isRuntimeEvent(value: unknown): value is RuntimeEvent {
  if (typeof value !== "object" || value === null) return false;
  const type = (value as RuntimeEvent).type;
  if (!RUNTIME_EVENT_TYPES.includes(type as RuntimeEventType)) return false;
  if (typeof (value as RuntimeEvent).at !== "number") return false;
  if (type === "provider.frame") {
    return (
      typeof (value as Extract<RuntimeEvent, { type: "provider.frame" }>).frameKind === "string" &&
      isBoundedPayload((value as Extract<RuntimeEvent, { type: "provider.frame" }>).payload)
    );
  }
  if (type === "item.open" || type === "item.update" || type === "item.close") {
    return isJournalItemBody((value as Extract<RuntimeEvent, { type: "item.close" }>).body);
  }
  if (type === "request.open") {
    const body = (value as Extract<RuntimeEvent, { type: "request.open" }>).body;
    return typeof body === "object" && body !== null && typeof body.title === "string";
  }
  return true;
}
