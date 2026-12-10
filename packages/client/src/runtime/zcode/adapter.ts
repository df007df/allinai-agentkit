import { AGENT_DEFINITIONS } from "../contract/agent-definition.js";
import { platformErrorEvent } from "../shared/platform-event.js";
import type { PlatformEvent, PlatformProbe, PlatformRunInput } from "../types.js";

export type ZCodeAdapterRunInput = PlatformRunInput & {
  platform: "zcode";
};

export type ZCodeAdapter = {
  readonly id: "zcode";
  readonly definition: (typeof AGENT_DEFINITIONS)["zcode"];
  probe(): Promise<PlatformProbe>;
  start(input: ZCodeAdapterRunInput, signal: AbortSignal): AsyncIterable<PlatformEvent>;
};

export const ZCODE_UNAVAILABLE_REASON =
  "zcode has no verified protocol contract yet; the track fails closed";

/**
 * ZCode track on the new contract face. There is no verified protocol
 * (no JSON-RPC dialect, no approval channel), so the adapter refuses to
 * invent one: probe reports unavailable and start throws. This is the
 * fail-closed semantics its capabilities declare — dangerous operations are
 * refused and reported honestly, never silently allowed and never
 * fabricated as approved.
 */
export function createZCodeAdapter(): ZCodeAdapter {
  return {
    id: "zcode",
    definition: AGENT_DEFINITIONS.zcode,
    async probe(): Promise<PlatformProbe> {
      return {
        installed: false,
        version: null,
        reason: ZCODE_UNAVAILABLE_REASON,
      };
    },
    async *start(): AsyncIterable<PlatformEvent> {
      yield platformErrorEvent("zcode_unavailable", ZCODE_UNAVAILABLE_REASON);
    },
  };
}
