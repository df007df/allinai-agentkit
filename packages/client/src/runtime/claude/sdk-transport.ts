/**
 * Injectable seam over @anthropic-ai/claude-agent-sdk. The adapter works on
 * plain records (the SDK message union is loosely typed here on purpose) so
 * protocol-level tests inject a fake transport instead of a real CLI child.
 */

export type ClaudeQueryOptions = {
  cwd?: string;
  model?: string;
  /** SDK session resume: continue a previous session by id. */
  resume?: string;
  maxTurns?: number;
  /** Plugin directories mounted for this run (claude --plugin-dir). */
  extraArgs?: Record<string, unknown>;
  /**
   * In-band permission callback: the SDK calls it at the ask-user moment.
   * The adapter turns it into an approval request and parks until the
   * human decision arrives.
   */
  canUseTool?: (
    toolName: string,
    input: Record<string, unknown> | undefined,
    context: { signal: AbortSignal; suggestions?: unknown },
  ) => Promise<ClaudePermissionResult>;
  abortSignal?: AbortSignal;
};

/**
 * Mirrors the SDK's PermissionResult: allow passes the call (with optional
 * updated input); deny blocks it and may interrupt the turn.
 */
export type ClaudePermissionResult =
  | { behavior: "allow"; updatedInput?: Record<string, unknown> }
  | { behavior: "deny"; message: string; interrupt?: boolean };

export type ClaudeSdkTransport = {
  query(params: {
    prompt: string;
    options?: ClaudeQueryOptions;
  }): AsyncIterable<Record<string, unknown>>;
};

const SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";

/** Loads the real SDK lazily: absent optional dependency surfaces on use. */
export async function defaultClaudeSdkTransport(): Promise<ClaudeSdkTransport> {
  const sdk = (await import(/* webpackIgnore: true */ SDK_PACKAGE)) as {
    query: (params: {
      prompt: string;
      options?: Record<string, unknown>;
    }) => AsyncIterable<Record<string, unknown>>;
  };
  return {
    query({ prompt, options }) {
      return sdk.query({ prompt, options });
    },
  };
}
