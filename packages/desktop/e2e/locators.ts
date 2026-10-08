/**
 * 页面元素定位器。
 *
 * 单独一个文件是因为「怎么找」和「断言什么」是两件事：定位器写错了
 * 会让用例失败在strict mode 上，而不是失败在真正的行为上。
 *
 * 两条踩过的坑，都写在这里了：
 *   - 侧栏是 `button.nav-item`，不是 `<a>`：路由是 hash + React state。
 *   - 看板格子必须按 `.tile-label` 定位：`.tile` 里还含 value 与 hint，
 *     用 `filter({ hasText: 'Hub' })` 会同时命中 Hub 格和配对格。
 */
import type { Page } from '@playwright/test';

/** 看板格子，按 label 精确定位。 */
export function tile(page: Page, label: string) {
  return page.locator('.tile').filter({ has: page.locator('.tile-label', { hasText: label }) });
}

/** 侧栏入口。 */
export function nav(page: Page, label: string) {
  return page.locator('button.nav-item').filter({ hasText: label });
}

/** 看板下方的动作按钮。 */
export function boardAction(page: Page, label: string) {
  return page.locator('.board-actions button').filter({ hasText: label });
}

/** 状态筛选栏里的一个 chip。 */
export function chip(page: Page, label: string) {
  return page.locator('button.chip').filter({ has: page.locator('.chip-count'), hasText: label });
}

/**
 * 执行表格的行。
 *
 * 必须限定在「当前执行」那张表里：页面下方还有一张 runs/ 历史表，
 * 同样是 `table.table`，不限定的话每次数都会多算历史那几行。
 */
export function rows(page: Page) {
  return page.locator('table.table tbody tr');
}

/** 「当前执行」表格（排除 runs/ 历史表）。 */
export function executionRows(page: Page) {
  const heading = page.getByText('当前执行');
  return page
    .locator('.card')
    .filter({ has: heading })
    .locator('table.table tbody tr');
}

/** toast 提示条。 */
export function toast(page: Page) {
  return page.locator('.toast');
}