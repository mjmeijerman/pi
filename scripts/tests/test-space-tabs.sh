#!/usr/bin/env bash
# Tests for a worker arriving as a tab in the space that asked for it.
#
# Why these exist: a space is one project and a worker was one space of its own. A worker that is
# now a tab is only worth the change if three things hold — `spawn` opens the tab in the space's
# id and never makes a space, `close` closes that tab and never the space (a finished worker must
# not take the boss's desk with it), and a record from before the change still closes the space it
# was started under. All three are visible in the argv the stub host records, so all three are
# checked here: no network, no real herdr-app, nothing written outside $WORK.
set -uo pipefail
# Not a worker's suite: `delegate spawn` and `delegate wait --forever` are refused for a worker
# (its own `AGENT_SLUG`), and this suite is the boss's side of both. Pinned here, beside $HOME and
# $PI_SPACE_ROOT, so a run inside a worker tab tests the same thing a CI run does.
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SPACE="$ROOT/bin/space"
DELEGATE="$ROOT/bin/delegate"
WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
export PI_BOSS_ROOT="$WORK/root"
export PI_LEGACY_BOSS_ROOT="$WORK/legacy"
export PI_SPACE_RULES_TEMPLATE="$ROOT/agent/space-rules.md"
mkdir -p "$HOME" "$PI_SPACE_ROOT/bin" "$WORK/stub" "$PI_LEGACY_BOSS_ROOT/state"
PATH="$WORK/stub:$PI_SPACE_ROOT/bin:$PATH"
export PATH
export HERDR_LOG="$WORK/herdr.log"
export GH_LOG="$WORK/gh.log"
export PF_LOG="$WORK/preflight.log"
export DELEGATE_POLL_SECONDS=0

# herdr-app: the two things that make a space or a tab answer with ids, the two closes are quiet,
# and `ls` answers whatever the case put in HERDR_SPACES (by default: nothing listed, so a close
# that herdr no longer lists is a close this side can confirm).
cat >"$WORK/stub/herdr-app" <<'STUB'
#!/usr/bin/env bash
# One line per call, whatever the arguments themselves hold: the task handed to a worker opens with
# a line of its own (which worker it is), and a log line that wraps would hide the flag a case reads.
printf '%s\n' "${*//$'\n'/ }" >>"$HERDR_LOG"
case "$1 $2" in
"do space.new") printf '{"space":"s-boss","tab":"tb-boss","pane":"p-boss","terminal":"t-boss"}\n' ;;
"do tab.new") printf '{"space":"s-boss","tab":"tb2","pane":"p2","terminal":"t2"}\n' ;;
"do space.close") printf '{}\n' ;;
"do tab.close")
	# The app's own hand, seen twice on 2026-11-26: the tab closes and an unnamed shell tab is left
	# behind in the space. HERDR_LEAVES_SKELETON models that leftover; HERDR_LEAVES_NAMED models a
	# tab that appeared with a name, which is nobody's leftover. The closed tab is dropped from the
	# listed space, because a stub that still lists it is a close this side cannot confirm.
	ID=$(printf '%s\n' "$*" | sed -nE 's/.*--id ([^ ]+).*/\1/p')
	if [ -f "${HERDR_SPACES:-/nonexistent}" ] && [ -n "$ID" ]; then
		ID="$ID" LEAVES="${HERDR_LEAVES_SKELETON:-}" NAMED="${HERDR_LEAVES_NAMED:-}" node -e '
			const fs=require("fs");const f=process.argv[1];
			let j={spaces:[]};try{j=JSON.parse(fs.readFileSync(f,"utf8"))}catch{}
			for (const s of j.spaces||[]) {
				s.tabs=(s.tabs||[]).filter((t)=>String(t.id??"")!==process.env.ID);
				if (process.env.LEAVES && !fs.existsSync(process.env.LEAVES + ".done")) {
					fs.writeFileSync(process.env.LEAVES + ".done", "1");
					s.tabs.push({id:"tb-skel",name:"2",terminals:[{id:"t-skel"}]});
				}
				if (process.env.NAMED) s.tabs.push({id:"tb-named",name:"not-mine",terminals:[{id:"t-named"}]});
			}
			fs.writeFileSync(f,JSON.stringify(j)+"\n");' "$HERDR_SPACES"
	fi
	printf '{}\n' ;;
"do tab.close") printf '{}\n' ;;
"ls "*) if [ -f "${HERDR_SPACES:-/nonexistent}" ]; then cat "$HERDR_SPACES"; else printf '{"spaces":[]}\n'; fi ;;
*) printf '{}\n' ;;
esac
STUB
# hc: the boss's terminal is always listed; the worker terminals come from $HC_TERMS, so one case
# can say "w1 is still running" and the next can say "it is gone".
cat >"$WORK/stub/hc" <<'STUB'
#!/usr/bin/env bash
case "$1" in
ls)
	printf '{"terminals":[{"id":"t-boss","state":"idle"}'
	if [ -f "${HC_TERMS:-/nonexistent}" ]; then
		while IFS= read -r t; do [ -n "$t" ] && printf ',{"id":"%s","state":"idle"}' "$t"; done <"$HC_TERMS"
	fi
	printf ']}\n'
	;;
read) printf 'escape interrupt\n' ;;
send) exit 0 ;;
*) printf '{}\n' ;;
esac
STUB
cat >"$WORK/stub/gh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GH_LOG"
printf '[]\n'
STUB
cat >"$PI_SPACE_ROOT/bin/jev" <<'STUB'
#!/usr/bin/env bash
case "$1" in
plan) printf '{"mode":"bare","route":"remote","thinking":"medium","reason":"stub jev","answered":{"mode":"bare","route":"remote","thinking":"medium"}}\n' ;;
*) printf '{}\n' ;;
esac
STUB
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >>"$PF_LOG"\nexit 0\n' >"$PI_SPACE_ROOT/bin/preflight"
printf '#!/usr/bin/env bash\nexit 0\n' >"$PI_SPACE_ROOT/bin/pi-bare"
# A non-git space publishes nothing, but `finish` still asks whether publish could run before it
# takes that branch, so the program is here and never called.
printf '#!/usr/bin/env bash\nexit 0\n' >"$PI_SPACE_ROOT/bin/publish"
# `finish` runs the programs in the tree it lives in (bin/preflight, bin/publish), never whichever
# copies PATH happens to hold, so the harness under test is a copy of that tree beside the stubs —
# the layout a real install has, where $PI_BOSS_ROOT/bin is the delegate's own bin.
# Everything `bin/delegate` sources beside itself: shell-resolve.sh (shell_mode_ok, the one place a
# host's platforms are asked) and worker-argv.sh (worker_tab_argv, the argv a tab is started with).
# A copy of the tree without them refused every spawn with "command not found".
cp "$ROOT/bin/delegate" "$ROOT/bin/space-lib.sh" "$ROOT/bin/records-lib.sh" \
	"$ROOT/bin/shell-resolve.sh" "$ROOT/bin/worker-argv.sh" "$PI_SPACE_ROOT/bin/"
DELEGATE="$PI_SPACE_ROOT/bin/delegate"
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
record() { printf '%s' "$PI_SPACE_ROOT/state/spaces/$1/space.json"; }

PROJ="$WORK/proj"
OTHER="$WORK/other"
STRAY="$WORK/stray"
for d in "$PROJ" "$OTHER" "$STRAY"; do mkdir -p "$d"; printf 'x\n' >"$d/a.txt"; done
"$SPACE" new --name demo --project "$PROJ" >/dev/null
"$SPACE" new --name other --project "$OTHER" >/dev/null
: >"$HERDR_LOG"

# ------------------------------------------------ spawn opens a tab, never a space --
new_case 'a spawn in a space opens a tab in it'
run "$DELEGATE" spawn w1 --paths a.txt --cwd "$PROJ" "write one line in a.txt"
if [ "$RC" -eq 0 ]; then pass 'the spawn succeeds'; else fail 'the spawn failed' "$OUT"; fi
TABLINE=$(grep -F 'do tab.new' "$HERDR_LOG" | head -n 1)
if [ -n "$TABLINE" ]; then pass 'tab.new is what opens the worker'; else fail 'tab.new was never called' "$(cat "$HERDR_LOG")"; fi
case $TABLINE in
*"--space s-boss"*) pass 'it names the space by its herdr id' ;;
*) fail 'tab.new does not name the space id' "$TABLINE" ;;
esac
case $TABLINE in
*"--focus false"*) pass 'it does not take the person off what they were reading' ;;
*) fail 'tab.new would show the new tab' "$TABLINE" ;;
esac
case $TABLINE in
*"--name w1"*) pass 'the tab is named after the worker' ;;
*) fail 'the tab is not named after the worker' "$TABLINE" ;;
esac
# The Boss's new OpenAI default is the Boss's alone: a worker still runs its own model from
# agent/settings.json (deepseek-flash) with its own --thinking level and never a --model flag.
case $TABLINE in
*"--model"*) fail 'the Boss model flag leaked into the worker argv' "$TABLINE" ;;
*) pass 'the worker argv carries no --model flag' ;;
esac
case $TABLINE in
*"--thinking"*) pass 'the worker keeps its own --thinking level' ;;
*) fail 'the worker argv lost its --thinking level' "$TABLINE" ;;
esac
# The Boss's OpenAI model is the Boss's alone: neither the spawn nor the restart argv names a
# --model, so a worker keeps the deepseek-flash default from its own settings and jev's level.
if grep -qF -- '--model' "$DELEGATE"; then
	fail 'bin/delegate names a --model, so workers would no longer take their own settings model' "$(grep -n -- '--model' "$DELEGATE" | head -5)"
else
	pass 'delegate spawn and restart still pass no --model: workers stay on deepseek-flash'
fi
if grep -qF 'do space.new' "$HERDR_LOG"; then
	fail 'spawn still makes a space of its own' "$(cat "$HERDR_LOG")"
else
	pass 'spawn never calls space.new'
fi
if grep -q '"kind": "tab"' "$(sd demo)/delegations.json"; then pass 'the record says the worker is a tab'; else fail 'the record does not say tab' "$(cat "$(sd demo)/delegations.json" 2>/dev/null)"; fi
if grep -q '"space": "s-boss"' "$(sd demo)/delegations.json"; then pass 'the record keeps the space it sits in'; else fail 'the record lost the space' "$(cat "$(sd demo)/delegations.json")"; fi

new_case 'list prints the space and the tab'
run "$DELEGATE" list
if printf '%s\n' "$OUT" | grep -q '^w1 .*s-boss/tb2'; then pass 'the row carries the tab, and the space it is in'; else fail 'the row hides which tab the worker is' "$OUT"; fi

# ------------------------------------------- a space at its worker limit spawns nothing --
# The limit is the space's own number (`worker_limit = max_open_prs`, three by default), so this is
# asked at a limit of one: the second worker is refused before a tab exists.
new_case 'a space at its worker limit refuses a second spawn, before any tab'
run "$SPACE" policy demo --max-open-prs 1
printf 't2\n' >"$WORK/terms"
HC_TERMS="$WORK/terms"; export HC_TERMS
: >"$HERDR_LOG"
run "$DELEGATE" spawn w2 --paths a.txt --space demo --cwd "$PROJ" "write two lines in a.txt"
if [ "$RC" -ne 0 ]; then pass 'the second spawn is refused'; else fail 'two workers were allowed in a space that allows one' "$OUT"; fi
case $OUT in
*"has 1 live worker(s): w1"*) pass 'the refusal names the live worker' ;;
*) fail 'the refusal does not name the live worker' "$OUT" ;;
esac
run "$SPACE" policy demo --max-open-prs 3
if grep -qF 'do tab.new' "$HERDR_LOG"; then fail 'a tab was opened for a refused spawn' "$(cat "$HERDR_LOG")"; else pass 'no tab was opened'; fi
printf '' >"$WORK/terms"

# ------------------------------------------- --space against another space's folder --
new_case '--space that contradicts the folder is refused, naming both'
: >"$HERDR_LOG"
run "$DELEGATE" spawn w3 --paths a.txt --space other --cwd "$PROJ" "write three lines in a.txt"
if [ "$RC" -ne 0 ]; then pass 'it is refused'; else fail 'a worker was started in a space that does not own the folder' "$OUT"; fi
case $OUT in
*"--space other"*"--cwd $PROJ"*"belongs to space demo"*)
	pass 'the refusal names the space asked for, the folder and the space that owns it'
	;;
*) fail 'the refusal does not name both sides' "$OUT" ;;
esac
if grep -qF 'do tab.new' "$HERDR_LOG"; then fail 'a tab was opened for a refused spawn' "$(cat "$HERDR_LOG")"; else pass 'no tab was opened'; fi

# --------------------------------------------------- a record from before the id field --
new_case 'a space record with no herdr id is filled in from herdr by name'
printf '{"spaces":[{"id":"s-other","name":"other","tabs":[]}]}\n' >"$WORK/spaces.json"
HERDR_SPACES="$WORK/spaces.json"; export HERDR_SPACES
node -e '
	const fs=require("fs");const f=process.argv[1];
	const j=JSON.parse(fs.readFileSync(f,"utf8"));delete j.id;
	fs.writeFileSync(f,JSON.stringify(j,null,2)+"\n");' "$(record other)"
: >"$HERDR_LOG"
run "$DELEGATE" spawn w9 --paths a.txt --space other --cwd "$STRAY" "write nine lines in a.txt"
unset HERDR_SPACES
if [ "$RC" -eq 0 ]; then pass 'the spawn succeeds'; else fail 'the spawn failed' "$OUT"; fi
if grep -q '"id": "s-other"' "$(record other)"; then pass 'the id is written into the record'; else fail 'the record still has no id' "$(cat "$(record other)")"; fi
if grep -qF 'tab.new' "$HERDR_LOG" && grep -qF -- '--space s-other' "$HERDR_LOG"; then
	pass 'the tab was opened in the id herdr gave'
else
	fail 'the tab was not opened in the space herdr named' "$(cat "$HERDR_LOG")"
fi
if grep -q '"project"' "$(record other)"; then pass 'the rest of the record is untouched'; else fail 'the migration rewrote the record' "$(cat "$(record other)")"; fi

# ------------------------------------------------------------- close closes the tab --
report() {
	local file=$1
	cat >"$file" <<'REPORT'
Mission: the person can close a finished worker without their own space going with it

Review tier: Low

Test change: none: no test file changed

## Evidence

Command: `true`

Output (last 20 lines):

```
```

Commit: none — this project has no git; the change is in the folder
REPORT
}

new_case 'close on a tab worker closes the tab and never the space'
report "$(sd demo)/reports/w1.md"
printf 't2\n' >"$WORK/terms"
HC_TERMS="$WORK/terms"; export HC_TERMS
printf '{"spaces":[{"id":"s-boss","name":"demo","tabs":[{"id":"tb-boss"}]}]}\n' >"$WORK/spaces.json"
HERDR_SPACES="$WORK/spaces.json"; export HERDR_SPACES
: >"$HERDR_LOG"
run "$DELEGATE" finish w1
unset HERDR_SPACES
if [ "$RC" -eq 0 ]; then pass 'the worker closes'; else fail 'the close was refused' "$OUT"; fi
if grep -qF 'do tab.close --id tb2' "$HERDR_LOG"; then pass 'tab.close closed the worker tab'; else fail 'the worker tab was not closed' "$(cat "$HERDR_LOG")"; fi
if grep -qF 'do space.close' "$HERDR_LOG"; then
	fail 'space.close was called: a finished worker could take the space with it' "$(cat "$HERDR_LOG")"
else
	pass 'the space is never closed'
fi
if grep -qF '"tb-boss"' "$HERDR_LOG"; then fail 'the Boss tab was closed' "$(cat "$HERDR_LOG")"; else pass 'the Boss tab is left alone'; fi

new_case 'close leaves the space with the Boss tab and nothing else'
# The app leaves an unnamed shell tab behind when it is told to close one (measured 2026-11-26:
# name "2", argv ["/usr/bin/zsh"], once right after a `delegate finish`). The close is finished
# only when the space holds what it held minus that tab, so the leftover is closed too and the
# space lists the Boss tab and nothing else — the person never sees a tab they did not open.
run "$DELEGATE" spawn w4 --paths a.txt --cwd "$PROJ" "write four lines in a.txt"
report "$(sd demo)/reports/w4.md"
printf 't4\n' >"$WORK/terms"
HC_TERMS="$WORK/terms"; export HC_TERMS
printf '{"spaces":[{"id":"s-boss","name":"demo","tabs":[{"id":"tb-boss","name":"Boss"},{"id":"tb2","name":"w4"}]}]}\n' >"$WORK/spaces.json"
HERDR_SPACES="$WORK/spaces.json"; export HERDR_SPACES
HERDR_LEAVES_SKELETON="$WORK/skeleton"; export HERDR_LEAVES_SKELETON
: >"$HERDR_LOG"
run "$DELEGATE" finish w4
unset HERDR_SPACES HERDR_LEAVES_SKELETON
if [ "$RC" -eq 0 ]; then pass 'the worker closes'; else fail 'the close was refused' "$OUT"; fi
if grep -qF 'do tab.close --id tb2' "$HERDR_LOG"; then pass 'the worker tab is closed'; else fail 'the worker tab was not closed' "$(cat "$HERDR_LOG")"; fi
if grep -qF 'do tab.close --id tb-skel' "$HERDR_LOG"; then
	pass 'the unnamed shell tab the close left behind is closed too'
else
	fail 'the leftover shell tab was left in the space' "$(cat "$HERDR_LOG")"
fi
case $OUT in
*"closed the unnamed shell tab tb-skel"*) pass 'it says which tab it cleaned up' ;;
*) fail 'the cleanup is not said out loud' "$OUT" ;;
esac
LEFT=$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const s=(j.spaces||[]).find((x)=>x.id==="s-boss");process.stdout.write(((s&&s.tabs)||[]).map((t)=>String(t.id)).join(","));' "$WORK/spaces.json")
if [ "$LEFT" = 'tb-boss' ]; then pass 'the space lists the Boss tab and nothing else'; else fail "the space still holds another tab" "$LEFT"; fi

new_case 'a tab with a name of its own is not swept away by a close'
# The other half of the same rule: a tab that appeared while a worker closed and carries a name is
# somebody's, so it is named and left open — a sweep that closes a named tab is a sweep that eats a
# person's work.
run "$DELEGATE" spawn w5 --paths a.txt --cwd "$PROJ" "write five lines in a.txt"
report "$(sd demo)/reports/w5.md"
printf 't5\n' >"$WORK/terms"
HC_TERMS="$WORK/terms"; export HC_TERMS
printf '{"spaces":[{"id":"s-boss","name":"demo","tabs":[{"id":"tb-boss","name":"Boss"},{"id":"tb2","name":"w5"}]}]}\n' >"$WORK/spaces.json"
HERDR_SPACES="$WORK/spaces.json"; export HERDR_SPACES
HERDR_LEAVES_NAMED=1; export HERDR_LEAVES_NAMED
: >"$HERDR_LOG"
run "$DELEGATE" finish w5
unset HERDR_SPACES HERDR_LEAVES_NAMED
if [ "$RC" -eq 0 ]; then pass 'the worker still closes'; else fail 'the close was refused over a tab it does not own' "$OUT"; fi
if grep -qF 'do tab.close --id tb-named' "$HERDR_LOG"; then
	fail 'a named tab was closed by the sweep' "$(cat "$HERDR_LOG")"
else
	pass 'a named tab is never closed by the sweep'
fi
case $OUT in
*"tab tb-named (not-mine)"*) pass 'the named tab is named, with the command to close it by hand' ;;
*) fail 'the named tab is not reported' "$OUT" ;;
esac

# --------------------------------------------- a record from before workers were tabs --
new_case 'an old space-kind record still closes its space'
mkdir -p "$(sd other)/reports" "$(sd other)/specs"
printf '# Worker oldw\n\nMission: test fixture\n' >"$(sd other)/specs/oldw.md"
report "$(sd other)/reports/oldw.md"
OWN=$(cd "$OTHER" && pwd)
OLDW=oldw SPEC=oldw CWD=$OWN DIR=$(sd other) node -e '
	const fs=require("fs");const file=process.argv[1];
	let j={};try{j=JSON.parse(fs.readFileSync(file,"utf8"))}catch{}
	// Written by hand, the way an older spawn wrote it: no kind, and a space of its own.
	j.oldw={slug:"oldw",space:"s-old",tab:"tbold",terminal:"t-old",cwd:process.env.CWD,mode:"bare",
		thinking:"medium",spec:process.env.DIR+"/specs/oldw.md",report:process.env.DIR+"/reports/oldw.md"};
	fs.writeFileSync(file,JSON.stringify(j,null,2)+"\n");' "$(sd other)/delegations.json"
: >"$HERDR_LOG"
run "$DELEGATE" finish oldw
if [ "$RC" -eq 0 ]; then pass 'the worker closes'; else fail 'the close was refused' "$OUT"; fi
if grep -qF 'do space.close --id s-old' "$HERDR_LOG"; then pass 'space.close closed the space it owned'; else fail 'its space was not closed' "$(cat "$HERDR_LOG")"; fi
if grep -qF 'do tab.close' "$HERDR_LOG"; then
	fail 'a tab was closed for a space-kind record' "$(cat "$HERDR_LOG")"
else
	pass 'no tab is touched for a space-kind record'
fi

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
