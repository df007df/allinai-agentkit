/**
 * 与 Rust 命令层（src-tauri/src/commands.rs）一一对应的返回类型。
 *
 * 协议层的类型与常量一律从 `@allin-ai/agentkit-client` 取，不在这里手抄 ——
 * 手抄的 `isActiveExecution` 已经错过一次（漏了 rejected，client 早就不这么判了）。
 * 该包的 `/protocol` 与 `/routes` 子路径传递依赖为空，浏览器可直接 import。
 */
import { CLIENT_EVENT_TYPES, type ClientEventType } from '@allin-ai/agentkit-client/protocol';
import { HUB_PATH_PREFIX } from '@allin-ai/agentkit-client/routes';

export type { ClientEventType };

/**
 * Hub 的 WebSocket 端点。
 *
 * 之前这里硬编码 `/_agentkit/hub/v2/ws`。改协议前缀时 Rust 与前端会各改一处，
 * 现在两边都从 shared 的常量推导。
 */
export const HUB_WS_PATH = `${HUB_PATH_PREFIX}/ws`;

export interface Settings {
  cli_path: string | null;
  agent_home: string | null;
  default_hub: string;
  /** 桌面端启动时自动拉起 client 守护（默认开）。 */
  client_autostart: boolean;
  /** 是否由本机托管 Hub 进程（默认关闭）。 */
  hub_managed: boolean;
  hub_cli_path: string | null;
  hub_host: string;
  hub_port: number;
  /** 允许局域网内其他机器连这个 Hub；控制台写接口无鉴权。 */
  hub_allow_lan: boolean;
  /** 连接外部 Hub（别台机器托管的）；填了优先于本地托管。 */
  hub_external_url: string | null;
}

export interface HubProcess {
  pid: number;
  cmdline: string;
}

export interface HubStatus {
  managed: boolean;
  alive: boolean;
  base_url: string | null;
  ws_url: string | null;
  bind_host: string;
  port: number;
  allow_lan: boolean;
  cors: boolean;
  pids: HubProcess[];
  lan_url: string | null;
  error: string | null;
  /** 找到的 Hub CLI 路径；找不到为 null。排查「启动 Hub 失败」的第一现场。 */
  cli_path: string | null;
  /** CLI 来源：settings / path / dev。 */
  cli_source: string | null;
}

export interface ClientConfigView {
  hub_base_url: string;
  client_id: string;
  name: string | null;
  max_concurrent_runs: number | null;
  require_run_approval: boolean | null;
  raw?: unknown;
}

export interface EnvCheck {
  platform: string;
  node_version: string | null;
  npm_version: string | null;
  cli_path: string | null;
  cli_source: string | null;
  agent_home: string;
  agent_home_exists: boolean;
  config: ClientConfigView | null;
  paired: boolean;
  control_alive: boolean;
  control_health: unknown | null;
}

/**
 * CLI 来源的人话版。与 Rust 侧 clientctl 的 SOURCE_* 常量一一对应。
 *
 * `dev` = 仓库内开发构建（`bin/`，只有 debug 版桌面端会去找）。它依赖仓库里
 * 各包的 `dist` 目录，改完代码必须 `pnpm build` 才生效 —— UI 要把这点说出来，
 * 否则「我改了代码怎么没变」会很难查。
 */
export type CliSource = 'settings' | 'path' | 'dev';

export function cliSourceLabel(source: string | null | undefined): string {
  switch (source) {
    case 'settings':
      return '配置指定';
    case 'path':
      return 'PATH';
    case 'dev':
      return '仓库内开发构建';
    default:
      return source ?? '未知';
  }
}

/** 跑的是仓库内开发构建吗？只在 debug 版才可能。 */
export function isDevCliSource(source: string | null | undefined): boolean {
  return source === 'dev';
}

export interface CliOutput {
  ok: boolean;
  exit_code: number;
  stdout: string;
  stderr: string;
}

export interface ProcInfo {
  pid: number;
  cmdline: string;
}

export interface StopReport {
  terminated: number[];
  remaining: number[];
}

export interface RunEntry {
  id: string;
  mtime: string | null;
}

export interface ExecutionInfo {
  executionId?: string;
  /** 生命周期事件名，与 client 的 CLIENT_EVENT_TYPES 同一套取值。 */
  state?: ClientEventType | string;
  runtime?: string;
  [key: string]: unknown;
}

export interface RunsView {
  control_alive: boolean;
  daemon_state: string | null;
  executions: ExecutionInfo[];
  plugins: Array<{ id?: string; [key: string]: unknown }>;
  runs: RunEntry[];
}

export interface CliLogEvent {
  op: string;
  stream: string;
  line: string;
}

export interface CliDoneEvent {
  op: string;
  program: string;
  ok: boolean;
  exitCode: number;
  timedOut: boolean;
  /** 被 cli_cancel 终止（不是失败，也不是超时）。 */
  cancelled: boolean;
}

export interface LogDataEvent {
  tag: string;
  lines: string[];
}

// -- 运行环境（node / python） --

export type RuntimeKind = 'node' | 'python';

/** 来源：扫出来的 / 桌面端自己装的 / 用户手填的。managed 才能卸载。 */
export type RuntimeSource = 'found' | 'managed' | 'custom';

export interface RuntimeEntry {
  id: string;
  kind: string;
  label: string;
  version: string | null;
  executable: string;
  source: RuntimeSource;
  valid: boolean;
  error: string | null;
}

export interface RuntimeProbe {
  valid: boolean;
  version: string | null;
  raw: string;
  error: string | null;
}

export interface RuntimeCatalog {
  version: number;
  /** kind -> 当前选用的 entry id */
  active: Record<string, string>;
  entries: RuntimeEntry[];
}

export interface DesktopPaths {
  home: string;
  settings_file: string;
  runtimes_file: string;
  runtimes_root: string;
  downloads_root: string;
  logs_root: string;
  tmp_root: string;
}

export interface RuntimeLogEvent {
  op: string;
  kind: string;
  version: string;
  line: string;
}

export interface RuntimeDoneEvent {
  op: string;
  kind: string;
  version: string;
  ok: boolean;
  error: string | null;
}

// -- 执行状态判定（与 client 的事件类型同一套真源） --

/**
 * 终态事件：出现即代表这条执行不会再变化。
 *
 * 取自 client 的 `CLIENT_EVENT_TYPES` —— 这些是真正会跨线上报的 lifecycle 事件名，
 * 比在桌面端另写一份 `['done','failed',...]` 可靠：client 增删状态时，
 * 这里跟着变，不需要桌面端记得同步。
 */
export const TERMINAL_EXECUTION_STATES: ReadonlySet<string> = new Set<ClientEventType>([
  'done',
  'failed',
  'cancelled',
  'rejected',
  'recovery_required',
]);

/**
 * 还在推进的执行。
 *
 * status() 返回的是 store 里全部执行（含已结束的），桌面端默认只关心活跃的那些。
 * 判定方式是「不在终态集合里」，而不是逐一列举活跃态 —— 后者每加一个中间态就漏一个。
 */
export function isActiveExecution(state?: string): boolean {
  if (!state) return false;
  return !TERMINAL_EXECUTION_STATES.has(state);
}

/** 卡在人工闸门上的执行（启动审批或工具审批）。 */
export function isPendingExecution(state?: string): boolean {
  const value = state ?? '';
  return value.includes('pending') || value.includes('approval');
}

/** 协议层认识的全部 lifecycle 事件名（直接来自 client，不本地维护清单）。 */
export const KNOWN_EXECUTION_STATES = CLIENT_EVENT_TYPES;

/** 状态的中文标签。表里没有的一律原样显示事件名，不兜底错。 */
const STATE_LABELS: Record<string, string> = {
  received: '已接收',
  running: '执行中',
  awaiting_approval: '等待审批',
  progress: '有进展',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
  rejected: '已拒绝',
  recovery_required: '需恢复',
};

export function stateLabel(state?: string): string {
  if (!state) return '—';
  return STATE_LABELS[state] ?? state;
}

/**
 * 筛选项。
 *
 * 「进行中」是跨状态的语义（= 不在终态集合里），其余逐个对应具体事件名。
 * 全部由 `KNOWN_EXECUTION_STATES` 生成 —— client 加一个新状态，这里自动多一项，
 * 桌面端不用回来改。
 *
 * 刻意**不**再加一个「等待审批」语义项：`awaiting_approval` 本身就在协议事件表里，
 * 会和语义项撞成两个长得一样、筛出来也一样的 chip。跨状态的 `isPendingExecution`
 * 只用来决定要不要显示「批准」按钮，不参与筛选。
 */
export type StateFilter = { kind: 'all' } | { kind: 'active' } | { kind: 'state'; state: string };

export interface StateFilterOption {
  key: string;
  label: string;
  filter: StateFilter;
  /** 该筛选项下当前有多少条，用于把空选项直接灰掉。 */
  count: number;
  /** 渲染顺序（活跃在前）。 */
  order: number;
}

/** 活跃的排前面、终态排后面：筛选栏一排，先看到的是还在跑的。 */
function stateOrder(state: string): number {
  const index = KNOWN_EXECUTION_STATES.indexOf(state as ClientEventType);
  // 表里没有的事件（client 加了新状态而这版还没跟上）排到末尾，仍然可选。
  return index < 0 ? KNOWN_EXECUTION_STATES.length : index;
}

export function buildStateFilters(executions: Array<{ state?: string }>): StateFilterOption[] {
  const countOf = (predicate: (state: string) => boolean) =>
    executions.filter((exec) => exec.state && predicate(exec.state)).length;

  const semantic: StateFilterOption[] = [
    {
      key: 'all',
      label: '全部',
      filter: { kind: 'all' },
      count: executions.length,
      order: -1,
    },
    {
      key: 'active',
      label: '进行中',
      filter: { kind: 'active' },
      count: countOf(isActiveExecution),
      order: 0,
    },
  ];

  const concrete = KNOWN_EXECUTION_STATES.map((state) => ({
    key: `state:${state}`,
    label: stateLabel(state),
    filter: { kind: 'state' as const, state },
    count: countOf((value) => value === state),
    order: stateOrder(state) + 1,
  })).sort((left, right) => left.order - right.order);

  return [...semantic, ...concrete];
}

export function matchesStateFilter(
  execution: { state?: string },
  filter: StateFilter,
): boolean {
  switch (filter.kind) {
    case 'all':
      return true;
    case 'active':
      return isActiveExecution(execution.state);
    case 'state':
      return execution.state === filter.state;
  }
}
