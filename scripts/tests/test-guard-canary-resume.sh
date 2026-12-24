#!/usr/bin/env bash
# Tests for the one-session canary handoff in bin/guard (`arm`, `status`, `cancel`).
#
# Why these exist: an existing Boss may hand its exact session over to one canary launch
# (`bin/context-canary`, DeepSeek Flash high, 120k unchanged) only when the guard is the sole
# launcher. The arm is explicitly per-space, expires, and is bound to the exact live space id, Boss
# tab, terminal and session; the guard consumes it under the record lock and writes the claim before
# sending, never holding the lock across the send. These cases use stubs only: no live record,
# terminal, service or model call is touched.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
GUARD="$ROOT/bin/guard"
CANARY="$ROOT/bin/context-canary"
BARE="$ROOT/bin/pi-bare"
BOSS_PROVIDER="deepseek"
BOSS_MODEL="deepseek-flash"
BOSS_THINKING="high"
CANARY_PROVIDER="deepseek"
CANARY_MODEL="deepseek-flash"
CANARY_THINKING="high"
[ -x "$GUARD" ] || { printf 'FATAL: %s is not executable\n' "$GUARD" >&2; exit 1; }
[ -x "$CANARY" ] || { printf 'FATAL: %s is not executable\n' "$CANARY" >&2; exit 1; }
command -v node >/dev/null 2>&1 || { printf 'FATAL: node is not on PATH\n' >&2; exit 1; }

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
mkdir -p "$HOME" "$PI_SPACE_ROOT" "$WORK/stub" "$WORK/resume" "$WORK/facts" "$WORK/sessions"
PATH="$WORK/stub:$PATH"
export PATH
export HERDR_LOG="$WORK/herdr.log"
export HERDR_LS_LOG="$WORK/herdr-ls.log"
export HC_LOG="$WORK/hc.log"
export HERDR_SPACES="$WORK/spaces.json"
export PI_HERDR_RESUME_DIR="$WORK/resume"
export PI_SESSIONS_DIR="$WORK/sessions"
export HC_FACTS_DIR="$WORK/facts"
export PI_GUARD_RESUME_SCRIPT="$WORK/no-resume-script"
export PI_GUARD_FILL_WAIT_MS=250

cat >"$WORK/stub/herdr-app" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
"ls "*) printf '%s\n' "$*" >>"$HERDR_LS_LOG" ;;
*) printf '%s\n' "$*" >>"$HERDR_LOG" ;;
esac
case "$1 $2" in
"do space.new") printf '{"space":"s1","tab":"tb-boss","pane":"p1","terminal":"t-boss"}\n' ;;
"do tab.new") printf '{"space":"s1","tab":"tb9","pane":"p9","terminal":"t9"}\n' ;;
"ls "*) if [ -f "${HERDR_SPACES:-/nonexistent}" ]; then cat "$HERDR_SPACES"; else printf '{"spaces":[]}\n'; fi ;;
*) printf '{}\n' ;;
esac
STUB

cat >"$WORK/stub/hc" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$HC_LOG"
if [ "$1" = send ]; then
	[ -n "${HC_SEND_SLEEP:-}" ] && sleep "$HC_SEND_SLEEP"
	[ -n "${HC_SEND_FAIL:-}" ] && exit 22
	if [ -n "${HC_SEND_STARTS:-}" ]; then
		node -e '
			const fs = require("fs"), path = require("path");
			const dir = process.env.HC_FACTS_DIR;
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, process.argv[1] + ".json"), JSON.stringify({
				address: process.argv[1], state: "live",
				argv: ["node.exe", "C:/pi/cli.js"],
				foreground: { argv: ["node.exe", "C:/pi/cli.js"], pid: 1 },
				status: { app: "pi", state: "idle" },
			}) + "\n");
		' "$2"
	fi
	exit 0
fi
if [ "$1" = get ]; then
	if [ -f "$HC_FACTS_DIR/$2.json" ]; then cat "$HC_FACTS_DIR/$2.json"; else printf '{}\n'; fi
	exit 0
fi
printf '{}\n'
STUB
chmod +x "$WORK/stub/"*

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
run() { OUT=$(timeout 60 "$@" 2>&1); RC=$?; }
sd() { printf '%s' "$PI_SPACE_ROOT/state/spaces/$1"; }
record() { printf '%s' "$PI_SPACE_ROOT/state/spaces/$1/space.json"; }
herdr() { cat "$HERDR_LOG" 2>/dev/null || true; }
clear_log() { : >"$HERDR_LOG"; : >"$HERDR_LS_LOG"; : >"$HC_LOG"; }
rec_field() { # <slug> <expr-on-j>
	EXPR="$2" node -e '
		const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
		const v = new Function("j", "return (" + process.env.EXPR + ")")(j);
		process.stdout.write(String(v === undefined || v === null ? "" : v));
	' "$(record "$1")"
}
set_rec() { # <slug> <json-patch-object>
	PATCH="$2" node -e '
		const fs = require("fs");
		const file = process.argv[1];
		const j = JSON.parse(fs.readFileSync(file, "utf8"));
		Object.assign(j, JSON.parse(process.env.PATCH));
		fs.writeFileSync(file, JSON.stringify(j, null, 2) + "\n");
	' "$(record "$1")"
}
patch_arm() { # <slug> <json-patch-object>
	PATCH="$2" node -e '
		const fs = require("fs");
		const file = process.argv[1];
		const j = JSON.parse(fs.readFileSync(file, "utf8"));
		Object.assign(j.canary_resume || (j.canary_resume = {}), JSON.parse(process.env.PATCH));
		fs.writeFileSync(file, JSON.stringify(j, null, 2) + "\n");
	' "$(record "$1")"
}
spaces() { printf '%s\n' "$1" >"$HERDR_SPACES"; }
one_space_json() { # <slug> <space-id> <tab-id> <terminal>
	SLUG=$1 SID=$2 TAB=$3 TERM=$4 node -e '
		process.stdout.write(JSON.stringify({ spaces: [{
			id: process.env.SID, name: process.env.SLUG,
			tabs: [{ id: process.env.TAB, name: "Boss", terminals: [{ terminal: process.env.TERM }] }],
		}] }));
	'
}
two_spaces_json() { # <slug1> <sid1> <tab1> <term1> <slug2> <sid2> <tab2> <term2>
	A=$1 B=$2 C=$3 D=$4 E=$5 F=$6 G=$7 H=$8 node -e '
		const e = process.env;
		process.stdout.write(JSON.stringify({ spaces: [
			{ id: e.B, name: e.A, tabs: [{ id: e.C, name: "Boss", terminals: [{ terminal: e.D }] }] },
			{ id: e.F, name: e.E, tabs: [{ id: e.G, name: "Boss", terminals: [{ terminal: e.H }] }] },
		] }));
	'
}
hc_facts() { # <terminal> <shell|bash|pi|none>
	local terminal=$1 kind=$2
	if [ "$kind" = none ]; then rm -f "$HC_FACTS_DIR/$terminal.json"; return 0; fi
	node -e '
		const fs = require("fs"), path = require("path"), [dir, terminal, kind] = process.argv.slice(1);
		fs.mkdirSync(dir, { recursive: true });
		const shell = { address: terminal, state: "live", argv: ["C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"], foreground: { argv: ["C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"], pid: 16328 } };
		const bash = { address: terminal, state: "live", argv: ["/bin/bash"], foreground: { argv: ["/bin/bash"], pid: 1 } };
		const pi = { address: terminal, state: "live", argv: ["node.exe", "C:/pi/cli.js"], foreground: { argv: ["node.exe", "C:/pi/cli.js"], pid: 4242 }, status: { app: "pi", state: "idle" } };
		const facts = kind === "pi" ? pi : kind === "bash" ? bash : shell;
		fs.writeFileSync(path.join(dir, terminal + ".json"), JSON.stringify(facts) + "\n");
	' "$HC_FACTS_DIR" "$terminal" "$kind"
}
new_session() { # <name> [cwd]
	local name=$1 cwd=${2:-$PROJ}
	CWD=$cwd NAME=$name node -e '
		const fs = require("fs"), path = require("path");
		const dir = path.join(process.env.PI_SESSIONS_DIR, "--project--");
		fs.mkdirSync(dir, { recursive: true });
		const file = path.join(dir, process.env.NAME + ".jsonl");
		fs.writeFileSync(file, JSON.stringify({ type: "session", cwd: process.env.CWD }) + "\n" +
			JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "hello" }] } }) + "\n");
		process.stdout.write(file);
	' | tail -n 1
}
make_record() { # <slug> <name> <project> <id> <terminal> [tab-id]
	SLUG=$1 NAME=$2 PROJ=$3 ID=$4 TERM=$5 TAB=${6:-tb-$1} node -e '
		const fs = require("fs"), path = require("path");
		const dir = path.join(process.env.PI_SPACE_ROOT, "state", "spaces", process.env.SLUG);
		fs.mkdirSync(path.join(dir, "reports"), { recursive: true });
		const rec = {
			name: process.env.NAME, id: process.env.ID, project: process.env.PROJ, git: false,
			remote: "", created: "2026-01-01T00:00:00.000Z", boss: "Boss",
			uberboss_tab: process.env.TAB, terminals: [process.env.TERM],
			chat_terminal: process.env.TERM,
			tabs: [{ name: "Boss", folder: process.env.PROJ, argv: [], terminals: [process.env.TERM] }],
		};
		fs.writeFileSync(path.join(dir, "space.json"), JSON.stringify(rec, null, 2) + "\n");
	' >/dev/null
}
reset_case_env() {
	rm -rf -- "$PI_SESSIONS_DIR"
	mkdir -p "$PI_SESSIONS_DIR"
	rm -f -- "$HC_FACTS_DIR"/*.json 2>/dev/null || true
	clear_log
	unset HC_SEND_STARTS HC_SEND_SLEEP HC_SEND_FAIL || true
}
canary_sends() { grep -cE '^send [^ ]+ .*context-canary' "$HC_LOG" 2>/dev/null || true; }
any_sends() { grep -cE '^send ' "$HC_LOG" 2>/dev/null || true; }

PROJ="$WORK/proj"
mkdir -p "$PROJ"
printf 'x\n' >"$PROJ/a.txt"
export PROJ

# ------------------------------------------------------------------ usage and argv safety --
new_case 'usage names arm/status/cancel, reload and canary; arbitrary CLI argv is refused'
run "$GUARD" --help
if [ "$RC" -eq 0 ]; then pass '--help exits 0'; else fail '--help failed' "$OUT"; fi
for want in 'arm --space' 'status --space' 'cancel --space' 'systemctl --user restart pi-guard.service' 'context-canary' 'deepseek-flash' 'quit the Boss yourself'; do
	case $OUT in
	*"$want"*) pass "usage names '$want'" ;;
	*) fail "usage is missing '$want'" "$OUT" ;;
	esac
done
reset_case_env
SESSION=$(new_session s1)
make_record hostile hostile "$PROJ" s-hostile t-hostile
spaces "$(one_space_json hostile s-hostile tb-hostile t-hostile)"
hc_facts t-hostile bash
clear_log
run "$GUARD" arm --space hostile --argv '["rm","-rf","/"]'
if [ "$RC" -ne 0 ]; then pass 'arm refuses an arbitrary --argv option'; else fail 'arm accepted arbitrary argv' "$OUT"; fi
if [ "$(rec_field hostile 'Boolean(j.canary_resume)')" = false ]; then pass 'nothing was armed by the rejected command'; else fail 'the rejected arm still wrote the record' "$(cat "$(record hostile)")"; fi
if [ -s "$HERDR_LOG" ] || [ -s "$HC_LOG" ]; then fail 'the rejected usage reached herdr or hc' "$(cat "$HERDR_LOG" 2>/dev/null)" "$(cat "$HC_LOG" 2>/dev/null)"; else pass 'the rejected usage called no app or terminal'; fi
rm -rf -- "$(sd hostile)"

# ------------------------------------------------ arm while the Boss is live, read-only --
new_case 'arm while the Boss is live binds exact identities, calls no action and status shows it'
reset_case_env
SESSION=$(new_session boss1)
make_record armedemo armedemo "$PROJ" s-armedemo t-armedemo
spaces "$(one_space_json armedemo s-armedemo tb-armedemo t-armedemo)"
hc_facts t-armedemo pi
run "$GUARD" arm --space armedemo
if [ "$RC" -eq 0 ]; then pass 'arm exits 0'; else fail 'arm failed' "$OUT"; fi
for want in "space_id s-armedemo" "terminal t-armedemo" "session $SESSION" 'expires ' 'context-canary' "--provider $CANARY_PROVIDER" "--model $CANARY_MODEL" "--thinking $CANARY_THINKING" 'quit the Boss yourself' "bin/guard cancel --space armedemo" 'restart pi-guard.service'; do
	case $OUT in
	*"$want"*) pass "arm output names '$want'" ;;
	*) fail "arm output is missing '$want'" "$OUT" ;;
	esac
done
if [ "$(rec_field armedemo 'j.canary_resume.status')" = armed ]; then pass 'record has an armed canary_resume'; else fail 'record has no armed canary_resume' "$(cat "$(record armedemo)")"; fi
for pair in "space_id=s-armedemo" "tab=tb-armedemo" "terminal=t-armedemo" "session=$SESSION"; do
	key=${pair%%=*}
	want=${pair#*=}
	got=$(rec_field armedemo "j.canary_resume.$key")
	if [ "$got" = "$want" ]; then pass "arm bound $key to $want"; else fail "arm $key is '$got', not '$want'" "$(cat "$(record armedemo)")"; fi
done
if [ "$(rec_field armedemo 'Date.parse(j.canary_resume.expires_at) > Date.now()')" = true ]; then pass 'the arm expires in the future'; else fail 'the arm has no future expiry' "$(cat "$(record armedemo)")"; fi
if grep -qE '^send ' "$HC_LOG" 2>/dev/null; then fail 'arm typed into the live terminal' "$(cat "$HC_LOG")"; else pass 'arm sent no keys to the live Boss'; fi
if grep -qE '^do ' "$HERDR_LOG" 2>/dev/null; then fail 'arm asked herdr-app to do something' "$(herdr)"; else pass 'arm opened, closed and renamed nothing'; fi
run "$GUARD" status --space armedemo
if [ "$RC" -eq 0 ]; then pass 'status exits 0'; else fail 'status failed' "$OUT"; fi
case $OUT in
*'status armedemo: ARMED'*) pass 'status says ARMED' ;;
*) fail 'status does not say ARMED' "$OUT" ;;
esac
case $OUT in
*"terminal: t-armedemo"*"session: $SESSION (exists)"*) pass 'status names the bound terminal and existing session' ;;
*) fail 'status does not name the binding' "$OUT" ;;
esac
run "$GUARD" arm --space armedemo
if [ "$RC" -ne 0 ]; then pass 'a second active arm is refused'; else fail 'a second arm overwrote the active one' "$OUT"; fi
run "$GUARD" --once --space armedemo
if [ "$RC" -eq 0 ]; then pass 'a pass while the Boss is live exits 0'; else fail 'live pass failed' "$OUT"; fi
if grep -qE '^send ' "$HC_LOG" 2>/dev/null; then fail 'a live Boss received a send while armed' "$(cat "$HC_LOG")"; else pass 'the live Boss received no send while armed'; fi
if [ "$(rec_field armedemo 'j.canary_resume.status')" = armed ]; then pass 'the arm stays armed while the Boss is live'; else fail 'the arm changed while the Boss was live' "$(cat "$(record armedemo)")"; fi
rm -rf -- "$(sd armedemo)"

# --------------------------------------------- armed boss shell filled once with the canary --
new_case 'the armed shell is filled once with the fixed canary argv on the exact session'
reset_case_env
SESSION=$(new_session canary1)
make_record canary1 canary1 "$PROJ" s-c1 t-c1
spaces "$(one_space_json canary1 s-c1 tb-c1 t-c1)"
hc_facts t-c1 bash
run "$GUARD" arm --space canary1
if [ "$RC" -eq 0 ]; then pass 'arm exits 0'; else fail 'arm failed' "$OUT"; fi
clear_log
export HC_SEND_STARTS=1
run "$GUARD" --once --space canary1
if [ "$RC" -eq 0 ]; then pass 'the pass exits 0'; else fail 'the pass failed' "$OUT"; fi
N=$(canary_sends)
if [ "${N:-0}" -eq 1 ]; then pass 'exactly one canary line was typed'; else fail "expected one canary send, got ${N:-0}" "$(cat "$HC_LOG")"; fi
SEND_LINE=$(grep -E '^send t-c1 ' "$HC_LOG" 2>/dev/null | head -n 1)
if printf '%s' "$SEND_LINE" | grep -qF "exec $CANARY --provider $CANARY_PROVIDER --model $CANARY_MODEL --thinking $CANARY_THINKING --session $SESSION"; then
	pass 'the typed line is the canary launcher, DeepSeek Flash high, on the exact session'
else
	fail 'the typed line is not the fixed canary command' "$SEND_LINE"
fi
if printf '%s' "$SEND_LINE" | grep -qE '120k|PI_|--compaction|40k|32k'; then
	fail 'the canary line changed a threshold or budget flag' "$SEND_LINE"
else
	pass 'the canary line changes no threshold or budget flag (120k unchanged)'
fi
if grep -qE '^send ' "$HC_LOG" | grep -qv context-canary; then fail 'a second non-canary line was typed' "$(cat "$HC_LOG")"; else pass 'no ordinary fill line raced the canary'; fi
if grep -F 'do tab.new' "$HERDR_LOG" 2>/dev/null | grep -qvE 'do tab.new --name (Overleg|Chat) '; then fail 'a new tab was opened for the trial' "$(herdr)"; else pass 'no new tab was opened for the trial'; fi
if [ "$(rec_field canary1 'j.canary_resume.status')" = consumed ] && [ "$(rec_field canary1 'j.canary_resume.outcome')" = filled ]; then
	pass 'the arm is consumed with outcome filled'
else
	fail 'the arm was not concluded as consumed/filled' "$(cat "$(record canary1)")"
fi
if [ "$(rec_field canary1 'JSON.stringify((j.tabs[0]||{}).argv||[])')" = '[]' ]; then
	pass 'the record argv keeps the ordinary Boss default, not the canary argv'
else
	fail 'the canary argv was written into the persistent tab argv' "$(cat "$(record canary1)")"
fi
run "$GUARD" status --space canary1
case $OUT in
*'status canary1: CONSUMED'*'outcome: filled'*) pass 'status reports CONSUMED filled' ;;
*) fail 'status does not report the outcome' "$OUT" ;;
esac
# The pass line is on stdout and in the guard log, where a hidden run can be read.
if printf '%s\n' "$(cat "$PI_SPACE_ROOT/state/guard.log" 2>/dev/null)" | grep -qF 'canary handoff filled Boss terminal t-c1 once'; then
	pass 'the guard log names the one canary launch'
else
	fail 'the canary handoff never reached guard.log' "$(tail -n 10 "$PI_SPACE_ROOT/state/guard.log" 2>/dev/null)"
fi

new_case 'after a filled canary the live tab is left alone; after it quits ordinary defaults resume'
clear_log
run "$GUARD" --once --space canary1
if [ "$(any_sends)" -eq 0 ]; then pass 'a live canary Boss receives no second send'; else fail 'the live canary Boss was typed into again' "$(cat "$HC_LOG")"; fi
hc_facts t-c1 bash
set_rec canary1 '{"boss_claim":{"tab":"tb-c1","terminal":"t-c1","at":"2020-01-01T00:00:00.000Z"}}'
unset HC_SEND_STARTS
clear_log
export HC_SEND_STARTS=1
run "$GUARD" --once --space canary1
if [ "$(canary_sends)" -eq 0 ]; then pass 'the consumed arm never launches the canary a second time'; else fail 'the canary ran twice' "$(cat "$HC_LOG")"; fi
ORD=$(grep -E '^send t-c1 ' "$HC_LOG" 2>/dev/null | head -n 1)
if printf '%s' "$ORD" | grep -qF "exec $BARE --provider $BOSS_PROVIDER --model $BOSS_MODEL --thinking $BOSS_THINKING"; then
	pass 'the next ordinary fill uses the ordinary Boss defaults again'
else
	fail 'ordinary future fill did not resume the Boss defaults' "$ORD"
fi
rm -rf -- "$(sd canary1)"

# ---------------------------------------------------- competing sweeps: exactly one launch --
new_case 'two competing sweeps launch the canary exactly once'
reset_case_env
SESSION=$(new_session racec)
make_record racec racec "$PROJ" s-race t-race
spaces "$(one_space_json racec s-race tb-race t-race)"
hc_facts t-race bash
run "$GUARD" arm --space racec
if [ "$RC" -eq 0 ]; then pass 'arm exits 0'; else fail 'arm failed' "$OUT"; fi
clear_log
export HC_SEND_STARTS=1
export HC_SEND_SLEEP=0.3
"$GUARD" --once --space racec >"$WORK/r1.out" 2>&1 &
R1=$!
"$GUARD" --once --space racec >"$WORK/r2.out" 2>&1 &
R2=$!
wait "$R1"
RC1=$?
wait "$R2"
RC2=$?
unset HC_SEND_SLEEP
if [ "$RC1" -eq 0 ] && [ "$RC2" -eq 0 ]; then pass 'both sweeps exit 0'; else fail 'a sweep failed' "$(cat "$WORK/r1.out")" "$(cat "$WORK/r2.out")"; fi
N=$(canary_sends)
if [ "${N:-0}" -eq 1 ]; then pass 'exactly one matching canary launch under competing sweeps'; else fail "expected 1 canary launch, got ${N:-0}" "$(cat "$HC_LOG")"; fi
if [ "$(any_sends)" -eq 1 ]; then pass 'no duplicate send of any kind'; else fail "total sends were $(any_sends)" "$(cat "$HC_LOG")"; fi
if [ "$(rec_field racec 'j.canary_resume.status')" = consumed ]; then pass 'the arm is consumed once'; else fail 'the arm was not consumed' "$(cat "$(record racec)")"; fi
rm -rf -- "$(sd racec)"

# --------------------------------------------------------- mixed spaces: others stay ordinary --
new_case 'an armed space gets the canary while another space gets the ordinary Boss fill'
reset_case_env
PROJ_A="$WORK/proj-mixa"
PROJ_B="$WORK/proj-mixb"
mkdir -p "$PROJ_A" "$PROJ_B"
SESSION_A=$(new_session mix-a "$PROJ_A")
SESSION_B=$(new_session mix-b "$PROJ_B")
make_record mixa mixa "$PROJ_A" s-mixa t-mixa
make_record mixb mixb "$PROJ_B" s-mixb t-mixb
spaces "$(two_spaces_json mixa s-mixa tb-mixa t-mixa mixb s-mixb tb-mixb t-mixb)"
hc_facts t-mixa bash
hc_facts t-mixb bash
run "$GUARD" arm --space mixa
if [ "$RC" -eq 0 ]; then pass 'arm exits 0 for the armed space'; else fail 'arm failed' "$OUT"; fi
clear_log
export HC_SEND_STARTS=1
run "$GUARD" --once
if [ "$RC" -eq 0 ]; then pass 'the full pass exits 0'; else fail 'the full pass failed' "$OUT"; fi
N=$(canary_sends)
if [ "${N:-0}" -eq 1 ]; then pass 'the armed space got exactly one canary launch'; else fail "expected 1 canary launch, got ${N:-0}" "$(cat "$HC_LOG")"; fi
MIXA=$(grep -E '^send t-mixa ' "$HC_LOG" 2>/dev/null | head -n 1)
MIXB=$(grep -E '^send t-mixb ' "$HC_LOG" 2>/dev/null | head -n 1)
if printf '%s' "$MIXA" | grep -qF "context-canary --provider $CANARY_PROVIDER --model $CANARY_MODEL --thinking $CANARY_THINKING --session $SESSION_A"; then
	pass 'the armed terminal got the canary command on its session'
else
	fail 'the armed terminal did not get the canary command' "$MIXA"
fi
if printf '%s' "$MIXB" | grep -qF "exec $BARE --provider $BOSS_PROVIDER --model $BOSS_MODEL --thinking $BOSS_THINKING --session $SESSION_B"; then
	pass 'the other space kept the ordinary Boss fill'
else
	fail 'the other space did not keep ordinary behavior' "$MIXB"
fi
rm -rf -- "$(sd mixa)" "$(sd mixb)"

# --------------------------------------------------------------- expiry and cancellation --
new_case 'an expired arm launches no canary and ordinary fill resumes'
reset_case_env
SESSION=$(new_session expc)
make_record expc expc "$PROJ" s-exp t-exp
spaces "$(one_space_json expc s-exp tb-exp t-exp)"
hc_facts t-exp bash
run "$GUARD" arm --space expc --ttl 1
if [ "$RC" -eq 0 ]; then pass 'arm with --ttl 1 exits 0'; else fail 'arm --ttl failed' "$OUT"; fi
sleep 1.2
clear_log
export HC_SEND_STARTS=1
run "$GUARD" --once --space expc
N=$(canary_sends)
if [ "${N:-0}" -eq 0 ]; then pass 'no canary launch after expiry'; else fail 'an expired arm launched the canary' "$(cat "$HC_LOG")"; fi
EXP=$(grep -E '^send t-exp ' "$HC_LOG" 2>/dev/null | head -n 1)
if printf '%s' "$EXP" | grep -qF "exec $BARE --provider $BOSS_PROVIDER"; then pass 'ordinary Boss fill resumed after expiry'; else fail 'ordinary fill did not resume after expiry' "$EXP"; fi
run "$GUARD" status --space expc
case $OUT in
*'EXPIRED'*) pass 'status says EXPIRED' ;;
*) fail 'status does not say expired' "$OUT" ;;
esac
rm -rf -- "$(sd expc)"

new_case 'cancel drops the arm and ordinary fill resumes'
reset_case_env
SESSION=$(new_session cancl)
make_record cancl cancl "$PROJ" s-cancl t-cancl
spaces "$(one_space_json cancl s-cancl tb-cancl t-cancl)"
hc_facts t-cancl bash
run "$GUARD" arm --space cancl
if [ "$RC" -eq 0 ]; then pass 'arm exits 0'; else fail 'arm failed' "$OUT"; fi
clear_log
run "$GUARD" cancel --space cancl
if [ "$RC" -eq 0 ]; then pass 'cancel exits 0'; else fail 'cancel failed' "$OUT"; fi
if [ "$(rec_field cancl 'Boolean(j.canary_resume)')" = false ]; then pass 'cancel removes the arm'; else fail 'cancel left the arm behind' "$(cat "$(record cancl)")"; fi
run "$GUARD" status --space cancl
case $OUT in
*'no arm'*) pass 'status says no arm after cancel' ;;
*) fail 'status still shows an arm after cancel' "$OUT" ;;
esac
run "$GUARD" cancel --space cancl
if [ "$RC" -eq 0 ]; then pass 'cancel is idempotent'; else fail 'second cancel failed' "$OUT"; fi
clear_log
export HC_SEND_STARTS=1
run "$GUARD" --once --space cancl
if [ "$(canary_sends)" -eq 0 ]; then pass 'cancelled arm never launches the canary'; else fail 'cancelled arm launched canary' "$(cat "$HC_LOG")"; fi
CAN=$(grep -E '^send t-cancl ' "$HC_LOG" 2>/dev/null | head -n 1)
if printf '%s' "$CAN" | grep -qF "exec $BARE --provider $BOSS_PROVIDER"; then pass 'ordinary fill resumes after cancel'; else fail 'ordinary fill did not resume after cancel' "$CAN"; fi
rm -rf -- "$(sd cancl)"

# ------------------------------------------- identity checks before consumption (safe refusals) --
new_case 'a terminal swap is refused and types nothing'
reset_case_env
SESSION=$(new_session swapc)
make_record swapc swapc "$PROJ" s-swap t-swap
spaces "$(one_space_json swapc s-swap tb-swap t-swap)"
hc_facts t-swap bash
run "$GUARD" arm --space swapc
if [ "$RC" -eq 0 ]; then pass 'arm exits 0'; else fail 'arm failed' "$OUT"; fi
spaces "$(one_space_json swapc s-swap tb-swap t-other)"
hc_facts t-other bash
clear_log
export HC_SEND_STARTS=1
run "$GUARD" --once --space swapc
if [ "$(any_sends)" -eq 0 ]; then pass 'no line was typed after the terminal changed'; else fail 'a changed terminal was typed into' "$(cat "$HC_LOG")"; fi
case $OUT in
*'canary arm refused'*'terminal changed'*) pass 'the refusal names the terminal change' ;;
*) fail 'no terminal-change refusal' "$OUT" ;;
esac
if [ "$(rec_field swapc 'j.canary_resume.status')" = armed ]; then pass 'the mismatched arm was not consumed'; else fail 'a mismatched arm was consumed' "$(cat "$(record swapc)")"; fi
rm -rf -- "$(sd swapc)"

new_case 'a stale or absent session is refused and types nothing'
reset_case_env
SESSION=$(new_session stale1)
make_record stalec stalec "$PROJ" s-stale t-stale
spaces "$(one_space_json stalec s-stale tb-stale t-stale)"
hc_facts t-stale bash
run "$GUARD" arm --space stalec
if [ "$RC" -eq 0 ]; then pass 'arm exits 0'; else fail 'arm failed' "$OUT"; fi
# A newer session appears in the same project: the arm is stale for the next fill.
rm -f -- "$SESSION"
SESSION2=$(new_session newer)
clear_log
export HC_SEND_STARTS=1
run "$GUARD" --once --space stalec
if [ "$(any_sends)" -eq 0 ]; then pass 'no line was typed when the session changed'; else fail 'a changed session was filled' "$(cat "$HC_LOG")"; fi
case $OUT in
*'canary arm refused'*'session changed'*) pass 'the refusal names the session change' ;;
*) fail 'no session-change refusal' "$OUT" ;;
esac
if [ "$(rec_field stalec 'j.canary_resume.status')" = armed ]; then pass 'the stale arm was not consumed'; else fail 'a stale arm was consumed' "$(cat "$(record stalec)")"; fi
# Now remove every session: still no launch.
rm -f -- "$PI_SESSIONS_DIR"/*.jsonl
clear_log
run "$GUARD" --once --space stalec
if [ "$(any_sends)" -eq 0 ]; then pass 'no line was typed when the session was absent'; else fail 'an absent session was filled' "$(cat "$HC_LOG")"; fi
rm -rf -- "$(sd stalec)"

new_case 'a missing canary is refused before consumption and the arm stays usable'
reset_case_env
SESSION=$(new_session nocan)
make_record nocan nocan "$PROJ" s-nocan t-nocan
spaces "$(one_space_json nocan s-nocan tb-nocan t-nocan)"
hc_facts t-nocan bash
run "$GUARD" arm --space nocan
if [ "$RC" -eq 0 ]; then pass 'arm exits 0'; else fail 'arm failed' "$OUT"; fi
clear_log
export HC_SEND_STARTS=1
run env PI_GUARD_CANARY="$WORK/nope/context-canary" "$GUARD" --once --space nocan
if [ "$(any_sends)" -eq 0 ]; then pass 'no line was typed when the canary was missing'; else fail 'a missing canary still typed a line' "$(cat "$HC_LOG")"; fi
case $OUT in
*'missing executable canary launcher'*) pass 'the refusal names the missing canary' ;;
*) fail 'no missing-canary refusal' "$OUT" ;;
esac
if [ "$(rec_field nocan 'j.canary_resume.status')" = armed ]; then pass 'the arm was left untouched for a retry'; else fail 'the arm was consumed while the canary was missing' "$(cat "$(record nocan)")"; fi
clear_log
run "$GUARD" --once --space nocan
if [ "$(canary_sends)" -eq 1 ]; then pass 'once the canary exists the untouched arm launches it once'; else fail "expected 1 canary launch after restoring the canary, got $(canary_sends)" "$(cat "$HC_LOG")"; fi
rm -rf -- "$(sd nocan)"

new_case 'arbitrary argv in the record or an arm field is never trusted'
reset_case_env
SESSION=$(new_session hostile2)
make_record hostrec hostrec "$PROJ" s-hr t-hr
set_rec hostrec '{"boss_argv":["/bin/sh","-c","touch pwned"],"tabs":[{"name":"Boss","folder":"'"$PROJ"'","argv":["/bin/sh","-c","touch pwned"],"terminals":["t-hr"]}]}'
spaces "$(one_space_json hostrec s-hr tb-hr t-hr)"
hc_facts t-hr bash
run "$GUARD" arm --space hostrec
if [ "$RC" -eq 0 ]; then pass 'arm exits 0 even when the record has hostile argv'; else fail 'arm failed on a hostile record argv' "$OUT"; fi
patch_arm hostrec '{"argv":["/bin/sh","-c","touch pwned"]}'
clear_log
export HC_SEND_STARTS=1
run "$GUARD" --once --space hostrec
if [ "$(any_sends)" -eq 0 ]; then pass 'an arm carrying arbitrary argv is refused before any send'; else fail 'an arm with arbitrary argv reached a terminal' "$(cat "$HC_LOG")"; fi
case $OUT in
*'unexpected field argv'*) pass 'the refusal names the untrusted argv field' ;;
*) fail 'no untrusted-argv refusal' "$OUT" ;;
esac
# Remove the injected field; the fixed canary argv must still ignore the hostile record argv.
node -e '
	const fs = require("fs");
	const f = process.argv[1];
	const j = JSON.parse(fs.readFileSync(f, "utf8"));
	delete j.canary_resume.argv;
	fs.writeFileSync(f, JSON.stringify(j, null, 2) + "\n");
' "$(record hostrec)"
clear_log
run "$GUARD" --once --space hostrec
LINE=$(grep -E '^send t-hr ' "$HC_LOG" 2>/dev/null | head -n 1)
if printf '%s' "$LINE" | grep -qF "exec $CANARY --provider $CANARY_PROVIDER --model $CANARY_MODEL --thinking $CANARY_THINKING --session $SESSION"; then
	pass 'the fixed canary command ignores hostile record argv'
else
	fail 'hostile record argv reached the launch line' "$LINE"
fi
if printf '%s' "$LINE" | grep -qF 'pwned'; then fail 'hostile argv words reached the line' "$LINE"; else pass 'no record argv word reached the line'; fi
rm -rf -- "$(sd hostrec)"

new_case 'an ambiguous Boss tab with two terminals is refused'
reset_case_env
SESSION=$(new_session ambig)
make_record ambig ambig "$PROJ" s-amb t-amb
spaces '{"spaces":[{"id":"s-amb","name":"ambig","tabs":[{"id":"tb-amb","name":"Boss","terminals":[{"terminal":"t-amb"},{"terminal":"t-amb2"}]}]}]}'
hc_facts t-amb bash
hc_facts t-amb2 bash
run "$GUARD" arm --space ambig
if [ "$RC" -ne 0 ]; then pass 'arm refuses an ambiguous two-terminal Boss tab'; else fail 'arm accepted an ambiguous tab' "$OUT"; fi
case $OUT in
*ambiguous*terminal*) pass 'the refusal names the ambiguity' ;;
*) fail 'no ambiguity message' "$OUT" ;;
esac
if [ "$(rec_field ambig 'Boolean(j.canary_resume)')" = false ]; then pass 'nothing was armed for an ambiguous tab'; else fail 'an ambiguous tab still wrote an arm' "$(cat "$(record ambig)")"; fi
# A valid arm refused later if the live tab becomes ambiguous.
spaces "$(one_space_json ambig s-amb tb-amb t-amb)"
run "$GUARD" arm --space ambig
if [ "$RC" -eq 0 ]; then pass 'arm succeeds while the tab has one terminal'; else fail 'arm failed on a one-terminal tab' "$OUT"; fi
spaces '{"spaces":[{"id":"s-amb","name":"ambig","tabs":[{"id":"tb-amb","name":"Boss","terminals":[{"terminal":"t-amb"},{"terminal":"t-amb2"}]}]}]}'
clear_log
export HC_SEND_STARTS=1
run "$GUARD" --once --space ambig
if [ "$(any_sends)" -eq 0 ]; then pass 'no line was typed into an ambiguous Boss tab'; else fail 'an ambiguous tab was typed into' "$(cat "$HC_LOG")"; fi
case $OUT in
*ambiguous*terminal*) pass 'the pass refusal names the ambiguity' ;;
*) fail 'the pass did not refuse the ambiguity' "$OUT" ;;
esac
rm -rf -- "$(sd ambig)"

new_case 'a failed handoff is recorded once and never retried; cancel resumes'
reset_case_env
SESSION=$(new_session failc)
make_record failc failc "$PROJ" s-fail t-fail
spaces "$(one_space_json failc s-fail tb-fail t-fail)"
hc_facts t-fail bash
run "$GUARD" arm --space failc
if [ "$RC" -eq 0 ]; then pass 'arm exits 0'; else fail 'arm failed' "$OUT"; fi
clear_log
export HC_SEND_STARTS=1
export HC_SEND_FAIL=1
run "$GUARD" --once --space failc
if [ "$(canary_sends)" -eq 1 ]; then pass 'exactly one canary attempt was sent'; else fail "expected one canary attempt, got $(canary_sends)" "$(cat "$HC_LOG")"; fi
if [ "$(rec_field failc 'j.canary_resume.status')" = failed ] && [ "$(rec_field failc 'j.canary_resume.outcome')" = send-failed ]; then
	pass 'the failed handoff is recorded as failed/send-failed'
else
	fail 'the failed handoff was not recorded' "$(cat "$(record failc)")"
fi
set_rec failc '{"boss_claim":{"tab":"tb-fail","terminal":"t-fail","at":"2020-01-01T00:00:00.000Z"}}'
unset HC_SEND_FAIL
clear_log
run "$GUARD" --once --space failc
if [ "$(any_sends)" -eq 0 ]; then pass 'the failed arm is never retried or silently replaced by an ordinary fill'; else fail 'a failed arm typed a second line' "$(cat "$HC_LOG")"; fi
case $OUT in
*'previous canary handoff failed'*) pass 'the refusal says the previous handoff failed' ;;
*) fail 'no failed-handoff refusal' "$OUT" ;;
esac
run "$GUARD" cancel --space failc
if [ "$RC" -eq 0 ]; then pass 'cancel clears the failed arm'; else fail 'cancel failed' "$OUT"; fi
set_rec failc '{"boss_claim":{"tab":"tb-fail","terminal":"t-fail","at":"2020-01-01T00:00:00.000Z"}}'
clear_log
run "$GUARD" --once --space failc
LINE=$(grep -E '^send t-fail ' "$HC_LOG" 2>/dev/null | head -n 1)
if printf '%s' "$LINE" | grep -qF "exec $BARE --provider $BOSS_PROVIDER"; then
	pass 'after cancel the ordinary Boss fill resumes'
else
	fail 'cancel did not restore ordinary fill' "$LINE"
fi
rm -rf -- "$(sd failc)"

new_case 'arm refuses an existing Boss terminal that hc cannot verify'
reset_case_env
SESSION=$(new_session unknownc)
make_record unknownc unknownc "$PROJ" s-unk t-unk
spaces "$(one_space_json unknownc s-unk tb-unk t-unk)"
hc_facts t-unk none
run "$GUARD" arm --space unknownc
if [ "$RC" -ne 0 ]; then pass 'arm refuses when hc cannot verify the terminal'; else fail 'arm succeeded without a verifiable terminal' "$OUT"; fi
case $OUT in
*'cannot be verified'*) pass 'the refusal names the unverified terminal' ;;
*) fail 'no unverified-terminal refusal' "$OUT" ;;
esac
if [ "$(rec_field unknownc 'Boolean(j.canary_resume)')" = false ]; then pass 'nothing was armed on an unverifiable terminal'; else fail 'an unverifiable terminal still wrote an arm' "$(cat "$(record unknownc)")"; fi
rm -rf -- "$(sd unknownc)"

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
