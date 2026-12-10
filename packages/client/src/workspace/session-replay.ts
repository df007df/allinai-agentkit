import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

/**
 * Session replay: the recorder's events.jsonl is the durable record of one
 * execution's normalized event stream. Provider-native resume (codex
 * thread/resume, pi --session, claude resume) is the primary recovery path;
 * replaying this file is the second, host-side source of truth — it works
 * even when the provider has lost the session.
 */

export type ReplayOptions = {
  /** Test seam: override the file reader. */
  readFile?: (file: string, encoding: "utf8") => Promise<string>;
};

/** Reads one execution's recorded event stream back in order. */
export async function readSessionEvents(
  sessionDir: string,
  options: ReplayOptions = {},
): Promise<Array<Record<string, unknown>>> {
  const file = path.join(sessionDir, "events.jsonl");
  const load = options.readFile ?? readFile;
  let content: string;
  try {
    content = await load(file, "utf8");
  } catch {
    // No record (or unreadable): replay yields nothing, never throws.
    return [];
  }
  const events: Array<Record<string, unknown>> = [];
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        events.push(parsed as Record<string, unknown>);
      }
    } catch {
      // A torn tail line after a crash is normal: stop at first bad line
      // rather than replaying a half-written record.
      break;
    }
  }
  return events;
}

/** Streaming variant for large session records. */
export async function* streamSessionEvents(
  sessionDir: string,
): AsyncGenerator<Record<string, unknown>> {
  const stream = createReadStream(path.join(sessionDir, "events.jsonl"), {
    encoding: "utf8",
  });
  let buffer = "";
  for await (const chunk of stream) {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          yield parsed as Record<string, unknown>;
        }
      } catch {
        return;
      }
      newline = buffer.indexOf("\n");
    }
  }
}
