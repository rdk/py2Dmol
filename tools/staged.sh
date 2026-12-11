#!/usr/bin/env bash
# RUN A COMMAND ON BUNDLES BUILT FROM THESE SOURCES.
#
#   tools/staged.sh python3 tests/lifetime_browser.py
#   tools/staged.sh node tests/loaders.js
#
# Decision Q2 made the committed bundles release artefacts: only
# `python3 tools/bundle.py release` writes them, in a commit of its own, so on a
# branch they may be older than the sources. Anything that loads
# py2Dmol/resources/bundles/ (the browser tests, the node tests that run a
# bundle, the script the notebook inlines) would then test old bytes. This
# copies the working tree (tracked and untracked files as they are on disk, not
# ignored ones) to a temporary folder, builds the five bundles there from it
# (`tools/bundle.py stage`), runs the command in that copy and removes it.
# Nothing is written into this checkout. tools/check.sh and tests/run.sh run
# themselves this way.
#
# Inside, PY2DMOL_STAGE_OF names this checkout, for what needs the real one:
# tests/paths.py asks its git which files are tracked, and the gate's bench
# stage looks for the sibling checkouts beside it. PY2DMOL_KEEP_STAGE=1 keeps
# the copy, with whatever the command left in it.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [ $# -eq 0 ]; then
  echo "usage: tools/staged.sh COMMAND [ARG...]" >&2
  exit 2
fi
if [ -n "${PY2DMOL_STAGE_OF:-}" ]; then
  exec "$@"   # already in a staged copy, which is what this would make
fi

PARENT="$(mktemp -d "${TMPDIR:-/tmp}/py2dmol-stage.XXXXXX")"
STAGE="$PARENT/$(basename "$ROOT")"
cleanup() {
  if [ -n "${PY2DMOL_KEEP_STAGE:-}" ]; then
    echo "staged.sh: kept $STAGE" >&2
  else
    case "$PARENT" in
      */py2dmol-stage.??????) rm -rf -- "$PARENT" ;;   # only the folder mktemp made
    esac
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

python3 "$ROOT/tools/bundle.py" stage "$STAGE"
cd "$STAGE"
status=0
PY2DMOL_STAGE_OF="$ROOT" "$@" || status=$?
exit "$status"
