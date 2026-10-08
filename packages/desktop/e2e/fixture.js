/**
 * E2E 假后端：顶替 Tauri 的 `invoke` / `listen`。
 *
 * 为什么需要：桌面端跑在 Tauri WebView 里，浏览器 E2E 里没有
 * `window.__TAURI_INTERNALS__`，裸调 invoke 会抛
 * "Cannot read properties of undefined"。这段脚本在页面脚本之前执行
 * （见 playwright.config.ts / harness.ts），把两个全局注入进去。
 *
 * **这个文件必须是浏览器能直接执行的纯 JS**：不能有 import/export，
 * 不能有 TypeScript 类型标注。它被 Playwright 原样注入页面，
 * 任何编译期语法都会让整段静默失效（表现为 UI 全是「未运行」）。
 * 类型声明放在 fixture.d.ts —— 那才是 TS 该待的地方。
 *
 * 顺带踩过的坑：曾把它写成 .ts 再用正则切出 IIFE 注入，切出来带着
 * `as Array<...>` 标注，浏览器语法报错 → 整段不执行 → 页面全空，
 * 但测试不报错只是断言失败，排查很费时间。所以这里连文件名都改成 .js。
 */
(function installFakeBackend() {
  var state = {
    calls: [],
    overrides: {},
    listeners: {},
    failEverything: null,
    // 按命令单独失败：Rust 侧的 control_health 在连不上时是 reject 而不是
    // 返回 null，页面靠 catch 分支把 alive 置 false。只给全局失败开关不够用。
    failCommands: {},
  };

  /** 默认环境自检：一个「一切正常」的机器。 */
  function defaultEnvCheck() {
    return {
      platform: 'darwin',
      node_version: 'v22.22.2',
      npm_version: '10.9.0',
      cli_path: '/usr/local/bin/allinai-agentkit',
      cli_source: 'path',
      agent_home: '/Users/test/.allinai/agent',
      agent_home_exists: true,
      config: {
        hub_base_url: 'http://127.0.0.1:4317',
        client_id: 'client-1',
        name: 'test-machine',
        max_concurrent_runs: 2,
        require_run_approval: true,
      },
      paired: true,
      control_alive: true,
      control_health: { ok: true },
    };
  }

  function defaultSettings() {
    return {
      cli_path: null,
      agent_home: null,
      default_hub: 'http://127.0.0.1:4317',
      client_autostart: true,
      hub_managed: false,
      hub_cli_path: null,
      hub_host: '127.0.0.1',
      hub_port: 4317,
      hub_allow_lan: false,
      hub_external_url: null,
    };
  }

  function defaultHubStatus() {
    return {
      managed: true,
      alive: true,
      base_url: 'http://127.0.0.1:4317',
      ws_url: 'ws://127.0.0.1:4317/_agentkit/hub/v2/ws',
      bind_host: '127.0.0.1',
      port: 4317,
      allow_lan: false,
      cors: true,
      pids: [{ pid: 4242, cmdline: 'allinai-agentkit-hub web --cors' }],
      lan_url: null,
      error: null,
      cli_path: '/usr/local/bin/allinai-agentkit-hub',
      cli_source: 'path',
    };
  }

  /** 混合活跃与终态，用来验证筛选栏的计数与过滤。 */
  function defaultExecutions() {
    return [
      { executionId: 'exec-running-1', state: 'running', runtime: 'codex' },
      { executionId: 'exec-running-2', state: 'running', runtime: 'claude' },
      { executionId: 'exec-approval', state: 'awaiting_approval', runtime: 'codex' },
      { executionId: 'exec-received', state: 'received', runtime: 'pi' },
      { executionId: 'exec-done', state: 'done', runtime: 'codex' },
      { executionId: 'exec-failed', state: 'failed', runtime: 'claude' },
    ];
  }

  function defaultRunsView() {
    return {
      control_alive: true,
      daemon_state: 'idle',
      executions: defaultExecutions(),
      plugins: [{ name: 'fs' }, { name: 'shell' }],
      runs: [{ id: 'run-1', mtime: '2026-10-08T10:00:00Z' }],
    };
  }

  /** 命令 → 默认响应。E2E 只覆盖页面真正会调的那几个。 */
  var RESPONSES = {
    get_settings: defaultSettings,
    set_settings: null,
    env_check: defaultEnvCheck,
    hub_status: defaultHubStatus,
    runs_list: defaultRunsView,
    control_approve: null,
    control_sync: null,
    control_health: { ok: true },
    control_status: { state: 'idle' },
    daemon_spawn: 5150,
    daemon_stop: { terminated: [5150], remaining: [] },
    daemon_pids: [{ pid: 5150, cmdline: 'allinai-agentkit daemon' }],
    hub_spawn: 6161,
    hub_stop: { terminated: [6161], remaining: [] },
    runtime_catalog: { version: 1, active: {}, entries: [] },
    runtime_scan: [],
    runtime_available: ['22.18.0', '20.11.1'],
    cli_quick: { ok: true, exit_code: 0, stdout: 'ok', stderr: '' },
    open_external: null,
    logs_tail: 'started',
    desktop_paths: {
      home: '/Users/test/.allinai/desktop',
      settings_file: '/Users/test/.allinai/desktop/settings.json',
      runtimes_file: '/Users/test/.allinai/desktop/runtimes.json',
      runtimes_root: '/Users/test/.allinai/desktop/runtimes',
      downloads_root: '/Users/test/.allinai/desktop/downloads',
      logs_root: '/Users/test/.allinai/desktop/logs',
      tmp_root: '/Users/test/.allinai/desktop/tmp',
    },
  };

  Object.defineProperty(window, '__AGENTKIT_E2E__', {
    value: {
      get calls() {
        return state.calls;
      },
      get failEverything() {
        return state.failEverything;
      },
      set failEverything(value) {
        state.failEverything = value;
      },
      setOverride: function (command, value) {
        state.overrides[command] = value;
      },
      setCommandFailure: function (command, message) {
        state.failCommands[command] = message;
      },
      emit: function (event, payload) {
        var handlers = state.listeners[event] || [];
        handlers.slice().forEach(function (handler) {
          handler(payload);
        });
      },
      callsTo: function (command) {
        return state.calls
          .filter(function (call) {
            return call.command === command;
          })
          .map(function (call) {
            return call.args;
          });
      },
      reset: function () {
        state.calls = [];
        state.overrides = {};
        state.failEverything = null;
        state.failCommands = {};
        state.listeners = {};
      },
    },
    writable: true,
    configurable: true,
  });

  Object.defineProperty(window, '__AGENTKIT_INVOKE__', {
    value: function (command, args) {
      state.calls.push({ command: command, args: args });
      if (state.failEverything) {
        return Promise.reject(state.failEverything);
      }
      if (Object.prototype.hasOwnProperty.call(state.failCommands, command)) {
        return Promise.reject(state.failCommands[command]);
      }
      if (Object.prototype.hasOwnProperty.call(state.overrides, command)) {
        return Promise.resolve(state.overrides[command]);
      }
      var fallback = RESPONSES[command];
      // 未登记的命令返回 undefined 而不是抛错：页面大多容忍 undefined，
      // 抛错反而会掩盖真正要断言的 UI 行为。
      return Promise.resolve(typeof fallback === 'function' ? fallback() : fallback);
    },
    writable: true,
    configurable: true,
  });

  Object.defineProperty(window, '__AGENTKIT_LISTEN__', {
    value: function (event, handler) {
      if (!state.listeners[event]) state.listeners[event] = [];
      state.listeners[event].push(handler);
      // 返回取消订阅函数：React 的 cleanup 会调它，不能抛。
      return Promise.resolve(function () {
        var handlers = state.listeners[event] || [];
        var index = handlers.indexOf(handler);
        if (index >= 0) handlers.splice(index, 1);
      });
    },
    writable: true,
    configurable: true,
  });
})();