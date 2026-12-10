import { randomUUID } from "node:crypto";
import { AGENT_DEFINITIONS } from "../contract/agent-definition.js";
import type { RuntimeEvent } from "../contract/events.js";
import { JournalAssembler } from "../shared/assembler.js";
import { EventQueue } from "../shared/event-queue.js";
import { platformErrorEvent } from "../shared/platform-event.js";
import { probeCli, type WhichFn } from "../shared/cli-probe.js";
import { projectRuntimeEvent, runtimeOutcomeEvents } from "../shared/projection.js";
import type { PlatformEvent, PlatformProbe, PlatformRunInput } from "../types.js";
import {
  defaultClaudeSdkTransport,
  type ClaudePermissionResult,
  type ClaudeSdkTransport,
} from "./sdk-transport.js";
import { translateClaudeMessage } from "./translator.js";

export type ClaudeAdapterRunInput = PlatformRunInput & {
  platform: "claude";
};

export type ClaudeAdapter = {
  readonly id: "claude";
  readonly definition: (typeof AGENT_DEFINITIONS)["claude"];
  probe(): Promise<PlatformProbe>;
  start(input: ClaudeAdapterRunInput, signal: AbortSignal): AsyncIterable<PlatformEvent>;
  /** In-band approval reply resolved into the SDK's canUseTool promise. */
  respondApproval(requestId: string, decision: "allow" | "deny", reason?: string): boolean;
};

export type CreateClaudeAdapterDeps = {
  /** Test seam for the CLI existence probe. */
  which?: WhichFn;
  /**
   * SDK transport seam. Defaults to the real @anthropic-ai/claude-agent-sdk
   * (lazy import); tests inject a fake yielding scripted SDK messages.
   */
  transport?: ClaudeSdkTransport | Promise<ClaudeSdkTransport>;
  /** Environment handed to the SDK options (proxy inheritance). */
  childEnv?: NodeJS.ProcessEnv;
};

/**
 * Claude track: claude-agent-sdk with in-band approvals. The SDK's
 * canUseTool callback is the ask-user moment: the adapter turns it into an
 * approval request and parks the promise until the human decision arrives
 * (allow → PermissionResult allow, deny → deny with the human's reason).
 * Resume rides the SDK's `resume` session option. No hooks, no CLI parse.
 */
export function createClaudeAdapter(deps: CreateClaudeAdapterDeps = {}): ClaudeAdapter {
  // Pending in-band approvals: relay id → promise resolver.
  const pendingApprovals = new Map<
    string,
    {
      resolve: (decision: { decision: "allow" | "deny"; reason?: string }) => void;
      /** Journals the decision onto this run's stream (request.resolved row). */
      journal: (event: RuntimeEvent) => void;
    }
  >();

  return {
    id: "claude",
    definition: AGENT_DEFINITIONS.claude,

    async probe(): Promise<PlatformProbe> {
      return await probeCli("claude", "claude", deps.which);
    },

    respondApproval(requestId, decision, reason) {
      const pending = pendingApprovals.get(requestId);
      if (!pending) return false;
      pendingApprovals.delete(requestId);
      // Journal the decision before resolving: the approval row's resolved
      // state is the durable record, the permission result is the effect.
      pending.journal({
        type: "request.resolved",
        request: requestId,
        decision,
        ...(reason !== undefined ? { reason } : {}),
        at: Date.now(),
      });
      pending.resolve({ decision, ...(reason !== undefined ? { reason } : {}) });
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

      const settle = (event: PlatformEvent): void => {
        if (settled) return;
        settled = true;
        // Withdraw unanswered approvals: deny them in the SDK so the query
        // generator unwinds cleanly, then end the stream.
        for (const [key, pending] of [...pendingApprovals]) {
          if (key.startsWith(`${runId}:`)) {
            pendingApprovals.delete(key);
            pending.resolve({ decision: "deny", reason: "run settled before the decision arrived" });
          }
        }
        queue.push(event);
        queue.close();
      };

      let transport: ClaudeSdkTransport;
      try {
        transport = deps.transport
          ? await deps.transport
          : await defaultClaudeSdkTransport();
      } catch (error) {
        yield platformErrorEvent(
          "claude_sdk_unavailable",
          error instanceof Error ? error.message : String(error),
        );
        return;
      }

      const abort = (): void => {
        if (settled) return;
        settle(runtimeOutcomeEvents({ verdict: "interrupted", runtimeSessionId }));
      };
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });

      const pump = (async (): Promise<void> => {
        try {
        const messages = transport.query({
          prompt: input.prompt,
          options: {
            ...(input.cwd ? { cwd: input.cwd } : {}),
            ...(input.model ? { model: input.model } : {}),
            ...(input.maxTurns ? { maxTurns: input.maxTurns } : {}),
            ...(input.sessionId ? { resume: input.sessionId } : {}),
            ...(input.pluginDirs && input.pluginDirs.length > 0
              ? { additionalDirectories: input.pluginDirs, plugins: input.pluginDirs }
              : {}),
            abortSignal: signal,
            // In-band approvals: every ask-user moment becomes an approval
            // request relayed to the human; nothing auto-decides.
            canUseTool: async (toolName, toolInput) => {
              const requestId = `${runId}:${randomUUID()}`;
              const decision = await new Promise<{ decision: "allow" | "deny"; reason?: string }>(
                (resolve) => {
                  pendingApprovals.set(requestId, { resolve, journal: emit });
                  emit({
                    type: "request.open",
                    request: requestId,
                    body: {
                      title: `Allow ${toolName}?`,
                      toolName,
                      ...(toolInput !== undefined ? { input: toolInput } : {}),
                    },
                    at: Date.now(),
                  });
                },
              );
              if (decision.decision === "deny" && decision.reason === "run settled before the decision arrived") {
                // Withdrawn by run settlement, not a human answer.
                emit({ type: "request.withdrawn", request: requestId, at: Date.now() });
              }
              const result: ClaudePermissionResult =
                decision.decision === "allow"
                  ? { behavior: "allow", ...(toolInput ? { updatedInput: toolInput } : {}) }
                  : {
                      behavior: "deny",
                      message: decision.reason ?? "denied by operator",
                    };
              // The decision itself was journaled by respondApproval as a
              // request.resolved row; the settlement-withdrawal path above
              // covers the no-decision case. Nothing else to emit here.
              return result;
            },
          },
        });

        for await (const message of messages) {
          if (typeof message.session_id === "string" && !runtimeSessionId) {
            runtimeSessionId = message.session_id;
            queue.push({
              type: "session",
              payload: {
                runtimeSessionId,
                ...(input.sessionId ? { resumed: true } : {}),
                ...(input.cwd ? { cwd: input.cwd } : {}),
                ...(input.model ? { model: input.model } : {}),
              },
            });
          }
          for (const event of translateClaudeMessage(message)) {
            if (event.type === "session.ended") {
              emit(event);
              if (event.verdict === "completed") {
                const snap = assembler.snapshot();
                const assembled = snap.rows
                  .filter((row) => row.body.kind === "message" && row.body.role === "assistant")
                  .map((row) => (row.body as { text: string }).text)
                  .join("");
                // The SDK result text is the canonical final answer; assembled
                // rows are the fallback when a result carries none.
                const resultText = event.message || assembled;
                settle(
                  runtimeOutcomeEvents({
                    verdict: "completed",
                    runtimeSessionId,
                    ...(resultText ? { assistantText: resultText } : {}),
                  }),
                );
              } else {
                settle(
                  platformErrorEvent("claude_run_failed", event.message ?? "claude run failed"),
                );
              }
              break;
            }
            emit(event);
          }
          if (settled) break;
        }
        if (!settled) {
          settle(
            platformErrorEvent(
              "claude_stream_ended",
              "claude SDK stream ended before a result message",
            ),
          );
        }
        signal.removeEventListener("abort", abort);
        } catch (error) {
          signal.removeEventListener("abort", abort);
          if (!settled) {
            if (signal.aborted) {
              settle(runtimeOutcomeEvents({ verdict: "interrupted", runtimeSessionId }));
            } else {
              const message = error instanceof Error ? error.message : String(error);
              settle(platformErrorEvent("claude_run_failed", message));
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
