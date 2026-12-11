import { spawn } from "node:child_process";

/**
 * Pi RPC transport: `pi --mode rpc` speaks strict JSONL records on stdin and
 * stdout (LF framing only — never readline, which also splits U+2028/2029).
 * Four record families cross the wire:
 *  - stdin command:  {id?, type: "<command>", ...}
 *  - stdout response: {id, type: "response", command, success, data?, error?}
 *  - stdout session event: {type: "<event>", ...}
 *  - extension UI record: extension_ui_request (both) / extension_ui_response (stdin)
 */

export type PiCommand = Record<string, unknown> & { id?: string; type: string };

export type PiRecord = Record<string, unknown> & { type: string };

export type PiExtensionUiRequest = {
  id: string;
  method: string;
  title?: string;
  message?: string;
  options?: string[];
  timeout?: number;
} & Record<string, unknown>;

export type PiRpcConnectionDeps = {
  piCommand?: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  onEvent?: (record: PiRecord) => void;
  onExtensionUiRequest?: (request: PiExtensionUiRequest) => void;
  onClose?: (error: Error | null) => void;
  /** Per-command response timeout; defaults to 30s. */
  commandTimeoutMs?: number;
  signal?: AbortSignal;
};

export type PiRpcConnection = {
  /** Sends a command and resolves with its response record (success or not). */
  command(type: string, payload?: Record<string, unknown>): Promise<PiRecord>;
  /** Fire-and-forget stdin write for extension_ui_response records. */
  send(record: PiCommand | PiRecord): void;
  onExit(): Promise<{ code: number | null; signal: string | null }>;
  kill(reason?: string): void;
  get exited(): boolean;
  stderrTail(): string;
};

const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const STDERR_TAIL_LIMIT = 8_000;
const KILL_GRACE_MS = 2_000;

/** LF-only JSONL reader (pi protocol contract: never split U+2028/2029). */
export async function* readPiLines(chunks: AsyncIterable<string>): AsyncIterable<string> {
  let buffer = "";
  for await (const chunk of chunks) {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      if (line.trim()) yield line;
      newline = buffer.indexOf("\n");
    }
  }
  const tail = buffer.replace(/\r$/, "").trim();
  if (tail) yield tail;
}

export function openPiRpc(deps: PiRpcConnectionDeps): PiRpcConnection {
  const child = spawn(deps.piCommand ?? "pi", deps.args ?? ["--mode", "rpc"], {
    cwd: deps.cwd,
    env: deps.env,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const pending = new Map<string, { resolve: (record: PiRecord) => void; timer?: NodeJS.Timeout }>();
  let nextCommandId = 1;
  let exited = false;
  let killReason: string | null = null;
  const stderrChunks: string[] = [];
  const exit = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.once("error", () => resolve({ code: null, signal: "ABORT" }));
    child.once("close", (code, signalName) => resolve({ code, signal: signalName }));
  });

  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  void (async () => {
    try {
      for await (const chunk of child.stderr) stderrChunks.push(String(chunk));
    } catch {
      // Abort (or early close) destroys the stream mid-read; stderr is
      // best-effort diagnostics and must never reject unobserved.
    }
  })();

  const failPending = (reason: string): void => {
    for (const [id, entry] of [...pending]) {
      if (entry.timer) clearTimeout(entry.timer);
      pending.delete(id);
      entry.resolve({
        type: "response",
        command: "connection",
        success: false,
        error: reason,
      });
    }
  };

  const handleEnd = (): void => {
    if (exited) return;
    exited = true;
    failPending(killReason ? `connection closed (${killReason})` : "connection closed");
    deps.onClose?.(killReason ? new Error(killReason) : null);
  };

  const send = (record: PiCommand | PiRecord): void => {
    if (child.stdin.destroyed || !child.stdin.writable) {
      throw new Error("pi rpc stdin is not writable");
    }
    child.stdin.write(`${JSON.stringify(record)}\n`);
  };

  const handleRecord = (parsed: PiRecord): void => {
    if (parsed.type === "response") {
      const id = typeof parsed.id === "string" ? parsed.id : undefined;
      if (!id) return;
      const entry = pending.get(id);
      if (!entry) return;
      if (entry.timer) clearTimeout(entry.timer);
      pending.delete(id);
      entry.resolve(parsed);
      return;
    }
    if (parsed.type === "extension_ui_request") {
      const request = parsed as unknown as PiExtensionUiRequest;
      if (typeof request.id === "string" && typeof request.method === "string") {
        deps.onExtensionUiRequest?.(request);
      }
      return;
    }
    // Session event.
    deps.onEvent?.(parsed);
  };

  void (async () => {
    try {
      for await (const line of readPiLines(child.stdout)) {
        let parsed: PiRecord;
        try {
          parsed = JSON.parse(line) as PiRecord;
        } catch {
          continue;
        }
        if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") continue;
        handleRecord(parsed);
      }
    } catch {
      // Stream destroyed mid-read (abort/close): handleEnd reports it.
    } finally {
      handleEnd();
    }
  })();

  const timeoutMs = deps.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;

  const connection: PiRpcConnection = {
    command(type, payload) {
      if (exited) {
        return Promise.resolve({
          type: "response",
          command: type,
          success: false,
          error: "connection closed",
        });
      }
      const id = `cmd-${nextCommandId++}`;
      return new Promise<PiRecord>((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve({ type: "response", command: type, success: false, error: `${type} timed out` });
        }, timeoutMs);
        timer.unref?.();
        pending.set(id, { resolve, timer });
        try {
          send({ id, type, ...(payload ?? {}) } as PiCommand);
        } catch (error) {
          if (timer) clearTimeout(timer);
          pending.delete(id);
          resolve({
            type: "response",
            command: type,
            success: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
    },
    send,
    onExit: () => exit,
    kill(reason) {
      if (exited) return;
      killReason = reason ?? "killed";
      child.removeAllListeners("error");
      child.once("error", () => {
        /* handled via close */
      });
      child.kill("SIGTERM");
      const grace = setTimeout(() => {
        if (!exited) child.kill("SIGKILL");
      }, KILL_GRACE_MS);
      grace.unref?.();
      void exit.then(() => clearTimeout(grace));
    },
    get exited() {
      return exited;
    },
    stderrTail: () => stderrChunks.join("").slice(-STDERR_TAIL_LIMIT),
  };

  void exit.then(() => handleEnd());

  if (deps.signal) {
    const signal = deps.signal;
    if (signal.aborted) connection.kill("aborted before spawn");
    else {
      const onAbort = () => connection.kill("aborted");
      signal.addEventListener("abort", onAbort, { once: true });
      void exit.then(() => signal.removeEventListener("abort", onAbort));
    }
  }

  return connection;
}
