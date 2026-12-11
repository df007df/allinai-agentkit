import { createHash } from "node:crypto";

/**
 * A tool output / diff / frame body. `truncated: false` keeps the whole
 * value; `truncated: true` marks a head — the original payload is only
 * summarized by byte length and sha256 so rows never grow without bound.
 * Shape mirrors Orca's AgentJournalBoundedPayload on purpose.
 */
export type BoundedPayload = {
  head: string;
  /** Byte length of the ORIGINAL payload, not of `head`. */
  byteLength: number;
  /** sha256 (hex) of the original payload, for identification only. */
  digest: string;
  truncated: boolean;
};

/** Default head budget for bounded payloads. */
export const DEFAULT_PAYLOAD_HEAD_BYTES = 16 * 1024;

function headSlice(text: string, headBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= headBytes) return text;
  // Cut on a UTF-16 code-unit boundary that keeps the buffer within budget;
  // walk back over any trailing partial multi-byte sequence.
  let units = headBytes;
  while (units > 0 && Buffer.byteLength(text.slice(0, units), "utf8") > headBytes) {
    units -= 1;
  }
  return text.slice(0, units);
}

/** Bounds a text payload: full copy when small, head + digest when large. */
export function boundedPayload(
  text: string,
  headBytes: number = DEFAULT_PAYLOAD_HEAD_BYTES,
): BoundedPayload {
  const byteLength = Buffer.byteLength(text, "utf8");
  const digest = createHash("sha256").update(text, "utf8").digest("hex");
  if (byteLength <= headBytes) {
    return { head: text, byteLength, digest, truncated: false };
  }
  return {
    head: headSlice(text, headBytes),
    byteLength,
    digest,
    truncated: true,
  };
}

export function isBoundedPayload(value: unknown): value is BoundedPayload {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as BoundedPayload).head === "string" &&
    typeof (value as BoundedPayload).byteLength === "number" &&
    typeof (value as BoundedPayload).digest === "string" &&
    typeof (value as BoundedPayload).truncated === "boolean"
  );
}
