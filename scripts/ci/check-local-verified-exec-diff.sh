#!/usr/bin/env bash
set -euo pipefail

# Check committed source-only 01D2B1 diff. No workflow calls this script.
if [[ $# != 2 || ! $1 =~ ^[0-9a-f]{40}$ || ! $2 =~ ^[0-9a-f]{40}$ ]]; then
  echo 'usage: bash scripts/ci/check-local-verified-exec-diff.sh BASE_SHA HEAD_SHA' >&2
  exit 2
fi
base=$(git rev-parse --verify "$1^{commit}")
head=$(git rev-parse --verify "$2^{commit}")
cd "$(git rev-parse --show-toplevel)"
readonly vendor='src/infrastructure/model/local-isolation/vendor/rfc6234-sha256.h'
readonly expected='294f3701abc35c7ffd1a73e1c56ab1a28c0efc000b04defcf716d43b6cdc82dd'

# Preserve the upstream RFC6234 bytes (including its final blank line). This
# exact path alone is exempt from whitespace checks, never from byte checks.
entry=$(git ls-tree "$head" -- "$vendor")
IFS=$'\t' read -r metadata actual_path <<< "$entry"
if [[ $actual_path != "$vendor" || ! $metadata =~ ^100644\ blob\ [0-9a-f]{40}$ ]]; then
  echo 'vendor must be a regular non-executable Git blob' >&2
  exit 1
fi
actual=$(git cat-file blob "$head:$vendor" | sha256sum)
if [[ ${actual%% *} != "$expected" ]]; then
  echo 'vendor SHA-256 mismatch' >&2
  exit 1
fi
git diff --check "$base" "$head" -- . ":(exclude,literal)$vendor"
echo 'Exact vendored bytes and non-vendor diff checks: PASS'
