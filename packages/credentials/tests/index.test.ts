import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  dotenvProvider,
  envProvider,
  infisicalProvider,
  resolveCredentials,
  type CredentialProvider,
} from "../src/index";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("envProvider", () => {
  const original = process.env.TEST_CRED_ENV_KEY;
  afterEach(() => {
    if (original === undefined) delete process.env.TEST_CRED_ENV_KEY;
    else process.env.TEST_CRED_ENV_KEY = original;
  });

  it("returns non-empty env values and treats empty string as missing", async () => {
    const provider = envProvider();
    process.env.TEST_CRED_ENV_KEY = "";
    expect(await provider.get("TEST_CRED_ENV_KEY")).toBeUndefined();

    process.env.TEST_CRED_ENV_KEY = "secret-value-123";
    expect(await provider.get("TEST_CRED_ENV_KEY")).toBe("secret-value-123");
  });
});

describe("dotenvProvider", () => {
  it("parses standard and export-prefixed entries, strips quotes, treats empty as missing, and avoids prototype keys", async () => {
    const dir = makeTempDir("loupe-creds-dotenv-");
    const envPath = join(dir, ".env");
    writeFileSync(
      envPath,
      [
        "# comment line",
        "PLAIN_KEY=plain-val",
        'export EXPORTED_KEY="quoted-val"',
        "export\tTAB_KEY='single-val'",
        "EMPTY_KEY=",
        'EMPTY_QUOTED=""',
        "OVERRIDDEN_KEY=first",
        "OVERRIDDEN_KEY=",
        "__proto__=polluted",
      ].join("\n") + "\n",
      "utf8",
    );

    const provider = dotenvProvider(envPath);
    expect(await provider.get("PLAIN_KEY")).toBe("plain-val");
    expect(await provider.get("EXPORTED_KEY")).toBe("quoted-val");
    expect(await provider.get("TAB_KEY")).toBe("single-val");
    expect(await provider.get("EMPTY_KEY")).toBeUndefined();
    expect(await provider.get("EMPTY_QUOTED")).toBeUndefined();
    expect(await provider.get("OVERRIDDEN_KEY")).toBeUndefined();
    expect(await provider.get("toString")).toBeUndefined();
    expect(await provider.get("constructor")).toBeUndefined();
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });
});

describe("infisicalProvider", () => {
  const originalPath = process.env.PATH;
  afterEach(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  });

  it("validates key names, passes -- separator after flags, and short-circuits on ENOENT", async () => {
    const binDir = makeTempDir("loupe-creds-infisical-");
    const logFile = join(binDir, "calls.log");
    const fakeInfisical = join(binDir, "infisical");
    writeFileSync(
      fakeInfisical,
      `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");
process.stdout.write("val-from-infisical\\n");
`,
      "utf8",
    );
    chmodSync(fakeInfisical, 0o755);

    process.env.PATH = `${binDir}:${originalPath ?? ""}`;
    const provider = infisicalProvider({ env: "prod", projectId: "proj-1" });

    // Invalid key names must be rejected without spawning infisical.
    expect(await provider.get("--env=evil")).toBeUndefined();
    expect(await provider.get("BAD KEY")).toBeUndefined();
    expect(await provider.get("BAD-KEY")).toBeUndefined();
    expect(await provider.get("")).toBeUndefined();

    // Valid key passes flags before "--" and key after "--".
    expect(await provider.get("VALID_API_KEY_1")).toBe("val-from-infisical");
    const logged = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((line: string) => JSON.parse(line) as string[]);
    expect(logged).toEqual([
      [
        "secrets",
        "get",
        "--plain",
        "--env",
        "prod",
        "--projectId",
        "proj-1",
        "--",
        "VALID_API_KEY_1",
      ],
    ]);

    // ENOENT short-circuit: missing binary returns undefined and stays short-circuited
    // even if a binary later appears on PATH for the same provider instance.
    const emptyBinDir = makeTempDir("loupe-creds-empty-path-");
    process.env.PATH = emptyBinDir;
    const missingProvider = infisicalProvider();
    expect(await missingProvider.get("KEY_ONE")).toBeUndefined();

    process.env.PATH = `${binDir}:${originalPath ?? ""}`;
    expect(await missingProvider.get("KEY_TWO")).toBeUndefined();
  });
});

describe("resolveCredentials", () => {
  it("treats empty string returns as missing and falls through to later providers", async () => {
    const emptyFirst: CredentialProvider = {
      name: "empty",
      get: () => Promise.resolve(""),
    };
    const realSecond: CredentialProvider = {
      name: "real",
      get: (k) => Promise.resolve(k === "API_KEY" ? "sk-real-value" : ""),
    };

    const resolved = await resolveCredentials(
      ["API_KEY", "EMPTY_EVERYWHERE"],
      [emptyFirst, realSecond],
    );
    expect(resolved).toEqual({ API_KEY: "sk-real-value" });
  });
});
