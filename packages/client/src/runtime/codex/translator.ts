import { boundedPayload } from "../contract/bounded-payload.js";
import type { ApprovalRequestBody, JournalItemBody, RuntimeEvent } from "../contract/events.js";

/**
 * Codex app-server translator: folds server notifications and server
 * requests into the unified RuntimeEvent vocabulary. Dialect knowledge
 * lives here and nowhere else.
 *
 * Notification vocabulary (codex-cli 0.167+): thread/started, turn/started,
 * turn/completed, item/started|updated|completed, item/agentMessage/delta,
 * item/reasoning/textDelta, error, warning. Approval requests ride the
 * JSON-RPC server→client channel: item/commandExecution/requestApproval,
 * item/fileChange/requestApproval and their legacy aliases.
 */

export const CODEX_APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "execCommandApproval",
  "applyPatchApproval",
]);

/** Server requests the adapter answers safely itself (never surfaced as approvals). */
export const CODEX_IGNORED_SERVER_REQUESTS: ReadonlyMap<string, unknown> = new Map([
  ["item/permissions/requestApproval", { permissions: {}, scope: "turn", strictAutoReview: true }],
  ["item/tool/call", { contentItems: [], success: false }],
  ["mcpServer/elicitation/request", { action: "decline", content: null, _meta: null }],
  ["account/chatgptAuthTokens/refresh", { error: "not supported" }],
]);

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Codex thread id: `thread.id` or a flat `threadId`. */
export function readThreadId(payload: Record<string, unknown>): string | undefined {
  return string(record(payload.thread).id) ?? string(payload.threadId);
}

/** Codex turn id: `turn.id` or a flat `turnId`. */
export function readTurnId(payload: Record<string, unknown>): string | undefined {
  return string(record(payload.turn).id) ?? string(payload.turnId);
}

function itemId(payload: Record<string, unknown>): string | undefined {
  return string(record(payload.item).id) ?? string(payload.itemId);
}

function now(): number {
  return Date.now();
}

/** Translates a notification into zero or more unified events. */
export function translateCodexNotification(
  method: string,
  params: Record<string, unknown>,
): RuntimeEvent[] {
  switch (method) {
    case "thread/started": {
      // Thread identity is transport-level (init); nothing to journal here.
      return [];
    }
    case "turn/started": {
      const turn = readTurnId(params);
      return [{ type: "turn.open", ...(turn ? { turn } : {}), at: now() }];
    }
    case "turn/completed": {
      const turn = readTurnId(params);
      const usage = record(params.usage);
      const events: RuntimeEvent[] = [];
      const inputTokens = number(usage.input_tokens) ?? number(usage.inputTokens);
      const outputTokens = number(usage.output_tokens) ?? number(usage.outputTokens);
      if (inputTokens !== undefined || outputTokens !== undefined) {
        events.push({
          type: "context.usage",
          inputTokens: inputTokens ?? 0,
          outputTokens: outputTokens ?? 0,
          at: now(),
        });
      }
      events.push({
        type: "turn.end",
        ...(turn ? { turn } : {}),
        at: now(),
        state: "completed",
      });
      return events;
    }
    case "item/started":
    case "item/updated":
    case "item/completed": {
      const item = record(params.item);
      const id = itemId(params) ?? itemId(item);
      const body = codexItemBody(item, method === "item/completed");
      if (!body || !id) return [];
      return [
        {
          type:
            method === "item/started"
              ? "item.open"
              : method === "item/completed"
                ? "item.close"
                : "item.update",
          item: id,
          body,
          at: now(),
        },
      ];
    }
    case "item/agentMessage/delta": {
      const delta = string(params.delta);
      if (!delta) return [];
      return [{ type: "text.delta", channel: "assistant", text: delta, at: now() }];
    }
    case "item/reasoning/textDelta":
    case "item/reasoning/summaryTextDelta": {
      const delta = string(params.delta) ?? string(params.text);
      if (!delta) return [];
      return [{ type: "text.delta", channel: "reasoning", text: delta, at: now() }];
    }
    case "error": {
      const message = string(params.message) ?? "codex error";
      return [
        { type: "session.ended", verdict: "failed", message, at: now() },
      ];
    }
    case "warning":
    case "configWarning":
    case "deprecationNotice": {
      const message = string(params.message) ?? method;
      return [{ type: "activity", text: message, at: now() }];
    }
    case "turn/diff/updated": {
      const unifiedDiff = string(params.unified_diff) ?? string(params.unifiedDiff);
      if (!unifiedDiff) return [];
      return [
        {
          type: "item.open",
          item: string(params.turnId) ? `diff:${string(params.turnId)}` : `diff:${Date.now()}`,
          body: { kind: "diff", path: "codex diff", patch: boundedPayload(unifiedDiff) },
          at: now(),
        },
      ];
    }
    case "thread/tokenUsage/updated": {
      const usage = record(params);
      const inputTokens = number(usage.input_tokens) ?? number(usage.inputTokens);
      const outputTokens = number(usage.output_tokens) ?? number(usage.outputTokens);
      if (inputTokens === undefined && outputTokens === undefined) return [];
      return [
        {
          type: "context.usage",
          inputTokens: inputTokens ?? 0,
          outputTokens: outputTokens ?? 0,
          at: now(),
        },
      ];
    }
    default: {
      return [
        {
          type: "provider.frame",
          frameKind: method,
          payload: boundedPayload(JSON.stringify({ method, params })),
          at: now(),
        },
      ];
    }
  }
}

/** Builds a journal body from one codex item snapshot. */
export function codexItemBody(
  item: Record<string, unknown>,
  completed: boolean,
): JournalItemBody | null {
  const itemType = string(item.type) ?? string(item.item_type) ?? "unknown";
  const state: "running" | "completed" | "failed" =
    item.status === "failed"
      ? "failed"
      : completed
        ? "completed"
        : "running";
  switch (itemType) {
    case "agent_message":
    case "assistant_message": {
      return { kind: "message", role: "assistant", text: string(item.text) ?? "" };
    }
    case "reasoning": {
      return { kind: "status", text: string(item.text) ?? "reasoning" };
    }
    case "command_execution":
    case "exec_command": {
      const output = string(item.aggregated_output) ?? string(item.output) ?? "";
      return {
        kind: "tool-call",
        name: "command_execution",
        callId: string(item.id) ?? string(item.call_id),
        state,
        input: string(item.command) ?? "",
        output: output ? boundedPayload(output) : undefined,
        exitCode: item.exit_code === null ? null : number(item.exit_code),
      };
    }
    case "file_change":
    case "patch_apply": {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const paths = changes
        .map((change) => string(record(change).path))
        .filter((path): path is string => Boolean(path));
      const diffText = string(item.unified_diff) ?? paths.join("\n");
      return {
        kind: "diff",
        path: paths.length > 0 ? paths.join(", ") : string(item.path) ?? "file change",
        patch: boundedPayload(diffText),
      };
    }
    case "mcp_tool_call":
    case "tool_call": {
      return {
        kind: "tool-call",
        name: string(item.tool) ?? string(item.name) ?? itemType,
        callId: string(item.id) ?? string(item.call_id),
        state,
        input: item.arguments ?? item.input,
        output: string(item.output) ? boundedPayload(String(item.output)) : undefined,
      };
    }
    case "error": {
      return { kind: "status", text: string(item.message) ?? "codex error" };
    }
    default: {
      // Unknown item types still get a bounded row: never drop traffic.
      return {
        kind: "frame",
        frameKind: `item:${itemType}`,
        payload: boundedPayload(JSON.stringify(item)),
      };
    }
  }
}

export type CodexApprovalRequest = {
  requestId: number | string;
  body: ApprovalRequestBody;
  /** The decision reply codex expects: {decision: "accept" | "decline"}. */
  replyFor(decision: "allow" | "deny"): { decision: "accept" | "decline" };
};

/** Builds the in-band approval payload from one server→client request. */
export function codexApprovalRequest(
  request: { id: number | string; method: string; params: Record<string, unknown> },
): CodexApprovalRequest | null {
  if (!CODEX_APPROVAL_METHODS.has(request.method)) return null;
  const params = request.params;
  const command = string(params.command);
  const reason = string(params.reason);
  const title =
    request.method === "item/fileChange/requestApproval" || request.method === "applyPatchApproval"
      ? "Apply file change?"
      : "Execute command?";
  return {
    requestId: request.id,
    body: {
      title,
      toolName:
        request.method === "item/fileChange/requestApproval" || request.method === "applyPatchApproval"
          ? "file_change"
          : "command_execution",
      input: command ?? params,
      ...(reason ? { detail: reason } : {}),
    },
    replyFor: (decision) => ({ decision: decision === "allow" ? "accept" : "decline" }),
  };
}
