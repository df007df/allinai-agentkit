import { boundedPayload } from "../contract/bounded-payload.js";
import type { JournalItemBody, RuntimeEvent } from "../contract/events.js";

/**
 * Claude agent-SDK translator: folds SDK messages into the unified
 * RuntimeEvent vocabulary. Message vocabulary (SDKMessage union):
 * system (init), assistant (content blocks: text/thinking/tool_use),
 * user (tool_result blocks), stream_event (partial deltas),
 * result (success/error_during_execution), plus a long tail of status and
 * lifecycle frames that land in bounded provider.frame rows.
 */

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function now(): number {
  return Date.now();
}

/** Translates one SDK message into zero or more unified events. */
export function translateClaudeMessage(message: Record<string, unknown>): RuntimeEvent[] {
  const type = string(message.type);
  switch (type) {
    case "system": {
      // init/system frames: session identity is transport-level.
      return [];
    }
    case "assistant": {
      const payload = record(message.message);
      const blocks = Array.isArray(payload.content) ? payload.content : [];
      const events: RuntimeEvent[] = [];
      for (const raw of blocks) {
        const block = record(raw);
        const blockType = string(block.type);
        if (blockType === "text") {
          const text = string(block.text);
          if (text) {
            events.push({ type: "text.delta", channel: "assistant", text, at: now() });
            events.push({ type: "text.close", text, at: now() });
          }
        } else if (blockType === "thinking") {
          const thinking = string(block.thinking) ?? string(block.text);
          if (thinking) {
            events.push({ type: "text.delta", channel: "reasoning", text: thinking, at: now() });
          }
        } else if (blockType === "tool_use") {
          const id = string(block.id) ?? `tool:${now()}`;
          const name = string(block.name) ?? "unknown";
          const body: JournalItemBody = {
            kind: "tool-call",
            name,
            callId: id,
            state: "running",
            input: block.input,
          };
          events.push({ type: "item.open", item: id, body, at: now() });
        }
      }
      return events;
    }
    case "user": {
      const payload = record(message.message);
      const blocks = Array.isArray(payload.content) ? payload.content : [];
      const events: RuntimeEvent[] = [];
      for (const raw of blocks) {
        const block = record(raw);
        if (string(block.type) !== "tool_result") continue;
        const callId = string(block.tool_use_id);
        if (!callId) continue;
        const isError = block.is_error === true;
        const content = Array.isArray(block.content) ? block.content : [];
        const outputText =
          content
            .map((entry) => record(entry))
            .filter((entry) => string(entry.type) === "text")
            .map((entry) => string(entry.text) ?? "")
            .join("\n") || (typeof block.content === "string" ? block.content : "");
        const body: JournalItemBody = {
          kind: "tool-call",
          name: "tool_result",
          callId,
          state: isError ? "failed" : "completed",
          ...(outputText ? { output: boundedPayload(outputText) } : {}),
        };
        events.push({ type: "item.close", item: callId, body, at: now() });
      }
      return events;
    }
    case "stream_event": {
      const event = record(message.event);
      const delta = record(event.delta);
      const deltaType = string(delta.type);
      if (deltaType === "text_delta") {
        const text = string(delta.text);
        return text ? [{ type: "text.delta", channel: "assistant", text, at: now() }] : [];
      }
      if (deltaType === "thinking_delta") {
        const text = string(delta.thinking);
        return text ? [{ type: "text.delta", channel: "reasoning", text, at: now() }] : [];
      }
      return [];
    }
    case "result": {
      const subtype = string(message.subtype) ?? "";
      if (subtype === "success") {
        const usage = record(message.usage);
        const events: RuntimeEvent[] = [];
        const inputTokens = typeof usage.input_tokens === "number" ? usage.input_tokens : undefined;
        const outputTokens = typeof usage.output_tokens === "number" ? usage.output_tokens : undefined;
        if (inputTokens !== undefined || outputTokens !== undefined) {
          events.push({
            type: "context.usage",
            inputTokens: inputTokens ?? 0,
            outputTokens: outputTokens ?? 0,
            at: now(),
          });
        }
        events.push({
          type: "session.ended",
          verdict: "completed",
          ...(string(message.result) ? { message: string(message.result) } : {}),
          at: now(),
        });
        return events;
      }
      // error_during_execution / error_max_turns / ...
      return [
        {
          type: "session.ended",
          verdict: "failed",
          ...(string(message.result) || string(message.error) ? { message: string(message.result) ?? string(message.error) } : {}),
          at: now(),
        },
      ];
    }
    default: {
      return [
        {
          type: "provider.frame",
          frameKind: type ?? "unknown",
          payload: boundedPayload(JSON.stringify(message)),
          at: now(),
        },
      ];
    }
  }
}
