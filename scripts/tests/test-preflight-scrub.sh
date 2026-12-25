#!/usr/bin/env bash
# Tests for bin/preflight's scrub check — each changed test under the interpreter its own file
# names, and only that one.
#
# Why these exist: the scrub loop sent every changed test file that was not .mjs/.js to bash, so a
# PHP test under tests/ (jurysysteem, worker phpunit-overview-2210) came back as
# `line 3: syntax error near unexpected token `('` — a red gate on a green diff. The cases below pin
# three rules: a PHP test is named and counted as skipped, never fed to bash; a real shell test is
# still run under `env -i` and still fails when it reaches a tool only the runner's PATH has; and a
# JavaScript test still goes to node --test.
#
# The check is a shell function in bin/preflight, so the test sources the real file (it dispatches
# only when executed) and drives pf_check_scrub directly: no git repository, no network.
#
# Run it directly, or through scripts/ci-offline.sh, which globs scripts/tests/test-*.sh.
set -uo pipefail

PREFLIGHT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../bin" && pwd)/preflight"
[ -f "$PREFLIGHT" ] || {
	printf 'FATAL: %s is missing\n' "$PREFLIGHT" >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
mkdir -p "$WORK/repo/tests/Unit" "$WORK/repo/scripts/tests" "$WORK/preflight" "$WORK/leakbin"

# A PHP test under tests/ — the file that used to be handed to bash.
cat >"$WORK/repo/tests/Unit/FooTest.php" <<'PHP'
<?php
class FooTest extends TestCase {
    public function test_it_works(): void {
        $this->assertTrue(true);
    }
}
PHP

# A shell test that is clean under env -i.
cat >"$WORK/repo/scripts/tests/test-clean.sh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
printf 'clean\n'
SH

# A shell test that reaches a tool that exists only on the runner's PATH: the leak the scrub exists
# to catch. `leakbin` is on the PATH of the calling shell, never inside env -i.
printf '#!/usr/bin/env bash\nexit 0\n' >"$WORK/leakbin/leaky-tool"
chmod +x "$WORK/leakbin/leaky-tool"
cat >"$WORK/repo/scripts/tests/test-leak.sh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
leaky-tool
SH

# A JavaScript test: node --test must still run it.
cat >"$WORK/repo/scripts/tests/unused.test.mjs" <<'JS'
import test from 'node:test'
import assert from 'node:assert/strict'
test('js', () => { assert.equal(1, 1) })
JS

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
expect_rc() { # <why> <0|nonzero>
	case $2 in
	0) [ "$RC" -eq 0 ] && pass "$1" || fail "$1" "exit $RC" "$OUT" ;;
	*) [ "$RC" -ne 0 ] && pass "$1" || fail "$1" "exit 0, expected a refusal" "$OUT" ;;
	esac
}
out_has() {
	if printf '%s\n' "$OUT" | grep -Fq -- "$1"; then
		pass "$2"
	else
		fail "$2" "missing: $1" "$OUT"
	fi
}
out_hasnt() {
	if printf '%s\n' "$OUT" | grep -Fq -- "$1"; then
		fail "$2" "found: $1" "$OUT"
	else
		pass "$2"
	fi
}

# run_scrub <test path...> — pf_check_scrub against the fixture repo, with leakbin on the runner's
# PATH so test-leak.sh has something to leak.
run_scrub() {
	OUT=$(PATH="$WORK/leakbin:$PATH" bash -c '. "$1" >/dev/null 2>&1 || true
		PF_CWD=$2 PF_READ=$2 PREFLIGHT_TMP=$3
		shift 3
		PF_TESTS=("$@")
		pf_check_scrub
		exit $?' _ "$PREFLIGHT" "$WORK/repo" "$WORK/preflight" "$@" 2>&1)
	RC=$?
}

# ---------------------------------------------------------------------------
case_start "a changed PHP test is named and skipped, never fed to bash"
run_scrub tests/Unit/FooTest.php
expect_rc "the check passes: a PHP test is not a red gate" 0
out_has "scrub in tests/Unit/FooTest.php: no test runner for this language here" "the PHP test is named as skipped"
out_has "0 changed test file(s) under env -i, 1 skipped (no test runner here)" "the skip is counted, not silently dropped"
out_hasnt "syntax error near unexpected token" "bash never read the PHP file"
out_hasnt "FooTest.php failed" "a PHP test is never a scrub failure"

# ---------------------------------------------------------------------------
case_start "a real shell test still runs under env -i and the scrub is still active"
run_scrub scripts/tests/test-clean.sh
expect_rc "the clean shell test passes under env -i" 0
out_has "the runner does not have your PATH: 1 changed test file(s) under env -i" "the shell test was run, and counted"

case_start "a shell test reaching a runner-only tool is still a FAIL"
run_scrub scripts/tests/test-leak.sh
expect_rc "the PATH leak is caught by env -i" nonzero
out_has "scripts/tests/test-leak.sh failed with only" "the failure names the leaking test"
out_has "leaky-tool" "the failure quotes the command that was not found"

# ---------------------------------------------------------------------------
case_start "a JavaScript test goes to node --test, not bash"
run_scrub scripts/tests/unused.test.mjs
expect_rc "the .mjs test passes under node --test" 0
out_has "1 changed test file(s) under env -i" "the JS test was run, not skipped"
out_hasnt "unexpected token" "bash never read the JS file"

# ---------------------------------------------------------------------------
case_start "PHP and shell in one diff: the shell runs, the PHP is counted as skipped"
run_scrub tests/Unit/FooTest.php scripts/tests/test-clean.sh
expect_rc "the mixed diff passes" 0
out_has "the runner does not have your PATH: 1 changed test file(s) under env -i, 1 skipped (no test runner here)" \
	"one ran and one was counted skipped"

# ---------------------------------------------------------------------------
printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
