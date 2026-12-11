import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { ZCODE_UNAVAILABLE_REASON, createZCodeAdapter } from "./adapter.js";

describe("zcode track", () => {
  it("fails closed: probe reports unavailable and start refuses, honestly", async () => {
    const adapter = createZCodeAdapter();
    const probe = await adapter.probe();
    assert.deepEqual(probe, {
      installed: false,
      version: null,
      reason: ZCODE_UNAVAILABLE_REASON,
    });
    const events = [];
    for await (const event of adapter.start(
      { platform: "zcode", prompt: "danger" },
      new AbortController().signal,
    )) {
      events.push(event);
    }
    assert.equal(events.length, 1);
    assert.equal((events[0] as { type: string }).type, "error");
    assert.equal(
      (events[0] as { payload?: Record<string, unknown> }).payload?.reason,
      "zcode_unavailable",
    );
  });

  it("declares fail-closed capabilities, never an approval channel", () => {
    const adapter = createZCodeAdapter();
    assert.equal(adapter.definition.capabilities.approvalEnforcement, "failClosed");
    assert.equal(adapter.definition.capabilities.resume, false);
    assert.equal(adapter.definition.capabilities.steering, "none");
    assert.equal("respondApproval" in adapter, false);
    assert.equal("listModels" in adapter, false);
  });
});
