#!/usr/bin/env bash
# Fails if any tracked file (including newly staged ones) references an internal registry proxy. Public CI must
# resolve packages only from the public npm/PyPI registries.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
PATTERN='databricks\.com|npm-proxy|pypi-proxy'
if git grep -nIiE "$PATTERN" -- . ':!scripts/check-hygiene.sh' ; then
  echo "check-hygiene: forbidden internal registry reference found (see above)" >&2
  exit 1
fi
echo "check-hygiene: ok"
