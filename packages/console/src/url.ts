/**
 * 控制台接口的基址拼接。
 *
 * web 端按同源部署，不传基址 —— 原样返回相对路径，行为与以前完全一致。
 * 跑在别的源上的宿主（桌面端是 `tauri://`、Vite dev 是另一个端口）传 hub 的
 * 绝对地址（如 `http://127.0.0.1:4317`），SSE 与全部写接口都跟着走绝对地址。
 *
 * 单独成模块是为了让 issues 面板也能用，而不必反向依赖 components.tsx。
 */
export function consoleUrl(baseUrl: string | undefined, path: string): string {
  const base = (baseUrl ?? "").replace(/\/+$/, "");
  return base ? `${base}${path}` : path;
}
