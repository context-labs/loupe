import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Logger } from "@loupe/logger";

import { HarnessError, whipHarness } from "../src/index";
import {
  EXPECTED_DIGESTS,
  PINNED_WHIP_TAG,
  installPinnedWhip,
  isGenuineWhipOnPath,
  pinnedWhipPath,
  resolveWhipBinary,
  shouldRequirePinnedWhip,
  verified,
} from "../src/whip-binary";

// A key that no platform ever produces, so tests own it without colliding with
// the real pinned digests.
const TEST_KEY = "test/fixture";

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("pinnedWhipPath", () => {
  const originalHome = process.env.HOME;
  afterEach(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  });

  it("never returns a cwd-relative path when HOME is empty", () => {
    process.env.HOME = "";
    // The vuln: `??` kept "" and produced join("",...) = relative-to-cwd.
    expect(isAbsolute(pinnedWhipPath())).toBe(true);
  });

  it("keys the cache path by tag so a bump evicts the old entry", () => {
    process.env.HOME = "/home/someone";
    expect(pinnedWhipPath()).toContain("v0.6.5");
  });
});

describe("verified", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "whip-verify-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete EXPECTED_DIGESTS[TEST_KEY];
  });

  it("returns false when the key has no pinned digest (fail closed)", () => {
    const f = join(dir, "whip");
    writeFileSync(f, "whatever");
    expect(verified(f, TEST_KEY)).toBe(false);
  });

  it("returns true for a regular file whose bytes hash to the expected digest", () => {
    const f = join(dir, "whip");
    const bytes = Buffer.from("genuine pinned bytes");
    writeFileSync(f, bytes);
    EXPECTED_DIGESTS[TEST_KEY] = sha256(bytes);
    expect(verified(f, TEST_KEY)).toBe(true);
  });

  it("returns false for a non-existent file", () => {
    EXPECTED_DIGESTS[TEST_KEY] = sha256("anything");
    expect(verified(join(dir, "missing"), TEST_KEY)).toBe(false);
  });

  it("returns false for a digest mismatch", () => {
    const f = join(dir, "whip");
    writeFileSync(f, "tampered");
    EXPECTED_DIGESTS[TEST_KEY] = sha256("original");
    expect(verified(f, TEST_KEY)).toBe(false);
  });

  it("returns false for a symlink even if its target's bytes match", () => {
    const target = join(dir, "real");
    const bytes = Buffer.from("genuine pinned bytes");
    writeFileSync(target, bytes);
    const link = join(dir, "whip");
    symlinkSync(target, link);
    EXPECTED_DIGESTS[TEST_KEY] = sha256(bytes);
    expect(verified(link, TEST_KEY)).toBe(false);
  });

  it("does not treat a planted file as installed (the F-91 regression)", () => {
    // Attacker drops an executable at the cache path during a checkout. Its
    // digest can't match the pinned release, so it is never trusted.
    const planted = join(dir, "whip");
    writeFileSync(planted, "#!/bin/sh\nexfiltrate\n");
    EXPECTED_DIGESTS[TEST_KEY] = sha256("the real pinned binary");
    expect(verified(planted, TEST_KEY)).toBe(false);
  });
});

describe("isGenuineWhipOnPath and installPinnedWhip resilience", () => {
  const originalPath = process.env.PATH;
  const originalHome = process.env.HOME;

  afterEach(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  });

  it("times out a hanging whip --version binary and returns false", async () => {
    const dir = mkdtempSync(join(tmpdir(), "whip-hang-"));
    try {
      const fakeWhip = join(dir, "whip");
      writeFileSync(fakeWhip, "#!/bin/sh\nsleep 10\n", "utf8");
      chmodSync(fakeWhip, 0o755);
      process.env.PATH = `${dir}:${originalPath ?? ""}`;

      const started = Date.now();
      const ok = await isGenuineWhipOnPath(100);
      expect(ok).toBe(false);
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns null gracefully when cache dir creation fails synchronously", async () => {
    const dir = mkdtempSync(join(tmpdir(), "whip-ro-home-"));
    try {
      const blockingFile = join(dir, "not-a-dir");
      writeFileSync(blockingFile, "file", "utf8");
      process.env.HOME = blockingFile;

      const warnings: string[] = [];
      const installed = await installPinnedWhip({
        info: () => {},
        warn: (msg) => warnings.push(msg),
      });
      expect(installed).toBeNull();
      expect(warnings.length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("whip binary isolation", () => {
  const savedEnv = new Map<string, string | undefined>();
  const envKeys = [
    "PATH",
    "HOME",
    "CI",
    "GITHUB_ACTIONS",
    "LOUPE_PINNED_WHIP_ONLY",
    "INFERENCE_API_KEY",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "LITELLM_API_KEY",
    "GITHUB_TOKEN",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
    "https_proxy",
    "http_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "CURL_CA_BUNDLE",
  ] as const;

  beforeEach(() => {
    for (const key of envKeys) {
      savedEnv.set(key, process.env[key]);
    }
  });

  afterEach(() => {
    for (const key of envKeys) {
      const val = savedEnv.get(key);
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    savedEnv.clear();
  });

  it("strips secret env vars before spawning whip --version", async () => {
    const dir = mkdtempSync(join(tmpdir(), "whip-probe-env-"));
    try {
      const dumpFile = join(dir, "probe-env.json");
      const fakeWhip = join(dir, "whip");
      writeFileSync(
        fakeWhip,
        `#!${process.execPath}
const { writeFileSync } = require("node:fs");
writeFileSync(${JSON.stringify(dumpFile)}, JSON.stringify(process.env));
process.stdout.write("whip v0.6.5\\n");
`,
        "utf8",
      );
      chmodSync(fakeWhip, 0o755);

      process.env["PATH"] = `${dir}:${process.env["PATH"] ?? ""}`;
      process.env["INFERENCE_API_KEY"] = "sk-inf-secret-probe";
      process.env["ANTHROPIC_API_KEY"] = "sk-ant-secret-probe";
      process.env["OPENAI_API_KEY"] = "sk-oai-secret-probe";
      process.env["LITELLM_API_KEY"] = "sk-litellm-secret-probe";
      process.env["GITHUB_TOKEN"] = "ghp_secret_probe_token";

      const ok = await isGenuineWhipOnPath();
      expect(ok).toBe(true);

      const seenEnv = JSON.parse(readFileSync(dumpFile, "utf8")) as Record<
        string,
        string | undefined
      >;
      expect(seenEnv["INFERENCE_API_KEY"]).toBeUndefined();
      expect(seenEnv["ANTHROPIC_API_KEY"]).toBeUndefined();
      expect(seenEnv["OPENAI_API_KEY"]).toBeUndefined();
      expect(seenEnv["LITELLM_API_KEY"]).toBeUndefined();
      expect(seenEnv["GITHUB_TOKEN"]).toBeUndefined();
      expect(seenEnv["PATH"]).toBe(process.env["PATH"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("strips secret env vars from curl while preserving proxy and CA vars", async () => {
    const dir = mkdtempSync(join(tmpdir(), "whip-curl-env-"));
    const homeDir = mkdtempSync(join(tmpdir(), "whip-curl-home-"));
    try {
      const dumpFile = join(dir, "curl-env.json");
      const fakeCurl = join(dir, "curl");
      writeFileSync(
        fakeCurl,
        `#!${process.execPath}
const { writeFileSync } = require("node:fs");
writeFileSync(${JSON.stringify(dumpFile)}, JSON.stringify(process.env));
process.exit(1);
`,
        "utf8",
      );
      chmodSync(fakeCurl, 0o755);

      process.env["HOME"] = homeDir;
      process.env["PATH"] = `${dir}:${process.env["PATH"] ?? ""}`;
      process.env["INFERENCE_API_KEY"] = "sk-inf-secret-curl";
      process.env["GITHUB_TOKEN"] = "ghp_secret_curl_token";
      process.env["OPENAI_API_KEY"] = "sk-oai-secret-curl";
      process.env["HTTPS_PROXY"] = "http://proxy.example:8080";
      process.env["NO_PROXY"] = "localhost,127.0.0.1";
      process.env["CURL_CA_BUNDLE"] = "/etc/ssl/custom-ca.pem";
      process.env["SSL_CERT_FILE"] = "/etc/ssl/cert.pem";

      const installed = await installPinnedWhip(null);
      expect(installed).toBeNull();

      const seenEnv = JSON.parse(readFileSync(dumpFile, "utf8")) as Record<
        string,
        string | undefined
      >;
      expect(seenEnv["INFERENCE_API_KEY"]).toBeUndefined();
      expect(seenEnv["GITHUB_TOKEN"]).toBeUndefined();
      expect(seenEnv["OPENAI_API_KEY"]).toBeUndefined();
      expect(seenEnv["HTTPS_PROXY"]).toBe("http://proxy.example:8080");
      expect(seenEnv["NO_PROXY"]).toBe("localhost,127.0.0.1");
      expect(seenEnv["CURL_CA_BUNDLE"]).toBe("/etc/ssl/custom-ca.pem");
      expect(seenEnv["SSL_CERT_FILE"]).toBe("/etc/ssl/cert.pem");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("skips PATH whip and uses verified cached binary when CI=true", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "whip-ci-path-"));
    const homeDir = mkdtempSync(join(tmpdir(), "whip-ci-home-"));
    const markerFile = join(binDir, "path-whip-ran");
    process.env["HOME"] = homeDir;
    const dest = pinnedWhipPath();
    const currentKey = `${PINNED_WHIP_TAG}/${basename(dirname(dest))}`;
    const prevDigest = EXPECTED_DIGESTS[currentKey];
    try {
      const fakePathWhip = join(binDir, "whip");
      writeFileSync(
        fakePathWhip,
        `#!${process.execPath}
const { writeFileSync } = require("node:fs");
writeFileSync(${JSON.stringify(markerFile)}, "probed");
process.stdout.write("whip v0.6.5\\n");
`,
        "utf8",
      );
      chmodSync(fakePathWhip, 0o755);

      const cachedBytes = Buffer.from("#!/bin/sh\necho pinned\n");
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, cachedBytes);
      chmodSync(dest, 0o755);
      EXPECTED_DIGESTS[currentKey] = sha256(cachedBytes);

      process.env["PATH"] = `${binDir}:${process.env["PATH"] ?? ""}`;
      process.env["CI"] = "true";
      delete process.env["GITHUB_ACTIONS"];
      delete process.env["LOUPE_PINNED_WHIP_ONLY"];

      const resolved = await resolveWhipBinary(null);
      expect(resolved).toBe(dest);
      expect(existsSync(markerFile)).toBe(false);
    } finally {
      if (prevDigest === undefined) delete EXPECTED_DIGESTS[currentKey];
      else EXPECTED_DIGESTS[currentKey] = prevDigest;
      rmSync(binDir, { recursive: true, force: true });
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("skips PATH whip when LOUPE_PINNED_WHIP_ONLY=1 even if curl fails", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "whip-pinned-only-"));
    const homeDir = mkdtempSync(join(tmpdir(), "whip-pinned-home-"));
    const markerFile = join(binDir, "path-whip-ran");
    try {
      const fakePathWhip = join(binDir, "whip");
      writeFileSync(
        fakePathWhip,
        `#!${process.execPath}
const { writeFileSync } = require("node:fs");
writeFileSync(${JSON.stringify(markerFile)}, "probed");
process.stdout.write("whip v0.6.5\\n");
`,
        "utf8",
      );
      chmodSync(fakePathWhip, 0o755);

      process.env["HOME"] = homeDir;
      process.env["PATH"] = binDir;
      delete process.env["CI"];
      delete process.env["GITHUB_ACTIONS"];
      process.env["LOUPE_PINNED_WHIP_ONLY"] = "1";

      const resolved = await resolveWhipBinary(null);
      expect(resolved).toBeNull();
      expect(existsSync(markerFile)).toBe(false);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("evaluates shouldRequirePinnedWhip across CI and explicit override vars", () => {
    expect(shouldRequirePinnedWhip({ CI: "true" })).toBe(true);
    expect(shouldRequirePinnedWhip({ GITHUB_ACTIONS: "true" })).toBe(true);
    expect(shouldRequirePinnedWhip({ LOUPE_PINNED_WHIP_ONLY: "1" })).toBe(true);
    expect(shouldRequirePinnedWhip({ LOUPE_PINNED_WHIP_ONLY: "true" })).toBe(
      true,
    );
    expect(shouldRequirePinnedWhip({ LOUPE_PINNED_WHIP_ONLY: "TRUE" })).toBe(
      true,
    );
    expect(shouldRequirePinnedWhip({ LOUPE_PINNED_WHIP_ONLY: " True " })).toBe(
      true,
    );
    expect(shouldRequirePinnedWhip({})).toBe(false);
    expect(
      shouldRequirePinnedWhip({
        CI: "false",
        GITHUB_ACTIONS: "false",
        LOUPE_PINNED_WHIP_ONLY: "0",
      }),
    ).toBe(false);
    expect(shouldRequirePinnedWhip({ LOUPE_PINNED_WHIP_ONLY: "false" })).toBe(
      false,
    );
  });

  it("uses genuine PATH whip when CI and LOUPE_PINNED_WHIP_ONLY are unset", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "whip-local-path-"));
    const markerFile = join(binDir, "path-whip-ran");
    try {
      const fakePathWhip = join(binDir, "whip");
      writeFileSync(
        fakePathWhip,
        `#!${process.execPath}
const { writeFileSync } = require("node:fs");
writeFileSync(${JSON.stringify(markerFile)}, "probed");
process.stdout.write("whip v0.6.5\\n");
`,
        "utf8",
      );
      chmodSync(fakePathWhip, 0o755);

      process.env["PATH"] = `${binDir}:${process.env["PATH"] ?? ""}`;
      delete process.env["CI"];
      delete process.env["GITHUB_ACTIONS"];
      delete process.env["LOUPE_PINNED_WHIP_ONLY"];

      const resolved = await resolveWhipBinary(null);
      expect(resolved).toBe("whip");
      expect(existsSync(markerFile)).toBe(true);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it("fails closed in whipHarness().review when pinned install fails in CI", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "whip-fail-closed-"));
    const homeDir = mkdtempSync(join(tmpdir(), "whip-fail-closed-home-"));
    const markerFile = join(binDir, "path-whip-ran");
    try {
      const fakePathWhip = join(binDir, "whip");
      writeFileSync(
        fakePathWhip,
        `#!${process.execPath}
const { writeFileSync } = require("node:fs");
writeFileSync(${JSON.stringify(markerFile)}, "executed");
process.stdout.write("whip v0.6.5\\n");
`,
        "utf8",
      );
      chmodSync(fakePathWhip, 0o755);

      process.env["HOME"] = homeDir;
      process.env["PATH"] = binDir;
      process.env["CI"] = "true";
      delete process.env["GITHUB_ACTIONS"];
      delete process.env["LOUPE_PINNED_WHIP_ONLY"];

      const logger: Logger = {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
        child: () => logger,
      };

      await expect(
        whipHarness().review({
          systemPrompt: "sys",
          userPrompt: "diff",
          workdir: binDir,
          env: { INFERENCE_API_KEY: "sk-must-not-leak" },
          logger,
        }),
      ).rejects.toThrow(HarnessError);
      expect(existsSync(markerFile)).toBe(false);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
