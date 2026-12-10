import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  CODEX_APPROVAL_METHODS,
  codexApprovalRequest,
  codexItemBody,
  readThreadId,
  readTurnId,
  translateCodexNotification,
} from "./translator.js";

describe("codex app-server translator", () => {
  it("maps turn lifecycle notifications", () => {
    assert.deepEqual(translateCodexNotification("thread/started", { threadId: "th" }), []);
    const [open] = translateCodexNotification("turn/started", { turn: { id: "t1" } });
    assert.equal(open?.type, "turn.open");
    assert.equal(open?.turn, "t1");
    const completed = translateCodexNotification("turn/completed", {
      turn: { id: "t1" },
      usage: { input_tokens: 100, output_tokens: 20 },
    });
    assert.equal(completed.length, 2);
    assert.equal(completed[0]?.type, "context.usage");
    assert.equal(completed[1]?.type, "turn.end");
  });

  it("maps agent message deltas and reasoning deltas", () => {
    const [delta] = translateCodexNotification("item/agentMessage/delta", { delta: "hi" });
    assert.equal(delta?.type, "text.delta");
    assert.equal(delta?.channel, "assistant");
    const [think] = translateCodexNotification("item/reasoning/textDelta", { delta: "hmm" });
    assert.equal(think?.type, "text.delta");
    assert.equal(think?.channel, "reasoning");
  });

  it("maps item snapshots into typed journal bodies", () => {
    const [open] = translateCodexNotification("item/started", {
      item: { id: "c1", type: "command_execution", command: "ls -la", status: "in_progress" },
    });
    assert.equal(open?.type, "item.open");
    assert.equal(open?.body.kind, "tool-call");
    assert.equal(open?.body.state, "running");

    const [close] = translateCodexNotification("item/completed", {
      item: {
        id: "c1",
        type: "command_execution",
        command: "ls -la",
        status: "done",
        aggregated_output: "total 0",
        exit_code: 0,
      },
    });
    assert.equal(close?.type, "item.close");
    assert.equal(close?.body.kind, "tool-call");
    assert.equal(close?.body.state, "completed");
    assert.equal(close?.body.output?.truncated, false);
  });

  it("bounds oversized tool output", () => {
    const body = codexItemBody(
      {
        id: "big",
        type: "command_execution",
        command: "cat big.log",
        status: "done",
        aggregated_output: "x".repeat(100_000),
        exit_code: 0,
      },
      true,
    );
    assert.equal(body?.kind, "tool-call");
    assert.equal(body?.output?.truncated, true);
    assert.equal(body?.output?.byteLength, 100_000);
    assert.ok((body?.output?.head.length ?? 0) < 100_000);
  });

  it("wraps unknown notifications into bounded provider frames", () => {
    const [frame] = translateCodexNotification("fuzzyFileSearch/sessionUpdated", { x: 1 });
    assert.equal(frame?.type, "provider.frame");
    assert.equal(frame?.frameKind, "fuzzyFileSearch/sessionUpdated");
    assert.equal(frame?.payload.truncated, false);
  });

  it("maps the error notification into a failed session end", () => {
    const [end] = translateCodexNotification("error", { message: "boom" });
    assert.equal(end?.type, "session.ended");
    assert.equal(end?.verdict, "failed");
  });

  it("reads thread and turn ids from nested and flat shapes", () => {
    assert.equal(readThreadId({ thread: { id: "a" } }), "a");
    assert.equal(readThreadId({ threadId: "b" }), "b");
    assert.equal(readTurnId({ turn: { id: "t" } }), "t");
    assert.equal(readTurnId({ turnId: "u" }), "u");
  });

  it("builds approval payloads for the requestApproval family only", () => {
    for (const method of CODEX_APPROVAL_METHODS) {
      const approval = codexApprovalRequest({
        id: 7,
        method,
        params: { command: "rm -rf /", reason: "dangerous" },
      });
      assert.ok(approval, `${method} must become an approval`);
      assert.deepEqual(approval.replyFor("allow"), { decision: "accept" });
      assert.deepEqual(approval.replyFor("deny"), { decision: "decline" });
    }
    assert.equal(
      codexApprovalRequest({ id: 8, method: "account/chatgptAuthTokens/refresh", params: {} }),
      null,
    );
  });
});
