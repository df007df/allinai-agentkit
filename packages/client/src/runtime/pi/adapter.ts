import { randomUUID } from "node:crypto";
import { AGENT_DEFINITIONS } from "../contract/agent-definition.js";
import type { AgentSessionModelOption, ModelCatalogResult } from "../contract/agent-definition.js";
import { boundedPayload } from "../contract/bounded-payload.js";
import type { RuntimeEvent } from "../contract/events.js";
import { JournalAssembler } from "../shared/assembler.js";
import { probeCli, type WhichFn } from "../shared/cli-probe.js";
import { projectRuntimeEvent, runtimeOutcomeEvents } from "../shared/projection.js";
import { EventQueue } from "../shared/event-queue.js";
import { platformErrorEvent } from "../shared/platform-event.js";
import type { PlatformEvent, PlatformProbe, PlatformRunInput } from "../types.js";
import { openPiRpc, type PiExtensionUiRequest, type PiRecord, type PiRpcConnection } from "./rpc-connection.js";
import { piApprovalRequest, translatePiEvent } from "./translator.js";

export type PiAdapterRunInput = PlatformRunInput & {
  platform: "pi";
};

export type PiAdapter = {
  readonly id: "pi";
  readonly definition: (typeof AGENT_DEFINITIONS)["pi"];
  probe(): Promise<PlatformProbe>;
  listModels(input?: { cwd?: string }): Promise<ModelCatalogResult>;
  start(input: PiAdapterRunInput, signal: AbortSignal): AsyncIterable<PlatformEvent>;
  /** In-band approval reply via the extension_ui response record. */
  respondApproval(requestId: string, decision: "allow" | "deny", reason?: string): boolean;
};

export type CreatePiAdapterDeps = {
  /** Test seam for the CLI existence probe. */
  which?: WhichFn;
  /** Pi CLI command; defaults to "pi". Tests inject a stub rpc server script. */
  piCommand?: string;
  /** Extra args before the rpc-mode defaults (model/session overrides). */
  piArgs?: string[];
  /** Environment the child inherits; defaults to process.env. */
  childEnv?: NodeJS.ProcessEnv;
  /** Per-command response timeout override (tests). */
  commandTimeoutMs?: number;
};

const PROMPT_SETTLE_TIMEOUT_MS = 10 * 60 * 1000;
const SETTLE_POLL_MS = 50;

/**
 * Pi track: `pi --mode rpc` native rail. Prompts go through the `prompt`
 * command; approval rides the extension_ui request/response pair; resume is
 * `--session <id>` (protocol-level, exact project session id); cancellation
 * is the `abort` command plus teardown. No plugins, no hooks.
 */
export function createPiAdapter(deps: CreatePiAdapterDeps = {}): PiAdapter {
  // Pending in-band approvals: relay id → its extension_ui reply builder.
  const pendingApprovals = new Map<
    string,
    {
      connection: PiRpcConnection;
      reply: (decision: "allow" | "deny") => Record<string, unknown>;
      /** Journals the decision onto this run's stream (request.resolved row). */
      journal: (event: RuntimeEvent) => void;
    }
  >();

  return {
    id: "pi",
    definition: AGENT_DEFINITIONS.pi,

    async probe(): Promise<PlatformProbe> {
      return await probeCli("pi", "pi", deps.which);
    },

    async listModels(input): Promise<ModelCatalogResult> {
      const connection = openPiRpc({
        piCommand: deps.piCommand,
        args: deps.piArgs ? [...deps.piArgs, "--mode", "rpc", "--no-session"] : ["--mode", "rpc", "--no-session"],
        cwd: input?.cwd,
        env: deps.childEnv,
        ...(deps.commandTimeoutMs !== undefined ? { commandTimeoutMs: deps.commandTimeoutMs } : {}),
      });
      try {
        const response = await connection.command("get_available_models");
        if (response.success !== true) {
          return { models: [], complete: false, ...( { error: string(response.error) ?? "get_available_models failed" } ) } as ModelCatalogResult;
        }
        const data = record(response.data);
        const rows = Array.isArray(data.models) ? data.models : [];
        const models: AgentSessionModelOption[] = [];
        for (const row of rows) {
          const value = record(row);
          const id = string(value.id) ?? string(value.model);
          if (!id) continue;
          models.push({
            id,
            label: string(value.label) ?? string(value.name) ?? id,
            ...(string(value.description) || string(value.provider) ? { description: string(value.description) ?? string(value.provider) } : {}),
            isDefault: value.isDefault === true || value.default === true,
          });
        }
        return { models, complete: true };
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
      const reply = pending.reply(decision);
      if (reason && decision === "deny" && typeof reply.value === "string") {
        // Fold the human's words into the deny answer pi receives.
        reply.value = `${reply.value}: ${reason}`;
      }
      try {
        pending.connection.send(reply as PiRecord);
      } catch {
        // The run that asked is already gone.
      }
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
      let lastAssistantText = "";

      const settle = (event: PlatformEvent): void => {
        if (settled) return;
        settled = true;
        for (const [key, pending] of [...pendingApprovals]) {
          if (key.startsWith(`${runId}:`) && pending.connection === connection) {
            pendingApprovals.delete(key);
          }
        }
        queue.push(event);
        queue.close();
      };

      let onEvent = (_record: PiRecord): void => {};
      let onExtensionUiRequest = (_request: PiExtensionUiRequest): void => {};

      const connection: PiRpcConnection = openPiRpc({
        piCommand: deps.piCommand,
        args: [
          ...(deps.piArgs ?? []),
          "--mode",
          "rpc",
          ...(input.model ? ["--model", input.model] : []),
          ...(input.cwd ? ["--cwd", input.cwd] : []),
          ...(input.sessionId ? ["--session", input.sessionId] : []),
        ],
        cwd: input.cwd,
        env: deps.childEnv,
        signal: undefined, // abort is handled explicitly via the abort command
        ...(deps.commandTimeoutMs !== undefined ? { commandTimeoutMs: deps.commandTimeoutMs } : {}),
        onEvent: (record) => onEvent(record),
        onExtensionUiRequest: (request) => onExtensionUiRequest(request),
        onClose: () => {
          if (!settled) {
            if (signal.aborted) {
              settle(runtimeOutcomeEvents({ verdict: "interrupted", runtimeSessionId }));
            } else {
              const stderr = connection.stderrTail().trim();
              settle(
                platformErrorEvent(
                  "pi_connection_closed",
                  stderr || "pi rpc exited before the turn settled",
                ),
              );
            }
          }
        },
      });

      onEvent = (record) => {
        if (settled) return;
        if (record.type === "session") {
          const id = typeof record.id === "string" ? record.id : undefined;
          if (id && !runtimeSessionId) {
            runtimeSessionId = id;
            queue.push({
              type: "session",
              payload: {
                runtimeSessionId: id,
                ...(input.sessionId ? { resumed: true } : {}),
                ...(input.cwd ? { cwd: input.cwd } : {}),
                ...(input.model ? { model: input.model } : {}),
              },
            });
          }
          return;
        }
        for (const event of translatePiEvent(record)) {
          if (event.type === "text.close" && event.text) lastAssistantText = event.text;
          emit(event);
        }
        if (record.type === "agent_settled") {
          // agent_settled proves pi will not continue on its own: the run is done.
          settle(
            runtimeOutcomeEvents({
              verdict: "completed",
              runtimeSessionId,
              ...(lastAssistantText ? { assistantText: lastAssistantText } : {}),
            }),
          );
        }
      };

      onExtensionUiRequest = (request) => {
        if (settled) return;
        const approval = piApprovalRequest(request);
        if (!approval) {
          // Fire-and-forget extension UI traffic: bounded activity row.
          emit({
            type: "provider.frame",
            frameKind: `extension_ui:${request.method}`,
            payload: boundedPayloadOf(request),
            at: Date.now(),
          });
          return;
        }
        const relayId = `${runId}:${request.id}`;
        pendingApprovals.set(relayId, { connection, reply: approval.reply, journal: emit });
        emit({
          type: "request.open",
          request: relayId,
          body: approval.body,
          at: Date.now(),
        });
      };

      const abort = (): void => {
        if (settled) return;
        try {
          connection.send({ type: "abort" });
        } catch {
          // Teardown below surfaces a dead child.
        }
        connection.kill("aborted");
      };

      // The protocol flow runs in a pump; the transport stream drains the
      // queue concurrently so events reach the consumer live.
      const pumpStart = Date.now();
      const pump = (async (): Promise<void> => {
        try {
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });

          const response = await connection.command("prompt", { message: input.prompt });
          if (response.success !== true) {
            throw new Error(string(response.error) ?? "pi prompt command failed");
          }
          const disposition = record(response.data).disposition;
          if (disposition === "handled") {
            // No run started: settle immediately with no assistant text.
            settle(runtimeOutcomeEvents({ verdict: "completed", runtimeSessionId }));
          }
          // agent_settled normally settles the run; the poll is the safety net.
          await new Promise<void>((resolve) => {
            const timer = setInterval(() => {
              if (settled || Date.now() - pumpStart > PROMPT_SETTLE_TIMEOUT_MS) {
                if (!settled) {
                  settle(platformErrorEvent("pi_run_timeout", "pi rpc run exceeded the settle timeout"));
                }
                clearInterval(timer);
                resolve();
              }
            }, SETTLE_POLL_MS);
            timer.unref?.();
          });
        } catch (error) {
          signal.removeEventListener("abort", abort);
          if (!settled) {
            if (signal.aborted) {
              settle(runtimeOutcomeEvents({ verdict: "interrupted", runtimeSessionId }));
            } else {
              const message = error instanceof Error ? error.message : String(error);
              connection.kill(`run failed: ${message}`);
              settle(platformErrorEvent("pi_run_failed", message));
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

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

const boundedPayloadOf = (request: PiExtensionUiRequest) => boundedPayload(JSON.stringify(request));
