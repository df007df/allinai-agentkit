import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createClaudeAdapter } from "./adapter.js";
import type { ClaudePermissionResult, ClaudeQueryOptions, ClaudeSdkTransport } from "./sdk-transport.js";

function parkedTransport(script: (options: ClaudeQueryOptions) => AsyncIterable<Record<string, unknown>>) {
  const captured: ClaudeQueryOptions[] = [];
  const transport: ClaudeSdkTransport = {
    async *query({ prompt, options }) {
      assert.equal(prompt, "Do the thing");
      const queryOptions = options ?? {};
      captured.push(queryOptions);
      yield* script(queryOptions);
    },
  };
  return { transport, captured };
}

async function collect(iterable: AsyncIterable<unknown>): Promise<unknown[]> {
  const values: unknown[] = [];
  for await (const value of iterable) values.push(value);
  return values;
}

function isPendingApprovalRow(value: unknown): boolean {
  const event = value as { type?: string; payload?: { item?: { body?: { kind?: string; state?: string } } } };
  return (
    event.type === "row" &&
    event.payload?.item?.body?.kind === "approval" &&
    event.payload.item.body.state === "pending"
  );
}

describe("claude agent-sdk track", () => {
  it("runs a scripted SDK session end to end", async () => {
    const { transport } = parkedTransport(async function* (options) {
      void options.canUseTool; // wired, unused in this scenario
      yield { type: "system", subtype: "init", session_id: "claude-sess-1" };
      yield {
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "All done." }] },
      };
      yield {
        type: "result",
        subtype: "success",
        result: "All done.",
        usage: { input_tokens: 9, output_tokens: 2 },
      };
    });
    const adapter = createClaudeAdapter({ transport });
    const events = await collect(
      adapter.start({ platform: "claude", prompt: "Do the thing" }, new AbortController().signal),
    );

    assert.equal((events[0] as { type?: string })?.type, "session");
    assert.deepEqual(((events[0] as { payload?: Record<string, unknown> }).payload ?? {}).runtimeSessionId, "claude-sess-1");
    assert.equal(events.some((event) => (event as { type: string }).type === "usage"), true);
    const done = events.at(-1) as { type?: string; payload?: Record<string, unknown> };
    assert.equal(done?.type, "done");
    assert.equal(done?.payload?.text, "All done.");
  });

  it("passes the resume session id through the SDK options", async () => {
    let captured: ClaudeQueryOptions | undefined;
    const transport: ClaudeSdkTransport = {
      async *query({ options }) {
        captured = options;
        yield {
          type: "result",
          subtype: "success",
          result: "ok",
        };
      },
    };
    const adapter = createClaudeAdapter({ transport });
    await collect(
      adapter.start(
        { platform: "claude", prompt: "Do the thing", sessionId: "prev-sess" },
        new AbortController().signal,
      ),
    );
    assert.equal(captured?.resume, "prev-sess");
  });

  it("surfaces canUseTool asks as approval requests and resolves them in band", async () => {
    const captured: ClaudeQueryOptions[] = [];
    const transport: ClaudeSdkTransport = {
      async *query({ options }) {
        const queryOptions = options ?? {};
        captured.push(queryOptions);
        yield { type: "system", subtype: "init", session_id: "s-approval" };
        const canUseTool = queryOptions.canUseTool;
        assert.ok(canUseTool, "the adapter must wire canUseTool");
        // The SDK asks; the adapter parks on it.
        const parked = canUseTool("bash", { command: "rm -rf /tmp/x" }, { signal: new AbortController().signal });
        yield {
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "asked" }] },
        };
        const decision = await parked;
        if (decision.behavior === "allow") {
          yield {
            type: "assistant",
            message: { role: "assistant", content: [{ type: "text", text: "ran it" }] },
          };
          yield { type: "result", subtype: "success", result: "ran it" };
        } else {
          yield { type: "result", subtype: "error_during_execution", error: decision.message };
        }
      },
    };
    const adapter = createClaudeAdapter({ transport });
    const stream = adapter.start({ platform: "claude", prompt: "Do the thing" }, new AbortController().signal);
    const iterator = stream[Symbol.asyncIterator]();
    const seen: unknown[] = [];
    while (true) {
      const { value, done } = await iterator.next();
      if (done) break;
      seen.push(value);
      if (isPendingApprovalRow(value)) break;
    }
    const approval = seen.at(-1) as { payload: { item: { body: Record<string, unknown> } } };
    assert.equal(approval.payload.item.body.toolName, "bash");
    assert.match(JSON.stringify(approval.payload.item.body.input), /rm -rf \/tmp\/x/);

    assert.equal(adapter.respondApproval("missing", "allow"), false);
    assert.equal(adapter.respondApproval(String(approval.payload.item.body.requestId), "allow", "go"), true);

    const rest = await collect(stream);
    const done = rest.at(-1) as { type: string; payload?: Record<string, unknown> };
    assert.equal(done.type, "done");
    assert.equal(done.payload?.text, "ran it");
    assert.ok(captured[0]);
  });

  it("a denied ask carries the human's reason into the SDK deny result", async () => {
    let sdkDecision: ClaudePermissionResult | null = null;
    const transport: ClaudeSdkTransport = {
      async *query({ options }) {
        const canUseTool = options?.canUseTool;
        assert.ok(canUseTool);
        yield { type: "system", subtype: "init", session_id: "s-deny" };
        sdkDecision = await canUseTool("write", { path: "/etc/hosts" }, { signal: new AbortController().signal });
        yield {
          type: "result",
          subtype: "error_during_execution",
          error: sdkDecision.behavior === "deny" ? sdkDecision.message : "unexpected",
        };
      },
    };
    const adapter = createClaudeAdapter({ transport });
    const stream = adapter.start({ platform: "claude", prompt: "Do the thing" }, new AbortController().signal);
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
    assert.equal(adapter.respondApproval(requestId, "deny", "never touch that file"), true);
    await collect(stream);
    assert.deepEqual(sdkDecision, {
      behavior: "deny",
      message: "never touch that file",
    });
  });

  it("a failed SDK session surfaces as an error, never as a fabricated done", async () => {
    const transport: ClaudeSdkTransport = {
      async *query() {
        yield { type: "result", subtype: "error_max_turns", result: "too many turns" };
      },
    };
    const adapter = createClaudeAdapter({ transport });
    const events = await collect(
      adapter.start({ platform: "claude", prompt: "Do the thing" }, new AbortController().signal),
    );
    const last = events.at(-1) as { type: string; payload?: Record<string, unknown> };
    assert.equal(last.type, "error");
    assert.match(String(last.payload?.message), /too many turns/);
  });

  it("probe reports CLI presence through the which seam", async () => {
    const adapter = createClaudeAdapter({
      transport: { async *query() {} },
      which: async (name) => (name === "claude" ? "/usr/local/bin/claude" : null),
    });
    const probe = await adapter.probe();
    assert.equal(probe.installed, true);
  });
});
