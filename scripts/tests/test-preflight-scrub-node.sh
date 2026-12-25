#!/usr/bin/env bash
# Tests for bin/preflight's scrub check: the interpreter that runs a JavaScript test is resolved
# to an absolute path before env -i empties PATH.
#
# Why these exist: the scrub ran `.mjs` tests with `env -i PATH="$stub:/usr/bin:/bin" node --test`,
# and that PATH holds node on a dev box (/usr/bin/node) but not on a GitHub runner, where
# setup-node puts it in the toolcache — harness-check run 51757364948 on PR #440 came back
# `env: 'node': No such file or directory` on a test that passed locally. The cases below pin two
# rules: the node the caller's PATH names is the one that runs the test (a fixture that throws
# under the real node passes when a fake node is first on PATH), and a JS test that still fails
# under that node still fails the scrub.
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
mkdir -p "$WORK/repo/scripts/tests" "$WORK/preflight" "$WORK/nodebin-ok" "$WORK/nodebin-fail"

# A JS test the real node rejects: it throws at import, so `node --test` exits nonzero. Only the
# fake node on the caller's PATH gets past it, so the outcome says which node ran.
cat >"$WORK/repo/scripts/tests/fake.test.mjs" <<'JS'
throw new Error('the real node ran this fixture')
JS

# A fake node that accepts `--test <path>` and exits 0, and one that refuses.
printf '#!/usr/bin/env bash\nexit 0\n' >"$WORK/nodebin-ok/node"
printf '#!/usr/bin/env bash\nprintf "fake node refused\\n" >&2\nexit 1\n' >"$WORK/nodebin-fail/node"
chmod +x "$WORK/nodebin-ok/node" "$WORK/nodebin-fail/node"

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

# run_scrub <nodebin dir> — pf_check_scrub on the fixture repo with that dir first on the
# caller's PATH, so `command -v node` finds its fake node.
run_scrub() {
	OUT=$(PATH="$1:$PATH" bash -c '. "$1" >/dev/null 2>&1 || true
		PF_CWD=$2 PF_READ=$2 PREFLIGHT_TMP=$3
		PF_TESTS=(scripts/tests/fake.test.mjs)
		pf_check_scrub
		exit $?' _ "$PREFLIGHT" "$WORK/repo" "$WORK/preflight" 2>&1)
	RC=$?
}

# ---------------------------------------------------------------------------
case_start "the node on the caller's PATH runs the JS test, not only node in /usr/bin"
run_scrub "$WORK/nodebin-ok"
expect_rc "a JS test the real node rejects passes under the fake node on PATH" 0
out_has "1 changed test file(s) under env -i" "the JS test was scrubbed, not skipped"

case_start "a JS test that fails under the resolved node still fails the scrub"
run_scrub "$WORK/nodebin-fail"
expect_rc "the failing fake node refuses the scrub" nonzero
out_has "scripts/tests/fake.test.mjs failed with only" "the failure names the test file and the scrub"
out_has "fake node refused" "the failure quotes the resolved node's own error"

# ---------------------------------------------------------------------------
printf '%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
