# Credentials

loupe resolves the secrets a harness needs through an ordered **provider chain**;
the first provider to return a value for a key wins. Resolved values are
supplied to the harness runtime (injected into the subprocess env for `whip`,
`claude`, and `codex`, or passed directly in-process to `pi`).

## Providers

Set the chain with `--providers` (CLI) or `LOUPE_CREDENTIAL_PROVIDERS` (Action),
comma-separated:

| Provider | Reads from |
|---|---|
| `env` | `process.env` (default; works with plain CI secrets). |
| `dotenv` | a `.env` file (missing file is not an error). |
| `infisical` | the Infisical CLI (`infisical secrets get`), with `--infisical-env` / `--infisical-project`. |

Add your own by implementing `CredentialProvider` (`{ name, get(key) }`) from
`@loupe/credentials`.

## Per-harness auth

Each harness declares `credentialKeys` — the env vars it wants forwarded:

| Harness | Keys | Notes |
|---|---|---|
| `pi` (default) | See [Pi forwarded provider keys](#pi-forwarded-provider-keys) (22 built-in env vars + custom `pi`/`whip` `apiKeyEnv` vars) | In-process multi-provider harness (no CLI install). Also forwards every `apiKeyEnv` declared on `pi.provider` and `pi.providers[]` (or legacy `whip` alias, subject to the same HTTPS, `LOUPE_ALLOWED_PROVIDER_HOSTS`, and forbidden-env-prefix guards below). |
| `whip` | (none) | Opt-in via `harness: "whip"` / `--harness whip`. With a `.loupe.json` `pi` (or legacy `whip`) block, loupe forwards each env var named by `provider.apiKeyEnv` and `providers[].apiKeyEnv` (e.g. `INFERENCE_API_KEY`, `LITELLM_API_KEY`) into the whip subprocess. Without a block, whip uses its own local login (`~/.whip`); inference.net is its built-in default provider. |
| `claude` | `ANTHROPIC_API_KEY` | Falls back to the local `claude` login if the key is absent. |
| `codex` | `OPENAI_API_KEY`, `CODEX_API_KEY` | Runs in a fresh temporary `HOME`/`CODEX_HOME`, so existing local `~/.codex/auth.json` logins are not inherited; a forwarded `CODEX_API_KEY` or `OPENAI_API_KEY` (mirrored to `CODEX_API_KEY` when `CODEX_API_KEY` is unset/empty) is required. |

### Pi forwarded provider keys

`PI_CREDENTIAL_KEYS` forwards all built-in provider credentials below (plus any custom `pi.provider.apiKeyEnv` / `whip.provider.apiKeyEnv` when configured):

| Provider | Forwarded env vars |
|---|---|
| `anthropic` | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_OAUTH_TOKEN` |
| `openai` | `OPENAI_API_KEY` |
| `google` (alias `gemini`) | `GEMINI_API_KEY`, `GOOGLE_API_KEY` |
| `openrouter` | `OPENROUTER_API_KEY` |
| `xai` | `XAI_API_KEY` |
| `deepseek` | `DEEPSEEK_API_KEY` |
| `groq` | `GROQ_API_KEY` |
| `together` | `TOGETHER_API_KEY` |
| `fireworks` | `FIREWORKS_API_KEY` |
| `mistral` | `MISTRAL_API_KEY` |
| `moonshotai` | `MOONSHOT_API_KEY`, `MOONSHOTAI_API_KEY` |
| `cerebras` | `CEREBRAS_API_KEY` |
| `amazon-bedrock` (alias `bedrock`) | `AWS_BEARER_TOKEN_BEDROCK` (bearer auth), `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` (SigV4 IAM auth) |
| Custom (`pi.provider` / `pi.providers` or legacy `whip.*`) | `INFERENCE_API_KEY`, `LITELLM_API_KEY` (and any env var named by `provider.apiKeyEnv` or `providers[].apiKeyEnv`) |

### Pi model routing (`harness: "pi"`, default)

`pi` resolves each model spec independently so `ensemble` and `verifyModel` can mix providers in a single review:

- **Custom provider panel (`pi` block, or legacy `whip` alias):** if a model uses `<provider>:<model>` or `<provider>/<model>` matching `provider` or any entry in `providers[]`, or matches a plain model ID declared in `models`, `provider.models`, or `providers[].models`, Pi routes it to that custom provider's `baseUrl` using its `apiKeyEnv` (custom providers take precedence over built-in inference for declared model IDs).
- **Built-in providers (`provider:model` or `provider/model`):** routes directly to `anthropic`, `openai`, `google` (alias `gemini`), `openrouter`, `xai`, `amazon-bedrock` (alias `bedrock`), etc. using that provider's forwarded API key. When no `pi`/`whip` provider block is configured and `INFERENCE_API_KEY` is set without `MOONSHOT_API_KEY` / `MOONSHOTAI_API_KEY`, `moonshotai/*` models (including the default `moonshotai/kimi-k3.1-pro`) automatically route through `https://api.inference.net/v1`.
- **Plain model IDs (e.g. `claude-sonnet-4-6`, `gpt-5.4`):** matched against declared custom providers first, then built-in providers, falling back to `provider` when configured.
- **Optional `pi` tuning fields (also accepted under legacy `whip`):** `.loupe.json` `pi` accepts `providers` (additional custom OpenAI-compatible providers), `fallbackModels` (ordered list of fallback model specs Pi switches to monotonically after bounded per-turn transient 429/5xx/network retries), `compat` (default OpenAI-completions compatibility overrides), `modelOverrides` (map of model ID to `{ contextWindow?, maxTokens?, compactionMaxTokens?, compat? }`), and provider-wide `contextWindow` / `maxTokens` defaults for newly released or custom models. Programmatic callers can also pass `fallbackModels` and `cacheRetention` (`"none" | "short" | "long"`) on `HarnessContext` or configure retries and timeouts via `PiHarnessOptions`.

Resolution is **best-effort**: loupe forwards whatever keys the chain can supply
and does not hard-fail on a missing one: locally logged-in harnesses (`whip`,
`claude`) self-auth from their own local login, while `codex` runs in a fresh
temporary `HOME`/`CODEX_HOME` (ignoring local `~/.codex/auth.json`) and
therefore requires a forwarded `CODEX_API_KEY` or `OPENAI_API_KEY` (which loupe
mirrors to `CODEX_API_KEY`). A genuinely missing key surfaces as the harness's
own auth error (visible at `LOG_LEVEL=debug`).

> **Note for `@loupe <question>` and `@loupe fix`:** PR-comment chat and fix
> commands always run through the shell-free in-process `pi` harness even when
> `whip`, `claude`, or `codex` is configured. Local CLI logins (`~/.whip`,
> `~/.claude`) are not used on those paths: configure API keys via the
> credential chain (`INFERENCE_API_KEY` for config-less `pi`/`whip` with the default model,
> `pi.provider.apiKeyEnv` / `whip.provider.apiKeyEnv` when a provider block is configured,
> `ANTHROPIC_API_KEY`, or `OPENAI_API_KEY` / `CODEX_API_KEY`, which Loupe
> mirrors to `OPENAI_API_KEY` for `codex`).

## In CI

The harness runs on the runner, so its key must reach the job env. With a `pi`
(or legacy `whip`) provider block, expose every var named by `provider.apiKeyEnv`
and `providers[].apiKeyEnv` (e.g. `INFERENCE_API_KEY`, `LITELLM_API_KEY`, via
Infisical or plain secrets) to the job; loupe forwards all configured provider
`apiKeyEnv` vars into `pi` and the `whip` subprocess (other harnesses get the
keys in their `credentialKeys`).
A `pi`/`whip` provider block also needs `LOUPE_ALLOWED_PROVIDER_HOSTS` set to
list every configured provider host (comma-separated, fail closed; see below).
See [github-action.md](github-action.md).

## Repo-supplied provider block (`.loupe.json` `pi` / `whip`)

`.loupe.json` (or `.loupe/config.json`) is read from the checked-out PR head or
local repo, so on a fork/untrusted PR or an MCP workspace the `pi.provider` /
`pi.providers[]` (or legacy `whip` alias) blocks may be attacker-controlled.
They select where model traffic goes (`baseUrl`) and which env var's value is
sent as the credential (`apiKeyEnv`).

Unconditional config-schema rules (enforced everywhere, including direct local
CLI, GitHub Action, and `loupe mcp`, across both `provider` and `providers[]`;
setting both `pi` and `whip` simultaneously is also rejected):

- `baseUrl` must be an `https:` URL.
- `apiKeyEnv` must be an env-var name (`[A-Z][A-Z0-9_]*`) and may not name an
  infrastructure or workstation secret (`BLOCKED_API_KEY_ENVS`: `GITHUB_*`,
  `GH_*`, `ACTIONS_*`, `RUNNER_*`, `AWS_*`, `AZURE_*`, `GOOGLE_*`, `GCP_*`,
  `INFISICAL_*`, `LOUPE_*`, `SSH_*`, `NPM_*`, `NODE_AUTH_TOKEN`, `KUBE*`,
  `VAULT_*`, `CLOUDFLARE_*`, `SLACK_*`, `LINEAR_*`, `STRIPE_*`, `DATABASE_URL`,
  `PGPASSWORD`, `POSTGRES_*`, `TAILSCALE_*`, `TS_AUTHKEY`, `GITLAB_*`,
  `CI_JOB_TOKEN`, `CI_REGISTRY_PASSWORD`, `SENTRY_*`, `WHIP_HOME`, `CODEX_HOME`, `HOME`, `PATH`, `LD_*`, `DYLD_*`,
  `NODE_OPTIONS`, `BUN_OPTIONS`). Those variables may be present in the runner or workstation env
  but are never a model-provider key, and naming one would send it to `baseUrl`.

Additional `ProviderGuard` (`WhipGuard`) rules enforced in **GitHub Action**, **`loupe mcp`**,
**auto-discovered `.loupe.json` / `.loupe/config.json` files in `loupe local`
and `loupe fix`**, and **any `--config` path resolving inside the PR checkout
during `loupe fix <pr>`** (which always attach a `ProviderGuard`, checked across
every provider in `provider` and `providers[]` of the `pi` or legacy `whip`
block, alongside a defense-in-depth re-check of `BLOCKED_API_KEY_ENVS`):

- `baseUrl` must not contain embedded credentials (`username`/`password`) and
  may not target private, loopback, link-local, metadata, or local network
  addresses (including IPv6-mapped, IPv4-translated, NAT64, and 6to4 IPv4
  addresses; checked lexically on the URL hostname without DNS resolution).
- Host allow-list: env `LOUPE_ALLOWED_PROVIDER_HOSTS` (comma-separated,
  or via `--allowed-provider-hosts` for `loupe mcp`, `loupe local`, `loupe eval`,
  and `loupe fix`). **Set** -> every configured provider `baseUrl` host must be a
  member or the run fails. **Unset/empty** -> any repo-supplied `pi` or `whip`
  block is refused (fail closed); set `LOUPE_ALLOWED_PROVIDER_HOSTS` or pass
  `--allowed-provider-hosts` to list every configured host before use. In
  `loupe local`, `loupe eval`, and `loupe fix`, `LOUPE_ALLOWED_PROVIDER_HOSTS`
  from `process.env` is ignored (fail closed) whenever a Bun auto-loaded `.env*`
  file in the working directory or checkout defines
  `LOUPE_ALLOWED_PROVIDER_HOSTS`; pass `--allowed-provider-hosts` on the CLI
  instead.

Explicit operator-owned `--config` files outside a checkout (or passed directly
to `loupe review`, `loupe local`, `loupe fix --findings`, or `loupe eval` when
outside `--repo-dir`, `cwd`, and their enclosing Git checkout roots without
`--allowed-provider-hosts`, provided Git checkout root discovery succeeds) skip
`ProviderGuard` (host allow-list, embedded-credential, and private/local-address
checks) while still enforcing the config schema's `https:` and
`BLOCKED_API_KEY_ENVS` rules.
