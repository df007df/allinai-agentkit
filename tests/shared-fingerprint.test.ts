import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  allowedSides,
  describePublishBlock,
  readDistFingerprint,
  sharedChanged,
  sharedFingerprint,
  sharedFingerprintFiles,
  writeDistFingerprint,
} from "../scripts/shared-fingerprint.mjs";

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "agentkit-fingerprint-"));
  return {
    root,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("fingerprint covers shared source and ignores test files", () => {
  const { root, cleanup } = fixture();
  try {
    mkdirSync(path.join(root, "protocol"), { recursive: true });
    writeFileSync(path.join(root, "routes.ts"), "export const A = 1;\n");
    writeFileSync(path.join(root, "protocol", "types.ts"), "export type B = 2;\n");
    writeFileSync(path.join(root, "routes.test.ts"), "throw new Error('assertions only');\n");

    const files = sharedFingerprintFiles(root).map((file) => path.relative(root, file));
    assert.deepEqual(files, ["protocol/types.ts", "routes.ts"]);

    const before = sharedFingerprint(root);
    // 只改测试不该让指纹变 —— 否则改个断言就得发版。
    writeFileSync(path.join(root, "routes.test.ts"), "throw new Error('changed');\n");
    assert.equal(sharedFingerprint(root), before);
    // 改真实源码必须变。
    writeFileSync(path.join(root, "routes.ts"), "export const A = 2;\n");
    assert.notEqual(sharedFingerprint(root), before);
  } finally {
    cleanup();
  }
});

test("fingerprint is stable across calls and independent of write order", () => {
  const { root, cleanup } = fixture();
  try {
    mkdirSync(path.join(root, "protocol"), { recursive: true });
    writeFileSync(path.join(root, "b.ts"), "b\n");
    writeFileSync(path.join(root, "a.ts"), "a\n");
    writeFileSync(path.join(root, "protocol", "c.ts"), "c\n");
    const first = sharedFingerprint(root);
    assert.equal(sharedFingerprint(root), first);
    // 内容与路径都没变，只是枚举顺序不同。
    writeFileSync(path.join(root, "b.ts"), "b\n");
    assert.equal(sharedFingerprint(root), first);
  } finally {
    cleanup();
  }
});

test("renaming a shared file counts as a protocol change", () => {
  const { root, cleanup } = fixture();
  try {
    writeFileSync(path.join(root, "routes.ts"), "same\n");
    const before = sharedFingerprint(root);
    rmSync(path.join(root, "routes.ts"));
    writeFileSync(path.join(root, "paths.ts"), "same\n");
    assert.notEqual(sharedFingerprint(root), before);
  } finally {
    cleanup();
  }
});

test("sharedChanged treats a missing baseline as changed", () => {
  assert.equal(sharedChanged(null, "abc"), true);
  assert.equal(sharedChanged("abc", "abc"), false);
  assert.equal(sharedChanged("abc", "def"), true);
});

test("an unchanged shared allows publishing either package alone", () => {
  const same = { hub: "aaa", client: "aaa" };
  assert.deepEqual(allowedSides({ staged: same, published: same }), ["hub", "client"]);
});

test("a changed shared requires publishing both packages together", () => {
  // 只发了 client：hub 停在旧协议 —— 必须拦住。
  const blocked = allowedSides({
    staged: { hub: "new", client: "new" },
    published: { hub: "old", client: "old" },
  });
  assert.deepEqual(blocked, ["hub", "client"]);
});

test("a partially rebuilt tree publishes nothing at all", () => {
  // hub 用新 shared 编了，client 还是旧的：这批产物本身就不能发。
  const permitted = allowedSides({
    staged: { hub: "new", client: "old" },
    published: { hub: "old", client: "old" },
  });
  assert.deepEqual(permitted, []);
  const reason = describePublishBlock({
    staged: { hub: "new", client: "old" },
    published: { hub: "old", client: "old" },
  });
  assert.match(reason, /必须同时发布/);
  // 诊断信息要能指认出是哪个包对不上。
  assert.match(reason, /hub\s+staged=new\s+published=old/);
  assert.match(reason, /client\s+staged=old\s+published=old/);
});

test("a registry left inconsistent by an earlier release forces a repair release", () => {
  // 上一次只发了一个包：registry 上 hub=old、client=new。这次必须两包一起修。
  const permitted = allowedSides({
    staged: { hub: "new", client: "new" },
    published: { hub: "old", client: "new" },
  });
  assert.deepEqual(permitted, ["hub", "client"]);
});

test("an absent previous version counts as an unknown baseline, not a mismatch", () => {
  // 首次发布：两包都没发过，不该因为「查不到指纹」而卡住。
  const permitted = allowedSides({
    staged: { hub: "aaa", client: "aaa" },
    published: { hub: null, client: null },
  });
  assert.deepEqual(permitted, ["hub", "client"]);
});

test("the fingerprint survives a round trip through dist", () => {
  const { root, cleanup } = fixture();
  try {
    const dist = path.join(root, "dist");
    mkdirSync(dist, { recursive: true });
    assert.equal(readDistFingerprint(dist), null);
    writeDistFingerprint(dist, "abc123", [1, 2, 3]);
    assert.equal(readDistFingerprint(dist), "abc123");
  } finally {
    cleanup();
  }
});

test("writing a fingerprint into a missing dist is a no-op, not a crash", () => {
  const { root, cleanup } = fixture();
  try {
    writeDistFingerprint(path.join(root, "nope"), "abc", [1]);
    assert.equal(readDistFingerprint(path.join(root, "nope")), null);
  } finally {
    cleanup();
  }
});

test("the real shared tree has a fingerprint and contains route constants", () => {
  const fingerprint = sharedFingerprint();
  assert.match(fingerprint, /^[0-9a-f]{16}$/);
  const files = sharedFingerprintFiles().map((file) => path.relative(process.cwd(), file));
  assert.ok(files.includes(path.join("packages", "shared", "src", "routes.ts")));
  assert.ok(files.includes(path.join("packages", "shared", "src", "protocol", "types.ts")));
});
