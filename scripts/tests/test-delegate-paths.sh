#!/usr/bin/env bash
# Tests for the three things a space needs before it can hold three workers: a worker limit that is
# the space's own number, a refusal when two workers would touch the same files, and a block of
# ports per worker that a restart reuses.
#
# Why these exist: "one worker at a time" was a hard refusal, so a space could never run the three
# workers its pull-request limit already allowed. Lifting it without the other two halves would mean
# two workers editing one file and three `make ci` runs fighting over one port — the collision is
# what the rule was protecting against, so the collision is what these cases pin:
#
#   1. no `--paths` is refused: "unknown" is not "disjoint";
#   2. `--paths bin/delegate` against an open PR that changes `bin/delegate` is refused, and the
#      refusal names the path and the pull request holding it;
#   3. `--paths docs/` against that same PR is allowed — a directory claim and a file claim in
#      another area do not meet;
#   4. a running worker's dirty worktree holds its paths the same way an open PR does;
#   5. the spec's `Files:` line is the default, so a boss writes the paths once;
#   6. three workers get 3400, 3410 and 3420, a fourth spawn at a limit of three is refused naming
#      the limit, and killing the middle worker lets the next spawn take 3410 back.
#
# No network, no desktop app, no pi: herdr, hc, gh, jev and the runner are stubs, and everything is
# written under $WORK. Set PI_PATHS_DELEGATE to another `bin/delegate` to run the same cases against
# older code, which is how a report shows a case failing before the fix.
set -uo pipefail
# Not a worker's suite: `delegate spawn` is refused for a worker by its own `AGENT_SLUG`, and this
# suite is the boss's side of it.
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DELEGATE=${PI_PATHS_DELEGATE:-$ROOT/bin/delegate}
SPACE=${PI_PATHS_SPACE:-$ROOT/bin/space}
for f in "$DELEGATE" "$SPACE"; do
	[ -x "$f" ] || {
		printf 'FATAL: %s is not executable\n' "$f" >&2
		exit 1
	}
done

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
export PI_BOSS_ROOT="$WORK/root"
export PI_LEGACY_BOSS_ROOT="$WORK/legacy"
export PI_SPACE_RULES_TEMPLATE="$ROOT/agent/space-rules.md"
mkdir -p "$HOME" "$PI_SPACE_ROOT/bin" "$WORK/stub" "$WORK/legacy/state" "$WORK/terms"
export DELEGATE_POLL_SECONDS=0
export PATH="$WORK/stub:$PI_SPACE_ROOT/bin:$PATH"
export HERDR_LOG="$WORK/herdr.log"
export GH_LOG="$WORK/gh.log"
export GH_PRS="$WORK/prs.json"
export GH_DIFF_DIR="$WORK/diffs"
export HC_TERMS="$WORK/terms/live"
mkdir -p "$GH_DIFF_DIR"
# An explicit empty open-PR list: a gh stub that prints nothing is malformed inventory under the
# fail-closed PR rule, and `[]` is the valid empty answer.
printf '[]\n' >"$GH_PRS"
: >"$GH_LOG"
: >"$HC_TERMS"

# `sleep` is not under test: the start watch after tab.new would cost the suite a minute per spawn.
printf '#!/bin/sh\nexit 0\n' >"$WORK/stub/sleep"
cat >"$WORK/stub/herdr-app" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$HERDR_LOG"
case "$1 $2" in
"do space.new") printf '{"space":"s1","tab":"tb1","pane":"p1","terminal":"t1"}\n' ;;
"do tab.new")
	# A terminal per tab, named after the worker, so `hc ls` can show one of them gone.
	slug=$(printf '%s\n' "$*" | sed -n 's/.*--name \([^ ]*\).*/\1/p')
	printf '%s\n' "$slug" >>"$HC_TERMS"
	printf '{"space":"s1","tab":"tb-%s","pane":"p-%s","terminal":"t-%s"}\n' "$slug" "$slug" "$slug"
	;;
"do tab.close") printf '{}\n' ;;
"ls "*) printf '{"spaces":[]}\n' ;;
*) printf '{}\n' ;;
esac
STUB
cat >"$WORK/stub/hc" <<'STUB'
#!/usr/bin/env bash
case "$1" in
ls)
	printf '{"terminals":[{"id":"t-boss","state":"idle"}'
	if [ -f "${HC_TERMS:-/nonexistent}" ]; then
		while IFS= read -r t; do [ -n "$t" ] && printf ',{"id":"t-%s","state":"idle"}' "$t"; done <"$HC_TERMS"
	fi
	printf ']}\n'
	;;
read) printf 'escape interrupt\n' ;;
send) exit 0 ;;
*) printf '{}\n' ;;
esac
STUB
# A host with every port free: the probe reads `ss` before it hands a worker a block, and a suite
# whose numbers are pinned to 3400/3410/3420 has to say which host it is testing on. Without this
# stub the suite reads the real machine, where 3410 is taken by something else and the pinned
# numbers move for a reason that has nothing to do with what the suite checks.
cat >"$WORK/stub/ss" <<'STUB'
#!/usr/bin/env bash
case "$1" in
-ltn) printf 'State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n' ;;
esac
exit 0
STUB
cat >"$WORK/stub/gh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GH_LOG"
if [ "$1 $2" = "pr diff" ]; then
	[ -f "${GH_DIFF_DIR:-/nonexistent}/$3" ] && cat "${GH_DIFF_DIR:-/nonexistent}/$3"
	exit 0
fi
if [ "$1 $2" = "pr view" ]; then
	NUMBER=$3 node -e '
		const fs = require("fs");
		let j = [];
		try { j = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch {}
		const p = (Array.isArray(j) ? j : []).find((x) => x && String(x.number) === process.env.NUMBER);
		let files = [];
		try {
			const raw = fs.readFileSync(process.env.GH_DIFF_DIR + "/" + process.env.NUMBER, "utf8");
			const lines = raw.split("\n"); if (lines.length && lines[lines.length - 1] === "") lines.pop();
			files = lines.map((path) => ({ path }));
		} catch {}
		if (p) process.stdout.write(JSON.stringify({ number: p.number, headRefName: p.headRefName, url: p.url, files }));' \
		"${GH_PRS:-/dev/null}"
	exit 0
fi
cat "${GH_PRS:-/dev/null}"
STUB
cat >"$PI_SPACE_ROOT/bin/jev" <<'STUB'
#!/usr/bin/env bash
case "$1" in
plan) printf '{"mode":"bare","route":"remote","thinking":"medium","reason":"stub jev","answered":{"mode":"bare","route":"remote","thinking":"medium"}}\n' ;;
*) printf '{}\n' ;;
esac
STUB
printf '#!/usr/bin/env bash\nexit 0\n' >"$PI_SPACE_ROOT/bin/pi-bare"
chmod +x "$WORK/stub/"* "$PI_SPACE_ROOT/bin/"*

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
sd() { printf '%s' "$PI_SPACE_ROOT/state/spaces/$1"; }
tabs() { grep -cF 'do tab.new' "$HERDR_LOG" 2>/dev/null || true; }

PROJ="$WORK/proj"
mkdir -p "$PROJ"
printf 'x\n' >"$PROJ/a.txt"
git -C "$PROJ" init -q
git -C "$PROJ" -c core.hooksPath=/dev/null -c core.user.email=t@e add -A 2>/dev/null
git -C "$PROJ" -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t commit -q -m init
git -C "$PROJ" remote add origin git@github.com:me/proj.git
run "$SPACE" new --name paths --project "$PROJ"
if [ "$RC" -eq 0 ]; then pass 'the fixture space is made'; else fail 'space new failed' "$OUT"; fi

# --------------------------------------------------------- a spawn says what it touches --
new_case 'a spawn with no --paths'
: >"$HERDR_LOG"
run "$DELEGATE" spawn w0 --cwd "$PROJ" "write one line in a.txt"

if [ "$RC" -ne 0 ]; then pass 'it is refused'; else fail 'a spawn with no paths was allowed' "$OUT"; fi
case $OUT in
*"--paths"*) pass 'the refusal names the flag' ;;
*) fail 'the refusal does not name --paths' "$OUT" ;;
esac
case $OUT in
*"not disjoint from anything"*) pass 'it says why an unknown is not a no' ;;
*) fail 'it does not say why an unknown is not a no' "$OUT" ;;
esac
if [ "$(tabs)" -gt 0 ]; then fail 'a tab was opened for a refused spawn'; else pass 'no tab was opened'; fi

# --------------------------------------------- an open pull request holds its changed files --
printf 'bin/delegate\nlib/other.sh\n' >"$GH_DIFF_DIR/7"
printf '[{"number":7,"headRefName":"feat/one","updatedAt":"%s","url":"https://example.invalid/pull/7"}]\n' \
	"$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$GH_PRS"

new_case '--paths a file an open PR changes'
: >"$HERDR_LOG"
run "$DELEGATE" spawn pa --cwd "$PROJ" --paths bin/delegate "change the gate"
if [ "$RC" -ne 0 ]; then pass 'it is refused'; else fail 'a spawn was allowed on a file an open PR holds' "$OUT"; fi
case $OUT in
*"bin/delegate"*) pass 'the refusal names the path' ;;
*) fail 'the refusal does not name the path' "$OUT" ;;
esac
case $OUT in
*"PR #7"*) pass 'the refusal names the pull request holding it' ;;
*) fail 'the refusal does not name the pull request' "$OUT" ;;
esac
case $OUT in
*"already held"*) pass 'it says the paths are held' ;;
*) fail 'it does not say the paths are held' "$OUT" ;;
esac
if [ "$(tabs)" -gt 0 ]; then fail 'a tab was opened for a refused spawn'; else pass 'no tab was opened'; fi
if grep -q 'pr view 7' "$GH_LOG"; then pass 'gh was asked for the structured file list of PR #7'; else fail 'gh pr view --json files was never asked' "$(cat "$GH_LOG")"; fi

new_case '--paths a directory that does not meet it'
: >"$HERDR_LOG"
run "$DELEGATE" spawn pb --cwd "$PROJ" --paths docs/ "write the docs"
if [ "$RC" -eq 0 ]; then pass 'the spawn goes ahead'; else fail 'a disjoint path was refused' "$OUT"; fi
case $OUT in
*'"ports":"3400-3409"'*) pass 'the spawn reports its port block' ;;
*) fail 'the spawn does not report its ports' "$OUT" ;;
esac
if grep -q '"port": 3400' "$(sd paths)/delegations.json"; then pass 'the record keeps the port block'; else fail 'the record has no port' "$(cat "$(sd paths)/delegations.json")"; fi

new_case 'a running worker holds the files its worktree is writing'
git -C "$PROJ" -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t branch -q feat/pb 2>/dev/null
git -C "$PROJ" worktree add -q .worktrees/pb feat/pb 2>/dev/null
mkdir -p "$PROJ/.worktrees/pb/src"
printf 'y\n' >"$PROJ/.worktrees/pb/src/gate.sh"
run "$DELEGATE" spawn pc --cwd "$PROJ" --paths src/gate.sh "change the same file"
if [ "$RC" -ne 0 ]; then pass 'it is refused'; else fail 'a spawn was allowed on a file a running worker is writing' "$OUT"; fi
case $OUT in
*"worker pb"*) pass 'the refusal names the worker holding it' ;;
*) fail 'the refusal does not name the worker' "$OUT" ;;
esac
git -C "$PROJ" worktree remove --force .worktrees/pb 2>/dev/null

new_case "the spec's Files: line is the default"
# `notes/` and not `docs/`: pb was spawned above with `--paths docs/`, and a declared path
# claim is now held by the running worker until it closes (P1-3 redesign B, N1/F3).
printf '# Worker pd\n\nFiles: notes/\n\nWrite the notes.\n' >"$(sd paths)/specs/pd.md" 2>/dev/null ||
	{
		mkdir -p "$(sd paths)/specs"
		printf '# Worker pd\n\nFiles: notes/\n\nWrite the notes.\n' >"$(sd paths)/specs/pd.md"
	}
run "$DELEGATE" spawn pd --cwd "$PROJ" "write the notes"
if [ "$RC" -eq 0 ]; then pass 'the spawn reads the paths from the spec'; else fail 'the Files: line was not read' "$OUT"; fi
if grep -q 'Files: notes/' "$(sd paths)/specs/pd.spawn.md" 2>/dev/null; then
	pass 'the spec the worker gets says what it touches'
else
	fail 'the spawn spec does not say what the worker touches' "$(cat "$(sd paths)/specs/pd.spawn.md" 2>/dev/null)"
fi

# --------------------------------------------------------------- three workers, three port blocks --
PORTSPROJ="$WORK/portsproj"
mkdir -p "$PORTSPROJ"
printf 'x\n' >"$PORTSPROJ/a.txt"
git -C "$PORTSPROJ" init -q
git -C "$PORTSPROJ" -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t commit -q --allow-empty -m init
run "$SPACE" new --name ports --project "$PORTSPROJ"
if [ "$RC" -eq 0 ]; then pass 'the port fixture space is made'; else fail 'space new failed' "$OUT"; fi
: >"$HC_TERMS"

new_case 'three workers, three port blocks'
for n in 1 2 3; do
	run "$DELEGATE" spawn "q$n" --cwd "$PORTSPROJ" --paths "f$n.txt" "write f$n.txt"
	if [ "$RC" -eq 0 ]; then pass "worker q$n spawns"; else fail "worker q$n was refused" "$OUT"; fi
done
# Read from a here-document rather than a `set -- $pair` split: semgrep refuses an unquoted
# expansion there, and it is right to.
while read -r slug first_port; do
	if grep -q "\"port\": $first_port" <(node -e 'const j=require(process.argv[1]);process.stdout.write(JSON.stringify(j[process.argv[2]]||{},null,2))' "$(sd ports)/delegations.json" "$slug"); then
		pass "$slug has the block starting at $first_port"
	else
		fail "$slug does not have the block starting at $first_port" "$(cat "$(sd ports)/delegations.json")"
	fi
done <<'PAIRS'
q1 3400
q2 3410
q3 3420
PAIRS

new_case 'a fourth worker at a limit of three'
: >"$HERDR_LOG"
run "$DELEGATE" spawn q4 --cwd "$PORTSPROJ" --paths f4.txt "write f4.txt"
if [ "$RC" -ne 0 ]; then pass 'it is refused'; else fail 'four workers ran in a space that allows three' "$OUT"; fi
case $OUT in
*"has 3 live worker(s): q1, q2, q3"*) pass 'the refusal names the live workers' ;;
*) fail 'the refusal does not name the live workers' "$OUT" ;;
esac
case $OUT in
*"worker limit is 3"*) pass 'the refusal names the limit' ;;
*) fail 'the refusal does not name the limit' "$OUT" ;;
esac
case $OUT in
*"--max-open-prs 4"*) pass 'the refusal names the way to raise it' ;;
*) fail 'the refusal does not name bin/space policy' "$OUT" ;;
esac
if [ "$(tabs)" -gt 0 ]; then fail 'a tab was opened for a refused spawn'; else pass 'no tab was opened'; fi

new_case 'killing the middle worker frees its port block'
# q2's terminal is gone from herdr, so the worker is gone and its block is free again.
grep -v '^q2$' "$HC_TERMS" >"$HC_TERMS.new" && mv "$HC_TERMS.new" "$HC_TERMS"
run "$DELEGATE" status q2
if grep -q 'gone' <<<"$OUT"; then pass 'q2 reads gone'; else fail 'q2 still reads working' "$OUT"; fi
run "$DELEGATE" spawn q5 --cwd "$PORTSPROJ" --paths f5.txt "write f5.txt"
if [ "$RC" -eq 0 ]; then pass 'the spawn goes ahead'; else fail 'a free slot was refused' "$OUT"; fi
if grep -q '"port": 3410' <(node -e 'const j=require(process.argv[1]);process.stdout.write(JSON.stringify(j[process.argv[2]]||{},null,2))' "$(sd ports)/delegations.json" "q5"); then
	pass 'the new worker takes 3410 back'
else
	fail 'the new worker did not take 3410' "$(cat "$(sd ports)/delegations.json")"
fi
if grep -q 'PI_WORKER_PORT=3410 PI_WORKER_PORTS=3419' "$HERDR_LOG"; then
	pass 'the ports are exported into the tab it starts'
else
	fail 'the tab is not given the ports' "$(tail -n 2 "$HERDR_LOG")"
fi

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
