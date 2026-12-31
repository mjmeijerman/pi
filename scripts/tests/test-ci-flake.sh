#!/usr/bin/env bash
# Tests for the flake record in bin/ci — a retry that passes is a measurement, not a paragraph.
#
# Why these exist: every other `bin/ci` case is a job that passes or fails for good, so the rule that
# matters here — a job failing once and passing on its retry is green *and said*, in stdout and in
# `$SPACE_STATE/flakes.jsonl`, while a job that fails twice is a FAIL exactly as it was — had nothing
# that could tell a working runner from a silent one. Each case drives a job of its own through
# `--table`, the seam `scripts/tests/test-ci-runner.sh` already uses; no case needs a real job.
#
# The seam, said plainly: bin/ci's table is a file when `--table FILE` is given (its `--table` flag,
# documented in `bin/ci --help`), so a test names its own job without editing the pipeline's table.
#
# Run it directly, or through scripts/ci-offline.sh, which globs scripts/tests/test-*.sh.
set -uo pipefail

BIN="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../bin" && pwd)"
CI_BIN="${CI_BIN:-$BIN/ci}"
[ -f "$CI_BIN" ] || {
	printf 'FATAL: %s is missing\n' "$CI_BIN" >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
# A flake record must never land in this checkout: the receipt ledger and the space state are both
# pointed at scratch directories, and `--no-cache`/PI_RECEIPT_FRESH keep a case from reading the
# verdict of the one before it.
export PI_RECEIPT_DIR="$WORK/receipts"
export PI_SPACE_ROOT="$WORK/pi-root"
mkdir -p "$PI_RECEIPT_DIR" "$PI_SPACE_ROOT"
unset PI_RECEIPT_NOCACHE
FLAKES="$PI_SPACE_ROOT/state/flakes.jsonl"
# The two places a flake must never land: next to bin/ci itself. The check is "did not grow", not
# "does not exist" — this checkout records real flakes, and an absence assertion is a red gate for
# every branch from the first entry on.
CHECKOUT_FLAKES=("$BIN/../state/flakes.jsonl" "$BIN/../../state/flakes.jsonl")

PASS_N=0
FAIL_N=0
CASE_N=0
CASE=""
OUT=""
RC=0

pass() { PASS_N=$((PASS_N + 1)); printf 'ok   %s: %s\n' "$CASE" "$1"; }
fail() {
	FAIL_N=$((FAIL_N + 1))
	printf 'FAIL %s: %s\n' "$CASE" "$1"
	shift
	while [ "$#" -gt 0 ]; do printf '       %s\n' "$1"; shift; done
}
case_start() { CASE_N=$((CASE_N + 1)); CASE=$1; }

out_has() { # <text> <why>
	if grep -Fq -- "$1" <<<"$OUT"; then pass "$2"; else fail "$2" "missing: $1" "$OUT"; fi
}
out_lacks() { # <text> <why>
	if grep -Fq -- "$1" <<<"$OUT"; then fail "$2" "unexpectedly present: $1" "$OUT"; else pass "$2"; fi
}
expect_rc() { # <0|red> <why>
	case $1 in
	0) [ "$RC" -eq 0 ] && pass "$2" || fail "$2" "exit $RC" "$OUT" ;;
	*) [ "$RC" -ne 0 ] && pass "$2" || fail "$2" "exit 0, expected a failure" "$OUT" ;;
	esac
}

# fake_job <name> <fail-runs> — a job script that exits 1 with a `not ok` line for its first
# <fail-runs> runs and exits 0 after that. It counts its own runs in a file next to itself, so a
# case can also prove *how many times* the runner started it.
fake_job() { # <path> <fail-runs>
	local path=$1 fails=$2 count="$1.count"
	cat >"$path" <<EOF
#!/usr/bin/env bash
n=0
[ -f "$count" ] && n=\$(cat "$count")
n=\$((n + 1))
printf '%s\n' "\$n" >"$count"
if [ "\$n" -le $fails ]; then
	printf 'not ok 1 — deadlock\n'
	exit 1
fi
printf 'ok 1 — the same test, second time\n'
exit 0
EOF
	chmod +x "$path"
}

# fake_job_log <path> <fail-runs> <log file> — like fake_job, but the failing run prints the log
# file's lines instead of one fixed line, so a case can control what the job's output looks like.
fake_job_log() { # <path> <fail-runs> <log file>
	local path=$1 fails=$2 log=$3 count="$1.count"
	cat >"$path" <<EOF
#!/usr/bin/env bash
n=0
[ -f "$count" ] && n=\$(cat "$count")
n=\$((n + 1))
printf '%s\n' "\$n" >"$count"
if [ "\$n" -le $fails ]; then
	cat $(printf '%q' "$log")
	exit 1
fi
printf 'ok 1 — the same test, second time\n'
exit 0
EOF
	chmod +x "$path"
}

runs_of() { # <job path> — how many times the runner started that job
	local count="$1.count"
	if [ -f "$count" ]; then cat "$count"; else printf '0'; fi
}

# one_job_table <job path> — a `--table` with exactly that job, in the runner's own format
one_job_table() { # <path> <name>
	printf '%s|bash %q|-|yes\n' "$2" "$1" >"$WORK/table-$2"
	printf '%s' "$WORK/table-$2"
}

run_ci() { # <table> [args...] — one case's run, ledger bypassed
	local table=$1
	shift
	OUT=$(PI_RECEIPT_FRESH=1 "$CI_BIN" --table "$table" --jobs 1 "$@" 2>&1)
	RC=$?
}

flake_lines() { if [ -f "$FLAKES" ]; then grep -c . "$FLAKES" 2>/dev/null || printf '0'; else printf '0'; fi; }
reset_flakes() { rm -f -- "$FLAKES"; }

flake_size() { if [ -f "$1" ]; then wc -c <"$1" | tr -d '[:space:]'; else printf '0'; fi; }
# One snapshot of both candidate paths, as "<bytes> <bytes>", so a case can compare before and after.
flakes_sizes() { local f out=""; for f in "${CHECKOUT_FLAKES[@]}"; do out="$out $(flake_size "$f")"; done; printf '%s' "${out# }"; }
checkout_grew() { # <before> — prints the growth, returns 1 when the checkout flakes file changed
	local before=$1 after
	after=$(flakes_sizes)
	[ "$before" = "$after" ] && return 0
	printf 'state/flakes.jsonl grew: %s -> %s bytes' "$before" "$after"
	return 1
}

# --- 1. a job that fails once then passes: green, said, and recorded -----------------------------
case_start "flake-passes"
reset_flakes
fake_job "$WORK/flaky" 1
checkout_before=$(flakes_sizes)
run_ci "$(one_job_table "$WORK/flaky" flaky)"
expect_rc 0 "a job that passes on its retry is green"
out_has 'flake: flaky — passed on retry 1' "the flake is said on stdout, not only written down"
out_has "$FLAKES" "the line names the file the flake went into"
out_has 'flakes: 1 (last 7 days: 1 for ' "the summary counts it"
[ "$(runs_of "$WORK/flaky")" = 2 ] && pass "the job ran exactly twice" || fail "the job ran exactly twice" "runs: $(runs_of "$WORK/flaky")"
[ "$(flake_lines)" = 1 ] && pass "one object in flakes.jsonl" || fail "one object in flakes.jsonl" "$(cat "$FLAKES" 2>/dev/null)"
if grep -Fq '"job":"flaky"' "$FLAKES" 2>/dev/null; then pass 'the record names its job'; else fail 'the record names its job' "$(cat "$FLAKES" 2>/dev/null)"; fi
if grep -Fq 'not ok 1' "$FLAKES" 2>/dev/null; then pass 'the signature is the test line the job printed'; else fail 'the signature is the test line the job printed' "$(cat "$FLAKES" 2>/dev/null)"; fi
if grep -Fq '"attempts":2' "$FLAKES" 2>/dev/null; then pass 'the record says two attempts'; else fail 'the record says two attempts' "$(cat "$FLAKES" 2>/dev/null)"; fi
if grew=$(checkout_grew "$checkout_before"); then pass "nothing was written into the checkout"; else fail "nothing was written into the checkout" "$grew"; fi

# --- 2. the same job failing twice is still a FAIL ------------------------------------------------
case_start "fails-twice"
reset_flakes
fake_job "$WORK/broken" 2
run_ci "$(one_job_table "$WORK/broken" broken)"
expect_rc red "a job that fails twice fails the run"
out_has 'FAIL broken' "the FAIL line is there, as it was before the retry existed"
out_lacks 'flake:' "a real break is never called a flake"
[ "$(runs_of "$WORK/broken")" = 2 ] && pass "it was retried once, not forever" || fail "it was retried once, not forever" "runs: $(runs_of "$WORK/broken")"
[ "$(flake_lines)" = 0 ] && pass "no flake object was written" || fail "no flake object was written" "$(cat "$FLAKES" 2>/dev/null)"

# --- 3. --no-retry runs a job once ---------------------------------------------------------------
case_start "no-retry"
reset_flakes
fake_job "$WORK/once" 1
run_ci "$(one_job_table "$WORK/once" once)" --no-retry
expect_rc red "--no-retry does not retry"
[ "$(runs_of "$WORK/once")" = 1 ] && pass "the job ran exactly once" || fail "the job ran exactly once" "runs: $(runs_of "$WORK/once")"
[ "$(flake_lines)" = 0 ] && pass "no flake object was written" || fail "no flake object was written" "$(cat "$FLAKES" 2>/dev/null)"
out_lacks 'flake:' "there is nothing to call a flake"

# --- 4. two runs of the same flake: --flakes counts them, newest first ---------------------------
case_start "flakes-list"
reset_flakes
fake_job "$WORK/twice" 1
run_ci "$(one_job_table "$WORK/twice" twice)"
reset_runs=$?
rm -f -- "$WORK/twice.count"
run_ci "$(one_job_table "$WORK/twice" twice)"
OUT=$("$CI_BIN" --flakes 2>&1)
RC=$?
expect_rc 0 "--flakes is a listing, not a run"
out_has "$FLAKES" "--flakes names the file it read"
if grep -Fq '2×' <<<"$OUT"; then pass "--flakes prints the count 2"; else fail "--flakes prints the count 2" "$OUT"; fi
if grep -Fq 'twice' <<<"$OUT"; then pass "--flakes names the job"; else fail "--flakes names the job" "$OUT"; fi
newest=$(printf '%s\n' "$OUT" | sed -nE 's/^ *2×  ([0-9]{4}-[0-9]{2}-[0-9]{2}).*/\1/p' | head -n 1)
[ -n "$newest" ] && pass "--flakes shows the newest date ($newest)" || fail "--flakes shows the newest date" "$OUT"
[ "$reset_runs" = 0 ] || fail "both runs recorded a flake" "the first run exited $reset_runs"

# --- 5. PI_SPACE_ROOT moves the record, and the tree stays clean ---------------------------------
case_start "space-root"
reset_flakes
fake_job "$WORK/moved" 1
before=$(git -C "$BIN/.." status --porcelain 2>/dev/null | wc -l)
export PI_SPACE_ROOT="$WORK/other-root"
run_ci "$(one_job_table "$WORK/moved" moved)"
export PI_SPACE_ROOT="$WORK/pi-root"
expect_rc 0 "the flake still passes the run"
[ -s "$WORK/other-root/state/flakes.jsonl" ] && pass "the record landed under the new PI_SPACE_ROOT" || fail "the record landed under the new PI_SPACE_ROOT" "no file at $WORK/other-root/state/flakes.jsonl"
[ "$(flake_lines)" = 0 ] && pass "the old root got nothing" || fail "the old root got nothing" "$(cat "$FLAKES" 2>/dev/null)"
after=$(git -C "$BIN/.." status --porcelain 2>/dev/null | wc -l)
[ "$before" = "$after" ] && pass "the checkout is as clean after as before" || fail "the checkout is as clean after as before" "$before -> $after"

# --- 6. a job that passes first time: no retry, no record, no line -------------------------------
case_start "passes-first"
reset_flakes
fake_job "$WORK/clean" 0
run_ci "$(one_job_table "$WORK/clean" clean)"
expect_rc 0 "a passing job passes"
[ "$(runs_of "$WORK/clean")" = 1 ] && pass "it was not started twice" || fail "it was not started twice" "runs: $(runs_of "$WORK/clean")"
out_lacks 'flake:' "a green job is not a flake"
[ "$(flake_lines)" = 0 ] && pass "no flake object was written" || fail "no flake object was written" "$(cat "$FLAKES" 2>/dev/null)"

# --- 7. an `ok` line that mentions FAIL is not the failure signature ----------------------------
# The old signature regex matched FAIL anywhere on a line, so `ok  a tampered skill: the FAIL
# names the tampered file` (scripts/test-skills-lock.sh:108) was stored as the flake's cause — 89
# of 95 records in state/flakes.jsonl. The ok line comes first in the log here, so a regex that
# matches it anywhere still loses to the real `not ok` line below it.
case_start "ok-line-mentions-fail"
reset_flakes
cat >"$WORK/log-okfail" <<'LOG'
ok 1 — a tampered skill: the FAIL names the tampered file
not ok 2 — deadlock in the watcher
LOG
fake_job_log "$WORK/okfail" 1 "$WORK/log-okfail"
run_ci "$(one_job_table "$WORK/okfail" okfail)"
expect_rc 0 "the job that fails once then passes is green"
if grep -Fq '"signature":"not ok 2' "$FLAKES" 2>/dev/null; then pass 'the signature is the real fail line'; else fail 'the signature is the real fail line' "$(cat "$FLAKES" 2>/dev/null)"; fi
if grep -Fq 'the FAIL names the tampered file' "$FLAKES" 2>/dev/null; then fail 'the ok line with FAIL in it is not the signature' "$(cat "$FLAKES" 2>/dev/null)"; else pass 'the ok line with FAIL in it is not the signature'; fi

# --- 8. a real FAIL status at the line's start is still a signature, and no fail line falls back ----
case_start "fail-status-and-fallback"
reset_flakes
cat >"$WORK/log-failstatus" <<'LOG'
ok 1 — a tampered skill: the FAIL names the tampered file
FAIL scripts/tests/test-skills-lock.sh: the tampered file was accepted
LOG
fake_job_log "$WORK/failstatus" 1 "$WORK/log-failstatus"
run_ci "$(one_job_table "$WORK/failstatus" failstatus)"
expect_rc 0 "a job failing once on a FAIL status line is green on retry"
if grep -Fq '"signature":"FAIL scripts/tests/test-skills-lock.sh' "$FLAKES" 2>/dev/null; then pass 'a FAIL status line at the start is captured'; else fail 'a FAIL status line at the start is captured' "$(cat "$FLAKES" 2>/dev/null)"; fi
reset_flakes
cat >"$WORK/log-nofail" <<'LOG'
ok 1 — a tampered skill: the FAIL names the tampered file
summary: one test did not pass
LOG
fake_job_log "$WORK/nofail" 1 "$WORK/log-nofail"
run_ci "$(one_job_table "$WORK/nofail" nofail)"
expect_rc 0 "a job with no fail line still flakes green on retry"
if grep -Fq '"signature":"summary: one test did not pass"' "$FLAKES" 2>/dev/null; then pass 'with no fail line the signature falls back to the last log line'; else fail 'with no fail line the signature falls back to the last log line' "$(cat "$FLAKES" 2>/dev/null)"; fi
if grep -Fq 'the FAIL names the tampered file' "$FLAKES" 2>/dev/null; then fail 'the fallback does not pick the ok line either' "$(cat "$FLAKES" 2>/dev/null)"; else pass 'the fallback does not pick the ok line either'; fi

# --- 9. the check bites: a ci that writes into the checkout must fail it -------------------------
# Without this the assertion above is a claim, not a measurement: the file it compares exists in a
# checkout that records real flakes, so "it did not grow" has to be shown able to say "it grew".
case_start "checkout-bite"
reset_flakes
real_ci="$CI_BIN"
stub="$WORK/ci-bites"
target="$BIN/../state/flakes.jsonl"
backup="$WORK/checkout-flakes.bak"
had_target=0
checkout_before=$(flakes_sizes)
if [ -e "$target" ]; then cp -p -- "$target" "$backup" && had_target=1; fi
mkdir -p -- "$(dirname "$target")"
{
	printf '#!/usr/bin/env bash\n'
	printf 'printf bx >>%q || exit 1\n' "$target"
	printf 'exec %q "$@"\n' "$real_ci"
} >"$stub"
chmod +x -- "$stub"
fake_job "$WORK/bite" 0
CI_BIN="$stub" run_ci "$(one_job_table "$WORK/bite" bite)"
CI_BIN="$real_ci"
if grew=$(checkout_grew "$checkout_before"); then fail "a byte written into the checkout fails the check" "the check stayed green: $grew"; else pass "a byte written into the checkout fails the check"; fi
# Put the checkout back exactly as it was: the flake history stays, and a stray file goes.
if [ "$had_target" = 1 ]; then cp -p -- "$backup" "$target"; else rm -f -- "$target"; fi
restored=0
if [ "$had_target" = 1 ]; then cmp -s -- "$backup" "$target" && restored=1; else [ ! -e "$target" ] && restored=1; fi
if [ "$restored" = 1 ] && [ "$(flakes_sizes)" = "$checkout_before" ]; then
	pass "the checkout is back byte for byte ($checkout_before)"
else
	fail "the checkout is back byte for byte" "$(flakes_sizes) != $checkout_before (restored=$restored)"
fi

# --- the suite is in the offline glob ------------------------------------------------------------
case_start "picked-up"
if compgen -G "$BIN/../scripts/tests/test-*.sh" | grep -Fq "$(basename "${BASH_SOURCE[0]}")"; then
	pass "scripts/ci-offline.sh's glob ($BIN/../scripts/tests/test-*.sh) matches this file"
else
	fail "scripts/ci-offline.sh's glob matches this file" "$(basename "${BASH_SOURCE[0]}") is not in scripts/tests/test-*.sh"
fi

printf '\n%d passed, %d failed, %d cases\n' "$PASS_N" "$FAIL_N" "$CASE_N"
[ "$FAIL_N" -eq 0 ]
