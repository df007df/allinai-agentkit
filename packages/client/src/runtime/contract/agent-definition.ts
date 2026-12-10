import type { PlatformId } from "../types.js";

/**
 * The接入面契约: every track declares its capabilities as plain data and the
 * host routes on capabilities, never on agent names. Sessions may narrow
 * capabilities, never widen them.
 */
export type AgentCapabilities = {
  /** Provider-native session resume (codex thread/resume, pi --session, claude resume). */
  resume: boolean;
  /** Compact the conversation context on request. */
  compact: boolean;
  /** A message sent while a turn runs: delivered at once, held, or unsupported. */
  steering: "none" | "inject" | "queue";
  /**
   * `inBand`: approvals are protocol request-response pairs (codex
   * requestApproval, pi extension_ui, claude canUseTool). `failClosed`:
   * there is no approval channel — the adapter refuses dangerous operations
   * and reports honestly instead of fabricating a decision.
   */
  approvalEnforcement: "inBand" | "failClosed";
  /** The adapter can list models through a protocol probe. */
  modelListing: "probe" | "none";
  /** Turns report context window usage. */
  contextUsage: boolean;
};

export type AgentDefinition = {
  id: PlatformId;
  label: string;
  capabilities: AgentCapabilities;
};

export const AGENT_DEFINITIONS: Readonly<Record<PlatformId, AgentDefinition>> = {
  codex: {
    id: "codex",
    label: "Codex (app-server)",
    capabilities: {
      resume: true,
      compact: false,
      steering: "queue",
      approvalEnforcement: "inBand",
      modelListing: "probe",
      contextUsage: true,
    },
  },
  claude: {
    id: "claude",
    label: "Claude (agent SDK)",
    capabilities: {
      resume: true,
      compact: false,
      steering: "none",
      approvalEnforcement: "inBand",
      modelListing: "none",
      contextUsage: true,
    },
  },
  pi: {
    id: "pi",
    label: "Pi (rpc mode)",
    capabilities: {
      resume: true,
      compact: true,
      steering: "queue",
      approvalEnforcement: "inBand",
      modelListing: "probe",
      contextUsage: true,
    },
  },
  zcode: {
    id: "zcode",
    label: "ZCode (unverified contract)",
    capabilities: {
      resume: false,
      compact: false,
      steering: "none",
      approvalEnforcement: "failClosed",
      modelListing: "none",
      contextUsage: false,
    },
  },
};

/**
 * A model listing row, modeled after Orca's AgentSessionModelOption. The
 * library only needs the row shape and a probe per adapter — no cache/TTL
 * machinery: the caller decides when to re-probe.
 */
export type AgentSessionModelOption = {
  id: string;
  label: string;
  description?: string;
  isDefault: boolean;
  /** Reasoning efforts the model accepts, if the provider exposes them. */
  efforts?: readonly { id: string; label: string }[];
};

export type ModelCatalogResult = {
  models: readonly AgentSessionModelOption[];
  /** False when the probe was cut short or returned unreadable rows. */
  complete: boolean;
};
