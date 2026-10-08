import type {
  ExecutionFrame,
  ExecutionOutcome,
  ExecutionPhase,
} from "@allin-ai/agentkit-client/protocol";

export type ExecutionView = {
  executionId: string;
  /** The projected status of the latest status frame (Orca: single status per session). */
  phase: ExecutionPhase;
  outcome?: ExecutionOutcome;
  reason?: string;
  runtime?: string;
  prompt?: string;
  lastOccurredAt: string;
  frameCount: number;
};

function compareFrames(a: ExecutionFrame, b: ExecutionFrame): number {
  return a.occurredAt.localeCompare(b.occurredAt) || a.eventSeq - b.eventSeq;
}

/** Group frames per execution; each view carries the projected status of the
 * latest status frame (max `(occurredAt, eventSeq)`), its timestamp and the
 * frame count. Views are sorted most recent first. */
export function deriveExecutions(
  frames: readonly ExecutionFrame[],
): ExecutionView[] {
  const groups = new Map<
    string,
    { status: ExecutionFrame | null; lastOccurredAt: string; count: number }
  >();
  for (const frame of frames) {
    const group = groups.get(frame.executionId);
    if (!group) {
      groups.set(frame.executionId, {
        status: frame.kind === "status" ? frame : null,
        lastOccurredAt: frame.occurredAt,
        count: 1,
      });
      continue;
    }
    group.count += 1;
    if (frame.kind === "status") {
      if (
        !group.status ||
        compareFrames(frame, group.status) > 0
      ) {
        group.status = frame;
      }
    }
    if (frame.occurredAt.localeCompare(group.lastOccurredAt) > 0) {
      group.lastOccurredAt = frame.occurredAt;
    }
  }
  return [...groups.entries()]
    .map(([executionId, group]) => {
      const status = group.status?.kind === "status" ? group.status.status : undefined;
      return {
        executionId,
        phase: status?.phase ?? ("starting" as ExecutionPhase),
        ...(status?.outcome !== undefined ? { outcome: status.outcome } : {}),
        ...(status?.reason !== undefined ? { reason: status.reason } : {}),
        ...(status?.runtime !== undefined ? { runtime: status.runtime } : {}),
        ...(status?.prompt !== undefined ? { prompt: status.prompt } : {}),
        lastOccurredAt: group.lastOccurredAt,
        frameCount: group.count,
      };
    })
    .sort((a, b) => b.lastOccurredAt.localeCompare(a.lastOccurredAt));
}

/** All frames for one execution, ordered by `eventSeq` ascending. */
export function framesForExecution(
  frames: readonly ExecutionFrame[],
  executionId: string,
): ExecutionFrame[] {
  return frames
    .filter((frame) => frame.executionId === executionId)
    .sort((a, b) => a.eventSeq - b.eventSeq);
}
