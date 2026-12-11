#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

FAST=0
BENCH=0
for arg in "$@"; do
  case "$arg" in
    --fast) FAST=1 ;;
    --bench) BENCH=1 ;;
    *)
      echo "Unknown option: $arg (expected --fast or --bench)" >&2
      exit 2
      ;;
  esac
done

echo "[1/7] Typography & cursor hygiene"
python3 - <<'PY'
import pathlib, re, sys

root = pathlib.Path(".")
em_targets = [
    root / "AGENTS.md",
    root / "docs/PERFORMANCE_ONBOARDING.md",
    root / "docs/SURFACE_PERFORMANCE.md",
    *sorted((root / ".agents").rglob("*")),
    *sorted((root / "examples").glob("*.html")),
    root / "src/parts/camera.js",
    root / "src/parts/embed.js",
    root / "tools/bench.sh",
    root / "tools/check.sh",
    root / "tests/camera_state.js",
    root / "tests/showcase_sync_browser.py",
]
bad = []
for p in em_targets:
    if not p.is_file():
        continue
    text = p.read_text(encoding="utf-8", errors="ignore")
    for idx, line in enumerate(text.splitlines(), 1):
        if "\u2014" in line:
            bad.append(f"{p}:{idx}: contains U+2014 em-dash")
        if p.parent.name == "examples" and re.search(r"cursor\s*:\s*help", line):
            bad.append(f"{p}:{idx}: contains cursor: help")
if bad:
    print("\n".join(bad), file=sys.stderr)
    sys.exit(1)
print("  hygiene: ok")
PY

echo "[2/7] Bundle manifest check"
python3 tools/bundle.py check

# Before anything loads a bundle: the committed bundles are what the sources
# build to. --fast compares the sources with the record the release step
# wrote; the full gate rebuilds all five into a temporary folder (with the
# terser `npm ci` installs) and compares bytes.
echo "[3/7] Bundle freshness: the committed bundles are what the sources build to"
if [ "$FAST" -eq 1 ]; then python3 tools/bundle.py verify --fast; else python3 tools/bundle.py verify; fi

echo "[4/7] BinaryCIF decoder: the committed file is the recorded one"
python3 tools/sync_bcif_lite.py verify

echo "[5/7] Packaging check"
python3 tests/packaging.py

echo "[6/7] Node unit & parity tests"
node tests/bundles.js
node tests/surface_mesher.js
node tests/worker_pool.js
node tests/camera_state.js
node tests/smoke.js
node tests/bcif.js
if [ "$FAST" -eq 1 ]; then node tests/loaders.js --fast; else node tests/loaders.js; fi

if [ "$FAST" -eq 0 ]; then
  echo "[7/7] Headless WebGL2 browser checks"
  python3 tests/layers_browser.py
  python3 tests/showcase_sync_browser.py
  python3 tests/lifetime_browser.py
else
  echo "[7/7] Headless WebGL2 browser checks (skipped via --fast)"
fi

if [ "$BENCH" -eq 1 ]; then
  echo "[bench] Surface CPU benchmark"
  if [ -f "$ROOT/tests/baselines/surface_cpu_baseline.json" ]; then
    node tests/surface_bench.js --check-ref tests/baselines/surface_cpu_baseline.json
  else
    node tests/surface_bench.js
  fi
  BENCH_SUITE="$ROOT/../py2Dmol_bench/bench_suite.py"
  if [ -f "$BENCH_SUITE" ]; then
    PY_PLAYWRIGHT=""
    if [ -x "$ROOT/../uniweave-web/.venv/bin/python" ]; then
      PY_PLAYWRIGHT="$ROOT/../uniweave-web/.venv/bin/python"
    elif python3 -c "import playwright" 2>/dev/null; then
      PY_PLAYWRIGHT="python3"
    fi
    if [ -n "$PY_PLAYWRIGHT" ]; then
      echo "[bench] py2Dmol_bench synced_3up_surface_drag + surface_lifecycle_churn invariant gate"
      "$PY_PLAYWRIGHT" "$BENCH_SUITE" --versions worktree --only synced_3up_surface_drag,surface_lifecycle_churn --gpu auto --assert-invariants
    fi
  fi
fi

echo "check.sh: ALL PASSED"
