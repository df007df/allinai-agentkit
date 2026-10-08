import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
export const workspaceRoot = path.resolve(scriptDir, "..");
export const sharedRoot = path.join(workspaceRoot, "packages", "shared", "src");

/** 两个可发布包。它们的协议层都从 packages/shared/src 复制，缺一不可。 */
export const PUBLISHABLE_SIDES = ["hub", "client"];

/**
 * 列出参与指纹的文件。
 *
 * 排序是为了让指纹只跟内容有关、不跟文件系统枚举顺序有关；测试文件排除在外
 * —— 改一个断言不该逼着发版。
 */
export function sharedFingerprintFiles(root = sharedRoot) {
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && !/\.test\.[cm]?[jt]sx?$/.test(entry.name)) {
        found.push(full);
      }
    }
  };
  walk(root);
  return found.sort();
}

/**
 * shared 源码的内容指纹。
 *
 * client 与 hub 都把 packages/shared/src 编译进自己的 dist，两边跑的是同一份
 * 协议常量。指纹相同 = 两包协议一致；指纹不同 = 有人只改了一边。
 */
export function sharedFingerprint(root = sharedRoot) {
  const hash = createHash("sha256");
  for (const file of sharedFingerprintFiles(root)) {
    // 相对路径进哈希：单纯重命名也是一次协议变更。
    hash.update(path.relative(root, file).split(path.sep).join("/"));
    hash.update("\0");
    hash.update(readFileSync(file));
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

/** 指纹变了吗？用于「shared 改了但没打算发版」的判断。 */
export function sharedChanged(baseline, current = sharedFingerprint()) {
  if (!baseline) return true;
  return baseline !== current;
}

/**
 * 决定这一轮允许发布哪些包。
 *
 * 核心约束：shared 变了就必须两包一起发。只发一个的话，registry 上会出现
 * 「新版 client + 旧版 hub」或反过来的组合，两边协议常量对不上，运行时才炸。
 *
 * - 两包指纹一致（都没变）→ 允许按需发布任意子集（补丁场景正常存在）。
 * - 指纹不一致 → 要么两包都发，要么两包都不发。
 */
export function allowedSides({ staged, published }) {
  const sides = PUBLISHABLE_SIDES;
  const stagedFingerprints = sides.map((side) => staged[side]);
  const publishedFingerprints = sides.map((side) => published[side]);

  const stagedConsistent = stagedFingerprints.every((value) => value === stagedFingerprints[0]);
  const publishedConsistent = publishedFingerprints.every(
    (value) => value === publishedFingerprints[0],
  );

  // registry 上已经不一致了：这是上一次发版留下的烂摊子，必须两包一起修。
  if (!publishedConsistent) return sides;

  const sharedMoved =
    stagedFingerprints.some((value) => value !== publishedFingerprints[0]) ||
    stagedFingerprints[0] !== publishedFingerprints[0];

  if (!sharedMoved) return sides;
  return stagedConsistent ? sides : [];
}

/** 给 human 看的诊断信息；空串代表放行。 */
export function describePublishBlock({ staged, published }) {
  const blocked = allowedSides({ staged, published });
  if (blocked.length > 0) return "";
  const stagedList = PUBLISHABLE_SIDES.map(
    (side) => `  ${side.padEnd(6)} staged=${staged[side] ?? "(none)"}  published=${published[side] ?? "(none)"}`,
  ).join("\n");
  return [
    "packages/shared/src 变更后必须同时发布 agentkit-hub 与 agentkit-client。",
    "两个包各自把 shared 编译进自己的 dist，只发一个会让 registry 上的协议常量不一致。",
    "当前暂存与已发布：",
    stagedList,
    "处理方式：把另一个包的版本号一起提升到 workspace 版本，重新 `pnpm publish:stage`。",
  ].join("\n");
}

/** dist 里落一份指纹，供发布脚本与事后排查读取。 */
export function readDistFingerprint(distDir) {
  try {
    const text = readFileSync(path.join(distDir, "shared-fingerprint.json"), "utf8");
    const parsed = JSON.parse(text);
    return typeof parsed.fingerprint === "string" ? parsed.fingerprint : null;
  } catch {
    return null;
  }
}

export function writeDistFingerprint(distDir, fingerprint, files) {
  // dist 由 build 脚本整体重建，目录不存在说明构建没成功，不该写。
  if (!existsSync(distDir)) return;
  const body = `${JSON.stringify({ fingerprint, files: files.length }, null, 2)}\n`;
  writeFileSync(path.join(distDir, "shared-fingerprint.json"), body, "utf8");
}
