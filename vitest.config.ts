import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "packages/*/src/**/*.test.ts",
      "tests/**/*.test.ts",
      "packages/hub/web/server.test.ts",
    ],
    // e2e 冒烟会拉起真实 WS 服务与子进程，保留无默认超时级别的余量
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // 每个文件独立进程：测试里有进程级 env 改动与子进程派生，不与 threads 共享状态
    pool: "forks",
  },
});
