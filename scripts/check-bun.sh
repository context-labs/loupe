#!/usr/bin/env bash
# Check whether a compatible Bun binary (>= 1.4.0, < 2.0.0) is already on PATH
# so the composite action can skip oven-sh/setup-bun when runners preinstall it.
# Always exits 0; any missing, unreadable, or incompatible version emits
# skip=false so oven-sh/setup-bun runs as the fallback.
set -euo pipefail

required_major="${LOUPE_REQUIRED_BUN_MAJOR:-1}"
min_minor="${LOUPE_MIN_BUN_MINOR:-4}"

emit() {
  local skip="$1"
  local ver="$2"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf 'skip=%s\nversion=%s\n' "$skip" "$ver" >> "$GITHUB_OUTPUT"
  fi
}

if ! command -v bun >/dev/null 2>&1; then
  echo "bun not found on PATH; running oven-sh/setup-bun"
  emit "false" ""
  exit 0
fi

raw_ver="$(bun --version 2>/dev/null | tr -d '\r\n' || true)"
if [[ "$raw_ver" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)([-+].*)?$ ]]; then
  major="${BASH_REMATCH[1]}"
  minor="${BASH_REMATCH[2]}"
  if [ "$((10#$major))" -eq "$((10#$required_major))" ] && [ "$((10#$minor))" -ge "$((10#$min_minor))" ]; then
    echo "Reusing preinstalled bun ${raw_ver} (>= ${required_major}.${min_minor}.0, < $((required_major + 1)).0.0)"
    emit "true" "$raw_ver"
    exit 0
  fi
  echo "Preinstalled bun ${raw_ver} outside compatible range (${required_major}.${min_minor}.x+); running oven-sh/setup-bun"
  emit "false" "$raw_ver"
  exit 0
fi

echo "Could not parse bun --version output ('${raw_ver}'); running oven-sh/setup-bun"
emit "false" ""
exit 0
