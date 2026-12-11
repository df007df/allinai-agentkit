import {
  CLIENT_RUNTIME_IDS,
  EXECUTION_OUTCOMES,
  EXECUTION_PHASES,
  type AgentInput,
  type ClientCommand,
  type ExecutionEphemerals,
  type ExecutionFrame,
  type ExecutionFrameBatch,
  type ExecutionOutcome,
  type ExecutionPhase,
  type ExecutionRow,
  type ProjectedExecutionStatus,
  type HubDownlink,
  type InventoryReport,
  type PlatformInventoryEntry,
  type ProjectInventoryEntry,
  type PluginConfig,
  type PluginDeliveryInventoryEntry,
  type PluginInventoryEntry,
  type PluginSyncAcknowledgement,
  type RuntimeId,
} from "./types.js";

/** Shared Hub ↔ Agent Client protocol identity. */
export const AGENT_CLIENT_PROTOCOL_VERSION = 4;

const CAPABILITY_SHELL_FIELDS = ["command", "argv", "shell"] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function isRuntimeId(value: unknown): value is RuntimeId {
  return (
    typeof value === "string" && CLIENT_RUNTIME_IDS.includes(value as RuntimeId)
  );
}

function isExecutionPhase(value: unknown): value is ExecutionPhase {
  return (
    typeof value === "string" &&
    EXECUTION_PHASES.includes(value as ExecutionPhase)
  );
}

function isExecutionOutcome(value: unknown): value is ExecutionOutcome {
  return (
    typeof value === "string" &&
    EXECUTION_OUTCOMES.includes(value as ExecutionOutcome)
  );
}

function isExecutionRow(value: unknown): value is ExecutionRow {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(value, ["itemId", "turn", "revision", "observedAt", "settled", "body"]) ||
    !isNonEmptyString(value.itemId) ||
    !isNonEmptyString(value.turn) ||
    !isNonNegativeInteger(value.revision) ||
    typeof value.observedAt !== "number" ||
    !isPlainObject(value.body)
  )
    return false;
  if (Object.hasOwn(value, "settled") && value.settled !== true) return false;
  return true;
}

function isProjectedStatus(value: unknown): value is ProjectedExecutionStatus {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(value, [
      "phase",
      "outcome",
      "reason",
      "prompt",
      "runtime",
      "toolName",
      "approvalRequestId",
      "policyApproval",
      "runtimeSessionId",
    ]) ||
    !isExecutionPhase(value.phase)
  )
    return false;
  if (Object.hasOwn(value, "outcome")) {
    if (!isExecutionOutcome(value.outcome)) return false;
    if (value.phase !== "exited") return false;
  }
  for (const key of ["reason", "prompt", "toolName", "approvalRequestId", "runtimeSessionId"] as const) {
    if (Object.hasOwn(value, key) && !isNonEmptyString(value[key])) return false;
  }
  if (Object.hasOwn(value, "runtime") && !isRuntimeId(value.runtime)) return false;
  if (Object.hasOwn(value, "policyApproval")) {
    const gate = value.policyApproval;
    if (
      !isPlainObject(gate) ||
      !hasOnlyKeys(gate, ["runtime", "prompt"]) ||
      !isRuntimeId(gate.runtime) ||
      typeof gate.prompt !== "string"
    )
      return false;
  }
  return true;
}

function isExecutionEphemerals(value: unknown): value is ExecutionEphemerals {
  if (!isPlainObject(value)) return false;
  if (!hasOnlyKeys(value, ["session", "usage", "activity"])) return false;
  if (Object.hasOwn(value, "session")) {
    const session = value.session;
    if (
      !isPlainObject(session) ||
      !hasOnlyKeys(session, ["runtimeSessionId", "resumed", "cwd", "model"]) ||
      !isNonEmptyString(session.runtimeSessionId)
    )
      return false;
    if (Object.hasOwn(session, "resumed") && typeof session.resumed !== "boolean") return false;
  }
  if (Object.hasOwn(value, "usage")) {
    const usage = value.usage;
    if (
      !isPlainObject(usage) ||
      !hasOnlyKeys(usage, ["inputTokens", "outputTokens"]) ||
      !isNonNegativeInteger(usage.inputTokens) ||
      !isNonNegativeInteger(usage.outputTokens)
    )
      return false;
  }
  if (Object.hasOwn(value, "activity")) {
    const activity = value.activity;
    if (!isPlainObject(activity) || !hasOnlyKeys(activity, ["text"]) || typeof activity.text !== "string")
      return false;
  }
  return Object.keys(value).length > 0;
}

export function parseExecutionFrame(value: unknown): ExecutionFrame | null {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(value, [
      "executionId",
      "eventSeq",
      "kind",
      "occurredAt",
      "rows",
      "ephemerals",
      "status",
    ]) ||
    !isNonEmptyString(value.executionId) ||
    !isNonNegativeInteger(value.eventSeq) ||
    !isNonEmptyString(value.occurredAt)
  )
    return null;
  if (value.kind === "journal") {
    if (!Array.isArray(value.rows) || value.rows.some((row) => !isExecutionRow(row)))
      return null;
    const common = {
      executionId: value.executionId,
      eventSeq: value.eventSeq,
      kind: "journal" as const,
      occurredAt: value.occurredAt,
      rows: value.rows as ExecutionRow[],
    };
    if (Object.hasOwn(value, "ephemerals")) {
      if (!isExecutionEphemerals(value.ephemerals)) return null;
      return { ...common, ephemerals: value.ephemerals };
    }
    return common;
  }
  if (value.kind === "status") {
    if (!isProjectedStatus(value.status)) return null;
    return {
      executionId: value.executionId,
      eventSeq: value.eventSeq,
      kind: "status",
      occurredAt: value.occurredAt,
      status: value.status,
    };
  }
  return null;
}

function isPluginConfig(value: unknown): value is PluginConfig {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(value, ["id", "gitUrl", "ref", "enabled", "runtimes"]) ||
    !isNonEmptyString(value.id) ||
    !isNonEmptyString(value.gitUrl) ||
    typeof value.enabled !== "boolean"
  )
    return false;
  if (value.ref !== undefined && !isNonEmptyString(value.ref)) return false;
  return (
    value.runtimes === undefined ||
    (Array.isArray(value.runtimes) && value.runtimes.every(isRuntimeId))
  );
}

function hasCapabilityShellField(
  value: unknown,
  seen = new WeakSet<object>(),
): boolean {
  if (!value || typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value))
    return value.some((item) => hasCapabilityShellField(item, seen));
  if (!isPlainObject(value)) return false;
  return Object.entries(value).some(
    ([key, item]) =>
      CAPABILITY_SHELL_FIELDS.includes(
        key as (typeof CAPABILITY_SHELL_FIELDS)[number],
      ) || hasCapabilityShellField(item, seen),
  );
}

export function parseClientCommand(value: unknown): ClientCommand | null {
  if (!isPlainObject(value) || !isNonEmptyString(value.kind)) return null;
  if (value.kind === "agent.run") {
    if (
      !hasOnlyKeys(value, [
        "kind",
        "commandId",
        "executionId",
        "taskId",
        "attempt",
        "runtime",
        "payload",
      ]) ||
      !isNonEmptyString(value.commandId) ||
      !isNonEmptyString(value.executionId) ||
      !isNonEmptyString(value.taskId) ||
      !isNonNegativeInteger(value.attempt) ||
      !isRuntimeId(value.runtime) ||
      !isPlainObject(value.payload)
    )
      return null;
    return {
      kind: "agent.run",
      commandId: value.commandId,
      executionId: value.executionId,
      taskId: value.taskId,
      attempt: value.attempt,
      runtime: value.runtime,
      payload: value.payload as AgentInput,
    };
  }
  if (value.kind === "capability.invoke") {
    if (
      !hasOnlyKeys(value, [
        "kind",
        "commandId",
        "executionId",
        "taskId",
        "attempt",
        "capabilityId",
        "input",
      ]) ||
      !isNonEmptyString(value.commandId) ||
      !isNonEmptyString(value.executionId) ||
      !isNonEmptyString(value.taskId) ||
      !isNonNegativeInteger(value.attempt) ||
      !isNonEmptyString(value.capabilityId) ||
      !isPlainObject(value.input) ||
      hasCapabilityShellField(value.input)
    )
      return null;
    return {
      kind: "capability.invoke",
      commandId: value.commandId,
      executionId: value.executionId,
      taskId: value.taskId,
      attempt: value.attempt,
      capabilityId: value.capabilityId,
      input: value.input,
    };
  }
  if (value.kind === "cancel") {
    if (
      !hasOnlyKeys(value, ["kind", "commandId", "executionId"]) ||
      !isNonEmptyString(value.commandId) ||
      !isNonEmptyString(value.executionId)
    )
      return null;
    return {
      kind: "cancel",
      commandId: value.commandId,
      executionId: value.executionId,
    };
  }
  if (value.kind === "respond_policy_approval") {
    if (
      !hasOnlyKeys(value, [
        "kind",
        "commandId",
        "executionId",
        "decision",
        "reason",
      ]) ||
      !isNonEmptyString(value.commandId) ||
      !isNonEmptyString(value.executionId) ||
      (value.decision !== "allow" && value.decision !== "deny") ||
      (value.reason !== undefined && !isNonEmptyString(value.reason))
    )
      return null;
    return {
      kind: "respond_policy_approval",
      commandId: value.commandId,
      executionId: value.executionId,
      decision: value.decision,
      ...(value.reason !== undefined ? { reason: value.reason } : {}),
    };
  }
  if (value.kind === "respond_tool_approval") {
    if (
      !hasOnlyKeys(value, [
        "kind",
        "commandId",
        "executionId",
        "requestId",
        "decision",
        "reason",
      ]) ||
      !isNonEmptyString(value.commandId) ||
      !isNonEmptyString(value.executionId) ||
      !isNonEmptyString(value.requestId) ||
      (value.decision !== "allow" && value.decision !== "deny") ||
      (value.reason !== undefined && !isNonEmptyString(value.reason))
    )
      return null;
    return {
      kind: "respond_tool_approval",
      commandId: value.commandId,
      executionId: value.executionId,
      requestId: value.requestId,
      decision: value.decision,
      ...(value.reason !== undefined ? { reason: value.reason } : {}),
    };
  }
  return null;
}

export function parseExecutionFrameBatch(value: unknown): ExecutionFrame[] | null {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(value, ["type", "frames"]) ||
    value.type !== "frame.push" ||
    !Array.isArray(value.frames)
  )
    return null;
  const frames: ExecutionFrame[] = [];
  for (const frame of value.frames) {
    const parsed = parseExecutionFrame(frame);
    if (!parsed) return null;
    frames.push(parsed);
  }
  return frames;
}

export function encodeExecutionFrameBatch(
  frames: ExecutionFrame[],
): ExecutionFrameBatch {
  const parsed = parseExecutionFrameBatch({ type: "frame.push", frames });
  if (!parsed) throw new TypeError("Invalid execution frame batch");
  return { type: "frame.push", frames: parsed };
}

export type ClientHello = {
  type: "client.hello";
  protocolVersion: typeof AGENT_CLIENT_PROTOCOL_VERSION;
  clientId: string;
  /** Optional human-readable display name; absent means "show clientId". */
  name?: string;
};
export type HubEventAcknowledgement = {
  type: "event.ack";
  watermarks: Record<string, number>;
};

function isPluginSyncAcknowledgement(
  value: unknown,
): value is PluginSyncAcknowledgement {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(value, ["type", "revision", "status", "plugins", "error"]) ||
    value.type !== "plugin.sync.ack" ||
    !isNonEmptyString(value.revision) ||
    !["applied", "already_applied", "failed"].includes(
      value.status as string,
    ) ||
    !Array.isArray(value.plugins) ||
    !value.plugins.every(
      (plugin) =>
        isPlainObject(plugin) &&
        hasOnlyKeys(plugin, [
          "id",
          "resolvedCommit",
          "localHead",
          "diverged",
          "aheadCount",
        ]) &&
        isNonEmptyString(plugin.id) &&
        typeof plugin.resolvedCommit === "string" &&
        /^[0-9a-f]{40}$/i.test(plugin.resolvedCommit) &&
        (plugin.localHead === undefined ||
          (typeof plugin.localHead === "string" &&
            /^[0-9a-f]{40}$/i.test(plugin.localHead))) &&
        (plugin.diverged === undefined ||
          typeof plugin.diverged === "boolean") &&
        (plugin.aheadCount === undefined ||
          (typeof plugin.aheadCount === "number" &&
            Number.isSafeInteger(plugin.aheadCount) &&
            plugin.aheadCount >= 0)),
    )
  )
    return false;
  if (value.error === undefined) return value.status !== "failed";
  return (
    value.status === "failed" &&
    isPlainObject(value.error) &&
    hasOnlyKeys(value.error, ["code", "message"]) &&
    value.error.code === "plugin_sync_failed" &&
    isNonEmptyString(value.error.message)
  );
}

function isPlatformInventoryEntry(value: unknown): value is PlatformInventoryEntry {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(value, ["platform", "installed", "version", "reason"]) ||
    !isRuntimeId(value.platform) ||
    typeof value.installed !== "boolean" ||
    (value.version !== null && typeof value.version !== "string")
  )
    return false;
  return value.reason === undefined || isNonEmptyString(value.reason);
}

function isPluginDeliveryEntry(
  value: unknown,
): value is PluginDeliveryInventoryEntry {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(value, ["platform", "state", "detail"]) ||
    !["claude", "codex", "pi", "zcode"].includes(value.platform as string) ||
    !["installed", "removed", "skipped", "failed"].includes(value.state as string)
  )
    return false;
  return value.detail === undefined || isNonEmptyString(value.detail);
}

function isPluginInventoryEntry(value: unknown): value is PluginInventoryEntry {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(
      value,
      [
        "id",
        "gitUrl",
        "ref",
        "enabled",
        "status",
        "resolvedCommit",
        "installedAt",
        "lastError",
        "localHead",
        "diverged",
        "aheadCount",
        "delivery",
      ],
    ) ||
    !isNonEmptyString(value.id) ||
    !isNonEmptyString(value.gitUrl) ||
    typeof value.enabled !== "boolean" ||
    !["active", "blocked", "failed"].includes(value.status as string) ||
    typeof value.resolvedCommit !== "string" ||
    !(value.resolvedCommit === "unresolved" || /^[0-9a-f]{40}$/i.test(value.resolvedCommit)) ||
    !isNonEmptyString(value.installedAt) ||
    (value.localHead !== undefined &&
      !(typeof value.localHead === "string" && /^[0-9a-f]{40}$/i.test(value.localHead))) ||
    (value.diverged !== undefined && typeof value.diverged !== "boolean") ||
    (value.aheadCount !== undefined &&
      !(
        typeof value.aheadCount === "number" &&
        Number.isSafeInteger(value.aheadCount) &&
        value.aheadCount >= 0
      )) ||
    (value.delivery !== undefined &&
      !(
        Array.isArray(value.delivery) && value.delivery.every(isPluginDeliveryEntry)
      ))
  )
    return false;
  if (value.ref !== undefined && !isNonEmptyString(value.ref)) return false;
  return value.lastError === undefined || isNonEmptyString(value.lastError);
}

function isProjectInventoryEntry(value: unknown): value is ProjectInventoryEntry {
  return isPlainObject(value) && hasOnlyKeys(value, ["name"]) && isNonEmptyString(value.name);
}

export function parseInventoryReport(value: unknown): InventoryReport | null {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(value, ["type", "reportedAt", "platforms", "plugins", "projects"]) ||
    value.type !== "inventory.report" ||
    !isNonEmptyString(value.reportedAt) ||
    !Array.isArray(value.platforms) ||
    !value.platforms.every(isPlatformInventoryEntry) ||
    !Array.isArray(value.plugins) ||
    !value.plugins.every(isPluginInventoryEntry) ||
    !Array.isArray(value.projects) ||
    !value.projects.every(isProjectInventoryEntry)
  )
    return null;
  return {
    type: "inventory.report",
    reportedAt: value.reportedAt,
    platforms: value.platforms,
    plugins: value.plugins,
    projects: value.projects,
  };
}

export function encodeInventoryReport(value: InventoryReport): InventoryReport {
  const parsed = parseInventoryReport(value);
  if (!parsed) throw new TypeError("Invalid inventory report");
  return parsed;
}

export function parsePluginSyncAcknowledgement(
  value: unknown,
): PluginSyncAcknowledgement | null {
  if (!isPluginSyncAcknowledgement(value)) return null;
  return {
    type: "plugin.sync.ack",
    revision: value.revision,
    status: value.status,
    plugins: value.plugins.map((plugin) => ({
      id: plugin.id,
      resolvedCommit: plugin.resolvedCommit.toLowerCase(),
      ...(plugin.localHead !== undefined
        ? { localHead: plugin.localHead.toLowerCase() }
        : {}),
      ...(plugin.diverged !== undefined ? { diverged: plugin.diverged } : {}),
      ...(plugin.aheadCount !== undefined
        ? { aheadCount: plugin.aheadCount }
        : {}),
    })),
    ...(value.error
      ? {
          error: {
            code: "plugin_sync_failed" as const,
            message: value.error.message,
          },
        }
      : {}),
  };
}

export function encodePluginSyncAcknowledgement(
  value: PluginSyncAcknowledgement,
): PluginSyncAcknowledgement {
  const parsed = parsePluginSyncAcknowledgement(value);
  if (!parsed) throw new TypeError("Invalid plugin sync acknowledgement");
  return parsed;
}

export function parseClientHello(value: unknown): ClientHello | null {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(value, ["type", "protocolVersion", "clientId", "name"]) ||
    value.type !== "client.hello" ||
    value.protocolVersion !== AGENT_CLIENT_PROTOCOL_VERSION ||
    !isNonEmptyString(value.clientId)
  )
    return null;
  // A present-but-blank name is dropped rather than rejecting the hello: the
  // identity fields are authoritative, the name is decorative.
  return {
    type: "client.hello",
    protocolVersion: AGENT_CLIENT_PROTOCOL_VERSION,
    clientId: value.clientId,
    ...(isNonEmptyString(value.name) ? { name: value.name } : {}),
  };
}

export function encodeClientHello(
  clientId: string,
  name?: string,
): ClientHello {
  const hello = parseClientHello({
    type: "client.hello",
    protocolVersion: AGENT_CLIENT_PROTOCOL_VERSION,
    clientId,
    ...(name ? { name } : {}),
  });
  if (!hello) throw new TypeError("Client id must be a non-empty string");
  return hello;
}

export function parseHubDownlink(value: unknown): HubDownlink | null {
  if (!isPlainObject(value) || !isNonEmptyString(value.type)) return null;
  if (value.type === "task.offer" && hasOnlyKeys(value, ["type", "command"])) {
    const command = parseClientCommand(value.command);
    return command ? { type: "task.offer", command } : null;
  }
  if (
    value.type === "plugin.sync" &&
    hasOnlyKeys(value, ["type", "revision", "plugins", "inventoryQuery"]) &&
    isNonEmptyString(value.revision) &&
    Array.isArray(value.plugins) &&
    value.plugins.every(isPluginConfig) &&
    (value.inventoryQuery === undefined || value.inventoryQuery === true)
  )
    return {
      type: "plugin.sync",
      revision: value.revision,
      plugins: value.plugins,
      ...(value.inventoryQuery === true ? { inventoryQuery: true } : {}),
    };
  return null;
}

export function parseHubEventAcknowledgement(
  value: unknown,
): HubEventAcknowledgement | null {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(value, ["type", "watermarks"]) ||
    value.type !== "event.ack" ||
    !isPlainObject(value.watermarks)
  )
    return null;
  const watermarks: Record<string, number> = {};
  for (const [executionId, watermark] of Object.entries(value.watermarks)) {
    if (!isNonEmptyString(executionId) || !isNonNegativeInteger(watermark))
      return null;
    watermarks[executionId] = watermark;
  }
  return { type: "event.ack", watermarks };
}
