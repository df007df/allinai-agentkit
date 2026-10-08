import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  PUBLISHABLE_SIDES,
  allowedSides,
  describePublishBlock,
  readDistFingerprint,
  sharedFingerprint,
} from "./shared-fingerprint.mjs";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const stageDir = path.join(packageRoot, ".publish-stage");

/**
 * npm publish packs the manifest it loaded before running lifecycle hooks, so
 * rewriting package.json in prepack ships the development manifest to the
 * registry. Publishing a staging directory whose on-disk manifest is already
 * the public one is the only layout npm cannot get wrong.
 *
 * `sharedFingerprint` 一并写进去：它是「这次发布的协议层是哪个版本」的凭据，
 * 下一次发版时靠它判断该不该两包一起发。
 */
export function transformManifest(manifest, fingerprint) {
  const publishConfig = manifest.publishConfig;
  if (!publishConfig?.exports || !publishConfig.main || !publishConfig.types) {
    throw new Error(
      "publishConfig must declare main, types, and exports for the published artifact.",
    );
  }

  const staged = {
    ...manifest,
    main: publishConfig.main,
    types: publishConfig.types,
    exports: publishConfig.exports,
  };
  if (fingerprint) staged.sharedFingerprint = fingerprint;
  delete staged.scripts;
  delete staged.files;
  delete staged.devDependencies;
  if (publishConfig.access) {
    staged.publishConfig = { access: publishConfig.access };
  } else {
    delete staged.publishConfig;
  }
  return staged;
}

function runBuild() {
  const result = spawnSync(
    process.execPath,
    [path.join(packageRoot, "scripts", "build.mjs")],
    {
      stdio: "inherit",
    },
  );
  if (result.error || result.status !== 0) {
    throw new Error("build failed; run `pnpm build` for details");
  }
}

function stage() {
  runBuild();
  rmSync(stageDir, { recursive: true, force: true });
  const fingerprint = sharedFingerprint();
  for (const side of PUBLISHABLE_SIDES) {
    const sourceRoot = path.join(packageRoot, "packages", side);
    const destination = path.join(stageDir, side);
    const manifest = JSON.parse(readFileSync(path.join(sourceRoot, "package.json"), "utf8"));
    mkdirSync(destination, { recursive: true });
    for (const entry of ["dist", "bin", "README.md", "CHANGELOG.md", "LICENSE"]) {
      const source = path.join(["README.md", "CHANGELOG.md", "LICENSE"].includes(entry) ? packageRoot : sourceRoot, entry);
      if (!existsSync(source)) throw new Error(`Missing publish input: ${source}`);
      cpSync(source, path.join(destination, entry), { recursive: true });
    }
    writeFileSync(
      path.join(destination, "package.json"),
      `${JSON.stringify(transformManifest(manifest, fingerprint), null, 2)}\n`,
      "utf8",
    );
    console.log(`Staged ${manifest.name}@${manifest.version} at ${destination} (shared ${fingerprint})`);
  }
  // 两包都暂存完再核对一次指纹：build 各自跑，中途改 shared 就会不一致。
  const staged = Object.fromEntries(
    PUBLISHABLE_SIDES.map((side) => [side, readDistFingerprint(path.join(stageDir, side, "dist"))]),
  );
  for (const side of PUBLISHABLE_SIDES) {
    if (staged[side] !== fingerprint) {
      throw new Error(
        `Staged ${side} carries shared ${staged[side] ?? "(none)"} but the tree is ${fingerprint}; rebuild.`,
      );
    }
  }
}

function publish(extraArgs) {
  stage();
  publishStaged(extraArgs);
}

export function publicationAction(result, gitHead) {
  if (result.error) throw result.error;
  let manifest;
  try { manifest = JSON.parse(result.stdout); }
  catch { throw new Error("Registry lookup failed: invalid npm response"); }
  if (result.status === 0) {
    if (manifest.gitHead === gitHead) return "skip";
    throw new Error("This version already exists from a different or unknown commit; choose a new version.");
  }
  if (manifest.error?.code === "E404") return "publish";
  throw new Error(`Registry lookup failed: ${manifest.error?.code ?? result.status}`);
}

function publishStaged(extraArgs) {
  const git = (args) => {
    const result = spawnSync("git", args, { cwd: packageRoot, encoding: "utf8" });
    if (result.error || result.status !== 0) throw new Error(`git ${args.join(" ")} failed`);
    return result.stdout.trim();
  };
  if (git(["status", "--porcelain", "--untracked-files=no"])) {
    throw new Error("Commit tracked changes before publishing.");
  }
  const gitHead = git(["rev-parse", "HEAD"]);
  const version = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8")).version;
  if (process.env.GITHUB_REF_TYPE === "tag" && process.env.GITHUB_REF_NAME !== `v${version}`) {
    throw new Error(`Release tag must be v${version}`);
  }
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const lookup = new Map();
  for (const side of PUBLISHABLE_SIDES) {
    lookup.set(side, registryState(npm, side, version, gitHead));
  }
  assertSharedConsistency(npm, version, lookup);
  for (const side of PUBLISHABLE_SIDES) {
    const { action } = lookup.get(side);
    if (action === "skip") {
      console.log(`Already published @allin-ai/agentkit-${side}@${version} from ${gitHead}; skipping.`);
      continue;
    }
    const directory = path.join(stageDir, side);
    const manifestPath = path.join(directory, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (manifest.name !== `@allin-ai/agentkit-${side}` || manifest.version !== version) {
      throw new Error(`Staged ${side} does not match the release; stage and verify again.`);
    }
    writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, gitHead }, null, 2)}\n`);
    const result = spawnSync(npm, ["publish", directory, ...extraArgs], { cwd: packageRoot, stdio: "inherit" });
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
}

/**
 * 查一个包在 registry 上的现状：这一版是否已存在，以及已发布版本的 shared 指纹。
 *
 * 指纹取自该版本 package.json 的 `sharedFingerprint` 字段 —— 每次发布都会写进去。
 */
function registryState(npm, side, version, gitHead) {
  const name = `@allin-ai/agentkit-${side}`;
  const spec = `${name}@${version}`;
  const result = spawnSync(npm, ["view", spec, "--json"], { cwd: packageRoot, encoding: "utf8" });
  if (result.status === 0) {
    let manifest;
    try { manifest = JSON.parse(result.stdout); }
    catch { throw new Error("Registry lookup failed: invalid npm response"); }
    if (manifest.gitHead === gitHead) {
      return { action: "skip", fingerprint: manifest.sharedFingerprint ?? null };
    }
    throw new Error("This version already exists from a different or unknown commit; choose a new version.");
  }
  let manifest;
  try { manifest = JSON.parse(result.stdout); }
  catch { throw new Error("Registry lookup failed: invalid npm response"); }
  if (manifest.error?.code === "E404") {
    return { action: "publish", fingerprint: null };
  }
  throw new Error(`Registry lookup failed: ${manifest.error?.code ?? result.status}`);
}

/**
 * 发布前的协议一致性闸门。
 *
 * client 与 hub 都把 packages/shared/src 编译进各自的 dist。只发布其中一个的话，
 * registry 上会出现「新版 client 配旧版 hub」，协议常量对不上，且要等到运行时才暴露。
 * 这里在真正 npm publish 之前拦住。
 */
function assertSharedConsistency(npm, version, lookup) {
  const staged = {};
  const published = {};
  for (const side of PUBLISHABLE_SIDES) {
    const fromDist = readDistFingerprint(path.join(stageDir, side, "dist"));
    if (!fromDist) {
      throw new Error(`Staged ${side} has no shared fingerprint; run \`pnpm publish:stage\` again.`);
    }
    staged[side] = fromDist;
    published[side] = lookup.get(side).fingerprint;
  }
  const current = sharedFingerprint();
  for (const side of PUBLISHABLE_SIDES) {
    if (staged[side] !== current) {
      throw new Error(
        `Staged ${side} was built from shared ${staged[side]} but the tree is now ${current}; rebuild before publishing.`,
      );
    }
  }
  const permitted = allowedSides({ staged, published });
  if (permitted.length === PUBLISHABLE_SIDES.length) return;
  const reason = describePublishBlock({ staged, published });
  throw new Error(`${reason}\n  (release ${version}, npm ${npm})`);
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const [command, ...extraArgs] = process.argv.slice(2);

if (invokedDirectly) {
  if (command === "stage") {
    stage();
  } else if (command === "publish") {
    publish(extraArgs);
  } else if (command === "publish-staged") {
    publishStaged(extraArgs);
  } else {
    console.error(
      "Usage: node scripts/publish-stage.mjs <stage|publish|publish-staged> [npm publish flags]",
    );
    process.exit(1);
  }
}
