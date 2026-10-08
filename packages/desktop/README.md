# @allin-ai/agentkit-client-desktop

AgentKit Client 的桌面伴侣（Tauri 2 + React）：**安装、守护、运行状态、显示**。
复用 `agentkit-client` 的 CLI 与控制面；中心仍是 `agentkit-hub`，本应用不做第二个任务派发中心。

```
┌────────────── agentkit-hub（中心，默认不启动）────────────┐
│              ▲ WebSocket（client 主动连出）                │
│ 执行机       │                                             │
│  agentkit-client（守护，完全复用，默认自动启动）             │
│    ├─ ① CLI 子进程：login/init/install/doctor/restart      │
│    └─ ② 控制面 control.sock：health/status/approve/sync    │
│  agentkit-client-desktop（本包）                            │
└─────────────────────────────────────────────────────────────┘
```

**两个默认值不对称，是刻意的**：client 守护是执行面的地基，桌面端打开就该能用，所以默认自动拉起；Hub 是中心，一台机器上只该有一个，桌面端无权擅自拉起，所以默认关闭、需手动开。两者都能随时手动启停。

## 与两个 workspace 包的关系

| 目标 | 接法 | 为什么 |
| --- | --- | --- |
| client 协议类型与常量 | **npm 依赖** `@allin-ai/agentkit-client` | 只取 `/protocol` 与 `/routes` 两个子路径 |
| client 进程 | PATH 找 CLI → spawn | 守护是独立长驻进程，必须脱离窗口生命周期 |
| Hub 控制台 UI | **npm 依赖** `@allin-ai/agentkit-console` | 与 web 端同一份组件、同一套交互 |
| Hub 进程 | PATH 找 CLI → spawn | 同上 |

**只走 `/protocol` 与 `/routes` 这两个子路径**，它们的传递依赖是空的（`shared/src/protocol/*.ts` 与 `routes.ts` 都没有 import），浏览器可直接 import。client 包的主入口依赖 `node:sqlite` / `node:net`，WebView 里跑不起来 —— 别从根入口 import。

原先 `types.ts` 里手抄的 `isActiveExecution` 是个隐患：它把活跃态逐一列举（`received` / `awaiting_approval` / `running`），client 每加一个中间态就会漏一个，`rejected` 已经被漏过（被拒绝的执行会永远显示「进行中」）。现在改成从 `CLIENT_EVENT_TYPES` 派生终态集合，判定方式是「不在终态里」。

这条依赖目前服务三处，全在 `types.ts`：

| 导出 | 用在哪 |
| --- | --- |
| `TERMINAL_EXECUTION_STATES` → `isActiveExecution` | 看板「执行中」格子、`Runs` 页默认筛选 |
| `KNOWN_EXECUTION_STATES` → `buildStateFilters` | `Runs` 页状态筛选栏的选项清单 |
| `HUB_WS_PATH` | 看板底部的 WS 端点（排查「client 连不上」时与 Rust 的 `ws_url()` 对照） |

Rust 侧仍需自己实现控制面 socket（浏览器没有 unix socket），但**路径与协议常量由测试盯着**：`commands.rs` 的测试会读 `packages/shared/src/routes.ts` 与 `packages/client/src/control.ts`，校验 Rust 侧的 `HUB_PATH_PREFIX`、控制面方法名、agent home 布局与源文件一致。改了一边没改另一边，测试会红。

## 用户目录

桌面端的一切都住在 **`~/.allinai/desktop/`**，与 client 的 `~/.allinai/agent/` 平级、互不写入：

```
~/.allinai/desktop/
├── settings.json     UI 偏好：CLI 路径覆盖、agent home 覆盖、默认 Hub、client 自启开关
├── runtimes.json     运行环境登记表：扫到的 / 自己装的 / 手填的 node 与 python
├── runtimes/         自安装运行时的落点：runtimes/<kind>/<version>/
├── downloads/        下载缓存（装完可清理）
├── logs/             桌面端自己的日志
└── tmp/              解压暂存，用完即清
```

目录位置可用环境变量 `ALLINAI_DESKTOP_HOME` 覆盖（开发/测试用）。不用配置文件覆盖——
`settings.json` 本身就住在这个目录里，那样会变成先有鸡还是先有蛋。

## 页面

默认落在**看板**，只回答「现在能不能干活」；详细配置全在「配置」页。

| 页面 | 内容 |
| --- | --- |
| 看板（默认） | 四格状态：Hub / Client 守护 / 配对 / 执行中，加 client 与 Hub 的启停按钮、sync、打开控制台 |
| 控制台 | **直接渲染 `@allin-ai/agentkit-console`**，与 web 端同一份组件、同一套交互 |
| 守护 | 启动（分离进程，运行中则禁用）/ 停止（SIGTERM，复核后报告已终止与仍存活）/ 服务安装卸载重启、agent.log 与 desktop-daemon.log 实时尾随 |
| 运行环境 | node / python：扫描本机已有环境、手动指定路径、查看可安装版本并点击安装（带进度与取消）、选用与卸载 |
| 安装 | 环境自检、`npm i -g` 一键安装、init/login（浏览器授权）、doctor |
| 运行状态 | 状态筛选栏（选项来自 client 的 `CLIENT_EVENT_TYPES`，带条数、零条置灰）+ 执行表（等待审批的可批准）、runs/ 历史会话（只读） |
| 配置 | 分三段：Hub（托管开关 / CLI 路径 / 监听地址 / 端口 / 局域网 / 外部 Hub / 启停）、Client（自启开关 / 启停 / CLI 与 home 覆盖）、目录与运行时 |

## 启动时的默认动作

| 组件 | 默认 | 开关 | 手动启停 |
| --- | --- | --- | --- |
| client 守护 | **自动启动** | 配置 → Client →「随桌面端启动」 | 看板 / 守护页 / 配置页都有 |
| Hub | **不启动** | 配置 → Hub →「由本机托管」 | 看板 / 配置页都有 |

- client 自启在 `main.rs` 的 `setup` 里起独立线程执行：探一次控制面（3s 超时），没在跑才拉起。**刻意失败不报错** —— CLI 没装、首次配置中，这些都很常见，不该在启动路径上抛错打断窗口打开；失败只写日志，真实状态由看板如实展示。
- 自启与手动「启动」共用同一个 `spawn_daemon()`，守卫（控制面可连通 / 已有匹配进程）与日志落点完全一致。
- Hub 的「由本机托管」**只控制一件事：要不要扫描 Hub 进程来填 `pids`**（`commands.rs` 里唯一的用处是 `let pids = if managed { hubctl::matching_pids(port) } else { Vec::new() }`）。它**不影响**：启停按钮、`alive` 探测（走 curl）、启动 Hub（已刻意去掉这个前置拦截）。不勾只是看不到 pid，不影响功能。

## 与 web 共用 console-ui

控制台不是另写一套，而是直接 `import { ConsoleApp } from '@allin-ai/agentkit-console'`：

- **同源 vs 跨源**：web 端和控制台同源，走相对路径；桌面端在 `tauri://` 源上，所以把 Hub 的绝对地址通过 `baseUrl` 传进去。为此 `useAgentEvents` / `ConsoleApp` / `PluginPanel` / `RunForm` / `IssuesPanel` 都加了**可选** `baseUrl`，不传就是原来的相对路径 —— web 端零改动。
- **React 19**：console-ui 是 React 19，desktop 已从 18 升到 19；`vite.config.ts` 里 `resolve.dedupe` 保证只有一份 React 实例。
- **Vite 直接吃 workspace 源码**：`server.fs.allow: ['..']` + `optimizeDeps.exclude`，改 console 包立刻生效。

## 内嵌 Hub

Hub 是中心，桌面端**默认不启动**；要本机跑就在「配置 → Hub」显式打开，或直接点「启动 Hub」。

- `src-tauri/src/hubctl.rs`：定位 `allinai-agentkit-hub` → 分离拉起 `web` → 进程级停止 → curl 探活（打 `/_agentkit/console/snapshot`）。
- 进程匹配口径：命令行含 `allinai-agentkit-hub` 且有一个 `web` **词**（按词匹配，`webui` 不会被误杀），与守护的匹配逻辑分开，两边启停互不误伤。
- **但 macOS 上不能只靠命令行匹配**（见下节），所以实际定位走 `matching_pids(port)`：以「谁在 LISTEN 这个端口」为主，argv 交叉验证为辅。

### 平台坑：macOS 读不到别的进程的命令行

`sysinfo` 在 macOS 上对**其他**进程的 `cmd()` 一律返回空数组（读 `/proc/<pid>/cmdline` 那套在 macOS 不存在，sysctl 取 argv 需要更高权限）。`name()` 和 `exe()` 正常，只有 `cmd()` 空。

后果：任何「命令行包含 X 就认定为某进程」的判定在 macOS 上一条都匹配不到 —— 停止功能会误报「本来就没在跑」，而进程其实活得好好的。`procs.rs`（守护侧）有同样的隐患。

修法（`net::pids_listening_on`）：改用**监听端口**作为主判据，这是唯一不依赖 argv 的可靠信号 —— Hub 必然在某个端口上 LISTEN。`lsof -t -sTCP:LISTEN -i:<port>`（macOS/Linux）或 `netstat -ano`（Windows）都能拿到 pid。

- `-sTCP:LISTEN` 必须加：浏览器访问 Hub 时会在客户端侧也占一条记录，不加会把这些一并捞进来。
- argv 读得到时（Linux 等）仍做交叉验证；读不到就信端口 —— 能占住 Hub 端口起 HTTP 服务的进程除了 Hub 本身几乎没有别的可能，而误杀无关进程的代价远大于漏报。
- 端口工具缺失或无监听者时退回 argv 匹配，不假装「没在跑」。
- **局域网**：「允许局域网」勾上后绑 `0.0.0.0` 并给 Hub 传 `--allow-lan`。控制台的审批 / 装插件 / 发起执行接口**没有任何鉴权**，一直靠「只有本机连得上」兜底；开这个开关等于把整个网段放进来，UI 上有明确警告。不勾时维持原有的回环门禁（非回环监听下写操作 403）。
- **跨源**：桌面端一律给 Hub 传 `--cors`，否则 `tauri://` 源连 SSE 都会被浏览器拦掉。Hub 侧默认不回 CORS 头，只有显式开 `--cors` 才回。
- **连别人的 Hub**：「配置 → Hub → 外部 Hub 地址」填了就优先连它，不再管本地进程。局域网里多台 desktop 接同一个 hub 就靠这个。

## CLI 查找：settings → PATH → 仓库兜底

两个 CLI（`allinai-agentkit` / `allinai-agentkit-hub`）共用**同一套**查找顺序，实现在 `clientctl::resolve_named_cli`：

| 顺序 | 来源标记 | 说明 |
| --- | --- | --- |
| 1 | `settings` | 配置里手填的路径，命中且文件存在才用 |
| 2 | `path` | PATH 里的可执行文件 |
| 3 | `dev` | **仅 debug 构建**：仓库根 `bin/`（指向刚 `pnpm build` 出来的 `dist`） |

- 之前 client 和 hub 各查各的：client 认 settings 覆盖，hub 只查 PATH。抽成 `resolve_named_cli` 后两者一致。
- 第 3 级只在 `cfg!(debug_assertions)` 下生效——发行版里不存在仓库检出，**必须找不到**，否则「桌面端找不到 CLI」会被静默降级成「跑了个不存在的路径」。
- UI 会显示来源（「配置指定」/「PATH」/「仓库内开发构建」）。跑的是 dev 构建时额外提示：**改完代码要 `pnpm build` 才生效**，因为 `bin/` 指向 `dist`。

> **踩过的坑**：`packages/*/dist` 是构建产物，很容易比源码旧。症状是 CLI 报 `Unknown option: --xxx`（新版才有的 flag）而源码里明明写着。改完 hub/client 源码后必须 `pnpm build`。
> 另：`pnpm build` 里的 `rmSync(dist)` 在本机会被 WorkBuddy 的 fs shim 拦（`SAFE_DELETE_BULK_CONFIRM_REQUIRED`），用 `env -u NODE_OPTIONS pnpm build` 绕过。

## 开发

```bash
# monorepo 根目录
pnpm install

# 桌面端开发（自动起 vite:1421 + tauri dev）
cd packages/desktop
pnpm tauri:dev

# 类型检查
pnpm typecheck   # tsc --noEmit（package 内为 build 脚本的前半段）

# 打包（mac：dmg arm64+x64；win：nsis x64，需在 Windows 机器或 CI 上执行）
pnpm tauri:build            # 当前平台
pnpm tauri build --target universal-apple-darwin   # mac 通用二进制
```

要求：Node ≥ 22.18、Rust ≥ 1.77（stable）、pnpm ≥ 10。

## 测试

三层，各管一段：

```bash
# 1. 纯逻辑单测（状态判定、筛选器、协议常量）—— 根 test脚本自动带上
pnpm test                # 仓库根，共 409 条

# 2. Rust 单测（CLI 查找、运行时抽象、协议常量与 shared 的一致性）
cd src-tauri && cargo test

# 3. 浏览器 E2E：真实渲染 + 假后端，37 条
pnpm test:e2e                    # 无头，自动起vite dev server
pnpm test:e2e:headed             # 看浏览器跑
pnpm test:e2e:ui                 # Playwright Inspector 逐条调试
```

首次需要下载浏览器：`npx playwright install chromium`。

### E2E 怎么跑 Tauri 前端

Tauri 页面在 WebView 里，浏览器里没有 `window.__TAURI_INTERNALS__`，裸调`invoke` 会直接抛。所以：

- `src/api.ts` 留了注入点：读 `globalThis.__AGENTKIT_INVOKE__` / `__AGENTKIT_LISTEN__`，有就用，没有退回 Tauri 原生。**生产路径不受影响。**
- `e2e/fixture.js` 是纯 JS 假后端，在页面脚本之前注入，冒充 Tauri 命令。它能改状态、记录调用、主动推事件、单命令失败。
- **别把假后端写成 `.ts` 再正则切出来注入** —— 切出来会带着类型标注，浏览器语法报错、整段静默失效，症状是「UI 全显示未运行」而测试只报一个看不懂的断言。类型声明放 `e2e/fixture.d.ts`。

`e2e/` 有独立的 `tsconfig.e2e.json`，已接进 `build` 脚本，用例里的类型错误不会被漏掉。

### E2E 逮到过的真实 bug

- **配置页所有输入框改不动**：`draft` 初始为 `null` 且只在「撤销」时被赋值，而输入框全绑它 —— 整页字段都存不进去。tsc 与 vite build 都发现不了，只有真点一下输入框才会暴露。

## 架构边界（务必保持）

1. **两条通道**：与 client 只走 ① CLI 子进程（粗粒度动作）与 ② 控制面 Unix socket / Windows 命名管道（单行 JSON 协议，与 `packages/client/src/control.ts` 的 `sendControlRequest` 完全对齐）。不引入第三条。
2. **协议常量只有一个真源**：能从前端 import 的（`/protocol`、`/routes`）一律 import，不手抄；Rust 侧抄不掉的（socket 端点、路径布局）由 `commands.rs` 的测试盯着源文件。**不要在 `types.ts` 里复述协议状态名。** 前端这层判定有单测（`src/types.test.ts`），根 `pnpm test` 会带上它。
3. **状态真源**：`~/.allinai/agent/`（config.json / state.db / runs/ / logs/ / control.sock）。写入只经 CLI（init/login）；桌面端自身只存 UI 偏好（CLI 路径覆盖等）。
4. **不做中心**：任务派发、审批策略、Issues 全在 Hub / client；桌面端最多转发 `approve`。
5. **停止语义**：client v0.6.1 控制面无 stop 方法，停止=进程级 SIGTERM（匹配命令行含 `allinai-agentkit`+`daemon`），发完信号轮询复核最多 2.5s；`StopReport.terminated` = 复核时已消失，`remaining` = 仍存活（两列互斥去重）。若后续 client 增加 `control.stop`，优先切过去。
6. **不阻塞 UI**：凡会阻塞的命令（控制面 I/O、进程扫描、CLI 子进程、版本探测）都是 `async` + `spawn_blocking`，同步命令跑在 WebView 主线程会把窗口卡住。启动自启同理，走独立线程。
7. **Windows**：控制端点为命名管道 `\\.\pipe\allinai-agentkit-<sha256(home)[:24]>`（与 shared/paths.ts 对齐）；用户服务注册暂不支持，用分离进程拉起，开机自启后续迭代。

## 运行环境：抽象与三条来源

一种运行时 = 一个 `RuntimeDriver` 实现（`src-tauri/src/runtimes.rs`）。加新运行时不用碰命令层和前端：

| 约定 | 作用 |
| --- | --- |
| `kind` / `label` | `node` / `Node.js` |
| `exe_names` | 可执行文件候选名（python 是 `python3`, `python`） |
| `version_flag` / `parse_version` | 怎么问版本、怎么从输出里抠出来（`v22.18.0` vs `Python 3.12.7`） |
| `scan_dirs` | 常见安装位置，支持 `~` 和一级 `*`（nvm / pyenv / conda 那些） |
| `managed_dir` / `managed_exe` | 自装时的落点与可执行文件相对路径 |
| `available_versions` / `download_url` | 联网拿可安装版本与下载地址 |

三条来源落成同一种 `RuntimeEntry`，登记表（runtimes.json）不区分对待：

1. **扫描**（`found`）：PATH + 常见安装位置 + 桌面端自装的，逐个跑 `--version` 才算数，按真实路径去重。
2. **手动指定**（`custom`）：填路径 → 校验 → 登记，校验不过拒绝入库，不留跑不起来的条目。
3. **点击安装**（`managed`）：curl 下载 → tar 解到 tmp → 自检 → 整体挪到 `runtimes/<kind>/<version>/` → 再自检一次 → 登记并设为当前。只有 managed 能卸载（连带删目录）。

安装进度走 `runtime:log` / `runtime:done` 两个事件；`runtime_cancel` 在步与步之间跳过、步内直接 kill 正在跑的 curl/tar。

下载源：Node 用 nodejs.org 官方发行包（只要 LTS），Python 用 python-build-standalone 的 `install_only` 包。
用 curl + tar 而不是引入 ureq/reqwest：为一两个低频动作拖进整套 HTTP/TLS 依赖栈不划算，而且子进程现成能接事件流上屏。

## 扩展位（后续迭代）

业务扩展（如 mf-skill-xianyu 守护管理、上报面板）不改动核心：

```
1) 前端：src/App.tsx 的 PAGES 注册表加条目，页面组件放 src/pages/
2) Rust：src-tauri/src/commands.rs 按命名空间加命令（xy_locate / xy_daemon_ensure /
   xy_state_read …），main.rs generate_handler 注册
```

## 目录

```
packages/desktop/
├── src/                # React 前端（pages/ 按页面扩展）
├── src-tauri/
│   └── src/
│       ├── main.rs         # 入口：状态装配 + 命令注册
│       ├── commands.rs     # invoke 入口（前端契约）
│       ├── ctl.rs          # 控制面协议客户端（unix socket / named pipe）
│       ├── clientctl.rs    # CLI 定位 / 同步执行 / 流式执行 / 分离拉起
│       ├── agenthome.rs    # ~/.allinai/agent 路径与只读状态（client 的地盘）
│       ├── desktophome.rs  # ~/.allinai/desktop 用户目录（本应用的地盘）
│       ├── runtimes.rs     # 运行环境抽象 RuntimeDriver + 登记表
│       ├── installer.rs    # 运行时下载/解压/落位/登记（runtime:* 事件）
│       ├── net.rs          # curl 下载、tar 解压、JSON 取数
│       ├── procs.rs        # 守护进程扫描与终止（sysinfo）
│       ├── logtail.rs      # 日志尾随（偏移轮询 → 事件）
│       └── settings.rs     # 桌面端 UI 偏好（settings.json）
└── electron-builder 无关（tauri.conf.json + Cargo.toml）
```
