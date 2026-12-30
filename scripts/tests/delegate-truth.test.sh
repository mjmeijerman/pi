#!/usr/bin/env bash
# Tests for `delegate` telling the truth about a worker: four answers it used to get wrong.
#
# Why these exist: five live workers each read `gone`, every Boss notification told the reader to run
# `delegate restart` (not a verb), a worker killed mid-turn could not be closed at all because its
# report named no commit sha even after `wipe --skip` recorded why, and three spawns seconds apart all
# took ports 3400-3409. So:
#
#   1. `terminal_probe` matches the field herdr actually sends — `address` — so a live terminal reads
#      `live`, another address reads `absent`, and a killed one reads `finished` with its reason;
#   2. `notify_text` names only verbs the usage line lists, and names the same line `delegate next`
#      prints: `wipe` (then `close`) for a dead worker, `finish` for a reported one;
#   3. `close` accepts a worker whose record carries a `wipe --skip` decision and no commit sha, and
#      records the decision; a worker with neither a commit nor a skip still refuses;
#   4. three spawns on a space with no other live worker take 3400-3409, 3410-3419, 3420-3429.
#
# Everything runs against stubs in $WORK: no network, no herdr, nothing written outside $WORK.
set -uo pipefail
# Not a worker's own suite: `spawn` and `close` are the boss's side of both.
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DELEGATE="$ROOT/bin/delegate"
SPACE="$ROOT/bin/space"
[ -x "$DELEGATE" ] || {
	printf 'FATAL: %s is not executable\n' "$DELEGATE" >&2
	exit 1
}
for prog in node bash git; do
	command -v "$prog" >/dev/null 2>&1 || {
		printf 'FATAL: %s is not on PATH\n' "$prog" >&2
		exit 1
	}
done

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
export PI_BOSS_ROOT="$WORK/root"
export PI_SPACE_RULES_TEMPLATE="$ROOT/agent/space-rules.md"
export DELEGATE_NO_REAP=1
export DELEGATE_POLL_SECONDS=0
mkdir -p "$HOME" "$WORK/stub" "$PI_SPACE_ROOT/bin" "$WORK/proj"

# herdr's real answer names the terminal `address`; a list keyed by `id` is the shape the pre-#311
# grep matched by accident, and is kept as the second case so the fallback stays honest too.
cat >"$WORK/stub/hc" <<'STUB'
#!/usr/bin/env bash
# `hc read` is how spawn witnesses a start: a banner carrying "escape interrupt" ends its 40-second
# wait on the first pass, so the suite does not spend 40s per spawn pretending to be pi.
case $1 in
read) printf 'escape interrupt\n'; exit 0 ;;
send) exit 0 ;;
esac
case ${HC_ANSWER:-} in
live) printf '{"terminals":[{"address":"t1yk","agent":"pi","cwd":"/tmp","state":"live"}]}\n' ;;
other) printf '{"terminals":[{"address":"t9zz","agent":"pi","cwd":"/tmp","state":"live"}]}\n' ;;
killed) printf '{"terminals":[{"address":"t1yk","state":"finished","reason":"killed","exit_code":1}]}\n' ;;
byid) printf '{"terminals":[{"id":"t1yk","state":"live"}]}\n' ;;
*) printf '{}\n' ;;
esac
STUB
chmod +x "$WORK/stub/hc"
# The host, as this suite decides it: every port free. `delegate spawn` asks `ss` before it hands a
# worker a block, and this machine really has 3410 listening for something else — without this stub
# case 4 would measure that machine instead of the slot counting it pins.
cat >"$WORK/stub/ss" <<'STUB'
#!/usr/bin/env bash
case "$1" in
-ltn) printf 'State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n' ;;
esac
exit 0
STUB
chmod +x "$WORK/stub/ss"
export PATH="$WORK/stub:$WORK:$PI_SPACE_ROOT/bin:$PATH"
export HC_ANSWER=live

# spawn asks jev for mode, route and thinking before it starts anything; a stub answer is the
# fixture's, so no case here depends on a network or a key.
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
"do tab.new") printf '{"space":"sp1","tab":"tb1","pane":"p1","terminal":"t1yk"}\n' ;;
"ls "*) printf '{"spaces":[]}\n' ;;
*) printf '{}\n' ;;
esac
STUB
chmod +x "$WORK/herdr-app"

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
word() { OUT=$("$@" 2>"$WORK/err"); RC=$?; ERR=$(cat "$WORK/err"); }
both() { OUT=$("$@" 2>&1); RC=$?; ERR=$OUT; }
has() { case $OUT in *"$1"*) return 0 ;; esac; return 1; }

# ---------------------------------------- 1. the probe reads the field herdr sends --
# `bin/delegate` is written to be sourced for its functions; each case gets a fresh shell because
# herdr is asked once per process and the answer is kept.
probe() { # <terminal id>
	bash -c '{ . "$1" >/dev/null 2>&1; } ; terminal_probe "$2"' _ "$DELEGATE" "$1"
}
new_case 'terminal_probe matches address'
HC_ANSWER=live word probe t1yk
OUT=$(printf '%s' "$OUT" | cut -f1)
if [ "$OUT" = live ]; then pass 'a live terminal under `address` reads live'; else fail "the probe said '$OUT', not live" "$OUT"; fi
HC_ANSWER=other word probe t1yk
OUT=$(printf '%s' "$OUT" | cut -f1)
if [ "$OUT" = absent ]; then pass 'another address reads absent'; else fail "the probe said '$OUT', not absent" "$OUT"; fi
HC_ANSWER=byid word probe t1yk
OUT=$(printf '%s' "$OUT" | cut -f1)
if [ "$OUT" = live ]; then pass 'an answer keyed by `id` still reads live'; else fail "the probe said '$OUT' for an id-keyed answer" "$OUT"; fi
HC_ANSWER=killed word probe t1yk
WORD=$(printf '%s' "$OUT" | cut -f1)
DETAIL=$(printf '%s' "$OUT" | cut -f2)
if [ "$WORD" = finished ]; then pass 'a finished terminal reads finished'; else fail "the probe said '$WORD', not finished" "$OUT"; fi
if [ "$DETAIL" = 'killed, exit 1' ]; then pass 'the detail keeps herdr words: killed, exit 1'; else fail "the detail was '$DETAIL'" "$OUT"; fi

# ---------------------------------------- 2. notify names a verb that exists --
new_case 'notify_text names verbs the usage line lists'
USAGE_VERBS=$(sed -n 's/^#   delegate \([a-z][a-z-]*\).*/\1/p' "$DELEGATE" | sort -u | paste -sd' ' -)
if [ -n "$USAGE_VERBS" ]; then pass "the usage line lists: $USAGE_VERBS"; else fail 'no verbs read from the usage line'; fi
notify() { # <slug> <word>
	bash -c '{ . "$1" >/dev/null 2>&1; } ; notify_text "$2" "$3" demo' _ "$DELEGATE" "$1" "$2"
}
verbs_named() { printf '%s' "$1" | grep -oE 'delegate [a-z][a-z-]*' | sed 's/^delegate //' | sort -u; }
check_verbs() { # <slug> <word> <text>
	local v bad=""
	for v in $(verbs_named "$3"); do
		case " $USAGE_VERBS " in *" $v "*) ;; *) bad="$bad $v" ;; esac
	done
	if [ -z "$bad" ]; then pass "$2 names only real verbs: $(verbs_named "$3" | paste -sd' ' -)"; else fail "$2 names a verb that does not exist:$bad" "$3"; fi
}
reported_text=$(notify gone reported)
gone_text=$(notify gone gone)
working_text=$(notify gone working)
case $reported_text in *restart*) fail 'a notification still names restart' "$reported_text" ;; *) pass 'no notification names restart' ;; esac
case $gone_text in *restart*) fail 'gone still names restart' "$gone_text" ;; *) pass 'gone no longer names restart' ;; esac
case $reported_text in *finish*) pass 'a reported worker is handed finish' ;; *) fail 'a reported worker is not handed finish' "$reported_text" ;; esac
# No report on disk for this slug, so the gone line hands over the wipe step and the skip that ends
# it -- never `close`, which the wipe has not earned yet.
case $gone_text in *'delegate wipe'*) pass 'a gone worker with no written report is handed wipe' ;; *) fail 'gone does not hand over wipe' "$gone_text" ;; esac
case $gone_text in *'--skip'*) pass 'the gone line asks for the skip reason' ;; *) fail 'the gone line does not ask why nothing landed' "$gone_text" ;; esac
case $gone_text in *'delegate ask'*) fail 'gone still hands over a verb that was deleted' "$gone_text" ;; *) pass 'gone offers no deleted verb' ;; esac
case $gone_text in *'delegate close'*) fail 'gone hands close to a worker whose report is not written' "$gone_text" ;; *) pass 'gone does not hand close to an unreported worker' ;; esac
check_verbs reported reported "$reported_text"
check_verbs reported gone "$gone_text"
check_verbs reported working "$working_text"

# ---------------------------------------- a space to close and to spawn into --
GITPRJ="$WORK/gitproj"
git -c init.defaultBranch=main init -q "$GITPRJ"
printf 'x\n' >"$GITPRJ/a.txt"
git -C "$GITPRJ" add -A
git -C "$GITPRJ" -c user.name=t -c user.email=t@example.invalid commit -qm 'start'
"$SPACE" new --name gitdemo --project "$GITPRJ" >/dev/null 2>&1 || fail 'space new failed for the git fixture'
SD="$PI_SPACE_ROOT/state/spaces/gitdemo"
mkdir -p "$SD/reports"

# A report that is a report — Evidence block, no placeholder — and that names no commit, which is
# exactly what a worker killed mid-turn leaves: it says what it saw and landed no sha.
write_nocommit_report() { # <slug>
	cat >"$SD/reports/$1.md" <<REPORT
# Worker $1

Mission: pick the retro clusters apart.

## Evidence

Command: \`bin/preflight --slug $1\`

Output (last 20 lines):

\`\`\`
all green
\`\`\`

## Thrown away

nothing
REPORT
}

spawn_worker() { # <slug> <path>
	both "$DELEGATE" spawn "$1" --space gitdemo --cwd "$GITPRJ" --paths "$2" "do one thing and stop"
}

# ---------------------------------------- 3. a wipe --skip ends a worker with no commit --
new_case 'close accepts a worker whose record carries a wipe --skip'
rm -f "$SD/state/decisions.jsonl"
spawn_worker skip1 skip1.txt
if [ "$RC" -eq 0 ]; then pass 'the worker spawned'; else fail "the spawn failed (exit $RC)" "$OUT"; fi
# The word the Boss acts on, against a herdr whose answer names the terminal `address`: a live
# worker reads `working`. Before the probe fix this printed `gone` for a worker that was typing.
both "$DELEGATE" status skip1
if [ "$OUT" = working ]; then pass 'delegate status says working for a live worker'; else fail "status said '$OUT'" "$OUT"; fi
write_nocommit_report skip1
# The other half of the gone line: once the report is written there is a consolidation to answer,
# so the notification hands over the `wipe` step itself -- and never `finish`, or a verb that was
# deleted.
gone_written=$(bash -c '{ . "$1" >/dev/null 2>&1; }; use_space gitdemo >/dev/null 2>&1; notify_text "$2" gone gitdemo' _ "$DELEGATE" skip1)
case $gone_written in *'delegate wipe'*) pass 'a gone worker whose report is written is handed wipe' ;; *) fail 'gone does not hand over wipe to a worker that reported' "$gone_written" ;; esac
case $gone_written in *'--skip'*) fail 'a written report is offered --skip, which says there is nothing to answer' "$gone_written" ;; *) pass 'a written report is not skipped over' ;; esac
case $gone_written in *finish*) fail 'a dead worker is offered up for publishing' "$gone_written" ;; *) pass 'a dead worker is never offered finish' ;; esac
check_verbs reported gone_written "$gone_written"
both "$DELEGATE" close skip1
if [ "$RC" -ne 0 ]; then pass 'close refuses it while no skip is recorded'; else fail 'close accepted it with no commit and no skip' "$OUT"; fi
if has 'records no commit sha'; then pass 'the refusal is the commit gate'; else fail 'the refusal is not the commit gate' "$OUT"; fi
both "$DELEGATE" wipe skip1 --skip 'killed mid-turn, landed nothing'
if [ "$RC" -eq 0 ]; then pass 'the skip is recorded'; else fail "wipe --skip failed (exit $RC)" "$OUT"; fi
both "$DELEGATE" close skip1
if [ "$RC" -eq 0 ]; then pass 'close now goes through, with no commit sha'; else fail "close still refused (exit $RC)" "$OUT"; fi
if has 'recorded wipe --skip'; then pass 'the close says it is closing on the skip'; else fail 'the close does not say why it went through' "$OUT"; fi
if grep -q '"command":"provenance"' "$SD/state/decisions.jsonl" 2>/dev/null &&
	grep -q '"decision":"skipped"' "$SD/state/decisions.jsonl" 2>/dev/null; then
	pass 'state/decisions.jsonl carries a row naming the skip'
else
	fail 'no provenance/skipped row was written' "$(cat "$SD/state/decisions.jsonl" 2>/dev/null)"
fi
if [ -z "$(node -e 'const j=require(process.argv[1]);process.stdout.write(j.skip1?"still tracked":"")' "$(ls "$SD"/*.json 2>/dev/null | head -1)" 2>/dev/null)" ]; then
	pass 'the worker is gone from the record'
else
	fail 'the worker is still tracked after close'
fi

new_case 'a worker with neither a commit nor a skip still refuses'
rm -f "$SD/state/decisions.jsonl"
spawn_worker noreport1 noreport1.txt
write_nocommit_report noreport1
both "$DELEGATE" close noreport1
if [ "$RC" -ne 0 ]; then pass 'close refuses it'; else fail 'close accepted a worker with no commit and no skip' "$OUT"; fi
if has 'records no commit sha'; then pass 'the refusal names the missing commit'; else fail 'the refusal is not the commit gate' "$OUT"; fi

# ---------------------------------------- 4. three spawns, three port blocks --
new_case 'three spawns take three port blocks'
"$SPACE" new --name ports --project "$WORK/proj" >/dev/null 2>&1 || fail 'space new failed for the ports fixture'
PD="$PI_SPACE_ROOT/state/spaces/ports"
ports=""
for i in 1 2 3; do
	both "$DELEGATE" spawn "p$i" --space ports --cwd "$WORK/proj" --paths "p$i.txt" "do one thing and stop"
	if [ "$RC" -ne 0 ]; then fail "spawn p$i failed (exit $RC)" "$OUT"; fi
	p=$(node -e 'const fs=require("fs");const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const e=j["p"+process.argv[2]]||{};process.stdout.write(String(e.port||"")+"-"+String(e.portLast||""));' "$PD/delegations.json" "$i")
	ports="$ports ${p:-none}"
done
if [ "$ports" = ' 3400-3409 3410-3419 3420-3429' ]; then
	pass "the three blocks are 3400-3409, 3410-3419, 3420-3429"
else
	fail "the blocks were:$ports"
fi

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
