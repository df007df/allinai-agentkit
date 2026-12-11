import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createPlatformAdapterRegistry } from "./registry.js";
import { ZCODE_UNAVAILABLE_REASON } from "./zcode/adapter.js";

describe("platform adapter registry", () => {
  it("registers every adapter without any optional SDK surface", async () => {
    const registry = createPlatformAdapterRegistry();

    assert.deepEqual(
      registry.list().map((adapter) => adapter.id),
      ["codex", "claude", "pi", "zcode"],
    );
    assert.deepEqual(await registry.get("zcode").probe(), {
      installed: false,
      version: null,
      reason: ZCODE_UNAVAILABLE_REASON,
    });
  });

  it("declares capabilities per track: in-band approvals except zcode", () => {
    const registry = createPlatformAdapterRegistry();
    for (const adapter of registry.list()) {
      assert.equal(adapter.definition.id, adapter.id);
      if (adapter.id === "zcode") {
        assert.equal(adapter.definition.capabilities.approvalEnforcement, "failClosed");
        assert.equal(adapter.definition.capabilities.resume, false);
      } else {
        assert.equal(adapter.definition.capabilities.approvalEnforcement, "inBand");
        assert.equal(adapter.definition.capabilities.resume, true);
      }
    }
  });
});
