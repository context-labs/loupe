/**
 * Minimal non-secret environment variables needed by read-only local tool
 * subprocesses (`everystate`, `rg`, `grep`). Keeping this list tiny ensures
 * zero GitHub tokens, OIDC request tokens, or provider API keys leak to
 * external binaries.
 */
export const MINIMAL_TOOL_ENV_SAFELIST = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "USER",
] as const;

/**
 * Non-secret runtime/build environment variables forwarded to base-workflow
 * verification commands (`verifyCommand` in `@loupe/core` and `runFixVerify`
 * in `@loupe/action`). Explicitly excludes `GITHUB_TOKEN`, `GITHUB_ENV`,
 * `ACTIONS_ID_TOKEN_REQUEST_TOKEN`, `ACTIONS_ID_TOKEN_REQUEST_URL`, and
 * provider API keys so PR-branch build/typecheck hooks cannot read workflow
 * secrets or mint OIDC tokens.
 */
export const VERIFY_ENV_SAFELIST = [
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "TERM",
  "CI",
  "NODE_ENV",
  "NO_COLOR",
  "FORCE_COLOR",
  "GOMEMLIMIT",
  "NODE_OPTIONS",
  "BUN_INSTALL",
  "GOPATH",
  "GOROOT",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
] as const;

/** Build a child-process env containing only the safelisted keys present in `source`. */
export function safelistEnv(
  keys: readonly string[],
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** Minimal sanitized env for external read-only CLI tools (`everystate`, `rg`, `grep`). */
export function minimalToolEnv(
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return safelistEnv(MINIMAL_TOOL_ENV_SAFELIST, source);
}

/** Sanitized runtime/build env for `verifyCommand` subprocesses. */
export function verifyCommandEnv(
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return safelistEnv(VERIFY_ENV_SAFELIST, source);
}
