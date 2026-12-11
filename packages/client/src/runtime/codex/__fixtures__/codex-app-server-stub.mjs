#!/usr/bin/env node
// A scripted codex app-server stub for protocol tests. Behavior is driven by
// env: CODEX_STUB_MODE = happy | approval | resume-unknown | hang.
// Speaks JSON-RPC over LF-delimited JSON on stdio.
import { createInterface } from "node:readline";

const mode = process.env.CODEX_STUB_MODE ?? "happy";

const send = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`);
const respond = (id, result) => send({ id, result });

const rl = createInterface({
  input: process.stdin,
  terminal: false,
  crlfDelay: Infinity,
});

let threadId = mode === "resume-unknown" ? "thread-new" : "thread-1";

function emitTurn(threadId, turnId) {
  send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
  send({ method: "item/agentMessage/delta", params: { threadId, turnId, delta: "Hel" } });
  send({ method: "item/agentMessage/delta", params: { threadId, turnId, delta: "lo" } });
}

function completeTurn(threadId, turnId) {
  send({
    method: "turn/completed",
    params: { threadId, turn: { id: turnId }, usage: { input_tokens: 10, output_tokens: 2 } },
  });
}

rl.on("line", (line) => {
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = record;
  switch (method) {
    case "initialize": {
      respond(id, { userAgent: { name: "codex-stub" } });
      break;
    }
    case "initialized":
      break;
    case "thread/start": {
      respond(id, { thread: { id: threadId } });
      break;
    }
    case "thread/resume": {
      if (mode === "resume-unknown") {
        // Resume lands on a different thread id: the adapter must surface it.
        respond(id, { thread: { id: threadId } });
      } else {
        respond(id, { thread: { id: params?.threadId ?? threadId } });
      }
      break;
    }
    case "model/list": {
      respond(id, {
        data: [
          { id: "gpt-5.2", label: "GPT-5.2", is_default: true, efforts: [{ id: "high", label: "High" }] },
          { id: "gpt-5-mini", label: "GPT-5 mini" },
        ],
        nextCursor: null,
      });
      break;
    }
    case "turn/start": {
      respond(id, { turn: { id: params?.turnId ?? "turn-1" } });
      const turnId = "turn-1";
      if (mode === "approval") {
        emitTurn(threadId, turnId);
        // Server → client approval request: the in-band ask.
        send({
          id: 100,
          method: "item/commandExecution/requestApproval",
          params: { threadId, turnId, itemId: "c1", command: "rm -rf /tmp/x" },
        });
        // Wait for the decision response before completing the turn. The
        // decision arrives as a plain {id: 100, result} record.
      } else {
        emitTurn(threadId, turnId);
        completeTurn(threadId, turnId);
        if (mode === "hang") {
          // Keep the connection open without further traffic.
        }
      }
      break;
    }
    case "turn/interrupt": {
      respond(id, {});
      send({ method: "turn/completed", params: { threadId, turn: { id: "turn-1" }, interrupted: true } });
      process.exit(0);
      break;
    }
    default:
      // Unknown client requests: protocol error reply.
      if (typeof id !== "undefined") {
        send({ id, error: { code: -32601, message: `method not found: ${method}` } });
      }
  }
});

// Decision relay for the approval mode: a client response record settles the
// pending approval, then the turn completes (or dies on decline).
if (mode === "approval") {
  const stdin = process.stdin;
  let buffer = "";
  stdin.setEncoding("utf8");
  stdin.on("data", (chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const candidate = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (candidate) {
        try {
          const parsed = JSON.parse(candidate);
          if (parsed.id === 100 && parsed.result) {
            // Echo the received decision onto stderr for test assertions.
            process.stderr.write(`DECISION:${JSON.stringify(parsed.result)}\n`);
            if (parsed.result.decision === "accept") {
              completeTurn(threadId, "turn-1");
            } else {
              send({ method: "error", params: { message: "command declined" } });
            }
          }
        } catch {}
      }
      newline = buffer.indexOf("\n");
    }
  });
}
