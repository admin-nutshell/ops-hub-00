#!/usr/bin/env bash
# t98-gate.test.sh — behavioural test for scripts/t98-gate.sh (ADR-0012 follow-up).
#
# Runs the REAL gate script against a stubbed `gh` (no network, no credentials)
# and checks the cost-only-failure handling. Requires bash and jq (jq is also a
# requirement of the gate script itself). Run: bash scripts/t98-gate.test.sh
#
# The stub answers the three gh calls the gate makes:
#   gh run list ...                      -> one completed schedule run (canned JSON)
#   gh run view ID --json jobs --jq <Reset...>   -> reset-step conclusion (success)
#   gh run view ID --json jobs --jq <failure...> -> failed step names, one per line
#                                                   (what `--jq` would print), or exit 1
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GATE="$HERE/t98-gate.sh"
command -v jq >/dev/null 2>&1 || { echo "SKIP: jq not installed"; exit 0; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin"

cat > "$TMP/bin/gh" <<'STUB'
#!/usr/bin/env bash
if [ "$1" = "run" ] && [ "$2" = "list" ]; then
  cat "$STUB_RUNS_JSON"
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "view" ]; then
  FILTER=""
  while [ $# -gt 0 ]; do
    if [ "$1" = "--jq" ]; then FILTER="$2"; fi
    shift
  done
  case "$FILTER" in
    *"Reset sentinel ticket"*) printf '%s\n' "success"; exit 0 ;;
    *failure*)
      [ "${STUB_VIEW_FAIL:-0}" = "1" ] && { echo "gh: HTTP 502" >&2; exit 1; }
      printf '%s' "${STUB_FAILED_NAMES:-}"
      exit 0 ;;
  esac
fi
echo "stub gh: unexpected call: $*" >&2
exit 99
STUB
chmod +x "$TMP/bin/gh"

PASS=0
FAIL=0

make_runs() { # $1 = conclusion, $2 = createdAt
  printf '[{"databaseId":111,"conclusion":"%s","status":"completed","createdAt":"%s","event":"schedule"}]\n' "$1" "$2" > "$TMP/runs.json"
}

run_gate() { # sets OUT and RC
  OUT=$(PATH="$TMP/bin:$PATH" STUB_RUNS_JSON="$TMP/runs.json" T98_REPO="o/r" bash "$GATE" 2>&1) && RC=0 || RC=$?
}

expect() { # $1 name, $2 expected rc, $3 warning expected (yes/no)
  local ok=1
  [ "$RC" -eq "$2" ] || ok=0
  if [ "$3" = "yes" ]; then
    printf '%s' "$OUT" | grep -q '::warning::T-98 gate: the monitor' || ok=0
  else
    printf '%s' "$OUT" | grep -q '::warning::T-98 gate: the monitor' && ok=0
  fi
  if [ "$ok" -eq 1 ]; then
    PASS=$((PASS + 1)); echo "PASS: $1"
  else
    FAIL=$((FAIL + 1)); echo "FAIL: $1 (rc=$RC, wanted $2, warning wanted: $3)"; printf '%s\n' "$OUT" | sed 's/^/    | /'
  fi
}

NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
OLD="$(date -u -d '-50 hours' +%Y-%m-%dT%H:%M:%SZ)"
COST="Assert run-bound AI cost rows exist for the sentinel ticket (ADR-0012)"
POLL="Poll for the downstream chain to complete (state='responded')"

make_runs success "$NOW"
unset STUB_FAILED_NAMES STUB_VIEW_FAIL
run_gate; expect "all steps succeeded: unchanged, passes silently" 0 no

make_runs failure "$NOW"
STUB_FAILED_NAMES="$COST"$'\n'; export STUB_FAILED_NAMES
run_gate; expect "cost-only failure: warns and continues (exit 0)" 0 yes

STUB_FAILED_NAMES="$COST"$'\n'"$POLL"$'\n'; export STUB_FAILED_NAMES
run_gate; expect "mixed failure (cost + poll): fails closed" 1 no

STUB_FAILED_NAMES="$POLL"$'\n'; export STUB_FAILED_NAMES
run_gate; expect "non-cost failure only: fails closed" 1 no

STUB_FAILED_NAMES=""; export STUB_FAILED_NAMES
run_gate; expect "failure with empty failed-step list: fails closed" 1 no

STUB_FAILED_NAMES="Assert something else entirely"$'\n'; export STUB_FAILED_NAMES
run_gate; expect "renamed cost step: fails closed" 1 no

STUB_FAILED_NAMES="$COST"$'\n'; STUB_VIEW_FAIL=1; export STUB_FAILED_NAMES STUB_VIEW_FAIL
run_gate; expect "gh API error fetching jobs: fails closed" 1 no
unset STUB_VIEW_FAIL

make_runs failure "$OLD"
STUB_FAILED_NAMES="$COST"$'\n'; export STUB_FAILED_NAMES
run_gate; expect "cost-only failure but stale (50h): staleness check still blocks" 1 yes

echo "---"
echo "passed=$PASS failed=$FAIL"
[ "$FAIL" -eq 0 ]
