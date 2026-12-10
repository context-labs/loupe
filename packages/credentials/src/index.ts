import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

/**
 * A source of secrets. Providers are tried in order; the first to return a
 * value for a key wins. Keep them dumb: given a key, return a value or
 * undefined. No caching, no precedence logic — the chain owns precedence.
 */
export type CredentialProvider = {
  readonly name: string;
  get(key: string): Promise<string | undefined>;
};

const VALID_SECRET_KEY_RE = /^[A-Z0-9_]+$/i;
const INFISICAL_TIMEOUT_MS = 10_000;

/** Reads from `process.env`. Empty strings are treated as missing. */
export function envProvider(): CredentialProvider {
  return {
    name: "env",
    get(key) {
      const value = process.env[key];
      return Promise.resolve(value && value.length > 0 ? value : undefined);
    },
  };
}

/**
 * Reads `KEY=value` (and optional `export KEY=value`) lines from a dotenv
 * file. Missing file is not an error: it just yields nothing, so an absent
 * `.env` doesn't break CI. Empty values are treated as missing.
 */
export function dotenvProvider(path = ".env"): CredentialProvider {
  let parsed: Record<string, string> | undefined;
  const load = (): Record<string, string> => {
    if (parsed) return parsed;
    parsed = Object.create(null) as Record<string, string>;
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      return parsed;
    }
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const body = trimmed.replace(/^export\s+/, "");
      const eq = body.indexOf("=");
      if (eq === -1) continue;
      const k = body.slice(0, eq).trim();
      if (!k) continue;
      let v = body.slice(eq + 1).trim();
      if (
        v.length >= 2 &&
        ((v.startsWith('"') && v.endsWith('"')) ||
          (v.startsWith("'") && v.endsWith("'")))
      ) {
        v = v.slice(1, -1);
      }
      if (v.length > 0) {
        parsed[k] = v;
      } else {
        delete parsed[k];
      }
    }
    return parsed;
  };
  return {
    name: `dotenv(${path})`,
    get(key) {
      const value = load()[key];
      return Promise.resolve(value && value.length > 0 ? value : undefined);
    },
  };
}

/**
 * Reads a secret via the Infisical CLI (`infisical secrets get --plain -- <KEY>`).
 * Requires the CLI to be authenticated in the environment. Open-source
 * consumers can drop it and supply their own provider.
 */
export function infisicalProvider(
  opts: { env?: string; projectId?: string } = {},
): CredentialProvider {
  let binaryMissing = false;
  return {
    name: "infisical",
    get(key) {
      if (binaryMissing || !VALID_SECRET_KEY_RE.test(key)) {
        return Promise.resolve(undefined);
      }
      const args = ["secrets", "get", "--plain"];
      if (opts.env) args.push("--env", opts.env);
      if (opts.projectId) args.push("--projectId", opts.projectId);
      args.push("--", key);
      const res = spawnSync("infisical", args, {
        encoding: "utf8",
        timeout: INFISICAL_TIMEOUT_MS,
      });
      if ((res.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        binaryMissing = true;
        return Promise.resolve(undefined);
      }
      if (res.error || res.status !== 0) return Promise.resolve(undefined);
      const value = res.stdout.trim();
      return Promise.resolve(value.length > 0 ? value : undefined);
    },
  };
}

/**
 * Resolve each key against the provider chain, first non-empty hit wins. Keys
 * that no provider can supply are omitted (callers decide what's required).
 */
export async function resolveCredentials(
  keys: readonly string[],
  providers: readonly CredentialProvider[],
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const key of keys) {
    for (const provider of providers) {
      const value = await provider.get(key);
      if (value !== undefined && value.length > 0) {
        out[key] = value;
        break;
      }
    }
  }
  return out;
}
