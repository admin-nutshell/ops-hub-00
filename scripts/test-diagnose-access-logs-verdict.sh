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
# GitHub runners ship jq. If it is missing locally, shim only the one filter
# p1_container uses (count of non-null binding entries); invalid JSON -> no output.
if ! command -v jq >/dev/null 2>&1; then
  jq() {
    python3 -c '
import json,sys
try:
    d=json.loads(sys.stdin.read())
except Exception:
    sys.exit(0)
print(sum(len(v) for v in d.values() if isinstance(v,list)) if isinstance(d,dict) else 0)
' 2>/dev/null || python -c '
import json,sys
try:
    d=json.loads(sys.stdin.read())
except Exception:
    sys.exit(0)
print(sum(len(v) for v in d.values() if isinstance(v,list)) if isinstance(d,dict) else 0)
'
  }
fi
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

# Nit: any --accesslog flag other than =false is ON (bare, =1, sub-flags).
for fl in "--accesslog" "--accesslog=1" "--accesslog.format=json"; do
  reset; echo yes > "$T/state/flags_read.txt"; echo "$fl" > "$T/state/proxy_flags.txt"; echo none > "$T/state/static_state.txt"
  check "flag $fl counts as ON (not 'off')"   UNKNOWN 0 0
done

eq() { # name expected actual
  if [ "$2" = "$3" ]; then echo "ok   $1 -> $3"; else echo "FAIL $1: expected $2 got $3"; fail=1; fi
}

# R2a: a failed marker read must be an error, never zero.
eq "hits: both reads ok"                 5   "$(hits_total 1 2 3)"
eq "hits: file read failed (empty)"      ERR "$(hits_total 1 '' 0)"
eq "hits: output read failed (empty)"    ERR "$(hits_total 1 0 '')"
eq "hits: no file configured, out ok"    0   "$(hits_total 0 '' 0)"
eq "hits: no file configured, out fail"  ERR "$(hits_total 0 '' '')"
eq "hits: garbage"                       ERR "$(hits_total 1 'x' 0)"

# R2b: unreadable network mode is UNKNOWN, host mode FAIL, only a clean read PASSes.
eq "p1: mode unreadable (empty)"         UNKNOWN "$(p1_container '' '{}' '{}')"
eq "p1: mode garbage"                    UNKNOWN "$(p1_container 'A B;x' '{}' '{}')"
eq "p1: host mode"                       FAIL    "$(p1_container host '{}' '{}')"
eq "p1: clean"                           OK      "$(p1_container default '{}' '{"3000/tcp":null}')"
eq "p1: bridge named net, clean"         OK      "$(p1_container coolify 'null' '{}')"
eq "p1: published port (configured)"     FAIL    "$(p1_container default '{"3000/tcp":[{"HostPort":"3000"}]}' '{}')"
eq "p1: published port (live)"           FAIL    "$(p1_container default '{}' '{"3000/tcp":[{"HostPort":"3000"}]}')"
eq "p1: bindings read failed (empty)"    UNKNOWN "$(p1_container default '' '{}')"

# F1: control accepted via the CTRLCHECK path (per-router accessLogs=false) or the line-count rule.
eq "ctrl: line count met"                1 "$(ctrl_ok 10 10 0 0)"
eq "ctrl: count short, ctrl path absent" 0 "$(ctrl_ok 10 3 0 0)"
eq "ctrl: count short, ctrl path seen"   1 "$(ctrl_ok 10 0 0 1)"

exit $fail
