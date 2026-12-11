import type {
  HubClientRecord,
  HubClientRegistration,
  HubEventBatch,
  HubEventIngestResult,
  HubHeartbeat,
  HubInventoryReport,
  HubOfferDelivery,
  HubOfferInput,
  HubPluginAcknowledgement,
  HubStore,
  StoredOffer,
} from "../hub/index.js";
import type { ExecutionFrame, InventoryReport } from "../protocol/index.js";

/** A locally policy-gated execution surfaced for approver UIs. */
export type ExecutionApprovalObservation = {
  executionId: string;
  runtime: string;
  prompt: string;
};

/** A tool-approval request surfaced from a progress event, for approver UIs. */
export type ToolApprovalObservation = {
  executionId: string;
  requestId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
};

export type HubObservation =
  | { kind: "client.registered"; clientId: string; name?: string; at: number }
  | { kind: "client.heartbeat"; clientId: string; name?: string; at: number }
  | {
      kind: "offer.enqueued";
      offerId: string;
      targetClientId: string;
      commandKind: string;
      /** Set only for respond_tool_approval offers: the requestId being answered. */
      approvalRequestId?: string;
      /** Set only for respond_policy_approval offers: the execution being answered. */
      approvalExecutionId?: string;
      at: number;
    }
  | { kind: "offers.delivered"; clientId: string; count: number; at: number }
  | { kind: "events.ingested"; clientId: string; count: number; at: number; frames: ExecutionFrame[] }
  | { kind: "plugin.acknowledged"; clientId: string; at: number }
  | {
      kind: "inventory.recorded";
      clientId: string;
      report: InventoryReport;
      at: number;
    }
  | {
      kind: "tool_approval.requested";
      clientId: string;
      approval: ToolApprovalObservation;
      at: number;
    }
  | {
      kind: "execution_approval.requested";
      clientId: string;
      approval: ExecutionApprovalObservation;
      at: number;
    };

export type HubObservationSink = (observation: HubObservation) => void;

/** Read-only transparent wrapper: forwards first, notifies second, and a
 * throwing sink must never change store semantics. */
export class ObservableStore<Principal> implements HubStore<Principal> {
  constructor(
    private readonly inner: HubStore<Principal>,
    private readonly sink: HubObservationSink,
  ) {}

  private notify(observation: HubObservation): void {
    try {
      this.sink(observation);
    } catch {
      // Observations are a display-only side channel.
    }
  }

  async registerClient(
    input: HubClientRegistration<Principal>,
  ): Promise<HubClientRecord> {
    const record = await this.inner.registerClient(input);
    this.notify({
      kind: "client.registered",
      clientId: input.clientId,
      ...(input.name ? { name: input.name } : {}),
      at: Date.now(),
    });
    return record;
  }

  async heartbeat(input: HubHeartbeat<Principal>): Promise<void> {
    await this.inner.heartbeat(input);
    this.notify({
      kind: "client.heartbeat",
      clientId: input.clientId,
      ...(input.name ? { name: input.name } : {}),
      at: Date.now(),
    });
  }

  async listPendingOffers(
    input: HubOfferDelivery<Principal>,
  ): Promise<StoredOffer[]> {
    const offers = await this.inner.listPendingOffers(input);
    if (offers.length > 0) {
      this.notify({
        kind: "offers.delivered",
        clientId: input.clientId,
        count: offers.length,
        at: Date.now(),
      });
    }
    return offers;
  }

  async enqueueOffer(
    input: HubOfferInput<Principal>,
  ): Promise<StoredOffer> {
    const offer = await this.inner.enqueueOffer(input);
    const command = input.command;
    this.notify({
      kind: "offer.enqueued",
      offerId: offer.offerId,
      targetClientId: input.targetClientId,
      commandKind: command.kind,
      ...(command.kind === "respond_tool_approval"
        ? { approvalRequestId: command.requestId }
        : {}),
      ...(command.kind === "respond_policy_approval"
        ? { approvalExecutionId: command.executionId }
        : {}),
      at: Date.now(),
    });
    return offer;
  }

  async ingestEvents(
    input: HubEventBatch<Principal>,
  ): Promise<HubEventIngestResult> {
    const result = await this.inner.ingestEvents(input);
    this.notify({
      kind: "events.ingested",
      clientId: input.clientId,
      count: input.frames.length,
      at: Date.now(),
      frames: [...input.frames],
    });
    for (const frame of input.frames) {
      // Run-approval gates surface on the projected status (phase attention
      // with the policy descriptor).
      if (
        frame.kind === "status" &&
        frame.status.phase === "attention" &&
        frame.status.policyApproval
      ) {
        this.notify({
          kind: "execution_approval.requested",
          clientId: input.clientId,
          approval: {
            executionId: frame.executionId,
            runtime: frame.status.policyApproval.runtime,
            prompt: frame.status.policyApproval.prompt,
          },
          at: Date.now(),
        });
        continue;
      }
      // In-band approvals arrive as item-keyed approval rows: the pending
      // row body carries requestId/toolName/input for the deciding human.
      if (frame.kind !== "journal") continue;
      for (const row of frame.rows) {
        const body = row.body as { kind?: string; state?: string; requestId?: unknown; toolName?: unknown; input?: unknown };
        if (body.kind === "approval" && body.state === "pending") {
          this.notify({
            kind: "tool_approval.requested",
            clientId: input.clientId,
            approval: {
              executionId: frame.executionId,
              requestId: String(body.requestId),
              toolName: String(body.toolName ?? "unknown"),
              toolInput:
                body.input &&
                typeof body.input === "object" &&
                !Array.isArray(body.input)
                  ? (body.input as Record<string, unknown>)
                  : {},
            },
            at: Date.now(),
          });
        }
      }
    }
    return result;
  }

  async acknowledgePluginSync(
    input: HubPluginAcknowledgement<Principal>,
  ): Promise<void> {
    await this.inner.acknowledgePluginSync(input);
    this.notify({
      kind: "plugin.acknowledged",
      clientId: input.clientId,
      at: Date.now(),
    });
  }

  async recordInventory(
    input: HubInventoryReport<Principal>,
  ): Promise<void> {
    await this.inner.recordInventory(input);
    this.notify({
      kind: "inventory.recorded",
      clientId: input.clientId,
      report: input.report,
      at: Date.now(),
    });
  }

  async getInventory(input: {
    principal: Principal;
    clientId: string;
  }) {
    return this.inner.getInventory(input);
  }
}
