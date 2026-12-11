import {
  ClientStateStore,
  type ExecutionState,
  type StoredExecution,
} from "./state-store.js";
import { bridgeLog } from "../logger.js";
import path from "node:path";
import type { ClientCommand } from "./types.js";
import type { PluginSyncAcknowledgement } from "./types.js";
import type {
  ExecutionFrame,
  InventoryReport,
  PluginInventoryEntry,
  ProjectedExecutionStatus,
} from "../protocol/index.js";
import type { ClientTransport } from "./transport.js";
import type {
  ActivePluginSnapshot,
  InstalledPlugin,
  InstalledPluginWithOutcome,
  PluginConfig,
  PluginSyncOutcome,
} from "../plugins/types.js";
import {
  buildCapabilityContext,
  type LocalContextSource,
} from "../capabilities/context.js";
import { validateCapabilityInput } from "../capabilities/input.js";
import {
  decideCapability,
  type CapabilityLocalPolicy,
} from "../capabilities/policy.js";
import type { CapabilityEvent } from "../capabilities/shell-wire.js";
import type { ShellCapability } from "../capabilities/types.js";
import type {
  PlatformEvent,
  PlatformRunInput,
  RunnerManager,
  WireJournalRow,
} from "../runtime/types.js";

type AgentRunCommand = Extract<ClientCommand, { kind: "agent.run" }>;
type CapabilityInvokeCommand = Extract<
  ClientCommand,
  { kind: "capability.invoke" }
>;

export const LOCAL_POLICY_DECISIONS = ["auto", "approval", "deny"] as const;

export type LocalPolicyDecision = (typeof LOCAL_POLICY_DECISIONS)[number];

/**
 * The local daemon decides whether an admitted remote run may launch. The
 * default is deny: receiving a Hub command must not implicitly execute an
 * agent until a local policy has been deliberately configured.
 */
export type LocalPolicy = (
  command: AgentRunCommand,
) => LocalPolicyDecision | Promise<LocalPolicyDecision>;

export type ClientSupervisorOptions = {
  store: ClientStateStore;
  transport: ClientTransport;
  runner: RunnerManager;
  /** Maximum simultaneous local executions. Overflow is durably rejected. */
  maxConcurrentRuns?: number;
  /** Maximum agent turns for each platform run. */
  maxTurns?: number;
  policy?: LocalPolicy;
  plugins?: PluginManagerPort;
  /** Plugins root; used to derive per-plugin repo paths for --plugin-dir. */
  pluginsRoot?: string;
  /**
   * Built-in plugins always present (agentkit-system). Appended to every
   * sync's desired list: they are not registered anywhere (Hub or local)
   * and carry no origin — the Hub's full-state push neither owns nor
   * removes them.
   */
  basePlugins?: PluginConfig[];
  /** Supplies the full local inventory for inventory reports; injected like plugins. */
  inventoryProvider?: () => Promise<InventoryReport>;
  /**
   * Supplies the locally registered project names for inventory reports and
   * resolves a Hub-requested project name to its working directory. Read live
   * (not captured at construction) so CLI-side project registration reaches a
   * running daemon without a restart.
   */
  projectResolver?: ProjectDirectoryResolver;
  /**
   * Prepares the working directory for runs that select no (or an unknown)
   * project. When absent, such runs keep the historical behavior: the runner
   * adapter decides its own default cwd (typically the daemon process cwd).
   */
  defaultWorkspace?: DefaultWorkspacePort;
  capabilityHost?: CapabilityHostPort;
  capabilityPolicy?: CapabilityLocalPolicy;
  capabilityContext?: CapabilityContextResolver;
};

/**
 * Prepares a run's cwd and its session-record directory before the runner
 * child spawns. Implemented by the daemon's workspace module; kept async so
 * directory creation stays on the caller's event loop.
 */
export type DefaultWorkspacePort = {
  prepare(input: {
    platform: AgentRunCommand["runtime"];
    executionId: string;
  }): Promise<{ cwd: string; sessionDir: string }>;
};

export type PluginManagerPort = {
  sync(desired: PluginConfig[]): Promise<InstalledPluginWithOutcome[]>;
  check(
    desired: PluginConfig[],
  ): Promise<
    Array<{ id: string } & Partial<PluginSyncOutcome> & { error?: string }>
  >;
  forceTo(id: string, commit?: string): Promise<InstalledPlugin>;
  /** Unregister a locally registered plugin; refuses Hub-registered ones. */
  remove?(id: string): Promise<InstalledPlugin | null>;
  snapshotActivePlugins(
    runtime?: AgentRunCommand["runtime"],
  ): ActivePluginSnapshot[];
};

/** A locally validated capability plus the exact immutable plugin root it owns. */
export type ResolvedActiveCapability = {
  plugin: InstalledPlugin;
  capability: ShellCapability;
  pluginRoot: string;
};

/**
 * The Supervisor only knows how to resolve an active, local declaration and
 * consume structured events. It cannot name an executable or provide argv.
 */
export type CapabilityHostPort = {
  resolveActiveCapability(
    capabilityId: string,
  ): Promise<ResolvedActiveCapability | null>;
  invoke(
    resolved: ResolvedActiveCapability,
    input: unknown,
    context: Record<string, unknown>,
    signal: AbortSignal,
  ): AsyncIterable<CapabilityEvent>;
};

/** Supplies only local metadata. Hub command fields are never spread into it. */
export type CapabilityContextResolver = (
  command: CapabilityInvokeCommand,
  resolved: ResolvedActiveCapability,
) => LocalContextSource;

/** Locally registered projects; the Hub may select one by name per run. */
export type ProjectDirectory = {
  name: string;
  path: string;
  /** Record-root suffix (projects/<name>-<dir>); mirrors config.json. */
  dir: string;
};

/**
 * Live view of the locally registered project registry: names for inventory,
 * a path for each Hub-selected name. Both read at call time so CLI-side
 * project registration reaches a running daemon without a restart. `recordDir`
 * names where the session recorder mirrors a bound run's records
 * (projects/<name>-<suffix>/sessions/<executionId>); hosts that do not record
 * sessions may omit it.
 */
export type ProjectDirectoryResolver = {
  list(): ProjectDirectory[];
  resolve(
    name: string | undefined,
    runtime: AgentRunCommand["runtime"],
  ): { path: string; recordDir?: string } | undefined;
};

const ACTIVE_STATES: readonly ExecutionState[] = [
  "received",
  "awaiting_approval",
  "running",
];

function isActive(state: ExecutionState): boolean {
  return ACTIVE_STATES.includes(state);
}

/**
 * Appends the built-in base plugins (agentkit-system) to a desired list.
 * Purely additive: registered plugins (Hub or locally installed) own their
 * ids — a base plugin never overrides a registration, and a Hub entry with
 * the same id wins because the registration was applied through sync and
 * this list is only consulted for what else must always be present.
 */
export function mergeDesiredPlugins(
  base: PluginConfig[],
  hub: PluginConfig[],
): PluginConfig[] {
  const registeredIds = new Set(hub.map((plugin) => plugin.id));
  return [...hub, ...base.filter((plugin) => !registeredIds.has(plugin.id))];
}

/**
 * Enriches the active snapshot with the per-plugin sync outcome (localHead /
 * diverged / aheadCount) so the Hub ledger sees divergence, not just commits.
 */
function withOutcomes(
  snapshot: ActivePluginSnapshot[],
  results: InstalledPluginWithOutcome[],
): ActivePluginSnapshot[] {
  const outcomes = new Map(
    results.map((plugin) => [plugin.id, plugin.outcome]),
  );
  return snapshot.map((entry) => {
    const outcome = outcomes.get(entry.id);
    if (!outcome) return entry;
    return {
      ...entry,
      localHead: outcome.localHead,
      diverged: outcome.diverged,
      aheadCount: outcome.aheadCount,
    };
  });
}

function runnerStartFailurePayload(error: unknown): Record<string, unknown> {
  return {
    reason: "runner_start_failed",
    message: error instanceof Error ? error.message : String(error),
  };
}

function runnerStreamFailurePayload(error: unknown): Record<string, unknown> {
  return {
    reason: "runner_stream_failed",
    message: error instanceof Error ? error.message : String(error),
  };
}

function describeCommand(command: ClientCommand): string {
  if (command.kind === "agent.run") return command.runtime;
  if (command.kind === "capability.invoke") return command.capabilityId;
  return "cancel";
}

function logExecution(level: "debug" | "info" | "warn", event: string, executionId: string, meta?: Record<string, unknown>): void {
  bridgeLog[level]("execution", event, { executionId, ...meta });
}

type ProjectResolver = ProjectDirectoryResolver["resolve"];

function platformRunInput(
  command: AgentRunCommand,
  resolveProject?: ProjectResolver,
  pluginReposFor?: (runtime: string) => string[],
  maxTurns = 30,
): PlatformRunInput {
  const prompt = command.payload.prompt;
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    throw new TypeError("agent.run payload.prompt must be a nonempty string");
  }

  const optionalString = (value: unknown): string | undefined =>
    typeof value === "string" && value.length > 0 ? value : undefined;

  const requestedProject = optionalString(command.payload.project);
  const resolved = resolveProject?.(requestedProject, command.runtime);
  const cwd = optionalString(command.payload.cwd) ?? resolved?.path;

  return {
    platform: command.runtime,
    prompt,
    cwd,
    // Bound runs record under the project's own record root; the daemon fills
    // sessionDir for unbound runs through the default-workspace port.
    ...(resolved?.recordDir && cwd
      ? { sessionDir: path.join(resolved.recordDir, "sessions", command.executionId) }
      : {}),
    sessionId: optionalString(command.payload.sessionId),
    maxTurns,
    ...(command.runtime === "claude"
      ? { pluginDirs: pluginReposFor?.(command.runtime) ?? [] }
      : {}),
    model: optionalString(command.payload.model),
    context: {
      ...command.payload,
      ...(requestedProject ? { resolvedProjectPath: cwd } : {}),
      ...(resolved?.recordDir
        ? { projectRecordDir: resolved.recordDir }
        : {}),
    },
  };
}

let capabilityRowCounter = 0;

/** Maps a runner PlatformEvent onto a journal frame input: row events become
 * item-keyed snapshot rows; session/usage/activity ride as additive
 * ephemerals (Orca rides the same class of fields on its batches). */
function toJournalFrame(
  executionId: string,
  event: PlatformEvent & {
    type: "row" | "session" | "usage" | "activity";
  },
): Omit<Extract<ExecutionFrame, { kind: "journal" }>, "eventSeq"> {
  const occurredAt = new Date().toISOString();
  if (event.type === "row") {
    const item: WireJournalRow = event.payload.item;
    return { executionId, kind: "journal", occurredAt, rows: [item] };
  }
  const ephemerals =
    event.type === "session"
      ? { session: event.payload }
      : event.type === "usage"
        ? { usage: event.payload }
        : { activity: event.payload };
  return { executionId, kind: "journal", occurredAt, rows: [], ephemerals };
}

function workspaceFromLocalContext(source: LocalContextSource): string {
  if (typeof source.workspace === "string") return source.workspace;
  if (
    source.workspace &&
    typeof source.workspace === "object" &&
    !Array.isArray(source.workspace) &&
    typeof source.workspace.path === "string"
  ) {
    return source.workspace.path;
  }
  return "";
}

function executionContext(
  command: CapabilityInvokeCommand,
): Record<string, unknown> {
  return {
    executionId: command.executionId,
    taskId: command.taskId,
    commandId: command.commandId,
    attempt: command.attempt,
  };
}

/**
 * Coordinates durable task admission, local execution policy, and outbox
 * delivery. Vendor runtimes and shell hosts remain outside this class.
 */
export class ClientSupervisor {
  private readonly policy: LocalPolicy;
  private readonly capabilityContext: CapabilityContextResolver;
  private readonly maxConcurrentRuns: number;
  private readonly maxTurns: number;
  private readonly pluginSyncInFlight = new Map<string, Promise<void>>();
  private lastInventoryReportAt = 0;
  private readonly capabilityAbortControllers = new Map<
    string,
    AbortController
  >();
  private readonly runnerConsumptionTasks = new Map<string, Promise<void>>();
  private readonly capabilityConsumptionTasks = new Map<
    string,
    Promise<void>
  >();
  private started = false;
  private shuttingDown = false;

  constructor(private readonly options: ClientSupervisorOptions) {
    this.policy = options.policy ?? (() => "deny");
    this.capabilityContext = options.capabilityContext ?? (() => ({}));
    this.maxConcurrentRuns =
      options.maxConcurrentRuns ?? Number.MAX_SAFE_INTEGER;
    this.maxTurns = options.maxTurns ?? 30;
    if (
      !Number.isSafeInteger(this.maxConcurrentRuns) ||
      this.maxConcurrentRuns < 1
    ) {
      throw new RangeError("maxConcurrentRuns must be a positive safe integer");
    }
    if (!Number.isSafeInteger(this.maxTurns) || this.maxTurns < 1) {
      throw new RangeError("maxTurns must be a positive safe integer");
    }
  }

  async start(): Promise<void> {
    if (this.started) return;
    await this.options.transport.connect({
      command: async (command) => this.handleCommand(command),
      pluginSync: async (input) => this.handlePluginSync(input),
      connected: async () => {
        await this.flush();
        void this.reportInventory();
      },
    });
    this.started = true;
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    await this.options.transport.close();
  }

  /**
   * Service shutdown has a stricter lifecycle than an ordinary transport
   * disconnect: persist cancellation and signal every locally owned child
   * before the socket and state store are released.
   */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const execution of this.options.store.listExecutions()) {
      if (isActive(execution.state)) {
        await this.cancelActiveExecution(execution.executionId);
      }
    }
    await this.waitForConsumptionTasks();
    await this.options.runner.waitForIdle?.();
    await this.stop();
  }

  /**
   * Approval only resumes the exact persisted structured command. It never
   * accepts a replacement command, entrypoint, or argument vector.
   */
  async approve(executionId: string): Promise<void> {
    const execution = this.requireExecution(executionId);
    if (execution.state !== "awaiting_approval") {
      throw new Error(`Execution ${executionId} is not awaiting approval`);
    }
    if (execution.command.kind === "agent.run") {
      await this.startPersistedAgentRun(execution);
      return;
    }
    if (execution.command.kind === "capability.invoke") {
      await this.startApprovedCapability(execution);
      return;
    }
    throw new Error(`Execution ${executionId} cannot be approved`);
  }

  /**
   * Answers an in-flight tool approval inside a running execution. The
   * decision crosses the runner wire to the blocked child; unknown request
   * ids are runner-level errors and surface here.
   */
  async respondToolApproval(
    executionId: string,
    requestId: string,
    decision: "allow" | "deny",
    reason?: string,
  ): Promise<void> {
    if (!this.options.runner.respondToolApproval) {
      throw new Error("The runner does not support in-flight tool approvals");
    }
    logExecution("info", "tool_approval_responded", executionId, {
      requestId,
      decision,
    });
    this.options.runner.respondToolApproval(
      executionId,
      requestId,
      decision,
      reason,
    );
  }

  /**
   * Pushes durable outbox rows and removes only the watermark each execution
   * actually received. A failed push does not touch local state, so reconnect
   * replay remains possible; the failure propagates to the caller.
   */
  async flush(): Promise<void> {
    await this.deliver(this.options.store.listUnackedEvents());
  }

  /** Pushes and acknowledges without swallowing failures, for callers that await delivery. */
  private async deliver(events: ReturnType<ClientStateStore["listUnackedEvents"]>): Promise<void> {
    const receivedWatermarks = await this.options.transport.push(events);
    const sentWatermarks = new Map<string, number>();
    for (const event of events) {
      const current = sentWatermarks.get(event.executionId) ?? 0;
      sentWatermarks.set(event.executionId, Math.max(current, event.eventSeq));
    }

    const acknowledgements: Array<[string, number]> = [];
    for (const [executionId, watermark] of Object.entries(receivedWatermarks)) {
      const sentWatermark = sentWatermarks.get(executionId);
      if (sentWatermark === undefined) continue;
      if (!Number.isSafeInteger(watermark) || watermark < 0) {
        throw new RangeError(
          `Invalid acknowledgement watermark for ${executionId}`,
        );
      }
      acknowledgements.push([executionId, Math.min(watermark, sentWatermark)]);
    }

    for (const [executionId, watermark] of acknowledgements) {
      this.options.store.acknowledge(executionId, watermark);
    }
  }

  private async handleCommand(command: ClientCommand): Promise<void> {
    if (command.kind === "cancel") {
      logExecution("info", "cancel_requested", command.executionId);
      await this.cancelActiveExecution(command.executionId);
      return;
    }
    if (command.kind === "respond_policy_approval") {
      logExecution("info", "policy_approval_command", command.executionId, {
        decision: command.decision,
      });
      const execution = this.options.store.getExecution(command.executionId);
      if (!execution || execution.state !== "awaiting_approval") {
        logExecution("warn", "policy_approval_unknown", command.executionId);
        return;
      }
      if (command.decision === "deny") {
        this.options.store.transition(command.executionId, "rejected", {
          reason: command.reason ?? "local_policy_denied",
        });
        return;
      }
      // Allow: the persisted run start accepts awaiting_approval and resumes
      // in place — no new execution is created.
      await this.startPersistedAgentRun(execution);
      return;
    }
    if (command.kind === "respond_tool_approval") {
      logExecution("info", "tool_approval_command", command.executionId, {
        requestId: command.requestId,
        decision: command.decision,
      });
      await this.respondToolApproval(
        command.executionId,
        command.requestId,
        command.decision,
        command.reason,
      );
      return;
    }

    logExecution("info", "command_received", command.executionId, {
      kind: command.kind,
      runtime: describeCommand(command),
    });

    const pluginSnapshot =
      command.kind === "agent.run"
        ? (this.options.plugins?.snapshotActivePlugins(command.runtime) ?? [])
        : [];
    const admission = this.options.store.admit(command, { pluginSnapshot });
    if (admission.disposition === "duplicate") return;

    if (command.kind === "capability.invoke") {
      await this.handleCapabilityCommand(command);
      return;
    }

    const decision = await this.decide(command);
    const execution = this.options.store.getExecution(command.executionId);
    if (!execution || execution.state !== "received") return;

    if (decision === "deny") {
      logExecution("warn", "local_policy_denied", command.executionId);
      this.options.store.transition(command.executionId, "rejected", {
        reason: "local_policy_denied",
      });
      return;
    }
    if (decision === "approval") {
      logExecution("info", "awaiting_approval", command.executionId);
      // The transition publishes the attention status frame (with the policy
      // gate descriptor) so approver UIs see it without polling. Deliver now:
      // the frame stays in the local outbox until the next flush otherwise.
      this.options.store.transition(command.executionId, "awaiting_approval", {
        reason: "local_policy_requires_approval",
      });
      const events = this.options.store.listUnackedEvents(command.executionId);
      void this.deliver(events).catch(() => {
        // Reconnect replay owns redelivery.
      });
      return;
    }

    await this.startPersistedAgentRun(execution);
  }

  private async decide(command: AgentRunCommand): Promise<LocalPolicyDecision> {
    try {
      const decision = await this.policy(command);
      return LOCAL_POLICY_DECISIONS.includes(decision) ? decision : "deny";
    } catch {
      return "deny";
    }
  }

  private async handleCapabilityCommand(
    command: CapabilityInvokeCommand,
  ): Promise<void> {
    const resolved = await this.resolveActiveCapability(
      command.executionId,
      command,
    );
    if (!resolved) return;
    if (
      !this.validateCapabilityInput(
        command.executionId,
        resolved,
        command.input,
      )
    ) {
      return;
    }

    let source: LocalContextSource;
    let context: Record<string, unknown>;
    try {
      source = this.capabilityContext(command, resolved);
      context = buildCapabilityContext(resolved.capability.contextKeys, {
        ...source,
        execution: executionContext(command),
      });
    } catch {
      this.options.store.transition(command.executionId, "rejected", {
        reason: "capability_context_invalid",
      });
      return;
    }

    const decision = this.options.capabilityPolicy
      ? decideCapability(
          this.options.capabilityPolicy,
          resolved.plugin,
          resolved.capability,
          workspaceFromLocalContext(source),
        )
      : { mode: "deny" as const, reason: "capability_policy_unavailable" };

    if (decision.mode === "deny") {
      this.options.store.transition(command.executionId, "rejected", {
        reason: decision.reason,
      });
      return;
    }
    if (decision.mode === "approval") {
      this.options.store.transition(command.executionId, "awaiting_approval", {
        reason: decision.reason,
      });
      return;
    }
    this.startPersistedCapability(command.executionId, resolved, context);
  }

  private async startApprovedCapability(
    execution: StoredExecution,
  ): Promise<void> {
    if (execution.command.kind !== "capability.invoke") return;
    const command = execution.command;
    const resolved = await this.resolveActiveCapability(
      execution.executionId,
      command,
    );
    if (!resolved) return;
    if (
      !this.validateCapabilityInput(
        execution.executionId,
        resolved,
        command.input,
      )
    ) {
      return;
    }

    let source: LocalContextSource;
    let context: Record<string, unknown>;
    try {
      source = this.capabilityContext(command, resolved);
      context = buildCapabilityContext(resolved.capability.contextKeys, {
        ...source,
        execution: executionContext(command),
      });
    } catch {
      this.options.store.transition(execution.executionId, "rejected", {
        reason: "capability_context_invalid",
      });
      return;
    }
    const decision = this.options.capabilityPolicy
      ? decideCapability(
          this.options.capabilityPolicy,
          resolved.plugin,
          resolved.capability,
          workspaceFromLocalContext(source),
        )
      : { mode: "deny" as const, reason: "capability_policy_unavailable" };
    if (decision.mode === "deny") {
      this.options.store.transition(execution.executionId, "rejected", {
        reason: decision.reason,
      });
      return;
    }
    this.startPersistedCapability(execution.executionId, resolved, context);
  }

  private async resolveActiveCapability(
    executionId: string,
    command: CapabilityInvokeCommand,
  ): Promise<ResolvedActiveCapability | null> {
    const host = this.options.capabilityHost;
    if (!host) {
      this.options.store.transition(executionId, "rejected", {
        reason: "capability_host_unavailable",
      });
      return null;
    }
    try {
      const resolved = await host.resolveActiveCapability(command.capabilityId);
      if (resolved) return resolved;
    } catch {
      this.options.store.transition(executionId, "rejected", {
        reason: "capability_resolution_failed",
      });
      return null;
    }
    this.options.store.transition(executionId, "rejected", {
      reason: "capability_not_found",
    });
    return null;
  }

  private validateCapabilityInput(
    executionId: string,
    resolved: ResolvedActiveCapability,
    input: unknown,
  ): boolean {
    if (validateCapabilityInput(resolved.capability.inputSchema, input)) {
      return true;
    }
    this.options.store.transition(executionId, "rejected", {
      reason: "capability_input_invalid",
    });
    return false;
  }

  private startPersistedCapability(
    executionId: string,
    resolved: ResolvedActiveCapability,
    context: Record<string, unknown>,
  ): void {
    const execution = this.options.store.getExecution(executionId);
    if (
      !execution ||
      execution.command.kind !== "capability.invoke" ||
      (execution.state !== "received" &&
        execution.state !== "awaiting_approval")
    ) {
      return;
    }
    const host = this.options.capabilityHost;
    if (!host) {
      this.options.store.transition(executionId, "rejected", {
        reason: "capability_host_unavailable",
      });
      return;
    }

    if (this.shuttingDown) {
      this.options.store.transition(executionId, "cancelled", {
        reason: "daemon_stopping",
      });
      return;
    }
    if (!this.hasCapacity()) {
      this.options.store.transition(executionId, "rejected", {
        reason: "local_capacity_exhausted",
      });
      return;
    }

    const controller = new AbortController();
    this.options.store.transition(executionId, "running", {
      capabilityId: resolved.capability.id,
      pluginSnapshot: [
        {
          id: resolved.plugin.id,
          resolvedCommit: resolved.plugin.resolvedCommit,
        },
      ],
    });
    this.capabilityAbortControllers.set(executionId, controller);
    try {
      const events = host.invoke(
        resolved,
        execution.command.input,
        context,
        controller.signal,
      );
      this.trackConsumptionTask(
        this.capabilityConsumptionTasks,
        executionId,
        this.consumeCapabilityEvents(executionId, events, controller),
      );
    } catch {
      this.capabilityAbortControllers.delete(executionId);
      this.transitionRunningExecution(executionId, "failed", {
        reason: "capability_start_failed",
      });
    }
  }

  private async consumeCapabilityEvents(
    executionId: string,
    events: AsyncIterable<CapabilityEvent>,
    controller: AbortController,
  ): Promise<void> {
    try {
      for await (const event of events) {
        if (event.type === "progress" || event.type === "log") {
          if (
            this.options.store.getExecution(executionId)?.state === "running"
          ) {
            // Capability progress is not a platform journal; the supervisor
            // mints its status rows (identity rule still: one row per item).
            const itemId = `cap:${executionId}:${capabilityRowCounter++}`;
            this.options.store.appendEvent({
              executionId,
              kind: "journal",
              occurredAt: new Date().toISOString(),
              rows: [
                {
                  itemId,
                  turn: itemId,
                  revision: 1,
                  observedAt: Date.now(),
                  settled: true,
                  body: {
                    kind: "status",
                    text: JSON.stringify(event.payload),
                  },
                },
              ],
            });
          }
          continue;
        }
        if (event.type === "result") {
          this.transitionRunningExecution(executionId, "done", event.payload);
          return;
        }
        this.transitionRunningExecution(executionId, "failed", event.payload);
        return;
      }
      this.transitionRunningExecution(executionId, "failed", {
        reason: "capability_stream_ended",
      });
    } catch {
      this.transitionRunningExecution(executionId, "failed", {
        reason: "capability_stream_failed",
      });
    } finally {
      if (this.capabilityAbortControllers.get(executionId) === controller) {
        this.capabilityAbortControllers.delete(executionId);
      }
    }
  }

  /**
   * Plugin desired state is independent of task admission. A failure records no
   * successful revision, reports a typed rejection if the transport supports
   * it, and deliberately leaves all in-flight runners untouched.
   */
  private async handlePluginSync(input: {
    revision: string;
    plugins: PluginConfig[];
    inventoryQuery: boolean;
  }): Promise<void> {
    const existing = this.pluginSyncInFlight.get(input.revision);
    if (existing) return existing;

    const work = this.syncPluginRevision(input);
    this.pluginSyncInFlight.set(input.revision, work);
    try {
      await work;
    } finally {
      if (this.pluginSyncInFlight.get(input.revision) === work) {
        this.pluginSyncInFlight.delete(input.revision);
      }
    }
  }

  private async syncPluginRevision(input: {
    revision: string;
    plugins: PluginConfig[];
    inventoryQuery: boolean;
  }): Promise<void> {
    const plugins = this.options.plugins;
    if (!plugins) {
      await this.reportPluginSync({
        type: "plugin.sync.ack",
        revision: input.revision,
        status: "failed",
        plugins: [],
        error: {
          code: "plugin_sync_failed",
          message: "plugin_manager_unavailable",
        },
      });
      return;
    }

    if (input.inventoryQuery) {
      // A query-only downlink must never install, deactivate, or advance the
      // durable revision watermark; it is answered from the current snapshot.
      await this.reportPluginSync({
        type: "plugin.sync.ack",
        revision: input.revision,
        status: "already_applied",
        plugins: plugins.snapshotActivePlugins(),
      });
      await this.reportInventory({ force: true });
      return;
    }

    if (this.options.store.getLastPluginSyncRevision() === input.revision) {
      await this.reportPluginSync({
        type: "plugin.sync.ack",
        revision: input.revision,
        status: "already_applied",
        plugins: plugins.snapshotActivePlugins(),
      });
      return;
    }
    try {
      const result = await plugins.sync(
        mergeDesiredPlugins(this.options.basePlugins ?? [], input.plugins),
      );
      const failed = result.find((plugin) => plugin.status === "failed");
      if (failed) {
        await this.reportPluginSync({
          type: "plugin.sync.ack",
          revision: input.revision,
          status: "failed",
          plugins: withOutcomes(plugins.snapshotActivePlugins(), result),
          error: {
            code: "plugin_sync_failed",
            message: failed.lastError ?? `Plugin ${failed.id} could not sync`,
          },
        });
        return;
      }

      this.options.store.recordPluginSyncSuccess(input.revision);
      await this.reportPluginSync({
        type: "plugin.sync.ack",
        revision: input.revision,
        status: "applied",
        plugins: withOutcomes(plugins.snapshotActivePlugins(), result),
      });
      void this.reportInventory();
    } catch (error) {
      await this.reportPluginSync({
        type: "plugin.sync.ack",
        revision: input.revision,
        status: "failed",
        plugins: plugins.snapshotActivePlugins(),
        error: {
          code: "plugin_sync_failed",
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private async reportPluginSync(
    acknowledgement: PluginSyncAcknowledgement,
  ): Promise<void> {
    try {
      await this.options.transport.reportPluginSync?.(acknowledgement);
    } catch {
      // The revision outcome is durable locally; a later plugin.sync delivery
      // receives an already_applied or retryable failed acknowledgement.
    }
  }

  /**
   * Builds the report from local state only. A platform probe failure degrades
   * to an empty platform list so the Hub still learns the plugin inventory.
   */
  private async buildInventoryReport(): Promise<InventoryReport> {
    const provider = this.options.inventoryProvider;
    if (!provider) {
      throw new Error("Inventory provider is unavailable");
    }
    let platforms: InventoryReport["platforms"] = [];
    let plugins: PluginInventoryEntry[] = [];
    let projects: InventoryReport["projects"] = [];
    try {
      const report = await provider();
      platforms = report.platforms;
      plugins = report.plugins;
      projects = report.projects;
    } catch {
      platforms = [];
    }
    plugins = this.pluginInventoryEntries();
    projects = this.options.projectResolver?.list().map(({ name }) => ({ name })) ?? projects;
    return {
      type: "inventory.report",
      reportedAt: new Date().toISOString(),
      platforms,
      plugins,
      projects,
    };
  }

  private pluginInventoryEntries(): PluginInventoryEntry[] {
    return this.options.store.listPluginStates().map(({ plugin }) => ({
      id: plugin.id,
      gitUrl: plugin.gitUrl,
      ...(plugin.ref ? { ref: plugin.ref } : {}),
      enabled: plugin.enabled,
      status: plugin.status,
      resolvedCommit: plugin.resolvedCommit,
      installedAt: plugin.installedAt,
      ...(plugin.lastError ? { lastError: plugin.lastError } : {}),
      ...(plugin.localHead ? { localHead: plugin.localHead } : {}),
      ...(plugin.diverged !== undefined ? { diverged: plugin.diverged } : {}),
      ...(plugin.aheadCount !== undefined
        ? { aheadCount: plugin.aheadCount }
        : {}),
      ...(plugin.delivery && plugin.delivery.length > 0
        ? { delivery: plugin.delivery }
        : {}),
    }));
  }

  /**
   * Inventory reporting is best-effort: it never blocks flush, ack, or the
   * plugin sync lifecycle. Proactive reports (connect, post-sync) share a
   * short throttle; Hub-issued queries bypass it via force.
   */
  private async reportInventory(
    { force = false }: { force?: boolean } = {},
  ): Promise<void> {
    if (!this.options.inventoryProvider) return;
    if (typeof this.options.transport.reportInventory !== "function") return;
    const now = Date.now();
    if (!force && now - this.lastInventoryReportAt < 5_000) return;
    try {
      const report = await this.buildInventoryReport();
      await this.options.transport.reportInventory(report);
      this.lastInventoryReportAt = Date.now();
    } catch (error) {
      bridgeLog.warn("execution", "inventory_report_failed", {
        error: String(error),
      });
    }
  }

  /**
   * Local refresh on operator demand: re-reports the currently installed
   * plugins without waiting for a Hub-pushed plugin.sync. The revision is
   * the last applied one when known, or a client-local marker otherwise.
   */
  async refreshPlugins(): Promise<void> {
    const plugins = this.options.plugins;
    if (!plugins) throw new Error("Plugin manager is unavailable");
    const revision = this.options.store.getLastPluginSyncRevision();
    await this.reportPluginSync({
      type: "plugin.sync.ack",
      revision: revision ?? `local-${new Date().toISOString()}`,
      status: revision ? "already_applied" : "applied",
      plugins: plugins.snapshotActivePlugins(),
    });
  }

  /**
   * Offline plugin operations: the same manager path a Hub plugin.sync takes,
   * triggered locally so hub outages cannot block fetching new plugin code.
   */
  async pluginCheck(desired: PluginConfig[]): Promise<unknown> {
    const plugins = this.options.plugins;
    if (!plugins) throw new Error("Plugin manager is unavailable");
    return plugins.check(desired);
  }

  async pluginUpdate(
    desired: PluginConfig[],
  ): Promise<InstalledPluginWithOutcome[]> {
    const plugins = this.options.plugins;
    if (!plugins) throw new Error("Plugin manager is unavailable");
    const result = await plugins.sync(
      mergeDesiredPlugins(this.options.basePlugins ?? [], desired),
    );
    void this.reportInventory();
    return result;
  }

  async pluginForce(id: string, commit?: string): Promise<unknown> {
    const plugins = this.options.plugins;
    if (!plugins) throw new Error("Plugin manager is unavailable");
    const plugin = await plugins.forceTo(id, commit);
    void this.reportInventory();
    return plugin;
  }

  /**
   * Local registration: install one plugin through the standard manager
   * path with origin "local" (persisted), so Hub full-state pushes cannot
   * remove it. Reports inventory so the Hub sees the machine-owned plugin.
   */
  async pluginInstall(input: {
    id: string;
    gitUrl: string;
    ref?: string;
    enabled?: boolean;
  }): Promise<unknown> {
    const plugins = this.options.plugins;
    if (!plugins) throw new Error("Plugin manager is unavailable");
    const result = await plugins.sync([
      {
        id: input.id,
        gitUrl: input.gitUrl,
        ...(input.ref ? { ref: input.ref } : {}),
        enabled: input.enabled !== false,
        origin: "local",
      },
    ]);
    void this.reportInventory();
    return result[0];
  }

  /**
   * Removes a local registration: deactivate through the manager (which
   * also dispatches per-platform uninstalls) and report the new state.
   * Hub-registered plugins refuse here — they are removed from the Hub.
   */
  async pluginRemove(id: string): Promise<unknown> {
    const plugins = this.options.plugins;
    if (!plugins?.remove) {
      throw new Error("This daemon does not support plugin removal");
    }
    const plugin = await plugins.remove(id);
    void this.reportInventory();
    return plugin;
  }

  private async startPersistedAgentRun(
    execution: StoredExecution,
  ): Promise<void> {
    if (execution.command.kind !== "agent.run") {
      throw new Error(`Execution ${execution.executionId} is not an agent run`);
    }
    if (
      execution.state !== "received" &&
      execution.state !== "awaiting_approval"
    ) {
      return;
    }

    if (this.shuttingDown) {
      this.options.store.transition(execution.executionId, "cancelled", {
        reason: "daemon_stopping",
      });
      return;
    }
    if (!this.hasCapacity()) {
      this.options.store.transition(execution.executionId, "rejected", {
        reason: "local_capacity_exhausted",
      });
      return;
    }

    // The workspace is prepared BEFORE the running transition: once an
    // execution reports running, the runner child is started in the same
    // synchronous block, so downstream observers never see a "running"
    // execution without a live child. Workspace failure rejects up front
    // instead of dying mid-run.
    let runInput: PlatformRunInput;
    try {
      runInput = platformRunInput(execution.command, (name, runtime) => {
        const resolved = this.options.projectResolver?.resolve(name, runtime);
        if (!resolved) return undefined;
        return { path: resolved.path, recordDir: resolved.recordDir };
      }, (runtime) => {
        // Active plugin repos for this runtime: claude consumes them as
        // --plugin-dir; other platforms ignore the field (their plugins
        // arrive through the dispatcher's install commands). The plugins
        // root comes from the manager options; when absent, no dirs.
        const plugins = this.options.plugins;
        const root = this.options.pluginsRoot;
        if (!plugins || !root) return [];
        void runtime;
        return plugins
          .snapshotActivePlugins()
          .map((plugin) => path.join(root, plugin.id, "repo"));
      }, this.maxTurns);
      // An unbound run takes a managed scratch cwd when the host supplies a
      // default-workspace port; otherwise the adapter default applies.
      if (!runInput.cwd && this.options.defaultWorkspace) {
        const workspace = await this.options.defaultWorkspace.prepare({
          platform: execution.command.runtime,
          executionId: execution.executionId,
        });
        runInput.cwd = workspace.cwd;
        runInput.sessionDir = workspace.sessionDir;
      }
    } catch (error) {
      this.options.store.transition(execution.executionId, "rejected", {
        reason: "workspace_prepare_failed",
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    this.options.store.transition(execution.executionId, "running", {
      runtime: execution.command.runtime,
      pluginSnapshot: execution.pluginSnapshot,
    });
    try {
      const events = this.options.runner.start(
        execution.executionId,
        runInput,
      );
      this.trackConsumptionTask(
        this.runnerConsumptionTasks,
        execution.executionId,
        this.consumeRunnerEvents(execution.executionId, events),
      );
    } catch (error) {
      this.transitionRunningExecution(
        execution.executionId,
        "failed",
        runnerStartFailurePayload(error),
      );
    }
  }

  private async cancelActiveExecution(executionId: string): Promise<void> {
    const execution = this.options.store.getExecution(executionId);
    if (!execution || !isActive(execution.state)) return;

    this.options.store.transition(executionId, "cancelled", {
      reason: "cancel_requested",
    });
    const capabilityAbort = this.capabilityAbortControllers.get(executionId);
    if (capabilityAbort) {
      capabilityAbort.abort();
      return;
    }
    if (execution.command.kind === "capability.invoke") {
      return;
    }
    try {
      await this.options.runner.cancel(executionId);
    } catch {
      // Cancellation intent is already durable. Runner cleanup must not cause
      // a retrying Hub transport to reverse or replace that terminal state.
    }
  }

  private async consumeRunnerEvents(
    executionId: string,
    events: AsyncIterable<PlatformEvent>,
  ): Promise<void> {
    try {
      for await (const event of events) {
        if (
          event.type === "row" ||
          event.type === "session" ||
          event.type === "usage" ||
          event.type === "activity"
        ) {
          if (event.type === "session") {
            logExecution("debug", "runner_session", executionId, {
              payload: event.payload,
            });
          }
          if (event.type === "row") {
            const body = event.payload.item.body;
            if (body.kind === "approval") {
              if (body.state === "pending") {
                // In-band approval: the run parks on it. Publish attention
                // with the approval descriptor so downstream can act.
                logExecution("info", "runner_approval_request", executionId, {
                  requestId: body.requestId,
                  toolName: body.toolName,
                });
                this.publishStatusIfRunning(executionId, {
                  phase: "attention",
                  toolName: body.toolName,
                  approvalRequestId: body.requestId,
                });
              } else if (body.state === "resolved") {
                // Decision landed: back to working.
                this.publishStatusIfRunning(executionId, { phase: "working" });
              }
            }
          }
          this.appendProgressIfRunning(executionId, event);
          continue;
        }
        if (event.type === "done") {
          logExecution("info", "runner_done", executionId, {
            payload: event.payload,
          });
          this.transitionRunningExecution(executionId, "done", event.payload);
          return;
        }
        logExecution("warn", "runner_failed", executionId, {
          payload: event.payload,
        });
        this.transitionRunningExecution(
          executionId,
          "failed",
          event.payload ?? { reason: "runner_error" },
        );
        return;
      }
      logExecution("warn", "runner_stream_ended", executionId);
      this.transitionRunningExecution(executionId, "failed", {
        reason: "runner_stream_ended",
      });
    } catch (error) {
      this.transitionRunningExecution(
        executionId,
        "failed",
        runnerStreamFailurePayload(error),
      );
    }
  }

  private hasCapacity(): boolean {
    return (
      this.options.store.listExecutions().filter((execution) => {
        return execution.state === "running";
      }).length < this.maxConcurrentRuns
    );
  }

  private trackConsumptionTask(
    tasks: Map<string, Promise<void>>,
    executionId: string,
    task: Promise<void>,
  ): void {
    tasks.set(executionId, task);
    void task.then(
      () => {
        if (tasks.get(executionId) === task) tasks.delete(executionId);
      },
      () => {
        if (tasks.get(executionId) === task) tasks.delete(executionId);
      },
    );
  }

  private async waitForConsumptionTasks(): Promise<void> {
    while (
      this.runnerConsumptionTasks.size > 0 ||
      this.capabilityConsumptionTasks.size > 0
    ) {
      await Promise.all([
        ...this.runnerConsumptionTasks.values(),
        ...this.capabilityConsumptionTasks.values(),
      ]);
    }
  }

  private appendProgressIfRunning(
    executionId: string,
    event: PlatformEvent & {
      type: "row" | "session" | "usage" | "activity";
    },
  ): void {
    if (this.options.store.getExecution(executionId)?.state !== "running") {
      return;
    }
    this.options.store.appendEvent(toJournalFrame(executionId, event));
  }

  private publishStatusIfRunning(
    executionId: string,
    status: ProjectedExecutionStatus,
  ): void {
    if (this.options.store.getExecution(executionId)?.state !== "running") {
      return;
    }
    this.options.store.publishStatus(executionId, status);
  }

  private transitionRunningExecution(
    executionId: string,
    nextState: Extract<ExecutionState, "done" | "failed">,
    payload?: Record<string, unknown>,
  ): void {
    if (this.options.store.getExecution(executionId)?.state !== "running") {
      return;
    }
    const event = this.options.store.transition(executionId, nextState, payload);
    logExecution(nextState === "done" ? "info" : "warn", "execution_terminal", executionId, {
      state: nextState,
    });
    // A terminal state exists only to be observed upstream: deliver it now so a
    // healthy connection reports completion immediately; a failed push stays
    // durable for reconnect replay.
    void (async () => {
      const events = this.options.store.listUnackedEvents(executionId);
      try {
        await this.deliver(events);
      } catch {
        // Reconnect replay owns redelivery.
      }
    })();
  }

  private requireExecution(executionId: string): StoredExecution {
    const execution = this.options.store.getExecution(executionId);
    if (!execution) throw new Error(`Unknown execution ${executionId}`);
    return execution;
  }
}
