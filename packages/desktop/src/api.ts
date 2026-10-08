import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { listen as tauriListen, type UnlistenFn } from '@tauri-apps/api/event';
import type {
  CliOutput,
  DesktopPaths,
  EnvCheck,
  HubStatus,
  ProcInfo,
  RunsView,
  RuntimeCatalog,
  RuntimeDoneEvent,
  RuntimeEntry,
  RuntimeLogEvent,
  RuntimeProbe,
  Settings,
  StopReport,
} from './types';

/**
 * 命令调用的可替换实现。
 *
 * 生产环境就是 Tauri 的 `invoke`；E2E 在浏览器里跑，`window.__TAURI_INTERNALS__`
 * 不存在，裸调会抛 "Cannot read properties of undefined"。这里留一个注入点，
 * 浏览器 E2E 用假后端顶上来 —— 页面代码完全不知道自己在被测。
 */
export type InvokeFn = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

/**
 * 事件订阅的可替换实现。
 *
 * 保留 Tauri 的 `{ payload }` 包装形态：改成裸 payload 的话，每个
 * `onXxx` 包装函数都要跟着改，注入点和真实实现的差异也更大 ——
 * 保持一致意味着假后端和真实行为只差一个函数调用。
 */
export type ListenFn = <T>(
  event: string,
  handler: (event: { payload: T }) => void,
) => Promise<UnlistenFn>;

const nativeInvoke = tauriInvoke as InvokeFn;
const nativeListen = tauriListen as ListenFn;

// 浏览器 E2E 在页面脚本执行前注入这两个（见 e2e/fixture.ts）。
// 查 globalThis 而不是 window：类型更窄，也不依赖 DOM lib 的声明。
const invokeOverride = (globalThis as Record<string, unknown>).__AGENTKIT_INVOKE__ as
  | InvokeFn
  | undefined;
const listenOverride = (globalThis as Record<string, unknown>).__AGENTKIT_LISTEN__ as
  | ListenFn
  | undefined;

const invoke: InvokeFn = invokeOverride ?? nativeInvoke;
const listen: ListenFn = listenOverride ?? nativeListen;

export const api = {
  getSettings: () => invoke<Settings>('get_settings'),
  setSettings: (settings: Settings) => invoke<void>('set_settings', { settings }),
  envCheck: () => invoke<EnvCheck>('env_check'),
  controlHealth: () => invoke<unknown>('control_health'),
  controlStatus: () => invoke<unknown>('control_status'),
  controlApprove: (executionId: string) => invoke<void>('control_approve', { executionId }),
  controlSync: () => invoke<void>('control_sync'),
  cliQuick: (args: string[]) => invoke<CliOutput>('cli_quick', { args }),
  cliStream: (op: string, program: 'cli' | 'npm', args: string[]) =>
    invoke<number>('cli_stream', { op, program, args }),
  /** 取消一个流式任务；false 表示这个 op 已经不在跑了。 */
  cliCancel: (op: string) => invoke<boolean>('cli_cancel', { op }),
  daemonPids: () => invoke<ProcInfo[]>('daemon_pids'),
  daemonSpawn: () => invoke<number>('daemon_spawn'),
  daemonStop: () => invoke<StopReport>('daemon_stop'),
  runsList: () => invoke<RunsView>('runs_list'),
  logsTail: (tag: string, action: 'start' | 'stop') =>
    invoke<string>('logs_tail', { tag, action }),
  openExternal: (url: string) => invoke<void>('open_external', { url }),

  // ---- 内嵌 Hub ----
  hubStatus: () => invoke<HubStatus>('hub_status'),
  hubSpawn: () => invoke<number>('hub_spawn'),
  hubStop: () => invoke<StopReport>('hub_stop'),

  // ---- 运行环境 ----
  desktopPaths: () => invoke<DesktopPaths>('desktop_paths'),
  runtimeCatalog: () => invoke<RuntimeCatalog>('runtime_catalog'),
  runtimeScan: (kind: string) => invoke<RuntimeEntry[]>('runtime_scan', { kind }),
  runtimeProbe: (kind: string, executable: string) =>
    invoke<RuntimeProbe>('runtime_probe', { kind, executable }),
  runtimeRegister: (kind: string, executable: string) =>
    invoke<RuntimeCatalog>('runtime_register', { kind, executable }),
  runtimeActivate: (kind: string, id: string) =>
    invoke<RuntimeCatalog>('runtime_activate', { kind, id }),
  runtimeRemove: (id: string) => invoke<RuntimeCatalog>('runtime_remove', { id }),
  /** 可安装版本清单，会联网（nodejs.org / GitHub releases）。 */
  runtimeAvailable: (kind: string) => invoke<string[]>('runtime_available', { kind }),
  /** 返回 op id，用它订阅 runtime:log 或调 runtimeCancel。 */
  runtimeInstall: (kind: string, version: string) =>
    invoke<string>('runtime_install', { kind, version }),
  runtimeCancel: (op: string) => invoke<boolean>('runtime_cancel', { op }),
};

/** Tauri 的错误可能是字符串也可能是对象，统一成一句人话。 */
export function errorMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return String(error);
}

export interface CliLogLike {
  op: string;
  stream: string;
  line: string;
}

export interface CliDoneLike {
  op: string;
  program: string;
  ok: boolean;
  exitCode: number;
  timedOut: boolean;
  cancelled: boolean;
}

export function onCliLog(handler: (event: CliLogLike) => void): Promise<UnlistenFn> {
  return listen<CliLogLike>('cli:log', (event) => handler(event.payload));
}

export function onCliDone(handler: (event: CliDoneLike) => void): Promise<UnlistenFn> {
  return listen<CliDoneLike>('cli:done', (event) => handler(event.payload));
}

export function onLogData(
  handler: (event: { tag: string; lines: string[] }) => void,
): Promise<UnlistenFn> {
  return listen<{ tag: string; lines: string[] }>('log:data', (event) => handler(event.payload));
}

export function onRuntimeLog(handler: (event: RuntimeLogEvent) => void): Promise<UnlistenFn> {
  return listen<RuntimeLogEvent>('runtime:log', (event) => handler(event.payload));
}

export function onRuntimeDone(handler: (event: RuntimeDoneEvent) => void): Promise<UnlistenFn> {
  return listen<RuntimeDoneEvent>('runtime:done', (event) => handler(event.payload));
}
