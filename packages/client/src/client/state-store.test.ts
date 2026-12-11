import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import type { ClientCommand, ExecutionFrame } from "../protocol/index.js";
import { ClientStateStore } from "./state-store.js";

const OCCURRED_AT = "2026-09-18T00:00:00.000Z";

function agentRun(executionId = "e1"): ClientCommand {
  return {
    kind: "agent.run",
    commandId: `command-${executionId}`,
    executionId,
    taskId: `task-${executionId}`,
    attempt: 1,
    runtime: "codex",
    payload: { prompt: "hello" },
  };
}

/** The projected status carried by a status frame (test helper). */
function statusOf(frame: ExecutionFrame | undefined): {
  phase?: string;
  outcome?: string;
  reason?: string;
  prompt?: string;
  runtime?: string;
} {
  return frame?.kind === "status" ? frame.status : {};
}

describe("ClientStateStore", () => {
  let dir: string;
  let dbPath: string;
  let store: ClientStateStore;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "allinai-agentkit-state-"));
    dbPath = path.join(dir, "state.db");
    store = new ClientStateStore(dbPath);
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("admits an execution once and returns its prior state on redelivery", () => {
    const command = agentRun();

    assert.equal(store.admit(command).disposition, "inserted");
    const duplicate = store.admit(command);

    assert.equal(duplicate.disposition, "duplicate");
    assert.equal(duplicate.execution.state, "received");
    assert.equal(store.listExecutions().length, 1);
    const frames = store.listUnackedEvents("e1");
    assert.equal(frames.length, 1);
    assert.equal(frames[0]?.eventSeq, 1);
    assert.equal(frames[0]?.kind, "status");
    assert.deepEqual(statusOf(frames[0]), {
      phase: "starting",
      prompt: "hello",
      runtime: "codex",
    });
  });

  it("persists a pre-run plugin snapshot and only the last successful plugin sync revision", () => {
    const snapshot = [
      {
        id: "demo",
        resolvedCommit: "a".repeat(40),
      },
    ];

    store.admit(agentRun(), { pluginSnapshot: snapshot });
    store.recordPluginSyncSuccess("plugins-v1");
    store.close();
    store = new ClientStateStore(dbPath);

    assert.deepEqual(store.getExecution("e1")?.pluginSnapshot, snapshot);
    assert.equal(store.getLastPluginSyncRevision(), "plugins-v1");
    // The plugin snapshot stays a local concern; the wire status carries
    // only the projected lifecycle and the run descriptor.
    assert.deepEqual(statusOf(store.listUnackedEvents("e1")[0]), {
      phase: "starting",
      prompt: "hello",
      runtime: "codex",
    });
  });

  it("retains frames until the matching acknowledgement watermark", () => {
    store.admit(agentRun());
    assert.equal(
      store.appendEvent({
        executionId: "e1",
        kind: "journal",
        occurredAt: OCCURRED_AT,
        rows: [],
      }).eventSeq,
      2,
    );
    store.appendEvent({
      executionId: "e1",
      eventSeq: 3,
      kind: "journal",
      occurredAt: OCCURRED_AT,
      rows: [
        {
          itemId: "item-1",
          turn: "turn-1",
          revision: 1,
          observedAt: 0,
          body: { kind: "tool-call", name: "bash", state: "running" },
        },
      ],
    });

    store.acknowledge("e1", 2);

    assert.deepEqual(
      store.listUnackedEvents("e1").map((row) => row.eventSeq),
      [3],
    );
  });

  it("atomically records a legal state transition and its projected status frame", () => {
    store.admit(agentRun());

    const running = store.transition("e1", "running");

    assert.equal(running.eventSeq, 2);
    assert.equal(running.kind, "status");
    assert.deepEqual(statusOf(running), {
      phase: "working",
      prompt: "hello",
      runtime: "codex",
    });
    assert.equal(store.getExecution("e1")?.state, "running");
    const frames = store.listUnackedEvents("e1");
    assert.equal(frames.length, 2);
    assert.deepEqual(frames.map((frame) => statusOf(frame).phase), [
      "starting",
      "working",
    ]);
  });

  it("projects a run-approval gate as attention with the policy descriptor", () => {
    store.admit(agentRun());

    store.transition("e1", "awaiting_approval", {
      reason: "local_policy_requires_approval",
    });

    const frame = store.listUnackedEvents("e1").at(-1);
    assert.deepEqual(statusOf(frame), {
      phase: "attention",
      prompt: "hello",
      runtime: "codex",
      policyApproval: { runtime: "codex", prompt: "hello" },
      reason: "local_policy_requires_approval",
    });
  });

  it("records cancellation before a runner launches as an exited status", () => {
    store.admit(agentRun());

    const cancelled = store.transition("e1", "cancelled");

    assert.equal(cancelled.eventSeq, 2);
    assert.equal(cancelled.kind, "status");
    assert.deepEqual(statusOf(cancelled), {
      phase: "exited",
      outcome: "cancelled",
      prompt: "hello",
      runtime: "codex",
    });
    assert.equal(store.getExecution("e1")?.state, "cancelled");
    assert.equal(store.listUnackedEvents("e1").length, 2);
  });

  it("publishes mid-run attention without changing the execution state", () => {
    store.admit(agentRun());
    store.transition("e1", "running");

    const attention = store.publishStatus("e1", {
      phase: "attention",
      toolName: "bash",
      approvalRequestId: "req-1",
    });

    assert.equal(attention.kind, "status");
    assert.equal(attention.eventSeq, 3);
    assert.equal(store.getExecution("e1")?.state, "running");
    assert.deepEqual(statusOf(store.listUnackedEvents("e1").at(-1)), {
      phase: "attention",
      toolName: "bash",
      approvalRequestId: "req-1",
    });
  });

  it("rejects illegal state transitions", () => {
    store.admit(agentRun());

    assert.throws(
      () => store.transition("e1", "done"),
      /Cannot transition execution e1 from received to done/,
    );
  });

  it("does not let appendEvent bypass the status projection", () => {
    store.admit(agentRun());

    assert.throws(
      () =>
        store.appendEvent({
          executionId: "e1",
          kind: "status",
          status: { phase: "exited", outcome: "completed" },
          occurredAt: OCCURRED_AT,
        } as unknown as Parameters<typeof store.appendEvent>[0]),
      /Only journal frames may be appended directly/,
    );

    assert.equal(store.getExecution("e1")?.state, "received");
    assert.equal(store.listUnackedEvents("e1").length, 1);
  });

  it("marks running executions as recovery_required after restart", () => {
    store.admit(agentRun());
    store.transition("e1", "running");
    store.acknowledge("e1", 2);
    store.close();
    store = new ClientStateStore(dbPath);

    const recovered = store.markRecoveryRequired();

    assert.equal(recovered.length, 1);
    assert.equal(recovered[0]?.eventSeq, 3);
    assert.equal(store.getExecution("e1")?.state, "recovery_required");
    const frame = store.listUnackedEvents("e1")[0];
    assert.deepEqual(statusOf(frame), {
      phase: "exited",
      outcome: "interrupted",
      prompt: "hello",
      runtime: "codex",
    });
  });
});
