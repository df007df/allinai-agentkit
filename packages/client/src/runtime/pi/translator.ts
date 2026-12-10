import { boundedPayload } from "../contract/bounded-payload.js";
import type { ApprovalRequestBody, JournalItemBody, RuntimeEvent } from "../contract/events.js";
import type { PiExtensionUiRequest, PiRecord } from "./rpc-connection.js";

/**
 * Pi rpc translator: folds pi session events and extension_ui dialog
 * requests into the unified RuntimeEvent vocabulary.
 *
 * Session event vocabulary (pi JSON stream): session, message_update
 * (assistantMessageEvent text_delta / reason deltas), message_end,
 * toolcall* (execution start/update/end), agent_start/agent_end,
 * agent_settled, compaction events. Approval rides the extension_ui
 * request/response pair (select/confirm dialogs become ask-user moments).
 */

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function now(): number {
  return Date.now();
}

/** Translates one pi session event into zero or more unified events. */
export function translatePiEvent(event: PiRecord): RuntimeEvent[] {
  switch (event.type) {
    case "session": {
      // Session identity is transport-level (init); nothing to journal.
      return [];
    }
    case "message_update": {
      const update = record(event.assistantMessageEvent);
      const delta = string(update.delta) ?? string(update.text);
      if (!delta) return [];
      if (update.type === "text_delta") {
        return [{ type: "text.delta", channel: "assistant", text: delta, at: now() }];
      }
      if (update.type === "reasoning_delta" || update.type === "thinking_delta") {
        return [{ type: "text.delta", channel: "reasoning", text: delta, at: now() }];
      }
      return [];
    }
    case "message_end":
    case "message_start": {
      const message = record(event.message);
      if (string(message.role) !== "assistant") return [];
      const content = Array.isArray(message.content) ? message.content : [];
      const text = content
        .map((block) => record(block))
        .filter((block) => block.type === "text" && typeof block.text === "string")
        .map((block) => block.text as string)
        .join("");
      if (event.type === "message_end") {
        return [{ type: "text.close", text: text || undefined, at: now() }];
      }
      return text ? [{ type: "text.delta", channel: "assistant", text, at: now() }] : [];
    }
    case "toolcall_start":
    case "toolcall_update":
    case "toolcall_end": {
      const toolCall = record(event.toolCall);
      const name = string(toolCall.name) ?? "unknown";
      const id = string(toolCall.id) ?? `${name}:${now()}`;
      const state: "running" | "completed" | "failed" =
        event.type === "toolcall_end"
          ? string(toolCall.status) === "error"
            ? "failed"
            : "completed"
          : "running";
      const outputText = string(toolCall.output) ?? string(toolCall.result);
      const body: JournalItemBody = {
        kind: "tool-call",
        name,
        callId: id,
        state,
        ...(event.type === "toolcall_end"
          ? { output: outputText ? boundedPayload(outputText) : undefined }
          : { input: toolCall.arguments ?? toolCall.input }),
      };
      return [
        {
          type:
            event.type === "toolcall_start"
              ? "item.open"
              : event.type === "toolcall_end"
                ? "item.close"
                : "item.update",
          item: id,
          body,
          at: now(),
        },
      ];
    }
    case "agent_start": {
      return [{ type: "turn.open", at: now() }];
    }
    case "agent_settled":
    case "agent_end": {
      if (event.type === "agent_end" && event.willRetry === true) return [];
      return [{ type: "turn.end", state: "completed", at: now() }];
    }
    case "compaction_start": {
      return [{ type: "activity", text: "compaction started", at: now() }];
    }
    case "compaction_end": {
      return [{ type: "activity", text: "compaction finished", at: now() }];
    }
    default: {
      return [
        {
          type: "provider.frame",
          frameKind: event.type,
          payload: boundedPayload(JSON.stringify(event)),
          at: now(),
        },
      ];
    }
  }
}

const APPROVAL_METHODS = new Set(["select", "confirm"]);

/**
 * Builds the in-band approval payload from one extension_ui dialog request.
 * Fire-and-forget methods (notify/setStatus/...) return null — they are
 * activity, not asks.
 */
export function piApprovalRequest(
  request: PiExtensionUiRequest,
): { body: ApprovalRequestBody; reply: (decision: "allow" | "deny") => Record<string, unknown> } | null {
  if (!APPROVAL_METHODS.has(request.method)) return null;
  const options = Array.isArray(request.options) ? request.options.map(String) : [];
  const denyWord = options.find((option) => /^(block|deny|no)\b/i.test(option));
  const allowWord = options.find((option) => /^(allow|yes|approve)\b/i.test(option));
  return {
    body: {
      title: string(request.title) ?? "Allow tool?",
      toolName: "pi",
      input: request.message ?? null,
      ...(options.length > 0 ? { options } : {}),
    },
    reply: (decision) => {
      if (request.method === "confirm") {
        return { type: "extension_ui_response", id: request.id, confirmed: decision === "allow" };
      }
      const value = decision === "allow" ? (allowWord ?? "Allow") : (denyWord ?? options[1] ?? "Block");
      return { type: "extension_ui_response", id: request.id, value };
    },
  };
}
