import type { RuntimeEvent } from "../contract/events.js";
import type { PlatformEvent } from "../types.js";
import { isTerminalPlatformEvent } from "./platform-event.js";

/**
 * Projects the unified RuntimeEvent vocabulary onto the transport stream
 * the Supervisor consumes. Adapters emit terminal events (done/error)
 * themselves — they own exit status — so this projection covers the
 * mid-stream vocabulary only and returns null for journal-only events.
 */
export function projectRuntimeEvent(event: RuntimeEvent): PlatformEvent | null {
  switch (event.type) {
    case "text.delta": {
      return event.channel === "assistant"
        ? { type: "text_delta", payload: { text: event.text } }
        : { type: "thinking_delta", payload: { text: event.text } };
    }
    case "item.open":
    case "item.update":
    case "item.close": {
      if (event.body.kind === "tool-call") {
        const body = event.body;
        return {
          type: "tool",
          payload: {
            toolName: body.name,
            state: body.state,
            ...(body.callId ? { callId: body.callId } : {}),
            ...(body.input !== undefined ? { toolInput: body.input } : {}),
            ...(body.output ? { output: body.output } : {}),
            ...(body.exitCode !== undefined ? { exitCode: body.exitCode } : {}),
          },
        };
      }
      if (event.body.kind === "diff") {
        return {
          type: "tool",
          payload: {
            toolName: "file_change",
            state: event.type === "item.close" ? "completed" : "running",
            output: event.body.patch,
            toolInput: { path: event.body.path },
          },
        };
      }
      // message/status/turn/frame/approval/question rows are journal-only
      // or ride their own vocabulary (activity, provider.frame, request.open).
      return null;
    }
    case "request.open": {
      return {
        type: "approval_request",
        payload: {
          requestId: event.request,
          toolName: event.body.toolName ?? "unknown",
          ...(event.body.input !== undefined ? { toolInput: event.body.input } : {}),
          ...(event.body.title ? { title: event.body.title } : {}),
          ...(event.body.detail !== undefined ? { detail: event.body.detail } : {}),
        },
      };
    }
    case "context.usage": {
      return {
        type: "usage",
        payload: { inputTokens: event.inputTokens, outputTokens: event.outputTokens },
      };
    }
    case "activity": {
      return { type: "activity", payload: { text: event.text } };
    }
    case "provider.frame": {
      return {
        type: "provider.frame",
        payload: { frameKind: event.frameKind, ...event.payload },
      };
    }
    default: {
      // input.accepted / turn.open / turn.end / text.close /
      // request.withdrawn / session.ended are journal-only here.
      return null;
    }
  }
}

/** Terminal helper: the transport-level result event for a finished run. */
export function runtimeOutcomeEvents(options: {
  runtimeSessionId?: string;
  assistantText?: string;
  verdict: "completed" | "failed" | "interrupted";
  message?: string;
}): PlatformEvent {
  if (options.verdict === "failed") {
    return {
      type: "error",
      payload: {
        reason: "run_failed",
        message: options.message ?? "run failed",
      },
    };
  }
  return {
    type: "done",
    payload: {
      ...(options.assistantText !== undefined ? { text: options.assistantText } : {}),
      ...(options.runtimeSessionId ? { runtimeSessionId: options.runtimeSessionId } : {}),
    },
  };
}

export { isTerminalPlatformEvent };
