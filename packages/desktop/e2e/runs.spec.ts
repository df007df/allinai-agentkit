import { test, expect, nav, chip, executionRows as rows } from './harness';

/**
 * 运行状态页：状态筛选栏与批准。
 *
 * 这块 UI 是从 `CLIENT_EVENT_TYPES` 派生的，所以重点是「筛选结果与计数
 * 是否一致」——点了 chip 却得到空表是最容易犯也最难发现的错。
 */

/** 切到运行状态页。 */
async function gotoRuns(page: import('@playwright/test').Page) {
  await nav(page, '运行状态').click();
  await expect(page.getByText('当前执行')).toBeVisible();
}

test('筛选栏的每个 chip 都带真实计数', async ({ page }) => {
  await gotoRuns(page);

  // 默认假后端：2 running + 1 awaiting_approval + 1 received + done + failed。
  // 「进行中」= 不在终态集合里，所以是 4 条（不是 2 条）—— 这正是把
  // 活跃态逐一列举会算错的地方。
  await expect(chip(page, '全部')).toContainText('6');
  await expect(chip(page, '进行中')).toContainText('4');
  await expect(chip(page, '执行中')).toContainText('2');
  await expect(chip(page, '等待审批')).toContainText('1');
  await expect(chip(page, '已完成')).toContainText('1');
  await expect(chip(page, '失败')).toContainText('1');
});

test('默认筛选是「进行中」，只列出非终态执行', async ({ page }) => {
  await gotoRuns(page);
  await expect(rows(page)).toHaveCount(4);
  // 终态的两条不该出现。
  await expect(rows(page).filter({ hasText: 'exec-done' })).toHaveCount(0);
  await expect(rows(page).filter({ hasText: 'exec-failed' })).toHaveCount(0);
});

test('点「失败」只看终态那一条，且计数与结果一致', async ({ page }) => {
  await gotoRuns(page);
  await chip(page, '失败').click();
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).first()).toContainText('exec-failed');
});

test('零条的 chip 是禁用状态，点了必然空表不如点不动', async ({ page }) => {
  await gotoRuns(page);
  // 默认数据里没有 cancelled / rejected / 需恢复。
  for (const label of ['已取消', '已拒绝', '需恢复']) {
    await expect(chip(page, label)).toBeDisabled();
  }
  // 有数据的不该被禁用。
  await expect(chip(page, '失败')).toBeEnabled();
});

test('切回「全部」能拿回 6 条', async ({ page }) => {
  await gotoRuns(page);
  await chip(page, '失败').click();
  await expect(rows(page)).toHaveCount(1);
  await chip(page, '全部').click();
  await expect(rows(page)).toHaveCount(6);
});

test('等待审批的执行显示批准按钮，点了发 control_approve', async ({ page, backend }) => {
  await gotoRuns(page);
  await chip(page, '等待审批').click();

  const approve = page.locator('table button').filter({ hasText: '批准' });
  await expect(approve).toHaveCount(1);
  await approve.click();

  await expect.poll(() => backend.callsTo('control_approve')).toHaveLength(1);
  const args = await backend.callsTo('control_approve');
  expect(args[0]?.executionId).toBe('exec-approval');
});

test('非审批状态的行没有批准按钮', async ({ page }) => {
  await gotoRuns(page);
  await chip(page, '执行中').click();
  // running 状态不该出现批准入口。
  await expect(page.locator('table button').filter({ hasText: '批准' })).toHaveCount(0);
});

test('守护离线时给出提示，而不是静默显示空表', async ({ page, backend }) => {
  await backend.setOverride('runs_list', {
    control_alive: false,
    daemon_state: null,
    executions: [],
    plugins: [],
    runs: [{ id: 'run-x', mtime: null }],
  });
  await gotoRuns(page);
  await expect(page.getByText(/守护离线/)).toBeVisible();
});