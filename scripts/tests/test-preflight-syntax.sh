#!/usr/bin/env bash
# Tests for bin/preflight's syntax check reading a file's own shebang instead of assuming bash.
#
# Why these exist: bin/preview-check was the first node script in bin/, and the syntax job fed every
# bin/* file to bash -n, so the local gate went red on a branch CI was green on. The rules pinned
# here are: a sh/bash shebang still goes to bash -n and a syntax error there still fails, naming the
# file and the tool; a node shebang (including `#!/usr/bin/env node`) goes to node --check and a
# syntax error there fails; a valid node file passes; a shebang for any other interpreter is a named
# `skip <file>: no syntax check for <shebang>` — never a silent pass, never a red; a file with no
# shebang is still checked as shell, so a shell script cannot silently stop being checked; and the
# summary counts checked and skipped apart, because a skip is not green. One more: a node file under
# bin/ is not handed to shellcheck, which is the same wrong-parser bug one tool over.
#
# bin/preflight dispatches only when executed, so these source it and drive pf_check_syntax directly,
# the way scripts/tests/test-preflight-tree.sh does. The linter is a stub that exits 0: these cases
# are about which parser reads a file, not about what shellcheck thinks of it, and a real shellcheck
# would answer for the parser by failing on a broken file.
#
# PREFLIGHT=<path> points the suite at another preflight, which is how this is proved red on the
# older one: PREFLIGHT=<main checkout>/bin/preflight bash scripts/tests/test-preflight-syntax.sh
#
# Run it directly, or through scripts/ci-offline.sh, which globs scripts/tests/test-*.sh.
set -uo pipefail

PREFLIGHT="${PREFLIGHT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../bin" && pwd)/preflight}"
[ -f "$PREFLIGHT" ] || {
	printf 'FATAL: %s is missing\n' "$PREFLIGHT" >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
TREE="$WORK/tree"
mkdir -p "$TREE/bin" "$WORK/stub" "$WORK/home"

# A shellcheck that says nothing and passes, so a broken file reaches the parser's verdict and not
# the linter's. `!` is the one command the pass/fail lines are matched on.
cat >"$WORK/stub/shellcheck" <<'STUB'
#!/usr/bin/env bash
exit 0
STUB
chmod +x "$WORK/stub/shellcheck"

NODE_BIN="$(command -v node 2>/dev/null || true)"
NODE_DIR=""
[ -z "$NODE_BIN" ] || NODE_DIR=$(dirname "$NODE_BIN")
# `/usr/bin:/bin` after the stub, because that is where a runner keeps git and coreutils; node's own
# directory is added when node is somewhere else, which is where CI keeps it.
PATH_FOR_CASE="$WORK/stub:${NODE_DIR:+$NODE_DIR:}/usr/bin:/bin"

PASS_N=0
FAIL_N=0
SKIP_N=0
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
skip() { SKIP_N=$((SKIP_N + 1)); printf 'skip %s: %s\n' "$CASE" "$1"; }
case_start() {
	CASE_N=$((CASE_N + 1))
	CASE=$1
	rm -rf "$TREE/bin"
	mkdir -p "$TREE/bin"
}

# write_file <path under the tree> <line>... — a file with exactly those lines.
write_file() {
	local f=$TREE/$1
	shift
	printf '%s\n' "$@" >"$f"
}

# run_syntax <path...> — pf_check_syntax over the named files, read from the fixture tree.
run_syntax() {
	OUT=$(env -i PATH="$PATH_FOR_CASE" HOME="$WORK/home" TMPDIR="$WORK" \
		bash -c '. "$1" >/dev/null 2>&1 || true
			PF_CWD=$2 PF_READ=$3 PF_CODE=("${@:4}")
			pf_check_syntax
			exit $?' _ "$PREFLIGHT" "$TREE" "$TREE" "$@" 2>&1)
	RC=$?
}

out_has() {
	if printf '%s\n' "$OUT" | grep -Fq -- "$1"; then
		pass "$2"
	else
		fail "$2" "missing: $1" "$OUT"
	fi
}

out_lacks() {
	if printf '%s\n' "$OUT" | grep -Fq -- "$1"; then
		fail "$2" "unwanted: $1" "$OUT"
	else
		pass "$2"
	fi
}

# ---------------------------------------------------------------------------
case_start "a bash shebang with a syntax error still fails, naming the file and the tool"
write_file bin/broken '#!/usr/bin/env bash' 'if then'
run_syntax bin/broken
[ "$RC" -ne 0 ] && pass "the run fails" || fail "the run fails" "exit 0, wanted a failure" "$OUT"
out_has "bin/broken (bash): bash -n:" "the failure names the file, the interpreter and the tool"
out_has "bin/broken:" "the failure names the file"

case_start "a node shebang with a syntax error fails, and the message says node --check"
if [ -z "$NODE_BIN" ]; then
	skip "no node on PATH, so there is no node --check to fail"
else
	write_file bin/nodebad '#!/usr/bin/env node' 'const = ;'
	run_syntax bin/nodebad
	[ "$RC" -ne 0 ] && pass "the run fails" || fail "the run fails" "exit 0, wanted a failure" "$OUT"
	out_has "bin/nodebad (node): node --check:" "the failure says node --check, not bash -n"
	out_lacks "bin/nodebad (bash)" "the node file was not sent to bash -n"
fi

case_start "a valid node file passes, and is not handed to shellcheck"
if [ -z "$NODE_BIN" ]; then
	skip "no node on PATH, so there is no node --check to pass"
else
	write_file bin/nodeok '#!/usr/bin/env node' 'console.log("ok")'
	run_syntax bin/nodeok
	[ "$RC" -eq 0 ] && pass "the run passes" || fail "the run passes" "exit $RC" "$OUT"
	out_has "node --check: 1 file(s)" "the summary counts the file as node --check'd"
	out_has "shellcheck: no changed shell file" "a node script is not a changed shell file to lint"
	out_has "checked: 1 file(s), skipped: 0 file(s)" "a pass is counted as checked, not skipped"
fi

case_start "a python shebang is a named skip, and the run is still green"
write_file bin/py '#!/usr/bin/python3' 'print(1)'
run_syntax bin/py
[ "$RC" -eq 0 ] && pass "an unparsed interpreter is not a failure" || fail "an unparsed interpreter is not a failure" "exit $RC" "$OUT"
out_has "skip bin/py: no syntax check for #!/usr/bin/python3" "the skip names the file and the interpreter it read"
out_has "checked: 0 file(s), skipped: 1 file(s)" "the skip is counted as skipped, never as checked"
out_lacks "bin/py (bash)" "a python file was not fed to bash -n"

case_start "a file with no shebang is still checked as shell"
write_file bin/noshebang 'if then'
run_syntax bin/noshebang
[ "$RC" -ne 0 ] && pass "the run fails" || fail "the run fails" "exit 0, wanted a failure" "$OUT"
out_has "bin/noshebang (bash): bash -n:" "no shebang keeps bash's behaviour, so a broken file still refuses"

case_start "the summary counts checked and skipped apart, and a skip is not a pass"
write_file bin/good '#!/usr/bin/env bash' 'echo ok'
write_file bin/other '#!/usr/bin/env perl' 'print 1;'
run_syntax bin/good bin/other
[ "$RC" -eq 0 ] && pass "one parsed file and one skipped file is green" || fail "one parsed file and one skipped file is green" "exit $RC" "$OUT"
out_has "checked: 1 file(s), skipped: 1 file(s)" "the summary says one checked and one skipped, not two passed"
out_has "bash -n: 1 file(s), node --check: 0 file(s)" "the detail line counts only the file that was parsed"
out_has "skip bin/other: no syntax check for #!/usr/bin/env perl" "the env indirection is read, not assumed"

# ---------------------------------------------------------------------------
printf '\n%d passed, %d failed, %d skipped in %d cases\n' "$PASS_N" "$FAIL_N" "$SKIP_N" "$CASE_N"
[ "$FAIL_N" -eq 0 ]
