# AGENTS.md

Repository conventions and verification requirements for `context-labs/loupe`.

## Repository layout

Bun workspace monorepo (`workspace:*` packages):

- `packages/credentials`: credential provider chain (`env`, `dotenv`, `infisical`, custom). Leaf package.
- `packages/logger`: zero-dependency structured JSON/pretty logger with optional OTLP export. Leaf package.
- `packages/harness`: harness abstraction, built-in in-process `pi` loop (`pi.ts`, `pi-tools.ts`), and CLI adapters (`whip`, `claude`, `codex`). Depends on `logger`.
- `packages/core`: review engine (PR context fetch, glob filtering via `picomatch`, prompt construction, JSON parsing, diff anchoring, stateful thread reconciliation, GitHub publishing). Depends on `harness` and `logger`; must stay free of CLI, env-var, and `.loupe.json` concerns.
- `packages/action`: CLI (`cli.ts`), GitHub Action entrypoint (`main.ts`), env/config parsing (`config.ts`, `reviewers.ts`), orchestration (`orchestrate.ts`), and `@loupe` chat (`respond.ts`).
- `formal/`: TLA+ formal models verified by `everystate`.
- `docs/` and `examples/`: user guide, architecture reference, and sample configs/workflows.

## Required checks

Run locally before opening or updating a PR:

```bash
bun install
task check    # format + lint + tsc + test + audit
task formal   # verify all formal/*/Spec.tla models with everystate
```

Individual tasks:

- `task format` / `task format:fix`: `oxfmt` check/write across `**/*.{cjs,cts,js,jsx,mjs,mts,ts,tsx}`.
- `task lint` / `task lint:fix`: `oxlint --type-aware`.
- `task tsc`: `./node_modules/typescript-7/bin/tsc --build`.
- `task test`: `vitest run`.
- `task audit`: `bun audit --audit-level=moderate`.
- `task formal`: verifies every `formal/*/SpecFixed.cfg` passes (exit `0`) and every counterexample config (such as `SpecBroken*.cfg`, `SpecCurrent*.cfg`, `SpecGhostDismissal.cfg`) fails with an invariant violation counterexample (exit `12`).

## Coding conventions

- Keep package boundaries intact: `action` -> `core` -> (`harness`, `logger`); `harness` -> `logger`. Only `packages/action/src/config.ts` should read `process.env` for action configuration.
- Use `@loupe/logger` for runtime logging; avoid raw `console.log` in library code.
- Validate external payloads and configs with `zod`.
- Use `picomatch` (not `Bun.Glob`) for glob matching so behavior stays consistent across runtimes.
- Keep `action.yml` production-clean: `action.yml` runs `bun install --frozen-lockfile --production`, so runtime code under `packages/*/src/` must never import `devDependencies`. CI runs a clean `--production` smoke check to enforce this.
- Write focused `vitest` tests alongside the package (`packages/<pkg>/tests/`) covering behavioral changes and bug fixes.

## Formal verification (`formal/`)

- Model stateful, concurrent, security-sensitive, or publication workflows with TLA+ under `formal/<topic>/Spec.tla`.
- Every spec directory must include `SpecFixed.cfg` (must pass `everystate -deadlock` with exit `0`) and at least one negative counterexample config (for example `SpecBroken*.cfg` or `SpecCurrent*.cfg`, which must fail with exit `12`).

## Security and public OSS hygiene

- This is a public open-source repository. Never commit secrets, tokens, internal hostnames, private repository references, internal issue tracker IDs, or customer data in code, comments, workflows, or docs.
- Never run Loupe reviews under `pull_request_target` (base-repo secrets + attacker PR head).
- Pin third-party GitHub Actions to immutable full commit SHAs (with version comments) and verify downloaded CI binaries against pinned SHA-256 digests.
- Keep `release.yml` idempotent (existing GitHub Releases skip creation cleanly) and never regress moving major tags (`v0`) backwards on backports or prereleases.

## Documentation sync

When changing public surfaces, update matching docs in the same PR:

- `action.yml` inputs/defaults -> `README.md`, `docs/github-action.md`, `examples/review.example.yml`.
- `.loupe.json` schema (`packages/action/src/reviewers.ts`) -> `docs/configuration.md`, `examples/.loupe.json`.
- CLI flags (`packages/action/src/cli.ts`) -> `docs/guide.md`, `README.md`.
- Review pipeline / GitHub objects / chat commands -> `docs/architecture.md`, `docs/how-it-works/*.md`.
