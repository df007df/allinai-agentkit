import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "vitest";
import { createPiAdapter } from "./adapter.js";

const directories: string[] = [];
const stubPath = new URL("./__fixtures__/pi-rpc-stub.mjs", import.meta.url).pathname as string;

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function stubDeps(mode: string) {
  return {
    piCommand: process.execPath,
    piArgs: [stubPath],
    childEnv: { ...process.env, PI_STUB_MODE: mode },
  };
}

async function collect(iterable: AsyncIterable<unknown>): Promise<unknown[]> {
  const values: unknown[] = [];
  for await (const value of iterable) values.push(value);
  return values;
}

const runInput = (overrides: Record<string, unknown> = {}) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-track-test-"));
  directories.push(cwd);
  return {
    platform: "pi" as const,
    prompt: "Say hi",
    cwd,
    ...overrides,
  };
};

function isPendingApprovalRow(value: unknown): boolean {
  const event = value as { type?: string; payload?: { item?: { body?: { kind?: string; state?: string } } } };
  return (
    event.type === "row" &&
    event.payload?.item?.body?.kind === "approval" &&
    event.payload.item.body.state === "pending"
  );
}

describe("pi rpc track", () => {
  it("runs a scripted turn through the rpc record protocol", async () => {
    const adapter = createPiAdapter(stubDeps("happy"));
    const events = await collect(adapter.start(runInput(), new AbortController().signal));

    assert.equal((events[0] as { type?: string })?.type, "session");
    assert.deepEqual(((events[0] as { payload?: Record<string, unknown> }).payload ?? {}).runtimeSessionId, "pi-session-1");
    const messageRows = events.filter(
      (event) =>
        (event as { type?: string }).type === "row" &&
        (event as { payload?: { item?: { body?: { kind?: string; role?: string } } } }).payload?.item?.body?.kind === "message" &&
        (event as { payload?: { item?: { body?: { role?: string } } } }).payload?.item?.body?.role === "assistant",
    );
    // Two streamed revisions plus the settled close, all keyed by item id.
    assert.equal(messageRows.length, 3);
    assert.equal(
      ((messageRows[0] as { payload?: { item?: { body?: { text?: string } } } }).payload?.item?.body ?? {}).text,
      "Pi ",
    );
    const done = events.at(-1) as { type?: string; payload?: Record<string, unknown> };
    assert.equal(done?.type, "done");
    assert.equal(((done as { payload?: Record<string, unknown> })?.payload ?? {}).text, "Pi says hi");
  });

  it("resumes through --session on the spawn argv", async () => {
    const adapter = createPiAdapter(stubDeps("happy"));
    const events = await collect(
      adapter.start(runInput({ sessionId: "sess-42" }), new AbortController().signal),
    );
    const init = events[0];
    assert.equal(((init as { payload?: Record<string, unknown> }).payload ?? {}).resumed, true);
    // The session event would set runtimeSessionId only once; the resumed id
    // travels through the CLI arg (the stub echoes its argv on stderr).
    assert.equal((events.at(-1) as { type?: string })?.type, "done");
  });

  it("surfaces extension_ui approvals and answers the dialog in band", async () => {
    const adapter = createPiAdapter(stubDeps("approval"));
    const stream = adapter.start(runInput(), new AbortController().signal);
    const iterator = stream[Symbol.asyncIterator]();
    const seen: unknown[] = [];
    while (true) {
      const { value, done } = await iterator.next();
      if (done) break;
      seen.push(value);
      if (isPendingApprovalRow(value)) break;
    }
    const approval = seen.at(-1) as { payload: { item: { body: Record<string, unknown> } } };
    assert.equal(approval.payload.item.body.toolName, "pi");
    assert.equal(String(approval.payload.item.body.title), "Allow bash run?");

    assert.equal(adapter.respondApproval("missing", "allow"), false);
    assert.equal(adapter.respondApproval(String(approval.payload.item.body.requestId), "allow"), true);

    const rest: unknown[] = [];
    while (true) {
      const { value, done } = await iterator.next();
      if (done) break;
      rest.push(value);
    }
    // The allow decision completed the stub's tool call and settled the run.
    assert.equal((rest.at(-1) as { type: string }).type, "done");
  });

  it("a denied dialog blocks the tool instead of fabricating success", async () => {
    const adapter = createPiAdapter(stubDeps("approval"));
    const stream = adapter.start(runInput(), new AbortController().signal);
    const iterator = stream[Symbol.asyncIterator]();
    let requestId = "";
    while (true) {
      const { value, done } = await iterator.next();
      if (done) break;
      if (isPendingApprovalRow(value)) {
        requestId = String((value as { payload: { item: { body: { requestId?: string } } } }).payload.item.body.requestId);
        break;
      }
    }
    assert.equal(adapter.respondApproval(requestId, "deny", "too risky"), true);
    const rest: unknown[] = [];
    while (true) {
      const { value, done } = await iterator.next();
      if (done) break;
      rest.push(value);
    }
    const done = rest.at(-1) as { payload?: Record<string, unknown> };
    assert.equal(done.payload?.text, "tool blocked");
  });

  it("lists models through get_available_models", async () => {
    const adapter = createPiAdapter(stubDeps("happy"));
    const catalog = await adapter.listModels({ cwd: runInput().cwd });
    assert.equal(catalog.complete, true);
    assert.deepEqual(
      catalog.models.map((model) => [model.id, model.isDefault]),
      [
        ["glm-5.4", true],
        ["qwen-max", false],
      ],
    );
  });

  it("cancellation sends the abort command and settles gracefully", async () => {
    // The stub exits on abort; before that the adapter must have sent the
    // record. Drive with the "happy" stub and abort after the first event.
    const adapter = createPiAdapter({
      ...stubDeps("approval"),
      // No approval path: abort arrives while the dialog waits; the stub
      // process exits 0 through the abort command.
    });
    const controller = new AbortController();
    const stream = adapter.start(runInput(), controller.signal);
    const iterator = stream[Symbol.asyncIterator]();
    await iterator.next(); // init
    controller.abort();
    const rest = await collect(stream);
    assert.equal((rest.at(-1) as { type: string }).type, "done");
  });
});
