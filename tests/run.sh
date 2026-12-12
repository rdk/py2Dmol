#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

# Always test bundles built from the working tree's sources (decision Q2).
if [ -z "${PY2DMOL_STAGE_OF:-}" ]; then
  exec tools/staged.sh python3 tests/run.py "$@"
fi

exec python3 tests/run.py "$@"
