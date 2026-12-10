#!/usr/bin/env node
// A scripted pi rpc stub for protocol tests. Behavior via env:
// PI_STUB_MODE = happy | approval | deny
// Speaks pi's JSONL record protocol on stdio; LF framing only.
import { createInterface } from "node:readline";

const mode = process.env.PI_STUB_MODE ?? "happy";

const send = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);

// Surface the spawn argv for resume assertions.
process.stderr.write(`ARGS:${process.argv.slice(2).join(" ")}\n`);

const rl = createInterface({
  input: process.stdin,
  terminal: false,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    return;
  }
  switch (record.type) {
    case "prompt": {
      send({ id: record.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      send({ type: "session", id: "pi-session-1", cwd: "/work/project" });
      send({ type: "agent_start", id: "run-1" });
      send({
        type: "message_update",
        id: "m1",
        assistantMessageEvent: { type: "text_delta", delta: "Pi " },
      });
      send({
        type: "message_update",
        id: "m1",
        assistantMessageEvent: { type: "text_delta", delta: "says hi" },
      });
      send({
        type: "message_end",
        id: "m1",
        message: { role: "assistant", content: [{ type: "text", text: "Pi says hi" }] },
      });
      if (mode === "approval") {
        // extension_ui dialog: the in-band ask-user moment.
        send({
          type: "extension_ui_request",
          id: "ui-1",
          method: "select",
          title: "Allow bash run?",
          options: ["Allow", "Block"],
        });
        // Continue only after the response record arrives.
        const stdin = process.stdin;
        stdin.setEncoding("utf8");
        let buffer = "";
        const onData = (chunk) => {
          buffer += chunk;
          let newline = buffer.indexOf("\n");
          while (newline >= 0) {
            const candidate = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (candidate) {
              try {
                const parsed = JSON.parse(candidate);
                if (parsed.type === "extension_ui_response" && parsed.id === "ui-1") {
                  process.stderr.write(`UI_RESPONSE:${JSON.stringify(parsed)}\n`);
                  stdin.off("data", onData);
                  if (parsed.cancelled === true || /block/i.test(String(parsed.value ?? ""))) {
                    send({
                      type: "message_end",
                      id: "m2",
                      message: { role: "assistant", content: [{ type: "text", text: "tool blocked" }] },
                    });
                    send({ type: "agent_settled", id: "run-1" });
                  } else {
                    send({
                      type: "toolcall_end",
                      id: "t1",
                      toolCall: { id: "t1", name: "bash", status: "success", output: "ran" },
                    });
                    send({ type: "agent_settled", id: "run-1" });
                  }
                }
              } catch {}
            }
            newline = buffer.indexOf("\n");
          }
        };
        stdin.on("data", onData);
      } else {
        send({ type: "agent_settled", id: "run-1" });
      }
      break;
    }
    case "get_available_models": {
      send({
        id: record.id,
        type: "response",
        command: "get_available_models",
        success: true,
        data: {
          models: [
            { id: "glm-5.4", label: "GLM 5.4", provider: "zai", isDefault: true },
            { id: "qwen-max", label: "Qwen Max" },
          ],
        },
      });
      break;
    }
    case "abort": {
      send({ id: record.id, type: "response", command: "abort", success: true });
      process.exit(0);
      break;
    }
    default: {
      if (record.id !== undefined) {
        send({ id: record.id, type: "response", command: String(record.type), success: false, error: "stub: unsupported" });
      }
    }
  }
});
