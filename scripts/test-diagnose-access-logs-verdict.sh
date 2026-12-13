#!/usr/bin/env bash
# Local simulation of the C-markers verdict logic in
# .github/workflows/diagnose-dashboard-access-logs.yml (no network, no SSH).
# It extracts the real c_verdict() from the workflow's helper heredoc and runs
# the scenarios, including the missing-flags-file path (Security Lead R1).
# Usage: bash scripts/test-diagnose-access-logs-verdict.sh
set -uo pipefail
WF="$(dirname "$0")/../.github/workflows/diagnose-dashboard-access-logs.yml"
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT

# Pull the lib heredoc out of the workflow and dedent it by its YAML indent.
awk '/<<.LIB.$/{f=1;next} /^ *LIB$/{f=0} f' "$WF" | sed 's/^          //' > "$T/lib.sh"
export RUNNER_TEMP="$T"
# shellcheck disable=SC1091
. "$T/lib.sh"

fail=0
check() { # name expected_verdict ctrl_ok total
  local out; out=$(c_verdict "$3" "$4" "$T/state")
  if [ "${out%%|*}" = "$2" ]; then echo "ok   $1 -> ${out%%|*}"; else echo "FAIL $1: expected $2 got ${out%%|*}"; fail=1; fi
}
reset() { rm -rf "$T/state"; mkdir -p "$T/state"; }

reset                                              # Step A never read the flags: no files at all
check "missing flags file, no control"        UNKNOWN 0 0
reset; echo "" > "$T/state/proxy_flags.txt"        # flags file present but flags_read marker absent
echo none > "$T/state/static_state.txt"
check "flags file without flags_read marker"  UNKNOWN 0 0
reset; echo yes > "$T/state/flags_read.txt"; : > "$T/state/proxy_flags.txt"   # read, no accesslog flag, static state unknown
check "read, off, static state unknown"       UNKNOWN 0 0
reset; echo yes > "$T/state/flags_read.txt"; : > "$T/state/proxy_flags.txt"; echo file > "$T/state/static_state.txt"
check "read, off, static file exists"         UNKNOWN 0 0
reset; echo yes > "$T/state/flags_read.txt"; : > "$T/state/proxy_flags.txt"; echo none > "$T/state/static_state.txt"
check "read, off, no static config"           PASS    0 0
reset; echo yes > "$T/state/flags_read.txt"; echo "--accesslog=false" > "$T/state/proxy_flags.txt"; echo none > "$T/state/static_state.txt"
check "explicit --accesslog=false"            PASS    0 0
reset; echo yes > "$T/state/flags_read.txt"; echo "--accesslog=true" > "$T/state/proxy_flags.txt"; echo none > "$T/state/static_state.txt"
check "logging on, control not seen"          UNKNOWN 0 0
check "logging on, control seen, 0 matches"   PASS    1 0
check "control seen, markers found"           FAIL    1 2
check "control not seen, markers found"       FAIL    0 1
reset
check "missing flags, control seen, 0 hits"   PASS    1 0

exit $fail
