import type { Octokit } from "@octokit/rest";

export type PullRef = {
  readonly owner: string;
  readonly repo: string;
  readonly pull_number: number;
};

/** Login the workflow token posts as when `GET /user` is unavailable to it. */
const ACTIONS_BOT_LOGIN = "github-actions[bot]";
const selfLogins = new WeakMap<Octokit, Promise<string>>();

function isIntegrationForbiddenError(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  if (status === 403) return true;
  if (status !== undefined) return false;
  const message = err instanceof Error ? err.message : String(err);
  return /resource not accessible by integration/i.test(message);
}

/**
 * The login loupe's own comments and reviews carry. A PAT or app user token
 * answers `GET /user`; the default Actions token cannot, and posts as
 * github-actions[bot]. Marker text alone is not proof of authorship: a human
 * quoting loupe output carries the marker too, so every "is this mine" check
 * pairs the marker with this login.
 *
 * Only falls back to `github-actions[bot]` on HTTP 403 (installation /
 * GITHUB_TOKEN auth). Transient 5xx, 401, or network errors are never cached
 * as `github-actions[bot]` and are evicted so subsequent calls retry.
 */
export function getSelfLogin(octokit: Octokit): Promise<string> {
  let cached = selfLogins.get(octokit);
  if (!cached) {
    cached =
      typeof octokit.users?.getAuthenticated === "function"
        ? octokit.users
            .getAuthenticated()
            .then((r) => {
              const login = r?.data?.login;
              if (typeof login === "string" && login.trim().length > 0) {
                return login;
              }
              selfLogins.delete(octokit);
              throw new Error("Authenticated GitHub user login was empty");
            })
            .catch((err: unknown) => {
              if (isIntegrationForbiddenError(err)) {
                return ACTIONS_BOT_LOGIN;
              }
              selfLogins.delete(octokit);
              throw err;
            })
        : Promise.resolve(ACTIONS_BOT_LOGIN);
    selfLogins.set(octokit, cached);
  }
  return cached;
}

/**
 * Strict self-login lookup for security-sensitive provenance checks.
 * Only falls back to `github-actions[bot]` when `GET /user` specifically
 * returns HTTP 403 (installation / GITHUB_TOKEN auth). Any other failure
 * (401, 5xx, network timeout, missing client method) fails closed so an
 * unexpected auth outage never silently aliases onto `github-actions[bot]`.
 */
export async function getStrictSelfLogin(
  octokit: Octokit,
): Promise<
  | { readonly ok: true; readonly login: string }
  | { readonly ok: false; readonly reason: string }
> {
  if (typeof octokit.users?.getAuthenticated !== "function") {
    return { ok: false, reason: "self-login-unavailable" };
  }
  try {
    const res = await octokit.users.getAuthenticated();
    const login = res?.data?.login;
    if (typeof login === "string" && login.trim().length > 0) {
      return { ok: true, login };
    }
    return { ok: false, reason: "self-login-empty" };
  } catch (err: unknown) {
    const status = (err as { status?: unknown } | null)?.status;
    if (status === 403) {
      return { ok: true, login: ACTIONS_BOT_LOGIN };
    }
    return { ok: false, reason: "self-login-failed" };
  }
}

function stripBotSuffix(login: string): string {
  return login.toLowerCase().replace(/\[bot\]$/, "");
}

/** Strict case-insensitive login equality (never conflates `name` with `name[bot]`). */
export function isExactActor(
  login: string | null | undefined,
  self: string,
): boolean {
  if (!login || !self) return false;
  return login.toLowerCase() === self.toLowerCase();
}

/** True when `login` identifies the same actor as `self` (accounting for GraphQL omitting `[bot]`). */
export function isSameActor(
  login: string | null | undefined,
  self: string,
): boolean {
  if (!login) return false;
  if (login.toLowerCase() === self.toLowerCase()) return true;
  const loginIsBot = /\[bot\]$/i.test(login);
  const selfIsBot = /\[bot\]$/i.test(self);
  if (loginIsBot !== selfIsBot) {
    return stripBotSuffix(login) === stripBotSuffix(self);
  }
  return false;
}

/** True when a login belongs to a GitHub App / Actions bot rather than a human user. */
export function isBotLogin(login: string): boolean {
  const lower = login.toLowerCase();
  return lower.endsWith("[bot]") || lower === "github-actions";
}
