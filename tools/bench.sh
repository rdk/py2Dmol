#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

BENCH_DIR="${PY2DMOL_BENCH_DIR:-$ROOT/../py2Dmol_bench}"
CPU_BASELINE="$ROOT/tests/baselines/surface_cpu_baseline.json"

usage() {
  cat <<'EOF'
Usage: ./tools/bench.sh [smoke|quick|full|paired|release] [options]

Tiers:
  smoke    ~6s   CPU surface parity/timing + 4 hot WebGL2 scenarios & invariants
  quick    ~20s  ./tools/check.sh --fast + CPU surface + all WebGL2 scenarios + exact SwiftShader parity
  full     ~1-2m ./tools/check.sh + HW showcase sync + GPU surfaces + suite + N=1,4,9 scaling
  paired   ~10m  Q5 pre-vendor paired gate (20 AB/BA pairs, exact counters, SW tolerance=0, drift ledger)
  release        Multi-repeat cold-process statistical suite with cache resets (bench_release.py)

Options:
  --parent <ref|file>          Parent ref or bundle for paired tier (default: HEAD~1)
  --pairs <N>                  Initial AB/BA pairs for paired tier (default: 20)
  --declared-counters <json>   Pre-declared counter override file for paired/suite counter gate
  --record-drift               Append paired medians into py2Dmol_bench/history/drift_ledger.json
  --compare <ref|latest|file>  Compare against ledger ref (smoke/quick/full, default 'latest') or release JSON
  --no-compare                 Skip ledger comparison on smoke/quick/full
  --max-regression-pct <pct>   Max allowed regression % (default: 20 per Q5 protocol)
  --gpu <auto|metal|egl|vulkan|swiftshader>  GPU backend (default: auto; paired defaults to egl)
  --repeats <N>                Cold-process repeats for release tier (default: 5)
  --cooldown-sec <sec>         Cooldown sleep between release repeats (default: 1.0)
  --sw-surfaces <auto|all|skip>  SwiftShader GPU surface passes during release tier (default: auto)
  --skip-sw-surfaces           Alias for --sw-surfaces skip
  --record                     Append quick/full bench_suite run to ledger and update REPORT.md
  --out-json <path>            Explicit JSON output path for release tier
  --out-md <path>              Explicit Markdown output path for release tier
  --update-cpu-baseline        Regenerate tests/baselines/surface_cpu_baseline.json
EOF
}

TIER="quick"
if [ $# -gt 0 ]; then
  case "$1" in
    smoke|quick|full|paired|release)
      TIER="$1"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
  esac
fi

COMPARE=""
COMPARE_SET=0
NO_COMPARE=0
MAX_REG=""
GPU="auto"
PARENT_REF="HEAD~1"
PAIRS="20"
DECLARED_COUNTERS=""
RECORD_DRIFT=0
REPEATS="5"
COOLDOWN_SEC=""
SW_SURFACES=""
RECORD=0
OUT_JSON=""
OUT_MD=""
UPDATE_CPU=0

while [ $# -gt 0 ]; do
  case "$1" in
    --parent)
      PARENT_REF="${2:?missing --parent value}"
      shift 2
      ;;
    --pairs)
      PAIRS="${2:?missing --pairs value}"
      shift 2
      ;;
    --declared-counters)
      DECLARED_COUNTERS="${2:?missing --declared-counters value}"
      shift 2
      ;;
    --record-drift)
      RECORD_DRIFT=1
      shift
      ;;
    --compare)
      COMPARE="${2:?missing --compare value}"
      COMPARE_SET=1
      shift 2
      ;;
    --no-compare)
      NO_COMPARE=1
      shift
      ;;
    --max-regression-pct)
      MAX_REG="${2:?missing --max-regression-pct value}"
      shift 2
      ;;
    --gpu)
      GPU="${2:?missing --gpu value}"
      shift 2
      ;;
    --repeats)
      REPEATS="${2:?missing --repeats value}"
      shift 2
      ;;
    --cooldown-sec)
      COOLDOWN_SEC="${2:?missing --cooldown-sec value}"
      shift 2
      ;;
    --sw-surfaces)
      SW_SURFACES="${2:?missing --sw-surfaces value}"
      shift 2
      ;;
    --skip-sw-surfaces)
      SW_SURFACES="skip"
      shift
      ;;
    --record)
      RECORD=1
      shift
      ;;
    --out-json)
      OUT_JSON="${2:?missing --out-json value}"
      shift 2
      ;;
    --out-md)
      OUT_MD="${2:?missing --out-md value}"
      shift 2
      ;;
    --update-cpu-baseline)
      UPDATE_CPU=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ "$UPDATE_CPU" -eq 1 ]; then
  echo "[bench] Updating committed CPU summary baseline -> tests/baselines/surface_cpu_baseline.json"
  node tests/surface_bench.js --save-summary "$CPU_BASELINE"
  if [ "$COMPARE_SET" -eq 0 ] && [ "$NO_COMPARE" -eq 0 ] && [ -z "$MAX_REG" ] && [ "$RECORD" -eq 0 ] && [ "$TIER" = "quick" ]; then
    exit 0
  fi
fi

find_playwright_python() {
  if [ -n "${PY2DMOL_BENCH_PYTHON:-}" ] && [ -x "${PY2DMOL_BENCH_PYTHON:-}" ]; then
    echo "$PY2DMOL_BENCH_PYTHON"
    return 0
  fi
  if [ -x "$ROOT/../uniweave-web/.venv/bin/python" ]; then
    echo "$ROOT/../uniweave-web/.venv/bin/python"
    return 0
  fi
  if python3 -c "import playwright" 2>/dev/null; then
    echo "python3"
    return 0
  fi
  return 1
}

PY_PW="$(find_playwright_python || true)"
if [ ! -d "$BENCH_DIR" ] || [ -z "$PY_PW" ]; then
  echo "ERROR: Missing sibling py2Dmol_bench ($BENCH_DIR) or Playwright Python runtime." >&2
  echo "Install Playwright or set PY2DMOL_BENCH_PYTHON / PY2DMOL_BENCH_DIR." >&2
  exit 1
fi

CPU_ARGS=()
if [ -f "$CPU_BASELINE" ]; then
  CPU_ARGS+=(--check-ref "$CPU_BASELINE")
fi

BUNDLE_PATH="$ROOT/py2Dmol/resources/bundles/py2Dmol.embed.min.js"
BUNDLE_ARGS=()
BUILD_SRC_ARGS=()
if python3 "$ROOT/tools/bundle.py" check >/dev/null 2>&1 && [ -f "$BUNDLE_PATH" ]; then
  BUNDLE_SHA="$(python3 -c 'import hashlib, pathlib, sys; print(hashlib.sha256(pathlib.Path(sys.argv[1]).read_bytes()).hexdigest())' "$BUNDLE_PATH")"
  echo "[bench] repo=$ROOT bundle_sha256=$BUNDLE_SHA"
  BUNDLE_ARGS+=(--expect-bundle-sha256 "$BUNDLE_SHA")
  BUILD_SRC_ARGS+=(--build-from-source never)
else
  echo "[bench] repo=$ROOT (source-only tree per Q2; building isolated bundle from src/)"
  BUILD_SRC_ARGS+=(--build-from-source auto)
fi

LEDGER_FILE="$BENCH_DIR/history/benchmarks.jsonl"
SUITE_CMP_ARGS=()
if [ "$NO_COMPARE" -eq 0 ]; then
  if [ "$COMPARE_SET" -eq 1 ]; then
    SUITE_CMP_ARGS+=(--compare "$COMPARE")
  elif [ -f "$LEDGER_FILE" ]; then
    SUITE_CMP_ARGS+=(--compare latest)
  fi
fi

run_cpu_bench() {
  local reg_pct="$1"
  local args=("${CPU_ARGS[@]}")
  if [ "$NO_COMPARE" -eq 0 ] && [ ${#args[@]} -gt 0 ] && [ -n "$reg_pct" ]; then
    args+=(--max-regression-pct "$reg_pct")
  fi
  node tests/surface_bench.js ${args[@]+"${args[@]}"}
}

case "$TIER" in
  smoke)
    REG="${MAX_REG:-20}"
    CPU_REG="${MAX_REG:-25}"
    echo "[bench:smoke] CPU surface parity & timing guard (<= +${CPU_REG}%)"
    run_cpu_bench "$CPU_REG"
    echo "[bench:smoke] Hot 4 WebGL2 scenarios + invariants"
    CMD=(
      "$PY_PW" "$BENCH_DIR/bench_suite.py"
      --versions worktree
      --repo "$ROOT"
      ${BUILD_SRC_ARGS[@]+"${BUILD_SRC_ARGS[@]}"}
      ${BUNDLE_ARGS[@]+"${BUNDLE_ARGS[@]}"}
      --only single_spin_shadowed_large,hover_highlight_sweep,split_2x_direct_group,synced_3up_surface_drag
      --gpu "$GPU"
      --assert-invariants
    )
    if [ ${#SUITE_CMP_ARGS[@]} -gt 0 ]; then
      CMD+=("${SUITE_CMP_ARGS[@]}" --max-regression-pct "$REG")
    fi
    "${CMD[@]}"
    ;;

  quick)
    REG="${MAX_REG:-20}"
    CPU_REG="${MAX_REG:-20}"
    echo "[bench:quick] Unit, packaging & bundle gate (--fast)"
    ./tools/check.sh --fast
    echo "[bench:quick] CPU surface parity & timing guard (<= +${CPU_REG}%)"
    run_cpu_bench "$CPU_REG"
    echo "[bench:quick] Full WebGL2 suite + invariants"
    CMD=(
      "$PY_PW" "$BENCH_DIR/bench_suite.py"
      --versions worktree
      --repo "$ROOT"
      ${BUILD_SRC_ARGS[@]+"${BUILD_SRC_ARGS[@]}"}
      ${BUNDLE_ARGS[@]+"${BUNDLE_ARGS[@]}"}
      --gpu "$GPU"
      --assert-invariants
    )
    if [ ${#SUITE_CMP_ARGS[@]} -gt 0 ]; then
      CMD+=("${SUITE_CMP_ARGS[@]}" --max-regression-pct "$REG")
    fi
    if [ "$RECORD" -eq 1 ]; then
      CMD+=(--record)
    fi
    "${CMD[@]}"
    ;;

  full)
    REG="${MAX_REG:-20}"
    CPU_REG="${MAX_REG:-20}"
    echo "[bench:full] Complete local check suite (SwiftShader browser gates included)"
    ./tools/check.sh
    if [ "$GPU" != "swiftshader" ]; then
      echo "[bench:full] Hardware GPU showcase sync verification (--gpu $GPU)"
      "$ROOT/tools/staged.sh" "$PY_PW" tests/showcase_sync_browser.py --gpu "$GPU"
    fi
    echo "[bench:full] CPU surface parity & timing guard (<= +${CPU_REG}%)"
    run_cpu_bench "$CPU_REG"
    echo "[bench:full] WebGL2 16-case surface micro-benchmark (--strict-pixels)"
    if [ "$GPU" = "swiftshader" ]; then
      "$ROOT/tools/staged.sh" "$PY_PW" tests/surface_gpu_bench.py --no-hw --strict-pixels
    else
      "$ROOT/tools/staged.sh" "$PY_PW" tests/surface_gpu_bench.py --strict-pixels
    fi
    echo "[bench:full] Full WebGL2 suite + 7-mode pixel parity + invariants"
    CMD=(
      "$PY_PW" "$BENCH_DIR/bench_suite.py"
      --versions worktree
      --repo "$ROOT"
      ${BUILD_SRC_ARGS[@]+"${BUILD_SRC_ARGS[@]}"}
      ${BUNDLE_ARGS[@]+"${BUNDLE_ARGS[@]}"}
      --parity-baseline 2328361
      --gpu "$GPU"
      --assert-invariants
    )
    if [ ${#SUITE_CMP_ARGS[@]} -gt 0 ]; then
      CMD+=("${SUITE_CMP_ARGS[@]}" --max-regression-pct "$REG")
    fi
    if [ "$RECORD" -eq 1 ]; then
      CMD+=(--record)
    fi
    "${CMD[@]}"
    echo "[bench:full] Multi-viewer scaling sweep (N=1,4,9 at 300x300 and 600x600)"
    "$PY_PW" "$BENCH_DIR/bench_scaling.py" --versions worktree --repo "$ROOT" ${BUILD_SRC_ARGS[@]+"${BUILD_SRC_ARGS[@]}"} ${BUNDLE_ARGS[@]+"${BUNDLE_ARGS[@]}"} --counts 1,4,9 --sizes 300,600 --gpu "$GPU"
    ;;

  paired)
    REG="${MAX_REG:-20}"
    PAIRED_GPU="$GPU"
    if [ "$PAIRED_GPU" = "auto" ]; then
      PAIRED_GPU="egl"
    fi
    echo "[bench:paired] Q5 pre-vendor paired gate ($PAIRS pairs, gpu=$PAIRED_GPU, parent=$PARENT_REF)"
    CMD=(
      "$PY_PW" "$BENCH_DIR/bench_paired.py"
      --parent "$PARENT_REF"
      --candidate worktree
      --repo "$ROOT"
      --build-from-source auto
      --gpu "$PAIRED_GPU"
      --pairs "$PAIRS"
      --threshold-pct "$REG"
    )
    if [ -n "$DECLARED_COUNTERS" ]; then
      CMD+=(--declared-counters "$DECLARED_COUNTERS")
    fi
    if [ "$RECORD_DRIFT" -eq 1 ]; then
      CMD+=(--record-drift)
    fi
    if [ -n "$OUT_JSON" ]; then
      CMD+=(--out-json "$OUT_JSON")
    fi
    if [ -n "$OUT_MD" ]; then
      CMD+=(--out-md "$OUT_MD")
    fi
    "${CMD[@]}"
    ;;

  release)
    echo "[bench:release] Multi-repeat cold-process statistical release suite (repeats=$REPEATS)"
    CMD=(
      "$PY_PW" "$BENCH_DIR/bench_release.py"
      --version worktree
      --repo "$ROOT"
      ${BUILD_SRC_ARGS[@]+"${BUILD_SRC_ARGS[@]}"}
      ${BUNDLE_ARGS[@]+"${BUNDLE_ARGS[@]}"}
      --repeats "$REPEATS"
      --gpu "$GPU"
      --parity-baseline 2328361
    )
    if [ -n "$COOLDOWN_SEC" ]; then
      CMD+=(--cooldown-sec "$COOLDOWN_SEC")
    fi
    if [ -n "$SW_SURFACES" ]; then
      CMD+=(--sw-surfaces "$SW_SURFACES")
    fi
    if [ "$COMPARE_SET" -eq 1 ]; then
      CMD+=(--compare "$COMPARE")
    fi
    if [ -n "$MAX_REG" ]; then
      CMD+=(--max-regression-pct "$MAX_REG")
    fi
    if [ -n "$OUT_JSON" ]; then
      CMD+=(--out-json "$OUT_JSON")
    fi
    if [ -n "$OUT_MD" ]; then
      CMD+=(--out-md "$OUT_MD")
    fi
    "${CMD[@]}"
    ;;
esac
