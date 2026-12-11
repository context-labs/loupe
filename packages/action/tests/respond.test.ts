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
  findBlockedFixPaths,
  gitAuthHeader,
  gitFetch,
  isSameRepoPull,
  isSensitiveFixPath,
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
        `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
        "-c",
        "core.fsmonitor=false",
        "-c",
        "safe.directory=*",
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
        "-c",
        `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
        "-c",
        "core.fsmonitor=false",
        "-c",
        "safe.directory=*",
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

describe("sensitive-path guard for @loupe fix", () => {
  it("classifies workflow, action, CODEOWNERS, and loupe config paths case-insensitively", () => {
    expect(isSensitiveFixPath(".github/workflows/ci.yml")).toBe(true);
    expect(isSensitiveFixPath(".GITHUB/Workflows/release.yaml")).toBe(true);
    expect(isSensitiveFixPath(".github/actions/setup/action.yml")).toBe(true);
    expect(isSensitiveFixPath("action.yml")).toBe(true);
    expect(isSensitiveFixPath("ACTION.YAML")).toBe(true);
    expect(isSensitiveFixPath(".github/CODEOWNERS")).toBe(true);
    expect(isSensitiveFixPath("CODEOWNERS")).toBe(true);
    expect(isSensitiveFixPath("docs/CODEOWNERS")).toBe(true);
    expect(isSensitiveFixPath(".loupe/config.json")).toBe(true);
    expect(isSensitiveFixPath(".loupe/reviewers/sec.md")).toBe(true);
    expect(isSensitiveFixPath(".loupe.json")).toBe(true);
    expect(isSensitiveFixPath(".LOUPE.JSON")).toBe(true);

    expect(isSensitiveFixPath("src/app.ts")).toBe(false);
    expect(isSensitiveFixPath(".github/ISSUE_TEMPLATE/bug.md")).toBe(false);
    expect(isSensitiveFixPath("docs/.loupe.json.example")).toBe(false);
  });

  it("enforces exact-case allowlist, resolves symlinked ancestors for missing leaves, and blocks protected paths", () => {
    const root = mkdtempSync(join(tmpdir(), "loupe-sensitive-guard-"));
    const outside = mkdtempSync(join(tmpdir(), "loupe-outside-"));
    try {
      mkdirSync(join(root, ".github", "workflows"), { recursive: true });
      mkdirSync(join(root, ".github", "actions", "setup"), { recursive: true });
      mkdirSync(join(root, ".loupe"), { recursive: true });
      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(join(outside, "secret.txt"), "secret\n");
      writeFileSync(join(root, "src", "ok.ts"), "export const ok = 1;\n");
      writeFileSync(join(root, ".github", "workflows", "ci.yml"), "name: ci\n");
      writeFileSync(
        join(root, ".github", "workflows", "deploy.yml"),
        "name: deploy\n",
      );
      writeFileSync(
        join(root, ".github", "actions", "setup", "action.yml"),
        "name: setup\n",
      );
      writeFileSync(join(root, "action.yml"), "name: root-action\n");
      writeFileSync(join(root, ".github", "CODEOWNERS"), "* @team\n");
      writeFileSync(join(root, ".loupe.json"), "{}\n");
      writeFileSync(join(root, ".loupe", "extra.json"), "{}\n");

      // Symlink escaping outside worktree root (existing target and dangling target).
      symlinkSync(join(outside, "secret.txt"), join(root, "src", "escape.ts"));
      symlinkSync(
        join(outside, "nonexistent", "file.ts"),
        join(root, "src", "dangling-escape.ts"),
      );
      // Symlinked parent directory + missing leaf pointing outside repo and aliasing workflows.
      symlinkSync(outside, join(root, "src", "outside-dir"));
      symlinkSync(
        join(root, ".github", "workflows"),
        join(root, "src", "wf-dir"),
      );
      // Symlink inside repo aliasing a protected workflow path.
      symlinkSync(
        "../.github/workflows/deploy.yml",
        join(root, "src", "alias-wf.yml"),
      );
      // Benign symlink pointing to another non-sensitive file inside the repo.
      symlinkSync("ok.ts", join(root, "src", "benign-link.ts"));

      const blocked = findBlockedFixPaths(
        root,
        [
          "src/ok.ts",
          "src/benign-link.ts",
          ".github/workflows/ci.yml",
          ".github/workflows/deploy.yml",
          ".github/actions/setup/action.yml",
          "action.yml",
          ".github/CODEOWNERS",
          ".loupe.json",
          ".loupe/extra.json",
          "src/escape.ts",
          "src/dangling-escape.ts",
          "src/outside-dir/missing-leaf.ts",
          "src/wf-dir/missing-workflow.yml",
          "src/alias-wf.yml",
        ],
        // `.LOUPE.JSON` differs in case from `.loupe.json` and MUST NOT allow `.loupe.json`.
        new Set([".github/workflows/ci.yml", ".LOUPE.JSON"]),
      );

      expect(blocked).toEqual([
        {
          path: ".github/workflows/deploy.yml",
          reason: "sensitive-path",
        },
        {
          path: ".github/actions/setup/action.yml",
          reason: "sensitive-path",
        },
        {
          path: "action.yml",
          reason: "sensitive-path",
        },
        {
          path: ".github/CODEOWNERS",
          reason: "sensitive-path",
        },
        { path: ".loupe.json", reason: "sensitive-path" },
        {
          path: ".loupe/extra.json",
          reason: "sensitive-path",
        },
        {
          path: "src/escape.ts",
          reason: "symlink-escape",
        },
        {
          path: "src/dangling-escape.ts",
          reason: "symlink-escape",
        },
        {
          path: "src/outside-dir/missing-leaf.ts",
          reason: "symlink-escape",
        },
        {
          path: "src/wf-dir/missing-workflow.yml",
          reason: "sensitive-path",
          resolvedTarget: ".github/workflows/missing-workflow.yml",
        },
        {
          path: "src/alias-wf.yml",
          reason: "sensitive-path",
          resolvedTarget: ".github/workflows/deploy.yml",
        },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("resolves symlinks in POSIX component order without prematurely collapsing '..' and fails closed on unresolved symlink ancestors", () => {
    const root = mkdtempSync(join(tmpdir(), "loupe-posix-symlink-"));
    const outside = mkdtempSync(join(tmpdir(), "loupe-posix-outside-"));
    try {
      mkdirSync(join(outside, "nested"), { recursive: true });
      writeFileSync(join(outside, "secret.txt"), "top-secret\n");
      mkdirSync(join(root, ".github", "workflows", "nested"), {
        recursive: true,
      });
      writeFileSync(join(root, ".github", "workflows", "ci.yml"), "name: ci\n");
      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(join(root, "src", "ok.ts"), "export const ok = 1;\n");

      // `src/sub-outside` -> outside/nested; in POSIX `sub-outside/../secret.txt`
      // resolves `sub-outside` FIRST to `outside/nested`, then `..` to `outside`.
      symlinkSync(join(outside, "nested"), join(root, "src", "sub-outside"));
      symlinkSync(
        "sub-outside/../secret.txt",
        join(root, "src", "link-via-outside"),
      );

      // `src/sub-wf` -> ../.github/workflows/nested; in POSIX `sub-wf/../ci.yml`
      // resolves `sub-wf` FIRST to `.github/workflows/nested`, then `..` to `.github/workflows`.
      symlinkSync("../.github/workflows/nested", join(root, "src", "sub-wf"));
      symlinkSync("sub-wf/../ci.yml", join(root, "src", "link-via-wf"));

      // Dangling symlink ancestor inside repo root: must fail closed.
      symlinkSync("missing-target-dir", join(root, "src", "dangling-sub"));

      const blocked = findBlockedFixPaths(
        root,
        [
          "src/sub-outside/../secret.txt",
          "src/link-via-outside",
          "src/sub-wf/../ci.yml",
          "src/link-via-wf",
          "src/dangling-sub/child.ts",
          "src/dangling-sub/../ok.ts",
        ],
        new Set(),
      );

      expect(blocked).toEqual([
        {
          path: "src/sub-outside/../secret.txt",
          reason: "symlink-escape",
        },
        {
          path: "src/link-via-outside",
          reason: "symlink-escape",
        },
        {
          path: "src/sub-wf/../ci.yml",
          reason: "sensitive-path",
          resolvedTarget: ".github/workflows/ci.yml",
        },
        {
          path: "src/link-via-wf",
          reason: "sensitive-path",
          resolvedTarget: ".github/workflows/ci.yml",
        },
        {
          path: "src/dangling-sub/child.ts",
          reason: "symlink-escape",
        },
        {
          path: "src/dangling-sub/../ok.ts",
          reason: "symlink-escape",
        },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
