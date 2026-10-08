/**
 * 控制台观察帧与快照类型。
 *
 * 这些原本住在 hub 的 `console/state.ts` 与 `console/observable-store.ts`。
 * 搬出来是因为：UI 需要它们，而它们语义上属于「Hub 观察协议」这一层，
 * 不是「Hub 服务端实现」——让浏览器包依赖服务端的运行时模块，
 * 等于把耦合从目录挪到了包依赖里，抽包就白抽了。
 *
 * 全部是类型 + 一个纯数字常量，运行时零依赖：只 import 协议层的类型。
 * hub 侧改为从本模块反向 import，两边共用同一份定义，不会漂移。
 */
import type {
  ExecutionFrame,
  InventoryReport,
  PluginInventoryEntry,
} from '@allin-ai/agentkit-client/protocol';

/**
 * 每个客户端保留多少条事件。
 *
 * UI 用它给重连后的快照定缓冲上限，所以常量跟着 UI 走；
 * 服务端构造 ConsoleState 时读同一个值，两边不会不一致。
 */
export const CONSOLE_EVENT_BUFFER_LIMIT = 500;

/** 观察帧的保留条数；与事件缓冲同理由UI 决定展示上限。 */
export const CONSOLE_OBSERVATION_BUFFER_LIMIT = 200;

/** A locally policy-gated execution surfaced for approver UIs. */
export type ExecutionApprovalObservation = {
  executionId: string;
  runtime: string;
  prompt: string;
};

export type ToolApprovalObservation = {
  executionId: string;
  requestId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
};

/**
 * Hub 向控制台推送的观察帧。
 *
 * 联合类型，按 kind 判别。控制台靠它把 SSE 帧还原成列表与审批卡片，
 * 所以它既是服务端 store 的输出，也是 UI 的输入契约。
 */
export type HubObservation =
  | { kind: 'client.registered'; clientId: string; name?: string; at: number }
  | { kind: 'client.heartbeat'; clientId: string; name?: string; at: number }
  | {
      kind: 'offer.enqueued';
      offerId: string;
      targetClientId: string;
      commandKind: string;
      /** Set only for respond_tool_approval offers: the requestId being answered. */
      approvalRequestId?: string;
      /** Set only for respond_policy_approval offers: the execution being answered. */
      approvalExecutionId?: string;
      at: number;
    }
  | { kind: 'offers.delivered'; clientId: string; count: number; at: number }
  | { kind: 'events.ingested'; clientId: string; count: number; at: number; frames: ExecutionFrame[] }
  | { kind: 'plugin.acknowledged'; clientId: string; at: number }
  | {
      kind: 'inventory.recorded';
      clientId: string;
      report: InventoryReport;
      at: number;
    }
  | {
      kind: 'tool_approval.requested';
      clientId: string;
      approval: ToolApprovalObservation;
      at: number;
    }
  | {
      kind: 'execution_approval.requested';
      clientId: string;
      approval: ExecutionApprovalObservation;
      at: number;
    };

export type HubObservationSink = (observation: HubObservation) => void;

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

export type ConsoleExecutionApproval = {
  clientId: string;
  executionId: string;
  runtime: string;
  prompt: string;
};

/** 重连时一次拉全量：客户端、事件、观察帧、待审批。 */
export type ConsoleSnapshot = {
  clients: ConsoleClientView[];
  frames: ExecutionFrame[];
  observations: HubObservation[];
  pendingApprovals: ConsolePendingApproval[];
  pendingExecutionApprovals: ConsoleExecutionApproval[];
  serverTime: number;
};