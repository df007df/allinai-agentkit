import { randomUUID } from "node:crypto";
import { AGENT_DEFINITIONS } from "../contract/agent-definition.js";
import type { AgentSessionModelOption, ModelCatalogResult } from "../contract/agent-definition.js";
import { boundedPayload } from "../contract/bounded-payload.js";
import type { RuntimeEvent } from "../contract/events.js";
import { JournalAssembler } from "../shared/assembler.js";
import { EventQueue } from "../shared/event-queue.js";
import { platformErrorEvent } from "../shared/platform-event.js";
import { probeCli, type WhichFn } from "../shared/cli-probe.js";
import { projectRuntimeEvent, runtimeOutcomeEvents } from "../shared/projection.js";
import type { PlatformEvent, PlatformProbe, PlatformRunInput } from "../types.js";
import {
  openCodexAppServer,
  type AppServerConnection,
  type CodexServerRequest,
} from "./app-server-connection.js";
import {
  CODEX_IGNORED_SERVER_REQUESTS,
  codexApprovalRequest,
  readThreadId,
  readTurnId,
  translateCodexNotification,
} from "./translator.js";

export type CodexAdapterRunInput = PlatformRunInput & {
  platform: "codex";
};

export type CodexAdapter = {
  readonly id: "codex";
  readonly definition: (typeof AGENT_DEFINITIONS)["codex"];
  probe(): Promise<PlatformProbe>;
  listModels(input?: { cwd?: string }): Promise<ModelCatalogResult>;
  start(input: CodexAdapterRunInput, signal: AbortSignal): AsyncIterable<PlatformEvent>;
  /** In-band approval reply: true when a pending request was answered. */
  respondApproval(requestId: string, decision: "allow" | "deny", reason?: string): boolean;
};

export type CreateCodexAdapterDeps = {
  /** Test seam for the CLI existence probe. */
  which?: WhichFn;
  /** Codex CLI command; defaults to "codex". Tests inject a stub server script. */
  codexCommand?: string;
  /** Extra spawn args before "app-server" (profile/config overrides). */
  codexArgs?: string[];
  /** Environment the child inherits; defaults to process.env. */
  childEnv?: NodeJS.ProcessEnv;
  /** Per-request JSON-RPC timeout override (tests); null disables. */
  requestTimeoutMs?: number | null;
};

const HANDSHAKE_TIMEOUT_MS = 15_000;
const THREAD_OPEN_TIMEOUT_MS = 30_000;
const TURN_START_TIMEOUT_MS = 120_000;
const MODEL_PAGE_LIMIT = 25;
const MAX_MODEL_PAGES = 8;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function orNull(timeout: number | null | undefined, fallback: number): number | null {
  return timeout === null ? null : (timeout ?? fallback);
}

/**
 * Codex track: talks the app-server private JSON-RPC dialect over stdio.
 * Approvals are protocol request-response pairs (the server asks, we relay
 * the human's decision by request id); resume is `thread/resume`;
 * cancellation is `turn/interrupt` plus connection teardown. No hooks, no
 * `codex exec`.
 */
export function createCodexAdapter(deps: CreateCodexAdapterDeps = {}): CodexAdapter {
  // Pending in-band approvals across this adapter's runs: relay request id
  // → protocol reply path. Relay ids are namespaced per run so concurrent
  // runs never collide on the respondApproval surface.
  const pendingApprovals = new Map<
    string,
    {
      connection: AppServerConnection;
      protocolId: number | string;
      reply: (decision: "allow" | "deny") => { decision: "accept" | "decline" };
      /** Journals the decision onto this run's stream (request.resolved row). */
      journal: (event: RuntimeEvent) => void;
    }
  >();

  return {
    id: "codex",
    definition: AGENT_DEFINITIONS.codex,

    async probe(): Promise<PlatformProbe> {
      // Installed means the codex binary exists on PATH; no claim about login state.
      return await probeCli("codex", "codex", deps.which);
    },

    async listModels(input): Promise<ModelCatalogResult> {
      const connection = openCodexAppServer({
        codexCommand: deps.codexCommand,
        args: deps.codexArgs ? [...deps.codexArgs, "app-server"] : ["app-server"],
        cwd: input?.cwd,
        env: deps.childEnv,
        ...(deps.requestTimeoutMs !== undefined ? { requestTimeoutMs: deps.requestTimeoutMs } : {}),
      });
      try {
        await handshake(connection);
        const models: AgentSessionModelOption[] = [];
        let cursor: string | null = null;
        let complete = true;
        for (let page = 0; page < MAX_MODEL_PAGES; page += 1) {
          const response = record(
            (await connection.request("model/list", {
              limit: MODEL_PAGE_LIMIT,
              includeHidden: false,
              ...(cursor ? { cursor } : {}),
            })) as unknown,
          );
          if (!Array.isArray(response.data)) complete = false;
          const rows = Array.isArray(response.data) ? response.data : [];
          for (const row of rows) {
            const value = record(row);
            const id = string(value.id) ?? string(value.model);
            if (!id) {
              complete = false;
              continue;
            }
            if (models.some((model) => model.id === id)) continue;
            const efforts = Array.isArray(value.efforts)
              ? value.efforts
                  .map((effort) => record(effort))
                  .map((effort) => ({
                    id: string(effort.id) ?? string(effort.effort) ?? "",
                    label: string(effort.label) ?? string(effort.id) ?? string(effort.effort) ?? "",
                  }))
                  .filter((effort) => effort.id)
              : undefined;
            models.push({
              id,
              label: string(value.label) ?? string(value.display_name) ?? id,
              ...(string(value.description) ? { description: string(value.description) } : {}),
              isDefault: value.is_default === true || value.isDefault === true,
              ...(efforts && efforts.length > 0 ? { efforts } : {}),
            });
          }
          const next = string(response.nextCursor);
          if (!next) break;
          cursor = next;
        }
        return { models, complete };
      } catch (error) {
        connection.kill("model listing failed");
        return {
          models: [],
          complete: false,
          error: error instanceof Error ? error.message : String(error),
        } as ModelCatalogResult;
      } finally {
        connection.kill("model listing finished");
        await connection.onExit();
      }
    },

    respondApproval(requestId, decision, reason) {
      const pending = pendingApprovals.get(requestId);
      if (!pending) return false;
      pendingApprovals.delete(requestId);
      // Journal the decision before the protocol reply: the approval row's
      // resolved state is the durable record, the reply is the effect.
      pending.journal({
        type: "request.resolved",
        request: requestId,
        decision,
        ...(reason !== undefined ? { reason } : {}),
        at: Date.now(),
      });
      pending.connection.respond(pending.protocolId, pending.reply(decision));
      return true;
    },

    async *start(input, signal): AsyncIterable<PlatformEvent> {
      if (signal.aborted) {
        yield { type: "done", payload: {} };
        return;
      }
      const runId = randomUUID().slice(0, 8);
      const queue = new EventQueue<PlatformEvent>();
      const assembler = new JournalAssembler();
      const emit = (event: RuntimeEvent): void => {
        const affected = assembler.push(event);
        const projected = projectRuntimeEvent(assembler, event, affected);
        if (projected) queue.push(projected);
      };
      let settled = false;
      let runtimeSessionId: string | undefined;
      let openThreadId: string | undefined;
      let interruptedTurnId: string | undefined;

      const settle = (event: PlatformEvent): void => {
        if (settled) return;
        settled = true;
        // Withdraw this run's unanswered approvals: the run is over.
        for (const [key, pending] of [...pendingApprovals]) {
          if (key.startsWith(`${runId}:`) && pending.connection === connection) {
            pendingApprovals.delete(key);
          }
        }
        queue.push(event);
        queue.close();
      };

      // Handlers are wired through holders: the connection exists before the
      // run-scoped dispatch logic does.
      let onNotification = (_method: string, _params: Record<string, unknown>): void => {};
      let onServerRequest = (_request: CodexServerRequest): void => {};

      const connection: AppServerConnection = openCodexAppServer({
        codexCommand: deps.codexCommand,
        args: deps.codexArgs ? [...deps.codexArgs, "app-server"] : ["app-server"],
        cwd: input.cwd,
        env: deps.childEnv,
        signal: undefined, // abort is handled explicitly via turn/interrupt + kill
        ...(deps.requestTimeoutMs !== undefined ? { requestTimeoutMs: deps.requestTimeoutMs } : {}),
        onNotification: (method, params) => onNotification(method, params),
        onServerRequest: (request) => onServerRequest(request),
        onClose: () => {
          if (!settled) {
            if (signal.aborted) {
              settle(runtimeOutcomeEvents({ verdict: "interrupted", runtimeSessionId }));
            } else {
              const stderr = connection.stderrTail().trim();
              settle(
                platformErrorEvent(
                  "codex_connection_closed",
                  stderr || "codex app-server exited before the turn settled",
                ),
              );
            }
          }
        },
      });

      onNotification = (method, params) => {
        if (settled) return;
        for (const event of translateCodexNotification(method, params)) {
          if (event.type === "session.ended" && event.verdict === "failed") {
            settle(platformErrorEvent("codex_error", event.message ?? "codex error"));
            return;
          }
          if (event.type === "turn.end" && event.state === "completed") {
            emit(event);
            const snap = assembler.snapshot();
            const finalText = snap.rows
              .filter((row) => row.body.kind === "message" && row.body.role === "assistant")
              .map((row) => (row.body as { text: string }).text)
              .join("");
            settle(
              runtimeOutcomeEvents({
                verdict: "completed",
                runtimeSessionId,
                ...(finalText ? { assistantText: finalText } : {}),
              }),
            );
            return;
          }
          emit(event);
        }
      };

      onServerRequest = (request) => {
        if (settled) return;
        const ignored = CODEX_IGNORED_SERVER_REQUESTS.get(request.method);
        if (ignored !== undefined) {
          connection.respond(request.id, ignored);
          return;
        }
        const approval = codexApprovalRequest(request);
        if (!approval) {
          // Unknown asks get a safe refusal: never park, never guess.
          connection.respondError(request.id, -32001, `agentkit cannot handle ${request.method}`);
          assembler.push({
            type: "provider.frame",
            frameKind: `server-request:${request.method}`,
            payload: boundedPayload(JSON.stringify(request.params)),
            at: Date.now(),
          });
          return;
        }
        const relayId = `${runId}:${String(approval.requestId)}`;
        pendingApprovals.set(relayId, {
          connection,
          protocolId: approval.requestId,
          reply: approval.replyFor,
          journal: emit,
        });
        emit({
          type: "request.open",
          request: relayId,
          body: approval.body,
          at: Date.now(),
        });
      };

      const abort = (): void => {
        if (settled) return;
        if (openThreadId) {
          interruptedTurnId = interruptedTurnId ?? assembler.snapshot().turns.find((turn) => turn.state === "running")?.turnId;
          connection
            .request(
              "turn/interrupt",
              { threadId: openThreadId, ...(interruptedTurnId ? { turnId: interruptedTurnId } : {}) },
              { timeoutMs: 5_000 },
            )
            .catch(() => undefined);
        }
        connection.kill("aborted");
      };

      // The protocol flow runs in a pump; the transport stream drains the
      // queue concurrently so events reach the consumer live.
      const pump = (async (): Promise<void> => {
        try {
          await handshake(connection);
          const resumeThreadId = input.sessionId;
          const settings: Record<string, unknown> = {
            ...(input.cwd ? { cwd: input.cwd } : {}),
            // In-band approvals: codex asks before commands it cannot run in
            // the workspace sandbox; every ask becomes a requestApproval pair.
            approvalPolicy: "on-request",
            sandboxPolicy: { mode: "workspace-write" },
            threadSource: "user",
            ...(input.model ? { model: input.model } : {}),
          };
          const opened = record(
            (await connection.request(
              resumeThreadId ? "thread/resume" : "thread/start",
              resumeThreadId
                ? { threadId: resumeThreadId, ...settings, excludeTurns: true }
                : settings,
              { timeoutMs: orNull(deps.requestTimeoutMs, THREAD_OPEN_TIMEOUT_MS) },
            )) as unknown,
          );
          const threadId = readThreadId(opened) ?? resumeThreadId;
          if (!threadId) {
            throw new Error("codex app-server thread open returned no thread id");
          }
          openThreadId = threadId;
          runtimeSessionId = threadId;
          assembler.push({
            type: "turn.open",
            ...(readTurnId(opened) ? { turn: readTurnId(opened) } : {}),
            at: Date.now(),
          });
          queue.push({
            type: "session",
            payload: {
              runtimeSessionId: threadId,
              ...(resumeThreadId ? { resumed: true } : {}),
              ...(input.cwd ? { cwd: input.cwd } : {}),
              ...(input.model ? { model: input.model } : {}),
            },
          });

          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });

          await connection.request(
            "turn/start",
            { threadId, input: [{ type: "text", text: input.prompt }] },
            { timeoutMs: orNull(deps.requestTimeoutMs, TURN_START_TIMEOUT_MS) },
          );
          // From here the notification stream settles the run (turn.end,
          // session.ended, exit).
        } catch (error) {
          signal.removeEventListener("abort", abort);
          if (!settled) {
            if (signal.aborted) {
              settle(runtimeOutcomeEvents({ verdict: "interrupted", runtimeSessionId }));
            } else {
              const message = error instanceof Error ? error.message : String(error);
              connection.kill(`run failed: ${message}`);
              settle(platformErrorEvent("codex_run_failed", message));
            }
          }
        }
      })();

      // Drain the queue live; the pump settles and closes it.
      for await (const event of queue) {
        yield event;
      }
      await pump;
      return;
    },
  };
}

/** codex app-server handshake: initialize request + initialized notification. */
export async function handshake(connection: AppServerConnection): Promise<unknown> {
  const result = await connection.request("initialize", {
    clientInfo: { name: "allinai-agentkit", title: "AllInAI AgentKit", version: "0.0.0" },
  });
  connection.notify("initialized");
  return result;
}
