import { test as base, expect, type Page } from '@playwright/test';
import { readFixtureScript } from '../playwright.config';
import type { E2EInvokeArgs } from './fixture';

// 定位器从这一个出口走：spec 只 import harness，不各自去拼选择器。
export * from './locators';

/**
 * 所有 E2E 用例共用的起点。
 *
 * 做两件事：
 *   1. 在页面脚本执行前注入假后端（否则 invoke 一调就炸，页面全是错误态）
 *   2. 暴露 backend 句柄，让用例能改状态、查调用序列
 *
 * `backendOf(page)` 返回的是**代理**：每次方法调用都回到页面里执行，
 * 所以 `await backend.callsTo('x')` 拿到的是当时的数据，不是快照。
 */

/** 可 await 的假后端代理。类型上只暴露用例真正需要的方法。 */
export interface Backend {
  /** 覆写某命令的返回值。 */
  setOverride(command: string, value: unknown): Promise<void>;
  /** 主动推事件（模拟 Tauri 的 emit）。 */
  emit(event: string, payload: unknown): Promise<void>;
  /** 取某命令被调用时的参数列表。 */
  callsTo(command: string): Promise<E2EInvokeArgs[]>;
  /** 让所有调用都 reject，验证页面的错误分支。 */
  setFail(message: string | null): Promise<void>;
  /** 让单个命令 reject（对应 Rust 侧连不上控制面时的行为）。 */
  setFailCommand(command: string, message: string): Promise<void>;
}

function backendOf(page: Page): Backend {
  return {
    setOverride: (command, value) =>
      page.evaluate(
        ([c, v]) => window.__AGENTKIT_E2E__!.setOverride(c as string, v),
        [command, value] as [string, unknown],
      ),
    emit: (event, payload) =>
      page.evaluate(
        ([e, p]) => window.__AGENTKIT_E2E__!.emit(e as string, p),
        [event, payload] as [string, unknown],
      ),
    callsTo: (command) =>
      page.evaluate((c) => window.__AGENTKIT_E2E__!.callsTo(c as string), command),
    setFail: (message) =>
      page.evaluate((m) => {
        window.__AGENTKIT_E2E__!.failEverything = m;
      }, message),
    setFailCommand: (command, message) =>
      page.evaluate(
        ([c, m]) => window.__AGENTKIT_E2E__!.setCommandFailure(c as string, m as string),
        [command, message] as [string, string],
      ),
  };
}

/**
 * 注入假后端并打开首页。
 *
 * 必须是 **auto** fixture（那个 `{ auto: true }`）：页面和注入是所有用例的
 * 前置条件，而不是可选能力。写成普通 fixture 的话，用例不声明 `backend`
 * 参数就不会执行 —— 页面停在 about:blank，标题为空，报错完全不指向真因。
 */
export const test = base.extend<{ backend: Backend }>({
  backend: [
    async ({ page }, use) => {
      // 在任何页面脚本之前装好假后端。
      await page.addInitScript(readFixtureScript());
      await page.goto('/');
      // 断言注入真的成功：否则页面会静默降级成「未运行」，极难定位。
      const installed = await page.evaluate(() => Boolean(window.__AGENTKIT_E2E__));
      expect(installed, '假后端注入失败').toBe(true);
      await use(backendOf(page));
    },
    { auto: true },
  ],
});

export { expect };