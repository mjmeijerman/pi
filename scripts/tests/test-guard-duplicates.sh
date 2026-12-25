#!/usr/bin/env bash
# Tests for the duplicate-space guard in bin/guard — a recovering machine must never recreate a
# space that is still there.
#
# Why these exist: on 2026-12-24 21:36 one guard pass read a `herdr-app ls` answer that named no
# space while herdr-core was still handing its recovered terminals back. It rebuilt all 20 recorded
# spaces in sixty seconds (`harness: space gone, recreating with 2 tabs` twenty times in
# state/guard.log, 21:36:05 to 21:37:17) and every project was left with a duplicate space beside
# the original. The cases below pin what keeps that from happening again:
#
#   recovering   a young herdr-core, or an app list with no space at all while the core still holds
#                terminals, is not evidence that a space is gone: nothing is rebuilt.
#   no listing   an answer without a `spaces` array is not a space listing: nothing is touched.
#   delayed      a recovery that finishes (the space is listed again) opens nothing and adopts.
#   parallel     two guards racing one missing space open exactly one space, under the record lock.
#   machine      a record that says it belongs to another machine is not opened here.
#   repeat       once the space is listed again, a pass opens zero extra spaces.
#
# Stubs only: no live record, terminal, service or app is touched. No network.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
GUARD="$ROOT/bin/guard"
[ -x "$GUARD" ] || { printf 'FATAL: %s is not executable\n' "$GUARD" >&2; exit 1; }
command -v node >/dev/null 2>&1 || { printf 'FATAL: node is not on PATH\n' >&2; exit 1; }

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
mkdir -p "$HOME" "$PI_SPACE_ROOT" "$WORK/stub" "$WORK/resume" "$WORK/proj"
PATH="$WORK/stub:$PATH"
export PATH
export HERDR_LOG="$WORK/herdr.log"
export HERDR_LS_LOG="$WORK/herdr-ls.log"
export HC_LOG="$WORK/hc.log"
export HERDR_SPACES="$WORK/spaces.json"
export HC_STATUS="$WORK/hc-status.json"
export HC_TERMS="$WORK/hc-terms.json"
export PI_HERDR_RESUME_DIR="$WORK/resume"
export PI_GUARD_RESUME_SCRIPT="$WORK/no-resume-script"
export PI_GUARD_FILL_WAIT_MS=250
PROJ="$WORK/proj"
export PROJ

# herdr-app: `ls` answers the file this test writes; every action is logged in its own file so a
# case can say "no space was opened" and mean it. `space.new` sleeps when the case asks for it, so
# two guards started together really overlap.
cat >"$WORK/stub/herdr-app" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
"ls "*) printf '%s\n' "$*" >>"$HERDR_LS_LOG" ;;
*) printf '%s\n' "$*" >>"$HERDR_LOG" ;;
esac
case "$1 $2" in
"do space.new")
	[ -n "${HERDR_SPACE_NEW_SLEEP:-}" ] && sleep "$HERDR_SPACE_NEW_SLEEP"
	printf '{"space":"s-new","tab":"tb-boss","pane":"p1","terminal":"t-boss"}\n'
	;;
"do tab.new") printf '{"space":"s-new","tab":"tb9","pane":"p9","terminal":"t9"}\n' ;;
"ls "*) if [ -f "${HERDR_SPACES:-/nonexistent}" ]; then cat "$HERDR_SPACES"; else printf '{"spaces":[]}\n'; fi ;;
*) printf '{}\n' ;;
esac
STUB
# hc: what herdr-core says about itself. `server status` answers HC_STATUS (uptime_ms), `ls --all`
# answers HC_TERMS (terminals), and everything else is a terminal that does not answer.
cat >"$WORK/stub/hc" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$HC_LOG"
case "$1 $2" in
"server status") if [ -f "${HC_STATUS:-/nonexistent}" ]; then cat "$HC_STATUS"; else printf '{}\n'; fi ;;
"ls --all") if [ -f "${HC_TERMS:-/nonexistent}" ]; then cat "$HC_TERMS"; else printf '{"terminals":[]}\n'; fi ;;
"send ") exit 0 ;;
*) printf '{}\n' ;;
esac
STUB
chmod +x "$WORK/stub/"*
# The two herdr-core readings (uptime, terminal count) count only while the guard drives the
# installed app: a stub's space list belongs to no core. These switch HERDR_APP between the PATH
# stub and a copy at the install path for the cases that exercise the core readings.
use_installed_app() {
	mkdir -p "$HOME/.local/share/herdr-app"
	cp "$WORK/stub/herdr-app" "$HOME/.local/share/herdr-app/herdr-app"
	chmod +x "$HOME/.local/share/herdr-app/herdr-app"
	mv "$WORK/stub/herdr-app" "$WORK/stub/herdr-app.path"
}
use_stub_app() { mv "$WORK/stub/herdr-app.path" "$WORK/stub/herdr-app"; }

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
space_news() { grep -c 'space\.new' "$HERDR_LOG" 2>/dev/null || true; }
spaces() { printf '%s\n' "$1" >"$HERDR_SPACES"; }
hc_old() { printf '{"uptime_ms":999999999}\n' >"$HC_STATUS"; }
hc_young() { printf '{"uptime_ms":5000}\n' >"$HC_STATUS"; }
hc_terms() { printf '%s\n' "$1" >"$HC_TERMS"; }
rec_field() {
	EXPR="$2" node -e '
		const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
		const v = new Function("j", "return (" + process.env.EXPR + ")")(j);
		process.stdout.write(String(v === undefined || v === null ? "" : v));
	' "$(record "$1")"
}
set_rec() {
	PATCH="$2" node -e '
		const fs = require("fs");
		const file = process.argv[1];
		const j = JSON.parse(fs.readFileSync(file, "utf8"));
		Object.assign(j, JSON.parse(process.env.PATCH));
		fs.writeFileSync(file, JSON.stringify(j, null, 2) + "\n");
	' "$(record "$1")"
}
make_record() { # <slug> <name> <project> <id>
	node -e '
		const fs = require("fs"), [dir, name, project, id] = process.argv.slice(1);
		fs.mkdirSync(dir + "/reports", { recursive: true });
		const rec = {
			name, id, project, git: false, remote: "", created: "2026-01-01T00:00:00.000Z",
			uberboss_tab: "Boss", terminals: id ? ["t-" + name] : [],
			tabs: [{ name: "Boss", folder: project, argv: [] }],
		};
		fs.writeFileSync(dir + "/space.json", JSON.stringify(rec, null, 2) + "\n");
	' "$(sd "$1")" "$2" "$3" "$4"
}
live_space() { # <slug> <space-id> [folder] — one space as `herdr-app ls` prints it
	SLUG=$1 SID=$2 FOLDER=${3:-$PROJ} node -e '
		process.stdout.write(JSON.stringify({ spaces: [{
			id: process.env.SID, name: process.env.SLUG, folder: process.env.FOLDER,
			tabs: [{ id: "tb-" + process.env.SLUG, name: "Boss" }],
		}] }));
	'
}

# ------------------------------------------- the control: nothing says recovering → rebuild once --
new_case 'a space that is really gone is still rebuilt, once'
make_record alpha alpha "$PROJ" sp-alpha
hc_old
hc_terms '{"terminals":[]}'
spaces '{"spaces":[]}'
clear_log
run "$GUARD" --once --space alpha
if [ "$RC" -eq 0 ]; then pass 'the pass exits 0'; else fail 'the pass failed' "$OUT"; fi
if [ "$(space_news)" = 1 ]; then pass 'the missing space is rebuilt once'; else fail "expected 1 space.new, got $(space_news)" "$(herdr)"; fi

# ------------------------------------------------- the storm: empty list, core holds terminals --
new_case 'an app list with no space at all while herdr-core holds terminals rebuilds nothing'
make_record beta beta "$PROJ" sp-beta
use_installed_app
hc_old
hc_terms '{"terminals":[{"id":"t1"},{"id":"t2"}]}'
spaces '{"spaces":[]}'
clear_log
run "$GUARD" --once
if [ "$(space_news)" = 0 ]; then pass 'no space was opened on an incomplete list'; else fail "expected 0 space.new, got $(space_news)" "$(herdr)"; fi
case $OUT in
*incomplete*) pass 'the log names the incomplete list' ;;
*) fail 'the log does not say why nothing was rebuilt' "$OUT" ;;
esac

# --------------------------------------------------------- recovery: herdr-core is still young --
use_stub_app
new_case 'a young herdr-core holding the only space list open rebuilds nothing'
make_record gamma gamma "$PROJ" sp-gamma
use_installed_app
hc_young
hc_terms '{"terminals":[{"id":"t9"}]}'
spaces "$(live_space other sp-other "$WORK/otherproj")"
clear_log
run "$GUARD" --once --space gamma
if [ "$(space_news)" = 0 ]; then pass 'nothing is rebuilt while herdr-core is still coming up'; else fail "expected 0 space.new, got $(space_news)" "$(herdr)"; fi
case $OUT in
*'herdr-core has been up'*) pass 'the log names the young core' ;;
*) fail 'the log does not name the young core' "$OUT" ;;
esac

# ----------------------------------------------------- delayed recovery: the space comes back --
use_stub_app
new_case 'a recovery that finishes adopts the space and opens nothing'
make_record delta delta "$PROJ" sp-delta
hc_old
hc_terms '{"terminals":[]}'
spaces "$(live_space delta sp-delta-real)"
clear_log
run "$GUARD" --once --space delta
if [ "$(space_news)" = 0 ]; then pass 'a space that is listed again is not rebuilt'; else fail "expected 0 space.new, got $(space_news)" "$(herdr)"; fi
if [ "$(rec_field delta 'j.id')" = sp-delta-real ]; then pass 'the record adopted the live space id'; else fail "record id is [$(rec_field delta 'j.id')], expected [sp-delta-real]"; fi

# ---------------------------------------------------- an answer without a space listing at all --
new_case 'an answer that is not a space listing touches nothing'
make_record eps eps "$PROJ" sp-eps
hc_old
hc_terms '{"terminals":[]}'
spaces '{}'
clear_log
run "$GUARD" --once
if [ "$(space_news)" = 0 ]; then pass 'no space was opened from a non-listing answer'; else fail "expected 0 space.new, got $(space_news)" "$(herdr)"; fi
case $OUT in
*'without a space list'*) pass 'the log names the missing space list' ;;
*) fail 'the log does not say the answer was no listing' "$OUT" ;;
esac

# ---------------------------------------------------------- two guards racing one missing space --
new_case 'two guards racing one missing space open exactly one space'
make_record zeta zeta "$PROJ" sp-zeta
hc_old
hc_terms '{"terminals":[]}'
spaces '{"spaces":[]}'
clear_log
HERDR_SPACE_NEW_SLEEP=1 timeout 60 "$GUARD" --once --space zeta >"$WORK/g1.out" 2>&1 &
G1=$!
HERDR_SPACE_NEW_SLEEP=1 timeout 60 "$GUARD" --once --space zeta >"$WORK/g2.out" 2>&1 &
G2=$!
wait "$G1" "$G2"
if [ "$(space_news)" = 1 ]; then pass 'exactly one space.new reached herdr-app'; else fail "expected 1 space.new, got $(space_news)" "$(herdr)" "$(cat "$WORK/g1.out" "$WORK/g2.out")"; fi
if cat "$WORK/g1.out" "$WORK/g2.out" | grep -q 'claimed this rebuild'; then
	pass 'the other guard says the claim stopped it'
else
	fail 'no guard named the claim' "$(cat "$WORK/g1.out" "$WORK/g2.out")"
fi

# ------------------------------------------------------------------- a record of another machine --
new_case 'a record that belongs to another machine is not rebuilt here'
make_record eta eta "$PROJ" sp-eta
set_rec eta '{"machine":"some-other-host"}'
hc_old
hc_terms '{"terminals":[]}'
spaces '{"spaces":[]}'
clear_log
run "$GUARD" --once --space eta
if [ "$(space_news)" = 0 ]; then pass 'no space was opened for another machine'"'"'s record'; else fail "expected 0 space.new, got $(space_news)" "$(herdr)"; fi
case $OUT in
*'not this one'*) pass 'the log names the machine mismatch' ;;
*) fail 'the log does not name the machine mismatch' "$OUT" ;;
esac

# ------------------------------------------------------ a second pass over a listed space: zero --
new_case 'a repeat pass over the listed space opens zero extra spaces'
spaces "$(live_space zeta sp-zeta)"
hc_old
hc_terms '{"terminals":[]}'
clear_log
run "$GUARD" --once --space zeta
if [ "$(space_news)" = 0 ]; then pass 'the repeat pass opened no space'; else fail "expected 0 space.new, got $(space_news)" "$(herdr)"; fi
run "$GUARD" --once --space zeta
if [ "$(space_news)" = 0 ]; then pass 'and the pass after that opened none either'; else fail "expected 0 space.new, got $(space_news)" "$(herdr)"; fi

# --------------------------- a stub app is not held by whatever core the machine runs --
new_case 'a rebuild through a stub app is not held by a young or busy herdr-core'
make_record theta theta "$PROJ" sp-theta
hc_young
hc_terms '{"terminals":[{"id":"t1"}]}'
spaces '{"spaces":[]}'
clear_log
run "$GUARD" --once --space theta
if [ "$(space_news)" = 1 ]; then
	pass 'the space is rebuilt from the stub list'
else
	fail "expected 1 space.new, got $(space_news)" "$(herdr)" "$OUT"
fi
case $OUT in
*'herdr-core has been up'*) fail 'a herdr-core reading held a stub rebuild' "$OUT" ;;
*) pass 'no herdr-core reading was consulted for the stub app' ;;
esac

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
