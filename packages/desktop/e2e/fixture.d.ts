/**
 * `e2e/fixture.js` 的类型声明。
 *
 * 那个文件必须是浏览器能直接跑的纯 JS（见它的顶部注释），
 * 所以类型只能在这里声明 —— TS 该待在能编译的地方。
 */
export interface E2EInvokeArgs {
  [key: string]: unknown;
}

/** 假后端暴露给用例的句柄。 */
export interface E2EBackend {
  /** 已发生的调用序列，按顺序。 */
  readonly calls: Array<{ command: string; args?: E2EInvokeArgs }>;
  /** 设成字符串则所有调用 reject —— 测错误分支。 */
  failEverything: string | null;
  /** 覆写某命令的返回值。 */
  setOverride(command: string, value: unknown): void;
  /** 让某个命令 reject —— Rust 侧控制面连不上时就是这么走的。 */
  setCommandFailure(command: string, message: string): void;
  /** 主动向某个事件推送 payload（模拟 Tauri 的 emit）。 */
  emit(event: string, payload: unknown): void;
  /** 取某个命令被调用时的参数列表。 */
  callsTo(command: string): E2EInvokeArgs[];
  /** 重置状态；每个用例开局调用。 */
  reset(): void;
}

declare global {
  interface Window {
    __AGENTKIT_E2E__?: E2EBackend;
    __AGENTKIT_INVOKE__?: (command: string, args?: E2EInvokeArgs) => Promise<unknown>;
    __AGENTKIT_LISTEN__?: (
      event: string,
      handler: (payload: unknown) => void,
    ) => Promise<() => void>;
  }
}