#!/usr/bin/env bash
# ============================================================================
# test-learn-publish-drain.sh — `scripts/learn-publish.sh --drain N`
#
# The behaviour under test is three sentences:
#   1. `--drain N` walks the oldest N publish requests and stops at N, one file at a time;
#      two publishing agents at once is two pull requests nobody asked for.
#   2. a request that published is moved out of the queue, so the host broker does not
#      publish the same branch a second time;
#   3. a request that failed stays in the queue, for the broker's next window, and the
#      verdict per file is printed instead of a silence.
#
# Everything runs against a throwaway repo, a stub `gh` and a stub pane script; nothing
# here touches GitHub, spawns pi, or reads the machine's own queue.
# ============================================================================
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$DIR/../learn-publish.sh"
command -v git >/dev/null || {
	echo "test-learn-publish-drain: no git" >&2
	exit 2
}

TMP=$(mktemp -d "${TMPDIR:-/tmp}/learn-drain-XXXXXX") || exit 2
trap 'rm -rf "$TMP"' EXIT

fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() {
	printf 'FAIL %s\n' "$1" >&2
	[ -n "${2:-}" ] && printf '     %s\n' "$2" >&2
	fails=$((fails + 1))
}

export GIT_AUTHOR_NAME="learn-drain test"
export GIT_AUTHOR_EMAIL="learn-drain@example.invalid"
export GIT_COMMITTER_NAME="learn-drain test"
export GIT_COMMITTER_EMAIL="learn-drain@example.invalid"
unset PI_SANDBOX_MODE
export LEARN_PUBLISH_WAIT=0 LEARN_PUBLISH_POLL=0

# A fresh fixture: a repo with main and one `learn/<slug>` branch per slug, plus stubs.
# `STATE` is what the stubs read and write, so a case can say "no PR appears" by leaving a
# marker out, and can catch two publishes in flight with the lock file.
make_fixture() {
	local name="$1"
	shift
	STATE="$TMP/$name"
	# Two directories, because a publish has two: the checkout holding the branch (REPO) and
	# the workspace holding the queue, the proposals and the log (HOME_REPO). A project
	# learner's branch is in its own project, and that is what \`cwd\` in the request names.
	mkdir -p "$STATE/learn" "$TMP/$name-repo/pane-cwd" "$TMP/$name-home/agent/proposals/queue"
	REPO="$TMP/$name-repo"
	HOME_REPO="$TMP/$name-home"
	git -C "$REPO" init -q -b main .
	printf 'fixture\n' >"$REPO/README.md"
	git -C "$REPO" add -A
	git -C "$REPO" commit -q -m init
	git -C "$REPO" remote add origin "git@github.com:example/pi.git"
	for slug in "$@"; do
		git -C "$REPO" branch "learn/$slug" main
	done
	QUEUE="$HOME_REPO/agent/proposals/queue"

	GH="$TMP/$name-gh"
	cat >"$GH" <<'STUB'
#!/usr/bin/env bash
# gh stub: a PR exists for a head once the pane stub has put a marker there.
head=""
prev=""
for a in "$@"; do
	[ "$prev" = "--head" ] && head="$a"
	prev="$a"
done
[ -n "$head" ] || { echo "gh: no --head" >&2; exit 4; }
if [ -f "$STATE/$head.pr" ]; then
	printf '[{"number":7,"url":"https://example.invalid/7","state":"OPEN"}]\n'
else
	printf '[]\n'
fi
STUB

	PANE="$TMP/$name-pane"
	cat >"$PANE" <<'STUB'
#!/usr/bin/env bash
# pane stub: spawn <space> <spec> --cwd DIR
space="$2"
# A publish already in flight is a second agent on the same queue: the drain must not.
if [ -e "$STATE/lock" ]; then
	echo "concurrent $space" >>"$STATE/errors"
	exit 1
fi
: >"$STATE/lock"
slug="${space%-pr}"
if [ -f "$STATE/fail" ]; then
	rm -f "$STATE/lock"
	exit 0
fi
touch "$STATE/learn/$slug.pr"
echo "$space" >>"$STATE/spawned"
# The pane's own --cwd: the directory the publishing agent was started in.
prev=""
for a in "$@"; do [ "$prev" = "--cwd" ] && echo "$a" >>"$STATE/pane-cwd"; prev="$a"; done
rm -f "$STATE/lock"
exit 0
STUB
	chmod +x "$GH" "$PANE"
}

# \`cwd\` is optional on purpose: a request written before the field existed has none, and the
# drain must still publish it in the repo it was told about.
queued() {
	local slug="$1" cwd="${2:-}"
	if [ -n "$cwd" ]; then
		printf '{"slug":"%s","branch":"learn/%s","reason":"the drain test asked","cwd":"%s"}\n' "$slug" "$slug" "$cwd" \
			>"$QUEUE/$slug.publish.json"
	else
		printf '{"slug":"%s","branch":"learn/%s","reason":"the drain test asked"}\n' "$slug" "$slug" \
			>"$QUEUE/$slug.publish.json"
	fi
}

drain() {
	STATE="$STATE" REPO="$REPO" LEARN_PUBLISH_HOME="$HOME_REPO" GH="$GH" PANE="$PANE" "$SCRIPT" --drain "$1" \
		--repo "$REPO" --gh "$GH" --pane "$PANE" --pane-cwd "$REPO/pane-cwd" 2>&1
}

# --- case 1: at most N, one at a time, oldest first -------------------------
make_fixture three learn-aa learn-bb learn-cc
# Oldest first by mtime, which is the only order a name without a date carries.
queued learn-aa
sleep 0.01
queued learn-bb
sleep 0.01
queued learn-cc
out=$(drain 2)
rc=$?
spawned=$(tr '\n' ' ' 2>/dev/null <"$STATE/spawned")
[ "$rc" -eq 0 ] && ok "--drain 2 exits 0 when both files published" || bad "--drain 2 exits 0" "rc=$rc"
[ "$(grep -c -- 'drain .* — published' <<<"$out")" -eq 2 ] && ok "two files reported published" || bad "two files reported published" "$out"
[ "$(wc -w <<<"$spawned")" -eq 2 ] && ok "two publishing agents were started, not three" || bad "two publishing agents" "$spawned"
case "$spawned" in
"learn-aa-pr learn-bb-pr ") ok "the two oldest requests were the two published" ;;
*) bad "oldest first" "$spawned" ;;
esac
[ ! -s "$STATE/errors" ] && ok "never two publishes in flight" || bad "never two publishes in flight" "$(cat "$STATE/errors")"
left=$(ls "$QUEUE"/*.publish.json 2>/dev/null | wc -l)
[ "$left" -eq 1 ] && ok "the third request is still queued" || bad "the third request is still queued" "left=$left"
[ -f "$QUEUE/learn-cc.publish.json" ] && ok "and it is the newest one" || bad "and it is the newest one"
[ -f "$QUEUE/learn-aa.drained.json" ] && [ -f "$QUEUE/learn-bb.drained.json" ] &&
	ok "published requests are moved out of the queue" || bad "published requests are moved out of the queue" "$(ls "$QUEUE")"
grep -q 'drain: 2 published, 0 failed, 0 unverified' <<<"$out" &&
	ok "the summary counts what happened" || bad "the summary counts what happened" "$out"

# --- case 2: a publish that fails says so per file and keeps the request -----
make_fixture failing learn-dd
queued learn-dd
: >"$STATE/fail"
out=$(drain 1)
rc=$?
[ "$rc" -eq 1 ] && ok "a failed publish is exit 1" || bad "a failed publish is exit 1" "rc=$rc"
grep -q 'learn-dd.publish.json — failed; left in the queue' <<<"$out" &&
	ok "the verdict names the file and where it went" || bad "the verdict names the file" "$out"
[ -f "$QUEUE/learn-dd.publish.json" ] && ok "the failed request is still queued for the broker" || bad "the failed request is still queued"
grep -q 'drain: 0 published, 1 failed, 0 unverified' <<<"$out" &&
	ok "the summary counts the failure" || bad "the summary counts the failure" "$out"

# --- case 3: the request's own project is where the branch is found ---------
# The defect this pins: a project learner's branch is in its project, and a publisher that looks
# for it in the workspace says "no branch … nothing to publish" on every session, forever.
make_fixture owned
PROJECT="$TMP/owned-project"
mkdir -p "$PROJECT"
git -C "$PROJECT" init -q -b main .
printf 'project\n' >"$PROJECT/README.md"
git -C "$PROJECT" add -A
git -C "$PROJECT" commit -q -m init
git -C "$PROJECT" branch "learn/learn-ff" main
queued learn-ff "$PROJECT"
out=$(drain 1)
rc=$?
[ "$rc" -eq 0 ] && ok "a request naming its own cwd publishes there" || bad "a request naming its own cwd publishes there" "$out"
grep -q "no branch learn/learn-ff in $REPO" <<<"$out" &&
	bad "the workspace was not searched for a branch it does not hold" "$out"
[ "$(tr '\n' ' ' <"$STATE/pane-cwd" 2>/dev/null)" = "$PROJECT " ] &&
	ok "and the publishing agent started in that project" || bad "the publishing agent started in that project" "$(cat "$STATE/pane-cwd" 2>/dev/null)"

# --- case 4: the count is a count ------------------------------------------
make_fixture count learn-ee
out=$(drain 0)
rc=$?
[ "$rc" -eq 2 ] && ok "--drain 0 is refused" || bad "--drain 0 is refused" "rc=$rc"
grep -q 'needs a positive count\|positive count' <<<"$out" &&
	ok "and it says what it wants" || bad "and it says what it wants" "$out"
out=$(drain 1)
rc=$?
[ "$rc" -eq 0 ] && ok "an empty queue is nothing to do, not an error" || bad "an empty queue exits 0" "rc=$rc"
grep -q 'nothing to drain' <<<"$out" && ok "and it says so" || bad "and it says so" "$out"

if [ "$fails" -ne 0 ]; then
	printf 'test-learn-publish-drain: %s case(s) failed\n' "$fails" >&2
	exit 1
fi
echo "test-learn-publish-drain: every case passed"
