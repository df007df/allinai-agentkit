import { createClaudeAdapter, type ClaudeAdapter, type CreateClaudeAdapterDeps } from "./claude/adapter.js";
import { createCodexAdapter, type CodexAdapter, type CreateCodexAdapterDeps } from "./codex/adapter.js";
import { createPiAdapter, type CreatePiAdapterDeps, type PiAdapter } from "./pi/adapter.js";
import { createZCodeAdapter, type ZCodeAdapter } from "./zcode/adapter.js";
import type { PlatformId } from "./types.js";

export type RegisteredPlatformAdapter =
  | CodexAdapter
  | ClaudeAdapter
  | PiAdapter
  | ZCodeAdapter;

export type PlatformAdapterFor<T extends PlatformId> = Extract<
  RegisteredPlatformAdapter,
  { readonly id: T }
>;

export type PlatformAdapterRegistry = {
  get<T extends PlatformId>(id: T): PlatformAdapterFor<T>;
  list(): readonly RegisteredPlatformAdapter[];
};

export type CreatePlatformAdapterRegistryDeps = {
  codex?: CreateCodexAdapterDeps;
  claude?: CreateClaudeAdapterDeps;
  pi?: CreatePiAdapterDeps;
  /**
   * Environment every protocol child inherits across all platforms (proxy
   * merge happens before this). Per-platform deps still win when they set
   * their own child env.
   */
  childEnv?: NodeJS.ProcessEnv;
};

/** Creates one explicit adapter per supported runtime without vendor fallback. */
export function createPlatformAdapterRegistry(
  deps: CreatePlatformAdapterRegistryDeps = {},
): PlatformAdapterRegistry {
  const sharedEnv = deps.childEnv;
  const adapters = {
    codex: createCodexAdapter({
      ...(sharedEnv ? { childEnv: sharedEnv } : {}),
      ...deps.codex,
    }),
    claude: createClaudeAdapter({
      ...deps.claude,
    }),
    pi: createPiAdapter({
      ...(sharedEnv ? { childEnv: sharedEnv } : {}),
      ...deps.pi,
    }),
    zcode: createZCodeAdapter(),
  };

  return {
    get<T extends PlatformId>(id: T): PlatformAdapterFor<T> {
      return adapters[id] as unknown as PlatformAdapterFor<T>;
    },
    list(): readonly RegisteredPlatformAdapter[] {
      return Object.values(adapters);
    },
  };
}
