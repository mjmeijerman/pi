#!/usr/bin/env bash
# Tests for `delegate list`'s queue line: a space sitting on its worker limit with nothing merging.
#
# Why these exist: on 2026-12-09 the harness space reached five live workers twice, and the Boss only
# found out because `delegate spawn` refused — nothing anywhere said how long those pull requests had
# been open. A worker per slot was idle-waiting on a person who had not been told. What is pinned
# here, all against stubs in $WORK (no network, no herdr, nothing written outside $WORK):
#
#   1. a space at its limit whose oldest pull request is 52 minutes old prints one line naming the
#      count, the limit, that PR and how long it has been open — with the time of the last merge;
#   2. the same space with a five-minute-old pull request prints nothing: noise is the bug;
#   3. PI_QUIET_MERGE_MIN moves the warning age, so a check can pin the rule rather than a default;
#   4. a space under its limit prints nothing, whatever the ages;
#   5. with gh off PATH the line says `ages unknown` and the command still exits 0 — a page that
#      cannot read the ages must not fail the table a person asked for;
#   6. a gh that is present but cannot read the PRs (exit 1, `error: could not read`) leaves the same
#      `ages unknown` line and the same exit 0 — the state CI's own gh most often reaches, and the one
#      case here that cannot be skipped;
#   7. `delegate spawn`'s refusal carries the same line above its advice, because that refusal is
#      where the Boss actually met the limit.
#
# Case 5 removes gh from PATH by name, never by dropping the directory that holds it: that fixture
# once deleted node with it, and on the runner gh is /usr/bin/gh while bash is also in /usr/bin, so
# the command died with 127 before it could print the line the case is about. gh's neighbours are
# symlinked into their own directory there, gh alone is left out, and the fixture asserts bash still
# resolves before it blames the tool. A test whose fixture deletes the interpreter tests nothing.
#
# Run it directly, or through scripts/ci-offline.sh, which globs scripts/tests/test-*.sh.
set -uo pipefail
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DELEGATE="$ROOT/bin/delegate"
[ -x "$DELEGATE" ] || {
	printf 'FATAL: %s is not executable\n' "$DELEGATE" >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
export PI_BOSS_ROOT="$WORK/root"
export DELEGATE_NO_REAP=1
export DELEGATE_POLL_SECONDS=0
mkdir -p "$HOME" "$WORK/stub" "$WORK/proj" "$PI_SPACE_ROOT/bin" \
	"$PI_SPACE_ROOT/state/spaces/demo/specs" "$PI_SPACE_ROOT/state/spaces/demo/reports" \
	"$PI_SPACE_ROOT/state/spaces/demo/state"

SD="$PI_SPACE_ROOT/state/spaces/demo"
printf '# Worker w1\n\nMission: test fixture\n' >"$SD/specs/w1.md"
printf '# Worker w2\n\nMission: test fixture\n' >"$SD/specs/w2.md"
cat >"$SD/space.json" <<JSON
{"name":"demo","id":"sp1","kind":"project","project":"$WORK/proj","git":true,"remote":"git@github.com:acme/widgets.git","max_open_prs":2,"terminals":[],"tabs":[]}
JSON

# herdr's answer: two live terminals, so both recorded workers read `working`.
cat >"$WORK/stub/hc" <<'STUB'
#!/usr/bin/env bash
case $1 in
read) printf 'escape interrupt\n'; exit 0 ;;
send) exit 0 ;;
esac
printf '{"terminals":[{"address":"t1","state":"live"},{"address":"t2","state":"live"},{"address":"t-boss","state":"idle"}]}\n'
STUB
chmod +x "$WORK/stub/hc"

# gh is written per case (its answers are the point of the test) and deleted for the "no gh" case.
mkdir -p "$WORK/gh"
# write_gh <pr-open-minutes> <merged-minutes-ago|""> — one open PR #321 opened that long ago, and a
# merge that long ago or none.
write_gh() {
	local age=$1 merged=$2 opened_at merged_at
	opened_at=$(date -u -d "@$(( $(date +%s) - age * 60 ))" +%Y-%m-%dT%H:%M:%SZ)
	if [ -n "$merged" ]; then
		merged_at=$(date -u -d "@$(( $(date +%s) - merged * 60 ))" +%Y-%m-%dT%H:%M:%SZ)
	else
		merged_at=""
	fi
	export OPENED_AT=$opened_at MERGED_AT=$merged_at
	cat >"$WORK/gh/gh" <<'STUB'
#!/usr/bin/env bash
# delegate asks: `pr list --state open` (the space's PRs), `pr view <n> --json createdAt` (one age),
# and `pr list --state merged --limit 1` (the last merge).
args="$*"
case $args in
*"--state open"*)
	printf '[{"number":321,"headRefName":"feat/x","url":"https://example/321","updatedAt":"%s","isCrossRepository":false,"headRepositoryOwner":{"login":"acme"},"author":{"login":"acme"}}]\n' \
		"$(date -u +%Y-%m-%dT%H:%M:%SZ)"
	;;
*"--state merged"*)
	if [ -n "${MERGED_AT:-}" ]; then
		printf '[{"number":320,"mergedAt":"%s"}]\n' "$MERGED_AT"
	else
		printf '[]\n'
	fi
	;;
*"--json createdAt"*)
	printf '{"createdAt":"%s"}\n' "$OPENED_AT"
	;;
*"pr list"*)
	printf '[]\n'
	;;
*)
	printf '{}\n'
	;;
esac
exit 0
STUB
	chmod +x "$WORK/gh/gh"
}

# Two live workers and a PR each one owns, at the space's limit of 2.
write_record() {
	cat >"$SD/delegations.json" <<JSON
{"w1":{"slug":"w1","kind":"tab","space":"sp1","spaceName":"demo","tab":"tb1","terminal":"t1","cwd":"$WORK/proj","mode":"sandboxed","thinking":"low","branch":"feat/x","spec":"$SD/specs/w1.md","report":"$SD/reports/w1.md"},
"w2":{"slug":"w2","kind":"tab","space":"sp1","spaceName":"demo","tab":"tb2","terminal":"t2","cwd":"$WORK/proj","mode":"sandboxed","thinking":"low","branch":"feat/y","spec":"$SD/specs/w2.md","report":"$SD/reports/w2.md"}}
JSON
}

# The spawn machinery: jev answers a plan, pi-bare starts nothing here, herdr-app opens a tab.
cat >"$PI_SPACE_ROOT/bin/jev" <<'STUB'
#!/usr/bin/env bash
case "$1" in
plan) printf '{"mode":"bare","route":"remote","thinking":"medium","reason":"stub jev","answered":{"mode":"bare","route":"remote","thinking":"medium"}}\n' ;;
*) printf '{}\n' ;;
esac
STUB
chmod +x "$PI_SPACE_ROOT/bin/jev"
printf '#!/usr/bin/env bash\nexit 0\n' >"$PI_SPACE_ROOT/bin/pi-bare"
chmod +x "$PI_SPACE_ROOT/bin/pi-bare"
cat >"$WORK/herdr-app" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
"do space.new") printf '{"space":"sp1","tab":"tb-boss","pane":"p-boss","terminal":"t-boss"}\n' ;;
"do tab.new") printf '{"space":"sp1","tab":"tb9","pane":"p9","terminal":"t9"}\n' ;;
*) printf '{}\n' ;;
esac
STUB
chmod +x "$WORK/herdr-app"
export PATH="$WORK/gh:$WORK/stub:$WORK:$PI_SPACE_ROOT/bin:$PATH"

PASS_N=0
FAIL_N=0
SKIP_N=0
CASE=""
OUT=""
ERR=""
RC=0

new_case() { CASE="$1"; printf '\n== %s\n' "$CASE"; }
pass() { PASS_N=$((PASS_N + 1)); printf 'ok   %s: %s\n' "$CASE" "$1"; }
fail() {
	FAIL_N=$((FAIL_N + 1))
	printf 'FAIL %s: %s\n' "$CASE" "$1"
	shift
	[ "$#" -eq 0 ] || printf '%s\n' "$@" | sed 's/^/     /'
}
skip() { SKIP_N=$((SKIP_N + 1)); printf 'skip %s: %s\n' "$CASE" "$1"; }
has() { case $OUT in *"$1"*) return 0 ;; esac; return 1; }
run() { OUT=$("$@" 2>"$WORK/err"); RC=$?; ERR=$(cat "$WORK/err"); }
run_both() { OUT=$("$@" 2>&1); RC=$?; ERR=$OUT; }
reset() {
	write_record
	rm -rf "$PI_SPACE_ROOT/state/cache"
}

# ---------------------------------------- 1. at the limit, 52 minutes old --
new_case 'a space at its limit with a 52-minute-old PR says so'
reset
write_gh 52 120
run "$DELEGATE" list
if [ "$RC" -eq 0 ]; then pass 'it exits 0'; else fail "it exited $RC" "$OUT" "$ERR"; fi
if has 'demo: 2 live worker(s), limit 2 — oldest open PR #321 open 52m'; then
	pass 'the line names the count, the limit, the PR and its age'
else
	fail 'the queue line is missing or wrong' "$OUT"
fi
case $OUT in
*"no merge since "[0-9][0-9]:[0-9][0-9]*) pass 'the line names when anything last merged, as a clock time' ;;
*) fail 'the line does not name the last merge' "$OUT" ;;
esac
[ "$(printf '%s\n' "$OUT" | grep -c '^demo: ')" -eq 1 ] && pass 'it is one line, not one per worker' ||
	fail 'the queue line is repeated' "$OUT"

# ---------------------------------------- 2. at the limit, five minutes old --
new_case 'a space at its limit with a five-minute-old PR says nothing'
reset
write_gh 5 3
run "$DELEGATE" list
if [ "$RC" -eq 0 ]; then pass 'it exits 0'; else fail "it exited $RC" "$OUT" "$ERR"; fi
if has 'demo: '; then fail 'a five-minute-old PR printed the queue line' "$OUT"; else pass 'nothing is printed: a young queue is normal'; fi

# ---------------------------------------- 3. the threshold is PI_QUIET_MERGE_MIN --
new_case 'PI_QUIET_MERGE_MIN moves the warning age'
reset
write_gh 52 40
PI_QUIET_MERGE_MIN=15 run "$DELEGATE" list
if has 'open 52m'; then pass 'PI_QUIET_MERGE_MIN=15 warns about a queue quiet for forty minutes'; else fail 'the threshold was not read' "$OUT"; fi
reset
PI_QUIET_MERGE_MIN=600 run "$DELEGATE" list
if has 'demo: '; then fail 'PI_QUIET_MERGE_MIN=600 still printed the line' "$OUT"; else pass 'a longer threshold silences the line'; fi

# ---------------------------------------- 4. under the limit, silence --
new_case 'a space under its limit says nothing however old its queue'
reset
rm -f "$SD/delegations.json"
cat >"$SD/delegations.json" <<JSON
{"w1":{"slug":"w1","kind":"tab","space":"sp1","spaceName":"demo","tab":"tb1","terminal":"t1","cwd":"$WORK/proj","mode":"sandboxed","thinking":"low","branch":"feat/x","spec":"$SD/specs/w1.md","report":"$SD/reports/w1.md"}}
JSON
write_gh 52 120
run "$DELEGATE" list
if has 'demo: '; then fail 'a space with one live worker of two printed the queue line' "$OUT"; else pass 'no line below the limit'; fi

# ---------------------------------------- 5. no gh: ages unknown, exit 0 --
new_case 'with gh off PATH the line says ages unknown and still succeeds'
reset
rm -rf "$WORK/gh"
# A PATH with no gh at all, and every other tool kept. Hiding gh by name, never by dropping the
# directory it lives in: on GitHub's runner gh is /usr/bin/gh and /usr/bin also holds bash, so
# dropping the directory deleted the interpreter `bin/delegate`'s shebang needs and the case died
# with 127 before reaching the line it is about. A fixture that removes the interpreter proves
# nothing about the tool, so every neighbour of gh is symlinked into $WORK/nogh/bin and only gh
# itself is left out.
# Every directory on PATH that holds a gh, because a gh in two places (a wrapper in ~/.local/bin,
# another in /usr/bin) is still a gh on PATH after one of them goes.
GHDIRS=""
for d in ${PATH//:/ }; do
	[ -n "$d" ] || continue
	[ -x "$d/gh" ] || continue
	GHDIRS="$GHDIRS $d"
done
if [ -z "$GHDIRS" ]; then
	# Nothing to hide: say so and count neither a pass nor a failure, rather than report a case
	# that never ran as green.
	skip 'no gh on PATH to remove'
else
	mkdir -p "$WORK/nogh/bin"
	for ghdir in $GHDIRS; do
		for f in "$ghdir"/*; do
			[ -x "$f" ] || continue
			[ "${f##*/}" = gh ] && continue
			ln -sf "$f" "$WORK/nogh/bin/${f##*/}" 2>/dev/null || true
		done
	done
	# gh's directory is left out, not the rest of it: every kept directory stays where it was, and
	# the symlinked neighbours go last, so a stub this fixture wrote earlier still wins over the real
	# tool. Only a name nothing else on PATH answers — bash on the runner — comes from the symlinks.
	NOGH_PATH=""
	for d in ${PATH//:/ }; do
		[ -n "$d" ] || continue
		case " $GHDIRS " in *" $d "*) continue ;; esac
		NOGH_PATH="${NOGH_PATH:+${NOGH_PATH}:}$d"
	done
	NOGH_PATH="${NOGH_PATH:+${NOGH_PATH}:}$WORK/nogh/bin"
	# The fixture is asserted before it is trusted: gh must not resolve, and bash — the tool the
	# command starts with — must. A fixture that cannot start the tool has to say that, instead of
	# letting the tool carry the blame for its own broken machine.
	if PATH="$NOGH_PATH" command -v gh >/dev/null 2>&1; then
		fail 'the fixture still resolves gh, so nothing was hidden' "$NOGH_PATH"
	elif ! PATH="$NOGH_PATH" command -v bash >/dev/null 2>&1; then
		fail 'the fixture cannot resolve bash, so it tests a broken machine rather than a missing gh' "$NOGH_PATH"
	else
		OUT=$(PATH="$NOGH_PATH" "$DELEGATE" list 2>"$WORK/err"); RC=$?; ERR=$(cat "$WORK/err")
		if [ "$RC" -eq 0 ]; then pass 'it exits 0 without gh'; else fail "it exited $RC without gh" "$OUT" "$ERR"; fi
		if has 'ages unknown'; then pass 'the line says the ages are unknown instead of inventing one'; else fail 'no ages-unknown line' "$OUT"; fi
		if has 'demo: 2 live worker(s), limit 2'; then pass 'the count and the limit are still named'; else fail 'the count or the limit went missing' "$OUT"; fi
	fi
fi
mkdir -p "$WORK/gh"
write_gh 52 120

# ---------------------------------------- 6. a gh that cannot read: same line, exit 0 --
new_case 'a gh that cannot read the PRs leaves the ages unknown and still succeeds'
reset
mkdir -p "$WORK/gh"
# No PATH surgery at all: gh is right there and answers with a failure, which is what CI's gh does
# when the token, the network or the repository is not what it expects.
cat >"$WORK/gh/gh" <<'STUB'
#!/usr/bin/env bash
printf 'error: could not read\n' >&2
exit 1
STUB
chmod +x "$WORK/gh/gh"
run "$DELEGATE" list
if [ "$RC" -eq 0 ]; then pass 'it exits 0 with a gh that cannot read'; else fail "it exited $RC with a broken gh" "$OUT" "$ERR"; fi
if has 'ages unknown'; then pass 'the line says the ages are unknown instead of a wrong age'; else fail 'no ages-unknown line' "$OUT" "$ERR"; fi
if has 'demo: 2 live worker(s), limit 2'; then pass 'the count and the limit are still named'; else fail 'the count or the limit went missing' "$OUT"; fi
write_gh 52 120

# ---------------------------------------- 7. spawn's refusal carries the line --
new_case "spawn's refusal carries the queue line above its advice"
reset
run_both "$DELEGATE" spawn w3 --space demo --cwd "$WORK/proj" --paths w3.txt "do one thing and stop"
if [ "$RC" -ne 0 ]; then pass 'a spawn at the limit is refused'; else fail 'a spawn at the limit went through' "$OUT"; fi
if has 'oldest open PR #321 open 52m'; then pass 'the refusal carries the queue line'; else fail 'the refusal does not say how long the space has been stuck' "$OUT"; fi
if printf '%s\n' "$OUT" | grep -A3 'oldest open PR' | grep -q 'Wait for one to report'; then
	pass 'the queue line comes above the advice'
else
	fail 'the queue line is not above the advice' "$OUT"
fi

printf '\n%d passed, %d failed, %d skipped\n' "$PASS_N" "$FAIL_N" "$SKIP_N"
[ "$FAIL_N" -eq 0 ]
