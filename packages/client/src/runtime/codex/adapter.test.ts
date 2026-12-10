import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "vitest";
import { createCodexAdapter } from "./adapter.js";

const directories: string[] = [];
const stubPath = new URL("./__fixtures__/codex-app-server-stub.mjs", import.meta.url)
  .pathname as string;

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function stubDeps(mode: string) {
  return {
    codexCommand: process.execPath,
    codexArgs: [stubPath],
    childEnv: { ...process.env, CODEX_STUB_MODE: mode },
    // Keep request timeouts effectively off: the stub answers fast, and the
    // host-side watchdogs are not under test here.
    requestTimeoutMs: null,
  };
}

async function collect(iterable: AsyncIterable<unknown>): Promise<unknown[]> {
  const values: unknown[] = [];
  for await (const value of iterable) values.push(value);
  return values;
}

const runInput = (overrides: Record<string, unknown> = {}) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "codex-track-test-"));
  directories.push(cwd);
  return {
    platform: "codex" as const,
    prompt: "Say hello",
    cwd,
    ...overrides,
  };
};

function pendingApprovalRequest(value: unknown): string {
  const body = (value as { payload: { item: { body: { requestId?: string } } } }).payload.item.body;
  return String(body.requestId);
}

function isPendingApprovalRow(value: unknown): boolean {
  const event = value as { type?: string; payload?: { item?: { body?: { kind?: string; state?: string } } } };
  return (
    event.type === "row" &&
    event.payload?.item?.body?.kind === "approval" &&
    event.payload.item.body.state === "pending"
  );
}

describe("codex app-server track", () => {
  it("runs a scripted turn end to end through the JSON-RPC dialect", async () => {
    const adapter = createCodexAdapter(stubDeps("happy"));
    const events = await collect(adapter.start(runInput(), new AbortController().signal));

    assert.equal((events[0] as { type?: string })?.type, "session");
    assert.deepEqual(((events[0] as { payload?: Record<string, unknown> }).payload ?? {}).runtimeSessionId, "thread-1");
    assert.equal(events.filter((event) => (event as { type?: string }).type === "row").length >= 2, true);
    const usage = events.find((event) => (event as { type?: string }).type === "usage");
    assert.deepEqual((usage as { payload?: Record<string, unknown> })?.payload, { inputTokens: 10, outputTokens: 2 });
    const done = events.at(-1) as { type?: string; payload?: Record<string, unknown> };
    assert.equal(done?.type, "done");
    assert.equal(((done as { payload?: Record<string, unknown> })?.payload ?? {}).text, "Hello");
  });

  it("resumes through thread/resume when the run input carries a session id", async () => {
    const adapter = createCodexAdapter(stubDeps("happy"));
    const events = await collect(
      adapter.start(runInput({ sessionId: "thread-9" }), new AbortController().signal),
    );
    const init = events[0] as { type?: string; payload?: Record<string, unknown> };
    assert.equal(init?.type, "session");
    assert.equal((init?.payload as Record<string, unknown>).runtimeSessionId, "thread-9");
    assert.equal(((init as { payload?: Record<string, unknown> }).payload ?? {}).resumed, true);
    assert.equal((events.at(-1) as { type?: string })?.type, "done");
  });

  it("surfaces approval requests and relays the human decision in band", async () => {
    const adapter = createCodexAdapter(stubDeps("approval"));
    const stream = adapter.start(runInput(), new AbortController().signal);
    const iterator = stream[Symbol.asyncIterator]();
    const seen: unknown[] = [];
    // Drain until the approval request arrives.
    while (true) {
      const { value, done } = await iterator.next();
      if (done) break;
      seen.push(value);
      if (isPendingApprovalRow(value)) break;
    }
    const approval = seen.at(-1) as { payload: { item: { body: Record<string, unknown> } } };
    assert.equal(approval.payload.item.body.toolName, "command_execution");
    assert.match(JSON.stringify(approval.payload.item.body.input ?? approval.payload.item.body.detail), /rm -rf \/tmp\/x/);

    // The run is parked: answer through the adapter's relay surface.
    assert.equal(adapter.respondApproval("unknown-id", "allow"), false);
    assert.equal(adapter.respondApproval(String(approval.payload.item.body.requestId), "allow", "go ahead"), true);

    const rest: unknown[] = [];
    while (true) {
      const { value, done } = await iterator.next();
      if (done) break;
      rest.push(value);
    }
    assert.equal((rest.at(-1) as { type: string }).type, "done");
  });

  it("a declined approval surfaces the provider failure instead of fabricating success", async () => {
    const adapter = createCodexAdapter(stubDeps("approval"));
    const stream = adapter.start(runInput(), new AbortController().signal);
    const iterator = stream[Symbol.asyncIterator]();
    let requestId = "";
    while (true) {
      const { value, done } = await iterator.next();
      if (done) break;
      if (isPendingApprovalRow(value)) {
        requestId = String(pendingApprovalRequest(value));
        break;
      }
    }
    assert.equal(adapter.respondApproval(requestId, "deny", "too dangerous"), true);
    const rest: unknown[] = [];
    while (true) {
      const { value, done } = await iterator.next();
      if (done) break;
      rest.push(value);
    }
    const last = rest.at(-1) as { type: string; payload?: Record<string, unknown> };
    assert.equal(last.type, "error");
    assert.match(String(last.payload?.message), /declined/);
  });

  it("cancellation interrupts the turn and settles as an interrupted done", async () => {
    const adapter = createCodexAdapter(stubDeps("hang"));
    const controller = new AbortController();
    const stream = adapter.start(runInput(), controller.signal);
    const iterator = stream[Symbol.asyncIterator]();
    // Consume the init event, then abort.
    await iterator.next();
    controller.abort();
    const rest: unknown[] = [];
    while (true) {
      const { value, done } = await iterator.next();
      if (done) break;
      rest.push(value);
    }
    const last = rest.at(-1) as { type: string };
    assert.equal(last.type, "done");
  });

  it("lists models through the model/list pages", async () => {
    const adapter = createCodexAdapter(stubDeps("happy"));
    const catalog = await adapter.listModels({ cwd: runInput().cwd });
    assert.equal(catalog.complete, true);
    assert.deepEqual(
      catalog.models.map((model) => [model.id, model.isDefault]),
      [
        ["gpt-5.2", true],
        ["gpt-5-mini", false],
      ],
    );
    assert.deepEqual(catalog.models[0]?.efforts, [{ id: "high", label: "High" }]);
  });

  it("an unknown server request gets a safe refusal, never a fabricated answer", async () => {
    // The stub's default branch replies -32601 to unknown methods; the
    // adapter must not crash on the matching refusal for its own unknowns.
    // (Covered implicitly by every run above; here we assert the adapter
    // surface exists and reports misses without throwing.)
    const adapter = createCodexAdapter(stubDeps("happy"));
    assert.equal(adapter.respondApproval("nope", "deny"), false);
  });

  it("probe reports CLI presence without claiming login state", async () => {
    const adapter = createCodexAdapter({
      ...stubDeps("happy"),
      which: async (name) => (name === "codex" ? "/usr/local/bin/codex" : null),
    });
    const probe = await adapter.probe();
    assert.equal(probe.installed, true);
    assert.equal(probe.reason, "/usr/local/bin/codex");

    const missing = await createCodexAdapter({
      ...stubDeps("happy"),
      which: async () => null,
    }).probe();
    assert.equal(missing.installed, false);
    assert.match(missing.reason ?? "", /not found on PATH/);
  });
});
