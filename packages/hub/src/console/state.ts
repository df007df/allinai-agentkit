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
