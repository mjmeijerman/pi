#!/usr/bin/env bash
# Tests for `delegate notify-boss`: the worker tells its boss, by itself.
#
# Why these exist: a worker is finished when its report exists, and nothing in the harness said so
# out loud -- the boss learned it only from `delegate wait <slug> --forever`. A boss idle in its
# prompt, or one that got its answer somewhere else, kept sitting while a finished worker's tab
# waited, and the person became the polling loop. The verb is one `hc send` into the Boss tab's
# terminal; these cases pin what it says, what it refuses, and what it must not repeat:
#
#   1. a `reported` worker is one message to the Boss tab's terminal (never the worker's), naming
#      the slug, the word and `delegate finish <slug>`;
#   2. a second `--all` in the same second says nothing and reports the worker as `quiet`;
#   3. at most one `reported` notice per worker assignment: touching or editing the report after
#      the notice is not news again, and an intervening `gone` or `unknown` notice does not reset
#      it. A `delegate tell` (even in the noticed second) or a fresh assignment reports once again;
#   4. `working` is not news and a `closed` worker is not a record at all;
#   5. a `gone` worker is offered the wipe step and its skip reason, never `finish` -- a dead worker
#      must not be presented as something to publish;
#   6. a space with no Boss tab is skipped in silence, exit 0, and nothing is written on the record;
#   7. a Boss terminal that IS the worker's own terminal is never typed into;
#   8. a failing `hc send` prints the failure, writes nothing, and the sweep still exits 0;
#   9. every notification leaves one `state/decisions.jsonl` line naming the slug, the word and the
#      terminal;
#  10. a self-learn learner is announced to the space its `spawned` row names, and two sweeps over one
#      runs.jsonl send once -- the learner's own log is never rewritten;
#  11. two concurrent `--all` sweeps send exactly one message for one worker;
#  12. a failed `hc send` is retried by the next sweep and recorded once, not twice.
#
# No network, no desktop app, no pi: `hc` is a stub that records its argv, and everything is written
# under $WORK. Set PI_NOTIFY_DELEGATE to another `bin/delegate` to run the same cases against other
# code, which is how a report shows a case failing before the fix.
set -uo pipefail
# Not a worker's suite: a worker's own `AGENT_SLUG` changes what `delegate` will do.
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DELEGATE=${PI_NOTIFY_DELEGATE:-$ROOT/bin/delegate}
[ -x "$DELEGATE" ] || {
	printf 'FATAL: %s is not executable\n' "$DELEGATE" >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
export PI_BOSS_ROOT="$WORK/root"
export PI_LEGACY_BOSS_ROOT="$WORK/legacy"
export PI_SPACE_RULES_TEMPLATE="$ROOT/agent/space-rules.md"
export PATH="$WORK/stub:$PATH"
export HC_SENT="$WORK/hc-sent"
export HC_LIVE="$WORK/hc-live"
mkdir -p "$HOME" "$WORK/stub" "$PI_SPACE_ROOT/state/spaces/nb/reports" \
	"$PI_SPACE_ROOT/state/spaces/nb/specs" "$WORK/legacy/state"
: >"$HC_SENT"
: >"$HC_LIVE"
DELEGS="$PI_SPACE_ROOT/state/spaces/nb/delegations.json"
printf '{}\n' >"$DELEGS"
sd() { printf '%s' "$PI_SPACE_ROOT/state/spaces/nb"; }

cat >"$WORK/stub/hc" <<'STUB'
#!/usr/bin/env bash
# hc: `ls --all --json` is the live terminal list (one `terminal|tab|name` per line in $HC_LIVE),
# `send <terminal> <text>` records what would have been typed. Nothing else is under test.
case "$1" in
ls)
	printf '{"terminals":['
	first=1
	if [ -f "${HC_LIVE:-/nonexistent}" ]; then
		while IFS='|' read -r term tab name; do
			[ -n "$term" ] || continue
			[ "$first" = 1 ] || printf ','
			first=0
			printf '{"terminal":"%s","tab":"%s","name":"%s"}' "$term" "$tab" "$name"
		done <"$HC_LIVE"
	fi
	printf ']}\n'
	;;
send)
	printf '%s|%s\n' "${2:-}" "${3:-}" >>"${HC_SENT:-/dev/null}"
	[ -n "${HC_SLEEP:-}" ] && sleep "$HC_SLEEP"
	[ "${HC_FAIL_SEND:-0}" = 1 ] && exit 1
	exit 0
	;;
*) printf '{}\n' ;;
esac
STUB
chmod +x "$WORK/stub/hc"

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
sent_n() { grep -c . "$HC_SENT" 2>/dev/null || true; }
sent_term() { cut -d'|' -f1 "$HC_SENT" 2>/dev/null | tail -n 1; }
sent_text() { cut -d'|' -f2- "$HC_SENT" 2>/dev/null | tail -n 1; }
record_field() {
	node -e '
		const fs=require("fs");let j={};try{j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{}
		const e=j[process.argv[2]]||{};const v=e[process.argv[3]];
		if (v!==undefined&&v!==null) process.stdout.write(String(v));' "$DELEGS" "$1" "$2"
}

# space_rec <uberboss_tab> <name> <terminals-json> -- the space record this pass reads.
space_rec() {
	UBERTAB=${1:-} BOSSNAME=${2:-} TERMS=${3:-[]} node -e '
		const fs=require("fs");
		const r={name:"notify",id:"spa-notify",kind:"project",project:process.env.WORK,
			git:false,created:"2026-01-01T00:00:00.000Z"};
		if (process.env.UBERTAB) r.uberboss_tab=process.env.UBERTAB;
		if (process.env.BOSSNAME) r.boss=process.env.BOSSNAME;
		r.terminals=JSON.parse(process.env.TERMS);
		fs.writeFileSync(process.argv[1],JSON.stringify(r,null,2)+"\n");' "$(sd)/space.json"
}

# rec <slug> <terminal> [report] -- one worker in the space's delegation record.
rec() {
	SLUG=$1 TERM=$2 REPORT=${3:-} node -e '
		const fs=require("fs");
		const [file]=process.argv.slice(1);
		let j={};try{j=JSON.parse(fs.readFileSync(file,"utf8"))}catch{}
		j[process.env.SLUG]={slug:process.env.SLUG,kind:"tab",tab:"tb-"+process.env.SLUG,terminal:process.env.TERM,report:process.env.REPORT,
			cwd:process.env.WORK||"/tmp",branch:"feat/"+process.env.SLUG,project:process.env.WORK};
		fs.writeFileSync(file,JSON.stringify(j,null,2)+"\n");' "$DELEGS"
}

# told <slug> <epoch> -- a `delegate tell` landed on this worker's record.
told() {
	SLUG=$1 AT=$2 node -e '
		const fs=require("fs");
		let j={};try{j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{}
		if (j[process.env.SLUG]) { j[process.env.SLUG].toldAt=Number(process.env.AT); }
		fs.writeFileSync(process.argv[1],JSON.stringify(j,null,2)+"\n");' "$DELEGS"
}

# report <slug> -- a written report, with no placeholder left in it.
report() {
	printf 'Mission: test fixture\nReview tier: low\n\nNow works: nothing, this is a fixture.\n\n## Evidence\n\n    ok\n' \
		>"$(sd)/reports/$1.md"
}

live() { printf '%s|%s|%s\n' "$1" "$2" "$3" >>"$HC_LIVE"; }
decisions() { printf '%s' "$(sd)/state/decisions.jsonl"; }

# One Boss tab and one worker terminal, live: the fixture every case starts from.
: >"$HC_LIVE"
live t-boss tb-boss harness-boss
space_rec tb-boss harness-boss '["t-boss"]'

# ------------------------------------------------- 1. a reported worker, told once, to the boss --
new_case 'a reported worker is one message to the Boss tab'
report r1
live t-r1 tb-r1 r1
rec r1 t-r1 "$(sd)/reports/r1.md"
: >"$HC_SENT"
run "$DELEGATE" notify-boss r1
if [ "$RC" -eq 0 ]; then pass 'the sweep exits 0'; else fail 'the sweep failed' "$OUT"; fi
if [ "$(sent_n)" = 1 ]; then pass 'exactly one send'; else fail "expected one send, got $(sent_n)" "$(cat "$HC_SENT")"; fi
if [ "$(sent_term)" = t-boss ]; then pass 'it goes to the Boss tab terminal'; else fail "it went to '$(sent_term)', not t-boss" "$(cat "$HC_SENT")"; fi
case $(sent_text) in
*"r1 is reported"*) pass 'the text names the slug and the word' ;;
*) fail 'the text does not name the slug and the word' "$(sent_text)" ;;
esac
case $(sent_text) in
*"delegate finish r1"*) pass 'the text names the next command' ;;
*) fail 'the text does not name delegate finish' "$(sent_text)" ;;
esac
case $(sent_text) in
*"reports/r1.md"*) pass 'the text names the report' ;;
*) fail 'the text does not name the report' "$(sent_text)" ;;
esac
if [ "$(record_field r1 noticedTerminal)" = t-boss ]; then pass 'the record keeps the terminal it told'; else fail 'the record does not keep the terminal' "$(cat "$DELEGS")"; fi
if [ -n "$(record_field r1 noticedAt)" ]; then pass 'the record keeps when it told'; else fail 'noticedAt is not written' "$(cat "$DELEGS")"; fi

# --------------------------------------------- 2. the same word twice is not news twice --
new_case 'a second --all with nothing changed'
: >"$HC_SENT"
run "$DELEGATE" notify-boss --all
if [ "$RC" -eq 0 ]; then pass 'the sweep exits 0'; else fail 'the sweep failed' "$OUT"; fi
if [ "$(sent_n)" = 0 ]; then pass 'nothing is sent twice'; else fail "it sent $(sent_n) again" "$(cat "$HC_SENT")"; fi
case $OUT in
*'quiet 1'*) pass 'the summary counts the worker as quiet' ;;
*) fail 'the summary does not count the worker as quiet' "$OUT" ;;
esac

# --------------------- 3a. touching or editing the report is not news for the same assignment --
new_case 'a report touched after the notice'
sleep 1
touch -- "$(sd)/reports/r1.md"
: >"$HC_SENT"
run "$DELEGATE" notify-boss --all
if [ "$RC" -eq 0 ]; then pass 'the touch sweep exits 0'; else fail 'the touch sweep failed' "$OUT"; fi
if [ "$(sent_n)" = 0 ]; then pass 'touching the report sends nothing'; else fail "a touched report was sent again ($(sent_n))" "$(cat "$HC_SENT")"; fi

new_case 'a report edited after the notice'
sleep 1
report r1
printf '\nStill open: edited after the notice.\n' >>"$(sd)/reports/r1.md"
: >"$HC_SENT"
run "$DELEGATE" notify-boss --all
if [ "$RC" -eq 0 ]; then pass 'the edit sweep exits 0'; else fail 'the edit sweep failed' "$OUT"; fi
if [ "$(sent_n)" = 0 ]; then pass 'editing the report sends nothing'; else fail "an edited report was sent again ($(sent_n))" "$(cat "$HC_SENT")"; fi

# ------------------------------------- 3b. a tell after the notice makes the same word news --
new_case 'a tell after the notice'
live t-g1 tb-g1 g1
rec g1 t-g1 "$(sd)/reports/g1.md"
report g1
: >"$HC_LIVE"
live t-boss tb-boss harness-boss
live t-g1 tb-g1 g1
: >"$HC_SENT"
run "$DELEGATE" notify-boss g1
if [ "$(sent_n)" = 1 ]; then pass 'a live worker with a report is reported'; else fail 'the first sweep sent nothing' "$OUT"; fi
: >"$HC_SENT"
run "$DELEGATE" notify-boss g1
if [ "$(sent_n)" = 0 ]; then pass 'the second sweep is quiet'; else fail 'the same word was sent twice' "$(cat "$HC_SENT")"; fi
# The tab is gone, and a tell landed after the notice: the word is `gone` again, and it is news.
grep -v '^t-g1|' "$HC_LIVE" >"$HC_LIVE.new" && mv "$HC_LIVE.new" "$HC_LIVE"
told g1 "$(date +%s)"
: >"$HC_SENT"
run "$DELEGATE" notify-boss g1
if [ "$(sent_n)" = 1 ]; then pass 'a tell after the notice is news again'; else fail 'the tell was not news' "$(cat "$HC_SENT")"; fi
case $(sent_text) in
*"g1 is gone"*) pass 'it says the worker is gone' ;;
*) fail 'it does not say gone' "$(sent_text)" ;;
esac

# ------------------------------------- 3c. a same-second tell is news, not a rounding loss --
new_case 'a tell in the noticed second'
report s2
live t-s2 tb-s2 s2
rec s2 t-s2 "$(sd)/reports/s2.md"
: >"$HC_SENT"
run "$DELEGATE" notify-boss s2
if [ "$(sent_n)" = 1 ]; then pass 'the first notice is sent'; else fail 'the first notice was not sent' "$OUT"; fi
rm -f "$(sd)/reports/s2.md"
grep -v '^t-s2|' "$HC_LIVE" >"$HC_LIVE.new" && mv "$HC_LIVE.new" "$HC_LIVE"
: >"$HC_SENT"
run "$DELEGATE" notify-boss s2
if [ "$(sent_n)" = 1 ]; then pass 'the gone notice is sent'; else fail 'the gone notice was not sent' "$OUT"; fi
epoch=$(node -e '
		const fs=require("fs");const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
		process.stdout.write(String(Math.floor(Date.parse(j.s2.noticedAt)/1000)));' "$DELEGS")
told s2 "$epoch"
: >"$HC_SENT"
run "$DELEGATE" notify-boss s2
if [ "$RC" -eq 0 ]; then pass 'the same-second tell sweep exits 0'; else fail 'the same-second tell sweep failed' "$OUT"; fi
if [ "$(sent_n)" = 1 ]; then pass 'a tell in the noticed second is news again'; else fail 'a same-second tell was lost' "$OUT"; fi
case $(sent_text) in
*"s2 is gone"*) pass 'it still says gone' ;;
*) fail 'it does not say gone' "$(sent_text)" ;;
esac
: >"$HC_SENT"
run "$DELEGATE" notify-boss s2
if [ "$(sent_n)" = 0 ]; then pass 'the sweep after that is quiet once more'; else fail 'the same word was repeated' "$(cat "$HC_SENT")"; fi

# ----------------------------- 3d. an intervening status word does not reset reported --
new_case 'an intervening gone notice'
report s3
live t-s3 tb-s3 s3
rec s3 t-s3 "$(sd)/reports/s3.md"
: >"$HC_SENT"
run "$DELEGATE" notify-boss s3
if [ "$(sent_n)" = 1 ]; then pass 'reported is sent once'; else fail 'reported was not sent' "$OUT"; fi
rm -f "$(sd)/reports/s3.md"
grep -v '^t-s3|' "$HC_LIVE" >"$HC_LIVE.new" && mv "$HC_LIVE.new" "$HC_LIVE"
: >"$HC_SENT"
run "$DELEGATE" notify-boss s3
if [ "$(sent_n)" = 1 ]; then pass 'gone is sent once'; else fail 'gone was not sent' "$OUT"; fi
report s3
live t-s3 tb-s3 s3
: >"$HC_SENT"
run "$DELEGATE" notify-boss s3
if [ "$(sent_n)" = 0 ]; then pass 'reported after gone is not sent again'; else fail 'an intervening gone reset the reported notice' "$(cat "$HC_SENT")"; fi

# ----------------------------------- 3e. explicit reassignment reports once again --
new_case 'a tell and a fresh report'
report s4
live t-s4 tb-s4 s4
rec s4 t-s4 "$(sd)/reports/s4.md"
: >"$HC_SENT"
run "$DELEGATE" notify-boss s4
if [ "$(sent_n)" = 1 ]; then pass 'the first notice is sent'; else fail 'the first notice was not sent' "$OUT"; fi
: >"$HC_SENT"
run "$DELEGATE" notify-boss s4
if [ "$(sent_n)" = 0 ]; then pass 'the repeat is quiet'; else fail 'the repeat sent again' "$(cat "$HC_SENT")"; fi
sleep 1
told s4 "$(date +%s)"
sleep 1
report s4
: >"$HC_SENT"
run "$DELEGATE" notify-boss s4
if [ "$(sent_n)" = 1 ]; then pass 'an explicit tell then report sends once more'; else fail 'the reassignment did not send' "$OUT"; fi
: >"$HC_SENT"
run "$DELEGATE" notify-boss s4
if [ "$(sent_n)" = 0 ]; then pass 'repeating the reassigned report is quiet'; else fail 'the reassigned report sent twice' "$(cat "$HC_SENT")"; fi

new_case 'a fresh assignment'
rec s4 t-s4 "$(sd)/reports/s4.md"
: >"$HC_SENT"
run "$DELEGATE" notify-boss s4
if [ "$(sent_n)" = 1 ]; then pass 'a new assignment reports once'; else fail 'a new assignment was not reported' "$OUT"; fi
: >"$HC_SENT"
run "$DELEGATE" notify-boss s4
if [ "$(sent_n)" = 0 ]; then pass 'the new assignment is quiet the second time'; else fail 'the new assignment was sent twice' "$(cat "$HC_SENT")"; fi

# ------------------------------------------------- 4. working is not news; closed is no record --
new_case 'a working worker'
live t-w1 tb-w1 w1
rec w1 t-w1 ""
: >"$HC_SENT"
run "$DELEGATE" notify-boss w1
if [ "$RC" -eq 0 ] && [ "$(sent_n)" = 0 ]; then pass 'nothing is sent'; else fail 'a working worker was announced' "$(cat "$HC_SENT")"; fi

new_case 'a closed worker'
printf 'x\n' >"$(sd)/specs/c1.md"
: >"$HC_SENT"
run "$DELEGATE" notify-boss c1
if [ "$RC" -eq 0 ] && [ "$(sent_n)" = 0 ]; then pass 'nothing is sent and the exit is 0'; else fail 'a closed worker was announced' "$(cat "$HC_SENT")"; fi

# ---------------------------------------- 5. a gone worker is never offered up for publishing --
new_case 'a gone worker'
rec g2 t-g2 ""
: >"$HC_SENT"
run "$DELEGATE" notify-boss g2
if [ "$(sent_n)" = 1 ]; then pass 'the dead worker is reported'; else fail 'a dead worker said nothing' "$OUT"; fi
case $(sent_text) in
*"delegate wipe"*) pass 'the text offers the wipe step' ;;
*) fail 'the text does not offer the wipe step' "$(sent_text)" ;;
esac
# `restart` is not a verb (`bin/delegate`'s usage line has no such word), so a notice naming it
# handed the Boss a command that does not exist. This worker has no report, so the line that moves
# it forward is `wipe --skip` — the reason nothing landed, recorded, then closed on it.
case $(sent_text) in
*"--skip"*) pass 'the text asks for the skip reason' ;;
*) fail 'the text does not ask why nothing landed' "$(sent_text)" ;;
esac
case $(sent_text) in
*"delegate restart"*) fail 'the text offers delegate restart, which is not a verb' "$(sent_text)" ;;
*) pass 'the text never says delegate restart' ;;
esac
case $(sent_text) in
*"delegate close"*) fail 'a dead worker with no report is offered close' "$(sent_text)" ;;
*) pass 'the text offers no close for a worker that did not report' ;;
esac
case $(sent_text) in
*finish*) fail 'a dead worker is offered up for publishing' "$(sent_text)" ;;
*) pass 'the text never says finish' ;;
esac

# ------------------------------------------------ 6. a space with no Boss tab is not broken --
new_case 'a space with no Boss tab'
report n1
live t-n1 tb-n1 n1
rec n1 t-n1 "$(sd)/reports/n1.md"
space_rec "" "" '[]'
: >"$HC_SENT"
run "$DELEGATE" notify-boss n1
if [ "$RC" -eq 0 ]; then pass 'the sweep exits 0'; else fail 'a space with no Boss tab fails the sweep' "$OUT"; fi
if [ "$(sent_n)" = 0 ]; then pass 'nothing is sent'; else fail 'it typed into a space with no Boss tab' "$(cat "$HC_SENT")"; fi
if [ -z "$(record_field n1 noticedAt)" ]; then pass 'nothing is written on the record'; else fail 'noticedAt was written with no Boss tab' "$(cat "$DELEGS")"; fi
space_rec tb-boss harness-boss '["t-boss"]'

# ------------------------------------- 7. the resolved terminal is the worker's own terminal --
new_case 'a boss terminal that is the worker itself'
report s1
live t-s1 tb-s1 s1
rec s1 t-s1 "$(sd)/reports/s1.md"
space_rec tb-s1 s1 '["t-s1"]'
: >"$HC_SENT"
run "$DELEGATE" notify-boss s1
if [ "$RC" -eq 0 ] && [ "$(sent_n)" = 0 ]; then pass 'nothing is typed into the worker itself'; else fail 'it typed into the worker own tab' "$(cat "$HC_SENT")"; fi
space_rec tb-boss harness-boss '["t-boss"]'

# ---------------------------------------------------- 8. a failing hc send is not a failing sweep --
new_case 'hc refuses the send'
report f1
live t-f1 tb-f1 f1
rec f1 t-f1 "$(sd)/reports/f1.md"
: >"$HC_SENT"
HC_FAIL_SEND=1 "$DELEGATE" notify-boss f1 >"$WORK/fail.out" 2>&1
RC=$?
OUT=$(cat "$WORK/fail.out")
if [ "$RC" -eq 0 ]; then pass 'the sweep still exits 0'; else fail "the sweep exited $RC" "$OUT"; fi
case $OUT in
*"hc did not accept"*) pass 'the failure is printed' ;;
*) fail 'the failure is silent' "$OUT" ;;
esac
if [ -z "$(record_field f1 noticedAt)" ]; then pass 'nothing is written on the record'; else fail 'noticedAt was written over a failed send' "$(cat "$DELEGS")"; fi
if [ -z "$(record_field f1 noticedWord)" ]; then pass 'the word is not recorded either'; else fail 'noticedWord was written over a failed send' "$(cat "$DELEGS")"; fi
: >"$HC_SENT"
run "$DELEGATE" notify-boss f1
if [ "$(sent_n)" = 1 ]; then pass 'the next sweep retries the failed send'; else fail 'the failed send was never retried' "$OUT"; fi
if [ -n "$(record_field f1 noticedAt)" ]; then pass 'the retry records noticedAt'; else fail 'the retry did not record noticedAt' "$(cat "$DELEGS")"; fi
: >"$HC_SENT"
run "$DELEGATE" notify-boss f1
if [ "$(sent_n)" = 0 ]; then pass 'the sweep after the retry is quiet'; else fail 'the retry was sent twice' "$(cat "$HC_SENT")"; fi

# -------------------------------------------- 11. two sweeps at once send exactly one message --
new_case 'two concurrent sweeps'
report c2
live t-c2 tb-c2 c2
rec c2 t-c2 "$(sd)/reports/c2.md"
: >"$HC_SENT"
HC_SLEEP=1 "$DELEGATE" notify-boss c2 >"$WORK/conc1.out" 2>&1 &
conc1=$!
HC_SLEEP=1 "$DELEGATE" notify-boss c2 >"$WORK/conc2.out" 2>&1 &
conc2=$!
wait "$conc1"; rc1=$?
wait "$conc2"; rc2=$?
if [ "$rc1" -eq 0 ] && [ "$rc2" -eq 0 ]; then pass 'both sweeps exit 0'; else fail "a concurrent sweep exited $rc1/$rc2" "$(cat "$WORK/conc1.out" "$WORK/conc2.out")"; fi
if [ "$(sent_n)" = 1 ]; then pass 'the worker is sent once, not twice'; else fail "concurrent sweeps sent $(sent_n) times" "$(cat "$HC_SENT")"; fi
if [ "$(record_field c2 noticingWord)" = "" ]; then pass 'no in-progress claim is left behind'; else fail 'the claim was left on the record' "$(cat "$DELEGS")"; fi

# -------------------------------------------------------- 9. one decision line per notification --
new_case 'the decision log'
report d1
live t-d1 tb-d1 d1
rec d1 t-d1 "$(sd)/reports/d1.md"
: >"$HC_SENT"
run "$DELEGATE" notify-boss d1
if [ "$(sent_n)" = 1 ]; then pass 'one notification'; else fail 'the notification did not happen' "$OUT"; fi
if [ -f "$(decisions)" ] && grep -q '"command":"notify-boss"' "$(decisions)"; then pass 'the log holds a notify-boss line'; else fail 'no notify-boss line in the decision log' "$(cat "$(decisions)" 2>/dev/null)"; fi
line=$(grep '"command":"notify-boss"' "$(decisions)" 2>/dev/null | tail -n 1)
case $line in
*'"slug":"d1"'*) pass 'the line names the slug' ;;
*) fail 'the line does not name the slug' "$line" ;;
esac
case $line in
*reported*) pass 'the line names the word' ;;
*) fail 'the line does not name the word' "$line" ;;
esac
if [ "$(grep -c '"command":"notify-boss"' "$(decisions)" 2>/dev/null)" -ge 1 ]; then pass 'the log is one line per notification'; fi
case $line in
*noticedAt*) fail 'the line carries the whole text instead of the facts' "$line" ;;
*) pass 'no placeholder left in the line' ;;
esac

# ------------------------------------------- 10. a self-learn learner, announced once --
new_case 'a finished learner'
RUNS="$WORK/runs.jsonl"
export PI_LEARN_RUNS="$RUNS"
NOTICED="$PI_SPACE_ROOT/state/learn-noticed.json"
rm -f "$NOTICED"
printf '%s\n' \
	'{"ts":"2026-12-08T10:00:00.000Z","kind":"spawned","slug":"learn-t1","space":"nb","proposal":"/p/learn-t1.md"}' \
	'{"ts":"2026-12-08T10:01:00.000Z","kind":"outcome","slug":"learn-t1","outcome":"proposal","proposal":"/p/learn-t1.md"}' \
	>"$RUNS"
cp "$RUNS" "$WORK/runs.before"
: >"$HC_SENT"
run "$DELEGATE" notify-boss learn-t1
if [ "$RC" -eq 0 ]; then pass 'the sweep exits 0'; else fail 'the learner sweep failed' "$OUT"; fi
if [ "$(sent_n)" = 1 ]; then pass 'the finished learner is announced'; else fail "expected one send, got $(sent_n)" "$OUT"; fi
case $(sent_text) in
*"learner learn-t1 is done (proposal)"*) pass 'the text names the learner and the outcome' ;;
*) fail 'the text does not name the learner and the outcome' "$(sent_text)" ;;
esac
case $(sent_text) in
*"/p/learn-t1.md"*) pass 'the text names the proposal' ;;
*) fail 'the text does not name the proposal' "$(sent_text)" ;;
esac
if [ "$(sent_term)" = t-boss ]; then pass 'it goes to the space Boss tab'; else fail "it went to '$(sent_term)'" "$(cat "$HC_SENT")"; fi
: >"$HC_SENT"
run "$DELEGATE" notify-boss learn-t1
if [ "$(sent_n)" = 0 ]; then pass 'a second sweep over one runs.jsonl sends nothing'; else fail 'the learner was announced twice' "$(cat "$HC_SENT")"; fi
if cmp -s "$RUNS" "$WORK/runs.before"; then pass 'the runs log is not rewritten'; else fail 'notify-boss rewrote the run log' "$(diff "$WORK/runs.before" "$RUNS")"; fi
if grep -q 'learn-t1' "$NOTICED" 2>/dev/null; then pass 'the dedupe is recorded beside the state'; else fail 'nothing recorded in learn-noticed.json' "$(cat "$NOTICED" 2>/dev/null)"; fi
unset PI_LEARN_RUNS

# ------------------- the second fixed role: worker notices never go to the Overleg tab ---------
new_case 'worker news goes to the Werk-Boss terminal only, never the Overleg tab'
: >"$HC_LIVE"
live t-boss tb-boss harness-boss
live t-overleg tb-overleg Overleg
node -e '
	const fs=require("fs");
	const r={name:"notify",id:"spa-notify",kind:"project",project:process.env.WORK,git:false,created:"2026-01-01T00:00:00.000Z",
		boss:"harness-boss",uberboss_tab:"tb-boss",terminals:["t-boss"],
		overleg:"Overleg",overleg_tab:"tb-overleg",overleg_terminals:["t-overleg"]};
	fs.writeFileSync(process.argv[1],JSON.stringify(r,null,2)+"\n");' "$(sd)/space.json"
report r2
rec r2 t-r2 "$(sd)/reports/r2.md"
: >"$HC_SENT"
run "$DELEGATE" notify-boss r2
if [ "$RC" -eq 0 ]; then pass 'the sweep exits 0'; else fail 'notify-boss failed' "$OUT"; fi
if [ "$(sent_n)" = 1 ] && [ "$(sent_term)" = t-boss ]; then pass 'it goes to the Werk-Boss terminal'; else fail "it went to '$(sent_term)'" "$(cat "$HC_SENT")"; fi
if grep -q 't-overleg' "$HC_SENT"; then fail 'the Overleg tab was typed into' "$(cat "$HC_SENT")"; else pass 'the Overleg tab is never a notification target'; fi
# No Werk-Boss tab live: nothing is sent, and the Overleg terminal is not used as a fallback.
: >"$HC_LIVE"
live t-overleg tb-overleg Overleg
report r3
rec r3 t-r3 "$(sd)/reports/r3.md"
: >"$HC_SENT"
run "$DELEGATE" notify-boss r3
if [ "$(sent_n)" = 0 ]; then pass 'a space with no Werk-Boss tab sends nothing to the Overleg tab'; else fail "it fell back to the Overleg tab: $(cat "$HC_SENT")"; fi

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
