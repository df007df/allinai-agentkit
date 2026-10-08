import { test, expect, boardAction as action, tile, toast } from './harness';

/**
 * 看板交互。
 *
 * 覆盖需求里「默认精简看板 + 手动启停」这条：按钮的启用条件跟着状态走，
 * 点击必须真的发命令（而不是只变个样子）。
 */

test('守护在线时「停止 client」可用、「启动 client」不出现', async ({ page }) => {
  // 默认假后端：control_alive=true → 运行中 → 只给停止。
  await expect(action(page, '停止 client')).toBeEnabled();
  await expect(page.locator('.board-actions button').filter({ hasText: '启动 client' })).toHaveCount(0);
});

test('守护离线时按钮翻转成「启动」，点它确实发 daemon_spawn', async ({ page, backend }) => {
  // 切到守护未运行：runs_list 的 control_alive 决定看板的守护态。
  await backend.setOverride('runs_list', {
    control_alive: false,
    daemon_state: null,
    executions: [],
    plugins: [],
    runs: [],
  });

  await expect(tile(page, 'Client 守护')).toContainText('未运行', { timeout: 10_000 });

  const start = page.locator('.board-actions button').filter({ hasText: '启动 client' });
  await expect(start).toBeEnabled();
  await expect(action(page, '停止 client')).toHaveCount(0);

  await start.click();
  await expect.poll(() => backend.callsTo('daemon_spawn')).toHaveLength(1);
});

test('Hub 离线时「打开控制台」禁用，不做无效跳转', async ({ page, backend }) => {
  await backend.setOverride('hub_status', {
    managed: true,
    alive: false,
    base_url: null,
    ws_url: null,
    bind_host: '127.0.0.1',
    port: 4317,
    allow_lan: false,
    cors: true,
    pids: [],
    lan_url: null,
    error: '连接被拒绝',
    cli_path: '/usr/local/bin/allinai-agentkit-hub',
    cli_source: 'path',
  });

  // 先等页面自己刷出新状态：覆写只影响「下一次调用」的返回值，
  // 看板数据来自轮询，不等就会读到上一轮的旧值。
  // 用实际文案断言：alive=false + managed=true → 「托管中但未就绪」。
  await expect(tile(page, 'Hub')).toContainText('托管中但未就绪', { timeout: 10_000 });
  // state 应是 warn（黄），不是 ok —— 托管中但连不上，绿色会误导成「一切正常」。
  await expect(tile(page, 'Hub')).toHaveClass(/tile-warn/);
  // Hub 不在线时点「打开控制台」没有意义 —— 按钮必须禁用。
  await expect(action(page, '打开控制台')).toBeDisabled();
});

test('触发 sync 会调 control_sync，并弹 toast', async ({ page, backend }) => {
  await action(page, '触发 sync').click();
  await expect.poll(() => backend.callsTo('control_sync')).toHaveLength(1);
  // 断言页面自己写的文案，而不是我以为的措辞。
  await expect(toast(page)).toContainText('已请求守护');
});

test('「浏览器打开」用真实的 Hub 地址，而不是写死的 127.0.0.1:4317', async ({ page, backend }) => {
  // 这条盯的是一个真bug：早期版本硬编码默认端口，外部 Hub 场景会打开错地址。
  await backend.setOverride('hub_status', {
    managed: false,
    alive: true,
    base_url: 'http://192.168.1.50:9000',
    ws_url: 'ws://192.168.1.50:9000/_agentkit/hub/v2/ws',
    bind_host: '0.0.0.0',
    port: 9000,
    allow_lan: true,
    cors: true,
    pids: [],
    lan_url: 'http://192.168.1.50:9000',
    error: null,
    cli_path: null,
    cli_source: null,
  });
  // 等新地址真的渲染出来再点，否则点到的是上一轮轮询留下的旧状态。
  await expect(tile(page, 'Hub')).toContainText('192.168.1.50:9000', { timeout: 10_000 });

  await action(page, '浏览器打开').click();
  const calls = await backend.callsTo('open_external');
  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe('http://192.168.1.50:9000');
});

test('格子里点「守护」跳到守护页，且侧栏高亮跟着换', async ({ page }) => {
  await tile(page, 'Client 守护').locator('.tile-action').click();
  await expect(page.locator('button.nav-item.active')).toHaveText('守护');
});

test('命令失败时 toast 显示错误文案而不是「成功」', async ({ page, backend }) => {
  await backend.setOverride('daemon_stop', null);
  await backend.setFail('控制面无响应');

  await action(page, '停止 client').click();
  // 早期版本 withBusy 的兜底文案会无条件覆盖错误信息，这条盯的就是那个。
  await expect(toast(page)).toContainText('控制面无响应');
});

test('toast 会自己消失，不永久糊在角上', async ({ page }) => {
  await action(page, '触发 sync').click();
  await expect(toast(page)).toBeVisible();
  await expect(toast(page)).toHaveCount(0, { timeout: 8_000 });
});