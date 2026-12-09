#!/usr/bin/env bash
# `delegate spawn` refuses a harness checkout whose live settings lost its packages.
#
# Why these exist, measured: on 2026-11-xx agent/settings.json held only
# `{"lastChangelogVersion": "1.8.0"}` — no `packages`, so no `pi-observational-memory`, so no `/om`
# command — and three workers were spawned that evening. Each spent its whole turn on the literal text
# "/om on" arriving after its task (19, 32 and 9 tool calls, zero commits). A worker that starts
# without its extensions is not a worker, so the spawn is what refuses — before a tab exists.
#
# The cases, one per claim the gate makes:
#   1. the emptied live file refuses the spawn, and the refusal carries the one-line fix;
#   2. no tab was opened for it (the gate is before the tab, not after);
#   3. a package-complete live file lets the spawn through;
#   4. a folder with no agent/settings.default.json is a project space and is unaffected — it has no
#      such file, so it has no such rule.
#
# No network, no desktop app, no pi, no jev: herdr, hc, gh and jev are stubs and everything is written
# under $WORK. The harness-shaped fixture is a plain folder, not a git repo: this gate is about a
# settings file, and the git freshness gate has its own suite (test-delegate-paths.sh).
set -uo pipefail
# Not a worker's suite: `delegate spawn` is refused for a worker by its own `AGENT_SLUG`.
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DELEGATE=${PI_SETTINGS_DELEGATE:-$ROOT/bin/delegate}
SPACE=${PI_SETTINGS_SPACE:-$ROOT/bin/space}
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
: >"$GH_PRS"
: >"$GH_LOG"
: >"$HC_TERMS"

printf '#!/bin/sh\nexit 0\n' >"$WORK/stub/sleep"
cat >"$WORK/stub/herdr-app" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$HERDR_LOG"
case "$1 $2" in
"do space.new") printf '{"space":"s1","tab":"tb1","pane":"p1","terminal":"t1"}\n' ;;
"do tab.new") printf '{"space":"s1","tab":"tb-x","pane":"p-x","terminal":"t-x"}\n' ;;
"do tab.close") printf '{}\n' ;;
"ls "*) printf '{"spaces":[]}\n' ;;
*) printf '{}\n' ;;
esac
STUB
cat >"$WORK/stub/hc" <<'STUB'
#!/usr/bin/env bash
case "$1" in
ls) printf '{"terminals":[{"id":"t-boss","state":"idle"}]}\n' ;;
read) printf 'escape interrupt\n' ;;
send) exit 0 ;;
*) printf '{}\n' ;;
esac
STUB
cat >"$WORK/stub/gh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GH_LOG"
case "$1 $2" in
"pr diff") exit 0 ;;
"pr view") exit 0 ;;
esac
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
printf '#!/usr/bin/env bash\nexit 0\n' >"$PI_SPACE_ROOT/bin/pi-sandboxed"
printf '#!/usr/bin/env bash\nexit 0\n' >"$PI_SPACE_ROOT/bin/pi-nonet"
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
tabs() { grep -cF 'do tab.new' "$HERDR_LOG" 2>/dev/null || true; }

# A folder shaped like the harness checkout: the tracked default names two packages, one of them the
# OM extension; the live file is what the cases rewrite.
HARNESS="$WORK/harness"
mkdir -p "$HARNESS/agent"
printf '{"packages":["npm:pi-web-access","git:example/pi-observational-memory.git"]}\n' \
	>"$HARNESS/agent/settings.default.json"
printf '{"packages":["npm:pi-web-access","git:example/pi-observational-memory.git"]}\n' \
	>"$HARNESS/agent/settings.json"

# A project space: no agent/settings.default.json, so no rule about one.
PROJ="$WORK/proj"
mkdir -p "$PROJ"
printf 'x\n' >"$PROJ/a.txt"

run "$SPACE" new --name settings --project "$HARNESS"
if [ "$RC" -eq 0 ]; then pass 'the fixture space is made'; else fail 'space new failed' "$OUT"; fi

# ------------------------------------------------------------- the emptied file --
new_case 'a spawn in a checkout whose live settings lost its packages'
: >"$HERDR_LOG"
printf '{"lastChangelogVersion":"1.8.0"}\n' >"$HARNESS/agent/settings.json"
run "$DELEGATE" spawn s0 --cwd "$HARNESS" --paths a.txt "write one line in a.txt"
[ "$RC" -ne 0 ] && pass 'it is refused' || fail 'a spawn went ahead with an emptied settings file' "$OUT"
case $OUT in
*"declares none of the 2 packages"*) pass 'the refusal names the count it lost' ;;
*) fail 'the refusal does not say what is missing' "$OUT" ;;
esac
case $OUT in
*"fix: cp agent/settings.default.json agent/settings.json"*) pass 'the refusal carries the one-line fix' ;;
*) fail 'the refusal carries no fix' "$OUT" ;;
esac
if [ "$(tabs)" -gt 0 ]; then fail 'a tab was opened for a refused spawn'; else pass 'no tab was opened'; fi

# ------------------------------------------------------------- a partial list --
new_case 'a spawn in a checkout that lost one package'
: >"$HERDR_LOG"
printf '{"packages":["npm:pi-web-access"]}\n' >"$HARNESS/agent/settings.json"
run "$DELEGATE" spawn s1 --cwd "$HARNESS" --paths a.txt "write one line in a.txt"
[ "$RC" -ne 0 ] && pass 'it is refused' || fail 'a spawn went ahead missing a package' "$OUT"
case $OUT in
*"git:example/pi-observational-memory.git"*) pass 'the refusal names the missing package' ;;
*) fail 'the refusal does not name the missing package' "$OUT" ;;
esac

# ---------------------------------------------------------------- a good file --
new_case 'a spawn in a checkout with the packages the default declares'
: >"$HERDR_LOG"
printf '{"packages":["npm:pi-web-access","git:example/pi-observational-memory.git"]}\n' \
	>"$HARNESS/agent/settings.json"
run "$DELEGATE" spawn s2 --cwd "$HARNESS" --paths b.txt "write one line in b.txt"
[ "$RC" -eq 0 ] && pass 'the spawn goes ahead' || fail 'a complete settings file was refused' "$OUT"
[ "$(tabs)" -gt 0 ] && pass 'a tab was opened' || fail 'no tab was opened for an accepted spawn' "$OUT"

# ------------------------------------------------------------ a project space --
new_case 'a spawn in a project space, which has no settings.default.json'
: >"$HERDR_LOG"
run "$SPACE" new --name proj --project "$PROJ"
if [ "$RC" -eq 0 ]; then pass 'the project space is made'; else fail 'space new failed for the project' "$OUT"; fi
run "$DELEGATE" spawn p0 --cwd "$PROJ" --paths a.txt "write one line in a.txt"
[ "$RC" -eq 0 ] && pass 'the spawn is unaffected' || fail 'a project space was judged by the harness rule' "$OUT"

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
