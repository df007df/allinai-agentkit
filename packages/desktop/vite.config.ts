import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Tauri 期望固定端口；host 只绑本地。
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1421,
    strictPort: true,
    host: 'localhost',
    // console-ui 是 workspace 里 hub 包的 TS 源码（未构建），在 desktop 根目录之外。
    fs: {
      allow: ['..'],
    },
  },
  envPrefix: ['VITE_', 'TAURI_'],
  resolve: {
    // console-ui 与 desktop 必须共用同一份 React，否则 hook 会跨实例报错。
    dedupe: ['react', 'react-dom'],
  },
  // 别让 Vite 预打包 workspace 包的源码：那是 monorepo 里的 .ts/.tsx，交给普通
  // 转换管线处理，改动能立刻生效。
  // 只走 /protocol 与 /routes 子路径 —— 它们的传递依赖是空的，不碰 node: 内置模块。
  optimizeDeps: {
    exclude: ['@allin-ai/agentkit-console', '@allin-ai/agentkit-client'],
  },
  build: {
    target: 'es2022',
    minify: 'esbuild',
    sourcemap: false,
  },
});
