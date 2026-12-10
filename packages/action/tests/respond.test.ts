import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  VERIFY_ENV_SAFELIST as CORE_VERIFY_ENV_SAFELIST,
  type ReviewResult,
} from "@loupe/core";

import type { ReviewerOutcome } from "../src/orchestrate";
import {
  VERIFY_ENV_SAFELIST,
  closureMessageIfPrNotOpen,
  gitAuthHeader,
  gitFetch,
  isSameRepoPull,
  redactGitAuth,
  renderReviewCompletion,
} from "../src/respond";

const diagnostics = {
  mode: "agentic" as const,
  verify: "skipped" as const,
  incremental: "full" as const,
  malformedDropped: { findings: 0, concerns: 0 },
  outOfScopeDropped: 0,
  profileDropped: 0,
  verifyDropped: 0,
  dismissedDropped: 0,
  crossReviewerDropped: 0,
  offDiff: 0,
  cappedDropped: 0,
  salvagedFindings: 0,
  degradedLegs: [],
};
type OkOutcome = { name: string; ok: true; result: ReviewResult };
const clean = (name: string): OkOutcome => ({
  name,
  ok: true,
  result: {
    inlineCount: 0,
    droppedCount: 0,
    requestedChanges: false,
    summary: "Looks fine.",
    inline: [],
    overflow: [],
    dropped: [],
    diagnostics,
  },
});
const outOfScope = (name: string): OkOutcome => ({
  ...clean(name),
  result: { ...clean(name).result, summary: "No changed files in scope." },
});
const skipped = (
  name: string,
  reason: "merged" | "closed" | "head-moved",
): OkOutcome => ({
  ...clean(name),
  result: { ...clean(name).result, skipped: { reason } },
});

describe("renderReviewCompletion", () => {
  it("lists each reviewer's verdict and points at the updated summaries", () => {
    const warned: ReviewerOutcome = {
      name: "zdr",
      ok: true,
      result: {
        ...clean("zdr").result,
        inlineCount: 1,
        inline: [{ path: "a.ts", line: 1, severity: "warning", body: "x" }],
      },
    };
    const body = renderReviewCompletion(
      [
        clean("code"),
        warned,
        { name: "docs", ok: false, error: "boom" },
        outOfScope("migrations"),
      ],
      "c61996e".padEnd(40, "0"),
      ["inference"],
    );
    expect(body).toContain("✅ Re-review of `c61996e` done.");
    expect(body).toContain("- **code**: ✅ No issues");
    expect(body).toContain("- **zdr**: 🟡 1");
    expect(body).toContain("- **docs**: ⚠️ failed");
    expect(body).toContain("Not run (no files in scope): `migrations`");
    expect(body).toContain("updated in place");
  });

  it("says plainly when the config covers none of the changed files", () => {
    const body = renderReviewCompletion(
      [outOfScope("code"), outOfScope("zdr")],
      "7".repeat(40),
      ["inference", "elixir_engine"],
    );
    expect(body).toContain(
      "covers `inference/`, `elixir_engine/` and no changed file is under it (`code`, `zdr`)",
    );
    expect(body).not.toContain("updated in place");
  });

  it("marks a skipped reviewer in the per-reviewer lines", () => {
    const body = renderReviewCompletion(
      [skipped("code", "merged"), clean("zdr")],
      "7".repeat(40),
      undefined,
    );
    expect(body).toContain("- **code**: ⏸️ skipped (PR merged)");
    expect(body).toContain("- **zdr**: ✅ No issues");
  });

  it("notes nothing was posted when every reviewer was skipped", () => {
    const body = renderReviewCompletion(
      [skipped("code", "merged"), skipped("zdr", "head-moved")],
      "7".repeat(40),
      ["inference"],
    );
    expect(body).toContain("- **code**: ⏸️ skipped (PR merged)");
    expect(body).toContain("- **zdr**: ⏸️ skipped (PR head moved)");
    expect(body).toContain("The PR changed before loupe could publish");
    expect(body).not.toContain("updated in place");
  });

  it("shows compact model chips for single-model and ensemble outcomes when diagnostics carry models", () => {
    const ensemble: ReviewerOutcome = {
      name: "code",
      ok: true,
      result: {
        ...clean("code").result,
        inlineCount: 1,
        inline: [{ path: "a.ts", line: 1, severity: "warning", body: "x" }],
        diagnostics: {
          ...diagnostics,
          panelModels: [
            "moonshotai/kimi-k3.1-pro",
            "litellm:google/gemini-4-neon",
          ],
        },
      },
    };
    const single: ReviewerOutcome = {
      name: "docs",
      ok: true,
      result: {
        ...clean("docs").result,
        diagnostics: {
          ...diagnostics,
          model: "litellm:google/gemini-4-neon",
        },
      },
    };
    const skippedWithModel: ReviewerOutcome = {
      name: "security",
      ok: true,
      result: {
        ...skipped("security", "head-moved").result,
        diagnostics: {
          ...diagnostics,
          model: "moonshotai/kimi-k3.1-pro",
        },
      },
    };
    const body = renderReviewCompletion(
      [ensemble, single, skippedWithModel],
      "c61996e".padEnd(40, "0"),
      undefined,
    );
    expect(body).toContain(
      "- **code** (`kimi-k3.1-pro` + `gemini-4-neon`): 🟡 1",
    );
    expect(body).toContain("- **docs** (`gemini-4-neon`): ✅ No issues");
    expect(body).toContain(
      "- **security** (`kimi-k3.1-pro`): ⏸️ skipped (PR head moved)",
    );
  });
});

describe("closureMessageIfPrNotOpen", () => {
  it("returns a merged closure message when the PR merged", () => {
    expect(closureMessageIfPrNotOpen({ merged: true, state: "closed" })).toBe(
      "⏸️ Re-review ran, but the PR merged before loupe could publish — nothing was posted.",
    );
  });

  it("returns a closed closure message when the PR was closed but not merged", () => {
    expect(closureMessageIfPrNotOpen({ merged: false, state: "closed" })).toBe(
      "⏸️ Re-review ran, but the PR closed before loupe could publish — nothing was posted.",
    );
  });

  it("returns undefined for an open PR, so the verdict summary posts", () => {
    expect(
      closureMessageIfPrNotOpen({ merged: false, state: "open" }),
    ).toBeUndefined();
  });

  it("reports merged even when state is also closed", () => {
    // GitHub sets state=closed and merged=true once merged; merged wins.
    expect(
      closureMessageIfPrNotOpen({ merged: true, state: "closed" }),
    ).toContain("merged");
  });
});

describe("VERIFY_ENV_SAFELIST consistency", () => {
  it("stays in sync with @loupe/core, includes GOMEMLIMIT, and excludes secrets", () => {
    expect([...VERIFY_ENV_SAFELIST]).toEqual([...CORE_VERIFY_ENV_SAFELIST]);
    expect(VERIFY_ENV_SAFELIST).toContain("GOMEMLIMIT");
    expect(VERIFY_ENV_SAFELIST).toContain("PATH");
    for (const secret of [
      "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
      "ACTIONS_ID_TOKEN_REQUEST_URL",
      "GITHUB_TOKEN",
      "GITHUB_ENV",
      "INFERENCE_NET_API_KEY",
      "INFERENCE_API_KEY",
    ]) {
      expect(VERIFY_ENV_SAFELIST).not.toContain(secret);
    }
  });
});

describe("gitFetch auth extraheader and redaction", () => {
  it("passes -c http.https://github.com/.extraheader when token is present and omits it when absent", () => {
    const binDir = mkdtempSync(join(tmpdir(), "loupe-git-bin-"));
    const argsFile = join(binDir, "args.json");
    const fakeGit = join(binDir, "git");
    writeFileSync(
      fakeGit,
      [
        "#!/usr/bin/env node",
        `const fs = require("node:fs");`,
        `fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));`,
        "process.exit(0);",
      ].join("\n"),
    );
    chmodSync(fakeGit, 0o755);

    const savedPath = process.env["PATH"];
    process.env["PATH"] = `${binDir}${delimiter}${savedPath ?? ""}`;
    try {
      const token = "ghs_test_persist_creds_false_token";
      const expectedHeader = gitAuthHeader(token);
      const withToken = gitFetch(
        binDir,
        ["--depth=1", "origin", "pull/7/head"],
        token,
      );
      expect(withToken.status).toBe(0);
      expect(JSON.parse(readFileSync(argsFile, "utf8"))).toEqual([
        "-c",
        "http.https://github.com/.extraheader=",
        "-c",
        `http.https://github.com/.extraheader=${expectedHeader}`,
        "fetch",
        "--depth=1",
        "origin",
        "pull/7/head",
      ]);

      const withoutToken = gitFetch(binDir, ["origin", "main"]);
      expect(withoutToken.status).toBe(0);
      expect(JSON.parse(readFileSync(argsFile, "utf8"))).toEqual([
        "fetch",
        "origin",
        "main",
      ]);
    } finally {
      if (savedPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = savedPath;
    }
  });

  it("redacts token, base64 payload, and full auth header when git fetch fails", () => {
    const binDir = mkdtempSync(join(tmpdir(), "loupe-git-fail-"));
    const fakeGit = join(binDir, "git");
    const token = "ghs_secret_fetch_failure_token_9876";
    const encoded = Buffer.from(`x-access-token:${token}`).toString("base64");
    writeFileSync(
      fakeGit,
      [
        "#!/usr/bin/env node",
        `process.stderr.write("fatal: auth failed for header=" + process.argv.join(" ") + " raw=${token} b64=${encoded}\\n");`,
        "process.exit(128);",
      ].join("\n"),
    );
    chmodSync(fakeGit, 0o755);

    const savedPath = process.env["PATH"];
    process.env["PATH"] = `${binDir}${delimiter}${savedPath ?? ""}`;
    try {
      const res = gitFetch(binDir, ["origin", "feature/test"], token);
      expect(res.status).toBe(128);
      expect(res.stderr).toContain("[REDACTED]");
      expect(res.stderr).not.toContain(token);
      expect(res.stderr).not.toContain(encoded);
      expect(res.stderr).not.toContain("Authorization: Basic");
    } finally {
      if (savedPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = savedPath;
    }
  });

  it("redactGitAuth handles empty token without mutating text", () => {
    expect(redactGitAuth("fatal: remote hung up", undefined)).toBe(
      "fatal: remote hung up",
    );
    expect(redactGitAuth("fatal: remote hung up", "")).toBe(
      "fatal: remote hung up",
    );
  });
});

describe("isSameRepoPull", () => {
  it("accepts matching head and base repositories (case-insensitive)", () => {
    expect(
      isSameRepoPull(
        {
          head: { repo: { full_name: "context-labs/loupe" } },
          base: { repo: { full_name: "context-labs/loupe" } },
        },
        "context-labs/loupe",
      ),
    ).toBe(true);
    expect(
      isSameRepoPull(
        {
          head: { repo: { full_name: "Context-Labs/Loupe" } },
          base: { repo: { full_name: "context-labs/loupe" } },
        },
        "context-labs/loupe",
      ),
    ).toBe(true);
  });

  it("rejects forks, deleted forks, missing metadata, and mismatched expected repo", () => {
    expect(
      isSameRepoPull(
        {
          head: { repo: { full_name: "attacker/loupe" } },
          base: { repo: { full_name: "context-labs/loupe" } },
        },
        "context-labs/loupe",
      ),
    ).toBe(false);
    expect(
      isSameRepoPull(
        {
          head: { repo: null },
          base: { repo: { full_name: "context-labs/loupe" } },
        },
        "context-labs/loupe",
      ),
    ).toBe(false);
    expect(
      isSameRepoPull(
        {
          head: {},
          base: { repo: { full_name: "context-labs/loupe" } },
        },
        "context-labs/loupe",
      ),
    ).toBe(false);
    expect(
      isSameRepoPull(
        {
          head: { repo: { full_name: "other/loupe" } },
          base: { repo: { full_name: "other/loupe" } },
        },
        "context-labs/loupe",
      ),
    ).toBe(false);
  });
});

function findRepoRoot(start: string): string {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, ".github", "workflows", "loupe-chat.yml"))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`Could not locate repo root from ${start}`);
}

describe("public repo chat workflow OIDC isolation (INF-8987)", () => {
  const repoRoot = findRepoRoot(dirname(fileURLToPath(import.meta.url)));

  it("keeps id-token: write and secrets out of the public issue_comment workflow", () => {
    const gateWf = readFileSync(
      join(repoRoot, ".github", "workflows", "loupe-chat.yml"),
      "utf8",
    );
    const activeYaml = gateWf.replace(/^\s*#.*$/gm, "");
    expect(activeYaml).toMatch(/^\s*issue_comment:/m);
    expect(activeYaml).not.toMatch(/^\s*id-token\s*:\s*write/im);
    expect(activeYaml).not.toMatch(/^\s*contents\s*:\s*write/im);
    expect(activeYaml).not.toMatch(/^\s*pull-requests\s*:\s*write/im);
    expect(activeYaml).not.toMatch(/Infisical\/secrets-action/i);
    expect(activeYaml).toContain("createWorkflowDispatch");
    expect(activeYaml).toContain("loupe-chat-run.yml");
  });

  it("gates OIDC in loupe-chat-run.yml behind workflow_dispatch + an unprivileged verify job", () => {
    const runnerWf = readFileSync(
      join(repoRoot, ".github", "workflows", "loupe-chat-run.yml"),
      "utf8",
    );
    const activeYaml = runnerWf.replace(/^\s*#.*$/gm, "");
    expect(activeYaml).toMatch(/^\s*workflow_dispatch:/m);
    expect(activeYaml).not.toMatch(/^\s*issue_comment:/m);
    expect(activeYaml).not.toMatch(/^\s*pull_request_target:/m);
    expect(activeYaml).toMatch(/needs:\s*verify/);
    expect(activeYaml).toMatch(/needs\.verify\.outputs\.allowed\s*==\s*'true'/);
    expect(activeYaml).toContain("persist-credentials: false");
    expect(activeYaml).toContain("LOUPE_EVENT_NAME:");
    expect(activeYaml).toContain("LOUPE_EVENT_PATH:");
  });
});
