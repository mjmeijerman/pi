#!/usr/bin/env bash
# Tests for the one Chat mod tab per space, bound to the Overleg terminal.
#
# Why these exist: the left column's "Chats" list opens the space's Chat mod tab, and the human
# conversation lives in the Overleg tab, so that is the terminal the Chat tab carries in its props.
# A new space must get both role tabs (Werk-Boss and Overleg) plus one Chat tab on the Overleg
# terminal; the guard must open one after it rebuilds or restores an Overleg tab, re-bind a Chat tab
# still bound to the Werk-Boss terminal from the single-tab past, and never open a second one.
# Everything is checked in the argv a stub herdr-app saw: no network, no real app, nothing
# written outside $WORK.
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
mkdir -p "$HOME" "$PI_SPACE_ROOT/bin" "$WORK/stub" "$PI_LEGACY_BOSS_ROOT/state"
PATH="$WORK/stub:$PATH"
export PATH
export HERDR_LOG="$WORK/herdr.log"
export HERDR_SPACES="$WORK/spaces.json"
export HC_LOG="$WORK/hc.log"
export HC_FACTS_FILE="$WORK/hc-facts.json"
export PI_HERDR_RESUME_DIR="$WORK/resume"
export PI_GUARD_RESUME_SCRIPT="$WORK/stub/herdr-resume.mjs"
mkdir -p "$PI_HERDR_RESUME_DIR"

cat >"$WORK/stub/herdr-resume.mjs" <<'STUB'
#!/usr/bin/env node
process.exit(0);
STUB
cat >"$WORK/stub/herdr-app" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
"ls "*) if [ -f "${HERDR_SPACES:-/nonexistent}" ]; then cat "$HERDR_SPACES"; else printf '{"spaces":[]}\n'; fi ;;
"do space.new")
	printf '%s\n' "$*" >>"$HERDR_LOG"
	printf '{"space":"s1","tab":"tb-boss","pane":"p1","terminal":"t-boss"}\n'
	;;
"do tab.new")
	printf '%s\n' "$*" >>"$HERDR_LOG"
	printf '{"space":"s1","tab":"tb-chat","pane":"p-chat","terminal":"t-chat"}\n'
	;;
"do "*) printf '%s\n' "$*" >>"$HERDR_LOG" ;;
*) printf '{}\n' ;;
esac
STUB
cat >"$WORK/stub/hc" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$HC_LOG"
if [ "$1" = send ]; then
	if [ -n "${HC_SEND_STARTS:-}" ]; then
		node -e '
			const fs = require("fs");
			fs.writeFileSync(process.env.HC_FACTS_FILE, JSON.stringify({ address: process.argv[1], state: "live", argv: ["node.exe", "C:/pi/cli.js"], foreground: { argv: ["node.exe", "C:/pi/cli.js"], pid: 1 }, status: { app: "pi", state: "idle" } }) + "\n");
		' "$2"
	fi
	exit 0
fi
if [ -f "${HC_FACTS_FILE:-/nonexistent}" ]; then cat "$HC_FACTS_FILE"; else printf '{}\n'; fi
STUB
chmod +x "$WORK/stub/"*

PASS_N=0
FAIL_N=0
CASE=""
new_case() { CASE="$1"; printf '\n== %s\n' "$CASE"; }
pass() { PASS_N=$((PASS_N + 1)); printf 'ok   %s: %s\n' "$CASE" "$1"; }
fail() {
	FAIL_N=$((FAIL_N + 1))
	printf 'FAIL %s: %s\n' "$CASE" "$1"
	shift
	[ "$#" -eq 0 ] || printf '%s\n' "$@" | sed 's/^/     /'
}
run() { OUT=$(timeout 60 "$@" 2>&1); RC=$?; }
record() { printf '%s' "$PI_SPACE_ROOT/state/spaces/$1/space.json"; }
sd() { printf '%s' "$PI_SPACE_ROOT/state/spaces/$1"; }
herdr() { cat "$HERDR_LOG" 2>/dev/null || true; }
clear_log() { : >"$HERDR_LOG"; : >"$HC_LOG"; }

PROJ="$WORK/proj"
export PROJECT="$PROJ"
mkdir -p "$PROJ"
printf 'x\n' >"$PROJ/a.txt"

# --------------------------------------------------------- a new space gets both tabs --
new_case 'a new space gets a Boss tab and a Chat mod tab beside it'
clear_log
run "$SPACE" new --name demo --project "$PROJ"
if [ "$RC" -eq 0 ]; then pass 'the space is made'; else fail 'space new failed' "$OUT"; fi
if grep -qF 'do space.new --name demo --folder ' "$HERDR_LOG"; then
	pass 'the Boss tab is opened by space.new'
else
	fail 'space.new was not called' "$(herdr)"
fi
CHAT_LINE=$(grep -F 'do tab.new --name Chat ' "$HERDR_LOG" | head -n 1)
if [ -n "$CHAT_LINE" ]; then pass 'a Chat mod tab is opened'; else fail 'no Chat tab was opened' "$(herdr)"; fi
case $CHAT_LINE in
*" --space s1 "*) pass 'the Chat tab is in the same space' ;;
*) fail 'the Chat tab does not name the new space id' "$CHAT_LINE" ;;
esac
case $CHAT_LINE in
*" --mod chat "*) pass 'it is the chat mod' ;;
*) fail 'the Chat tab is not mod chat' "$CHAT_LINE" ;;
esac
if grep -qF 'do tab.new --name Overleg --space s1 ' "$HERDR_LOG" && grep -qF '"--provider","openai","--model","gpt-6.3-astra","--thinking","medium"' "$HERDR_LOG"; then
	pass 'an Overleg tab is opened on its own argv with the OpenAI Astra default'
else
	fail 'no Overleg tab with the Overleg default was opened' "$(herdr)"
fi
case $CHAT_LINE in
*' --props {"terminal":"t-chat"} '*) pass 'its props carry the Overleg terminal' ;;
*) fail 'the Chat tab does not carry the Overleg terminal prop' "$CHAT_LINE" ;;
esac
case $CHAT_LINE in
*" --focus false"*) pass 'it never takes the keyboard' ;;
*) fail 'the Chat tab would focus' "$CHAT_LINE" ;;
esac
if node -e 'const j=require(process.argv[1]);process.exit(j.chat_terminal==="t-chat"?0:1)' "$(record demo)" 2>/dev/null; then
	pass 'the record remembers the Overleg terminal that has its Chat tab'
else
	fail 'the record does not carry chat_terminal' "$(cat "$(record demo)")"
fi

# ------------------------------------------- the guard rebuilds with a Chat tab --
new_case 'a space the guard rebuilds gets a Chat mod tab too'
clear_log
printf '{"spaces":[]}\n' >"$HERDR_SPACES"
NAME=demo2 PROJECT="$PROJ" node -e '
	const fs = require("fs"), path = require("path");
	const dir = process.argv[1] + "/state/spaces/" + process.env.NAME;
	fs.mkdirSync(dir + "/reports", { recursive: true });
	fs.writeFileSync(dir + "/space.json", JSON.stringify({
		name: process.env.NAME, id: "s-gone", project: process.env.PROJECT, git: false, remote: "",
		created: "2026-01-01T00:00:00.000Z", boss: "Boss", boss_argv: [],
		tabs: [{ name: "Boss", folder: process.env.PROJECT, argv: [] }],
	}, null, 2) + "\n");
' "$PI_SPACE_ROOT"
run "$GUARD" --once --space demo2
if [ "$RC" -eq 0 ]; then pass 'the rebuild pass exits 0'; else fail 'the rebuild pass failed' "$OUT"; fi
if grep -qF 'do tab.new --name Chat --space s1 --mod chat --props {"terminal":"t-chat"} --focus false' "$HERDR_LOG"; then
	pass 'the rebuild opens the Chat tab for the new Overleg terminal'
else
	fail 'the rebuild opened no Chat tab' "$(herdr)" "$OUT"
fi

# ------------------------------- filling an empty Boss shell adds the Chat tab once --
new_case 'filling an empty Boss shell opens one Chat tab and reuse adds no second'
mkdir -p "$(sd filled)/reports"
node -e '
	const fs = require("fs"), path = require("path");
	const dir = process.argv[1];
	fs.writeFileSync(path.join(dir, "space.json"), JSON.stringify({
		name: "filled", id: "s-filled", project: process.env.PROJECT, git: false, remote: "",
		created: "2026-01-01T00:00:00.000Z", boss: "Boss", boss_argv: [],
		uberboss_tab: "tb-filled", terminals: ["t-filled"],
		tabs: [{ name: "Boss", folder: process.env.PROJECT, argv: [], terminals: ["t-filled"] }],
	}, null, 2) + "\n");
' "$(sd filled)"
printf '{"spaces":[{"id":"s-filled","name":"filled","tabs":[{"id":"tb-filled","name":"Boss","terminals":[{"terminal":"t-filled"}]}]}]}\n' >"$HERDR_SPACES"
node -e '
	const fs = require("fs"), [file, terminal] = process.argv.slice(1);
	fs.writeFileSync(file, JSON.stringify({ address: terminal, state: "live", argv: ["/bin/bash"], foreground: { argv: ["/bin/bash"], pid: 1 } }) + "\n");
' "$HC_FACTS_FILE" t-filled
export HC_SEND_STARTS=1
clear_log
run "$GUARD" --once --space filled
if [ "$RC" -eq 0 ]; then pass 'the fill pass exits 0'; else fail 'the fill pass failed' "$OUT"; fi
if [ "$(grep -cF 'do tab.new --name Chat ' "$HERDR_LOG" 2>/dev/null || true)" -eq 1 ]; then
	pass 'the fill opened exactly one Chat tab'
else
	fail 'the fill opened the wrong number of Chat tabs' "$(herdr)" "$OUT"
fi
# The same pass again, with the same snapshot: the record knows the terminal already has its chat.
clear_log
run "$GUARD" --once --space filled
if [ "$RC" -eq 0 ]; then pass 'the second pass exits 0'; else fail 'the second pass failed' "$OUT"; fi
if grep -qF 'do tab.new --name Chat ' "$HERDR_LOG"; then
	fail 'a second Chat tab was opened for the same terminal' "$(herdr)"
else
	pass 'a repeated pass opens no second Chat tab'
fi

# --------------------------- an existing chat-mod tab for the terminal is not duplicated --
new_case 'a space that already has a chat-mod tab for that terminal gets no second one'
rm -rf -- "$(sd filled2)"
mkdir -p "$(sd filled2)/reports"
node -e '
	const fs = require("fs"), path = require("path");
	const dir = process.argv[1];
	fs.writeFileSync(path.join(dir, "space.json"), JSON.stringify({
		name: "filled2", id: "s-filled2", project: process.env.PROJECT, git: false, remote: "",
		created: "2026-01-01T00:00:00.000Z", boss: "Boss", boss_argv: [],
		uberboss_tab: "tb-f2", terminals: ["t-f2"],
		tabs: [{ name: "Boss", folder: process.env.PROJECT, argv: [], terminals: ["t-f2"] }],
	}, null, 2) + "\n");
' "$(sd filled2)"
printf '{"spaces":[{"id":"s-filled2","name":"filled2","tabs":[{"id":"tb-f2","name":"Boss","terminals":[{"terminal":"t-f2"}]},{"id":"tb-chat2","name":"Chat","mod":"chat","props":{"terminal":"t-f2"}}]}]}\n' >"$HERDR_SPACES"
node -e '
	const fs = require("fs"), [file, terminal] = process.argv.slice(1);
	fs.writeFileSync(file, JSON.stringify({ address: terminal, state: "live", argv: ["/bin/bash"], foreground: { argv: ["/bin/bash"], pid: 1 } }) + "\n");
' "$HC_FACTS_FILE" t-f2
clear_log
run "$GUARD" --once --space filled2
if [ "$RC" -eq 0 ]; then pass 'the pass exits 0'; else fail 'the pass failed' "$OUT"; fi
if grep -qF 'do tab.close --id tb-chat2' "$HERDR_LOG"; then
	pass 'the Chat tab still bound to the Werk-Boss terminal is closed, so one chat stays'
else
	fail 'the stale Chat tab bound to the Werk-Boss terminal was left beside the new one' "$(herdr)"
fi
if [ "$(grep -cF 'do tab.new --name Chat ' "$HERDR_LOG" 2>/dev/null || true)" -eq 1 ]; then
	pass 'exactly one Chat tab is opened, for the Overleg terminal'
else
	fail 'the Chat tab was not re-bound to the Overleg terminal' "$(herdr)" "$OUT"
fi
unset HC_SEND_STARTS

# ------------------- a closed Chat tab beside a live Boss comes back on the next pass --
new_case 'a closed Chat tab beside a live Boss is recreated on the next guard pass'
rm -rf -- "$(sd livechat)"
mkdir -p "$(sd livechat)/reports"
node -e '
	const fs = require("fs"), path = require("path");
	const dir = process.argv[1];
	fs.writeFileSync(path.join(dir, "space.json"), JSON.stringify({
		name: "livechat", id: "s-live", project: process.env.PROJECT, git: false, remote: "",
		created: "2026-01-01T00:00:00.000Z", boss: "Boss", boss_argv: [],
		uberboss_tab: "tb-live", terminals: ["t-live"], chat_terminal: "t-live",
		tabs: [{ name: "Boss", folder: process.env.PROJECT, argv: [], terminals: ["t-live"] }],
	}, null, 2) + "\n");
' "$(sd livechat)"
# Boss tab carries mod props, so the snapshot proves no chat-mod tab for t-live is open.
printf '{"spaces":[{"id":"s-live","name":"livechat","tabs":[{"id":"tb-live","name":"Boss","props":{},"terminals":[{"terminal":"t-live"}]}]}]}\n' >"$HERDR_SPACES"
node -e '
	const fs = require("fs"), [file, terminal] = process.argv.slice(1);
	fs.writeFileSync(file, JSON.stringify({ address: terminal, state: "live", argv: ["node.exe", "C:/pi/cli.js"], foreground: { argv: ["node.exe", "C:/pi/cli.js"], pid: 1 }, status: { app: "pi", state: "idle" } }) + "\n");
' "$HC_FACTS_FILE" t-live
clear_log
run "$GUARD" --once --space livechat
if [ "$RC" -eq 0 ]; then pass 'the pass exits 0'; else fail 'the pass failed' "$OUT"; fi
if [ "$(grep -cF 'do tab.new --name Chat --space s-live --mod chat --props {"terminal":"t-chat"} --focus false' "$HERDR_LOG" 2>/dev/null || true)" -eq 1 ]; then
	pass 'the next pass opens the missing Chat tab for the live Overleg terminal'
else
	fail 'the missing Chat tab was not recreated' "$(herdr)" "$OUT"
fi

# ------------------- a live Boss with its Chat tab already open gets no second tab --
new_case 'a live Boss whose Chat tab is already open gets no duplicate'
rm -rf -- "$(sd livechat2)"
mkdir -p "$(sd livechat2)/reports"
node -e '
	const fs = require("fs"), path = require("path");
	const dir = process.argv[1];
	fs.writeFileSync(path.join(dir, "space.json"), JSON.stringify({
		name: "livechat2", id: "s-live2", project: process.env.PROJECT, git: false, remote: "",
		created: "2026-01-01T00:00:00.000Z", boss: "Boss", boss_argv: [],
		uberboss_tab: "tb-live2", terminals: ["t-live2"], chat_terminal: "t-live2",
		tabs: [{ name: "Boss", folder: process.env.PROJECT, argv: [], terminals: ["t-live2"] }],
	}, null, 2) + "\n");
' "$(sd livechat2)"
printf '{"spaces":[{"id":"s-live2","name":"livechat2","tabs":[{"id":"tb-live2","name":"Boss","props":{},"terminals":[{"terminal":"t-live2"}]},{"id":"tb-chat-live2","name":"Chat","mod":"chat","props":{"terminal":"t-live2"}}]}]}\n' >"$HERDR_SPACES"
node -e '
	const fs = require("fs"), [file, terminal] = process.argv.slice(1);
	fs.writeFileSync(file, JSON.stringify({ address: terminal, state: "live", argv: ["node.exe", "C:/pi/cli.js"], foreground: { argv: ["node.exe", "C:/pi/cli.js"], pid: 1 }, status: { app: "pi", state: "idle" } }) + "\n");
' "$HC_FACTS_FILE" t-live2
clear_log
run "$GUARD" --once --space livechat2
if [ "$RC" -eq 0 ]; then pass 'the pass exits 0'; else fail 'the pass failed' "$OUT"; fi
if grep -qF 'do tab.close --id tb-chat-live2' "$HERDR_LOG" && grep -qF 'do tab.new --name Chat --space s-live2 --mod chat --props {"terminal":"t-chat"} --focus false' "$HERDR_LOG"; then
	pass 'the Chat tab bound to the Werk-Boss terminal is replaced by one bound to Overleg'
else
	fail 'the Chat tab was not re-bound to the Overleg terminal' "$(herdr)"
fi

printf '\n== test-space-chat-tab: %d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
