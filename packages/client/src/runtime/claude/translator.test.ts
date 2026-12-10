import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { translateClaudeMessage } from "./translator.js";

describe("claude sdk translator", () => {
  it("maps assistant content blocks into text/reasoning/tool rows", () => {
    const events = translateClaudeMessage({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "let me look" },
          { type: "text", text: "Here is" },
          { type: "tool_use", id: "toolu-1", name: "bash", input: { command: "ls" } },
        ],
      },
    });
    assert.deepEqual(
      events.map((event) => event.type),
      ["text.delta", "text.delta", "text.close", "item.open"],
    );
    assert.equal(events[0]?.type === "text.delta" && events[0].channel, "reasoning");
    assert.equal(events[1]?.type === "text.delta" && events[1].channel, "assistant");
    const tool = (events.at(-1) as { body?: { kind?: string; name?: string; state?: string } })?.body;
    assert.equal(tool?.kind, "tool-call");
    assert.equal(tool?.name, "bash");
    assert.equal(tool?.state, "running");
  });

  it("maps tool results into terminal tool-call snapshots with bounded output", () => {
    const [close] = translateClaudeMessage({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu-1",
            content: [{ type: "text", text: "total 0" }],
          },
        ],
      },
    });
    assert.equal(close?.type, "item.close");
    assert.equal(close?.item, "toolu-1");
    assert.equal(close?.body.kind, "tool-call");
    assert.equal(close?.body.state, "completed");
    assert.equal(close?.body.output?.head, "total 0");
  });

  it("maps stream deltas for both channels", () => {
    const [text] = translateClaudeMessage({
      type: "stream_event",
      event: { delta: { type: "text_delta", text: "wo" } },
    });
    assert.equal(text?.type, "text.delta");
    assert.equal(text?.channel, "assistant");
    const [maybeThinking] = translateClaudeMessage({
      type: "stream_event",
      event: { delta: { type: "thinking_delta", thinking: "h" } },
    });
    assert.equal(maybeThinking?.type === "text.delta" && maybeThinking.channel, "reasoning");
  });

  it("maps the result message: success carries usage, failures surface the reason", () => {
    const events = translateClaudeMessage({
      type: "result",
      subtype: "success",
      result: "All done",
      usage: { input_tokens: 12, output_tokens: 3 },
    });
    assert.equal(events[0]?.type, "context.usage");
    const end = events.at(-1);
    assert.equal(end?.type, "session.ended");
    assert.equal(end?.verdict, "completed");

    const [failure] = translateClaudeMessage({
      type: "result",
      subtype: "error_during_execution",
      error: "cli died",
    });
    assert.equal(failure?.type, "session.ended");
    assert.equal(failure?.verdict, "failed");
    assert.equal(failure?.message, "cli died");
  });

  it("bounds unmodeled SDK frames", () => {
    const [frame] = translateClaudeMessage({
      type: "rate_limit_event",
      payload: { detail: "x".repeat(40_000) },
    });
    assert.equal(frame?.type, "provider.frame");
    assert.equal(frame?.payload.truncated, true);
  });
});
