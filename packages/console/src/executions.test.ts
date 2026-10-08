import assert from "node:assert/strict";
import { test } from "vitest";
import { deriveExecutions, framesForExecution } from "./executions.js";
import type { ExecutionFrame } from "@allin-ai/agentkit-client/protocol";

const frame = (over: Partial<ExecutionFrame> & { executionId?: string }): ExecutionFrame => ({
  executionId: "e1", eventSeq: 0, kind: "journal", rows: [],
  occurredAt: "2026-01-01T00:00:00Z", ...over,
} as ExecutionFrame);

const status = (
  over: Partial<Extract<ExecutionFrame, { kind: "status" }>["status"]>,
  extra: Partial<ExecutionFrame> = {},
): ExecutionFrame => ({
  executionId: "e1", eventSeq: 0, kind: "status",
  status: { phase: "working", ...over },
  occurredAt: "2026-01-01T00:00:00Z", ...extra,
} as ExecutionFrame);

test("derives one view per execution with latest projected status, sorted most recent first", () => {
  const frames = [
    frame({ executionId: "old", occurredAt: "2026-01-01T00:00:00Z" }),
    status({ phase: "exited", outcome: "completed" }, { eventSeq: 2, occurredAt: "2026-01-02T00:00:00Z" }),
    status({ phase: "working" }, { eventSeq: 1, occurredAt: "2026-01-01T12:00:00Z" }),
  ];
  const views = deriveExecutions(frames);
  assert.equal(views.length, 2);
  assert.equal(views[0].executionId, "e1");
  assert.equal(views[0].phase, "exited");
  assert.equal(views[0].outcome, "completed");
  assert.equal(views[0].frameCount, 2);
  assert.equal(views[1].executionId, "old");
});

test("a journal frame never moves the projected status backwards", () => {
  const frames = [
    status({ phase: "exited", outcome: "failed", reason: "boom" }, { eventSeq: 3, occurredAt: "2026-01-02T00:00:00Z" }),
    frame({ eventSeq: 4, occurredAt: "2026-01-02T01:00:00Z" }),
  ];
  const views = deriveExecutions(frames);
  assert.equal(views[0].phase, "exited");
  assert.equal(views[0].outcome, "failed");
});

test("framesForExecution orders by eventSeq", () => {
  const frames = [
    frame({ eventSeq: 1 }), status({ phase: "starting" }, { eventSeq: 0 }),
    frame({ executionId: "other" }),
  ];
  const got = framesForExecution(frames, "e1");
  assert.deepEqual(got.map((f) => f.eventSeq), [0, 1]);
});
