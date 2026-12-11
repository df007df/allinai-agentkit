import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { MemoryHubStore } from "../hub/testkit/index.js";
import type { HubClientRegistration } from "../hub/index.js";
import { ObservableStore, type HubObservation } from "./observable-store.js";
import type { ExecutionFrame } from "../protocol/index.js";

const registration = (
  clientId: string,
): HubClientRegistration<string> => ({
  principal: "demo-user",
  clientId,
  protocolVersion: 4,
});

describe("observable store", () => {
  it("forwards every call and emits observations without changing semantics", async () => {
    const observations: HubObservation[] = [];
    const inner = new MemoryHubStore<string>();
    const store = new ObservableStore<string>(inner, (obs) =>
      observations.push(obs),
    );

    const record = await store.registerClient(registration("client-1"));
    assert.equal(record.clientId, "client-1");
    await store.heartbeat({ principal: "demo-user", clientId: "client-1" });

    const offer = await store.enqueueOffer({
      principal: "demo-user",
      targetClientId: "client-1",
      command: {
        kind: "agent.run",
        commandId: "command-1",
        executionId: "execution-1",
        taskId: "task-1",
        attempt: 1,
        runtime: "codex",
        payload: { prompt: "hello" },
      },
    });
    assert.equal(offer.command.commandId, "command-1");

    const pending = await store.listPendingOffers({
      principal: "demo-user",
      clientId: "client-1",
    });
    assert.equal(pending.length, 1);

    await store.ingestEvents({
      principal: "demo-user",
      clientId: "client-1",
      frames: [],
    });

    assert.deepEqual(
      observations.map((obs) => obs.kind),
      [
        "client.registered",
        "client.heartbeat",
        "offer.enqueued",
        "offers.delivered",
        "events.ingested",
      ],
    );
    const enqueued = observations.find((obs) => obs.kind === "offer.enqueued");
    assert.equal(enqueued?.kind === "offer.enqueued" && enqueued.commandKind, "agent.run");
  });

  it("keeps store semantics when the sink throws", async () => {
    const inner = new MemoryHubStore<string>();
    const store = new ObservableStore<string>(inner, () => {
      throw new Error("sink failed");
    });
    const record = await store.registerClient(registration("client-2"));
    assert.equal(record.clientId, "client-2");
  });

  it("events.ingested observation carries the ingested frames", async () => {
    const seen: HubObservation[] = [];
    const store = new ObservableStore(new MemoryHubStore<string>(), (o) => seen.push(o));
    await store.registerClient(registration("client-3"));
    const batch = {
      principal: "demo-user",
      clientId: "client-3",
      frames: [
        {
          executionId: "execution-3",
          eventSeq: 1,
          kind: "status" as const,
          status: { phase: "starting" as const, prompt: "hello" },
          occurredAt: "2026-09-22T00:00:00.000Z",
        },
      ] satisfies ExecutionFrame[],
    };
    await store.ingestEvents(batch);
    const obs = seen.find((o) => o.kind === "events.ingested");
    assert.ok(obs && obs.kind === "events.ingested");
    assert.equal(obs.frames.length, 1);
    assert.equal(obs.frames[0].kind, "status");
  });

  it("surfaces a policy gate from an attention status frame", async () => {
    const seen: HubObservation[] = [];
    const store = new ObservableStore(new MemoryHubStore<string>(), (o) => seen.push(o));
    await store.registerClient(registration("client-4"));
    await store.ingestEvents({
      principal: "demo-user",
      clientId: "client-4",
      frames: [
        {
          executionId: "execution-4",
          eventSeq: 1,
          kind: "status",
          status: {
            phase: "attention",
            policyApproval: { runtime: "codex", prompt: "risky prompt" },
          },
          occurredAt: "2026-09-22T00:00:00.000Z",
        },
      ],
    });
    const obs = seen.find((o) => o.kind === "execution_approval.requested");
    assert.ok(obs && obs.kind === "execution_approval.requested");
    assert.equal(obs.approval.executionId, "execution-4");
    assert.equal(obs.approval.runtime, "codex");
    assert.equal(obs.approval.prompt, "risky prompt");
  });

  it("surfaces a pending in-band approval from an approval row", async () => {
    const seen: HubObservation[] = [];
    const store = new ObservableStore(new MemoryHubStore<string>(), (o) => seen.push(o));
    await store.registerClient(registration("client-5"));
    await store.ingestEvents({
      principal: "demo-user",
      clientId: "client-5",
      frames: [
        {
          executionId: "execution-5",
          eventSeq: 1,
          kind: "journal",
          rows: [
            {
              itemId: "req-1",
              turn: "turn-1",
              revision: 1,
              observedAt: 0,
              body: {
                kind: "approval",
                requestId: "req-1",
                title: "Allow bash?",
                toolName: "bash",
                input: { command: "rm -rf /tmp/x" },
                detail: null,
                state: "pending",
              },
            },
          ],
          occurredAt: "2026-09-22T00:00:00.000Z",
        },
      ],
    });
    const obs = seen.find((o) => o.kind === "tool_approval.requested");
    assert.ok(obs && obs.kind === "tool_approval.requested");
    assert.equal(obs.approval.executionId, "execution-5");
    assert.equal(obs.approval.requestId, "req-1");
    assert.equal(obs.approval.toolName, "bash");
    assert.deepEqual(obs.approval.toolInput, { command: "rm -rf /tmp/x" });
  });
});
