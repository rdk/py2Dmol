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

# THE GATE TESTS THE BYTES IT BUILDS (decision Q2). It runs in a staged copy of
# this working tree whose five bundles tools/staged.sh has just built from the
# sources under test, so nothing below loads a committed bundle, which on a
# branch may be older than the sources, and nothing is written into this
# checkout. Whether the committed bundles are current is the release check's
# question: `python3 tools/bundle.py verify`, which CI runs on main, on tags and
# on pull requests into main. Here it is only reported.
if [ -z "${PY2DMOL_STAGE_OF:-}" ]; then
  if python3 tools/bundle.py verify --fast >/dev/null 2>&1; then
    echo "The committed bundles match the sources (python3 tools/bundle.py verify --fast)."
  else
    echo "Note: the committed bundles are not what these sources build to. That is expected"
    echo "on a branch; main and tags need a release commit (python3 tools/bundle.py release)."
  fi
  exec "$ROOT/tools/staged.sh" bash tools/check.sh "$@"
fi
# The checkout this copy was made from: the sibling checkouts are beside it.
REAL_ROOT="$PY2DMOL_STAGE_OF"

echo "[1/8] Typography & cursor hygiene"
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
    root / "tools/staged.sh",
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

echo "[2/8] Bundle manifest check"
python3 tools/bundle.py check

# Before anything loads a bundle: the bundles in this staged copy were built
# from its sources a moment ago. This is the cheap proof that they were, and
# that nothing changed the sources since.
echo "[3/8] Bundles under test: built from these sources"
python3 tools/bundle.py verify --fast

echo "[4/8] Bundle free-variable check"
if [ "$FAST" -eq 1 ]; then
  FREE_TARGETS="$(python3 - "$REAL_ROOT" <<'PY'
import os, subprocess, sys
sys.path.insert(0, os.path.join(os.getcwd(), "tools"))
import bundle

repo = sys.argv[1]
changed = set()
r = subprocess.run(["git", "-C", repo, "status", "--porcelain"], capture_output=True, text=True)
if r.returncode == 0:
    for line in r.stdout.splitlines():
        path = line[3:].split(" -> ")[-1].strip()
        if path:
            changed.add(path)
if not changed:
    r2 = subprocess.run(["git", "-C", repo, "diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"], capture_output=True, text=True)
    if r2.returncode == 0:
        changed.update(line.strip() for line in r2.stdout.splitlines() if line.strip())

if any(p in ("tools/free_vars.js", "tools/bundle.py", "tools/check.sh") for p in changed):
    targets = list(bundle.BUNDLES)
else:
    js_changed = {p for p in changed if p.endswith(".js") and p.startswith("src/")}
    if js_changed:
        targets = [t for t in bundle.BUNDLES if js_changed & set(bundle.bundle_paths(t))]
    else:
        targets = []
print(",".join(targets))
PY
)"
  if [ -n "$FREE_TARGETS" ]; then
    node tools/free_vars.js --bundles --targets "$FREE_TARGETS"
  else
    echo "  (no src/*.js or tool changes in fast mode; full gate scans all 5 bundles)"
  fi
else
  node tools/free_vars.js --bundles
fi

echo "[5/8] BinaryCIF decoder: the committed file is the recorded one"
python3 tools/sync_bcif_lite.py verify

echo "[6/8] Packaging check"
python3 tests/packaging.py

echo "[7/8] Node unit & parity tests"
node tests/bundles.js
node tests/surface_mesher.js
node tests/worker_pool.js
node tests/camera_state.js
node tests/host_interface.js
node tests/smoke.js
node tests/bcif.js
if [ "$FAST" -eq 1 ]; then node tests/loaders.js --fast; else node tests/loaders.js; fi

if [ "$FAST" -eq 0 ]; then
  echo "[8/8] Headless WebGL2 browser & Python live stream checks"
  python3 tests/layers_browser.py
  python3 tests/showcase_sync_browser.py
  python3 tests/lifetime_browser.py
  python3 tests/clip_sync_draws_browser.py
  python3 tests/live_python.py
else
  echo "[8/8] Headless WebGL2 browser & Python live stream checks (skipped via --fast)"
fi

if [ "$BENCH" -eq 1 ]; then
  echo "[bench] Surface CPU benchmark"
  if [ -f "$ROOT/tests/baselines/surface_cpu_baseline.json" ]; then
    node tests/surface_bench.js --check-ref tests/baselines/surface_cpu_baseline.json
  else
    node tests/surface_bench.js
  fi
  BENCH_SUITE="${PY2DMOL_BENCH_DIR:-$REAL_ROOT/../py2Dmol_bench}/bench_suite.py"
  if [ -f "$BENCH_SUITE" ]; then
    PY_PLAYWRIGHT=""
    if [ -n "${PY2DMOL_BENCH_PYTHON:-}" ] && [ -x "${PY2DMOL_BENCH_PYTHON:-}" ]; then
      PY_PLAYWRIGHT="$PY2DMOL_BENCH_PYTHON"
    elif [ -x "$REAL_ROOT/../uniweave-web/.venv/bin/python" ]; then
      PY_PLAYWRIGHT="$REAL_ROOT/../uniweave-web/.venv/bin/python"
    elif python3 -c "import playwright" 2>/dev/null; then
      PY_PLAYWRIGHT="python3"
    fi
    if [ -n "$PY_PLAYWRIGHT" ]; then
      BUNDLE_PATH="$ROOT/py2Dmol/resources/bundles/py2Dmol.embed.min.js"
      BUNDLE_SHA="$(python3 -c 'import hashlib, pathlib, sys; print(hashlib.sha256(pathlib.Path(sys.argv[1]).read_bytes()).hexdigest())' "$BUNDLE_PATH")"
      echo "[bench] repo=$ROOT bundle_sha256=$BUNDLE_SHA"
      echo "[bench] py2Dmol_bench synced_3up_surface_drag + surface_lifecycle_churn invariant gate"
      "$PY_PLAYWRIGHT" "$BENCH_SUITE" --versions worktree --repo "$ROOT" --expect-bundle-sha256 "$BUNDLE_SHA" --only synced_3up_surface_drag,surface_lifecycle_churn --gpu auto --assert-invariants
    fi
  fi
fi

echo "check.sh: ALL PASSED"
