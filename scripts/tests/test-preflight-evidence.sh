#!/usr/bin/env bash
# Tests for `bin/preflight --evidence-out FILE --ci [--fresh]` — one real gate run, captured as an
# insertable `## Evidence` fragment.
#
# Why these exist: a report's`## Evidence` block was written by hand, so the rc, the output and the
# commit it named were whatever the worker remembered rather than what the gate printed. The opt-in
# is one run of the unchanged preflight_main, so these cases pin the parts that can lie: the exit
# code is preflight_main's own and not tee's, a red gate stays red in the fragment, the last 20
# lines are the real ones, a fence inside the output cannot cut the block short, the target is
# private and never overwritten or followed, a dirty worktree or a HEAD that moves under the run is
# refused with no evidence left behind, and the default path without the flag is unchanged.
#
# Hermetic: a throwaway git repo, a stub bin/ci steered by control files, env -i, no network, no
# model call, no remote write. The real bin/preflight and the real readers (bin/review-package
# prepare, bin/delegate's evidence readers) are driven, never edited.
#
# Run it directly, or through `bin/test-changed --base main`.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PREFLIGHT="$HERE/bin/preflight"
REVIEW_PACKAGE="$HERE/bin/review-package"
DELEGATE="$HERE/bin/delegate"
for f in "$PREFLIGHT" "$REVIEW_PACKAGE" "$DELEGATE"; do
	[ -f "$f" ] || {
		printf 'FATAL: %s is missing\n' "$f" >&2
		exit 1
	}
done
NODE_BIN="$(command -v node)" || {
	printf 'FATAL: node is not on PATH\n' >&2
	exit 1
}
command -v git >/dev/null 2>&1 || {
	printf 'FATAL: git is not on PATH\n' >&2
	exit 1
}

WORK="$(mktemp -d)" || exit 1
trap 'rm -rf -- "$WORK"' EXIT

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
case_start() {
	CASE_N=$((CASE_N + 1))
	CASE=$1
}
expect_rc() { # <why> <0|nonzero>
	case $2 in
	0) [ "$RC" -eq 0 ] && pass "$1" || fail "$1" "exit $RC" "$OUT" ;;
	*) [ "$RC" -ne 0 ] && pass "$1" || fail "$1" "exit 0, expected a refusal" "$OUT" ;;
	esac
}
out_has() {
	if grep -Fq -- "$1" <<<"$OUT"; then pass "$2"; else fail "$2" "missing: $1" "$OUT"; fi
}
out_lacks() {
	if grep -Fq -- "$1" <<<"$OUT"; then fail "$2" "unexpected: $1" "$OUT"; else pass "$2"; fi
}
file_has() { # <file> <literal> <why>
	if grep -Fq -- "$2" "$1" 2>/dev/null; then pass "$3"; else fail "$3" "missing: $2" "$(cat "$1" 2>/dev/null)"; fi
}
file_lacks() {
	if grep -Fq -- "$2" "$1" 2>/dev/null; then fail "$3" "unexpected: $2" "$(cat "$1" 2>/dev/null)"; else pass "$3"; fi
}

ROOT=$WORK/root
HOME_DIR=$WORK/home
CTL=$WORK/ctl
OUTDIR=$WORK/out
FIX=$WORK/repo
mkdir -p "$ROOT" "$HOME_DIR" "$CTL" "$OUTDIR" "$FIX/bin"

# The stub bin/ci: its behaviour comes from $PF_EV_CTL so one fixture covers every case, and it
# appends one byte to $CTL/runs per start, so that file's line count is "how many times the gate
# ran". The real bin/ci is never touched.
cat >"$FIX/bin/ci" <<'STUB'
#!/usr/bin/env bash
printf 'x\n' >>"$PF_EV_CTL/runs"
mode=$(cat "$PF_EV_CTL/mode" 2>/dev/null || printf green)
case $mode in
green)
	printf 'job one ok\n'
	printf 'ci: 1/1 runnable green, 0 skipped, 0 failed\n'
	exit 0
	;;
red)
	printf 'FAIL job one: expected 1, got 2\n'
	printf 'ci: 0/1 runnable green, 0 skipped, 1 failed\n'
	exit 1
	;;
many)
	i=1
	while [ "$i" -le 40 ]; do
		printf 'line-%02d\n' "$i"
		i=$((i + 1))
	done
	printf 'ci: 1/1 runnable green, 0 skipped, 0 failed\n'
	exit 0
	;;
fence)
	printf 'a line with ``` inside\n'
	printf '```\n'
	printf 'inside a pasted fence\n'
	printf '````\n'
	printf 'ci: 1/1 runnable green, 0 skipped, 0 failed\n'
	exit 0
	;;
movehead)
	git commit -q --allow-empty -m 'moved by the run'
	printf 'ci: 1/1 runnable green, 0 skipped, 0 failed\n'
	exit 0
	;;
dirty)
	printf 'left behind\n' >untracked-by-the-run.txt
	printf 'ci: 1/1 runnable green, 0 skipped, 0 failed\n'
	exit 0
	;;
failstatus)
	: >"$PF_EV_CTL/fail-status"
	printf 'ci: 1/1 runnable green, 0 skipped, 0 failed\n'
	exit 0
	;;
symlinkdir)
	mkdir -p "$PF_EV_CTL/dir-created"
	ln -s "$PF_EV_CTL/dir-created" "$(cat "$PF_EV_CTL/symlink-target")"
	printf 'ci: 1/1 runnable green, 0 skipped, 0 failed\n'
	exit 0
	;;
esac
printf 'ci: 0/1 runnable green, 0 skipped, 1 failed\n'
exit 1
STUB

# The fixture checkout: main -> feat with one changed shell file so `--ci` has a diff to look at.
(
	export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
	export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com
	export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com
	cd "$FIX" || exit 1
	git init -q -b main || exit 1
	git add bin/ci
	git commit -qm base || exit 1
	git checkout -q -b feat || exit 1
	printf '#!/usr/bin/env bash\necho hi\n' >changed.sh
	git add changed.sh
	git commit -qm change || exit 1
) || {
	printf 'FATAL: could not build the fixture repo\n' >&2
	exit 1
}
SPEC_FILE=$WORK/spec.md
printf 'spec body\n' >"$SPEC_FILE"

GIT_ENV=(GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
	GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com
	GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com)

# run_pf [args...] — the real bin/preflight, in the fixture checkout, isolated from the machine:
# stdout+stderr in OUT, exit status in RC.
run_pf() {
	OUT=$(cd "$FIX" && env -i PATH="$PATH" HOME="$HOME_DIR" TMPDIR="$WORK" \
		PI_SPACE_ROOT="$ROOT" PI_BOSS_ROOT="$ROOT" PF_EV_CTL="$CTL" "${GIT_ENV[@]}" \
		bash "$PREFLIGHT" "$@" 2>&1)
	RC=$?
}

# A git that fails `status` when $CTL/fail-status exists — every other call goes to the real git.
# That is how "git status cannot answer" is staged before, and after, a real run without touching
# the fixture or the real git.
# The real git binary, never the session's git wrapper: a wrapper that resolves `git` from PATH would
# find this stub first and exec itself in a loop.
REAL_GIT=""
for candidate in /usr/bin/git /bin/git /usr/local/bin/git; do
	[ -x "$candidate" ] && {
		REAL_GIT=$candidate
		break
	}
done
[ -n "$REAL_GIT" ] || REAL_GIT=$(command -v git)
[ -n "$REAL_GIT" ] && [ -x "$REAL_GIT" ] || {
	printf 'FATAL: no real git binary found\n' >&2
	exit 1
}
mkdir -p "$WORK/gitstub"
cat >"$WORK/gitstub/git" <<'GITSTUB'
#!/usr/bin/env bash
if [ "${1:-}" = status ] && [ -f "$PF_EV_CTL/fail-status" ]; then
	printf 'fatal: simulated git status failure\n' >&2
	exit 128
fi
exec "$REAL_GIT" "$@"
GITSTUB
chmod +x "$WORK/gitstub/git"

# Read/write failures inside the fragment build: a `tail` that fails the `-n 20` read-back, and a
# `cat` that fails on the tail file. Each is switched on by its own flag, so the rest of the run —
# and every other `tail`/`cat` the gate itself calls — behaves normally.
mkdir -p "$WORK/readstub"
REAL_TAIL=$(command -v tail)
REAL_CAT=$(command -v cat)
cat >"$WORK/readstub/tail" <<'TAILSTUB'
#!/usr/bin/env bash
if [ "${1:-} ${2:-}" = "-n 20" ] && [ -f "$PF_EV_CTL/fail-tail" ]; then
	printf 'tail: simulated read-back failure\n' >&2
	exit 1
fi
exec "$REAL_TAIL" "$@"
TAILSTUB
cat >"$WORK/readstub/cat" <<'CATSTUB'
#!/usr/bin/env bash
if [ -f "$PF_EV_CTL/fail-cat" ]; then
	case " $* " in
	*preflight-evidence-tail*)
		printf 'cat: simulated write-step read failure\n' >&2
		exit 1
		;;
	esac
fi
exec "$REAL_CAT" "$@"
CATSTUB
# A `tee` that passes the run's output through and then fails, as a capture file on a full disk
# would: the gate's own output is still seen, the capture is a lie, and the export must refuse.
REAL_TEE=$(command -v tee)
cat >"$WORK/readstub/tee" <<'TEESTUB'
#!/usr/bin/env bash
if [ -f "$PF_EV_CTL/fail-tee" ]; then
	"$REAL_CAT" || true
	exit 1
fi
exec "$REAL_TEE" "$@"
TEESTUB
# A `mktemp` that refuses only the destination fragment template (`<dir>/.preflight-evidence.XXXXXX`)
# — the run's own capture and tail templates keep working. That is the storage failure at the build
# step, staged without relying on file permissions that a privileged runner ignores.
REAL_MKTEMP=$(command -v mktemp)
cat >"$WORK/readstub/mktemp" <<'MKTEMPSTUB'
#!/usr/bin/env bash
if [ -f "$PF_EV_CTL/fail-mktemp" ]; then
	case "${1:-}" in
	*/.preflight-evidence.XXXXXX)
		printf 'mktemp: simulated storage failure\n' >&2
		exit 1
		;;
	esac
fi
exec "$REAL_MKTEMP" "$@"
MKTEMPSTUB
chmod +x "$WORK/readstub/tail" "$WORK/readstub/cat" "$WORK/readstub/tee" "$WORK/readstub/mktemp"

# run_pf_with_path <dir> [args...] — run_pf with <dir> in front of PATH (a stub).
run_pf_with_path() {
	local dir=$1
	shift
	OUT=$(cd "$FIX" && env -i PATH="$dir:$PATH" HOME="$HOME_DIR" TMPDIR="$WORK" \
		PI_SPACE_ROOT="$ROOT" PI_BOSS_ROOT="$ROOT" PF_EV_CTL="$CTL" REAL_GIT="$REAL_GIT" \
		REAL_TAIL="$REAL_TAIL" REAL_CAT="$REAL_CAT" REAL_TEE="$REAL_TEE" REAL_MKTEMP="$REAL_MKTEMP" "${GIT_ENV[@]}" \
		bash "$PREFLIGHT" "$@" 2>&1)
	RC=$?
}

# run_sourced <body> [args...] — bin/preflight sourced (so nothing runs by itself), the function
# `preflight_main` replaced by the caller, then pf_evidence_dispatch with these arguments: the unit
# cases that cannot be staged through a real bin/ci.
run_sourced() {
	OUT=$(cd "$FIX" && env -i PATH="$PATH" HOME="$HOME_DIR" TMPDIR="$WORK" \
		PI_SPACE_ROOT="$ROOT" PI_BOSS_ROOT="$ROOT" PF_EV_CTL="$CTL" "${GIT_ENV[@]}" \
		bash -c '. "$1" >/dev/null 2>&1 || true
			eval "$2"
			shift 2
			pf_evidence_dispatch "$@"' _ "$PREFLIGHT" "$1" "${@:2}" 2>&1)
	RC=$?
}

reset_case() { # [green|red|many|fence|movehead|dirty|failstatus|symlinkdir]
	printf '%s\n' "${1:-green}" >"$CTL/mode"
	rm -f "$CTL/runs" "$CTL/fail-status" "$CTL/fail-tail" "$CTL/fail-cat" "$CTL/fail-tee" "$CTL/fail-mktemp" "$CTL/failed-once" "$CTL/symlink-target" \
		"$FIX/untracked-by-the-run.txt" "$FIX/untracked.txt"
	rm -rf "$CTL/dir-created" "$OUTDIR"
	mkdir -p "$OUTDIR"
}

ci_runs() { if [ -f "$CTL/runs" ]; then wc -l <"$CTL/runs" | tr -d ' '; else printf 0; fi; }

# fragment_block <file> — the lines inside the fragment's output fence, fence length respected so
# pasted backticks inside the body do not end it early.
fragment_block() {
	awk '
		BEGIN { open = 0; len = 0 }
		{
			if ($0 ~ /^`{3,}[ \t]*$/) {
				if (!open) { open = 1; len = length($0); next }
				if (length($0) >= len) { open = 0; next }
			}
			if (open) print
		}' "$1"
}

# opening_fence_len <file> — how many backticks the fragment opens its output block with.
opening_fence_len() {
	awk '/^`{3,}[ \t]*$/ { print length($0); exit }' "$1"
}

# ---------------------------------------------------------------------------
case_start "a green --ci run writes one private, insertable fragment and runs the gate once"
reset_case green
EV=$OUTDIR/ev.md
run_pf --ci --evidence-out "$EV"
expect_rc "the green run exits 0" 0
out_has "preflight: 1/1 passed" "the gate's own summary stayed visible on stdout"
[ -f "$EV" ] && pass "the fragment file exists" || fail "the fragment file exists" "no $EV"
[ "$(ls -l "$EV" 2>/dev/null | awk '{print $1}')" = "-rw-------" ] && pass "the fragment is 0600" ||
	fail "the fragment is 0600" "mode $(ls -l "$EV" 2>/dev/null | awk '{print $1}')"
sha=$(git -C "$FIX" rev-parse HEAD)
[ "${#sha}" = 40 ] && pass "the fixture has a full SHA" || fail "the fixture has a full SHA" "$sha"
file_has "$EV" "## Evidence" "the fragment starts at ## Evidence"
file_has "$EV" "Command: bin/preflight --ci" "Command: names the exact reproducible run"
file_has "$EV" "Commit: $sha" "Commit: carries the full 40-char SHA"
file_has "$EV" "Exit: rc=0" "Exit: carries the real rc"
grep -qE '^Duration: [0-9]+(ms|s)$' "$EV" && pass "Duration: is measured" ||
	fail "Duration: is measured" "$(grep '^Duration:' "$EV" 2>/dev/null)"
[ -s "$EV" ] && [ "$(fragment_block "$EV" | grep -c .)" -gt 0 ] && pass "the output fence is closed and non-empty" ||
	fail "the output fence is closed and non-empty" "$(cat "$EV" 2>/dev/null)"
[ "$(ci_runs)" = 1 ] && pass "bin/ci ran exactly once — no second run for the evidence" ||
	fail "bin/ci ran exactly once" "runs=$(ci_runs)"
[ -z "$(git -C "$FIX" status --porcelain --untracked-files=all)" ] && pass "the checkout is still clean" ||
	fail "the checkout is still clean" "$(git -C "$FIX" status --short)"
[ -z "$(find "$FIX" -name '*.preflight-evidence*' 2>/dev/null)" ] && pass "nothing was written inside the repo" ||
	fail "nothing was written inside the repo" "$(find "$FIX" -name '*.preflight-evidence*' 2>/dev/null)"

# ---------------------------------------------------------------------------
case_start "the fragment is accepted by the existing readers"
reset_case green
EV=$OUTDIR/ev.md
run_pf --ci --evidence-out "$EV"
expect_rc "the run exits 0" 0
PKG=$WORK/pkg-$CASE_N
mkdir -p "$PKG"
base=$(git -C "$FIX" rev-parse main)
target=$(git -C "$FIX" rev-parse feat)
OUT=$(cd "$FIX" && "$NODE_BIN" "$REVIEW_PACKAGE" prepare --repo "$FIX" --base "$base" \
	--target "$target" --report "$EV" --spec "$SPEC_FILE" --out "$PKG" 2>&1)
RC=$?
expect_rc "bin/review-package prepare accepts it as report.md (validateEvidence)" 0
OUT=$(env -i PATH="$PATH" HOME="$HOME_DIR" TMPDIR="$WORK" "${GIT_ENV[@]}" \
	bash -c '. "$1" >/dev/null 2>&1 || true
		report_has_evidence "$2"; a=$?
		report_has_preflight_evidence "$2" some-slug; b=$?
		printf "evidence=%s preflight=%s\n" "$a" "$b"' _ "$DELEGATE" "$EV" 2>&1)
RC=$?
expect_rc "bin/delegate's evidence readers run" 0
out_has "evidence=0 preflight=0" "both delegate readers accept the fragment"

# ---------------------------------------------------------------------------
case_start "a red gate keeps its real rc and its real failure, never green"
reset_case red
EV=$OUTDIR/ev.md
run_pf --ci --evidence-out "$EV"
expect_rc "the red run exits nonzero" nonzero
out_has "preflight: 0/1 passed" "the red summary stayed visible on stdout"
[ -f "$EV" ] && pass "the red run still writes its evidence" || fail "the red run still writes its evidence" "no $EV"
file_has "$EV" "Exit: rc=1" "the fragment carries the real rc=1"
file_lacks "$EV" "Exit: rc=0" "the fragment never claims rc=0 on red"
file_has "$EV" "FAIL job one: expected 1, got 2" "the fragment carries the real failing line"
[ "$(fragment_block "$EV" | grep -c .)" -gt 0 ] && pass "the red output block is non-empty" ||
	fail "the red output block is non-empty" "$(cat "$EV" 2>/dev/null)"

# ---------------------------------------------------------------------------
case_start "the exit code is preflight_main's, not tee's"
reset_case green
EV=$OUTDIR/unit.md
run_sourced 'preflight_main() { printf "gate said this\n"; return 7; }' --ci --evidence-out "$EV"
[ "$RC" = 7 ] && pass "the wrapper exits with preflight_main's 7, not tee's 0" ||
	fail "the wrapper exits with preflight_main's 7" "exit $RC" "$OUT"
[ -f "$EV" ] && file_has "$EV" "Exit: rc=7" "the fragment carries rc=7" ||
	fail "the fragment carries rc=7" "no $EV"

# ---------------------------------------------------------------------------
case_start "the fragment holds the real last 20 lines and no more"
reset_case many
EV=$OUTDIR/ev.md
run_pf --ci --evidence-out "$EV"
expect_rc "the run exits 0" 0
[ "$(fragment_block "$EV" | wc -l | tr -d ' ')" = 20 ] &&
	pass "exactly 20 lines are pasted" ||
	fail "exactly 20 lines are pasted" "$(fragment_block "$EV" | wc -l | tr -d ' ')"
fragment_block "$EV" | grep -Fq 'line-40' && pass "the last line of the run is in the block" ||
	fail "the last line of the run is in the block" "$(fragment_block "$EV" | tail -n 2)"
fragment_block "$EV" | grep -Fq 'line-01' && fail "the first line of the run is not" "line-01 survived in the block" ||
	pass "the first line of the run is not"
fragment_block "$EV" | grep -Fq 'ci: 1/1 runnable green' && pass "the run's own summary is in the block" ||
	fail "the run's own summary is in the block" "$(fragment_block "$EV" | tail -n 2)"

# ---------------------------------------------------------------------------
case_start "a fence in the output cannot cut the pasted block short"
reset_case fence
EV=$OUTDIR/ev.md
run_pf --ci --evidence-out "$EV"
expect_rc "the run exits 0" 0
fence_len=$(opening_fence_len "$EV")
[ "${fence_len:-0}" -ge 5 ] && pass "the fence is longer than the 4-backtick run in the output" ||
	fail "the fence is longer than the 4-backtick run in the output" "fence length ${fence_len:-none}"
fragment_block "$EV" | grep -Fq 'a line with ``` inside' && pass "the pasted line with backticks is inside the block" ||
	fail "the pasted line with backticks is inside the block" "$(fragment_block "$EV")"
fragment_block "$EV" | grep -Eq '^[[:space:]]*`{4}[[:space:]]*$' && pass "the 4-backtick line is inside the block" ||
	fail "the 4-backtick line is inside the block" "$(fragment_block "$EV")"
fragment_block "$EV" | grep -Fq 'inside a pasted fence' && pass "the text after it is still inside the block" ||
	fail "the text after it is still inside the block" "$(fragment_block "$EV")"
[ "$(tail -n 1 "$EV")" = "$(printf '%*s' "$fence_len" '' | tr ' ' '`')" ] && pass "the block closes on the last line" ||
	fail "the block closes on the last line" "last line: $(tail -n 1 "$EV")"
PKG=$WORK/pkg-$CASE_N
mkdir -p "$PKG"
base=$(git -C "$FIX" rev-parse main)
target=$(git -C "$FIX" rev-parse feat)
OUT=$(cd "$FIX" && "$NODE_BIN" "$REVIEW_PACKAGE" prepare --repo "$FIX" --base "$base" \
	--target "$target" --report "$EV" --spec "$SPEC_FILE" --out "$PKG" 2>&1)
RC=$?
expect_rc "the escaped block still passes validateEvidence" 0

# ---------------------------------------------------------------------------
case_start "an existing target file is not overwritten and the gate does not run"
reset_case green
EV=$OUTDIR/keep.md
printf 'keep me\n' >"$EV"
run_pf --ci --evidence-out "$EV"
expect_rc "the refusal exits nonzero" nonzero
[ "$(cat "$EV")" = "keep me" ] && pass "the existing content is untouched" ||
	fail "the existing content is untouched" "$(cat "$EV")"
out_has "refuses to overwrite" "the refusal names the existing file"
[ "$(ci_runs)" = 0 ] && pass "the gate did not run" || fail "the gate did not run" "runs=$(ci_runs)"

# ---------------------------------------------------------------------------
case_start "a symlink target is not followed"
reset_case green
ln -s "$OUTDIR/victim.md" "$OUTDIR/link.md"
run_pf --ci --evidence-out "$OUTDIR/link.md"
expect_rc "the refusal exits nonzero" nonzero
[ ! -e "$OUTDIR/victim.md" ] && pass "the symlink's target was not created" ||
	fail "the symlink's target was not created" "$(ls -l "$OUTDIR" 2>/dev/null)"
[ -L "$OUTDIR/link.md" ] && pass "the symlink is still a symlink" ||
	fail "the symlink is still a symlink" "$(ls -l "$OUTDIR" 2>/dev/null)"
out_has "refuses a symlink" "the refusal names the symlink"
[ "$(ci_runs)" = 0 ] && pass "the gate did not run" || fail "the gate did not run" "runs=$(ci_runs)"

# ---------------------------------------------------------------------------
case_start "a dirty worktree, untracked included, is refused before any run"
reset_case green
printf 'not committed\n' >"$FIX/untracked.txt"
run_pf --ci --evidence-out "$OUTDIR/dirty.md"
expect_rc "the refusal exits nonzero" nonzero
out_has "needs a clean worktree" "the refusal names the dirty worktree"
out_has "untracked.txt" "the refusal lists what is dirty"
[ ! -e "$OUTDIR/dirty.md" ] && pass "no evidence was written" || fail "no evidence was written" "$(ls -l "$OUTDIR")"
[ "$(ci_runs)" = 0 ] && pass "the gate did not run" || fail "the gate did not run" "runs=$(ci_runs)"
rm -f "$FIX/untracked.txt"

# ---------------------------------------------------------------------------
case_start "a HEAD that moves under the run is refused with no evidence"
reset_case movehead
run_pf --ci --evidence-out "$OUTDIR/moved.md"
expect_rc "the refusal exits nonzero" nonzero
out_has "HEAD moved under the run" "the refusal names the moving HEAD"
[ ! -e "$OUTDIR/moved.md" ] && pass "no evidence was written" || fail "no evidence was written" "$(ls -l "$OUTDIR")"

# ---------------------------------------------------------------------------
case_start "a worktree change under the run is refused with no evidence"
reset_case dirty
run_pf --ci --evidence-out "$OUTDIR/changed.md"
expect_rc "the refusal exits nonzero" nonzero
out_has "worktree changed under the run" "the refusal names the changed worktree"
[ ! -e "$OUTDIR/changed.md" ] && pass "no evidence was written" || fail "no evidence was written" "$(ls -l "$OUTDIR")"
rm -f "$FIX/untracked-by-the-run.txt"

# ---------------------------------------------------------------------------
case_start "an empty run, and a tail of nothing but blank lines, print no evidence"
reset_case green
EV=$OUTDIR/empty.md
run_sourced 'preflight_main() { :; }' --ci --evidence-out "$EV"
expect_rc "the refusal exits nonzero" nonzero
out_has "hold no content" "the refusal names the contentless tail"
[ ! -e "$EV" ] && pass "no evidence was written" || fail "no evidence was written" "$(cat "$EV")"
# A non-empty capture whose last 20 lines are all blank: the exported tail is what has to hold
# content, so this is refused instead of becoming an empty code block in the report.
EV=$OUTDIR/blank-tail.md
run_sourced 'preflight_main() {
	printf "one content line\n"
	i=0
	while [ "$i" -lt 20 ]; do printf "\n"; i=$((i + 1)); done
	return 0
}' --ci --evidence-out "$EV"
expect_rc "a content line followed by twenty blank lines is refused" nonzero
out_has "hold no content" "the refusal names the empty tail, not the capture"
[ ! -e "$EV" ] && pass "no evidence was written for the blank tail" ||
	fail "no evidence was written for the blank tail" "$(cat "$EV" 2>/dev/null)"

# ---------------------------------------------------------------------------
case_start "only this worktree's own --ci [--fresh] is accepted"
reset_case green
run_pf --evidence-out "$OUTDIR/no-ci.md"
expect_rc "a bare --evidence-out without --ci is refused" nonzero
out_has "needs --ci" "the refusal says --ci is required"
[ ! -e "$OUTDIR/no-ci.md" ] && pass "no evidence was written" || fail "no evidence was written" "$(ls -l "$OUTDIR")"
run_pf --ci --evidence-out "$OUTDIR/cwd.md" --cwd "$FIX"
expect_rc "--cwd is refused" nonzero
out_has "refusing '--cwd'" "the refusal names --cwd"
run_pf --ci --evidence-out "$OUTDIR/slug.md" --slug some-slug
expect_rc "--slug is refused" nonzero
run_pf --ci --evidence-out "$OUTDIR/only.md" --only ci
expect_rc "--only is refused" nonzero
run_pf --ci --evidence-out "$OUTDIR/branch.md" main
expect_rc "a positional branch is refused" nonzero
run_pf --ci --evidence-out "$OUTDIR/a.md" --evidence-out "$OUTDIR/b.md"
expect_rc "a second --evidence-out is refused" nonzero
out_has "given twice" "the refusal names the double flag"
run_pf --ci --evidence-out "$FIX/inside.md"
expect_rc "a target inside the repository is refused" nonzero
out_has "must be outside the repository" "the refusal names the repository"
[ ! -e "$FIX/inside.md" ] && pass "nothing was written inside the repo" || fail "nothing was written inside the repo" "$FIX/inside.md"
run_pf --ci --evidence-out "$WORK/no-such-dir/ev.md"
expect_rc "a missing directory is refused" nonzero
out_has "no such directory" "the refusal names the missing directory"
[ "$(ci_runs)" = 0 ] && pass "no refused call ran the gate" || fail "no refused call ran the gate" "runs=$(ci_runs)"
EV=$OUTDIR/fresh.md
run_pf --ci --fresh --evidence-out "$EV"
expect_rc "--ci --fresh writes evidence" 0
file_has "$EV" "Command: bin/preflight --ci --fresh" "the Command line carries the flags that were run"
EV2=$OUTDIR/eq.md
run_pf --ci "--evidence-out=$EV2"
expect_rc "--evidence-out=FILE works" 0
[ -f "$EV2" ] && pass "the = form writes the same fragment" || fail "the = form writes the same fragment" "no $EV2"
file_lacks "$EV2" "--evidence-out" "the fragment never names its own file as the command"

# ---------------------------------------------------------------------------
case_start "a git status that fails before the run refuses the export and runs nothing"
reset_case green
: >"$CTL/fail-status"
EV=$OUTDIR/gitfail-before.md
run_pf_with_path "$WORK/gitstub" --ci --evidence-out "$EV"
expect_rc "the refusal exits nonzero" nonzero
out_has "git status failed" "the refusal names the failed git status"
out_has "simulated git status failure" "git's own words reach the reader"
[ ! -e "$EV" ] && pass "no evidence was written" || fail "no evidence was written" "$(ls -l "$OUTDIR")"
[ "$(ci_runs)" = 0 ] && pass "the gate did not run" || fail "the gate did not run" "runs=$(ci_runs)"

# ---------------------------------------------------------------------------
case_start "a git status that fails after the run refuses the export"
reset_case failstatus
EV=$OUTDIR/gitfail-after.md
run_pf_with_path "$WORK/gitstub" --ci --evidence-out "$EV"
expect_rc "the refusal exits nonzero" nonzero
out_has "git status failed after the run" "the refusal names the post-run git status failure"
[ ! -e "$EV" ] && pass "no evidence was written" || fail "no evidence was written" "$(ls -l "$OUTDIR")"
[ "$(ci_runs)" = 1 ] && pass "the gate ran exactly once before the refusal" ||
	fail "the gate ran exactly once before the refusal" "runs=$(ci_runs)"

# ---------------------------------------------------------------------------
case_start "a symlink to a directory that appears while the gate runs is refused, not followed"
reset_case symlinkdir
EV=$OUTDIR/late-symlink.md
printf '%s\n' "$EV" >"$CTL/symlink-target"
run_pf --ci --evidence-out "$EV"
expect_rc "the refusal exits nonzero" nonzero
out_has "refusing to overwrite, follow or link into" "the refusal names the link step"
[ -L "$EV" ] && pass "the symlink is still a symlink" || fail "the symlink is still a symlink" "$(ls -l "$OUTDIR" 2>/dev/null)"
[ -z "$(ls -A "$CTL/dir-created" 2>/dev/null)" ] && pass "nothing was written inside the linked directory" ||
	fail "nothing was written inside the linked directory" "$(ls -A "$CTL/dir-created" 2>/dev/null)"
[ "$(ls -A "$OUTDIR")" = "$(basename -- "$EV")" ] && pass "nothing was written beside the symlink" ||
	fail "nothing was written beside the symlink" "$(ls -A "$OUTDIR")"

# ---------------------------------------------------------------------------
case_start "a fragment that cannot be built or read back leaves no evidence"
reset_case green
# A capture tee cannot write: the run's output is still seen, the capture is not what the gate
# printed, so the export is refused instead of publishing an emptier block than the run.
reset_case green
EV=$OUTDIR/capture-unwritable.md
: >"$CTL/fail-tee"
run_pf_with_path "$WORK/readstub" --ci --evidence-out "$EV"
expect_rc "a capture that cannot be written is refused" nonzero
out_has "could not be captured" "the refusal names the capture write"
out_has "preflight: 1/1 passed" "the run's own output was still visible to the reader"
[ ! -e "$EV" ] && pass "no evidence was written for an unwritable capture" ||
	fail "no evidence was written for an unwritable capture" "$(cat "$EV" 2>/dev/null)"
[ -z "$(ls -A "$OUTDIR")" ] && pass "no fragment was left behind by the capture failure" ||
	fail "no fragment was left behind by the capture failure" "$(ls -A "$OUTDIR")"
# The capture is there and the last-20-lines read fails: refused, and nothing is published.
reset_case green
EV=$OUTDIR/unreadable.md
: >"$CTL/fail-tail"
run_pf_with_path "$WORK/readstub" --ci --evidence-out "$EV"
expect_rc "a failed read-back of the tail is refused" nonzero
out_has "could not be read back" "the refusal names the read-back"
[ ! -e "$EV" ] && pass "no evidence was written for an unreadable tail" ||
	fail "no evidence was written for an unreadable tail" "$(cat "$EV" 2>/dev/null)"
[ -z "$(ls -A "$OUTDIR")" ] && pass "no partial fragment was left behind by the read failure" ||
	fail "no partial fragment was left behind by the read failure" "$(ls -A "$OUTDIR")"
# The tail reads, the fragment write step fails: refused before anything is linked into place.
reset_case green
EV=$OUTDIR/write-fail.md
: >"$CTL/fail-cat"
run_pf_with_path "$WORK/readstub" --ci --evidence-out "$EV"
expect_rc "a failed fragment write is refused" nonzero
out_has "cannot write the fragment in" "the refusal names the fragment write"
[ ! -e "$EV" ] && pass "no evidence was written for a failed fragment write" ||
	fail "no evidence was written for a failed fragment write" "$(cat "$EV" 2>/dev/null)"
[ "$(find "$OUTDIR" -name '.preflight-evidence.*' | wc -l | tr -d ' ')" = 0 ] &&
	pass "no temporary fragment was left in the destination directory" ||
	fail "no temporary fragment was left in the destination directory" "$(ls -A "$OUTDIR")"
# The destination fragment file cannot be created: injected through the destination `mktemp`, so the
# refusal does not depend on file permissions a privileged runner would ignore. No partial fragment.
reset_case green
EV=$OUTDIR/storage-fail.md
: >"$CTL/fail-mktemp"
run_pf_with_path "$WORK/readstub" --ci --evidence-out "$EV"
expect_rc "a failed destination temp file is refused" nonzero
out_has "cannot create a file in" "the refusal names the storage failure"
[ ! -e "$EV" ] && pass "no evidence was written for a failed destination temp file" ||
	fail "no evidence was written for a failed destination temp file" "$(cat "$EV" 2>/dev/null)"
[ -z "$(ls -A "$OUTDIR")" ] && pass "no partial fragment was left behind" ||
	fail "no partial fragment was left behind" "$(ls -A "$OUTDIR")"
[ "$(ci_runs)" = 1 ] && pass "the gate ran once, then the storage failure refused the export" ||
	fail "the gate ran once, then the storage failure refused the export" "runs=$(ci_runs)"

# An intermediate header write fails while every later write would succeed: the fragment must not be
# published with the `Commit:` line missing. Injected in a sourced run by disabling the `printf`
# builtin and failing exactly one call (the Commit line), everything else passed through.
reset_case green
EV=$OUTDIR/header-write-fail.md
run_sourced 'preflight_main() { printf "gate line\n"; return 0; }
enable -n printf
printf() {
	case ${1:-} in
	"Commit: %s\n")
		if [ ! -f "$PF_EV_CTL/failed-once" ]; then
			: >"$PF_EV_CTL/failed-once"
			return 1
		fi
		;;
	esac
	/usr/bin/printf "$@"
}' --ci --evidence-out "$EV"
expect_rc "a failing intermediate header write refuses the export" nonzero
out_has "cannot write the fragment in" "the refusal names the fragment write"
[ ! -e "$EV" ] && pass "no evidence was published with a header line missing" ||
	fail "no evidence was published with a header line missing" "$(cat "$EV" 2>/dev/null)"
[ "$(find "$OUTDIR" -name '.preflight-evidence.*' | wc -l | tr -d ' ')" = 0 ] &&
	pass "no temporary fragment was left after the failed header write" ||
	fail "no temporary fragment was left after the failed header write" "$(ls -A "$OUTDIR")"

# ---------------------------------------------------------------------------
case_start "without --evidence-out the default path is unchanged"
reset_case green
run_pf --ci
expect_rc "--ci alone exits 0" 0
out_has "preflight: 1/1 passed" "the default path prints the gate summary"
out_lacks "evidence:" "the default path mentions no evidence file"
[ -z "$(ls -A "$OUTDIR")" ] && pass "nothing was written to the evidence directory" ||
	fail "nothing was written to the evidence directory" "$(ls -A "$OUTDIR")"
out=$(find "$WORK" -maxdepth 1 -name 'preflight-evidence.*' 2>/dev/null | head -n 1)
[ -z "$out" ] && pass "no capture file was left behind" || fail "no capture file was left behind" "$out"

# ---------------------------------------------------------------------------
printf '\n%s case(s), %s passed, %s failed\n' "$CASE_N" "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
