# @allin-ai/agentkit-console

AgentKit 控制台 UI。**Hub 的 web 控制台与桌面端（`agentkit-client-desktop`）共用这一份组件、同一套交互。**

```
packages/console/     ← 本包：React 控制台（浏览器安全）
packages/hub/         ← Hub 进程 + web 页面（Node 侧）
packages/desktop/     ← Tauri 桌面端
```

## 为什么独立成包

控制台 UI 天然被两处消费，而它对 Hub 服务端**没有运行时依赖**——构建产物里只有 `react` 加三个内部文件。原来它住在 `hub/src/console-ui/`，导致桌面端为了拿几个组件要装整个 Hub。拆开后：

- desktop 声明的依赖就是它真正用到的东西
- Hub 迭代（协议、存储）不会牵动 UI 的依赖树
- 「这个包只依赖 react」这件事写进了 `package.json`，而不是靠「反正都是 type import」的运气

## 消费方式

```tsx
import { ConsoleApp, type ConsoleSection } from '@allin-ai/agentkit-console';
import '@allin-ai/agentkit-console/styles.css';

<ConsoleApp section="plugins" baseUrl="http://127.0.0.1:4317" />
```

**`baseUrl` 是唯一需要区分的地方**：不传就是相对路径（web 端与 Hub 同源）；桌面端在 `tauri://` 源上，必须给 Hub 的绝对地址，否则 SSE 与写接口都会被浏览器拦掉。

可单独取用的组件：`ConsoleApp`、`AuthorizeCard`、`PluginPanel`、`RunForm`、`ExecutionList`、`ExecutionDetail`、`ApprovalList`、`ExecutionApprovalList`、`IssuesPanel`、`useAgentEvents`、`connectAgentEvents`。

## 边界（务必保持）

**本包只放浏览器安全的东西。** 运行时依赖只有 `react` 与 `@allin-ai/agentkit-client`（只取 `/protocol` 与 `/routes` 两个子路径，它们的传递依赖为空）。

以下**不属于**本包，留在 hub：

| 留在 hub | 原因 |
| --- | --- |
| `issues/store.ts`、`issues/api.ts`、`issues/run-dispatch.ts` | Node 服务端：SQLite、HTTP 路由 |
| `hub/`、`console/` 服务端 | Hub 核心与路由 |
| `issues/mention.ts`、`issues/types.ts` 的**服务端用法** | 本包带了一份纯类型/纯函数副本给 UI 用；hub 侧仍用自己那份 |

### 观察帧类型为什么在本包里

`HubObservation`、`ConsoleSnapshot`、`CONSOLE_EVENT_BUFFER_LIMIT` 原本在 `hub/src/console/`。它们**语义上属于「Hub 观察协议」**（Hub 的输出、UI 的输入契约），不是服务端实现细节。放本包的理由：

- UI 要读它们，浏览器包不该 import 服务端模块
- 缓冲区上限是 UI 关心的展示约束，服务端构造 state 时读同一个值，两边不会不一致

hub 侧从 `@allin-ai/agentkit-console/observations` 反向 import 并 re-export，**单一真源，不会漂移**。

## 版本策略

当前跟随 workspace 版本（`0.6.1`），与 hub/client 同步发版。原因见 `scripts/build.mjs` 的版本强校验。

若将来要独立发版，需要改三处：`build.mjs` 的 `BUILD_ORDER` 与版本断言、`publish-stage.mjs` 的 tag 校验、`shared-fingerprint.mjs` 的 `PUBLISHABLE_SIDES`（console 不编译 shared 源码，不参与那个闸门）。

## 开发

```bash
pnpm --filter @allin-ai/agentkit-console build   # tsc -p tsconfig.build.json
```

单测跟随根脚本：`pnpm test`（glob `packages/*/src/**/*.test.ts` 自动带上本包）。
