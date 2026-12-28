#!/usr/bin/env bash
# Tests for `space ask` / `space answer` and `space rules --render`: a question between spaces
# leaves a record, and the rules file can be re-rendered instead of hand-edited.
#
# Why these exist: a bug report from another space arrived as a raw `<hc from="t1xq">` line in a
# Boss's terminal and was answered with `hc send t1xq` — a machine id, nothing on the record, and
# nothing a later reader could find. And `space-rules.md` was written on `space new` only, so a
# template change on 2026-12-06 meant editing every existing space by hand. These cases pin what
# the two verbs write, what they refuse, and that a question which was never delivered leaves no
# `open` file behind. `space rules --render` is pinned the same way: the file it writes is the
# template rendered, not something new.
#
#   1. `ask other "…"` writes an open ask in the ASKING space and sends one line to the asked
#      space's Boss terminal (never its own), printing `ask <id> → other`;
#   2. `ask nosuch "…"` → exit 1 `no such space`, no file, no send;
#   3. a space whose Boss tab is gone → exit 1 `no live Boss tab` and NO ask file left behind;
#   4. `answer <id> "…"` from the asked space finds the ask by id, flips it to `answered` with the
#      reply, and sends one line to the ASKING space's Boss terminal (the fallback for old offers);
#   4b. an ask from an Overleg terminal records source_terminal/source_tab, the answer goes exactly
#      to that terminal, and a gone source falls back to the Boss tab printing the fallback;
#   5. `answer nosuch-id "…"` → exit 1 naming the space it searched;
#   6. `ask --list` prints only open asks, newest first, and `--json` parses;
#   7. `rules --render` rewrites a stale file to exactly the template rendered, printing
#      `rendered`, and a second run prints `unchanged`;
#   8. `rules --render --dry-run` prints a `-`/`+` diff and leaves the file byte-identical, and
#      `--all` renders every record in the tree.
#
# No network, no desktop app, no pi: `hc` is a stub that records its argv, and everything is written
# under $WORK. Set PI_SPACE_ASK_SPACE to another `bin/space` to run the same cases against other
# code, which is how a report shows a case failing before the fix.
set -uo pipefail
unset AGENT_SLUG HC_TERMINAL_ID PI_SPACE_ROLE PI_CONTEXT_ROLE

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SPACE=${PI_SPACE_ASK_SPACE:-$ROOT/bin/space}
[ -x "$SPACE" ] || {
	printf 'FATAL: %s is not executable\n' "$SPACE" >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
export PI_LEGACY_BOSS_ROOT="$WORK/legacy"
export PI_SPACE_RULES_TEMPLATE="$ROOT/agent/space-rules.md"
export PATH="$WORK/stub:$PATH"
export HC_SENT="$WORK/hc-sent"
export HC_LIVE="$WORK/hc-live"
mkdir -p "$HOME" "$WORK/stub" "$WORK/legacy/state"
: >"$HC_SENT"
: >"$HC_LIVE"

SD="$PI_SPACE_ROOT/state/spaces"
mkdir -p "$SD/harness" "$SD/other" "$SD/quiet" "$SD/two" "$WORK/proj-harness" "$WORK/proj-other" "$WORK/proj-quiet" "$WORK/proj-two"

cat >"$WORK/stub/hc" <<'STUB'
#!/usr/bin/env bash
# hc: `ls --all --json` is the live terminal list (one `terminal|tab|name` per line in $HC_LIVE),
# `send <terminal> <text>` records what would have been typed.
case "$1" in
ls)
	printf '{"terminals":['
	first=1
	if [ -f "${HC_LIVE:-/nonexistent}" ]; then
		while IFS='|' read -r term tab name state extra; do
			[ -n "$term" ] || continue
			[ "$first" = 1 ] || printf ','
			first=0
			printf '{"terminal":"%s","tab":"%s","name":"%s"' "$term" "$tab" "$name"
			[ -z "${state:-}" ] || printf ',"state":"%s"' "$state"
			[ -z "${extra:-}" ] || printf ',%s' "$extra"
			printf '}'
		done <"$HC_LIVE"
	fi
	printf ']}\n'
	;;
get)
	if [ "${HC_NO_RECEIPT:-0}" = 1 ]; then printf '{}\n'; else printf '{"state":"live","status":{"app":"pi","state":"working"},"turn":1}\n'; fi
	;;
read)
	if [ "${HC_NO_RECEIPT:-0}" != 1 ] && [ -f "${HC_SENT:-/nonexistent}" ]; then
		tail -n 1 "$HC_SENT" | cut -d'|' -f2-
	fi
	;;
send)
	printf '%s|%s\n' "${2:-}" "${3:-}" >>"${HC_SENT:-/dev/null}"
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
# run <space-dir> <slug-as-this-space> <args…> -- one invocation, OUT and RC kept.
# The working directory is the space's project, so the slug also comes from the record: the case
# that sets PI_SPACE_SLUG is the one testing that answer, the rest read the folder.
run() {
	local proj=$1 self=$2
	shift 2
	OUT=$(cd "$proj" && PI_SPACE_SLUG="$self" "$SPACE" "$@" 2>&1)
	RC=$?
}
sent_n() { grep -c . "$HC_SENT" 2>/dev/null || true; }
sent_term() { cut -d'|' -f1 "$HC_SENT" 2>/dev/null | tail -n 1; }
sent_text() { cut -d'|' -f2- "$HC_SENT" 2>/dev/null | tail -n 1; }

# space_rec <slug> <project> <uberboss_tab> <remembered-terminals-json>
space_rec() {
	local slug=$1 project=$2 tab=$3 terms=$4
	SLUG=$slug PROJECT=$project UBERTAB=$tab TERMS=$terms node -e '
		const fs = require("fs");
		const r = {
			name: process.env.SLUG, id: "spa-" + process.env.SLUG, kind: "project",
			project: process.env.PROJECT, git: false, created: "2026-01-01T00:00:00.000Z",
			boss: "Boss", boss_argv: [], uberboss_tab: process.env.UBERTAB,
			terminals: JSON.parse(process.env.TERMS),
		};
		fs.writeFileSync(process.argv[1], JSON.stringify(r, null, 2) + "\n");
	' "$SD/$slug/space.json"
}

live() { printf '%s|%s|%s|%s|%s\n' "$1" "$2" "$3" "${4:-}" "${5:-}" >>"$HC_LIVE"; }

# asks_of <slug> -- every ask file in that space, one path per line.
asks_of() { ls -1 "$SD/$1/asks"/*.json 2>/dev/null || true; }

# ask_field <path> <field> -- a field of one ask record (replies.0.reply works too).
ask_field() {
	FILE=$1 FIELD=$2 node -e '
		const fs = require("fs");
		let j = {};
		try { j = JSON.parse(fs.readFileSync(process.env.FILE, "utf8")); } catch {}
		const v = process.env.FIELD.split(".").reduce((a, k) => (a == null ? a : a[k]), j);
		if (v !== undefined && v !== null) process.stdout.write(String(v));
	'
}

# The fixture: three spaces, two Boss tabs live. `quiet` remembers a tab nobody lists any more.
: >"$HC_LIVE"
live t-harness tb-harness harness-boss
live t-other tb-other other-boss
space_rec harness "$WORK/proj-harness" tb-harness '["t-harness"]'
space_rec other "$WORK/proj-other" tb-other '["t-other"]'
space_rec quiet "$WORK/proj-quiet" tb-quiet '["t-quiet"]'
# The other space also has its Overleg role, for the one explicit Overleg-to-Overleg handoff.
EXTRA='{"overleg":"Overleg","overleg_tab":"tb-otherleg","overleg_terminals":["t-otherleg"]}' OTHER="$SD/other/space.json" node -e '
	const fs = require("fs");
	const file = process.env.OTHER;
	const r = JSON.parse(fs.readFileSync(file, "utf8"));
	Object.assign(r, JSON.parse(process.env.EXTRA));
	fs.writeFileSync(file, JSON.stringify(r, null, 2) + "\n");
'
live t-otherleg tb-otherleg other-overleg

# ------------------------------------------------------------------ 1. ask reaches the other boss --
new_case 'a question for another space is a record and one message'
: >"$HC_SENT"
run "$WORK/proj-harness" harness ask other 'does gate x hold?'
if [ "$RC" -eq 0 ]; then pass 'ask exits 0'; else fail 'ask failed' "$OUT"; fi
ID=$(printf '%s' "$OUT" | sed -n 's/^ask \([^ ]*\) → other$/\1/p')
if [ -n "$ID" ]; then pass "it prints the id: $ID"; else fail 'it did not print `ask <id> → other`' "$OUT"; fi
case $ID in
[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) pass 'the id is YYYY-MM-DD-<6 hex>' ;;
*) fail "the id is not YYYY-MM-DD-<6 hex>: '$ID'" ;;
esac
AFILE="$SD/harness/asks/$ID.json"
if [ -f "$AFILE" ]; then pass 'the ask file is in the ASKING space'; else fail "no ask file at $AFILE" "$(asks_of harness)"; fi
if [ "$(ask_field "$AFILE" status)" = open ]; then pass 'it is open'; else fail "status is '$(ask_field "$AFILE" status)'"; fi
if [ "$(ask_field "$AFILE" from)" = harness ] && [ "$(ask_field "$AFILE" to)" = other ]; then
	pass 'it records who asked whom'
else
	fail 'from/to are not harness/other' "$(cat "$AFILE" 2>/dev/null)"
fi
if [ "$(ask_field "$AFILE" question)" = 'does gate x hold?' ]; then pass 'it records the question'; else fail 'the question is not recorded'; fi
if [ -z "$(asks_of other)" ]; then pass 'the asked space gets no file of its own'; else fail 'the asked space grew an asks/ file' "$(asks_of other)"; fi
if [ "$(sent_n)" = 1 ]; then pass 'exactly one send'; else fail "expected one send, got $(sent_n)" "$(cat "$HC_SENT")"; fi
if [ "$(sent_term)" = t-other ]; then pass 'it goes to the ASKED space Boss terminal'; else fail "it went to '$(sent_term)'"; fi
case $(sent_text) in
"ask $ID from harness: does gate x hold?") pass 'the text names the id, the asker and the question' ;;
*) fail 'the text is not `ask <id> from <space>: <question>`' "$(sent_text)" ;;
esac

# ----------------------------------------------------------- 2. no such space is refused up front --
new_case 'a question for a space that does not exist'
: >"$HC_SENT"
before=$(asks_of harness | wc -l)
run "$WORK/proj-harness" harness ask nosuch 'q'
if [ "$RC" -eq 1 ]; then pass 'it exits 1'; else fail "exit $RC, expected 1" "$OUT"; fi
case $OUT in
*'no such space: nosuch'*) pass 'it says no such space' ;;
*) fail 'the refusal does not name the space' "$OUT" ;;
esac
if [ "$(asks_of harness | wc -l)" = "$before" ]; then pass 'no ask file is written'; else fail 'an ask file was left behind' "$(asks_of harness)"; fi
if [ "$(sent_n)" = 0 ]; then pass 'nothing is sent'; else fail 'something was sent' "$(cat "$HC_SENT")"; fi

# ------------------------------------------------- 3. a boss tab that is gone is a refusal, no file --
new_case 'a space whose Boss tab is gone'
: >"$HC_SENT"
before_q=$(asks_of quiet | wc -l)
run "$WORK/proj-harness" harness ask quiet 'anyone there?'
if [ "$RC" -eq 1 ]; then pass 'it exits 1'; else fail "exit $RC, expected 1" "$OUT"; fi
case $OUT in
*'has no live Boss tab'*) pass 'it says the question is not delivered' ;;
*) fail 'the refusal does not say there is no live Boss tab' "$OUT" ;;
esac
if [ "$(asks_of quiet | wc -l)" = "$before_q" ]; then pass 'no ask file is left behind'; else fail 'an ask file sits open that was never delivered' "$(asks_of quiet)"; fi
if [ -n "$(asks_of harness)" ]; then pass 'the first ask is still the one that was made' ; fi
if [ "$(sent_n)" = 0 ]; then pass 'nothing is sent'; else fail 'something was sent' "$(cat "$HC_SENT")"; fi

# ------------------------- 3b. one live + one finished Boss: only the live gets the one delivery --
space_rec two "$WORK/proj-two" tb-two '["t-two"]'
new_case 'one live Boss plus one finished terminal: only the live terminal gets the ask'
: >"$HC_SENT"
live t-two-dead tb-two two-boss finished '"exit_code":1'
live t-two-live tb-two two-boss ""
run "$WORK/proj-harness" harness ask two 'deliver to live?'
if [ "$RC" -eq 0 ]; then pass 'ask exits 0'; else fail "ask failed" "$OUT"; fi
if [ "$(sent_n)" = 1 ] && [ "$(sent_term)" = t-two-live ]; then
	pass 'one delivery to the live terminal only'
else
	fail "send='$(cat "$HC_SENT")'"
fi
TWOID=$(printf '%s' "$OUT" | sed -n 's/^ask \([^ ]*\) → two$/\1/p')
rm -f -- "$SD/harness/asks/$TWOID.json"

# ----------------------------------------------------------------------- 4. the answer goes back --
new_case 'the asked space answers, and the reply reaches the asker Boss'
: >"$HC_SENT"
run "$WORK/proj-other" other answer "$ID" 'it does'
if [ "$RC" -eq 0 ]; then pass 'answer exits 0'; else fail 'answer failed' "$OUT"; fi
if [ "$(ask_field "$AFILE" status)" = answered ]; then pass 'the ask is answered'; else fail "status is '$(ask_field "$AFILE" status)'"; fi
if [ "$(ask_field "$AFILE" replies.0.reply)" = 'it does' ]; then pass 'the reply is on the record'; else fail 'the reply is not on the record' "$(cat "$AFILE")"; fi
if [ "$(sent_n)" = 1 ]; then pass 'exactly one send'; else fail "expected one send, got $(sent_n)" "$(cat "$HC_SENT")"; fi
if [ "$(sent_term)" = t-harness ]; then pass 'it goes to the ASKING space Boss terminal'; else fail "it went to '$(sent_term)'"; fi
if [ "$(sent_text)" = "answer $ID: it does" ]; then pass 'the text names the id and the reply'; else fail 'the text is not `answer <id>: <reply>`' "$(sent_text)"; fi
case $OUT in
*fallback*) pass 'old record with no source prints the Boss fallback' ;;
*) fail 'old record did not print the fallback' "$OUT" ;;
esac

# ------------------------------------------ 4b. the ask's own terminal is the answer's address --
new_case 'an ask from an Overleg terminal records its source terminal and tab'
: >"$HC_SENT"
live t-overleg tb-overleg harness-overleg
HC_TERMINAL_ID=t-overleg run "$WORK/proj-harness" harness ask other 'from overleg?'
if [ "$RC" -eq 0 ]; then pass 'ask exits 0'; else fail 'ask failed' "$OUT"; fi
ID2=$(printf '%s' "$OUT" | sed -n 's/^ask \([^ ]*\) → other$/\1/p')
AFILE2="$SD/harness/asks/$ID2.json"
if [ "$(ask_field "$AFILE2" source_terminal)" = t-overleg ]; then pass 'it records source_terminal'; else fail "source_terminal is '$(ask_field "$AFILE2" source_terminal)'" "$(cat "$AFILE2" 2>/dev/null)"; fi
if [ "$(ask_field "$AFILE2" source_tab)" = tb-overleg ]; then pass 'it records source_tab'; else fail "source_tab is '$(ask_field "$AFILE2" source_tab)'"; fi

new_case 'the answer goes exactly to the recorded source terminal, not the Boss'
: >"$HC_SENT"
run "$WORK/proj-other" other answer "$ID2" 'source answer'
if [ "$RC" -eq 0 ]; then pass 'answer exits 0'; else fail 'answer failed' "$OUT"; fi
if [ "$(sent_n)" = 1 ]; then pass 'exactly one send'; else fail "expected one send, got $(sent_n)" "$(cat "$HC_SENT")"; fi
if [ "$(sent_term)" = t-overleg ]; then pass 'it goes to the source terminal'; else fail "it went to '$(sent_term)'"; fi
if [ "$(sent_text)" = "answer $ID2: source answer" ]; then pass 'the source gets the answer'; else fail 'the answer text is wrong' "$(sent_text)"; fi
case $OUT in
*t-harness*) fail 'the message names the Boss fallback' "$OUT" ;;
*) pass 'no Boss delivery when the source is live' ;;
esac

new_case 'a gone source falls back to the asking Boss tab and says so'
: >"$HC_SENT"
live t-vanish tb-vanish harness-vanish
HC_TERMINAL_ID=t-vanish run "$WORK/proj-harness" harness ask other 'will vanish?'
ID3=$(printf '%s' "$OUT" | sed -n 's/^ask \([^ ]*\) → other$/\1/p')
grep -v '^t-vanish|' "$HC_LIVE" >"$WORK/hc-live.tmp" && mv "$WORK/hc-live.tmp" "$HC_LIVE"
: >"$HC_SENT"
run "$WORK/proj-other" other answer "$ID3" 'fallback answer'
if [ "$RC" -eq 0 ]; then pass 'answer exits 0'; else fail 'answer failed' "$OUT"; fi
if [ "$(sent_n)" = 1 ]; then pass 'exactly one send'; else fail "expected one send, got $(sent_n)" "$(cat "$HC_SENT")"; fi
if [ "$(sent_term)" = t-harness ]; then pass 'it falls back to the asking Boss terminal'; else fail "it went to '$(sent_term)'"; fi
case $OUT in
*fallback*) pass 'the message prints the fallback' ;;
*) fail 'the message does not print the fallback' "$OUT" ;;
esac

# -------------------------------------------------------------- 5. an unknown id names the search --
new_case 'an answer to an id nobody asked'
run "$WORK/proj-other" other answer nosuch-id 'q'
if [ "$RC" -eq 1 ]; then pass 'it exits 1'; else fail "exit $RC, expected 1" "$OUT"; fi
case $OUT in
*'no such ask nosuch-id in space other'*) pass 'it names the id and the space it searched' ;;
*) fail 'the refusal does not name the searched space' "$OUT" ;;
esac

# ------------------------------------------- 5b. explicit Overleg-to-Overleg cross-space handoff --
new_case 'an explicit Overleg-to-Overleg ask carries kind/thread/hop to the target Overleg tab'
: >"$HC_SENT"
run "$WORK/proj-harness" harness ask other --role overleg --kind question --thread thr-9 --max-hop 2 'does this contract hold?'
if [ "$RC" -eq 0 ]; then pass 'the overleg ask exits 0'; else fail 'the overleg ask failed' "$OUT"; fi
if [ "$(sent_n)" = 1 ] && [ "$(sent_term)" = t-otherleg ]; then pass 'it goes to the target space Overleg terminal'; else fail "send='$(cat "$HC_SENT")'"; fi
case $(sent_text) in
*"kind=question"*"thread=thr-9"*"max-hop=2"*"does this contract hold?"*) pass 'the line carries kind, thread, hop and question' ;;
*) fail 'the line is missing cross-space metadata' "$(sent_text)" ;;
esac
OID=$(printf '%s' "$OUT" | sed -n 's/^ask \([^ ]*\) → other$/\1/p')
OFILE="$SD/harness/asks/$OID.json"
if [ -n "$OID" ] && [ "$(ask_field "$OFILE" role)" = overleg ] && [ "$(ask_field "$OFILE" kind)" = question ] && [ "$(ask_field "$OFILE" thread)" = thr-9 ] && [ "$(ask_field "$OFILE" max_hop)" = 2 ]; then
	pass 'the ask record keeps role/kind/thread/max-hop'
else
	fail 'the ask record does not keep the handoff metadata' "$(cat "$OFILE" 2>/dev/null)"
fi
rm -f -- "$OFILE"

new_case 'an explicit Overleg-to-Overleg ask refuses bad metadata and a non-Overleg caller'
for _args in \
	'--role overleg --thread thr-9 --max-hop 2' \
	'--role overleg --kind question --max-hop 2' \
	'--role overleg --kind question --thread thr-9' \
	'--role overleg --kind question --thread thr-9 --max-hop 0' \
	'--role overleg --kind question --thread thr-9 --max-hop 9'; do
	: >"$HC_SENT"
	before=$(asks_of harness | wc -l)
	# shellcheck disable=SC2086
	run "$WORK/proj-harness" harness ask other $_args 'never sent'
	if [ "$RC" -ne 0 ] && [ "$(sent_n)" = 0 ] && [ "$(asks_of harness | wc -l)" = "$before" ]; then
		pass "refused with no file and no send: $_args"
	else
		fail "not refused cleanly: $_args (rc=$RC sends=$(sent_n))" "$OUT"
	fi
done
: >"$HC_SENT"
OUT=$(cd "$WORK/proj-harness" && PI_SPACE_SLUG=harness PI_CONTEXT_ROLE=boss "$SPACE" ask other --role overleg --kind question --thread thr-9 --max-hop 2 'wrong caller' 2>&1)
RC=$?
if [ "$RC" -ne 0 ] && [ "$(sent_n)" = 0 ]; then pass 'a non-Overleg caller is refused with no send'; else fail "non-overleg caller rc=$RC sends=$(sent_n)" "$OUT"; fi

new_case 'an Overleg-to-Overleg ask whose delivery receipt is unverified fails and leaves no open file'
: >"$HC_SENT"
before=$(asks_of harness | wc -l)
OUT=$(cd "$WORK/proj-harness" && PI_SPACE_SLUG=harness HC_NO_RECEIPT=1 "$SPACE" ask other --role overleg --kind question --thread thr-9 --max-hop 2 'no receipt' 2>&1)
RC=$?
if [ "$RC" -ne 0 ]; then pass 'it exits non-zero'; else fail 'unverified receipt exited 0' "$OUT"; fi
case $OUT in
*receipt*|*confirmed*) pass 'the refusal names the unverified receipt' ;;
*) fail 'the refusal does not name the receipt' "$OUT" ;;
esac
if [ "$(asks_of harness | wc -l)" = "$before" ]; then pass 'no open ask file is left behind'; else fail 'an open ask file was left behind' "$(asks_of harness)"; fi

# ------------------------------------------------------------------------------- 6. the open list --
new_case 'ask --list shows the open asks, newest first'
OLD="$SD/harness/asks/2026-01-01-aaaaaa.json"
NEW="$SD/harness/asks/2026-01-02-bbbbbb.json"
DONE="$SD/harness/asks/2026-01-03-cccccc.json"
mkask() {
	F=$1 ID=$2 TS=$3 FROM=$4 TO=$5 Q=$6 STATUS=$7 node -e '
		const fs = require("fs");
		fs.writeFileSync(process.env.F, JSON.stringify({
			id: process.env.ID, ts: process.env.TS, from: process.env.FROM, to: process.env.TO,
			question: process.env.Q, status: process.env.STATUS, replies: [],
		}, null, 2) + "\n");
	'
}
mkask "$OLD" 2026-01-01-aaaaaa 2026-01-01T00:00:00Z harness other 'older question' open
mkask "$NEW" 2026-01-02-bbbbbb 2026-01-02T00:00:00Z harness other 'newer question' open
mkask "$DONE" 2026-01-03-cccccc 2026-01-03T00:00:00Z harness other 'answered question' answered
run "$WORK/proj-harness" harness ask --list
if [ "$RC" -eq 0 ]; then pass 'list exits 0'; else fail 'list failed' "$OUT"; fi
FIRST=$(printf '%s\n' "$OUT" | head -n 1)
LAST=$(printf '%s\n' "$OUT" | tail -n 1)
case $FIRST in
2026-01-02-bbbbbb*) pass 'the newest open ask is first' ;;
*) fail "the first row is not the newest open ask: $FIRST" "$OUT" ;;
esac
case $LAST in
2026-01-01-aaaaaa*) pass 'the oldest open ask is last' ;;
*) fail "the last row is not the oldest open ask: $LAST" "$OUT" ;;
esac
case $OUT in
*2026-01-03-cccccc*) fail 'the answered ask is listed' "$OUT" ;;
*) pass 'the answered ask is not listed' ;;
esac
if grep -qE '^2026-01-02-bbbbbb	harness	[0-9]+[smhd]	newer question$' <<<"$OUT"; then
	pass 'a row is id<TAB>from<TAB>age<TAB>question'
else
	fail 'a row is not id<TAB>from<TAB>age<TAB>question' "$OUT"
fi
run "$WORK/proj-harness" harness ask --list --json
if printf '%s' "$OUT" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);process.exit(Array.isArray(j)&&j.every(x=>x.status==="open")?0:1)})' 2>/dev/null; then
	pass '--json parses, and holds only open asks'
else
	fail '--json does not parse as an array of open asks' "$OUT"
fi

# ------------------------------------------------------------------------- 7. re-render the rules --
new_case 'rules --render rewrites a stale file, then says unchanged'
printf '# stale rules for {{SPACE}}\nnothing here matches the template\n' >"$SD/harness/space-rules.md"
run "$WORK/proj-harness" harness rules --render
if [ "$RC" -eq 0 ]; then pass 'render exits 0'; else fail 'render failed' "$OUT"; fi
if [ "$OUT" = 'rendered harness' ]; then pass 'it prints rendered'; else fail "it printed '$OUT'"; fi
EXPECTED="$WORK/expected-harness.md"
sed -e 's|{{SPACE}}|harness|g' -e "s|{{PROJECT}}|$WORK/proj-harness|g" "$ROOT/agent/space-rules.md" >"$EXPECTED"
if cmp -s "$EXPECTED" "$SD/harness/space-rules.md"; then
	pass 'the file is the template rendered, nothing else'
else
	fail 'the file is not the template rendered' "$(diff -u "$EXPECTED" "$SD/harness/space-rules.md" | head -n 10)"
fi
run "$WORK/proj-harness" harness rules --render
if [ "$OUT" = 'unchanged harness' ]; then pass 'a second run says unchanged'; else fail "the second run printed '$OUT'"; fi
printf '## Owner rule\nkeep this\n' >>"$SD/harness/space-rules.md"
run "$WORK/proj-harness" harness rules --render
case $OUT in
*"warning: harness: re-rendered from"*"## Owner rule"*) pass 'a section the template lacks is named before it goes' ;;
*) fail 'the section a re-render drops is not named' "$OUT" ;;
esac

# ------------------------------------------------------------------- 8. dry run, and --all --
new_case 'rules --render --dry-run diffs and writes nothing'
printf '# stale again\n' >"$SD/harness/space-rules.md"
cp "$SD/harness/space-rules.md" "$WORK/before.md"
run "$WORK/proj-harness" harness rules --render --dry-run
if [ "$RC" -eq 0 ]; then pass 'dry-run exits 0'; else fail 'dry-run failed' "$OUT"; fi
if grep -q '^-# stale again$' <<<"$OUT"; then pass 'the diff removes the stale line'; else fail 'the diff has no `-` line' "$OUT"; fi
if grep -q '^+' <<<"$OUT"; then pass 'the diff adds the rendered line'; else fail 'the diff has no `+` line' "$OUT"; fi
if cmp -s "$WORK/before.md" "$SD/harness/space-rules.md"; then pass 'the file is byte-identical'; else fail 'dry-run changed the file'; fi
new_case 'rules --render --all renders every record'
printf 'stale\n' >"$SD/other/space-rules.md"
run "$WORK/proj-harness" harness rules --render --all
if [ "$RC" -eq 0 ]; then pass '--all exits 0'; else fail '--all failed' "$OUT"; fi
if grep -qx 'rendered harness' <<<"$OUT" && grep -qx 'rendered other' <<<"$OUT" && grep -qx 'rendered quiet' <<<"$OUT"; then
	pass 'every record is rendered'
else
	fail 'not every record was rendered' "$OUT"
fi
for s in harness other quiet; do
	if grep -q '{{SPACE}}\|{{PROJECT}}' "$SD/$s/space-rules.md" 2>/dev/null; then
		fail "$s still holds a placeholder"
	fi
done
pass 'no placeholder is left in any rendered file'

printf '\n-- %d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
