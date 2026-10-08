import { test, expect, nav, toast } from './harness';

/**
 * 配置页：分区、保存/撤销、以及 Hub 的手动启停。
 *
 * 需求里「详细配置到配置页面设置查看」落在这一页，所以既测
 * 「改得动、存得下」，也测「默认语义没被改坏」。
 */

/** 分区 tab。 */
function tab(page: import('@playwright/test').Page, label: string) {
  return page.locator('button.tab').filter({ hasText: label });
}

/**
 * 按 label 定位表单里的输入框。
 *
 * 不用 `.form-row` 里的第 N 个 input —— 复选框和文本框混在一起，
 * 顺序一变断言就指向别的字段。按 label 文本找，字段增减都不会错位。
 */
function field(page: import('@playwright/test').Page, label: string) {
  return page.locator('.form-row').filter({ hasText: label }).locator('input').first();
}

/** 保存 / 撤销按钮。 */
const saveBtn = (page: import('@playwright/test').Page) =>
  page.locator('button').filter({ hasText: /^保存$/ });
const revertBtn = (page: import('@playwright/test').Page) =>
  page.locator('button').filter({ hasText: '撤销' });

async function openSettings(page: import('@playwright/test').Page) {
  await nav(page, '配置').click();
  await expect(tab(page, 'Hub')).toBeVisible();
}

test('保存与撤销初始都是禁用的', async ({ page }) => {
  await openSettings(page);
  // 没有改动时不该让人以为有东西要存/要撤。
  await expect(saveBtn(page)).toBeDisabled();
  await expect(revertBtn(page)).toBeDisabled();
});

test('改端口后提示未保存，保存发出的值是新端口', async ({ page, backend }) => {
  await openSettings(page);
  await field(page, '端口').fill('5200');

  await expect(page.getByText('有未保存的修改')).toBeVisible();
  await expect(saveBtn(page)).toBeEnabled();
  await saveBtn(page).click();

  await expect.poll(() => backend.callsTo('set_settings')).toHaveLength(1);
  // 保存的必须是新值 —— draft/saved 双态最容易搞错的就是这里传了旧值。
  const sent = JSON.stringify((await backend.callsTo('set_settings'))[0]);
  expect(sent).toContain('5200');
});

test('撤销丢掉未保存的改动', async ({ page }) => {
  await openSettings(page);
  await field(page, '端口').fill('5200');
  await expect(page.getByText('有未保存的修改')).toBeVisible();

  await revertBtn(page).click();
  await expect(page.getByText('有未保存的修改')).toHaveCount(0);
  await expect(saveBtn(page)).toBeDisabled();
});

test('保存成功弹 toast', async ({ page }) => {
  await openSettings(page);
  await field(page, '端口').fill('5200');
  await saveBtn(page).click();
  await expect(toast(page)).toContainText('已保存');
});

test('三个分区都能切过去', async ({ page }) => {
  await openSettings(page);
  for (const label of ['Client', '目录与运行时', 'Hub']) {
    await tab(page, label).click();
    await expect(tab(page, label)).toHaveClass(/active/);
  }
  await expect(page.getByText('Hub（中心）').first()).toBeVisible();
});

test('「由本机托管」默认不勾 —— Hub 默认不启动', async ({ page }) => {
  await openSettings(page);
  await expect(field(page, '由本机托管')).not.toBeChecked();
});

test('Hub 的手动启停不要求先勾「由本机托管」', async ({ page, backend }) => {
  await openSettings(page);
  // 「由本机托管」默认不勾（上一条已验证）。手动点启动必须是可用的 ——
  // 手动意图本身就是明确信号，不该被一个复选框挡住。
  await expect(page.locator('.form-row').filter({ hasText: '由本机托管' }).locator('input')).not.toBeChecked();

  // Hub 在线时「启动」禁用：重复拉起会抢同一个端口。
  const start = page.locator('button').filter({ hasText: '启动 Hub' });
  await expect(start).toBeDisabled();

  // 切成 Hub 离线后，「启动」就该可用 —— 且仍不需要勾托管开关。
  await backend.setOverride('hub_status', {
    managed: false, alive: false, base_url: null, ws_url: null,
    bind_host: '127.0.0.1', port: 4317, allow_lan: false, cors: true,
    pids: [], lan_url: null, error: null, cli_path: null, cli_source: null,
  });
  // 配置页不轮询（只在挂载与「重新探测」时拉一次），所以覆写后要点一下刷新。
  // 顺带这条也把「重新探测」按钮的行为测了。
  await page.locator('button').filter({ hasText: '重新探测' }).click();
  await expect(start).toBeEnabled();
  await start.click();
  await expect.poll(() => backend.callsTo('hub_spawn')).toHaveLength(1);
});

test('停止 Hub 会发 hub_stop，并把 pid 报告出来', async ({ page, backend }) => {
  await openSettings(page);
  await page.locator('button').filter({ hasText: '停止 Hub' }).click();
  await expect.poll(() => backend.callsTo('hub_stop')).toHaveLength(1);
  // 默认假后端返回 terminated:[6161] —— 报告里应该能看到这个 pid。
  await expect(toast(page)).toContainText('6161');
});

test('client 的自启默认开启，且能改并保存', async ({ page, backend }) => {
  await openSettings(page);
  await tab(page, 'Client').click();
  await expect(page.getByText('Client（执行机）').first()).toBeVisible();

  const autostart = page.locator('input[type=checkbox]').first();
  await expect(autostart).toBeChecked();

  await autostart.uncheck();
  await saveBtn(page).click();
  await expect.poll(() => backend.callsTo('set_settings')).toHaveLength(1);
  const sent = JSON.stringify((await backend.callsTo('set_settings'))[0]);
  expect(sent).toContain('"client_autostart":false');
});