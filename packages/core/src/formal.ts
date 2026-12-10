import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";

import type { Logger } from "@loupe/logger";

import { minimalToolEnv } from "./env";
import { resolveWithin } from "./paths";

function safeResolveWithin(root: string, relPath: string): string | undefined {
  try {
    return resolveWithin(root, relPath);
  } catch {
    return undefined;
  }
}

export type FormalSpecHit = {
  /** Directory containing the TLA+ spec, relative to `cwd`. */
  readonly dir: string;
  /** `.tla` files inside `dir`. */
  readonly tlaFiles: readonly string[];
  /** `README.md` path relative to `cwd`, when present. */
  readonly readmePath?: string;
  /** Changed files from the PR whose basename or relative path appears in the spec README. */
  readonly matchedFiles: readonly string[];
  /** Concise invariant/promise lines extracted from the spec README (up to 3). */
  readonly invariants: readonly string[];
};

const MAX_SPECS = 6;
const MAX_README_BYTES = 32_768;
const DEFAULT_SPEC_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_CONFIGS = 6;
const MAX_REPORT_CHARS = 6_000;

let everystateAvailableCache: boolean | undefined;

/**
 * True when the `everystate` CLI is installed and runnable on PATH. Cached for
 * the process lifetime because the runner environment is static.
 */
export function hasEverystate(): boolean {
  if (everystateAvailableCache !== undefined) return everystateAvailableCache;
  const probe = spawnSync("everystate", ["--version"], {
    encoding: "utf8",
    timeout: 5_000,
    env: minimalToolEnv(),
  });
  everystateAvailableCache = !probe.error && probe.status === 0;
  return everystateAvailableCache;
}

/** Extract up to 3 concise invariant/promise lines from a formal spec README. */
function extractInvariants(readme: string): string[] {
  const out: string[] = [];
  const lines = readme.split("\n");
  let inInvariantSection = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^#{1,3}\s+/.test(line)) {
      inInvariantSection =
        /^#{1,3}\s+(?:invariants?|properties|promises?|safety|what it proves)/i.test(
          line,
        );
      continue;
    }
    if (
      /^promise\b/i.test(line) ||
      /^\*\*promise/i.test(line) ||
      (inInvariantSection && /^[-*]\s+/.test(line))
    ) {
      const cleaned = line.replace(/^[-*]\s+/, "").slice(0, 220);
      if (cleaned) out.push(cleaned);
      if (out.length >= 3) break;
    }
  }
  return out;
}

/** Collect spec directories inside a `formal/` root (supports both `formal/<name>/*.tla` and `formal/*.tla`). */
function scanFormalRoot(
  cwd: string,
  formalRel: string,
  changedPaths: readonly string[],
): FormalSpecHit[] {
  const hits: FormalSpecHit[] = [];
  const inspectDir = (dirRelInput: string): void => {
    const dirAbs = safeResolveWithin(cwd, dirRelInput);
    if (!dirAbs) return;
    let entries: string[];
    try {
      entries = readdirSync(dirAbs);
    } catch {
      return;
    }
    const tlaFiles = entries
      .filter(
        (e) =>
          e.endsWith(".tla") &&
          safeResolveWithin(cwd, join(dirRelInput, e)) !== undefined,
      )
      .sort();
    if (tlaFiles.length === 0) return;

    const dirRel = relative(cwd, dirAbs).replace(/\\/g, "/");
    const readmeRel = join(dirRelInput, "README.md");
    const readmeAbs = safeResolveWithin(cwd, readmeRel);
    let readme = "";
    let readmePath: string | undefined;
    if (readmeAbs && existsSync(readmeAbs)) {
      try {
        readme = readFileSync(readmeAbs, "utf8").slice(0, MAX_README_BYTES);
        readmePath = relative(cwd, readmeAbs).replace(/\\/g, "/");
      } catch {
        // Unreadable README: still report the spec directory.
      }
    }

    const matchedFiles: string[] = [];
    if (readme) {
      for (const p of changedPaths) {
        const base = basename(p);
        // Require a specific filename (>= 5 chars) so generic names like "a.ts" don't false-match.
        if (
          readme.includes(p) ||
          (base.length >= 5 &&
            !base.startsWith("index.") &&
            readme.includes(base))
        ) {
          matchedFiles.push(p);
        }
      }
    }

    hits.push({
      dir: dirRel,
      tlaFiles,
      readmePath,
      matchedFiles,
      invariants: readme ? extractInvariants(readme) : [],
    });
  };

  inspectDir(formalRel);
  const formalAbs = safeResolveWithin(cwd, formalRel);
  if (!formalAbs) return hits;
  let children: string[];
  try {
    children = readdirSync(formalAbs).sort();
  } catch {
    return hits;
  }
  for (const child of children) {
    const childRel = join(formalRel, child);
    const childAbs = safeResolveWithin(cwd, childRel);
    if (!childAbs) continue;
    try {
      if (statSync(childAbs).isDirectory()) inspectDir(childRel);
    } catch {
      // Skip unreadable entry.
    }
  }
  return hits;
}

/**
 * Walk ancestor directories of each changed file (within `cwd`) to find sibling
 * `formal/` TLA+ spec directories covering the touched subsystem. Specs whose
 * README code-mapping explicitly mentions a changed file are ranked first.
 */
export function discoverFormalSpecs(
  cwd: string,
  changedPaths: readonly string[],
): FormalSpecHit[] {
  if (changedPaths.length === 0) return [];
  const formalRoots = new Set<string>();
  for (const rel of changedPaths) {
    let dir = dirname(rel);
    for (let depth = 0; depth < 12; depth++) {
      const candidateRel =
        dir === "." || dir === "" ? "formal" : join(dir, "formal");
      const candidate = safeResolveWithin(cwd, candidateRel);
      if (candidate && existsSync(candidate)) {
        try {
          if (statSync(candidate).isDirectory()) {
            formalRoots.add(relative(cwd, candidate));
          }
        } catch {
          // Ignore stat failures.
        }
      }
      if (dir === "." || dir === "" || dir === "/") break;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  const byDir = new Map<string, FormalSpecHit>();
  for (const rootRel of [...formalRoots].sort()) {
    for (const hit of scanFormalRoot(cwd, rootRel, changedPaths)) {
      if (!byDir.has(hit.dir)) byDir.set(hit.dir, hit);
    }
  }

  return [...byDir.values()]
    .sort(
      (a, b) =>
        b.matchedFiles.length - a.matchedFiles.length ||
        a.dir.localeCompare(b.dir),
    )
    .slice(0, MAX_SPECS);
}

/** Format discovered formal specs as a compact prompt section. */
export function renderFormalSpecs(
  hits: readonly FormalSpecHit[],
  pathPrefix = "",
): string {
  return hits
    .map((h) => {
      const dir = `${pathPrefix}${h.dir}`;
      const files = h.tlaFiles.map((f) => `\`${f}\``).join(", ");
      const lines = [
        `- **\`${dir}/\`** (${files})${h.readmePath ? ` — README: \`${pathPrefix}${h.readmePath}\`` : ""}`,
      ];
      if (h.matchedFiles.length > 0) {
        lines.push(
          `  - Code mapping mentions changed file(s): ${h.matchedFiles
            .slice(0, 5)
            .map((f) => `\`${pathPrefix}${f}\``)
            .join(", ")}`,
        );
      }
      for (const inv of h.invariants) {
        lines.push(`  - Invariant: ${inv}`);
      }
      return lines.join("\n");
    })
    .join("\n");
}

/** Prompt guidance when `everystate` is available to an agentic reviewer or verifier. */
export const EVERYSTATE_REVIEW_GUIDANCE = `
Formal model checker (\`everystate\`) is installed in PATH (fast Rust TLC-compatible TLA+ checker, checks 100k states in <1s).
- ONLY reach for it on non-trivial concurrency, locking, retry/idempotency, lease/TTL, cache invalidation, rolling-deploy dual-write/schema interleaving, or state-machine logic — never waste turns modeling simple CRUD, UI, or straight-line code.
- When you suspect a race condition, lost update, deadlock, or state-invariant violation in the diff, write a small (30–60 line) TLA+ spec + \`.cfg\` in \`/tmp\` capturing the diff's exact transitions and interleavings (e.g. concurrent writers, pod crash/retry, old vs new replica during rollout) and run:
  \`everystate -deadlock -config /tmp/<name>.cfg /tmp/<name>.tla\`
- If \`everystate\` finds a counterexample (exit 12), cite the concrete minimal interleaving trace in your finding — a verified counterexample beats speculation.
- If \`everystate\` exhaustively explores the state space with 0 errors (exit 0) under faithful transitions, do NOT post a speculative race/invariant finding.`.trim();

export const EVERYSTATE_VERIFY_GUIDANCE = `
\`everystate\` (a fast TLC-compatible TLA+ model checker) is installed in PATH. For any finding claiming a concurrency race, state-machine invariant violation, deadlock, or rolling-deploy interleaving bug that isn't obvious from reading alone, you may model the transitions in a small \`/tmp\` TLA+ spec and run \`everystate -deadlock -config /tmp/<name>.cfg /tmp/<name>.tla\` to prove (counterexample) or refute (0 errors across all reachable states) the claim.`.trim();

/** Run one `everystate` check asynchronously with a hard timeout. */
function runEverystateOnce(
  cwd: string,
  tlaFile: string,
  cfgFile: string,
  timeoutMs: number,
): Promise<{
  readonly exit: number | null;
  readonly timedOut: boolean;
  readonly out: string;
}> {
  return new Promise((resolve) => {
    const child = spawn(
      "everystate",
      ["-deadlock", "-config", cfgFile, tlaFile],
      { cwd, env: minimalToolEnv(), stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    let timedOut = false;
    const append = (chunk: Buffer): void => {
      if (out.length < 256_000) out += chunk.toString("utf8");
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 1_500).unref();
    }, timeoutMs);
    timer.unref();
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ exit: null, timedOut: false, out: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exit: code, timedOut, out });
    });
  });
}

/** Extract a concise summary (status, states, violated invariant / error) from everystate stdout/stderr. */
function summarizeEverystateOutput(
  out: string,
  exit: number | null,
  timedOut: boolean,
): string {
  if (timedOut) return "timed out (state space exceeded review time budget)";
  const lines = out
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const statesLine = lines.find((l) => /distinct states found/i.test(l));
  if (exit === 0) {
    return statesLine ? `exit 0 — OK (${statesLine})` : "exit 0 — OK";
  }
  const errorLines = lines
    .filter(
      (l) =>
        /^Error:/i.test(l) ||
        /^State \d+:/i.test(l) ||
        /Invariant .* is violated/i.test(l) ||
        /Deadlock reached/i.test(l) ||
        /parse|semantic|syntax/i.test(l),
    )
    .slice(0, 14);
  const summary =
    errorLines.length > 0
      ? errorLines.join("\n  ")
      : lines.slice(-6).join("\n  ");
  return `exit ${exit ?? "err"}${statesLine ? ` (${statesLine})` : ""}:\n  ${summary}`;
}

const inFlightEverystateRuns = new Map<string, Promise<string | undefined>>();

/**
 * When the PR itself edits `.tla` or `.cfg` files and `everystate` is installed,
 * run `everystate` on the touched spec configs and return a compact ground-truth
 * report. Purely read-only static model checking (everystate executes TLA+ in a
 * sandboxed Rust evaluator with no shell/FS execution from specs). Memoized
 * per run via `opts.cache` (or in-flight only when omitted) so concurrent
 * reviewers share one run without leaking stale results across commits or
 * caching timed-out/failed runs.
 */
export function runEverystateOnChangedSpecs(
  cwd: string,
  changedPaths: readonly string[],
  logger: Logger,
  opts: {
    timeoutMs?: number;
    maxConfigs?: number;
    cache?: Map<string, Promise<string | undefined>>;
  } = {},
): Promise<string | undefined> {
  const touchedSpecs = changedPaths
    .filter((p) => p.endsWith(".tla") || p.endsWith(".cfg"))
    .sort();
  if (touchedSpecs.length === 0 || !hasEverystate()) {
    return Promise.resolve(undefined);
  }
  const cacheKey = `${cwd}\0${touchedSpecs.join("\0")}\0${opts.timeoutMs ?? DEFAULT_SPEC_TIMEOUT_MS}\0${opts.maxConfigs ?? DEFAULT_MAX_CONFIGS}`;
  if (opts.cache) {
    const cached = opts.cache.get(cacheKey);
    if (cached) return cached;
    const cache = opts.cache;
    const rawPending = runEverystateUncached(cwd, touchedSpecs, logger, opts);
    const pending = rawPending.then((res) => {
      if (res.report === undefined || !res.cacheable) {
        if (cache.get(cacheKey) === pending) cache.delete(cacheKey);
      }
      return res.report;
    });
    cache.set(cacheKey, pending);
    pending.catch(() => {
      if (cache.get(cacheKey) === pending) cache.delete(cacheKey);
    });
    return pending;
  }
  const existing = inFlightEverystateRuns.get(cacheKey);
  if (existing) return existing;
  const pending = runEverystateUncached(cwd, touchedSpecs, logger, opts)
    .then((res) => res.report)
    .finally(() => {
      if (inFlightEverystateRuns.get(cacheKey) === pending) {
        inFlightEverystateRuns.delete(cacheKey);
      }
    });
  inFlightEverystateRuns.set(cacheKey, pending);
  return pending;
}

async function runEverystateUncached(
  cwd: string,
  touchedSpecs: readonly string[],
  logger: Logger,
  opts: { timeoutMs?: number; maxConfigs?: number },
): Promise<{
  readonly report: string | undefined;
  readonly cacheable: boolean;
}> {
  const pairs: { dir: string; tla: string; cfg: string }[] = [];
  const seen = new Set<string>();
  const addPair = (dir: string, tla: string, cfg: string): void => {
    const key = `${dir}\0${tla}\0${cfg}`;
    if (seen.has(key)) return;
    seen.add(key);
    pairs.push({ dir, tla, cfg });
  };

  for (const rel of touchedSpecs) {
    const touchedAbs = safeResolveWithin(cwd, rel);
    if (!touchedAbs || !existsSync(touchedAbs)) continue;
    const dirRel = dirname(rel);
    const dirAbs = safeResolveWithin(cwd, dirRel);
    if (!dirAbs || !existsSync(dirAbs)) continue;
    let entries: string[];
    try {
      entries = readdirSync(dirAbs);
    } catch {
      continue;
    }
    const tlaFiles = entries
      .filter(
        (e) =>
          e.endsWith(".tla") &&
          safeResolveWithin(cwd, join(dirRel, e)) !== undefined,
      )
      .sort();
    const cfgFiles = entries
      .filter(
        (e) =>
          e.endsWith(".cfg") &&
          safeResolveWithin(cwd, join(dirRel, e)) !== undefined,
      )
      .sort();
    if (tlaFiles.length === 0 || cfgFiles.length === 0) continue;

    if (rel.endsWith(".cfg")) {
      const cfg = basename(rel);
      const base = cfg.replace(/\.cfg$/, "");
      // Match `<Base>.tla`, or longest prefix match, or sole `.tla` in the dir.
      const matchedTla =
        tlaFiles.find((t) => t === `${base}.tla`) ??
        tlaFiles.find((t) => base.startsWith(t.replace(/\.tla$/, ""))) ??
        (tlaFiles.length === 1 ? tlaFiles[0] : undefined);
      if (matchedTla) addPair(dirRel, matchedTla, cfg);
    } else {
      const tla = basename(rel);
      const base = tla.replace(/\.tla$/, "");
      const matchingCfgs = cfgFiles.filter(
        (c) =>
          c === `${base}.cfg` ||
          c.startsWith(base) ||
          (tlaFiles.length === 1 && c === "Spec.cfg"),
      );
      const pick =
        matchingCfgs.length > 0 ? matchingCfgs : cfgFiles.slice(0, 2);
      for (const cfg of pick) addPair(dirRel, tla, cfg);
    }
  }

  const capped = pairs.slice(0, opts.maxConfigs ?? DEFAULT_MAX_CONFIGS);
  if (capped.length === 0) return { report: undefined, cacheable: false };

  const timeoutMs = opts.timeoutMs ?? DEFAULT_SPEC_TIMEOUT_MS;
  const settled = await Promise.all(
    capped.map(async (p) => {
      const dirAbs = safeResolveWithin(cwd, p.dir);
      const tlaAbs = safeResolveWithin(cwd, join(p.dir, p.tla));
      const cfgAbs = safeResolveWithin(cwd, join(p.dir, p.cfg));
      if (!dirAbs || !tlaAbs || !cfgAbs) return undefined;
      const r = await runEverystateOnce(dirAbs, p.tla, p.cfg, timeoutMs);
      return {
        label: `${p.dir}/${p.cfg} (${p.tla})`,
        summary: summarizeEverystateOutput(r.out, r.exit, r.timedOut),
        timedOutOrError: r.timedOut || r.exit === null,
      };
    }),
  );
  const results = settled.filter(
    (item): item is NonNullable<(typeof settled)[number]> => item !== undefined,
  );
  if (results.length === 0) return { report: undefined, cacheable: false };

  logger.info("Everystate checked modified TLA+ specs", {
    checked: results.length,
    totalCandidates: pairs.length,
  });

  const body = [
    "Note: some `.cfg` files are intentional bug-reproduction or mutation configs whose expected exit is 12; check the spec's `README.md` or `.out` snapshot before flagging a non-zero exit.",
    ...results.map((r) => `- \`${r.label}\`: ${r.summary}`),
  ].join("\n");

  const cacheable = results.every((r) => !r.timedOutOrError);
  return { report: body.slice(0, MAX_REPORT_CHARS), cacheable };
}
