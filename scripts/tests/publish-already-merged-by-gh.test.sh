#!/usr/bin/env bash
# Tests what `bin/publish` does when `gh pr create` answers "No commits between <main> and <branch>`.
#
# Why these exist: `delegate finish` runs publish, wipe, close in that order, and publish is step 2.
# A worker whose change was already in main — merged under another head, or deleted and re-pushed —
# reached `gh pr create`, which answered `No commits between main and fix/stack-isolation (create…)`
# and publish died there. The worker stayed open, so the boss recorded the step by hand
# (`delegate wipe --skip "…"`, then `close`), twice before this was written. gh's answer is the same
# verdict the merged-PR guard already gives — the change is in main — so it is read that way: said,
# verified against the branch on origin, and exited 0, which lets `finish` continue to wipe and close.
#
# The second case is the guard against a lazy fallback: any other `gh pr create` failure still stops
# the publish with a nonzero exit, so a real refusal is never read as "already merged".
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
mkdir -p "$HOME" "$WORK/stub" "$PI_SPACE_ROOT/bin" "$PI_SPACE_ROOT/state/spaces/sp/reports" "$WORK/legacy"
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.invalid
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.invalid
export GIT_CONFIG_NOSYSTEM=1

GIT_LOG="$WORK/git.log"
export GIT_LOG
REAL_GIT=$(PATH=/usr/bin:/bin:/usr/local/bin command -v git)
export REAL_GIT

# A stub `git` that records argv and runs the real thing, with the github url rewritten to the
# fixture's bare repo — the same stand-in for ssh that publish-identity.test.sh uses, so the push and
# the read-back both reach a real repository with no network.
cat >"$WORK/stub/git" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GIT_LOG"
rewrite=0
for a in "$@"; do
	case $a in push | ls-remote) rewrite=1 ;; esac
done
argv=()
for a in "$@"; do
	if [ "$rewrite" = 1 ]; then
		case $a in
		git@github-vlek:* | git@github.com:* | https://github.com/*) a="$SHIM_REMOTE" ;;
		esac
	fi
	argv+=("$a")
done
exec "$REAL_GIT" "${argv[@]}"
STUB
chmod +x "$WORK/stub/git"

# gh: no pull request lists by this head, and `pr create` answers with the text in $GH_CREATE_ANSWER.
cat >"$WORK/stub/gh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GH_LOG"
case "$1 $2" in
"repo view") printf 'example/pi\n' ;;
"pr list") printf '[]\n' ;;
"pr create")
	printf '%s\n' "$GH_CREATE_ANSWER"
	case $GH_CREATE_ANSWER in *"pull/"*) exit 0 ;; esac
	exit 1
	;;
"pr view")
	sha=$(git --git-dir="$SHIM_REMOTE" rev-parse refs/heads/w1 2>/dev/null || printf 'none')
	printf '%s\tOPEN\tMERGEABLE\n' "$sha"
	;;
*) printf '{}\n' ;;
esac
STUB
chmod +x "$WORK/stub/gh"
GH_LOG="$WORK/gh.log"
export GH_LOG
export PATH="$WORK/stub:$PATH"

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

# --- the fixture: a bare origin, a project carrying w1, a space and a report -------------------
ORIGIN="$WORK/origin.git"
PRJ="$WORK/proj"
"$REAL_GIT" init -q --bare --initial-branch=main "$ORIGIN"
"$REAL_GIT" init -q --initial-branch=main "$PRJ"
"$REAL_GIT" -C "$PRJ" remote add origin "$ORIGIN"
printf 'a\n' >"$PRJ/a.txt"
"$REAL_GIT" -C "$PRJ" add -A
"$REAL_GIT" -C "$PRJ" commit -qm 'start'
"$REAL_GIT" -C "$PRJ" push -q -u origin main
"$REAL_GIT" -C "$PRJ" checkout -q -b w1
printf 'b\n' >"$PRJ/b.txt"
"$REAL_GIT" -C "$PRJ" add -A
"$REAL_GIT" -C "$PRJ" commit -qm 'w1 work' -m 'Agent-Slug: w1'
"$REAL_GIT" -C "$PRJ" checkout -q main
# origin/main stays where the fixture put it, which is the real shape of the failure: git on this
# machine still reads w1 as ahead, and GitHub is the one saying the change is already in main.
"$REAL_GIT" -C "$PRJ" update-ref refs/remotes/origin/main "$("$REAL_GIT" -C "$PRJ" rev-parse main)"

SPACE_DIR="$PI_SPACE_ROOT/state/spaces/sp"
cat >"$SPACE_DIR/delegations.json" <<JSON
{"w1": {"cwd": "$PRJ", "branch": "w1", "spec": "$SPACE_DIR/specs/w1.md"}}
JSON
cat >"$SPACE_DIR/reports/w1.md" <<'REPORT'
Mission: a branch GitHub already sees as merged is read as merged, and the worker is still closed

Review tier: Medium — bin/publish decides what a failed `gh pr create` means.

Now possible: `bin/delegate finish <slug>` closes a worker whose change is already in main.

## Evidence

Command: bin/preflight --slug w1 --space sp

```
preflight: 7/7 passed (0 cached, 7 ran) on w1 in 41s
```

## Thrown away

nothing
REPORT
cat >"$SPACE_DIR/space.json" <<JSON
{"name": "sp", "kind": "project", "project": "$PRJ", "git": true}
JSON
"$REAL_GIT" -C "$PRJ" remote set-url origin "git@github.com:example/pi.git"
export SHIM_REMOTE="$ORIGIN"

reset_branch() {
	"$REAL_GIT" --git-dir="$ORIGIN" update-ref -d refs/heads/w1 2>/dev/null || true
	: >"$GIT_LOG"
	: >"$GH_LOG"
}

# ------------------------- 1. gh says there is nothing between main and the branch --
new_case "gh's 'No commits between' is read as already merged, not as a failed publish"
reset_branch
GH_CREATE_ANSWER='GraphQL: No commits between main and w1 (createPullRequest)'
export GH_CREATE_ANSWER
run "$PUBLISH" w1 --space sp --cwd "$PRJ"
if [ "$RC" -eq 0 ]; then
	pass 'the publish exits 0, so `delegate finish` can go on to wipe and close'
else
	fail "it exited $RC" "$OUT"
fi
if has 'already in main' || has 'already merged'; then
	pass 'it says the change is already in main'
else
	fail 'it does not say why there is nothing to publish' "$OUT"
fi
if has 'nothing to publish'; then pass 'it says nothing was published'; else fail 'it does not say nothing was published' "$OUT"; fi
if "$REAL_GIT" --git-dir="$ORIGIN" rev-parse -q --verify refs/heads/w1 >/dev/null; then
	pass 'the branch is on origin at the commit the publish pushed'
else
	fail 'the branch is not on origin, so the guard verified nothing'
fi
if has 'gh pr create failed'; then fail 'it still reports gh pr create as failed' "$OUT"; else pass 'it does not report a failed create'; fi

# ---------------------------------------- 2. any other gh refusal is still a failure --
new_case 'a different gh pr create failure still stops the publish'
reset_branch
GH_CREATE_ANSWER='GraphQL: Resource not accessible by integration (createPullRequest)'
export GH_CREATE_ANSWER
run "$PUBLISH" w1 --space sp --cwd "$PRJ"
if [ "$RC" -ne 0 ]; then pass 'the publish stops'; else fail 'it exited 0 over a real gh failure' "$OUT"; fi
if has 'gh pr create failed'; then pass 'the refusal names the failed create'; else fail 'the refusal does not name the failed create' "$OUT"; fi
if has 'already in main'; then fail 'a real failure was read as already merged' "$OUT"; else pass 'no merged verdict was printed'; fi

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
