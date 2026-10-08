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

// 观察帧的形状由 console 包定义（UI 也要读它），这里只做转发，
// 免得服务端与UI 各留一份定义、改一处漏一处。
export {
  type ExecutionApprovalObservation,
  type HubObservation,
  type HubObservationSink,
  type ToolApprovalObservation,
} from "@allin-ai/agentkit-console/observations";

import type {
  ExecutionApprovalObservation,
  HubObservation,
  HubObservationSink,
  ToolApprovalObservation,
} from "@allin-ai/agentkit-console/observations";
