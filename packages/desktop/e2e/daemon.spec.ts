import { test, expect, nav, toast } from './harness';

/**
 * 守护页与错误处理。
 *
 * 守护页是「重复拉起会抢control.sock」这条约束的最后一道防线，
 * 所以重点是「禁用逻辑」而不是「点得动」。
 */

async function gotoDaemon(page: import('@playwright/test').Page) {
  await nav(page, '守护').click();
  await expect(page.locator('h2')).toContainText('守护');
}

/**
 * 守护页按钮。按完整文案定位 ——「启动」也会命中「启动（分离进程）」以外的
 * 零散文本，而「停止」出现在停守护、服务停止等多处，必须用括号里的限定词。
 */
function startBtn(page: import('@playwright/test').Page) {
  return page.locator('button').filter({ hasText: '启动（分离进程）' });
}
function stopBtn(page: import('@playwright/test').Page) {
  return page.locator('button').filter({ hasText: '停止（SIGTERM）' });
}

test('守护在线时禁用「启动」，避免重复拉起抢 control.sock', async ({ page }) => {
  await gotoDaemon(page);
  // 默认假后端 control_alive=true。
  await expect(startBtn(page)).toBeDisabled();
  await expect(stopBtn(page)).toBeEnabled();
});

test('守护离线时「启动」可用，点击发 daemon_spawn', async ({ page, backend }) => {
  // 禁用条件是 `alive === true || running`：
  //   alive来自 control_health（控制面通不通），running 来自 daemon_pids（进程在不在）。
  // 两个都要置掉，只改一个按钮不会解锁。
  // control_health 连不上时 Rust 侧是 reject —— 页面的 catch 分支才把 alive 置 false。
  // 返回 null 走的是成功分支（alive 仍为 true），所以这里必须让它失败。
  await backend.setFailCommand('control_health', '控制面 socket 不存在');
  await backend.setOverride('daemon_pids', []);
  await gotoDaemon(page);

  await expect(page.getByText('控制面离线')).toBeVisible();
  await expect(startBtn(page)).toBeEnabled();
  await startBtn(page).click();
  await expect.poll(() => backend.callsTo('daemon_spawn')).toHaveLength(1);
});

test('进程还在但控制面离线时，「启动」仍然禁用', async ({ page, backend }) => {
  // 匹配到进程就不能再拉一个：两个进程会抢同一个 control.sock。
  await backend.setFailCommand('control_health', '控制面 socket 不存在');
  await backend.setOverride('daemon_pids', [{ pid: 777, cmdline: 'allinai-agentkit daemon' }]);
  await gotoDaemon(page);
  await expect(page.getByText('控制面离线')).toBeVisible();
  await expect(startBtn(page)).toBeDisabled();
  // 反过来「停止」必须可用 —— 否则就停不掉了。
  await expect(stopBtn(page)).toBeEnabled();
});

test('启动失败时错误如实显示，而不是一律报成功', async ({ page, backend }) => {
  // Rust 侧在控制面可连通时直接拒绝重复启动，这是对的：
  // 两个进程抢同一个 control.sock，第二个会带着错误日志退出。
  await backend.setFail('守护已在运行（控制面可连通）');

  await gotoDaemon(page);
  await startBtn(page).click({ force: true });
  // withBusy 里错误走 errorMessage 分支，不该被兜底文案盖掉。
  await expect(toast(page)).toContainText('守护已在运行');
});

test('停止成功时把已终止的 pid 报告出来', async ({ page }) => {
  await gotoDaemon(page);
  await stopBtn(page).click();
  // 默认假后端返回 terminated:[5150]。
  await expect(toast(page)).toContainText('5150');
});

test('仍有进程存活时，报文必须如实说「仍存活」', async ({ page, backend }) => {
  // 这是停止语义修复的核心：terminated 与 remaining 互斥，不能都报成功。
  await backend.setOverride('daemon_stop', { terminated: [5150], remaining: [5151] });
  await gotoDaemon(page);
  await stopBtn(page).click();
  await expect(toast(page)).toContainText('仍存活');
  await expect(toast(page)).toContainText('5151');
});

test('一个都没停掉时说「本来就没在跑」', async ({ page, backend }) => {
  await backend.setOverride('daemon_stop', { terminated: [], remaining: [] });
  await gotoDaemon(page);
  await stopBtn(page).click();
  await expect(toast(page)).toContainText('本来就没在跑');
});

test('所有命令都失败时页面不白屏，仍能切换页面', async ({ page, backend }) => {
  // 错误处理最容易崩的地方：一次 reject 把整棵渲染树带走。
  await backend.setFail('控制面 socket 不存在');
  await nav(page, '运行状态').click();
  await expect(page.locator('h2')).toContainText('运行状态');
  await nav(page, '配置').click();
  await expect(page.getByText('Hub（中心）').first()).toBeVisible();
  await nav(page, '看板').click();
  await expect(page.locator('.board')).toBeVisible();
});

test('未登记的命令返回 undefined 而不是抛错，页面照样渲染', async ({ page }) => {
  // 假后端对未登记命令回 undefined。页面大多容忍它，不该崩。
  await nav(page, '运行环境').click();
  await expect(page.locator('h2')).toContainText('运行环境');
});