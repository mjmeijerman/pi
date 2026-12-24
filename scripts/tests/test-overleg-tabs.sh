#!/usr/bin/env bash
# Tests for the two fixed tabs per space: the Werk-Boss (existing `boss` role) and the Overleg
# role (the human conversation), plus the one Chat mod tab bound to the Overleg terminal.
#
# Why these exist: a space used to have one Boss tab and one Chat tab bound to it. Now every space
# has two fixed roles — the Werk-Boss on DeepSeek Flash high that receives worker and guard
# notifications, and an Overleg tab on OpenAI Astra medium where the person talks — each with its
# own argv and its own saved session, each started and restarted independently by the guard, with
# no duplicate tab, one Chat tab per space kept on the Overleg terminal, and existing single-tab
# records migrated on their first guard pass without losing a field.
# Everything is checked in the argv a stub herdr-app saw and in the record on disk: no network, no
# desktop app, nothing written outside $WORK.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SPACE="$ROOT/bin/space"
GUARD="$ROOT/bin/guard"
WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
export PI_SPACE_RULES_TEMPLATE="$ROOT/agent/space-rules.md"
export PI_LEGACY_BOSS_ROOT="$WORK/legacy"
export PI_SESSIONS_DIR="$WORK/sessions"
mkdir -p "$HOME" "$PI_SPACE_ROOT" "$WORK/stub" "$WORK/legacy/state" "$WORK/sessions"
PATH="$WORK/stub:$PATH"
export PATH
export HERDR_LOG="$WORK/herdr.log"
export HERDR_SPACES="$WORK/spaces.json"
export HC_LOG="$WORK/hc.log"
export HC_SEND="$WORK/hc-send"
export HC_STATE_FILE="$WORK/hc-state.json"
export PI_HERDR_RESUME_DIR="$WORK/resume"
export PI_GUARD_RESUME_SCRIPT="$WORK/stub/herdr-resume.mjs"
export PI_GUARD_FILL_WAIT_MS=400
mkdir -p "$PI_HERDR_RESUME_DIR"
printf '#!/usr/bin/env node\nprocess.exit(0);\n' >"$WORK/stub/herdr-resume.mjs"

# herdr-app: `ls` answers $HERDR_SPACES; `space.new` answers one space and Boss tab; `tab.new`
# answers ids derived from the tab name (`tb-Overleg` / `t-Overleg`), so every assertion reads
# which role tab and which terminal a call touched. Every `do` argv is kept in $HERDR_LOG.
cat >"$WORK/stub/herdr-app" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
"ls "*) if [ -f "${HERDR_SPACES:-/nonexistent}" ]; then cat "$HERDR_SPACES"; else printf '{"spaces":[]}\n'; fi ;;
"do space.new")
	printf '%s\n' "$*" >>"$HERDR_LOG"
	printf '{"space":"s-new","tab":"tb-Boss","pane":"p-Boss","terminal":"t-Boss"}\n'
	;;
"do tab.new")
	printf '%s\n' "$*" >>"$HERDR_LOG"
	name=""; space=""
	shift 2
	while [ "$#" -gt 0 ]; do
		case $1 in
		--name) name=${2:-}; shift 2 ;;
		--space) space=${2:-}; shift 2 ;;
		*) shift ;;
		esac
	done
	printf '{"space":"%s","tab":"tb-%s","pane":"p-%s","terminal":"t-%s"}\n' "$space" "$name" "$name" "$name"
	;;
"do "*) printf '%s\n' "$*" >>"$HERDR_LOG"; printf '{}\n' ;;
*) printf '{}\n' ;;
esac
STUB

# hc: `get <terminal> --json` answers from $HC_STATE_FILE (terminal -> pi|shell), `send` records
# the line and, with HC_SEND_STARTS=1, the terminal becomes a live pi the way a filled shell does.
cat >"$WORK/stub/hc" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$HC_LOG"
case "$1" in
get)
	kind=$(node -e 'const fs=require("fs");let j={};try{j=JSON.parse(fs.readFileSync(process.env.HC_STATE_FILE,"utf8"))}catch{};process.stdout.write(String(j[process.argv[1]]||""))' "$2")
	case $kind in
	pi) printf '{"address":"%s","state":"live","argv":["node.exe","C:/pi/cli.js"],"foreground":{"argv":["node.exe","C:/pi/cli.js"],"pid":1},"status":{"app":"pi","state":"idle"}}\n' "$2" ;;
	shell) printf '{"address":"%s","state":"live","argv":["/bin/bash"],"foreground":{"argv":["/bin/bash"],"pid":1}}\n' "$2" ;;
	*) printf '{}\n' ;;
	esac
	;;
send)
	printf '%s|%s\n' "$2" "$3" >>"$HC_SEND"
	if [ "${HC_SEND_STARTS:-0}" = 1 ]; then
		node -e 'const fs=require("fs");const f=process.env.HC_STATE_FILE;let j={};try{j=JSON.parse(fs.readFileSync(f,"utf8"))}catch{};j[process.argv[1]]="pi";fs.writeFileSync(f,JSON.stringify(j))' "$2"
	fi
	exit 0
	;;
*) printf '{}\n' ;;
esac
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
clear_log() { : >"$HERDR_LOG"; : >"$HC_LOG"; : >"$HC_SEND"; }
spaces() { printf '%s\n' "$1" >"$HERDR_SPACES"; }
hc_state() { printf '%s\n' "$1" >"$HC_STATE_FILE"; }
field() { # <record> <expr on j>
	EXPR="$2" node -e '
		const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
		const v = new Function("j", "return (" + process.env.EXPR + ")")(j);
		process.stdout.write(String(v === undefined || v === null ? "" : v));
	' "$1"
}
# make_record <slug> <name> <project> <id> [json-extra] — a single-tab record, the way one from
# before the Overleg role looks: only the Boss fields and the Boss entry in `tabs`.
make_record() {
	node -e '
		const fs = require("fs"), [dir, name, project, id] = process.argv.slice(1);
		let extra = {};
		try { extra = JSON.parse(process.argv[5] || "{}"); } catch {}
		fs.mkdirSync(dir + "/reports", { recursive: true });
		const rec = {
			name, id, project, git: false, remote: "", created: "2026-01-01T00:00:00.000Z", kind: "project",
			boss: "Boss",
			boss_argv: ["/root/bin/pi-bare", "--provider", "deepseek", "--model", "deepseek-flash", "--thinking", "high"],
			uberboss_tab: "tb-Boss",
			terminals: ["t-Boss"],
			tabs: [{ name: "Boss", folder: project, argv: [] }],
		};
		fs.writeFileSync(dir + "/space.json", JSON.stringify(Object.assign(rec, extra), null, 2) + "\n");
	' "$(sd "$1")" "$2" "$3" "$4" "${5:-{}}"
}
# make_session <file-name> <project> <mtime-epoch> — a session file whose header cwd is <project>.
make_session() {
	node -e '
		const fs = require("fs"), path = require("path"), [dir, file, project, at] = process.argv.slice(1);
		const enc = "--" + String(project).replace(/^[/\\]*/, "").replace(/[/\\:]/g, "-") + "--";
		fs.mkdirSync(path.join(dir, enc), { recursive: true });
		const p = path.join(dir, enc, file);
		fs.writeFileSync(p, JSON.stringify({ type: "session", version: 3, id: file, timestamp: "2026-01-01T00:00:00.000Z", cwd: project }) + "\n");
		fs.utimesSync(p, Number(at), Number(at));
		process.stdout.write(p);
	' "$PI_SESSIONS_DIR" "$1" "$2" "$3"
}

PROJ="$WORK/proj"
mkdir -p "$PROJ"
printf 'x\n' >"$PROJ/a.txt"

# ---------------------------------------- a new space gets both fixed role tabs ---------------
new_case 'a new space gets the Werk-Boss tab, the Overleg tab and one Chat tab on Overleg'
clear_log
run "$SPACE" new --name demo --project "$PROJ"
if [ "$RC" -eq 0 ]; then pass 'the space is made'; else fail 'space new failed' "$OUT"; fi
if grep -qF 'do space.new --name demo --folder ' "$HERDR_LOG" && grep -qF -- '"--provider","deepseek","--model","deepseek-flash","--thinking","high"' "$HERDR_LOG"; then
	pass 'the Werk-Boss tab stays DeepSeek Flash high'
else
	fail 'the Werk-Boss tab is not the DeepSeek Flash high default' "$(herdr)"
fi
if grep -qF 'do tab.new --name Overleg --space s-new ' "$HERDR_LOG" && grep -qF -- '"--provider","openai","--model","gpt-6.3-astra","--thinking","medium"' "$HERDR_LOG"; then
	pass 'the Overleg tab opens on OpenAI Astra medium'
else
	fail 'no Overleg tab on the OpenAI Astra medium default' "$(herdr)"
fi
if grep -qF '"--session"' "$HERDR_LOG" && grep -qF 'overleg.jsonl' "$HERDR_LOG"; then
	pass 'the Overleg tab opens on its own named session'
else
	fail 'the Overleg tab carries no own session' "$(herdr)"
fi
if grep -qF 'do tab.new --name Chat --space s-new --mod chat --props {"terminal":"t-Overleg"} --focus false' "$HERDR_LOG"; then
	pass 'the one Chat tab is bound to the Overleg terminal'
else
	fail 'the Chat tab is not bound to the Overleg terminal' "$(herdr)"
fi
if [ "$(field "$(record demo)" 'j.overleg')" = Overleg ] && [ "$(field "$(record demo)" 'j.overleg_tab')" = tb-Overleg ] \
	&& [ "$(field "$(record demo)" 'j.overleg_session')" = "$PI_SESSIONS_DIR/--$(printf '%s' "$PROJ" | sed 's#^/##; s#[/:]#-#g')--/overleg.jsonl" ]; then
	pass 'the record keeps the Overleg name, tab id and saved session'
else
	fail 'the record does not carry the Overleg role' "$(cat "$(record demo)")"
fi
if [ "$(field "$(record demo)" 'JSON.stringify(j.tabs.map((t) => t.name))')" = '["Boss","Overleg"]' ]; then
	pass 'both fixed role tabs are recorded in tabs[]'
else
	fail 'the record tabs do not list both roles' "$(cat "$(record demo)")"
fi
if [ "$(field "$(record demo)" 'j.chat_terminal')" = t-Overleg ]; then
	pass 'chat_terminal follows the Overleg terminal'
else
	fail 'chat_terminal is not the Overleg terminal' "$(cat "$(record demo)")"
fi

# ------------------------------------------- an existing single-tab record is migrated ---------
new_case 'a single-tab record gains the Overleg role on its first guard pass, and every old field stays'
make_record old old "$PROJ" s-old
BOSS_SESS=$(make_session 2026-03-01T00-00-00Z_boss.jsonl "$PROJ" 1772323200)
spaces '{"spaces":[{"id":"s-old","name":"old","tabs":[{"id":"tb-Boss","name":"Boss","terminals":[{"terminal":"t-Boss"}]}]}]}'
hc_state '{"t-Boss":"pi"}'
clear_log
run "$GUARD" --once --space old
if [ "$RC" -eq 0 ]; then pass 'the pass exits 0'; else fail 'the pass failed' "$OUT"; fi
if printf '%s\n' "$OUT" | grep -qF 'migrated to two tabs'; then pass 'one line says the space was migrated'; else fail 'the migration is not said out loud' "$OUT"; fi
if [ "$(field "$(record old)" 'j.overleg')" = Overleg ] && [ "$(field "$(record old)" 'j.overleg_session')" = "$PI_SESSIONS_DIR/--$(printf '%s' "$PROJ" | sed 's#^/##; s#[/:]#-#g')--/overleg.jsonl" ]; then
	pass 'the record gains the Overleg role and its own saved session'
else
	fail 'the record was not migrated' "$(cat "$(record old)")"
fi
if printf '%s\n' "$(field "$(record old)" 'JSON.stringify(j.overleg_argv)')" | grep -qF '"gpt-6.3-astra","--thinking","medium"'; then
	pass 'the migrated Overleg argv defaults to OpenAI Astra medium'
else
	fail 'the migrated Overleg argv has no Astra default' "$(cat "$(record old)")"
fi
if [ "$(field "$(record old)" 'j.boss')" = Boss ] && [ "$(field "$(record old)" 'j.uberboss_tab')" = tb-Boss ] \
	&& [ "$(field "$(record old)" 'JSON.stringify(j.terminals)')" = '["t-Boss"]' ] \
	&& [ "$(field "$(record old)" 'j.boss_session')" = "$BOSS_SESS" ]; then
	pass 'every old Boss field is kept, and the Boss session is recorded so it survives the second tab'
else
	fail 'the migration rewrote a Boss field' "$(cat "$(record old)")"
fi
if [ "$(field "$(record old)" 'JSON.stringify(j.tabs.map((t) => t.name))')" = '["Boss","Overleg"]' ]; then
	pass 'the record tabs list both fixed roles'
else
	fail 'tabs[] lacks a role after the migration' "$(cat "$(record old)")"
fi
if grep -qF 'do tab.new --name Overleg --space s-old ' "$HERDR_LOG" && ! grep -qF 'do tab.new --name Boss ' "$HERDR_LOG"; then
	pass 'the guard opens only the missing Overleg tab'
else
	fail 'the guard opened the wrong tabs' "$(herdr)"
fi
if grep -qF 'overleg.jsonl' "$HERDR_LOG" && ! grep -F 'do tab.new --name Overleg' "$HERDR_LOG" | grep -qF "$BOSS_SESS"; then
	pass 'the Overleg tab never resumes the Werk-Boss conversation'
else
	fail 'the Overleg tab borrowed the Boss session' "$(herdr)"
fi
if grep -qF 'do tab.new --name Chat --space s-old --mod chat --props {"terminal":"t-Overleg"}' "$HERDR_LOG"; then
	pass 'the migrated space gets its one Chat tab on the Overleg terminal'
else
	fail 'no Chat tab on the Overleg terminal after migration' "$(herdr)"
fi
clear_log
run "$GUARD" --once --space old
if [ -s "$HERDR_LOG" ]; then fail 'the second pass opened something: a duplicate tab' "$(herdr)"; else pass 'a second pass opens no duplicate role tab'; fi
if printf '%s\n' "$OUT" | grep -qF 'migrated to two tabs'; then fail 'the migration line repeats on the next pass' "$OUT"; else pass 'the migration is said once'; fi

# ------------------------------------ independent restart: the Overleg tab is gone -------------
new_case 'a missing Overleg tab comes back while the running Werk-Boss is left alone'
make_record ind1 ind1 "$PROJ" s-ind1
make_session 2026-03-02T00-00-00Z_boss.jsonl "$PROJ" 1772409600 >/dev/null
# Migrate the record once, then present a snapshot where only the Boss tab is live.
spaces '{"spaces":[{"id":"s-ind1","name":"ind1","tabs":[{"id":"tb-Boss","name":"Boss","terminals":[{"terminal":"t-Boss"}]}]}]}'
hc_state '{"t-Boss":"pi"}'
clear_log
run "$GUARD" --once --space ind1
# The claim the opening pass wrote expires with time; stand the record where a later pass finds it.
node -e '
	const fs = require("fs");
	const f = process.argv[1];
	const j = JSON.parse(fs.readFileSync(f, "utf8"));
	j.overleg_claim = { tab: "tb-Overleg", terminal: "t-Overleg", at: "2020-01-01T00:00:00.000Z" };
	fs.writeFileSync(f, JSON.stringify(j, null, 2) + "\n");
' "$(record ind1)"
clear_log
spaces '{"spaces":[{"id":"s-ind1","name":"ind1","tabs":[{"id":"tb-Boss","name":"Boss","terminals":[{"terminal":"t-Boss"}]},{"id":"tb-Chat","name":"Chat","mod":"chat","props":{"terminal":"t-Overleg"}}]}]}'
run "$GUARD" --once --space ind1
if [ "$RC" -eq 0 ]; then pass 'the pass exits 0'; else fail 'the pass failed' "$OUT"; fi
if grep -qF 'do tab.new --name Overleg --space s-ind1 ' "$HERDR_LOG" && ! grep -qF 'do tab.new --name Boss ' "$HERDR_LOG"; then
	pass 'only the dead Overleg tab is recreated'
else
	fail 'the running Werk-Boss was reopened or the Overleg tab was not' "$(herdr)"
fi
if grep -F 'do tab.new --name Overleg' "$HERDR_LOG" | grep -qF '"--provider","openai","--model","gpt-6.3-astra"'; then
	pass 'the recreated Overleg tab carries its own OpenAI Astra argv'
else
	fail 'the recreated Overleg tab lost its argv' "$(herdr)"
fi
if grep -F 'do tab.new --name Overleg' "$HERDR_LOG" | grep -qF 'overleg.jsonl'; then
	pass 'it resumes its own saved Overleg session'
else
	fail 'the recreated Overleg tab carries no saved session' "$(herdr)"
fi

# ------------------------------------ independent restart: the Werk-Boss tab is gone -----------
new_case 'a missing Werk-Boss tab comes back while the running Overleg tab is left alone'
make_record ind2 ind2 "$PROJ" s-ind2
make_session 2026-03-03T00-00-00Z_boss.jsonl "$PROJ" 1772496000 >/dev/null
spaces '{"spaces":[{"id":"s-ind2","name":"ind2","tabs":[{"id":"tb-Overleg","name":"Overleg","terminals":[{"terminal":"t-Overleg"}]},{"id":"tb-Chat","name":"Chat","mod":"chat","props":{"terminal":"t-Overleg"}}]}]}'
hc_state '{"t-Overleg":"pi"}'
clear_log
run "$GUARD" --once --space ind2
if [ "$RC" -eq 0 ]; then pass 'the pass exits 0'; else fail 'the pass failed' "$OUT"; fi
if grep -qF 'do tab.new --name Boss --space s-ind2 ' "$HERDR_LOG" && ! grep -qF 'do tab.new --name Overleg ' "$HERDR_LOG"; then
	pass 'only the dead Werk-Boss tab is recreated'
else
	fail 'the running Overleg tab was reopened or the Werk-Boss was not' "$(herdr)"
fi
if grep -F 'do tab.new --name Boss' "$HERDR_LOG" | grep -qF '"--provider","deepseek","--model","deepseek-flash","--thinking","high"'; then
	pass 'the recreated Werk-Boss tab stays on DeepSeek Flash high'
else
	fail 'the recreated Werk-Boss tab lost its DeepSeek argv' "$(herdr)"
fi
if ! grep -qF 'do tab.new --name Chat ' "$HERDR_LOG"; then
	pass 'the Chat tab on the live Overleg terminal is not duplicated'
else
	fail 'a second Chat tab was opened for a live Overleg terminal' "$(herdr)"
fi

# ------------------------------------------- both gone: both come back, each on its own argv --
new_case 'both role tabs gone: both come back with their own argv and their own session'
make_record both both "$PROJ" s-both
make_session 2026-03-04T00-00-00Z_boss.jsonl "$PROJ" 1772582400 >/dev/null
spaces '{"spaces":[{"id":"s-both","name":"both","tabs":[{"id":"tb-other","name":"other"}]}]}'
hc_state '{"t-other":"pi"}'
clear_log
run "$GUARD" --once --space both
if [ "$RC" -eq 0 ]; then pass 'the pass exits 0'; else fail 'the pass failed' "$OUT"; fi
if grep -qF 'do tab.new --name Boss --space s-both ' "$HERDR_LOG" && grep -qF 'do tab.new --name Overleg --space s-both ' "$HERDR_LOG"; then
	pass 'both role tabs are recreated'
else
	fail 'one of the two fixed tabs did not come back' "$(herdr)"
fi
if grep -qF '"--provider","deepseek","--model","deepseek-flash"' "$HERDR_LOG" && grep -qF '"--provider","openai","--model","gpt-6.3-astra"' "$HERDR_LOG"; then
	pass 'the two tabs come back on their own models'
else
	fail 'the recreated tabs do not carry their own models' "$(herdr)"
fi
if [ "$(grep -F 'do tab.new --name Overleg' "$HERDR_LOG" | grep -c -- '--session')" -eq 1 ] && grep -F 'do tab.new --name Overleg' "$HERDR_LOG" | grep -qF 'overleg.jsonl'; then
	pass 'the Overleg tab resumes its own saved session'
else
	fail 'the Overleg tab has no single own session' "$(herdr)"
fi
if [ "$(grep -F 'do tab.new --name Boss' "$HERDR_LOG" | grep -c -- '--session')" -eq 1 ] && grep -F 'do tab.new --name Boss' "$HERDR_LOG" | grep -qF '2026-03-04T00-00-00Z_boss.jsonl'; then
	pass 'the Werk-Boss resumes the Boss conversation, exactly one session arg'
else
	fail 'the Werk-Boss lost its own session' "$(herdr)"
fi

# ------------------------------------------- one Chat per space, re-bound to Overleg -----------
new_case 'a Chat tab still bound to the Werk-Boss terminal is re-bound to the Overleg terminal'
make_record chatb chatb "$PROJ" s-chatb
spaces '{"spaces":[{"id":"s-chatb","name":"chatb","tabs":[{"id":"tb-Boss","name":"Boss","terminals":[{"terminal":"t-Boss"}]},{"id":"tb-oldchat","name":"Chat","mod":"chat","props":{"terminal":"t-Boss"}}]}]}'
hc_state '{"t-Boss":"pi"}'
clear_log
run "$GUARD" --once --space chatb
if [ "$RC" -eq 0 ]; then pass 'the pass exits 0'; else fail 'the pass failed' "$OUT"; fi
if grep -qF 'do tab.close --id tb-oldchat' "$HERDR_LOG"; then
	pass 'the stale Chat tab bound to the Werk-Boss terminal is closed'
else
	fail 'the stale Chat tab was left beside the new one' "$(herdr)" "$OUT"
fi
if [ "$(grep -cF 'do tab.new --name Chat ' "$HERDR_LOG")" -eq 1 ] && grep -qF 'do tab.new --name Chat --space s-chatb --mod chat --props {"terminal":"t-Overleg"}' "$HERDR_LOG"; then
	pass 'exactly one Chat tab is opened, bound to the Overleg terminal'
else
	fail 'the Chat tab was not bound to the Overleg terminal' "$(herdr)" "$OUT"
fi

# ------------------------------------------- an empty Overleg shell is filled in place ----------
new_case 'an empty Overleg shell is filled with its own argv, and the running Werk-Boss is not typed into'
make_record fill fill "$PROJ" s-fill
spaces '{"spaces":[{"id":"s-fill","name":"fill","tabs":[{"id":"tb-Boss","name":"Boss","terminals":[{"terminal":"t-Boss"}]},{"id":"tb-Overleg","name":"Overleg","terminals":[{"terminal":"t-Overleg"}]}]}]}'
hc_state '{"t-Boss":"pi","t-Overleg":"shell"}'
export HC_SEND_STARTS=1
clear_log
run "$GUARD" --once --space fill
unset HC_SEND_STARTS
if [ "$RC" -eq 0 ]; then pass 'the pass exits 0'; else fail 'the pass failed' "$OUT"; fi
if [ "$(grep -c '^t-Overleg|' "$HC_SEND" 2>/dev/null || true)" -eq 1 ] && ! grep -q '^t-Boss|' "$HC_SEND" 2>/dev/null; then
	pass 'exactly one line is typed, into the Overleg shell only'
else
	fail 'the fill typed into the wrong terminal' "$(cat "$HC_SEND" 2>/dev/null)" "$OUT"
fi
SEND_LINE=$(grep '^t-Overleg|' "$HC_SEND" 2>/dev/null | head -n 1)
if printf '%s' "$SEND_LINE" | grep -qF -- '--provider openai --model gpt-6.3-astra' && printf '%s' "$SEND_LINE" | grep -qF 'overleg.jsonl'; then
	pass 'the line is the Overleg own argv and session'
else
	fail 'the Overleg fill line is not its own argv' "$SEND_LINE"
fi
if ! grep -qF 'do tab.new --name Overleg ' "$HERDR_LOG" && ! grep -qF 'do tab.new --name Boss ' "$HERDR_LOG"; then
	pass 'the shell is filled in place, no second role tab is opened'
else
	fail 'a second role tab was opened beside the shell' "$(herdr)"
fi

# ------------------------------------------- record and env hooks --------------------------------
new_case 'the Overleg default is an env hook and the record argv wins over it'
make_record hook hook "$PROJ" s-hook
spaces '{"spaces":[{"id":"s-hook","name":"hook","tabs":[{"id":"tb-Boss","name":"Boss","terminals":[{"terminal":"t-Boss"}]}]}]}'
hc_state '{"t-Boss":"pi"}'
clear_log
OUT=$(PI_GUARD_OVERLEG_THINKING=low timeout 60 "$GUARD" --once --space hook 2>&1)
RC=$?
if grep -F 'do tab.new --name Overleg' "$HERDR_LOG" | grep -qF '"--thinking","low"'; then
	pass 'PI_GUARD_OVERLEG_THINKING reaches the migrated Overleg argv'
else
	fail 'the env hook did not reach the Overleg argv' "$(herdr)"
fi
# A record that carries its own Overleg argv is kept as given.
rm -rf -- "$(sd hook2)"
node -e '
	const fs = require("fs"), path = require("path");
	const dir = process.argv[1] + "/state/spaces/hook2";
	fs.mkdirSync(dir + "/reports", { recursive: true });
	fs.writeFileSync(path.join(dir, "space.json"), JSON.stringify({
		name: "hook2", id: "s-hook2", project: process.env.PROJ, git: false, remote: "",
		created: "2026-01-01T00:00:00.000Z", boss: "Boss", uberboss_tab: "tb-Boss", terminals: ["t-Boss"],
		overleg: "Overleg", overleg_argv: ["/root/bin/pi-bare", "--provider", "openai", "--model", "gpt-6.3-astra-kept", "--thinking", "high", "--session", "/tmp/own-overleg.jsonl"],
		overleg_session: "/tmp/own-overleg.jsonl", overleg_tab: "tb-Overleg", overleg_terminals: ["t-Overleg"],
		tabs: [{ name: "Boss", folder: process.env.PROJ, argv: [] }, { name: "Overleg", folder: process.env.PROJ, argv: [] }],
	}, null, 2) + "\n");
' "$PI_SPACE_ROOT"
spaces '{"spaces":[{"id":"s-hook2","name":"hook2","tabs":[{"id":"tb-Boss","name":"Boss","terminals":[{"terminal":"t-Boss"}]},{"id":"tb-Overleg","name":"Overleg","terminals":[{"terminal":"t-Overleg"}]}]}]}'
hc_state '{"t-Boss":"pi","t-Overleg":"pi"}'
clear_log
run "$GUARD" --once --space hook2
if [ "$RC" -eq 0 ]; then pass 'the pass exits 0'; else fail 'the pass failed' "$OUT"; fi
if [ -s "$HERDR_LOG" ]; then fail 'a record with both live role tabs had something opened' "$(herdr)"; else pass 'both live role tabs are left alone'; fi

# ------------------------------------------- an old Chat tab on an app without mod props --------
new_case 'a snapshot without mod props re-binds the record old Chat tab from the Werk-Boss to Overleg'
make_record rebind rebind "$PROJ" s-rebind '{"overleg":"Overleg","chat_terminal":"t-Boss"}'
spaces '{"spaces":[{"id":"s-rebind","name":"rebind","tabs":[{"id":"tb-Boss","name":"Boss","terminals":[{"terminal":"t-Boss"}]},{"id":"tb-Overleg","name":"Overleg","terminals":[{"terminal":"t-Overleg"}]},{"id":"tb-oldchat","name":"Chat"}]}]}'
hc_state '{"t-Boss":"pi","t-Overleg":"pi"}'
clear_log
run "$GUARD" --once --space rebind
if [ "$RC" -eq 0 ]; then pass 'the pass exits 0'; else fail 'the pass failed' "$OUT"; fi
if grep -qF 'do tab.close --id tb-oldchat' "$HERDR_LOG"; then
	pass 'the old Chat tab bound to the Werk-Boss is closed'
else
	fail 'the old Chat tab was left beside the new one' "$(herdr)" "$OUT"
fi
if [ "$(grep -cF 'do tab.new --name Chat ' "$HERDR_LOG")" -eq 1 ] && grep -qF 'do tab.new --name Chat --space s-rebind --mod chat --props {"terminal":"t-Overleg"} --focus false' "$HERDR_LOG"; then
	pass 'exactly one Chat tab is opened with props terminal=Overleg and --focus false'
else
	fail 'the Chat tab was not opened on the Overleg terminal' "$(herdr)" "$OUT"
fi
if [ "$(field "$(record rebind)" 'j.chat_terminal')" = t-Overleg ]; then
	pass 'chat_terminal is updated to the Overleg terminal'
else
	fail 'chat_terminal still names the Werk-Boss' "$(cat "$(record rebind)")"
fi
if ! grep -qF 'do tab.new --name Overleg ' "$HERDR_LOG" && ! grep -qF 'do tab.new --name Boss ' "$HERDR_LOG"; then
	pass 'the live role tabs are left alone'
else
	fail 'a role tab was opened beside the live ones' "$(herdr)"
fi
clear_log
run "$GUARD" --once --space rebind
if [ "$RC" -eq 0 ]; then pass 'the second pass exits 0'; else fail 'the second pass failed' "$OUT"; fi
if [ -s "$HERDR_LOG" ]; then
	fail 'the second pass touched herdr after the re-bind' "$(herdr)" "$OUT"
else
	pass 'the second pass does nothing'
fi

printf '\n== test-overleg-tabs: %d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
