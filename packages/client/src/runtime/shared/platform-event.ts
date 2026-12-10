import type { PlatformEvent } from "../types.js";

export const PLATFORM_EVENT_TYPES = [
  "init",
  "text_delta",
  "thinking_delta",
  "tool",
  "approval_request",
  "usage",
  "activity",
  "provider.frame",
  "done",
  "error",
] as const satisfies readonly PlatformEvent["type"][];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isPlatformEvent(value: unknown): value is PlatformEvent {
  if (!isRecord(value)) return false;
  if (!PLATFORM_EVENT_TYPES.includes(value.type as PlatformEvent["type"])) return false;
  if (value.type === "provider.frame") {
    // Bounded frame: typed fields sit inside the payload.
    const payload = value.payload;
    return (
      isRecord(payload) &&
      typeof payload.frameKind === "string" &&
      typeof payload.head === "string" &&
      typeof payload.byteLength === "number" &&
      typeof payload.digest === "string" &&
      typeof payload.truncated === "boolean"
    );
  }
  if (value.type === "done") return value.payload === undefined || isRecord(value.payload);
  return isRecord(value.payload);
}

export function isTerminalPlatformEvent(event: PlatformEvent): boolean {
  return event.type === "done" || event.type === "error";
}

/** Keeps process/protocol failures in the same durable event shape as track failures. */
export function platformErrorEvent(
  reason: string,
  message: string,
  details?: Record<string, unknown>,
): PlatformEvent {
  return {
    type: "error",
    payload: {
      reason,
      message,
      ...details,
    },
  };
}
