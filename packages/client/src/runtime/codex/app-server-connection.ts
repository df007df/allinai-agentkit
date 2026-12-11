import { spawn } from "node:child_process";

/**
 * Codex app-server transport: JSON-RPC over line-delimited JSON on stdio.
 * Three record shapes cross the wire:
 *  - client → server request:   {id, method, params}     answered by {id, result} | {id, error}
 *  - client → server notification: {method, params}
 *  - server → client request:   {id, method, params}     the approval channel — must be answered
 *  - server → client notification: {method, params}      the event stream
 */

export type JsonRpcRecord = {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

export type CodexServerRequest = {
  id: number | string;
  method: string;
  params: Record<string, unknown>;
};

export type AppServerConnectionDeps = {
  /** Codex CLI command; defaults to "codex". Tests inject a stub server. */
  codexCommand?: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  onNotification?: (method: string, params: Record<string, unknown>) => void;
  onServerRequest?: (request: CodexServerRequest) => void;
  onClose?: (error: Error | null) => void;
  /** Request timeout; defaults to 30s. Null disables (caller-bounded). */
  requestTimeoutMs?: number | null;
  signal?: AbortSignal;
};

export type AppServerConnection = {
  /** Sends a request and resolves with its `result`; rejects on error/timeout/exit. */
  /**
   * Sends a request and resolves with its `result`; rejects on
   * error/timeout/exit. `options.timeoutMs` overrides the default (null
   * disables); long-running turns pass null and lean on the host watchdog.
   */
  request(
    method: string,
    params?: Record<string, unknown>,
    options?: { timeoutMs?: number | null },
  ): Promise<unknown>;
  notify(method: string, params?: Record<string, unknown>): void;
  /** Answers a server→client request (the approval reply path). */
  respond(id: number | string, result: unknown): void;
  respondError(id: number | string, code: number, message: string): void;
  /** Resolves once the child has exited and resources are released. */
  onExit(): Promise<{ code: number | null; signal: string | null }>;
  kill(reason?: string): void;
  get exited(): boolean;
  stderrTail(): string;
};

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const STDERR_TAIL_LIMIT = 8_000;
const KILL_GRACE_MS = 2_000;

type Pending = {
  method: string;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Line-delimited JSON reader that splits only on LF, never U+2028/U+2029. */
export async function* readLines(chunks: AsyncIterable<string>): AsyncIterable<string> {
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

export function openCodexAppServer(
  deps: AppServerConnectionDeps,
): AppServerConnection {
  const child = spawn(deps.codexCommand ?? "codex", deps.args ?? ["app-server"], {
    cwd: deps.cwd,
    env: deps.env,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const pending = new Map<number | string, Pending>();
  let nextRequestId = 1;
  let exited = false;
  let killReason: string | null = null;
  const stderrChunks: string[] = [];
  const exit = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    // Abort is an expected path (signal passed to spawn): the spawn error
    // must not reject the exit promise.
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

  const stderrTail = () => stderrChunks.join("").slice(-STDERR_TAIL_LIMIT);

  function failPending(reason: string): void {
    for (const [id, entry] of [...pending]) {
      if (entry.timer) clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(new Error(`codex app-server ${entry.method} failed: ${reason}`));
    }
  }

  function handleEnd(): void {
    if (exited) return;
    exited = true;
    failPending(killReason ? `connection closed (${killReason})` : "connection closed");
    deps.onClose?.(killReason ? new Error(killReason) : null);
  }

  function sendLine(payload: Record<string, unknown>): void {
    if (child.stdin.destroyed || !child.stdin.writable) {
      throw new Error("codex app-server stdin is not writable");
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  function handleRecord(record: JsonRpcRecord): void {
    if (typeof record.id !== "undefined" && typeof record.method === "string") {
      // Server → client request: the in-band approval channel. It must be
      // answered or the server parks forever.
      const params =
        record.params && typeof record.params === "object" && !Array.isArray(record.params)
          ? (record.params as Record<string, unknown>)
          : {};
      deps.onServerRequest?.({
        id: record.id,
        method: record.method,
        params,
      });
      return;
    }
    if (typeof record.method === "string") {
      deps.onNotification?.(
        record.method,
        record.params && typeof record.params === "object" && !Array.isArray(record.params)
          ? (record.params as Record<string, unknown>)
          : {},
      );
      return;
    }
    if (typeof record.id !== "undefined") {
      const entry = pending.get(record.id);
      if (!entry) return;
      if (entry.timer) clearTimeout(entry.timer);
      pending.delete(record.id);
      if (record.error) {
        const code = typeof record.error.code === "number" ? record.error.code : -32603;
        const message =
          typeof record.error.message === "string" ? record.error.message : "codex app-server error";
        const failure = new Error(`codex app-server ${entry.method} failed (${code}): ${message}`);
        (failure as Error & { codexCode?: number }).codexCode = code;
        (failure as Error & { codexMethod?: string }).codexMethod = entry.method;
        entry.reject(failure);
      } else {
        entry.resolve(record.result);
      }
    }
  }

  void (async () => {
    try {
      for await (const line of readLines(child.stdout)) {
        let parsed: JsonRpcRecord;
        try {
          parsed = JSON.parse(line) as JsonRpcRecord;
        } catch {
          // Non-JSON noise on stdout is never protocol data: skip it.
          continue;
        }
        if (!parsed || typeof parsed !== "object") continue;
        handleRecord(parsed);
      }
    } catch {
      // Stream destroyed mid-read (abort/close): handleEnd reports it.
    } finally {
      handleEnd();
    }
  })();

  const timeoutMs = deps.requestTimeoutMs === undefined ? DEFAULT_REQUEST_TIMEOUT_MS : deps.requestTimeoutMs;

  const connection: AppServerConnection = {
    request(method, params, options) {
      if (exited) {
        return Promise.reject(
          new Error(`codex app-server ${method} failed: connection closed`),
        );
      }
      const id = nextRequestId++;
      const effectiveTimeout =
        options?.timeoutMs === undefined ? timeoutMs : options.timeoutMs;
      return new Promise<unknown>((resolve, reject) => {
        let timer: NodeJS.Timeout | undefined;
        if (effectiveTimeout !== null) {
          timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`codex app-server ${method} exceeded ${effectiveTimeout}ms`));
          }, effectiveTimeout);
          timer.unref?.();
        }
        pending.set(id, { method, resolve, reject, timer });
        try {
          sendLine(params === undefined ? { method, id } : { method, params, id });
        } catch (error) {
          if (timer) clearTimeout(timer);
          pending.delete(id);
          reject(error instanceof Error ? error : new Error(errorMessage(error)));
        }
      });
    },
    notify(method, params) {
      try {
        sendLine(params === undefined ? { method } : { method, params });
      } catch {
        // Fire-and-forget; the next request surfaces a dead child.
      }
    },
    respond(id, result) {
      try {
        sendLine({ id, result });
      } catch {
        // The turn that asked is already gone with the child.
      }
    },
    respondError(id, code, message) {
      try {
        sendLine({ id, error: { code, message } });
      } catch {
        // Same as respond().
      }
    },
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
    stderrTail,
  };

  void exit.then(() => {
    handleEnd();
  });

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
