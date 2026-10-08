import { test, expect, tile, nav } from './harness';

/**
 * 冒烟：应用能渲染出侧栏与默认看板。
 *
 * 这条挂了说明整套设施（Vite + 假后端注入 + 路由）有问题，
 * 后面的用例都不用看了。
 */

test('默认落在看板页，侧栏七个入口都在', async ({ page }) => {
  await expect(page).toHaveTitle('AgentKit Client Desktop');

  // 七个页面入口一个都不能少（注册表改了这里会红）。
  const items = page.locator('button.nav-item');
  await expect(items).toHaveCount(7);
  for (const label of ['看板', '控制台', '守护', '运行环境', '安装', '运行状态', '配置']) {
    await expect(items.filter({ hasText: label })).toHaveCount(1);
  }

  // 默认页是看板，四格都在。
  for (const label of ['Hub', 'Client 守护', '配对', '执行中']) {
    await expect(tile(page, label)).toBeVisible();
  }
  await expect(nav(page, '看板')).toHaveClass(/active/);
});

test('假后端把状态喂进了 UI（否则全是未运行）', async ({ page }) => {
  // 不在这里 goto：harness 已经加载过一次，goto 会让轮询从头再来一遍，
  // 数据到达之前断言就会失败（竞态，不是 bug）。留在当前页等它自己刷出来。
  // 这条是整条链路的地基：注入失败时页面降级成「未运行 / 未配对 / CLI 未找到」，
  // 而且不报错 —— 很容易被当成正常渲染。所以显式断言数据真的进去了。
  await expect(tile(page, 'Client 守护')).toContainText('运行中');
  await expect(tile(page, '配对')).toContainText('已配对');
  await expect(tile(page, '执行中')).toContainText('4 个');

  const note = page.locator('.board-note');
  await expect(note).toContainText('/usr/local/bin/allinai-agentkit');
  // WS 端点从 HUB_WS_PATH 拼出来，这条挂了说明 client 包的路由常量没生效。
  await expect(note).toContainText('/_agentkit/hub/v2/ws');
  await expect(note).toContainText('运行环境就绪');
});

test('未知 hash 落回看板而不是白屏', async ({ page }) => {
  await page.evaluate(() => {
    window.location.hash = '#does-not-exist';
  });
  await expect(tile(page, 'Client 守护')).toBeVisible();
  // hashchange 是 App 里显式监听的：不监听的话前进/后退会失效。
  await expect(nav(page, '看板')).toHaveClass(/active/);
});