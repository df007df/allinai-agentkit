import type {
  ExecutionFrame,
  InventoryReport,
  PluginInventoryEntry,
} from "../protocol/index.js";
import type { HubObservation } from "./observable-store.js";

export const CONSOLE_EVENT_BUFFER_LIMIT = 500;
export const CONSOLE_OBSERVATION_BUFFER_LIMIT = 200;

export type ConsoleClientView = {
  clientId: string;
  /** Display name from client.hello, when the client provided one. */
  name?: string;
  lastSeen: number;
  /** Project names from the client's latest inventory report. */
  projects: string[];
  /** Plugin entries from the latest inventory; drives the diverged view. */
  plugins: PluginInventoryEntry[];
};

/**
 * A tool approval still awaiting (or recently answered without a matching
 * offer) a human decision. Derived from hub observations so a reconnecting
 * console can redraw the card from the snapshot alone.
 */
export type ConsolePendingApproval = {
  clientId: string;
  executionId: string;
  requestId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
};

export type ConsoleSnapshot = {
  clients: ConsoleClientView[];
  frames: ExecutionFrame[];
  observations: HubObservation[];
  pendingApprovals: ConsolePendingApproval[];
  pendingExecutionApprovals: ConsoleExecutionApproval[];
  serverTime: number;
};

export type ConsoleExecutionApproval = {
  clientId: string;
  executionId: string;
  runtime: string;
  prompt: string;
};

export class ConsoleState {
  private readonly clients = new Map<string, ConsoleClientView>();
  private frames: ExecutionFrame[] = [];
  private observations: HubObservation[] = [];
  private readonly pendingExecutionApprovals = new Map<
    string,
    ConsoleExecutionApproval
  >();
  /**
   * Requested approvals keyed by requestId. This is deliberately separate
   * from the observation ring: the ring trims (heartbeats alone evict a card),
   * but a pending approval must survive until the matching human decision
   * flows back through the hub.
   */
  private readonly pendingApprovals = new Map<string, ConsolePendingApproval>();
  private readonly eventLimit: number;
  private readonly observationLimit: number;

  constructor(limits?: { events?: number; observations?: number }) {
    this.eventLimit = limits?.events ?? CONSOLE_EVENT_BUFFER_LIMIT;
    this.observationLimit = limits?.observations ?? CONSOLE_OBSERVATION_BUFFER_LIMIT;
  }

  apply(observation: HubObservation): void {
    switch (observation.kind) {
      case "client.registered":
      case "client.heartbeat": {
        const existing = this.clients.get(observation.clientId);
        this.clients.set(observation.clientId, {
          clientId: observation.clientId,
          ...(observation.name
            ? { name: observation.name }
            : existing?.name
              ? { name: existing.name }
              : {}),
          lastSeen: observation.at,
          projects: existing?.projects ?? [],
          plugins: existing?.plugins ?? [],
        });
        break;
      }
      case "inventory.recorded": {
        const existing = this.clients.get(observation.clientId) ?? {
          clientId: observation.clientId,
          lastSeen: observation.at,
          projects: [],
          plugins: [],
        };
        this.clients.set(observation.clientId, {
          ...existing,
          projects: observation.report.projects.map((project) => project.name),
          plugins: observation.report.plugins,
        });
        break;
      }
      case "events.ingested":
        this.frames = trim(
          [...this.frames, ...observation.frames.map((e) => ({ ...e }))],
          this.eventLimit,
        );
        break;
      case "tool_approval.requested":
        this.pendingApprovals.set(observation.approval.requestId, {
          clientId: observation.clientId,
          executionId: observation.approval.executionId,
          requestId: observation.approval.requestId,
          toolName: observation.approval.toolName,
          toolInput: observation.approval.toolInput,
        });
        break;
      case "execution_approval.requested":
        this.pendingExecutionApprovals.set(observation.approval.executionId, {
          clientId: observation.clientId,
          executionId: observation.approval.executionId,
          runtime: observation.approval.runtime,
          prompt: observation.approval.prompt,
        });
        break;
      case "offer.enqueued":
        if (
          observation.commandKind === "respond_tool_approval" &&
          observation.approvalRequestId
        ) {
          this.pendingApprovals.delete(observation.approvalRequestId);
        }
        if (
          observation.commandKind === "respond_policy_approval" &&
          observation.approvalExecutionId
        ) {
          this.pendingExecutionApprovals.delete(
            observation.approvalExecutionId,
          );
        }
        break;
    }
    this.observations = trim([...this.observations, observation], this.observationLimit);
  }

  hasClient(clientId: string): boolean {
    return this.clients.has(clientId);
  }

  snapshot(): ConsoleSnapshot {
    return {
      clients: [...this.clients.values()],
      frames: [...this.frames].sort(
        (a, b) =>
          a.occurredAt.localeCompare(b.occurredAt) || a.eventSeq - b.eventSeq,
      ),
      observations: [...this.observations],
      pendingApprovals: [...this.pendingApprovals.values()],
      pendingExecutionApprovals: [
        ...this.pendingExecutionApprovals.values(),
      ],
      serverTime: Date.now(),
    };
  }
}

function trim<T>(items: T[], limit: number): T[] {
  return items.length > limit ? items.slice(items.length - limit) : items;
}
