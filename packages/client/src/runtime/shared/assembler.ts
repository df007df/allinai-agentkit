import type {
  ApprovalRequestBody,
  JournalItemBody,
  RuntimeEvent,
} from "../contract/events.js";

/**
 * The shared assembler folds a track's RuntimeEvent stream into journal
 * rows. It is the ONLY component that owns journal identities and
 * lifecycle rules: adapters provide stable provider keys, the assembler
 * mints row identities, and only `turn.open` creates turns.
 *
 * Snapshot semantics: item bodies are full snapshots, a settled
 * (closed/terminal) row never regresses, and a rejected admission changes
 * nothing (items before the first turn are dropped, not failed).
 */

export type AssembledRow = {
  /** Assembler-minted identity (provider item key when it supplied one). */
  itemId: string;
  /** Which turn the row belongs to (open turn when the event named none). */
  turn: string;
  revision: number;
  observedAt: number;
  body: JournalItemBody;
  /** Settled rows ignore every later update. */
  settled: boolean;
};

export type AssembledTurn = {
  turnId: string;
  state: "running" | "completed" | "interrupted";
  openedAt: number;
  endedAt?: number;
  durationMs?: number;
};

export type AssembledApproval = {
  request: string;
  turn: string;
  body: ApprovalRequestBody;
  state: "pending" | "resolved" | "withdrawn";
  decision?: "allow" | "deny";
  reason?: string;
};

export type AssembledSessionUsage = {
  inputTokens: number;
  outputTokens: number;
  at: number;
};

export type JournalSnapshot = {
  turns: readonly AssembledTurn[];
  rows: readonly AssembledRow[];
  approvals: readonly AssembledApproval[];
  usage: AssembledSessionUsage | null;
  activity: string | null;
  ended: { verdict: "completed" | "failed" | "interrupted"; message?: string } | null;
};

let anonymousCounter = 0;

function nextAnonymousId(prefix: string): string {
  anonymousCounter += 1;
  return `${prefix}-${anonymousCounter.toString(36).padStart(6, "0")}`;
}

export class JournalAssembler {
  private readonly turnList: AssembledTurn[] = [];
  private readonly rowMap = new Map<string, AssembledRow>();
  private readonly rowOrder: string[] = [];
  private readonly approvalMap = new Map<string, AssembledApproval>();
  private readonly streamItems = new Map<string, string>();
  private usage: AssembledSessionUsage | null = null;
  private activityText: string | null = null;
  private ended: JournalSnapshot["ended"] = null;
  private turnsOpened = 0;

  /** The most recently opened, still-running turn, if any. */
  private get openTurn(): AssembledTurn | undefined {
    for (let index = this.turnList.length - 1; index >= 0; index -= 1) {
      const turn = this.turnList[index];
      if (turn && turn.state === "running") return turn;
    }
    return undefined;
  }

  private resolveTurn(named?: string): string | null {
    if (named) {
      let turn = this.turnList.find((entry) => entry.turnId === named);
      if (!turn) {
        // A turn.end naming an unseen turn mints the turn record: the
        // provider said the turn exists even if we never saw it open.
        turn = {
          turnId: named,
          state: "running",
          openedAt: Date.now(),
        };
        this.turnList.push(turn);
        this.turnsOpened += 1;
      }
      return turn.turnId;
    }
    return this.openTurn?.turnId ?? null;
  }

  private mintRow(itemId: string, turn: string | null, body: JournalItemBody, at: number): AssembledRow {
    const existing = this.rowMap.get(itemId);
    if (existing) {
      if (existing.settled) return existing;
      existing.revision += 1;
      existing.body = body;
      existing.observedAt = at;
      if (turn) existing.turn = turn;
      return existing;
    }
    const row: AssembledRow = {
      itemId,
      turn: turn ?? this.openTurn?.turnId ?? "unattributed",
      revision: 1,
      observedAt: at,
      body,
      settled: false,
    };
    this.rowMap.set(itemId, row);
    this.rowOrder.push(itemId);
    return row;
  }

  /**
   * Folds one event. Returns the affected row id when the event touched a
   * row, so adapters can correlate (e.g. approvals to journal bindings).
   */
  push(event: RuntimeEvent): string | null {
    switch (event.type) {
      case "input.accepted": {
        return null;
      }
      case "turn.open": {
        const turnId = event.turn ?? nextAnonymousId("turn");
        let turn = this.turnList.find((entry) => entry.turnId === turnId);
        if (!turn) {
          turn = { turnId, state: "running", openedAt: event.at };
          this.turnList.push(turn);
          this.turnsOpened += 1;
        } else if (turn.state !== "running") {
          // Only turn.open creates turns; a replayed open for a settled turn
          // is a no-op, never a rewind.
          turn = { turnId: nextAnonymousId("turn"), state: "running", openedAt: event.at };
          this.turnList.push(turn);
          this.turnsOpened += 1;
        }
        return turn.turnId;
      }
      case "turn.end": {
        const turnId = this.resolveTurn(event.turn);
        if (!turnId) return null;
        const turn = this.turnList.find((entry) => entry.turnId === turnId);
        if (turn && !turn.endedAt) {
          turn.state = event.state;
          turn.endedAt = event.at;
          turn.durationMs = event.durationMs;
        }
        return turnId;
      }
      case "item.open":
      case "item.update":
      case "item.close": {
        const turn = this.resolveTurn();
        const row = this.mintRow(event.item, turn, event.body, event.at);
        if (event.type === "item.close") row.settled = true;
        return row.itemId;
      }
      case "text.delta": {
        const streamKey = event.item ?? `stream:${event.channel}`;
        let itemId = this.streamItems.get(streamKey);
        const existing = itemId ? this.rowMap.get(itemId) : undefined;
        if (!itemId || (existing && existing.settled)) {
          // Anonymous streams mint a fresh message each time they (re)start;
          // a settled row never regresses, so the next delta gets a new one.
          itemId = event.item ?? nextAnonymousId(event.channel === "assistant" ? "msg" : "think");
          this.streamItems.set(streamKey, itemId);
        }
        const turn = this.resolveTurn();
        const prior = this.rowMap.get(itemId);
        const text = (prior && !prior.settled && prior.body.kind === "message"
          ? prior.body.text
          : "") + event.text;
        const row = this.mintRow(itemId, turn, { kind: "message", role: event.channel === "assistant" ? "assistant" : "user", text }, event.at);
        return row.itemId;
      }
      case "text.close": {
        const streamKey = event.item ?? `stream:assistant`;
        const itemId = this.streamItems.get(streamKey) ?? event.item;
        if (!itemId) return null;
        const row = this.rowMap.get(itemId);
        if (!row || row.settled) return itemId;
        row.revision += 1;
        row.observedAt = event.at;
        if (event.text !== undefined) {
          row.body = {
            kind: "message",
            role: row.body.kind === "message" ? row.body.role : "assistant",
            text: event.text,
          };
        }
        row.settled = true;
        return itemId;
      }      case "request.open": {
        if (this.approvalMap.has(event.request)) return event.request;
        this.approvalMap.set(event.request, {
          request: event.request,
          turn: this.openTurn?.turnId ?? "unattributed",
          body: event.body,
          state: "pending",
        });
        // The approval is a journal row too: item-keyed, snapshot semantics,
        // settled only by a decision or withdrawal (Orca's awaited-prompt rows).
        const approvalRow = this.mintRow(
          event.request,
          this.openTurn?.turnId ?? null,
          {
            kind: "approval",
            requestId: event.request,
            title: event.body.title,
            ...(event.body.toolName !== undefined ? { toolName: event.body.toolName } : {}),
            ...(event.body.input !== undefined ? { input: event.body.input } : {}),
            detail: event.body.detail ?? null,
            ...(event.body.options !== undefined ? { options: event.body.options } : {}),
            state: "pending",
          },
          event.at,
        );
        return approvalRow.itemId;
      }
      case "request.withdrawn": {
        const approval = this.approvalMap.get(event.request);
        if (approval && approval.state === "pending") {
          approval.state = "withdrawn";
        }
        const withdrawnRow = this.rowMap.get(event.request);
        if (withdrawnRow && !withdrawnRow.settled) {
          withdrawnRow.revision += 1;
          withdrawnRow.body = { ...withdrawnRow.body, state: "withdrawn" } as typeof withdrawnRow.body;
          withdrawnRow.observedAt = event.at;
          withdrawnRow.settled = true;
        }
        return event.request;
      }
      case "request.resolved": {
        const resolved = this.approvalMap.get(event.request);
        if (resolved && resolved.state === "pending") {
          resolved.state = "resolved";
          resolved.decision = event.decision;
          if (event.reason !== undefined) resolved.reason = event.reason;
        }
        const resolvedRow = this.rowMap.get(event.request);
        if (resolvedRow && !resolvedRow.settled) {
          resolvedRow.revision += 1;
          resolvedRow.body = {
            ...resolvedRow.body,
            state: "resolved",
            decision: event.decision,
            ...(event.reason !== undefined ? { reason: event.reason } : {}),
          } as typeof resolvedRow.body;
          resolvedRow.observedAt = event.at;
          resolvedRow.settled = true;
        }
        return event.request;
      }
      case "context.usage": {
        this.usage = {
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
          at: event.at,
        };
        return null;
      }
      case "activity": {
        this.activityText = event.text;
        return null;
      }
      case "provider.frame": {
        const turn = this.resolveTurn();
        const row = this.mintRow(
          nextAnonymousId("frame"),
          turn,
          { kind: "frame", frameKind: event.frameKind, payload: event.payload },
          event.at,
        );
        return row.itemId;
      }
      case "session.ended": {
        // Host-provable outcomes only; later events after end are rejected
        // by the adapter, and the first end wins.
        if (!this.ended) {
          this.ended = { verdict: event.verdict, ...(event.message ? { message: event.message } : {}) };
        }
        return null;
      }
      default: {
        return null;
      }
    }
  }

  /** True once at least one turn opened; items before that are rejected. */
  get sawTurn(): boolean {
    return this.turnsOpened > 0;
  }

  /** The journaled row for an id, if one exists. Adapters use this to ship
   *  snapshot rows upstream without re-deriving bodies. */
  row(itemId: string): AssembledRow | undefined {
    return this.rowMap.get(itemId);
  }

  /** The journaled turn record for an id, if one exists. */
  turn(turnId: string): AssembledTurn | undefined {
    return this.turnList.find((entry) => entry.turnId === turnId);
  }

  snapshot(): JournalSnapshot {
    return {
      turns: [...this.turnList],
      rows: this.rowOrder.map((id) => this.rowMap.get(id) as AssembledRow),
      approvals: [...this.approvalMap.values()],
      usage: this.usage ? { ...this.usage } : null,
      activity: this.activityText,
      ended: this.ended ? { ...this.ended } : null,
    };
  }
}
