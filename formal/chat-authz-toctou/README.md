# Chat Authorization TOCTOU Model (`formal/chat-authz-toctou`)

Formal TLA+ model of the verify-to-chat secret-load window in `.github/workflows/loupe-chat-run.yml`.

## Scope and Invariant

- **Invariant `CurrentAuthorizationRequired`**: `secretsLoaded => authorizedAtSecretLoad` under inter-job and setup-step revocation events (`RevokeBetweenJobs` and `RevokeDuringSetup`).
- **Guarantee modeled**: This is a **late post-setup re-check** guarantee. Moving `actions/checkout` and `Install everystate` ahead of the live authorization check (collaborator write permission, non-bot check, comment binding, and same-repo PR check) eliminates both the inter-job runner-scheduling window and the multi-second checkout/download window prior to `Infisical/secrets-action`.
- **Residual limit**: Because GitHub Actions runs `actions/github-script` and `Infisical/secrets-action` as sequential steps, a sub-second revocation between the final GitHub API check and OIDC token issuance remains outside workflow-level atomicity and would require enforcement at the OIDC issuer itself.

## Configurations

- `SpecFixed.cfg` (`RecheckInChat = TRUE`, `RecheckAfterSetup = TRUE`): `chat` runs checkout and tool setup first, then immediately re-verifies live collaborator permission, non-bot status, comment binding, and same-repo PR head right before loading secrets. Passes `everystate -deadlock` with exit `0`.
- `SpecBrokenNoChatRecheck.cfg` (`RecheckInChat = FALSE`, `RecheckAfterSetup = FALSE`): fails with exit `12` when collaborator access is revoked between `verify` and `chat`.
- `SpecBrokenRecheckBeforeSetup.cfg` (`RecheckInChat = TRUE`, `RecheckAfterSetup = FALSE`): fails with exit `12` when collaborator access is revoked during checkout/setup between an early re-check and `LoadSecrets`.
