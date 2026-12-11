import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "vitest";
import { readSessionEvents, streamSessionEvents } from "./session-replay.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function makeSessionDir(lines: string[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), "session-replay-"));
  directories.push(dir);
  mkdirSync(dir, { recursive: true });
  if (lines.length > 0) {
    writeFileSync(path.join(dir, "events.jsonl"), lines.join("\n") + "\n", "utf8");
  }
  return dir;
}

describe("session replay", () => {
  it("replays a recorded event stream in order", async () => {
    const dir = makeSessionDir([
      JSON.stringify({ type: "progress", eventType: "init", payload: { runtimeSessionId: "s1" } }),
      JSON.stringify({ type: "progress", eventType: "tool", payload: { toolName: "bash" } }),
      JSON.stringify({ type: "done", payload: { text: "ok" } }),
    ]);
    const events = await readSessionEvents(dir);
    assert.deepEqual(
      events.map((event) => event.type),
      ["progress", "progress", "done"],
    );
  });

  it("a missing or torn record replays nothing and never throws", async () => {
    assert.deepEqual(await readSessionEvents(makeSessionDir([])), []);
    const torn = makeSessionDir([
      JSON.stringify({ type: "progress" }),
      '{"type": "do',
    ]);
    const events = await readSessionEvents(torn);
    assert.deepEqual(events.map((event) => event.type), ["progress"]);
  });

  it("streams the same records", async () => {
    const dir = makeSessionDir([
      JSON.stringify({ seq: 1 }),
      JSON.stringify({ seq: 2 }),
    ]);
    const seen: number[] = [];
    for await (const event of streamSessionEvents(dir)) {
      seen.push(event.seq as number);
    }
    assert.deepEqual(seen, [1, 2]);
  });
});
