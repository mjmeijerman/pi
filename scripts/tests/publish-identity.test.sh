#!/usr/bin/env bash
# Tests for which GitHub identity `bin/publish` pushes a worker's branch as.
#
# Why these exist: in a space whose record does not say `identity: "owner"` the publisher ran
# `git push -u origin <branch>`, which arrives as Mark, and the identity hook
# (git-hooks/scan-identity.sh) refuses it — rightly, because a worker's branch has to arrive as
# vlek-ai-agent. The worker's report was finished and correct; only the transport was wrong, and a
# person had to push by hand. So:
#
#   1. an owner space pushes to `origin` with `-u`, exactly as before;
#   2. any other space pushes to the `github-vlek` alias url and without `-u`, and the read-back
#      asks that same url, so a push that cannot be proved is still not a publish;
#   3. an origin on another host is refused before anything is pushed, naming the url it saw.
#
# A stub `git` records every argv and performs the alias push against the fixture's bare repo, so the
# whole publish path runs to its verdict without a network, an ssh key or GitHub.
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
# The read-back re-read is a race against the GitHub API; here gh answers at once.
export PUBLISH_READBACK_TRIES=1
export PUBLISH_READBACK_SLEEP=0
mkdir -p "$HOME" "$WORK/stub" "$PI_SPACE_ROOT/bin" "$PI_SPACE_ROOT/state/spaces/sp/reports" "$WORK/legacy"
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.invalid
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.invalid
export GIT_CONFIG_NOSYSTEM=1

GIT_LOG="$WORK/git.log"
export GIT_LOG
# The real git, resolved before the stub goes on PATH: agent/bin/git is a wrapper that forwards to
# the next `git` it finds, so handing it the stub would be a loop.
REAL_GIT=$(PATH=/usr/bin:/bin:/usr/local/bin command -v git)
export REAL_GIT

# A stub `git` that records the argv it was given and then runs the real thing, with the two github
# urls rewritten to the fixture's bare repo. The rewrite is the fixture's stand-in for ssh: what the
# case asserts is the url publish *asked* for, which is the line in $GIT_LOG.
cat >"$WORK/stub/git" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GIT_LOG"
# Only a push or a ls-remote carries a repository url as an argument; rewriting the value of
# `remote set-url` would rewrite the fixture itself and the case would assert its own setup.
rewrite=0
for a in "$@"; do
	case $a in push | ls-remote) rewrite=1 ;; esac
done
argv=()
for a in "$@"; do
	if [ "$rewrite" = 1 ]; then
		case $a in
		git@github-vlek:*) a="$SHIM_REMOTE" ;;
		git@github.com:* | https://github.com/*) a="$SHIM_REMOTE" ;;
		esac
	fi
	argv+=("$a")
done
exec "$REAL_GIT" "${argv[@]}"
STUB
chmod +x "$WORK/stub/git"

# gh: no PR exists, `pr create` answers with number 1, and `pr view` reads the head back out of the
# fixture's bare repo — the sha GitHub would report after the push.
cat >"$WORK/stub/gh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GH_LOG"
case "$1 $2" in
"repo view") printf 'example/pi\n' ;;
"pr list") printf '[]\n' ;;
"pr create") printf 'https://github.com/example/pi/pull/1\n' ;;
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

# --- the fixture: a bare repo, a project with w1 on it, a space and a report ------------------
git_quiet() { "$REAL_GIT" "$@" >/dev/null 2>&1; }
ORIGIN="$WORK/origin.git"
PRJ="$WORK/proj"
git init -q --bare --initial-branch=main "$ORIGIN"
git init -q --initial-branch=main "$PRJ"
# The origin is the bare repo while the fixture is built; each case then points it at a github url
# and the stub `git` is what rewrites that url back to this repo.
git -C "$PRJ" remote add origin "$ORIGIN"
printf 'a\n' >"$PRJ/a.txt"
git -C "$PRJ" add -A
git -C "$PRJ" commit -qm 'start'
git -C "$PRJ" push -q -u origin main
git -C "$PRJ" checkout -q -b w1
printf 'b\n' >"$PRJ/b.txt"
git -C "$PRJ" add -A
git -C "$PRJ" commit -qm 'w1 work' -m 'Agent-Slug: w1'
git -C "$PRJ" checkout -q main

SPACE_DIR="$PI_SPACE_ROOT/state/spaces/sp"
REPORT="$SPACE_DIR/reports/w1.md"
cat >"$SPACE_DIR/delegations.json" <<JSON
{"w1": {"cwd": "$PRJ", "branch": "w1", "space": "sp-legacy", "terminal": "t-w1", "spec": "$SPACE_DIR/specs/w1.md"}}
JSON
cat >"$REPORT" <<'REPORT'
Mission: a worker's branch is published by the person who asked for it, in one run

Review tier: High — bin/publish decides which key a push uses.

Test change: publish-identity.test.sh pins the destination url of the push, per space identity.

Now possible: `bin/delegate finish <slug>` publishes a worker's report without a hand-run push.

## Evidence

Command: bin/preflight --slug w1 --space sp

```
preflight: 7/7 passed (0 cached, 7 ran) on w1 in 41s
```

## Thrown away

nothing
REPORT

# write_space <identity|""> <origin-url> — the record the publisher reads its identity from, and the
# origin the alias has to be derived from.
write_space() {
	local identity=$1 origin=$2 extra=""
	[ -z "$identity" ] || extra="\"identity\": \"$identity\", "
	cat >"$SPACE_DIR/space.json" <<JSON
{"name": "sp", "kind": "project", ${extra}"project": "$PRJ", "git": true}
JSON
	git -C "$PRJ" remote set-url origin "$origin"
}
reset_branch() {
	"$REAL_GIT" --git-dir="$ORIGIN" update-ref -d refs/heads/w1 2>/dev/null || true
	: >"$GIT_LOG"
}
export SHIM_REMOTE="$ORIGIN"

# ---------------------------------------- 1. the owner's own space --
new_case 'an owner space pushes to origin with -u'
write_space owner "$ORIGIN"
reset_branch
run "$PUBLISH" w1 --space sp --cwd "$PRJ"
if [ "$RC" -eq 0 ]; then pass 'the publish succeeds'; else fail "it exited $RC" "$OUT"; fi
if grep -q -- 'push -u origin w1' "$GIT_LOG"; then
	pass 'the recorded push is to origin, with -u'
else
	fail 'the recorded push is not `push -u origin w1`' "$(grep push "$GIT_LOG")"
fi
if grep -q 'github-vlek' "$GIT_LOG"; then fail 'an owner push went through the alias' "$(grep -c github-vlek "$GIT_LOG")"; else pass 'no alias url was used'; fi
if has 'pushing w1 to origin'; then pass 'it says where the branch goes'; else fail 'it does not say where the branch goes' "$OUT"; fi
if has 'pushed '; then pass 'it says which identity pushed'; else fail 'it does not name the identity' "$OUT"; fi
if has 'as the owner'; then pass 'the identity it names is the owner'; else fail 'it does not name the owner identity' "$OUT"; fi

# ---------------------------------------- 2. a worker's space --
new_case 'a worker space pushes through the github-vlek alias'
write_space "" "git@github.com:example/pi.git"
reset_branch
run "$PUBLISH" w1 --space sp --cwd "$PRJ"
if [ "$RC" -eq 0 ]; then pass 'the publish succeeds'; else fail "it exited $RC" "$OUT"; fi
if grep -q -- 'push git@github-vlek:example/pi.git w1' "$GIT_LOG"; then
	pass 'the recorded push is the alias url, with no -u'
else
	fail 'the recorded push is not the alias url' "$(grep push "$GIT_LOG")"
fi
if grep -qE -- 'push -u' "$GIT_LOG"; then fail 'the alias push set an upstream' "$(grep -E 'push -u' "$GIT_LOG")"; else pass 'no -u was used for the alias'; fi
if grep -q -- 'ls-remote git@github-vlek:example/pi.git refs/heads/w1' "$GIT_LOG"; then
	pass 'the read-back asked the alias url, not origin'
else
	fail 'the read-back did not ask the alias url' "$(grep ls-remote "$GIT_LOG")"
fi
if has 'pushed ' && has 'as vlek-ai-agent'; then
	pass 'it says the branch was pushed as vlek-ai-agent'
else
	fail 'it does not say which identity pushed' "$OUT"
fi
if has 'published w1: #1 now at'; then pass 'the verdict still names the pull request and its commit'; else fail 'the verdict is missing' "$OUT"; fi
if "$REAL_GIT" --git-dir="$ORIGIN" rev-parse -q --verify refs/heads/w1 >/dev/null; then
	pass 'the branch really landed'
else
	fail 'the branch is not in the remote'
fi
if grep -q 'github.com' "$GIT_LOG" && grep -E -- 'push .*git@github\.com:' "$GIT_LOG" -q; then
	fail 'a push went to github.com itself' "$(grep 'push .*github.com' "$GIT_LOG")"
else
	pass 'nothing was pushed to github.com'
fi

# ---------------------------------------- 3. an origin this cannot rewrite --
new_case 'an origin on another host is refused before the push'
write_space "" "git@gitlab.com:example/pi.git"
reset_branch
run "$PUBLISH" w1 --space sp --cwd "$PRJ"
if [ "$RC" -ne 0 ]; then pass 'the publish stops'; else fail 'it published from a gitlab origin' "$OUT"; fi
if has 'git@gitlab.com:example/pi.git'; then pass 'the refusal names the url it saw'; else fail 'the refusal does not name the url' "$OUT"; fi
if has 'github-vlek'; then pass 'the refusal names the alias it wanted to derive'; else fail 'the refusal does not say what it could not derive' "$OUT"; fi
if grep -q 'push' "$GIT_LOG"; then fail 'something was pushed anyway' "$(grep push "$GIT_LOG")"; else pass 'nothing was pushed'; fi

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
