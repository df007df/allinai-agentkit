import { defineConfig, devices } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * 读假后端脚本。
 *
 * 整个文件原样注入 —— 不做任何正则切片。切片过的版本里带着 TypeScript
 * 类型标注（`as Array<...>`），浏览器裸跑语法报错 → 整段静默失效 →
 * 页面显示一片「未运行」，而测试只会报一个看不懂的断言失败。
 * 所以 fixture.js 写成纯 JS，这里原样读。
 */
export function readFixtureScript(): string {
  const file = path.join(here, 'e2e', 'fixture.js');
  const script = readFileSync(file, 'utf8');
  if (!script.includes('installFakeBackend')) {
    throw new Error(`fixture.js 内容不对（${file}）—— E2E 注入会静默失效`);
  }
  return script;
}

export default defineConfig({
  testDir: './e2e',
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: [['list']],
  timeout: 30_000,
  expect: { timeout: 5_000 },
  use: {
    // host 与 baseURL 必须同为 localhost：Vite 默认绑 localhost（IPv6 ::1），
    // 用 127.0.0.1 探测会拿到 502 —— 两者在 macOS 上不是同一个监听。
    baseURL: 'http://localhost:4177',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    // 用 dev server 而非 preview：preview 要求先 build，而 build 含 next build，
    // 每次跑 E2E 等一分钟不合理。dev server 对 React 足够。
    command: 'env -u NODE_OPTIONS vite --port 4177 --strictPort',
    url: 'http://localhost:4177',
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
    stdout: 'ignore',
    stderr: 'pipe',
  },
});