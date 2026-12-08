#!/usr/bin/env bash
# Tests for the title `bin/publish` gives a pull request.
#
# Why these exist: the title used to be the branch's LAST commit, so a worker that landed
# `feat(notify): …`, then `test(notify): …`, then `fix(notify): …` opened a pull request called
# `fix(notify): …`, and the squash merge carried that subject onto main — the history saying the
# change was a fix of something it had introduced. A re-publish never touched the title at all, so a
# pull request kept whichever commit happened to be last when it was first opened.
#
# The report describes the whole change, so its `Title:` line is the first source; the branch's first
# commit second; the last commit third; the slug last. So:
#
#   1. a report `Title:` is the title `gh pr create` is called with;
#   2. the same title written in markdown (`` **Title:** `…` ``) arrives identically;
#   3. with no `Title:`, the first commit (`feat`) wins over the last (`fix`);
#   4. with no `Title:` and one commit, that subject is the title;
#   5. a `Title:` still holding `<fill in: …>` is refused as a source and the first commit wins;
#   6. a 260-character `Title:` is cut to ≤ 200 characters on a word, on one line;
#   7. an open PR (`--updates`) gets `gh pr edit --title` with the report's `Title:`;
#   8. `--body-out` prints the title as a note without calling `gh` at all.
#
# A stub `gh` records every argv and answers the duplicate guard and the head read-back out of the
# fixture's bare repo, so the whole publish path runs with no network, no ssh key and no GitHub.
set -uo pipefail
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PUBLISH="$ROOT/bin/publish"
[ -x "$PUBLISH" ] || {
	printf 'FATAL: %s is not executable\n' "$PUBLISH" >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
export PI_BOSS_ROOT="$WORK/root"
export PI_LEGACY_BOSS_ROOT="$WORK/legacy"
export DELEGATE_NO_REAP=1
export PUBLISH_READBACK_TRIES=1
export PUBLISH_READBACK_SLEEP=0
mkdir -p "$HOME" "$WORK/stub" "$PI_SPACE_ROOT/bin" "$PI_SPACE_ROOT/state/spaces/sp/reports" "$WORK/legacy"
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.invalid
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.invalid
export GIT_CONFIG_NOSYSTEM=1

PRJ="$WORK/proj"
ORIGIN="$WORK/origin.git"

# gh: the duplicate guard answers from $PR_JSON, `pr create` answers with number 1, `pr view` reads
# the pushed head back out of the bare repo — the sha GitHub would report after the push.
GH_LOG="$WORK/gh.log"
export GH_LOG PR_JSON="" PR_HEAD=w1
cat >"$WORK/stub/gh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GH_LOG"
case "$1 $2" in
"repo view") printf 'example/pi\n' ;;
"pr list") printf '%s\n' "${PR_JSON:-[]}" ;;
"pr create") printf 'https://github.com/example/pi/pull/1\n' ;;
"pr edit") printf 'https://github.com/example/pi/pull/7\n' ;;
"pr view")
	sha=$(git --git-dir="$ORIGIN" rev-parse "refs/heads/${PR_HEAD:-w1}" 2>/dev/null || printf 'none')
	printf '%s\tOPEN\tMERGEABLE\n' "$sha"
	;;
*) printf '{}\n' ;;
esac
STUB
chmod +x "$WORK/stub/gh"
export ORIGIN
export PATH="$WORK/stub:$PATH"

git init -q --bare --initial-branch=main "$ORIGIN"
git init -q --initial-branch=main "$PRJ"
git -C "$PRJ" remote add origin "$ORIGIN"
printf 'a\n' >"$PRJ/a.txt"
git -C "$PRJ" add -A
git -C "$PRJ" commit -qm 'start'
git -C "$PRJ" push -q -u origin main
git -C "$PRJ" checkout -q -b w1
for subject in 'feat(notify): send one line when a worker reports' \
	'test(notify): pin the line a worker sends' \
	'fix(notify): keep the trailer on the message'; do
	printf 'x\n' >>"$PRJ/a.txt"
	git -C "$PRJ" add -A
	git -C "$PRJ" commit -qm "$subject" -m 'Agent-Slug: w1'
done
git -C "$PRJ" checkout -q main

SPACE_DIR="$PI_SPACE_ROOT/state/spaces/sp"
REPORT="$SPACE_DIR/reports/w1.md"
cat >"$SPACE_DIR/delegations.json" <<JSON
{"w1": {"cwd": "$PRJ", "branch": "w1", "spec": "$SPACE_DIR/specs/w1.md"}}
JSON
cat >"$SPACE_DIR/space.json" <<JSON
{"name": "sp", "kind": "project", "identity": "owner", "project": "$PRJ", "git": true}
JSON

# write_report <title-line> — the body fields publish refuses without, plus the title under test.
write_report() {
	{
		printf 'Mission: a pull request is named after the whole change, not its last commit\n\n'
		[ -z "${1:-}" ] || printf '%s\n\n' "$1"
		cat <<'REPORT'
Review tier: High — bin/publish decides the title.

Test change: test-publish-title.sh pins the title source order.

Now possible: a squash merge onto main carries the headline of the change.

## Evidence

Command: bin/preflight --slug w1 --space sp

```
preflight: 7/7 passed (0 cached, 7 ran) on w1 in 41s
```
REPORT
	} >"$REPORT"
}
reset_branch() {
	git --git-dir="$ORIGIN" update-ref -d refs/heads/w1 2>/dev/null || true
	: >"$GH_LOG"
	PR_JSON=""
}

PASS_N=0
FAIL_N=0
CASE=""
new_case() {
	CASE="$1"
	printf '\n== %s\n' "$CASE"
}
pass() { PASS_N=$((PASS_N + 1)); printf 'ok   %s: %s\n' "$CASE" "$1"; }
fail() {
	FAIL_N=$((FAIL_N + 1))
	printf 'FAIL %s: %s\n' "$CASE" "$1"
	shift
	[ "$#" -eq 0 ] || printf '%s\n' "$@" | sed 's/^/     /'
}
run() { OUT=$("$@" 2>&1); RC=$?; }
has() { case $OUT in *"$1"*) return 0 ;; esac; return 1; }
created_title() { sed -n 's/.*--title //p' "$GH_LOG" | head -n 1 | sed -n 's/ --body-file .*//p'; }

# ---------------------------------------- 1. the report's Title: line --
new_case "the report's Title: line is the title gh pr create is given"
write_report 'Title: feat(tools): import the whole toolchain from every checkout'
reset_branch
run "$PUBLISH" w1 --space sp --cwd "$PRJ"
if [ "$RC" -eq 0 ]; then pass 'the publish succeeds'; else fail "it exited $RC" "$OUT"; fi
if [ "$(created_title)" = 'feat(tools): import the whole toolchain from every checkout' ]; then
	pass 'gh pr create was given exactly the report title'
else
	fail 'the title on the command line is not the report title' "$(grep 'pr create' "$GH_LOG")"
fi
if has 'title: feat(tools): import the whole toolchain from every checkout (from the report'; then
	pass 'the note says the report was the source'
else
	fail 'the note does not say where the title came from' "$OUT"
fi

# ---------------------------------------- 2. the same title in markdown --
new_case 'a markdown Title: line arrives identically'
write_report '**Title:** `feat(tools): import the whole toolchain from every checkout`'
reset_branch
run "$PUBLISH" w1 --space sp --cwd "$PRJ"
if [ "$RC" -eq 0 ]; then pass 'the publish succeeds'; else fail "it exited $RC" "$OUT"; fi
if [ "$(created_title)" = 'feat(tools): import the whole toolchain from every checkout' ]; then
	pass 'the markdown is stripped and the words kept'
else
	fail 'the markdown leaked into the title' "$(grep 'pr create' "$GH_LOG")"
fi

# ---------------------------------------- 3. no Title:, three commits --
new_case 'with no Title: line the FIRST commit wins, not the last'
write_report ''
reset_branch
run "$PUBLISH" w1 --space sp --cwd "$PRJ"
if [ "$RC" -eq 0 ]; then pass 'the publish succeeds'; else fail "it exited $RC" "$OUT"; fi
if [ "$(created_title)" = 'feat(notify): send one line when a worker reports' ]; then
	pass 'the title is the headline commit'
else
	fail 'the title is not the first commit' "$(grep 'pr create' "$GH_LOG")"
fi
if has "title: feat(notify): send one line when a worker reports (from the first commit on w1)"; then
	pass 'the note says the first commit was the source'
else
	fail 'the note does not name the first commit' "$OUT"
fi

# ---------------------------------------- 4. no Title:, one commit --
new_case 'with no Title: and one commit that subject is the title'
write_report ''
reset_branch
base=$(git -C "$PRJ" rev-parse main)
git -C "$PRJ" checkout -q -b w1-one "$base"
printf 'y\n' >"$PRJ/one.txt"
git -C "$PRJ" add -A
git -C "$PRJ" commit -qm 'docs(readme): name the one command that publishes' -m 'Agent-Slug: w1'
git -C "$PRJ" checkout -q main
PR_HEAD=w1-one
cat >"$SPACE_DIR/delegations.json" <<JSON
{"w1": {"cwd": "$PRJ", "branch": "w1-one", "spec": "$SPACE_DIR/specs/w1.md"}}
JSON
run "$PUBLISH" w1 --space sp --cwd "$PRJ"
if [ "$RC" -eq 0 ]; then pass 'the publish succeeds'; else fail "it exited $RC" "$OUT"; fi
if [ "$(created_title)" = 'docs(readme): name the one command that publishes' ]; then
	pass 'the single commit subject is the title'
else
	fail 'the title is not the single commit subject' "$(grep 'pr create' "$GH_LOG")"
fi
git -C "$PRJ" branch -q -D w1-one
PR_HEAD=w1
cat >"$SPACE_DIR/delegations.json" <<JSON
{"w1": {"cwd": "$PRJ", "branch": "w1", "spec": "$SPACE_DIR/specs/w1.md"}}
JSON

# ---------------------------------------- 5. an unfilled Title: --
new_case 'a Title: still holding a placeholder is not used'
write_report 'Title: <fill in: what the whole pull request changes, one line>'
reset_branch
run "$PUBLISH" w1 --space sp --cwd "$PRJ"
if [ "$RC" -eq 0 ]; then pass 'the publish succeeds'; else fail "it exited $RC" "$OUT"; fi
if [ "$(created_title)" = 'feat(notify): send one line when a worker reports' ]; then
	pass 'the first commit is the title instead'
else
	fail 'the placeholder or the last commit reached the command line' "$(grep 'pr create' "$GH_LOG")"
fi
case $OUT in
*'<fill in'*) fail 'the placeholder reached the output' "$OUT" ;;
*) pass 'no placeholder was printed' ;;
esac

# ---------------------------------------- 6. a 260-character Title: --
new_case 'a 260-character Title: is cut to 200 on a word boundary'
long='fix(tools):'
for _ in $(seq 1 60); do long="$long word"; done
long="$long tail"
[ "${#long}" -ge 260 ] || fail 'the fixture title is shorter than 260 characters' "${#long}"
write_report "Title: $long"
reset_branch
run "$PUBLISH" w1 --space sp --cwd "$PRJ"
if [ "$RC" -eq 0 ]; then pass 'the publish succeeds'; else fail "it exited $RC" "$OUT"; fi
cut_title=$(created_title)
if [ "${#cut_title}" -le 200 ]; then pass "the title is ${#cut_title} characters"; else
	fail "the title is ${#cut_title} characters, over 200" "$cut_title"
fi
case $cut_title in
*' ') fail 'the title ends on a space' "[$cut_title]" ;;
*) pass 'the title ends on a word' ;;
esac
if [ "${cut_title##* }" = word ]; then
	pass 'the cut kept whole words only'
else
	fail 'the cut left a partial word' "[${cut_title##* }]"
fi
if [ "$(printf '%s' "$cut_title" | wc -l)" -eq 0 ]; then
	pass 'the title is one line'
else
	fail 'the title holds a newline' "$cut_title"
fi

# ---------------------------------------- 7. an open PR gets the new title --
new_case 'an open pull request has its title corrected on a re-publish'
write_report 'Title: feat(notify): the whole change, in one line'
reset_branch
PR_JSON='[{"number":7,"state":"OPEN","url":"https://github.com/example/pi/pull/7"}]'
run "$PUBLISH" w1 --space sp --cwd "$PRJ"
if [ "$RC" -eq 0 ]; then pass 'the re-publish succeeds'; else fail "it exited $RC" "$OUT"; fi
if grep -q -- 'pr edit 7 --title feat(notify): the whole change, in one line --body-file' "$GH_LOG"; then
	pass 'gh pr edit was given --title with the report title'
else
	fail 'gh pr edit was not given the title' "$(grep 'pr edit' "$GH_LOG")"
fi
if grep -q -- 'pr create' "$GH_LOG"; then fail 'a second PR was opened' "$(grep 'pr create' "$GH_LOG")"; else
	pass 'no second pull request was opened'
fi

# ---------------------------------------- 8. --body-out prints the title, no gh --
new_case '--body-out prints the title without calling gh'
write_report 'Title: feat(tools): import the whole toolchain from every checkout'
reset_branch
run "$PUBLISH" w1 --space sp --cwd "$PRJ" --body-out "$WORK/body.md"
if [ "$RC" -eq 0 ]; then pass 'the dry run succeeds'; else fail "it exited $RC" "$OUT"; fi
if has 'title: feat(tools): import the whole toolchain from every checkout (from the report'; then
	pass 'the title is printed'
else
	fail 'the title is not printed' "$OUT"
fi
if [ -s "$GH_LOG" ]; then fail 'gh was called during a dry run' "$(cat "$GH_LOG")"; else
	pass 'gh was not called at all'
fi

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
