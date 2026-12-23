# Releases & versioning

loupe ships as a **GitHub composite Action that runs from source** — there is no
build artifact or published package. `action.yml` does `bun install` and runs the
TypeScript directly, so **a release is just a git tag.** Consumers reference the
action by a git ref:

```yaml
- uses: context-labs/loupe@v0 # a ref: moving major tag, exact version, or SHA
```

## How consumers select a version

| Ref | Resolves to | Use when |
|-----|-------------|----------|
| `@v0` | the **latest** `v0.x.y` (a moving tag) | repos that want fixes automatically (recommended default) |
| `@v0.10.1` | that **exact** version, forever | you need reproducible, pinned behavior |
| `@<full-sha>` | that exact commit | maximum immutability (a tag can be force-moved; a SHA cannot) |
| `@main` | the tip of `main` | not recommended — unreleased, may break |

GitHub resolves the ref to a commit SHA **when a workflow run starts**. So a run
already in flight keeps the code it started with; the next run after a tag moves
picks up the new code.

### The `@v0` moving-tag tradeoff

`@v0` always points at the newest `v0.x.y`. That means:

- ✅ consumers get bug fixes and features without editing their workflow.
- ⚠️ it is **mutable** — a release force-moves it (see below). There is a
  ~1-minute window where a run that started just before the move finishes on the
  old code. This is expected; it is not a rollback hazard because the action is
  advisory (`continue-on-error`) in every consuming workflow.

The advisory posture still hides the exit code, but the action exposes a `status`
output (`ok | degraded | quota | rate-limit | superseded | pr-closed | failed`) a workflow can branch on
(see "Branching on failure" in `github-action.md`). This makes a billing/quota
failure or degraded review coverage machine-readable instead of a silently green job.

If you need runs to be perfectly reproducible, pin an exact version (`@v0.10.1`)
or a SHA instead of `@v0`.

## Cutting a release (maintainers)

Prerequisite: the change is merged to `main` and CI is green.

**Push one exact-version tag — the rest is automated.**

```bash
git checkout main && git pull
git tag v0.11.0          # semver; pre-1.0, so features bump MINOR, fixes bump PATCH
git push origin v0.11.0
```

That tag push fires [`.github/workflows/release.yml`](../.github/workflows/release.yml),
which:

1. **gates** on `main` ancestry (`git merge-base --is-ancestor "$GITHUB_SHA" refs/remotes/origin/main` in both `check` and `release`, so unmerged feature-branch commits can never publish a release or move `@v0`), `task check`, `task formal` (pinned `everystate`), and a clean
   `--production` install smoke check (with `setup-bun` caching disabled) so a
   release that would not pass PR checks never ships;
2. **moves the major tag (`v0`)** only for stable `v<major>.<minor>.<patch>`
   tags that are at or ahead of the highest existing stable `v<major>.*.*` tag,
   so prereleases and older patch/backport tags never regress `@v0` backwards
   (skips pushing if the major tag already points at the target commit);
3. **publishes a GitHub Release** idempotently (checks `gh release view` first
   and skips creation if the release already exists, so workflow re-runs never
   fail with HTTP 422).

The workflow triggers only on exact-version tags (`v*.*.*`); the `v0` tag it
pushes has no dots after the major, so it never re-triggers itself. There is no
build or upload step: the Action runs from source, so the tag *is* the release.

### Tag protection and the moving major tag

If your repository uses a GitHub tag ruleset to keep version tags immutable, do
not block updates on moving major tags with a blanket `refs/tags/v*` rule unless
the release workflow actor has bypass permission. Instead, either scope the
immutability ruleset to exact version tags (`refs/tags/v*.*.*`) or explicitly
exclude moving major tags (for example `refs/tags/v0`) so `release.yml` can
advance the major tag while every `vX.Y.Z` tag remains immutable.

Verify:

```bash
git ls-remote --tags origin | grep -E 'refs/tags/v0$|v0\.11\.0'
# both should point at the same commit
gh release view v0.11.0
```

### Versioning policy

- **Pre-1.0** (current): the version is `v0.MINOR.PATCH`. Bump **MINOR** for
  features or behavior changes, **PATCH** for fixes. `@v0` tracks all of these.
- **At 1.0**: introduce a `v1` moving tag alongside `v0`; keep `v0` pointing at
  the last `v0.x` so existing consumers don't break. Consumers opt into `v1`
  when ready.

### Don't

- Don't delete a published version tag — someone may have pinned it.
- Don't move `@v0` to a commit that isn't a tagged version; always tag the
  version first, then move `v0` to it, so every state `@v0` has pointed at is
  recoverable by its `v0.x.y` tag.
