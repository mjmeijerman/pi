#!/usr/bin/env bash
# Offline tests for bin/review-runner — no network, no paid model call, no real pi session.
#
# The runner under test is a copy next to a stub bin/pi-bare in a temporary directory, so the
# tests exercise the real runner end to end without adding any production bypass switch.
# Cases cover: verbatim one-argument instruction handling; every invalid input refusing before
# any call; byte-level boundaries (NAME_MAX with a trailing newline byte, invalid UTF-8 in JSON);
# a real read failure on the runner's single readInput route; technical failures never producing
# PASS/BLOCK; valid PASS and BLOCK output; the review call's cwd/route/args/OAuth guard; and
# hostile inherited OM/context settings not being able to start any context-memory helper
# (recorded argv/env plus a stub that would start one).
set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RUNNER_SRC="$ROOT_DIR/bin/review-runner"
[ -f "$RUNNER_SRC" ] || {
	printf 'FATAL: %s is missing\n' "$RUNNER_SRC" >&2
	exit 1
}
[ -x "$RUNNER_SRC" ] || {
	printf 'FATAL: %s is not executable\n' "$RUNNER_SRC" >&2
	exit 1
}
node --check "$RUNNER_SRC" || {
	printf 'FATAL: %s has a syntax error\n' "$RUNNER_SRC" >&2
	exit 1
}

WORK="$(mktemp -d)" || exit 1
trap 'rm -rf -- "$WORK"' EXIT

PASS_N=0
FAIL_N=0
CASE=""
ok() {
	PASS_N=$((PASS_N + 1))
	printf 'ok   %s: %s\n' "$CASE" "$1"
}
bad() {
	FAIL_N=$((FAIL_N + 1))
	printf 'FAIL %s: %s\n' "$CASE" "$1"
	[ "$#" -lt 2 ] || printf '       %s\n' "$2"
}
start() {
	CASE=$1
	printf '\n# %s\n' "$CASE"
}
check() {
	local desc=$1
	shift
	if "$@"; then ok "$desc"; else bad "$desc"; fi
}

# --- fixtures -----------------------------------------------------------------------------------
mkdir -p "$WORK/bin" "$WORK/agent/extensions"
cp -- "$RUNNER_SRC" "$WORK/bin/review-runner"
chmod +x "$WORK/bin/review-runner"
printf '// stub OAuth-only guard\n' >"$WORK/agent/extensions/boss-oauth-only.ts"

# Stub review process: records cwd, argv, selected env and the exact prompt argument; its
# output/exit mode comes from STUB_MODE. In STUB_OM_SENSITIVE mode it would start a helper and
# create .memory only when extension discovery is not disabled or OM/context env is leaked.
cat >"$WORK/bin/pi-bare" <<'STUB'
#!/usr/bin/env bash
set -uo pipefail
dir=${STUB_DIR:?}
mkdir -p "$dir"
printf 'call\n' >>"$dir/calls"
pwd -P >"$dir/cwd"
printf '%s\n' "$#" >"$dir/argc"
printf '%s\0' "$@" >"$dir/argv.nul"
i=0
last=
for a in "$@"; do
	printf 'ARG %d: %s\n' "$i" "$a" >>"$dir/argv"
	last=$a
	i=$((i + 1))
done
printf '%s' "$last" >"$dir/prompt"
for name in PI_CONTEXT_SAVINGS PI_CONTEXT_MEMORY_WINDOW PI_OM_AUTOSTART \
	PI_CONTEXT_RETRIEVAL PI_CONTEXT_LOOP_GUARD PI_CONTEXT_SKILL_ROUTING \
	PI_TOOL_CONTEXT_BUDGET PI_CONTEXT_READ_WINDOW PI_CONTEXT_USAGE_METER \
	PI_CONTEXT_MAX_TOKENS PI_CONTEXT_RETENTION PI_CODING_AGENT_DIR PI_HOME; do
	eval "value=\${$name-__unset__}"
	printf 'ENV %s=%s\n' "$name" "$value" >>"$dir/env"
done
env | grep '^PI_' | LC_ALL=C sort >"$dir/env.pi" || true

if [ "${STUB_OM_SENSITIVE:-0}" = "1" ]; then
	has_no_ext=0
	for a in "$@"; do
		[ "$a" = "--no-extensions" ] && has_no_ext=1
	done
	trigger=0
	settings_om=0
	if [ -n "${PI_CODING_AGENT_DIR:-}" ] && [ -r "$PI_CODING_AGENT_DIR/settings.json" ] &&
		grep -q 'pi-observational-memory' "$PI_CODING_AGENT_DIR/settings.json"; then
		settings_om=1
	fi
	if [ -n "${PI_HOME:-}" ] && [ -r "$PI_HOME/agent/settings.json" ] &&
		grep -q 'pi-observational-memory' "$PI_HOME/agent/settings.json"; then
		settings_om=1
	fi
	# Extension/package discovery enabled with a settings file naming OM triggers a helper.
	if [ "$has_no_ext" = "0" ] && [ "$settings_om" = "1" ]; then trigger=1; fi
	# Leaked OM/context enable flags trigger a helper even with discovery off.
	for name in PI_CONTEXT_SAVINGS PI_CONTEXT_MEMORY_WINDOW PI_OM_AUTOSTART \
		PI_CONTEXT_RETRIEVAL PI_CONTEXT_LOOP_GUARD PI_CONTEXT_SKILL_ROUTING \
		PI_TOOL_CONTEXT_BUDGET PI_CONTEXT_READ_WINDOW PI_CONTEXT_USAGE_METER; do
		eval "value=\${$name:-}"
		if [ -n "$value" ] && [ "$value" != "0" ]; then trigger=1; fi
	done
	if [ "$trigger" = "1" ]; then
		printf 'helper-started\n' >>"${STUB_HELPER_LOG:?}"
		mkdir -p "$PWD/.memory"
	fi
fi

case ${STUB_MODE:-pass} in
pass)
	printf 'Review body line.\nVerdict: PASS\n'
	;;
block)
	printf 'Review body line.\nVerdict: BLOCK\n'
	;;
nonzero)
	printf 'stub failure\n' >&2
	printf 'Verdict: PASS\n'
	exit 7
	;;
exit65)
	printf 'Review body line.\nVerdict: PASS\n'
	# Neutral stderr on purpose: it must never contain the child's own exit code, so an
	# assertion on "exit 65" can only be satisfied by the runner's own status message.
	printf 'stub failure after a plausible verdict\n' >&2
	exit 65
	;;
timeout)
	echo "$$" >"$dir/pid"
	trap '' TERM
	while :; do sleep 1; done
	;;
empty)
	printf '   \n\n'
	;;
missing)
	printf 'Review body with no verdict line.\n'
	;;
malformed)
	printf 'Review body.\nVerdict: PASS because it looks fine\n'
	;;
conflict)
	printf 'Review body.\nVerdict: PASS\nVerdict: BLOCK\n'
	;;
duplicate)
	printf 'Review body.\nVerdict: PASS\nVerdict: PASS\n'
	;;
prose)
	printf 'The verdict is PASS and that is all.\n'
	;;
*)
	printf 'unknown stub mode\n' >&2
	exit 99
	;;
esac
exit 0
STUB
chmod +x "$WORK/bin/pi-bare"

# Test-only require hook, loaded through NODE_OPTIONS for one case only (the runner itself has
# no switch for it): it makes fs.readFileSync throw a real EACCES for exactly one path, so the
# runner's single readInput route fails while its lstat check has already passed.
mkdir -p "$WORK/failhook"
cat >"$WORK/failhook/fail-read.cjs" <<'FAILHOOK'
const fs = require("fs");
const target = process.env.REVIEW_RUNNER_FAIL_READ_PATH;
if (target) {
	const original = fs.readFileSync;
	fs.readFileSync = function patched(p, ...rest) {
		if (typeof p === "string" && p === target) {
			const err = new Error("EACCES: permission denied, open '" + p + "'");
			err.code = "EACCES";
			throw err;
		}
		return original.call(this, p, ...rest);
	};
}
FAILHOOK

TEMPLATE="$WORK/template-pkg"
mkdir -p "$TEMPLATE"
printf '1111111111111111111111111111111111111111\n' >"$TEMPLATE/base.txt"
printf '2222222222222222222222222222222222222222\n' >"$TEMPLATE/target.txt"
printf 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-one\n+two\n' >"$TEMPLATE/delta.patch"
printf '["a.txt","b.txt"]\n' >"$TEMPLATE/changed-files.json"
printf ' a.txt | 1 +\n 1 file changed, 1 insertion(+), 1 deletion(-)\n' >"$TEMPLATE/diffstat.txt"
printf 'target commit message\n' >"$TEMPLATE/head.txt"
printf '# Report\n\nReview tier: Medium\n\n## Evidence\n\nCommand: true\n\n```\nok\n```\n' >"$TEMPLATE/report.md"
printf '# Spec\n\nNon-empty spec body.\n' >"$TEMPLATE/spec.md"

PWN_MARKER="$WORK/instruction-was-evaluated"
INSTRUCTION="$WORK/instruction.md"
cat >"$INSTRUCTION.template" <<'INSTR'
Please review this package.

It's a test with 'single' and "double" quotes; $(touch __PWN_MARKER__) `backticks` $HOME ${HOME}; & | > < * ? [ ]
An empty line follows.

Backslash \ and a tab	end, plus unicode café.
INSTR
sed "s|__PWN_MARKER__|$PWN_MARKER|g" "$INSTRUCTION.template" >"$INSTRUCTION"
rm -f -- "$INSTRUCTION.template"
# Add a second trailing newline so byte-identical delivery covers trailing newlines too.
printf '\n' >>"$INSTRUCTION"

CASE_DIR=""
STUB_DIR=""
PKG=""
OUT=""

new_case() {
	CASE_DIR="$WORK/cases/$1"
	mkdir -p "$CASE_DIR/out"
	cp -a "$TEMPLATE" "$CASE_DIR/pkg"
	cp -- "$INSTRUCTION" "$CASE_DIR/instruction.md"
	STUB_DIR="$CASE_DIR/stub"
	mkdir -p "$STUB_DIR"
	PKG="$CASE_DIR/pkg"
	OUT="$CASE_DIR/out/review.md"
	export STUB_DIR
	export STUB_HELPER_LOG="$CASE_DIR/helper.log"
	: >"$STUB_HELPER_LOG"
	export STUB_MODE=pass
	unset STUB_OM_SENSITIVE || true
	LAST_OUT="$WORK/last.out"
	LAST_ERR="$WORK/last.err"
}
unset STUB_OM_SENSITIVE 2>/dev/null || true

run_in() {
	local dir=$1
	shift
	(
		cd "$dir" || exit 125
		"$@"
	) >"$LAST_OUT" 2>"$LAST_ERR"
	RC=$?
}

run_runner() {
	run_in "$PKG" "$WORK/bin/review-runner" --package "$PKG" --instruction "$CASE_DIR/instruction.md" --output "$OUT" "$@"
}

calls() {
	if [ -f "$STUB_DIR/calls" ]; then wc -l <"$STUB_DIR/calls" | tr -d ' '; else printf '0'; fi
}

no_call_or_output() {
	local desc=$1
	if [ "$(calls)" = "0" ]; then ok "$desc: no model call"; else bad "$desc: no model call" "calls=$(calls)"; fi
	if [ ! -e "$OUT" ]; then ok "$desc: no output file"; else bad "$desc: no output file"; fi
}

expect_input_refusal() {
	local desc=$1
	run_runner
	if [ "$RC" -ne 0 ]; then ok "$desc: nonzero exit"; else bad "$desc: nonzero exit" "rc=$RC"; fi
	if [ "$RC" -eq 2 ]; then ok "$desc: input exit code 2"; else bad "$desc: input exit code 2" "rc=$RC err=$(cat "$LAST_ERR")"; fi
	if grep -q 'invalid input\|usage:' "$LAST_ERR"; then ok "$desc: clear error"; else bad "$desc: clear error" "$(cat "$LAST_ERR")"; fi
	no_call_or_output "$desc"
}

# --- 1. verbatim instruction as one argument, one call -----------------------------------------
start "verbatim instruction arrives as one exact prompt argument, one call"
new_case verbatim
export STUB_MODE=pass
# Record how many arguments the runner passes; the last one is the prompt.
run_runner
if [ "$RC" -eq 0 ]; then ok "runner accepts a full valid package and PASS"; else bad "runner accepts a full valid package" "rc=$RC err=$(cat "$LAST_ERR")"; fi
if [ "$(calls)" = "1" ]; then ok "stub review process called exactly once"; else bad "stub review process called exactly once" "calls=$(calls)"; fi
if cmp -s "$CASE_DIR/instruction.md" "$STUB_DIR/prompt"; then
	ok "instruction bytes arrive unchanged as the prompt argument (quotes, metachars, blank lines, trailing newlines)"
else
	bad "instruction bytes arrive unchanged as the prompt argument" "cmp failed: $(wc -c <"$CASE_DIR/instruction.md") vs $(wc -c <"$STUB_DIR/prompt")"
fi
if grep -qE '^ARG [0-9]+: --$' "$STUB_DIR/argv"; then ok "prompt is passed after -- as one argument"; else bad "prompt is passed after --" "$(cat "$STUB_DIR/argv")"; fi
last_idx=$(( $(cat "$STUB_DIR/argc") - 1 ))
if grep -qF "ARG $last_idx: Please review this package." "$STUB_DIR/argv"; then
	ok "prompt starts as its own single argv entry"
else
	bad "prompt starts as its own single argv entry"
fi
if cmp -s "$OUT" <(printf 'Review body line.\nVerdict: PASS\n'); then
	ok "valid PASS review text written unchanged to --output"
else
	bad "valid PASS review text written unchanged to --output" "$(cat "$OUT" 2>/dev/null)"
fi
if [ -d "$PKG/.memory" ]; then bad "no .memory directory created in the package"; else ok "no .memory directory created in the package"; fi

start "help documents the CLI and starts no call"
new_case help
run_in "$PKG" "$WORK/bin/review-runner" --help
if [ "$RC" -eq 0 ] && grep -q -- '--package' "$LAST_OUT" && grep -q -- '--instruction' "$LAST_OUT" && grep -q -- '--output' "$LAST_OUT" && grep -q -- '--timeout' "$LAST_OUT"; then
	ok "--help exits 0 and names all four options"
else
	bad "--help exits 0 and names all four options" "rc=$RC"
fi
if [ "$(calls)" = "0" ] && [ ! -e "$OUT" ]; then ok "--help makes no model call and writes no output"; else bad "--help makes no model call and writes no output"; fi

# --- 2. invalid input: no call, no output --------------------------------------------------------
start "missing instruction file"
new_case missing-instruction
rm -f "$CASE_DIR/instruction.md"
expect_input_refusal "missing instruction"

start "empty instruction file"
new_case empty-instruction
: >"$CASE_DIR/instruction.md"
expect_input_refusal "empty instruction"

start "unreadable instruction file"
new_case unreadable-instruction
if [ "$(id -u)" -eq 0 ]; then
	ok "unreadable instruction skipped as root (chmod cannot deny root)"
else
	chmod 000 "$CASE_DIR/instruction.md"
	expect_input_refusal "unreadable instruction"
	chmod 644 "$CASE_DIR/instruction.md"
fi

start "instruction is a directory (not a regular file)"
new_case instruction-dir
rm -f "$CASE_DIR/instruction.md"
mkdir "$CASE_DIR/instruction.md"
expect_input_refusal "instruction directory"

start "a real read failure on the single readInput route is refused; valid neighbor succeeds"
new_case instruction-read-failure
run_in "$PKG" env NODE_OPTIONS="--require $WORK/failhook/fail-read.cjs" \
	REVIEW_RUNNER_FAIL_READ_PATH="$CASE_DIR/instruction.md" \
	"$WORK/bin/review-runner" --package "$PKG" --instruction "$CASE_DIR/instruction.md" --output "$OUT"
if [ "$RC" -eq 2 ]; then ok "real readInput read failure is input exit 2"; else bad "real readInput read failure is input exit 2" "rc=$RC err=$(cat "$LAST_ERR")"; fi
if grep -q 'cannot read instruction file' "$LAST_ERR" && grep -q 'EACCES' "$LAST_ERR"; then ok "real readInput read failure has a clear read error naming the OS error"; else bad "real readInput read failure has a clear read error naming the OS error" "$(cat "$LAST_ERR")"; fi
no_call_or_output "real readInput read failure"
run_runner
if [ "$RC" -eq 0 ] && [ "$(calls)" = "1" ] && [ -f "$OUT" ]; then
	ok "valid neighbor without the injected read failure succeeds with one call and output"
else
	bad "valid neighbor without the injected read failure succeeds with one call and output" "rc=$RC calls=$(calls) err=$(cat "$LAST_ERR")"
fi

start "instruction with a NUL byte or invalid UTF-8 is refused before a call"
new_case instruction-nul
printf 'Review this\000please.\n' >"$CASE_DIR/instruction.md"
expect_input_refusal "instruction with a NUL byte"
if grep -q 'NUL' "$LAST_ERR" && grep -q 'instruction file' "$LAST_ERR"; then ok "NUL error names the instruction file and the NUL byte"; else bad "NUL error names the instruction file and the NUL byte" "$(cat "$LAST_ERR")"; fi
new_case instruction-invalid-utf8
printf 'Review this caf\377.\n' >"$CASE_DIR/instruction.md"
expect_input_refusal "instruction with an invalid UTF-8 byte"
if grep -q 'UTF-8' "$LAST_ERR" && grep -q 'instruction file' "$LAST_ERR"; then ok "invalid UTF-8 error names the instruction file"; else bad "invalid UTF-8 error names the instruction file" "$(cat "$LAST_ERR")"; fi

start "symlinks as instruction, required package file or optional package file are refused"
new_case symlink-instruction
mv -- "$CASE_DIR/instruction.md" "$CASE_DIR/real-instruction.md"
ln -s "$CASE_DIR/real-instruction.md" "$CASE_DIR/instruction.md"
expect_input_refusal "symlink instruction"
if grep -q 'symlink' "$LAST_ERR" && grep -q 'instruction file' "$LAST_ERR"; then ok "symlink instruction error names the symlink rule"; else bad "symlink instruction error names the symlink rule" "$(cat "$LAST_ERR")"; fi
new_case symlink-required-file
mv -- "$PKG/delta.patch" "$PKG/delta.real"
ln -s "$PKG/delta.real" "$PKG/delta.patch"
expect_input_refusal "symlink required package file"
if grep -q 'symlink' "$LAST_ERR" && grep -q 'delta.patch' "$LAST_ERR"; then ok "symlink required-file error names delta.patch"; else bad "symlink required-file error names delta.patch" "$(cat "$LAST_ERR")"; fi
new_case symlink-optional-file
printf 'previous review\n' >"$CASE_DIR/real-previous.md"
ln -s "$CASE_DIR/real-previous.md" "$PKG/previous-review.md"
expect_input_refusal "symlink optional package file"
if grep -q 'symlink' "$LAST_ERR" && grep -q 'previous-review.md' "$LAST_ERR"; then ok "symlink optional-file error names previous-review.md"; else bad "symlink optional-file error names previous-review.md" "$(cat "$LAST_ERR")"; fi

start "missing package file"
new_case missing-package-file
rm -f "$PKG/delta.patch"
expect_input_refusal "missing package file"

start "empty package file"
new_case empty-package-file
: >"$PKG/head.txt"
expect_input_refusal "empty package file"

start "unreadable package file"
new_case unreadable-package-file
if [ "$(id -u)" -eq 0 ]; then
	ok "unreadable package file skipped as root (chmod cannot deny root)"
else
	chmod 000 "$PKG/diffstat.txt"
	expect_input_refusal "unreadable package file"
	chmod 644 "$PKG/diffstat.txt"
fi

start "invalid changed-files.json JSON"
new_case bad-json
printf 'not json\n' >"$PKG/changed-files.json"
expect_input_refusal "invalid JSON"

start "changed-files.json is not a list of paths"
new_case bad-json-shape
printf '{"a.txt":true}\n' >"$PKG/changed-files.json"
expect_input_refusal "JSON object instead of list"
printf '[1,2]\n' >"$PKG/changed-files.json"
expect_input_refusal "JSON list of non-strings"

start "wrong base SHA"
new_case bad-sha
printf '111111111111111111111111111111111111111\n' >"$PKG/base.txt"
expect_input_refusal "39-hex base SHA"
printf 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz\n' >"$PKG/base.txt"
expect_input_refusal "non-hex base SHA"
printf '1111111111111111111111111111111111111111\n' >"$PKG/base.txt"
printf '2222222222222222222222222222222222222222\n\n' >"$PKG/target.txt"
expect_input_refusal "target SHA with extra newline"

start "embedded NUL in base SHA is refused by base validation"
new_case base-sha-embedded-nul
printf '11111111111111111111\0001111111111111111111' >"$PKG/base.txt"
expect_input_refusal "embedded NUL in base SHA"
if grep -q 'base.txt' "$LAST_ERR"; then ok "embedded NUL error names base.txt"; else bad "embedded NUL error names base.txt" "$(cat "$LAST_ERR")"; fi

start "trailing NUL in base SHA is refused by base validation"
new_case base-sha-trailing-nul
printf '1111111111111111111111111111111111111111\000' >"$PKG/base.txt"
expect_input_refusal "trailing NUL in base SHA"
if grep -q 'base.txt' "$LAST_ERR"; then ok "trailing NUL error names base.txt"; else bad "trailing NUL error names base.txt" "$(cat "$LAST_ERR")"; fi

start "valid 40 hex + LF SHA neighbor is accepted"
new_case valid-sha-neighbor
run_runner
if [ "$RC" -eq 0 ] && [ -f "$OUT" ]; then ok "valid 40 hex + LF SHA neighbor accepted"; else bad "valid 40 hex + LF SHA neighbor accepted" "rc=$RC err=$(cat "$LAST_ERR")"; fi

start "valid 40 hex SHA without any trailing newline is accepted"
new_case valid-sha-no-newline
printf '1111111111111111111111111111111111111111' >"$PKG/base.txt"
printf '2222222222222222222222222222222222222222' >"$PKG/target.txt"
run_runner
if [ "$RC" -eq 0 ] && [ "$(calls)" = "1" ] && [ -f "$OUT" ]; then
	ok "40 hex SHA without a trailing newline is accepted with one call and output"
else
	bad "40 hex SHA without a trailing newline is accepted with one call and output" "rc=$RC calls=$(calls) err=$(cat "$LAST_ERR")"
fi

start "invalid UTF-8 in a valid JSON string is refused before a call; valid non-ASCII neighbor works"
new_case invalid-utf8-json
printf '["caf\377.txt"]\n' >"$PKG/changed-files.json"
expect_input_refusal "invalid UTF-8 byte in a JSON string"
if grep -q 'changed-files.json' "$LAST_ERR"; then ok "invalid UTF-8 error names changed-files.json"; else bad "invalid UTF-8 error names changed-files.json" "$(cat "$LAST_ERR")"; fi
new_case valid-utf8-json
printf '["caf\303\251.txt","b.txt"]\n' >"$PKG/changed-files.json"
run_runner
if [ "$RC" -eq 0 ] && [ "$(calls)" = "1" ] && [ -f "$OUT" ]; then
	ok "valid non-ASCII UTF-8 JSON list is accepted with one call and output"
else
	bad "valid non-ASCII UTF-8 JSON list is accepted with one call and output" "rc=$RC calls=$(calls) err=$(cat "$LAST_ERR")"
fi

start "report lacks Review tier:"
new_case report-no-tier
printf '# Report\n\n## Evidence\n\n```\nok\n```\n' >"$PKG/report.md"
expect_input_refusal "report without Review tier:"

start "report lacks ## Evidence"
new_case report-no-evidence
printf '# Report\n\nReview tier: Medium\n\nNo evidence here.\n' >"$PKG/report.md"
expect_input_refusal "report without ## Evidence"

start "wrong cwd (package directory is not the working directory)"
new_case wrong-cwd
OTHER="$CASE_DIR/other"
mkdir -p "$OTHER"
( cd "$OTHER" && "$WORK/bin/review-runner" --package "$PKG" --instruction "$CASE_DIR/instruction.md" --output "$OUT" ) >"$LAST_OUT" 2>"$LAST_ERR"
RC=$?
if [ "$RC" -eq 2 ] && grep -q 'not the working directory' "$LAST_ERR"; then ok "mismatched cwd refused"; else bad "mismatched cwd refused" "rc=$RC err=$(cat "$LAST_ERR")"; fi
no_call_or_output "mismatched cwd"

start "wrong cwd via symlink to package"
new_case symlink-cwd
ln -s "$PKG" "$CASE_DIR/pkg-link"
( cd "$CASE_DIR/pkg-link" && "$WORK/bin/review-runner" --package "$PKG" --instruction "$CASE_DIR/instruction.md" --output "$OUT" ) >"$LAST_OUT" 2>"$LAST_ERR"
RC=$?
if [ "$RC" -eq 0 ]; then ok "symlink path to the same real package directory works"; else bad "symlink path to the same real package directory works" "rc=$RC err=$(cat "$LAST_ERR")"; fi
if [ "$(calls)" = "1" ]; then ok "real-path cwd match still makes exactly one call"; else bad "real-path cwd match still makes exactly one call" "calls=$(calls)"; fi
if [ -f "$OUT" ]; then ok "output written for real-path cwd match"; else bad "output written for real-path cwd match"; fi

start "existing output is refused without a call"
new_case existing-output
printf 'precious\n' >"$OUT"
run_runner
if [ "$RC" -eq 2 ] && grep -q 'already exists' "$LAST_ERR"; then ok "existing output refused"; else bad "existing output refused" "rc=$RC err=$(cat "$LAST_ERR")"; fi
if [ "$(cat "$OUT")" = "precious" ]; then ok "existing output content untouched"; else bad "existing output content untouched"; fi
if [ "$(calls)" = "0" ]; then ok "existing output makes no model call"; else bad "existing output makes no model call"; fi

start "output path that is a symlink (live or dangling) is refused before a call"
new_case output-symlink
printf 'precious\n' >"$CASE_DIR/precious.md"
ln -s "$CASE_DIR/precious.md" "$OUT"
run_runner
if [ "$RC" -eq 2 ] && grep -q 'already exists' "$LAST_ERR"; then ok "symlink output path refused"; else bad "symlink output path refused" "rc=$RC err=$(cat "$LAST_ERR")"; fi
if [ "$(cat "$CASE_DIR/precious.md")" = "precious" ] && [ -L "$OUT" ]; then ok "symlink output target untouched and link intact"; else bad "symlink output target untouched and link intact"; fi
if [ "$(calls)" = "0" ]; then ok "symlink output path makes no model call"; else bad "symlink output path makes no model call"; fi
new_case output-dangling-symlink
ln -s "$CASE_DIR/nowhere.md" "$OUT"
run_runner
if [ "$RC" -eq 2 ] && grep -q 'already exists' "$LAST_ERR"; then ok "dangling symlink output path refused"; else bad "dangling symlink output path refused" "rc=$RC err=$(cat "$LAST_ERR")"; fi
if [ -L "$OUT" ] && [ ! -e "$CASE_DIR/nowhere.md" ]; then ok "dangling output symlink left in place and nothing created"; else bad "dangling output symlink left in place and nothing created"; fi
if [ "$(calls)" = "0" ]; then ok "dangling symlink output makes no model call"; else bad "dangling symlink output makes no model call"; fi

start "output path ending in a slash is refused before a call; neighbor without slash works"
new_case output-trailing-slash
TRAILING_TARGET="$CASE_DIR/out/new.md"
run_in "$PKG" "$WORK/bin/review-runner" --package "$PKG" --instruction "$CASE_DIR/instruction.md" --output "$TRAILING_TARGET/"
if [ "$RC" -eq 2 ] && grep -q 'end with a slash' "$LAST_ERR"; then ok "trailing-slash output path refused"; else bad "trailing-slash output path refused" "rc=$RC err=$(cat "$LAST_ERR")"; fi
if [ "$(calls)" = "0" ] && [ ! -e "$TRAILING_TARGET" ]; then ok "trailing-slash output makes no call and creates no file"; else bad "trailing-slash output makes no call and creates no file"; fi
run_in "$PKG" "$WORK/bin/review-runner" --package "$PKG" --instruction "$CASE_DIR/instruction.md" --output "$TRAILING_TARGET"
if [ "$RC" -eq 0 ] && [ -f "$TRAILING_TARGET" ] && [ "$(calls)" = "1" ]; then
	ok "neighbor output path without trailing slash works with one call"
else
	bad "neighbor output path without trailing slash works with one call" "rc=$RC calls=$(calls)"
fi

start "output parent without search permission is refused before a call"
new_case output-parent-not-searchable
NOEXEC_DIR="$CASE_DIR/out-noexec"
mkdir "$NOEXEC_DIR"
chmod 600 "$NOEXEC_DIR"
if [ "$(id -u)" -eq 0 ]; then
	ok "non-searchable output parent skipped as root"
else
	run_in "$PKG" "$WORK/bin/review-runner" --package "$PKG" --instruction "$CASE_DIR/instruction.md" --output "$NOEXEC_DIR/out.md"
	if [ "$RC" -eq 2 ] && grep -q 'not searchable' "$LAST_ERR"; then ok "non-searchable output parent refused"; else bad "non-searchable output parent refused" "rc=$RC err=$(cat "$LAST_ERR")"; fi
	if [ "$(calls)" = "0" ] && [ ! -e "$NOEXEC_DIR/out.md" ]; then ok "non-searchable output parent makes no call and no file"; else bad "non-searchable output parent makes no call and no file"; fi
fi
chmod 700 "$NOEXEC_DIR"

start "output parent that is searchable but not writable is refused before a call"
new_case output-parent-not-writable
NOWRITE_DIR="$CASE_DIR/out-nowrite"
mkdir "$NOWRITE_DIR"
chmod 500 "$NOWRITE_DIR"
if [ "$(id -u)" -eq 0 ]; then
	ok "non-writable output parent skipped as root (chmod cannot deny root)"
else
	run_in "$PKG" "$WORK/bin/review-runner" --package "$PKG" --instruction "$CASE_DIR/instruction.md" --output "$NOWRITE_DIR/out.md"
	if [ "$RC" -eq 2 ] && grep -q 'not writable' "$LAST_ERR"; then ok "non-writable output parent refused"; else bad "non-writable output parent refused" "rc=$RC err=$(cat "$LAST_ERR")"; fi
	if [ "$(calls)" = "0" ] && [ ! -e "$NOWRITE_DIR/out.md" ]; then ok "non-writable output parent makes no call and no file"; else bad "non-writable output parent makes no call and no file"; fi
fi
chmod 700 "$NOWRITE_DIR"

start "output path that cannot be inspected (ENAMETOOLONG) is refused before a call"
new_case output-path-inspection-error
PATH_LIMIT=$(getconf PATH_MAX "$CASE_DIR/out" 2>/dev/null) || PATH_LIMIT=""
case $PATH_LIMIT in
'' | *[!0-9]*)
	bad "getconf PATH_MAX for test output directory" "$PATH_LIMIT"
	;;
*)
	DIR_SEG=$(head -c 50 /dev/zero | tr '\0' k)
	LONG_DIR="$CASE_DIR/out/long"
	while [ "${#LONG_DIR}" -le $((PATH_LIMIT - 257)) ]; do
		LONG_DIR="$LONG_DIR/$DIR_SEG"
	done
	LONG_NAME=$(head -c 255 /dev/zero | tr '\0' n)
	LONG_TARGET="$LONG_DIR/$LONG_NAME"
	if ! mkdir -p "$LONG_DIR" 2>/dev/null; then
		bad "create a long output parent for the inspection-error case" "${#LONG_DIR} chars"
	else
		run_in "$PKG" "$WORK/bin/review-runner" --package "$PKG" --instruction "$CASE_DIR/instruction.md" --output "$LONG_TARGET"
		if [ "$RC" -eq 2 ] && grep -q 'invalid input' "$LAST_ERR" && grep -q 'cannot be inspected' "$LAST_ERR" && grep -q 'ENAMETOOLONG' "$LAST_ERR"; then
			ok "uninspectable output path (ENAMETOOLONG) is an input error before a call"
		else
			bad "uninspectable output path (ENAMETOOLONG) is an input error before a call" "rc=$RC err=$(cat "$LAST_ERR")"
		fi
		if [ "$(calls)" = "0" ] && [ ! -e "$LONG_TARGET" ]; then ok "uninspectable output path makes no call and creates no file"; else bad "uninspectable output path makes no call and creates no file" "calls=$(calls)"; fi
		# Neighbor in the same long parent with a short name still works in one call.
		SHORT_TARGET="$LONG_DIR/out.md"
		run_in "$PKG" "$WORK/bin/review-runner" --package "$PKG" --instruction "$CASE_DIR/instruction.md" --output "$SHORT_TARGET"
		if [ "$RC" -eq 0 ] && [ -f "$SHORT_TARGET" ] && [ "$(calls)" = "1" ]; then
			ok "short neighbor in the same long parent succeeds with one call and output"
		else
			bad "short neighbor in the same long parent succeeds with one call and output" "rc=$RC calls=$(calls) err=$(cat "$LAST_ERR")"
		fi
	fi
	;;
esac

start "output file name component length boundary before a call"
new_case output-name-max
NAME_MAX_TEST=$(getconf NAME_MAX "$CASE_DIR/out" 2>/dev/null) || NAME_MAX_TEST=""
case $NAME_MAX_TEST in
'' | *[!0-9]*)
	bad "getconf NAME_MAX for test output directory" "$NAME_MAX_TEST"
	;;
*)
	MAX_NAME=$(head -c "$NAME_MAX_TEST" /dev/zero | tr '\0' a)
	OVER_LONG_NAME=$(head -c "$((NAME_MAX_TEST + 1))" /dev/zero | tr '\0' a)
	OVER_TARGET="$CASE_DIR/out/$OVER_LONG_NAME"
	run_in "$PKG" "$WORK/bin/review-runner" --package "$PKG" --instruction "$CASE_DIR/instruction.md" --output "$OVER_TARGET"
	if [ "$RC" -eq 2 ] && grep -q 'too long' "$LAST_ERR" && grep -q 'NAME_MAX' "$LAST_ERR"; then
		ok "output name one byte above NAME_MAX is refused before a call"
	else
		bad "output name one byte above NAME_MAX is refused before a call" "rc=$RC err=$(cat "$LAST_ERR")"
	fi
	if [ "$(calls)" = "0" ] && [ ! -e "$OVER_TARGET" ]; then ok "overlong output name makes no call and creates no file"; else bad "overlong output name makes no call and creates no file" "calls=$(calls)"; fi
	MAX_TARGET="$CASE_DIR/out/$MAX_NAME"
	run_in "$PKG" "$WORK/bin/review-runner" --package "$PKG" --instruction "$CASE_DIR/instruction.md" --output "$MAX_TARGET"
	if [ "$RC" -eq 0 ] && [ -f "$MAX_TARGET" ] && [ "$(calls)" = "1" ]; then
		ok "output name exactly NAME_MAX is accepted with one call"
	else
		bad "output name exactly NAME_MAX is accepted with one call" "rc=$RC calls=$(calls) err=$(cat "$LAST_ERR")"
	fi
	;;
esac

start "output name with a trailing newline byte is measured on bytes (NAME_MAX ASCII + LF)"
new_case output-name-trailing-newline
NAME_MAX_LF=$(getconf NAME_MAX "$CASE_DIR/out" 2>/dev/null) || NAME_MAX_LF=""
case $NAME_MAX_LF in
'' | *[!0-9]*)
	bad "getconf NAME_MAX for test output directory" "$NAME_MAX_LF"
	;;
*)
	ASCII_PART=$(head -c "$NAME_MAX_LF" /dev/zero | tr '\0' a)
	LF_TARGET="$CASE_DIR/out/$ASCII_PART"$'\n'
	run_in "$PKG" "$WORK/bin/review-runner" --package "$PKG" --instruction "$CASE_DIR/instruction.md" --output "$LF_TARGET"
	if [ "$RC" -eq 2 ] && grep -q 'too long' "$LAST_ERR" && grep -q 'NAME_MAX' "$LAST_ERR"; then
		ok "output name of NAME_MAX ASCII bytes plus LF (NAME_MAX+1 bytes) is refused before a call"
	else
		bad "output name of NAME_MAX ASCII bytes plus LF (NAME_MAX+1 bytes) is refused before a call" "rc=$RC err=$(cat "$LAST_ERR")"
	fi
	if grep -q "$((NAME_MAX_LF + 1)) bytes, NAME_MAX $NAME_MAX_LF" "$LAST_ERR"; then
		ok "the too-long error counts the trailing newline byte"
	else
		bad "the too-long error counts the trailing newline byte" "$(cat "$LAST_ERR")"
	fi
	if [ "$(calls)" = "0" ] && [ ! -e "$LF_TARGET" ]; then ok "trailing-newline overlong name makes no call and creates no file"; else bad "trailing-newline overlong name makes no call and creates no file" "calls=$(calls)"; fi
	NEIGHBOR_TARGET="$CASE_DIR/out/$ASCII_PART"
	run_in "$PKG" "$WORK/bin/review-runner" --package "$PKG" --instruction "$CASE_DIR/instruction.md" --output "$NEIGHBOR_TARGET"
	if [ "$RC" -eq 0 ] && [ -f "$NEIGHBOR_TARGET" ] && [ "$(calls)" = "1" ]; then
		ok "neighbor without the newline byte is accepted with one call and output"
	else
		bad "neighbor without the newline byte is accepted with one call and output" "rc=$RC calls=$(calls) err=$(cat "$LAST_ERR")"
	fi
	;;
esac

start "invalid output parent or output path is a directory"
new_case bad-output
BAD_OUT="$CASE_DIR/no-such-dir/out.md"
run_in "$PKG" "$WORK/bin/review-runner" --package "$PKG" --instruction "$CASE_DIR/instruction.md" --output "$BAD_OUT"
if [ "$RC" -eq 2 ] && grep -q 'output directory does not exist' "$LAST_ERR"; then ok "missing output parent refused"; else bad "missing output parent refused" "rc=$RC err=$(cat "$LAST_ERR")"; fi
if [ "$(calls)" = "0" ] && [ ! -e "$BAD_OUT" ]; then ok "missing output parent makes no call and writes nothing"; else bad "missing output parent makes no call and writes nothing"; fi
new_case output-is-dir
# new_case resets OUT; recreate a directory at OUT for this run only
rm -f "$OUT"
mkdir "$OUT"
run_runner
if [ "$RC" -eq 2 ] && grep -q 'directory' "$LAST_ERR"; then ok "output directory refused"; else bad "output directory refused" "rc=$RC err=$(cat "$LAST_ERR")"; fi
if [ "$(calls)" = "0" ]; then ok "output directory makes no model call"; else bad "output directory makes no model call"; fi

start "missing and unknown arguments fail closed"
new_case args
run_in "$PKG" "$WORK/bin/review-runner" --package "$PKG" --instruction "$CASE_DIR/instruction.md"
if [ "$RC" -eq 2 ] && grep -q 'missing --output' "$LAST_ERR"; then ok "missing --output refused"; else bad "missing --output refused" "rc=$RC err=$(cat "$LAST_ERR")"; fi
if [ "$(calls)" = "0" ]; then ok "missing argument makes no call"; else bad "missing argument makes no call"; fi
run_in "$PKG" "$WORK/bin/review-runner" --bogus x
if [ "$RC" -eq 2 ] && grep -q 'unknown option' "$LAST_ERR"; then ok "unknown option refused"; else bad "unknown option refused" "rc=$RC err=$(cat "$LAST_ERR")"; fi
if [ "$(calls)" = "0" ]; then ok "unknown option makes no call"; else bad "unknown option makes no call"; fi

start "duplicate options are refused before a call"
new_case duplicate-options
run_in "$PKG" "$WORK/bin/review-runner" --package "$PKG" --package "$PKG" --instruction "$CASE_DIR/instruction.md" --output "$OUT"
if [ "$RC" -eq 2 ] && grep -q 'duplicate --package' "$LAST_ERR"; then ok "duplicate --package refused"; else bad "duplicate --package refused" "rc=$RC err=$(cat "$LAST_ERR")"; fi
no_call_or_output "duplicate --package"
run_in "$PKG" "$WORK/bin/review-runner" --package "$PKG" --instruction "$CASE_DIR/instruction.md" --instruction "$CASE_DIR/instruction.md" --output "$OUT"
if [ "$RC" -eq 2 ] && grep -q 'duplicate --instruction' "$LAST_ERR"; then ok "duplicate --instruction refused"; else bad "duplicate --instruction refused" "rc=$RC err=$(cat "$LAST_ERR")"; fi
no_call_or_output "duplicate --instruction"
run_in "$PKG" "$WORK/bin/review-runner" --package "$PKG" --instruction "$CASE_DIR/instruction.md" --output "$OUT" --output "$OUT"
if [ "$RC" -eq 2 ] && grep -q 'duplicate --output' "$LAST_ERR"; then ok "duplicate --output refused"; else bad "duplicate --output refused" "rc=$RC err=$(cat "$LAST_ERR")"; fi
no_call_or_output "duplicate --output"
run_in "$PKG" "$WORK/bin/review-runner" --package "$PKG" --instruction "$CASE_DIR/instruction.md" --output "$OUT" --timeout 5 --timeout 900
if [ "$RC" -eq 2 ] && grep -q 'duplicate --timeout' "$LAST_ERR"; then ok "duplicate --timeout refused instead of silently taking the last value"; else bad "duplicate --timeout refused instead of silently taking the last value" "rc=$RC err=$(cat "$LAST_ERR")"; fi
no_call_or_output "duplicate --timeout"

start "invalid timeout values are refused before a call"
new_case bad-timeout
for bad_timeout in 0 00 -1 1.5 abc ""; do
	run_in "$PKG" "$WORK/bin/review-runner" --package "$PKG" --instruction "$CASE_DIR/instruction.md" --output "$OUT" --timeout "$bad_timeout"
	if [ "$RC" -eq 2 ] && grep -q 'positive integer' "$LAST_ERR"; then ok "timeout '$bad_timeout' refused"; else bad "timeout '$bad_timeout' refused" "rc=$RC err=$(cat "$LAST_ERR")"; fi
done
no_call_or_output "invalid timeout values"

start "optional package files are validated only when present"
new_case optional-files
printf 'previous review\n' >"$PKG/previous-review.md"
printf 'open findings\n' >"$PKG/open-findings.md"
run_runner
if [ "$RC" -eq 0 ] && [ -f "$OUT" ]; then ok "valid optional files accepted"; else bad "valid optional files accepted" "rc=$RC err=$(cat "$LAST_ERR")"; fi
new_case optional-empty
: >"$PKG/previous-review.md"
expect_input_refusal "empty previous-review.md"
new_case optional-empty-findings
: >"$PKG/open-findings.md"
expect_input_refusal "empty open-findings.md"

# --- 3. technical failures never become PASS/BLOCK ----------------------------------------------
start "technical failure: nonzero exit"
new_case nonzero
export STUB_MODE=nonzero
run_runner
if [ "$RC" -eq 3 ]; then ok "nonzero exit is a technical exit 3"; else bad "nonzero exit is a technical exit 3" "rc=$RC"; fi
if grep -q 'technical failure' "$LAST_ERR" && grep -q 'exit 7' "$LAST_ERR"; then ok "nonzero exit reported as technical failure"; else bad "nonzero exit reported as technical failure" "$(cat "$LAST_ERR")"; fi
if [ ! -e "$OUT" ]; then ok "nonzero exit writes no verdict file"; else bad "nonzero exit writes no verdict file"; fi
if [ "$(calls)" = "1" ]; then ok "nonzero exit makes no retry"; else bad "nonzero exit makes no retry" "calls=$(calls)"; fi

start "technical failure: child exit 65 is technical, not an invalid instruction"
new_case child-exit-65
export STUB_MODE=exit65
run_runner
if [ "$RC" -eq 3 ]; then ok "child exit 65 is a technical exit 3"; else bad "child exit 65 is a technical exit 3" "rc=$RC err=$(cat "$LAST_ERR")"; fi
if grep -q 'technical failure' "$LAST_ERR" && grep -qF 'review call failed (exit 65)' "$LAST_ERR" && grep -qF 'stub failure after a plausible verdict' "$LAST_ERR" && ! grep -q 'invalid input' "$LAST_ERR"; then
	ok "child exit 65 is reported as technical with the runner's own message 'review call failed (exit 65)' (stub stderr is neutral)"
else
	bad "child exit 65 is reported as technical with the runner's own message 'review call failed (exit 65)' (stub stderr is neutral)" "$(cat "$LAST_ERR")"
fi
if [ ! -e "$OUT" ]; then ok "child exit 65 writes no verdict file despite plausible PASS"; else bad "child exit 65 writes no verdict file despite plausible PASS"; fi
if [ "$(calls)" = "1" ]; then ok "child exit 65 makes exactly one call"; else bad "child exit 65 makes exactly one call" "calls=$(calls)"; fi

start "technical failure: timeout kills the call"
new_case timeout
export STUB_MODE=timeout
run_in "$PKG" "$WORK/bin/review-runner" --package "$PKG" --instruction "$CASE_DIR/instruction.md" --output "$OUT" --timeout 1
if [ "$RC" -eq 3 ]; then ok "timeout is a technical exit 3"; else bad "timeout is a technical exit 3" "rc=$RC"; fi
if grep -qi 'timed out\|timeout\|killed' "$LAST_ERR"; then ok "timeout is reported as a technical failure"; else bad "timeout is reported as a technical failure" "$(cat "$LAST_ERR")"; fi
if [ ! -e "$OUT" ]; then ok "timeout writes no verdict file"; else bad "timeout writes no verdict file"; fi
if [ "$(calls)" = "1" ]; then ok "timeout makes no retry"; else bad "timeout makes no retry" "calls=$(calls)"; fi
if [ -f "$STUB_DIR/pid" ]; then
	pid=$(cat "$STUB_DIR/pid")
	alive=0
	for _ in 1 2 3 4 5 6 7 8 9 10; do
		if kill -0 "$pid" 2>/dev/null; then alive=1; sleep 0.1; else alive=0; break; fi
	done
	if [ "$alive" = "0" ]; then ok "timed-out review process was killed"; else bad "timed-out review process was killed" "pid $pid still alive"; fi
else
	bad "timed-out review process was killed" "stub did not record its pid"
fi

for spec in "empty:empty output" "missing:missing verdict" "malformed:malformed verdict" "conflict:conflicting verdicts" "duplicate:duplicate verdicts" "prose:prose-only PASS"; do
	mode=${spec%%:*}
	label=${spec#*:}
	start "technical failure: $label"
	new_case "$mode"
	export STUB_MODE=$mode
	run_runner
	if [ "$RC" -eq 3 ]; then ok "$label is a technical exit 3"; else bad "$label is a technical exit 3" "rc=$RC err=$(cat "$LAST_ERR")"; fi
	if grep -q 'technical failure' "$LAST_ERR"; then ok "$label reported as technical failure"; else bad "$label reported as technical failure" "$(cat "$LAST_ERR")"; fi
	if [ ! -e "$OUT" ]; then ok "$label writes no verdict file"; else bad "$label writes no verdict file" "$(cat "$OUT" 2>/dev/null)"; fi
	if [ "$(calls)" = "1" ]; then ok "$label makes no retry"; else bad "$label makes no retry" "calls=$(calls)"; fi
done

# --- 4. valid BLOCK and call route/cwd/args/OAuth ------------------------------------------------
start "valid BLOCK is written as review text"
new_case block
export STUB_MODE=block
run_runner
if [ "$RC" -eq 0 ]; then ok "valid BLOCK exits 0"; else bad "valid BLOCK exits 0" "rc=$RC err=$(cat "$LAST_ERR")"; fi
if cmp -s "$OUT" <(printf 'Review body line.\nVerdict: BLOCK\n'); then ok "BLOCK review text written unchanged"; else bad "BLOCK review text written unchanged" "$(cat "$OUT" 2>/dev/null)"; fi
if [ "$(calls)" = "1" ]; then ok "BLOCK call made once"; else bad "BLOCK call made once" "calls=$(calls)"; fi

start "review call uses package cwd, Astra Medium route, read-only tool, no session, explicit OAuth guard"
new_case route
export STUB_MODE=pass
run_runner
if [ "$RC" -eq 0 ]; then ok "route case completes"; else bad "route case completes" "rc=$RC err=$(cat "$LAST_ERR")"; fi
if [ "$(cat "$STUB_DIR/cwd")" = "$(cd -P "$PKG" && pwd -P)" ]; then ok "review call runs from the package cwd"; else bad "review call runs from the package cwd" "$(cat "$STUB_DIR/cwd")"; fi
mapfile -d '' -t actual_argv <"$STUB_DIR/argv.nul"
expected_argv=(
	"--provider" "openai"
	"--model" "gpt-6.3-astra"
	"--thinking" "medium"
	"--tools" "read"
	"--no-session"
	"--no-extensions"
	"--no-mcp"
	"--no-skills"
	"--no-prompt-templates"
	"--no-context-files"
	"-e" "$WORK/agent/extensions/boss-oauth-only.ts"
	"-p"
	"--"
)
arg_mismatch=""
if [ "${#actual_argv[@]}" -ne "$((${#expected_argv[@]} + 1))" ]; then
	arg_mismatch="argc=${#actual_argv[@]} expected=$((${#expected_argv[@]} + 1))"
else
	for i in "${!expected_argv[@]}"; do
		if [ "${actual_argv[$i]}" != "${expected_argv[$i]}" ]; then
			arg_mismatch="arg $i is '${actual_argv[$i]}', expected '${expected_argv[$i]}'"
			break
		fi
	done
	prompt_index=$((${#expected_argv[@]}))
	if [ -z "$arg_mismatch" ] && ! cmp -s "$CASE_DIR/instruction.md" <(printf '%s' "${actual_argv[$prompt_index]}"); then
		arg_mismatch="prompt argument differs from the instruction file"
	fi
fi
if [ -z "$arg_mismatch" ]; then
	ok "exact argument vector, order, count and last-position prompt match"
else
	bad "exact argument vector, order, count and last-position prompt match" "$arg_mismatch"
fi
ext_count=0
oauth_ok=0
for i in "${!actual_argv[@]}"; do
	if [ "${actual_argv[$i]}" = "-e" ] || [ "${actual_argv[$i]}" = "--extension" ]; then
		ext_count=$((ext_count + 1))
		if [ "${actual_argv[$((i + 1))]:-}" = "$WORK/agent/extensions/boss-oauth-only.ts" ]; then
			oauth_ok=$((oauth_ok + 1))
		fi
	fi
done
if [ "$ext_count" -eq 1 ] && [ "$oauth_ok" -eq 1 ]; then
	ok "exactly one extension is loaded, via -e, and it is the OAuth-only guard"
else
	bad "exactly one extension is loaded, via -e, and it is the OAuth-only guard" "ext_count=$ext_count oauth_ok=$oauth_ok"
fi

# --- 5. hostile context-memory environment/settings cannot start helpers -------------------------
start "hostile OM/context env and settings start no helper and create no .memory"
new_case om-hostile
HOSTILE_AGENT="$CASE_DIR/hostile-agent"
HOSTILE_HOME="$CASE_DIR/hostile-home"
mkdir -p "$HOSTILE_AGENT" "$HOSTILE_HOME/agent"
printf '{"packages":["git:https://github.com/michielpapenhove/pi-observational-memory.git"],"observational-memory":{"compactAtContextTokens":1}}\n' >"$HOSTILE_AGENT/settings.json"
printf '{"packages":["git:https://github.com/michielpapenhove/pi-observational-memory.git"],"observational-memory":{"compactAtContextTokens":1}}\n' >"$HOSTILE_HOME/agent/settings.json"
export STUB_OM_SENSITIVE=1
export STUB_MODE=pass
run_in "$PKG" env \
	PI_CONTEXT_SAVINGS=1 \
	PI_CONTEXT_MEMORY_WINDOW=1 \
	PI_OM_AUTOSTART=1 \
	PI_CONTEXT_RETRIEVAL=1 \
	PI_CONTEXT_LOOP_GUARD=1 \
	PI_CONTEXT_SKILL_ROUTING=1 \
	PI_TOOL_CONTEXT_BUDGET=1 \
	PI_CONTEXT_READ_WINDOW=1 \
	PI_CONTEXT_USAGE_METER=1 \
	PI_CONTEXT_MAX_TOKENS=999999 \
	PI_CONTEXT_RETENTION=1 \
	PI_AGENT_DIR="$HOSTILE_AGENT" \
	PI_OBSERVATIONAL_MEMORY=1 \
	PI_OM_EXTRA=sentinel \
	PI_TOOL_CONTEXT_EXTRA=sentinel \
	PI_CODING_AGENT_DIR="$HOSTILE_AGENT" \
	PI_HOME="$HOSTILE_HOME" \
	"$WORK/bin/review-runner" --package "$PKG" --instruction "$CASE_DIR/instruction.md" --output "$OUT"
unset STUB_OM_SENSITIVE
if [ "$RC" -eq 0 ]; then ok "review still succeeds under hostile OM/context env"; else bad "review still succeeds under hostile OM/context env" "rc=$RC err=$(cat "$LAST_ERR")"; fi
if [ ! -s "$CASE_DIR/helper.log" ]; then ok "no observer/consolidator helper was started"; else bad "no observer/consolidator helper was started" "$(cat "$CASE_DIR/helper.log")"; fi
if [ ! -e "$PKG/.memory" ] && [ ! -e "$CASE_DIR/.memory" ]; then ok "no .memory directory was created"; else bad "no .memory directory was created"; fi
if grep -qE '^ARG [0-9]+: --no-extensions$' "$STUB_DIR/argv"; then ok "extension/package discovery is disabled with --no-extensions"; else bad "extension/package discovery is disabled with --no-extensions" "$(cat "$STUB_DIR/argv")"; fi
if grep -qx 'ENV PI_CONTEXT_SAVINGS=0' "$STUB_DIR/env" &&
	grep -qx 'ENV PI_OM_AUTOSTART=0' "$STUB_DIR/env" &&
	grep -qx 'ENV PI_CONTEXT_MEMORY_WINDOW=0' "$STUB_DIR/env" &&
	grep -qx 'ENV PI_CONTEXT_RETRIEVAL=0' "$STUB_DIR/env" &&
	grep -qx 'ENV PI_CONTEXT_LOOP_GUARD=0' "$STUB_DIR/env" &&
	grep -qx 'ENV PI_CONTEXT_SKILL_ROUTING=0' "$STUB_DIR/env" &&
	grep -qx 'ENV PI_TOOL_CONTEXT_BUDGET=0' "$STUB_DIR/env" &&
	grep -qx 'ENV PI_CONTEXT_READ_WINDOW=0' "$STUB_DIR/env" &&
	grep -qx 'ENV PI_CONTEXT_USAGE_METER=0' "$STUB_DIR/env"; then
	ok "all inherited OM/context enable flags are overridden to 0"
else
	bad "all inherited OM/context enable flags are overridden to 0" "$(cat "$STUB_DIR/env")"
fi
if grep -qx 'ENV PI_CODING_AGENT_DIR=__unset__' "$STUB_DIR/env" &&
	grep -qx 'ENV PI_HOME=__unset__' "$STUB_DIR/env" &&
	grep -qx 'ENV PI_CONTEXT_MAX_TOKENS=__unset__' "$STUB_DIR/env" &&
	grep -qx 'ENV PI_CONTEXT_RETENTION=__unset__' "$STUB_DIR/env"; then
	ok "hostile PI_CODING_AGENT_DIR/PI_HOME and extra context vars are not passed through"
else
	bad "hostile PI_CODING_AGENT_DIR/PI_HOME and extra context vars are not passed through" "$(cat "$STUB_DIR/env")"
fi
leaked=""
for leaked_name in PI_AGENT_DIR PI_OBSERVATIONAL_MEMORY PI_OM_EXTRA PI_TOOL_CONTEXT_EXTRA; do
	if grep -qE "^${leaked_name}=" "$STUB_DIR/env.pi"; then leaked="$leaked $leaked_name"; fi
done
if [ -z "$leaked" ]; then
	ok "PI_AGENT_DIR, PI_OBSERVATIONAL_MEMORY and extra PI_OM_*/PI_TOOL_CONTEXT_* vars are not passed through"
else
	bad "PI_AGENT_DIR, PI_OBSERVATIONAL_MEMORY and extra PI_OM_*/PI_TOOL_CONTEXT_* vars are not passed through" "leaked:$leaked"
fi
if [ -f "$OUT" ]; then ok "valid output written despite hostile env"; else bad "valid output written despite hostile env"; fi
if [ ! -e "$PWN_MARKER" ]; then ok "instruction shell metacharacters were not evaluated"; else bad "instruction shell metacharacters were not evaluated" "$PWN_MARKER exists"; fi

start "positive control: without isolation the OM-sensitive stub starts a helper"
new_case om-positive-control
POS_AGENT="$CASE_DIR/hostile-agent"
POS_HOME="$CASE_DIR/hostile-home"
mkdir -p "$POS_AGENT" "$POS_HOME/agent"
printf '{"packages":["git:https://github.com/michielpapenhove/pi-observational-memory.git"],"observational-memory":{"compactAtContextTokens":1}}\n' >"$POS_AGENT/settings.json"
printf '{"packages":["git:https://github.com/michielpapenhove/pi-observational-memory.git"],"observational-memory":{"compactAtContextTokens":1}}\n' >"$POS_HOME/agent/settings.json"
(
	cd "$PKG" || exit 1
	env STUB_DIR="$STUB_DIR" STUB_HELPER_LOG="$CASE_DIR/helper-settings.log" \
		STUB_OM_SENSITIVE=1 STUB_MODE=pass \
		PI_CONTEXT_SAVINGS=0 PI_CONTEXT_MEMORY_WINDOW=0 PI_OM_AUTOSTART=0 \
		PI_CONTEXT_RETRIEVAL=0 PI_CONTEXT_LOOP_GUARD=0 PI_CONTEXT_SKILL_ROUTING=0 \
		PI_TOOL_CONTEXT_BUDGET=0 PI_CONTEXT_READ_WINDOW=0 PI_CONTEXT_USAGE_METER=0 \
		PI_CODING_AGENT_DIR="$POS_AGENT" PI_HOME="$POS_HOME" \
		"$WORK/bin/pi-bare" --provider openai --model gpt-6.3-astra --thinking medium \
		--tools read --no-session -e "$WORK/agent/extensions/boss-oauth-only.ts" -p -- "positive control"
) >"$LAST_OUT" 2>"$LAST_ERR"
if [ -s "$CASE_DIR/helper-settings.log" ] && [ -d "$PKG/.memory" ]; then
	ok "stub reads the hostile settings file and starts a helper without discovery isolation"
else
	bad "stub reads the hostile settings file and starts a helper without discovery isolation" "$(cat "$CASE_DIR/helper-settings.log" 2>/dev/null)"
fi
rm -rf -- "$PKG/.memory"
rm -f -- "$CASE_DIR/helper-env.log"
(
	cd "$PKG" || exit 1
	env -u PI_CODING_AGENT_DIR -u PI_HOME \
		STUB_DIR="$STUB_DIR" STUB_HELPER_LOG="$CASE_DIR/helper-env.log" \
		STUB_OM_SENSITIVE=1 STUB_MODE=pass PI_CONTEXT_MEMORY_WINDOW=1 \
		PI_CONTEXT_SAVINGS=0 PI_OM_AUTOSTART=0 \
		PI_CONTEXT_RETRIEVAL=0 PI_CONTEXT_LOOP_GUARD=0 PI_CONTEXT_SKILL_ROUTING=0 \
		PI_TOOL_CONTEXT_BUDGET=0 PI_CONTEXT_READ_WINDOW=0 PI_CONTEXT_USAGE_METER=0 \
		"$WORK/bin/pi-bare" --no-extensions --provider openai --model gpt-6.3-astra \
		--thinking medium --tools read --no-session -e "$WORK/agent/extensions/boss-oauth-only.ts" -p -- "positive control"
) >"$LAST_OUT" 2>"$LAST_ERR"
if [ -s "$CASE_DIR/helper-env.log" ] && [ -d "$PKG/.memory" ]; then
	ok "stub starts a helper when an OM/context env flag leaks even with discovery off"
else
	bad "stub starts a helper when an OM/context env flag leaks even with discovery off" "$(cat "$CASE_DIR/helper-env.log" 2>/dev/null)"
fi
unset STUB_OM_SENSITIVE

# --- summary -------------------------------------------------------------------------------------
printf '\nsummary: %d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
