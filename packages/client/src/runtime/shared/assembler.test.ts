import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { boundedPayload } from "../contract/bounded-payload.js";
import type { RuntimeEvent } from "../contract/events.js";
import { JournalAssembler } from "./assembler.js";

const t0 = 1_700_000_000_000;
let clock = t0;
const at = () => ++clock;

const ev = (event: Record<string, unknown>): RuntimeEvent =>
  ({ at: at(), ...event }) as unknown as RuntimeEvent;

describe("JournalAssembler", () => {
  it("only turn.open creates turns; items before the first turn are unattributed, not failed", () => {
    const assembler = new JournalAssembler();
    assembler.push(ev({ type: "item.open", item: "i1", body: { kind: "status", text: "early" } }));
    let snap = assembler.snapshot();
    assert.equal(snap.turns.length, 0);
    assert.equal(snap.rows[0]?.turn, "unattributed");

    assembler.push(ev({ type: "turn.open", turn: "t1" }));
    snap = assembler.snapshot();
    assert.deepEqual(
      snap.turns.map((turn) => [turn.turnId, turn.state]),
      [["t1", "running"]],
    );
  });

  it("item.update replaces the body wholesale; item.close settles and later updates never regress", () => {
    const assembler = new JournalAssembler();
    assembler.push(ev({ type: "turn.open", turn: "t1" }));
    assembler.push(
      ev({
        type: "item.open",
        item: "call-1",
        body: { kind: "tool-call", name: "bash", state: "running", input: "ls" },
      }),
    );
    assembler.push(
      ev({
        type: "item.close",
        item: "call-1",
        body: { kind: "tool-call", name: "bash", state: "completed", input: "ls" },
      }),
    );
    // A late update after settlement changes nothing.
    assembler.push(
      ev({
        type: "item.update",
        item: "call-1",
        body: { kind: "tool-call", name: "bash", state: "running" },
      }),
    );
    const snap = assembler.snapshot();
    assert.equal(snap.rows.length, 1);
    assert.equal(snap.rows[0]?.settled, true);
    const body = snap.rows[0]?.body;
    assert.equal(body?.kind, "tool-call");
    assert.equal(body?.state, "completed");
    assert.equal(snap.rows[0]?.revision, 2);
  });

  it("anonymous text streams mint one message item per stream and accumulate deltas", () => {
    const assembler = new JournalAssembler();
    assembler.push(ev({ type: "turn.open" }));
    assembler.push(ev({ type: "text.delta", channel: "assistant", text: "Hel" }));
    assembler.push(ev({ type: "text.delta", channel: "assistant", text: "lo" }));
    assembler.push(ev({ type: "text.delta", channel: "reasoning", text: "think" }));
    const snap = assembler.snapshot();
    const messages = snap.rows.filter((row) => row.body.kind === "message");
    assert.equal(messages.length, 2);
    const assistant = messages.find(
      (row) => row.body.kind === "message" && row.body.role === "assistant",
    );
    assert.equal(assistant?.body.kind === "message" ? assistant.body.text : null, "Hello");
  });

  it("text.close finalizes the streamed text and settles the row", () => {
    const assembler = new JournalAssembler();
    assembler.push(ev({ type: "turn.open" }));
    assembler.push(ev({ type: "text.delta", channel: "assistant", text: "partial" }));
    assembler.push(ev({ type: "text.close", text: "final answer" }));
    const snap = assembler.snapshot();
    const message = snap.rows.find((row) => row.body.kind === "message");
    assert.equal(message?.settled, true);
    assert.equal(message?.body.kind === "message" ? message.body.text : null, "final answer");
  });

  it("approval requests park, decisions resolve, and withdrawals only touch pending ones", () => {
    const assembler = new JournalAssembler();
    assembler.push(ev({ type: "turn.open", turn: "t1" }));
    assembler.push(
      ev({ type: "request.open", request: "r1", body: { title: "Allow bash?", toolName: "bash" } }),
    );
    assembler.push(ev({ type: "request.withdrawn", request: "r2" })); // unknown: no-op
    let snap = assembler.snapshot();
    assert.equal(snap.approvals.length, 1);
    assert.equal(snap.approvals[0]?.state, "pending");
    assert.equal(snap.approvals[0]?.turn, "t1");
    // The approval is also an item-keyed journal row, pending and unsettled.
    const pendingRow = snap.rows.find((row) => row.itemId === "r1");
    assert.equal(pendingRow?.body.kind, "approval");
    if (pendingRow?.body.kind !== "approval") throw new Error("unreachable");
    assert.equal(pendingRow.body.requestId, "r1");
    assert.equal(pendingRow.body.state, "pending");
    assert.equal(pendingRow.settled, false);
    assembler.push(ev({ type: "request.withdrawn", request: "r1" }));
    snap = assembler.snapshot();
    assert.equal(snap.approvals[0]?.state, "withdrawn");
    const withdrawnRow = snap.rows.find((row) => row.itemId === "r1");
    if (withdrawnRow?.body.kind !== "approval") throw new Error("unreachable");
    assert.equal(withdrawnRow.body.state, "withdrawn");
    assert.equal(withdrawnRow.settled, true);
  });

  it("a decision lands as request.resolved and settles the approval row with its outcome", () => {
    const assembler = new JournalAssembler();
    assembler.push(ev({ type: "turn.open", turn: "t1" }));
    assembler.push(
      ev({ type: "request.open", request: "r1", body: { title: "Allow rm?", toolName: "bash" } }),
    );
    assembler.push(
      ev({ type: "request.resolved", request: "r1", decision: "deny", reason: "too dangerous" }),
    );
    const snap = assembler.snapshot();
    assert.equal(snap.approvals[0]?.state, "resolved");
    assert.equal(snap.approvals[0]?.decision, "deny");
    const row = snap.rows.find((entry) => entry.itemId === "r1");
    if (row?.body.kind !== "approval") throw new Error("unreachable");
    assert.equal(row.body.state, "resolved");
    assert.equal(row.body.decision, "deny");
    assert.equal(row.body.reason, "too dangerous");
    assert.equal(row.settled, true);
  });

  it("provider frames land in bounded rows and the first session end wins", () => {
    const assembler = new JournalAssembler();
    assembler.push(ev({ type: "turn.open" }));
    assembler.push(
      ev({
        type: "provider.frame",
        frameKind: "vendor/odd",
        payload: boundedPayload(JSON.stringify({ odd: true })),
      }),
    );
    assembler.push(ev({ type: "session.ended", verdict: "completed" }));
    assembler.push(ev({ type: "session.ended", verdict: "failed", message: "late" }));
    const snap = assembler.snapshot();
    assert.equal(snap.rows.some((row) => row.body.kind === "frame"), true);
    assert.deepEqual(snap.ended, { verdict: "completed" });
  });

  it("context usage records the latest sample", () => {
    const assembler = new JournalAssembler();
    assembler.push(ev({ type: "context.usage", inputTokens: 10, outputTokens: 5 }));
    assembler.push(ev({ type: "context.usage", inputTokens: 20, outputTokens: 9 }));
    assert.deepEqual(assembler.snapshot().usage, {
      inputTokens: 20,
      outputTokens: 9,
      at: assembler.snapshot().usage?.at,
    });
  });

  it("a turn.end naming an unseen turn mints the turn record", () => {
    const assembler = new JournalAssembler();
    assembler.push(ev({ type: "turn.end", turn: "t-late", state: "interrupted" }));
    const snap = assembler.snapshot();
    assert.deepEqual(
      snap.turns.map((turn) => [turn.turnId, turn.state]),
      [["t-late", "interrupted"]],
    );
  });

  it("a replayed turn.open for a settled turn opens a new turn instead of rewinding", () => {
    const assembler = new JournalAssembler();
    assembler.push(ev({ type: "turn.open", turn: "t1" }));
    assembler.push(ev({ type: "turn.end", turn: "t1", state: "completed" }));
    assembler.push(ev({ type: "turn.open", turn: "t1" }));
    const snap = assembler.snapshot();
    assert.equal(snap.turns.length, 2);
    assert.equal(snap.turns.every((turn) => turn.state === "running" || turn.state === "completed"), true);
    assert.equal(snap.turns[1]?.state, "running");
    assert.notEqual(snap.turns[1]?.turnId, "t1");
  });
});
