export declare const PUBLISHABLE_SIDES: readonly ["hub", "client"];
export declare const sharedRoot: string;
export declare const workspaceRoot: string;

/** 参与指纹的文件（已排序、已排除测试文件）。 */
export declare function sharedFingerprintFiles(root?: string): string[];

/** shared 源码的内容指纹：sha256 前 16 位。 */
export declare function sharedFingerprint(root?: string): string;

/** 指纹是否变化；baseline 缺失（首次发布）算变化。 */
export declare function sharedChanged(
  baseline: string | null | undefined,
  current?: string,
): boolean;

/**
 * 这一轮允许发布哪些包。shared 变了就必须两包一起发，
 * 否则返回空数组（全部拦下）。
 */
export declare function allowedSides(input: {
  staged: Record<string, string | null>;
  published: Record<string, string | null>;
}): string[];

/** 拦截时给用户看的诊断；空串代表放行。 */
export declare function describePublishBlock(input: {
  staged: Record<string, string | null>;
  published: Record<string, string | null>;
}): string;

export declare function readDistFingerprint(distDir: string): string | null;
export declare function writeDistFingerprint(
  distDir: string,
  fingerprint: string,
  files: readonly unknown[],
): void;
