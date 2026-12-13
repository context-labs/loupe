#!/usr/bin/env bash
# Install loupe's production dependencies for the composite action.
#
# A transient registry/cache failure (e.g. a local npm mirror refusing
# connections) used to fail the whole review before main.ts started. Retry up
# to 3 attempts with short backoff; the final attempt targets the public npm
# registry directly in case a configured mirror (NPM_CONFIG_REGISTRY,
# BUN_CONFIG_REGISTRY, .npmrc, bunfig.toml) is the thing that is down.
# --frozen-lockfile --production is kept on every attempt, so the lockfile's
# integrity hashes are still enforced regardless of which registry serves the
# tarballs.
set -euo pipefail

read -r -a delays <<<"${LOUPE_INSTALL_RETRY_DELAYS:-2 5}"
fallback_registry="https://registry.npmjs.org"

for attempt in 1 2 3; do
  if [ "$attempt" -lt 3 ]; then
    if bun install --frozen-lockfile --production; then
      exit 0
    fi
    delay="${delays[$((attempt - 1))]:-2}"
    echo "::warning title=loupe install::bun install failed (attempt ${attempt}/3); retrying in ${delay}s"
    sleep "$delay"
  else
    echo "::warning title=loupe install::bun install failed twice; final attempt against ${fallback_registry} in case a configured registry mirror or cache is unreachable"
    bun install --frozen-lockfile --production --registry "$fallback_registry"
  fi
done
