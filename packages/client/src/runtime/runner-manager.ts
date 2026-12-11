import { platformErrorEvent } from "./shared/platform-event.js";
import type {
  PlatformEvent,
  PlatformId,
  PlatformRunInput,
  RunnerManager,
} from "./types.js";

const DEFAULT_STALL_TIMEOUT_MS = 5 * 60 * 1000;
/**
 * Absolute ceiling for one execution regardless of event flow. Generous on
 * purpose: long but healthy agent turns keep resetting the stall timer.
 */
const DEFAULT_TOTAL_TIMEOUT_MS = 10 * 60 * 1000;
/**
 * Slow-failure watchdog: a healthy run emits its first event (at least
 * `init`) within seconds. Waiting far longer than that means the platform
 * child is stuck on network/auth/startup.
 */
const DEFAULT_FIRST_EVENT_TIMEOUT_MS = 120_000;
/**
 * How long an in-band approval may stay unanswered before the run fails.
 * A parked approval suspends the stall and total watchdogs — a human
 * decision legitimately takes longer than either — so this is the only
 * ceiling that applies while a request is open. Null parks indefinitely.
 */
const DEFAULT_APPROVAL_TIMEOUT_MS: number | null = null;

type TimerHandle = unknown;

export type RunnerManagerOptions = {
  /** Platform adapters; one execution resolves its adapter by input.platform. */
  adapters?: PlatformAdapterLookup;
  /**
   * http(s) proxy endpoint forwarded to platform children as
   * HTTPS_PROXY/HTTP_PROXY (plus NO_PROXY=localhost,127.0.0.1 so hub traffic
   * stays direct). Consumed via `platformChildEnv` when constructing the
   * adapter registry; absent means inherit the daemon env as-is.
   */
  proxyUrl?: string;
  /** How long the event flow may stay silent before the run fails. Reset by every event. */
  stallTimeoutMs?: number;
  /** Absolute wall-clock ceiling for one execution, regardless of event flow. */
  totalTimeoutMs?: number;
  /**
   * Armed at start and disarmed by the first event. Firing produces a
   * `runner_timeout` failure carrying the phase marker.
   */
  firstEventTimeoutMs?: number;
  /** Ceiling for one unanswered in-band approval; null parks indefinitely. */
  approvalTimeoutMs?: number | null;
  /** Test seam for deterministic timeout coverage. */
  scheduleTimeout?: (callback: () => void, delayMs: number) => TimerHandle;
  clearScheduledTimeout?: (timer: TimerHandle) => void;
};

/** Minimal registry surface the manager needs; the full registry satisfies it. */
export type PlatformAdapterLookup = {
  get(id: PlatformId): {
    id: PlatformId;
    start(
      input: PlatformRunInput,
      signal: AbortSignal,
    ): AsyncIterable<PlatformEvent>;
    respondApproval?(
      requestId: string,
      decision: "allow" | "deny",
      reason?: string,
    ): boolean;
  };
};

class PlatformEventQueue implements AsyncIterable<PlatformEvent> {
  private readonly values: PlatformEvent[] = [];
  private readonly waiters: Array<
    (result: IteratorResult<PlatformEvent>) => void
  > = [];
  private closed = false;

  push(value: PlatformEvent): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value, done: false });
      return;
    }
    this.values.push(value);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ value: undefined, done: true });
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<PlatformEvent> {
    while (true) {
      const next = await this.next();
      if (next.done) return;
      yield next.value;
    }
  }

  private next(): Promise<IteratorResult<PlatformEvent>> {
    const value = this.values.shift();
    if (value) return Promise.resolve({ value, done: false });
    if (this.closed) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve) => this.waiters.push(resolve));
  }
}

type ActiveRun = {
  executionId: string;
  events: PlatformEventQueue;
  abort: AbortController;
  totalTimeout: TimerHandle;
  stallTimeout: TimerHandle;
  firstEventTimeout: TimerHandle;
  firstEventSeen: boolean;
  outputClosed: boolean;
  /** Set when a terminal event or failure already settled the stream. */
  streamSettled: boolean;
  /** Set by cancel(); an AbortError surfacing afterwards is a normal finish. */
  cancelled: boolean;
  /** In-band approvals currently parked for this run, by relay request id. */
  pendingApprovals: Set<string>;
  /** Armed only while an approval parks; null parks indefinitely. */
  approvalTimeout: TimerHandle | null;
};

function defaultScheduleTimeout(
  callback: () => void,
  delayMs: number,
): TimerHandle {
  return setTimeout(callback, delayMs);
}

function defaultClearScheduledTimeout(timer: TimerHandle): void {
  clearTimeout(timer as ReturnType<typeof setTimeout>);
}

function unrefTimer(timer: TimerHandle): void {
  if (
    typeof timer === "object" &&
    timer !== null &&
    "unref" in timer &&
    typeof timer.unref === "function"
  ) {
    timer.unref();
  }
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || (error as NodeJS.ErrnoException).code === "ABORT_ERR")
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function validatePositiveTimeout(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
}

/** Environment each platform child inherits, proxy merged when set. */
export function platformChildEnv(proxyUrl?: string): NodeJS.ProcessEnv {
  if (proxyUrl === undefined) return process.env;
  return {
    ...process.env,
    HTTPS_PROXY: proxyUrl,
    HTTP_PROXY: proxyUrl,
    NO_PROXY: "localhost,127.0.0.1",
  };
}

/**
 * Runs platform adapters in the daemon process: one execution resolves its
 * adapter by `input.platform` and drains the adapter's event stream through
 * the watchdog model. Tool approvals are in-band: the adapter emits an
 * `row` event carrying a pending approval, the run parks (stall/total
 * watchdogs suspend),
 * and `respondToolApproval` routes the human decision back into the
 * adapter's protocol reply path.
 */
export class InProcessRunnerManager implements RunnerManager {
  private readonly adapters: PlatformAdapterLookup;
  private readonly stallTimeoutMs: number;
  private readonly totalTimeoutMs: number;
  private readonly firstEventTimeoutMs: number;
  private readonly approvalTimeoutMs: number | null;
  private readonly scheduleTimeout: (
    callback: () => void,
    delayMs: number,
  ) => TimerHandle;
  private readonly clearScheduledTimeout: (timer: TimerHandle) => void;
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly idleWaiters = new Set<() => void>();

  constructor(options: RunnerManagerOptions = {}) {
    this.adapters = options.adapters ?? unconfiguredAdapters();
    this.stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
    this.totalTimeoutMs = options.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
    this.firstEventTimeoutMs =
      options.firstEventTimeoutMs ?? DEFAULT_FIRST_EVENT_TIMEOUT_MS;
    this.approvalTimeoutMs =
      options.approvalTimeoutMs === undefined
        ? DEFAULT_APPROVAL_TIMEOUT_MS
        : options.approvalTimeoutMs;
    validatePositiveTimeout(this.stallTimeoutMs, "stallTimeoutMs");
    validatePositiveTimeout(this.totalTimeoutMs, "totalTimeoutMs");
    validatePositiveTimeout(this.firstEventTimeoutMs, "firstEventTimeoutMs");
    if (this.approvalTimeoutMs !== null) {
      validatePositiveTimeout(this.approvalTimeoutMs, "approvalTimeoutMs");
    }
    this.scheduleTimeout = options.scheduleTimeout ?? defaultScheduleTimeout;
    this.clearScheduledTimeout =
      options.clearScheduledTimeout ?? defaultClearScheduledTimeout;
  }

  start(
    executionId: string,
    input: PlatformRunInput,
  ): AsyncIterable<PlatformEvent> {
    const existing = this.activeRuns.get(executionId);
    if (existing) return existing.events;

    const events = new PlatformEventQueue();
    const active: ActiveRun = {
      executionId,
      events,
      abort: new AbortController(),
      totalTimeout: {} as TimerHandle,
      stallTimeout: {} as TimerHandle,
      firstEventTimeout: {} as TimerHandle,
      firstEventSeen: false,
      outputClosed: false,
      streamSettled: false,
      cancelled: false,
      pendingApprovals: new Set(),
      approvalTimeout: null,
    };

    let adapter: ReturnType<PlatformAdapterLookup["get"]>;
    try {
      adapter = this.adapters.get(input.platform);
    } catch (error) {
      events.push(
        platformErrorEvent("platform_adapter_unavailable", errorMessage(error)),
      );
      events.close();
      return events;
    }

    active.totalTimeout = this.scheduleTimeout(() => {
      if (active.streamSettled || active.outputClosed) return;
      if (active.pendingApprovals.size > 0) return; // parked on a decision
      this.reportFailure(
        active,
        "runner_timeout",
        `Runner exceeded the ${this.totalTimeoutMs}ms total limit`,
        { phase: "total" },
      );
    }, this.totalTimeoutMs);
    unrefTimer(active.totalTimeout);

    active.stallTimeout = this.scheduleTimeout(() => {
      if (active.streamSettled || active.outputClosed) return;
      if (active.pendingApprovals.size > 0) return; // parked on a decision
      this.reportFailure(
        active,
        "runner_timeout",
        `Runner received no events within ${this.stallTimeoutMs}ms`,
        { phase: "stall" },
      );
    }, this.stallTimeoutMs);
    unrefTimer(active.stallTimeout);

    active.firstEventTimeout = this.scheduleTimeout(() => {
      if (active.streamSettled || active.outputClosed || active.firstEventSeen)
        return;
      this.reportFailure(
        active,
        "runner_timeout",
        `Runner received no events within ${this.firstEventTimeoutMs}ms`,
        { phase: "first_event" },
      );
    }, this.firstEventTimeoutMs);
    unrefTimer(active.firstEventTimeout);

    this.activeRuns.set(executionId, active);
    void this.drain(active, adapter, input);
    return events;
  }

  async cancel(executionId: string): Promise<void> {
    const active = this.activeRuns.get(executionId);
    if (!active || active.streamSettled) return;
    active.cancelled = true;
    // The adapter surfaces the abort as a terminal event, a thrown
    // AbortError, or a plain stream end; drain() treats all three as a
    // graceful finish. An adapter that ignores the signal still hits the
    // total timeout (unless parked on an approval, which abort withdraws).
    active.abort.abort();
  }

  respondToolApproval(
    executionId: string,
    requestId: string,
    decision: "allow" | "deny",
    reason?: string,
  ): void {
    const active = this.activeRuns.get(executionId);
    if (!active || !active.pendingApprovals.has(requestId)) return;
    const platformId = this.adapterByExecution.get(executionId);
    if (!platformId) return;
    let adapter: ReturnType<PlatformAdapterLookup["get"]>;
    try {
      adapter = this.adapters.get(platformId);
    } catch {
      return;
    }
    if (!adapter.respondApproval) return;
    const delivered = adapter.respondApproval(requestId, decision, reason);
    if (delivered) {
      active.pendingApprovals.delete(requestId);
      if (active.pendingApprovals.size === 0) {
        if (active.approvalTimeout !== null) {
          this.clearScheduledTimeout(active.approvalTimeout);
          active.approvalTimeout = null;
        }
        // Re-arm the stall clock: the run resumes event flow after the answer.
        this.rearmStallTimeout(active);
      }
    }
  }

  /** Execution → platform, recorded at start so approvals can route back. */
  private readonly adapterByExecution = new Map<string, PlatformId>();

  ownerOfToolApproval(requestId: string): string | null {
    for (const [executionId, active] of this.activeRuns) {
      if (active.pendingApprovals.has(requestId)) return executionId;
    }
    return null;
  }

  /** Retained until the adapter stream settles, mirroring child tracking. */
  async waitForIdle(): Promise<void> {
    if (this.activeRuns.size === 0) return;
    await new Promise<void>((resolve) => this.idleWaiters.add(resolve));
  }

  /** Adapter failures are isolated; a later execution can always be started. */
  isHealthy(): boolean {
    return true;
  }

  hasActiveExecution(executionId: string): boolean {
    return this.activeRuns.has(executionId);
  }

  private async drain(
    active: ActiveRun,
    adapter: ReturnType<PlatformAdapterLookup["get"]>,
    input: PlatformRunInput,
  ): Promise<void> {
    this.adapterByExecution.set(active.executionId, adapter.id);
    try {
      for await (const event of adapter.start(input, active.abort.signal)) {
        this.handleEvent(active, event);
        if (active.outputClosed) return;
      }
      if (!active.outputClosed && !active.cancelled) {
        this.reportFailure(
          active,
          "runner_stream_ended",
          "Adapter stream ended before a terminal event",
        );
      }
    } catch (error) {
      if (!active.outputClosed && !active.cancelled && !isAbortError(error)) {
        this.reportFailure(
          active,
          "platform_adapter_failed",
          errorMessage(error),
        );
      }
    } finally {
      this.adapterByExecution.delete(active.executionId);
      this.finish(active);
    }
  }

  private handleEvent(active: ActiveRun, event: PlatformEvent): void {
    if (active.outputClosed || active.streamSettled) return;
    if (!active.firstEventSeen) {
      active.firstEventSeen = true;
      this.clearScheduledTimeout(active.firstEventTimeout);
    }

    if (event.type === "row") {
      const body = event.payload.item.body;
      if (body.kind === "approval" && body.state === "pending") {
        // Park: suspend stall/total, arm the approval ceiling. The row still
        // rides the stream so the supervisor can surface it.
        active.pendingApprovals.add(body.requestId);
        active.events.push(event);
        if (active.approvalTimeout === null && this.approvalTimeoutMs !== null) {
          const timer = this.scheduleTimeout(() => {
            this.reportFailure(
              active,
              "approval_timeout",
              `Tool approval ${body.requestId} was not answered within ${this.approvalTimeoutMs}ms`,
            );
          }, this.approvalTimeoutMs);
          unrefTimer(timer);
          active.approvalTimeout = timer;
        }
        // Every arriving event still proves liveness for first-event purposes.
        return;
      }
    }

    if (event.type === "done" || event.type === "error") {
      active.streamSettled = true;
      // Every arriving event proves the run is alive: restart the stall clock.
      this.clearScheduledTimeout(active.stallTimeout);
      active.events.push(event);
      // Settle synchronously so consumers finishing their collect() observe
      // hasActiveExecution=false without an extra tick; drain()'s finally
      // remains as the idempotent path for stream ends without a terminal.
      this.finish(active);
      return;
    }

    // Every arriving event proves the run is alive: restart the stall clock
    // (unless parked on a decision, which owns its own ceiling).
    if (active.pendingApprovals.size === 0) {
      this.rearmStallTimeout(active);
    }
    active.events.push(event);
  }

  private rearmStallTimeout(active: ActiveRun): void {
    this.clearScheduledTimeout(active.stallTimeout);
    active.stallTimeout = this.scheduleTimeout(() => {
      if (active.streamSettled || active.outputClosed) return;
      if (active.pendingApprovals.size > 0) return;
      this.reportFailure(
        active,
        "runner_timeout",
        `Runner received no events within ${this.stallTimeoutMs}ms`,
        { phase: "stall" },
      );
    }, this.stallTimeoutMs);
    unrefTimer(active.stallTimeout);
  }

  private reportFailure(
    active: ActiveRun,
    reason: string,
    message: string,
    details?: Record<string, unknown>,
  ): void {
    if (active.outputClosed) return;
    active.streamSettled = true;
    this.clearAllTimers(active);
    active.events.push(platformErrorEvent(reason, message, details));
    active.events.close();
    active.abort.abort();
  }

  private clearAllTimers(active: ActiveRun): void {
    this.clearScheduledTimeout(active.totalTimeout);
    this.clearScheduledTimeout(active.stallTimeout);
    this.clearScheduledTimeout(active.firstEventTimeout);
    if (active.approvalTimeout !== null) {
      this.clearScheduledTimeout(active.approvalTimeout);
      active.approvalTimeout = null;
    }
  }

  private finish(active: ActiveRun): void {
    this.clearAllTimers(active);
    active.events.close();
    this.activeRuns.delete(active.executionId);
    this.adapterByExecution.delete(active.executionId);
    if (this.activeRuns.size === 0) {
      for (const resolve of this.idleWaiters) resolve();
      this.idleWaiters.clear();
    }
  }
}

function unconfiguredAdapters(): PlatformAdapterLookup {
  return {
    get(id) {
      throw new Error(
        `No platform adapter registry configured; cannot run ${id}. Pass RunnerManagerOptions.adapters.`,
      );
    },
  };
}

export function createRunnerManager(
  options?: RunnerManagerOptions,
): InProcessRunnerManager {
  return new InProcessRunnerManager(options);
}
