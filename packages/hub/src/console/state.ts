import type {
  ExecutionFrame,
  InventoryReport,
  PluginInventoryEntry,
} from "../protocol/index.js";

// 观察帧、快照形状与缓冲区上限都归 console 包所有：UI 要读它们，
// 语义上属于「Hub 观察协议」而非服务端实现。两边共用一份定义，不会漂移。
// 这里 import 回来供本文件使用，再原样转出去给服务端的其它模块。
import {
  CONSOLE_EVENT_BUFFER_LIMIT,
  CONSOLE_OBSERVATION_BUFFER_LIMIT,
  type ConsoleClientView,
  type ConsoleExecutionApproval,
  type ConsolePendingApproval,
  type ConsoleSnapshot,
  type HubObservation,
} from "@allin-ai/agentkit-console/observations";

export {
  CONSOLE_EVENT_BUFFER_LIMIT,
  CONSOLE_OBSERVATION_BUFFER_LIMIT,
  type ConsoleClientView,
  type ConsoleExecutionApproval,
  type ConsolePendingApproval,
  type ConsoleSnapshot,
  type HubObservation,
  type HubObservationSink,
} from "@allin-ai/agentkit-console/observations";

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
