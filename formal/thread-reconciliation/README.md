# Thread Reconciliation Lifecycle (TLA+)

Model of Loupe's stateful incremental thread reconciliation, in-place streaming
severity upgrades, authorized `@loupe dismiss` handling, and stale-head push
safety across `packages/core/src/github.ts`, `packages/core/src/index.ts`,
`packages/action/src/orchestrate.ts`, and `packages/action/src/respond.ts`,
checked with [everystate](https://github.com/mattzcarey/everystate).

## Invariants

- `NoDuplicateOpenThreads`: at most one open thread exists per finding.
- `HumanRepliesPreserved`: unfixed open threads are updated in place so human
  discussion replies are never dropped by close-and-repost cycles.
- `BlockerAlwaysRequestsChanges`: whenever a run confirms an active blocker on
  a commit (new, retained, or upgraded in place), a `REQUEST_CHANGES` review is
  submitted for that commit.
- `NoSpoofedDismissal`: untrusted user replies containing fake markers or stale
  dismissal markers on reopened threads never suppress active findings.
- `DismissalAlwaysSticks`: human thread resolution or authorized `@loupe dismiss`
  prevents re-posting until the thread is explicitly reopened.
- `NoStaleHeadMutation`: a reviewer anchored to an outdated PR head never
  mutates GitHub threads.
- `VerifiedFixedIdempotent`: `"Verified fixed"` is posted at most once per
  commit SHA.
- `NoFalseVerifiedFixed`: `"Verified fixed"` is never posted on a degraded run
  or when the anchored lines were not touched.
- `DegradedNeverResolvesOpen`: a degraded review run never resolves an open
  thread.

## Code mapping

| Action / Guard | Code |
| --- | --- |
| `StatefulReconcile` | Thread reconciliation in `packages/core/src/github.ts` and `packages/core/src/index.ts` |
| `UpgradeRequestsChanges` | In-place upgrade + `REQUEST_CHANGES` escalation in `packages/action/src/orchestrate.ts` and `packages/core/src/github.ts` |
| `VerifyLoupeAuthoredDismissal` | `isSameActor` + Loupe-authored dismissal verification in `packages/core/src/github.ts` and `packages/action/src/respond.ts` |
| `CheckHeadBeforeMutate` | `checkPublishable` head-SHA guard in `packages/action/src/orchestrate.ts` |
| `GuardDegradedAndUntouched` | Clean-run and touched-line verification before resolving threads in `packages/core/src/index.ts` |
| `SupersedeReopenedDismissal` | Reopened-thread dismissal superseding in `packages/core/src/github.ts` |

## Checking

```sh
everystate -deadlock -config SpecBroken.cfg Spec.tla  # exit 12 (multiple invariants violated)
everystate -deadlock -config SpecFixed.cfg Spec.tla   # exit 0
```
