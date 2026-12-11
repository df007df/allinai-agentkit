import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { piApprovalRequest, translatePiEvent } from "./translator.js";
import type { PiRecord } from "./rpc-connection.js";

describe("pi rpc translator", () => {
  it("maps session identity to nothing (transport-level) and deltas to text events", () => {
    assert.deepEqual(translatePiEvent({ type: "session", id: "s1" } as PiRecord), []);
    const [delta] = translatePiEvent({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "he" },
    } as PiRecord);
    assert.equal(delta?.type, "text.delta");
    assert.equal(delta?.type === "text.delta" && delta.channel, "assistant");
    const [reasoning] = translatePiEvent({
      type: "message_update",
      assistantMessageEvent: { type: "reasoning_delta", delta: "hmm" },
    } as PiRecord);
    assert.equal(reasoning?.type === "text.delta" && reasoning.channel, "reasoning");
  });

  it("maps tool calls into typed tool-call rows with bounded output", () => {
    const [open] = translatePiEvent({
      type: "toolcall_start",
      toolCall: { id: "t1", name: "bash", arguments: { command: "ls" } },
    } as PiRecord);
    assert.equal(open?.type, "item.open");
    assert.equal(open?.body.kind, "tool-call");
    assert.equal(open?.body.state, "running");

    const close = translatePiEvent({
      type: "toolcall_end",
      toolCall: { id: "t1", name: "bash", status: "success", output: "done" },
    } as PiRecord)[0] as { type?: string; item?: string; body?: { state?: string; output?: { truncated?: boolean } } };
    assert.equal(close?.type, "item.close");
    assert.equal(close?.body?.state, "completed");
    assert.equal(close?.body?.output?.truncated, false);
  });

  it("turns agent lifecycle into turn.open/turn.end", () => {
    assert.equal(translatePiEvent({ type: "agent_start" } as PiRecord)[0]?.type, "turn.open");
    assert.equal(translatePiEvent({ type: "agent_settled" } as PiRecord)[0]?.type, "turn.end");
    // agent_end with willRetry is not a settlement.
    assert.equal(
      translatePiEvent({ type: "agent_end", willRetry: true } as PiRecord).length,
      0,
    );
  });

  it("bounds unknown session events into provider frames", () => {
    const [frame] = translatePiEvent({ type: "bash_execution_update", chunk: "x".repeat(50_000) } as PiRecord);
    assert.equal(frame?.type, "provider.frame");
    assert.equal(frame?.frameKind, "bash_execution_update");
    assert.equal(frame?.payload.truncated, true);
    assert.equal(frame?.payload.byteLength >= 50_000, true);
  });

  it("maps select/confirm dialogs to approval asks; fire-and-forget methods are not asks", () => {
    const approval = piApprovalRequest({
      id: "ui-1",
      method: "select",
      title: "Allow bash run?",
      options: ["Allow", "Block"],
    });
    assert.ok(approval);
    assert.equal(approval.body.title, "Allow bash run?");
    assert.deepEqual(approval.reply("allow"), {
      type: "extension_ui_response",
      id: "ui-1",
      value: "Allow",
    });
    assert.deepEqual(approval.reply("deny"), {
      type: "extension_ui_response",
      id: "ui-1",
      value: "Block",
    });

    assert.ok(piApprovalRequest({ id: "ui-2", method: "confirm", title: "Proceed?" }));
    assert.equal(
      piApprovalRequest({ id: "ui-3", method: "notify", message: "fyi" }),
      null,
    );
  });
});
