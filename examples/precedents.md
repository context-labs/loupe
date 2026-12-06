# Review Precedents

Scoped team decisions distilled from past reviews. Each `## <scope>` heading is
matched against changed PR file paths (`global` and `*` apply to every PR).

## global

- Intentional fire-and-forget telemetry calls wrapped in an explicit error logger do not need `await`.

## **/migrations/**

- Backfill scripts that run in a separate post-deploy job may add nullable columns without an inline default.
