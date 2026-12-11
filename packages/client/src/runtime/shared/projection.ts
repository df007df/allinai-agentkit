import type { AssembledRow, JournalAssembler } from "./assembler.js";
import type { RuntimeEvent } from "../contract/events.js";
import type { PlatformEvent, WireJournalRow } from "../types.js";
import { isTerminalPlatformEvent } from "./platform-event.js";

/**
 * Projects the unified RuntimeEvent vocabulary onto the transport stream the
 * Supervisor consumes. Content rides as item-keyed snapshot ROWS — the same
 * convergence Orca applies above its journal (`AgentSessionJournalBatch`:
 * "cursor-qualified current reduced states, not deltas") — so text deltas,
 * tool updates, approvals and frames all ship as revised rows keyed by
 * `itemId`, never as anonymous deltas. `usage` and `activity` are additive
 * ephemerals (Orca rides contextUsage/activity on batches the same way) and
 * never create journal rows. Adapters emit terminal events (done/error)
 * themselves — they own exit status.
 */
export function projectRuntimeEvent(
  assembler: JournalAssembler,
  event: RuntimeEvent,
  /** The id `assembler.push(event)` returned: the row/turn the event touched. */
  affectedId: string | null,
): PlatformEvent | null {
  switch (event.type) {
    case "turn.open":
    case "turn.end": {
      const turn = affectedId ? assembler.turn(affectedId) : undefined;
      if (!turn) return null;
      return {
        type: "row",
        payload: {
          item: {
            itemId: turn.turnId,
            turn: turn.turnId,
            revision: 1,
            observedAt: turn.endedAt ?? turn.openedAt,
            body: {
              kind: "turn",
              state: turn.state,
              ...(turn.durationMs !== undefined ? { durationMs: turn.durationMs } : {}),
            },
          },
        },
      };
    }
    case "item.open":
    case "item.update":
    case "item.close":
    case "text.delta":
    case "text.close":
    case "provider.frame":
    case "request.open":
    case "request.withdrawn":
    case "request.resolved": {
      const row = affectedId ? assembler.row(affectedId) : undefined;
      if (!row) return null;
      return { type: "row", payload: { item: wireRow(row) } };
    }
    case "context.usage": {
      return {
        type: "usage",
        payload: { inputTokens: event.inputTokens, outputTokens: event.outputTokens },
      };
    }
    case "activity": {
      return { type: "activity", payload: { text: event.text } };
    }
    default: {
      // input.accepted / session.ended are journal-only here; terminal
      // outcomes ride the adapter's done/error events.
      return null;
    }
  }
}

/** Wire form of an assembled row: full snapshot body plus additive flags. */
function wireRow(row: AssembledRow): WireJournalRow {
  return {
    itemId: row.itemId,
    turn: row.turn,
    revision: row.revision,
    observedAt: row.observedAt,
    ...(row.settled ? { settled: true } : {}),
    body: row.body,
  };
}

/** Terminal helper: the transport-level result event for a finished run. */
export function runtimeOutcomeEvents(options: {
  runtimeSessionId?: string;
  assistantText?: string;
  verdict: "completed" | "failed" | "interrupted";
  message?: string;
}): PlatformEvent {
  if (options.verdict === "failed") {
    return {
      type: "error",
      payload: {
        reason: "run_failed",
        message: options.message ?? "run failed",
      },
    };
  }
  return {
    type: "done",
    payload: {
      ...(options.assistantText !== undefined ? { text: options.assistantText } : {}),
      ...(options.runtimeSessionId ? { runtimeSessionId: options.runtimeSessionId } : {}),
    },
  };
}

export { isTerminalPlatformEvent };
