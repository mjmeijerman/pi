#!/usr/bin/env bash
# Offline tests for the four Jev thinking-level improvements in bin/delegate:
#   1. one consistent per-provider/model translation (DeepSeek reference vs GPT/Astra catalog),
#   1b. DeepSeek max is fail-closed without Mark's explicit per-case consent (aliases, override,
#       retry/restart), while GPT/Astra stay unchanged,
#   2. mode/network overrides never change thinking,
#   3. thinking deviations need their own --thinking-reason and only override thinking,
#   4. advice, choice, applied (unknown unless observed), model and separate safe reasons are recorded.
# No network, no model calls, no herdr, no pi: synthetic catalog fixtures and stubs only.
set -uo pipefail
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DELEGATE=${PI_THINKING_DELEGATE:-$ROOT/bin/delegate}
SPACE=${PI_THINKING_SPACE:-$ROOT/bin/space}
for f in "$DELEGATE" "$SPACE"; do
	[ -e "$f" ] || { printf 'FATAL: %s is missing\n' "$f" >&2; exit 1; }
done

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT

PASS_N=0
FAIL_N=0
CASE=""
new_case() { CASE="$1"; printf '\n== %s\n' "$CASE"; }
pass() { PASS_N=$((PASS_N + 1)); printf 'ok   %s: %s\n' "$CASE" "$1"; }
fail() { FAIL_N=$((FAIL_N + 1)); printf 'FAIL %s: %s\n' "$CASE" "$1"; shift; [ "$#" -eq 0 ] || printf '%s\n' "$@" | sed 's/^/     /'; }

# Synthetic fixtures mirror the installed catalogue entries (Pi 1.10.0 / models-store.json).
fixture="$WORK/models-fixture.json"
cat >"$fixture" <<'JSON'
{
  "providers": {
    "deepseek": {
      "models": [
        {
          "id": "deepseek-flash",
          "name": "DeepSeek V4.1 Flash",
          "api": "openai-completions",
          "reasoning": true,
          "thinkingLevelMap": { "minimal": null, "low": "low", "medium": null, "high": "high", "max": "max" },
          "compat": { "thinkingFormat": "deepseek" }
        }
      ]
    },
    "deepseek-pro-fixture": {
      "models": [
        {
          "id": "deepseek-v4-pro",
          "reasoning": true,
          "thinkingLevelMap": { "low": null, "high": "high", "max": "max" }
        }
      ]
    },
    "openrouter": {
      "models": [
        {
          "id": "~openai/gpt-astra-latest",
          "name": "OpenAI: GPT Astra Latest",
          "reasoning": true,
          "thinkingLevelMap": { "off": null, "minimal": null, "low": "low", "medium": "medium", "high": "high", "xhigh": "xhigh", "max": "max" },
          "compat": { "thinkingFormat": "openrouter" }
        }
      ]
    }
  }
}
JSON

home_deep="$WORK/home-deep"
home_gpt="$WORK/home-gpt"
for h in "$home_deep" "$home_gpt"; do
	mkdir -p "$h/.pi/agent"
	cp "$fixture" "$h/.pi/agent/models.json"
done
printf '%s\n' '{"defaultProvider":"deepseek","defaultModel":"deepseek-flash"}' >"$home_deep/.pi/agent/settings.json"
printf '%s\n' '{"defaultProvider":"openrouter","defaultModel":"~openai/gpt-astra-latest"}' >"$home_gpt/.pi/agent/settings.json"

map_for() { # home effort
	env -i PATH="$PATH" HOME="$1" bash -c '. "$1"; worker_thinking_level "$2"' _ "$DELEGATE" "$2"
}

# ------------------------------------------- 1. per-model mapping --
new_case 'DeepSeek reference maps all seven inputs to supported DeepSeek levels'
for pair in "minimal:low" "low:low" "medium:high" "high:high" "xhigh:high" "max:max" "ultra:max"; do
	in=${pair%%:*}; want=${pair#*:}
	OUT=$(map_for "$home_deep" "$in")
	if node -e '
		const j=JSON.parse(process.argv[1]), [want,label]=process.argv.slice(2);
		if(j.level!==want)process.exit(1);
		if(j.rule!=="deepseek-reference")process.exit(1);
		if(j.deepseek!==true)process.exit(1);
		if(j.model!==label)process.exit(1);
		if(!Array.isArray(j.supported)||!j.supported.includes(want))process.exit(1);
	' "$OUT" "$want" "deepseek/deepseek-flash"; then
		pass "$in -> $want (supported)"
	else
		fail "$in did not map to $want as a supported DeepSeek level" "$OUT"
	fi
done

new_case 'GPT/Astra uses its own supported levels and differs from DeepSeek'
OUT_MED=$(map_for "$home_gpt" medium)
OUT_GPT_MAX=$(map_for "$home_gpt" max)
if node -e '
	const j=JSON.parse(process.argv[1]);
	if(j.level!=="medium"||j.rule!=="nearest-supported"||j.deepseek!==false)process.exit(1);
	if(j.model!=="openrouter/~openai/gpt-astra-latest")process.exit(1);
	if(!j.supported.includes("medium")||!j.supported.includes("xhigh"))process.exit(1);
' "$OUT_MED"; then
	pass 'GPT/Astra medium stays medium and is not DeepSeek'
else
	fail 'GPT/Astra medium was not passed through as supported' "$OUT_MED"
fi
OUT_DEEP_MED=$(map_for "$home_deep" medium)
if [ "$(printf '%s' "$OUT_DEEP_MED" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>process.stdout.write(JSON.parse(d).level))')" != "$(printf '%s' "$OUT_MED" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>process.stdout.write(JSON.parse(d).level))')" ]; then
	pass 'DeepSeek medium -> high and GPT/Astra medium -> medium differ'
else
	fail 'DeepSeek and GPT/Astra mapped medium identically' "$OUT_DEEP_MED" "$OUT_MED"
fi
if [ "$(printf '%s' "$OUT_GPT_MAX" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>process.stdout.write(JSON.parse(d).level))')" = max ]; then
	pass 'GPT/Astra max stays max without a DeepSeek guard'
else
	fail 'GPT/Astra max did not stay max' "$OUT_GPT_MAX"
fi

new_case 'DeepSeek reference refuses an unsupported target instead of an unfounded fallback'
home_pro="$WORK/home-pro"
mkdir -p "$home_pro/.pi/agent"
cp "$fixture" "$home_pro/.pi/agent/models.json"
printf '%s\n' '{"defaultProvider":"deepseek-pro-fixture","defaultModel":"deepseek-v4-pro"}' >"$home_pro/.pi/agent/settings.json"
OUT=$(map_for "$home_pro" low)
if printf '%s' "$OUT" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);if(j.level!==""||typeof j.error!=="string"||!/does not support/.test(j.error))process.exit(1)})'; then
	pass 'deepseek-v4-pro low target is refused explicitly'
else
	fail 'unsupported DeepSeek target did not refuse' "$OUT"
fi

# ------------------------------------------- end-to-end spawn stubs --
export HOME="$home_deep"
export PI_SPACE_ROOT="$WORK/root"
export PI_BOSS_ROOT="$WORK/root"
export PI_LEGACY_BOSS_ROOT="$WORK/legacy"
export PI_SPACE_RULES_TEMPLATE="$ROOT/agent/space-rules.md"
export DELEGATE_POLL_SECONDS=0
mkdir -p "$HOME" "$PI_SPACE_ROOT/bin" "$WORK/stub" "$PI_LEGACY_BOSS_ROOT/state"
export PATH="$WORK/stub:$PI_SPACE_ROOT/bin:$PATH"
printf '#!/bin/sh\nexit 0\n' >"$WORK/stub/sleep"
cat >"$WORK/stub/herdr-app" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
"do space.new") printf '{"space":"sp1","tab":"tb1","pane":"p1","terminal":"t1"}\n' ;;
"do tab.new")
	printf '%s\n' "\$*" >>"$WORK/tabs.log"
	printf '{"space":"sp1","tab":"tb2","pane":"p2","terminal":"t2"}\n'
	;;
"do tab.close") printf '{}\n' ;;
"ls "*) printf '{"spaces":[]}\n' ;;
*) printf '{}\n' ;;
esac
STUB
export DELEGATE_TEST_HC_LOG="$WORK/hc.log"
cat >"$WORK/stub/hc" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$DELEGATE_TEST_HC_LOG"
case "$1" in
ls) printf '{"terminals":[{"id":"t-boss","state":"idle"}]}\n' ;;
read) printf 'escape interrupt\n' ;;
get)
	if [ -n "${HC_GET_JSON:-}" ]; then printf '%s\n' "$HC_GET_JSON"; else printf '{}\n'; fi
	;;
send) exit 0 ;;
keys) exit 0 ;;
*) printf '{}\n' ;;
esac
STUB
printf '#!/usr/bin/env bash\nprintf "[]\\n"\n' >"$WORK/stub/gh"
cat >"$PI_SPACE_ROOT/bin/jev" <<'STUB'
#!/usr/bin/env bash
case "$1" in
plan)
	m=${STUB_JEV_MODE:-bare}; r=${STUB_JEV_ROUTE:-remote}; t=${STUB_JEV_THINKING:-medium}
	d=${STUB_JEV_DEFAULTS:-}; a=${STUB_JEV_ANSWER_THINKING:-}
	if [ -n "$d" ]; then
		printf '{"mode":"%s","route":"%s","thinking":"%s","reason":"stub jev","defaults":"%s","answered":{"mode":"%s","route":"%s","thinking":"%s"}}\n' "$m" "$r" "$t" "$d" "$m" "$r" "$a"
	else
		printf '{"mode":"%s","route":"%s","thinking":"%s","reason":"stub jev","answered":{"mode":"%s","route":"%s","thinking":"%s"}}\n' "$m" "$r" "$t" "$m" "$r" "$t"
	fi
	;;
*) printf '{}\n' ;;
esac
STUB
printf '#!/usr/bin/env bash\nexit 0\n' >"$PI_SPACE_ROOT/bin/pi-bare"
printf '#!/usr/bin/env bash\nexit 0\n' >"$PI_SPACE_ROOT/bin/pi-sandboxed"
printf '#!/usr/bin/env bash\nexit 0\n' >"$PI_SPACE_ROOT/bin/pi-nonet"
chmod +x "$WORK/stub/"* "$PI_SPACE_ROOT/bin/"*

PRJ="$WORK/proj"
mkdir -p "$PRJ"
printf 'x\n' >"$PRJ/a.txt"
"$SPACE" new --name thinking --project "$PRJ" >/dev/null 2>&1
SD="$PI_SPACE_ROOT/state/spaces/thinking"
REC="$SD/delegations.json"
DEC="$SD/state/decisions.jsonl"
mkdir -p "$SD/reports" "$SD/specs" "$SD/state"

reset_state() {
	printf '{}\n' >"$REC"
	: >"$DEC"
	: >"$WORK/tabs.log"
	: >"$WORK/hc.log"
	rm -f "$SD/reports"/* "$SD/specs"/* 2>/dev/null || true
}
run_spawn() { # mode route thinking defaults answer then delegate spawn args
	local m=$1 r=$2 t=$3 d=$4 a=$5; shift 5
	OUT=$(env STUB_JEV_MODE="$m" STUB_JEV_ROUTE="$r" STUB_JEV_THINKING="$t" STUB_JEV_DEFAULTS="$d" STUB_JEV_ANSWER_THINKING="$a" timeout 60 "$DELEGATE" spawn "$@" 2>&1)
	RC=$?
}
assert_rec() { # slug json-expectations
	node -e '
		const fs=require("fs");let j;try{j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch(e){console.error(e.message);process.exit(1)}
		const r=j[process.argv[2]];if(!r){console.error("missing record "+process.argv[2]);process.exit(1)}
		const want=JSON.parse(process.argv[3]);let ok=true;
		for(const [k,v] of Object.entries(want)){const got=k.split(".").reduce((a,q)=>a?.[q],r);if(JSON.stringify(got)!==JSON.stringify(v)){console.error(k+" got "+JSON.stringify(got)+" want "+JSON.stringify(v));ok=false}}
		process.exit(ok?0:1)' "$REC" "$1" "$2"
}
assert_dec() { # command json-expectations
	node -e '
		const fs=require("fs");const lines=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
		const row=lines.filter(l=>l.command===process.argv[2]).pop();
		if(!row){console.error("missing decision "+process.argv[2]);process.exit(1)}
		const want=JSON.parse(process.argv[3]);let ok=true;
		for(const [k,v] of Object.entries(want)){const got=k.split(".").reduce((a,q)=>a?.[q],row);if(JSON.stringify(got)!==JSON.stringify(v)){console.error(k+" got "+JSON.stringify(got)+" want "+JSON.stringify(v));ok=false}}
		process.exit(ok?0:1)' "$DEC" "$1" "$2"
}
tabs_has() { grep -q -- "$1" "$WORK/tabs.log"; }
tabs_empty() { [ ! -s "$WORK/tabs.log" ]; }

# ------------------------------------------- 4 + 2: recording, mode separation --
new_case 'Jev advice is followed, applied is unknown, and fields are recorded separately'
reset_state
run_spawn bare remote medium '' '' w-adv --paths a.txt --cwd "$PRJ" "task w-adv"
if [ "$RC" -eq 0 ]; then pass 'spawn exits 0'; else fail "spawn failed: $OUT"; fi
if tabs_has '--thinking low'; then pass 'worker argv carries mapped low'; else fail 'worker was not started at low' "$(cat "$WORK/tabs.log")"; fi
if assert_rec w-adv '{"thinking":"low","thinkingEffort":"medium","adviceEffort":"medium","adviceLevel":"low","adviceDefaulted":false,"choiceLevel":"low","applied":null,"appliedSource":"niet geobserveerd","model":"deepseek/deepseek-flash","modelProvider":"deepseek","modelSource":".pi/agent/models.json","rule":"deepseek-reference","deepseekMaxConsent":false,"thinkingReason":"jev","thinkingOverridden":false,"overridden":false}'; then
	pass 'delegation record has advice, choice, applied=null, model and source'
else
	fail 'delegation record is missing the separate thinking fields' "$(cat "$REC")"
fi
if assert_dec thinking '{"decision":"low","jev":"low","overridden":false,"thinkingReason":"jev","adviceEffort":"medium","adviceLevel":"low","adviceDefaulted":false,"choiceLevel":"low","applied":null,"appliedSource":"niet geobserveerd","model":"deepseek/deepseek-flash"}'; then
	pass 'thinking decision row has advice, choice, applied=null and model'
else
	fail 'thinking decision row is missing separate fields' "$(tail -1 "$DEC")"
fi
if node -e '
	const fs=require("fs");const rec=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))["w-adv"]||{};
	const rows=fs.readFileSync(process.argv[2],"utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
	const bad=[rec.modeReason,rec.routeReason,rec.thinkingReason,...rows.filter(r=>r.command==="thinking").flatMap(r=>[r.reason,r.modeReason,r.routeReason,r.thinkingReason])].some(v=>String(v||"").includes("task w-adv"));
	process.exit(bad?1:0)' "$REC" "$DEC"; then
	pass 'no raw task text in safe reasons'
else
	fail 'raw task text leaked into a reason'
fi

new_case 'non-defaulted Jev advice high stays High on DeepSeek'
reset_state
run_spawn bare remote high '' '' w-high --paths a.txt --cwd "$PRJ" "task w-high"
if [ "$RC" -eq 0 ]; then pass 'Jev high spawn exits 0'; else fail "spawn failed: $OUT"; fi
if tabs_has '--thinking high' && ! tabs_has '--thinking low'; then pass 'High stays High in argv'; else fail 'High was remapped' "$(cat "$WORK/tabs.log")"; fi
if assert_rec w-high '{"thinking":"high","adviceEffort":"high","adviceLevel":"high","choiceLevel":"high","thinkingReason":"jev","thinkingOverridden":false}'; then
	pass 'High record stays High with raw adviceEffort high'
else
	fail 'High record wrong' "$(cat "$REC")"
fi

new_case 'mode/network override leaves thinking untouched and reasons separate'
reset_state
run_spawn bare remote medium '' '' w-mode --paths a.txt --cwd "$PRJ" --mode sandboxed --override-jev --reason 'netwerk nodig voor test' "task w-mode"
if [ "$RC" -eq 0 ]; then pass 'spawn exits 0'; else fail "mode override spawn failed: $OUT"; fi
if tabs_has '--thinking low'; then pass 'worker still starts at Jev mapped low'; else fail 'mode override changed thinking' "$(cat "$WORK/tabs.log")"; fi
if assert_rec w-mode '{"mode":"sandboxed","thinking":"low","modeReason":"caller-override","thinkingReason":"jev","modeOverridden":true,"thinkingOverridden":false}'; then
	pass 'record keeps modeReason and thinkingReason separate'
else
	fail 'mode/network reason leaked into thinking or was missing' "$(cat "$REC")"
fi
if assert_dec thinking '{"overridden":false,"thinkingReason":"jev","modeReason":"caller-override"}'; then
	pass 'thinking row is not marked overridden by a mode override'
else
	fail 'thinking row inherited the mode override' "$(tail -1 "$DEC")"
fi
if assert_dec mode '{"overridden":true,"decision":"sandboxed"}'; then
	pass 'mode row is overridden with its own reason'
else
	fail 'mode row wrong' "$(tail -1 "$DEC")"
fi

new_case 'a shared mode override reason cannot authorize a thinking deviation'
reset_state
run_spawn bare remote medium '' '' w-shared --paths a.txt --cwd "$PRJ" --mode sandboxed --override-jev --reason 'netwerk reden' --thinking high "task w-shared"
if [ "$RC" -ne 0 ] && tabs_empty; then pass 'thinking deviation without --thinking-reason is refused, no tab'; else fail "spawn was not refused: rc=$RC out=$OUT tabs=$(cat "$WORK/tabs.log" 2>/dev/null)"; fi
case $OUT in *--thinking-reason*) pass 'refusal names --thinking-reason' ;; *) fail 'refusal does not name --thinking-reason' "$OUT" ;; esac

# ------------------------------------------- 3: separate thinking reason --
new_case 'thinking deviation needs its own reason; with it only thinking is overridden'
reset_state
run_spawn bare remote medium '' '' w-tref --paths a.txt --cwd "$PRJ" --thinking high "task w-tref"
if [ "$RC" -ne 0 ] && tabs_empty; then pass 'deviation without reason refused, no tab'; else fail "expected refusal: rc=$RC out=$OUT"; fi
reset_state
run_spawn bare remote medium '' '' w-tok --paths a.txt --cwd "$PRJ" --thinking high --thinking-reason 'kortere taak Bearer secret-token-123 api_key=abcdef' "task w-tok"
if [ "$RC" -eq 0 ]; then pass 'deviation with separate thinking reason spawns'; else fail "spawn failed: $OUT"; fi
if tabs_has '--thinking high'; then pass 'worker argv carries overridden high'; else fail 'override level missing from argv' "$(cat "$WORK/tabs.log")"; fi
if assert_rec w-tok '{"thinking":"high","choiceLevel":"high","thinkingReason":"caller-override","modeReason":"jev","modeOverridden":false,"thinkingOverridden":true}'; then
	pass 'only thinking is overridden and its safe reason is recorded'
else
	fail 'thinking override record wrong or secret not redacted' "$(cat "$REC")"
fi
if assert_dec thinking '{"decision":"high","overridden":true,"thinkingReason":"caller-override","modeReason":"jev"}'; then
	pass 'thinking row overridden with separate safe reason'
else
	fail 'thinking row did not record the override separately' "$(tail -1 "$DEC")"
fi
if assert_dec mode '{"overridden":false,"decision":"bare"}'; then
	pass 'mode row stays unoverridden'
else
	fail 'mode row was changed by thinking override' "$(tail -1 "$DEC")"
fi

new_case 'a defaulted/weak Jev answer keeps advice and choice apart'
reset_state
run_spawn bare remote medium thinking low w-def --paths a.txt --cwd "$PRJ" "task w-def"
if [ "$RC" -eq 0 ]; then pass 'defaulted spawn exits 0'; else fail "spawn failed: $OUT"; fi
if assert_rec w-def '{"thinking":"high","adviceEffort":"low","adviceLevel":"low","adviceDefaulted":true,"choiceLevel":"high"}'; then
	pass 'defaulted advice is separate from the chosen default medium->high'
else
	fail 'defaulted advice/choice wrong' "$(cat "$REC")"
fi
if assert_dec thinking '{"adviceEffort":"low","adviceLevel":"low","adviceDefaulted":true,"choiceLevel":"high","defaults":["thinking"]}'; then
	pass 'thinking row carries defaults and separate advice/choice'
else
	fail 'thinking row defaults wrong' "$(tail -1 "$DEC")"
fi

new_case 'a defaulted/weak Jev medium answer keeps the conservative DeepSeek High fallback'
reset_state
run_spawn bare remote medium thinking medium w-defmed --paths a.txt --cwd "$PRJ" "task w-defmed"
if [ "$RC" -eq 0 ]; then pass 'defaulted medium spawn exits 0'; else fail "spawn failed: $OUT"; fi
if tabs_has '--thinking high' && ! tabs_has '--thinking low'; then pass 'defaulted medium is not silently lowered to Low'; else fail 'defaulted medium argv wrong' "$(cat "$WORK/tabs.log")"; fi
if assert_rec w-defmed '{"thinking":"high","adviceEffort":"medium","adviceLevel":"high","adviceDefaulted":true,"choiceLevel":"high"}'; then
	pass 'defaulted medium keeps advice/default fallback separate'
else
	fail 'defaulted medium record wrong' "$(cat "$REC")"
fi
if assert_dec thinking '{"decision":"high","adviceEffort":"medium","adviceLevel":"high","adviceDefaulted":true,"choiceLevel":"high","defaults":["thinking"]}'; then
	pass 'defaulted medium decision row keeps High'
else
	fail 'defaulted medium decision row wrong' "$(tail -1 "$DEC")"
fi

# ------------------------------------------- 1b: DeepSeek max guard --
new_case 'DeepSeek max is refused without consent for Jev advice, direct max and ultra alias'
reset_state
run_spawn bare remote max '' '' w-jmax --paths a.txt --cwd "$PRJ" "task w-jmax"
if [ "$RC" -ne 0 ] && tabs_empty; then pass 'Jev advice max without consent refuses, no tab'; else fail "expected refusal: rc=$RC out=$OUT"; fi
case $OUT in *"DeepSeek thinking max"*consent*) pass 'refusal names DeepSeek max and consent' ;; *) fail 'refusal does not name the policy' "$OUT" ;; esac
if [ "$(node -e 'try{process.stdout.write(Object.keys(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))).join(","))}catch{process.stdout.write("bad")}' "$REC")" = "" ]; then
	pass 'no worker record for refused max'
else
	fail 'a worker was recorded for refused max' "$(cat "$REC")"
fi
reset_state
run_spawn bare remote medium '' '' w-direct --paths a.txt --cwd "$PRJ" --thinking max --thinking-reason 'manual max' "task w-direct"
if [ "$RC" -ne 0 ] && tabs_empty; then pass 'direct max without consent refuses, no tab'; else fail "expected refusal: rc=$RC out=$OUT"; fi
reset_state
run_spawn bare remote medium '' '' w-ultra --paths a.txt --cwd "$PRJ" --thinking ultra --thinking-reason 'alias max' "task w-ultra"
if [ "$RC" -ne 0 ] && tabs_empty; then pass 'ultra alias without consent refuses, no tab'; else fail "expected refusal: rc=$RC out=$OUT"; fi
case $OUT in *"DeepSeek thinking max"*consent*) pass 'ultra alias hits the max guard' ;; *) fail 'ultra alias did not hit max guard' "$OUT" ;; esac

new_case 'DeepSeek max with explicit per-case consent starts, and consent is recorded'
reset_state
run_spawn bare remote max '' '' w-consent --paths a.txt --cwd "$PRJ" --deepseek-max-consent 'Mark per-case 22:17' "task w-consent"
if [ "$RC" -eq 0 ]; then pass 'consented max spawn exits 0'; else fail "consented spawn failed: $OUT"; fi
if tabs_has '--thinking max'; then pass 'worker argv carries max'; else fail 'max argv missing' "$(cat "$WORK/tabs.log")"; fi
if assert_rec w-consent '{"thinking":"max","choiceLevel":"max","applied":null,"appliedSource":"niet geobserveerd","deepseekMaxConsent":true,"deepseekMaxConsentReason":"explicit-per-case-consent"}'; then
	pass 'consent stored per case and applied stays unknown'
else
	fail 'consent record wrong' "$(cat "$REC")"
fi

new_case 'a restart or retry does not inherit DeepSeek max consent'
reset_state
printf '{"w-rst":{"slug":"w-rst","kind":"tab","space":"sp1","spaceName":"thinking","tab":"tb1","pane":"p1","terminal":"t1","cwd":"%s","mode":"bare","thinking":"max","spec":"%s/specs/w-rst.md","report":"%s/reports/w-rst.md","deepseekMaxConsent":true}}\n' "$PRJ" "$SD" "$SD" >"$REC"
printf '# Worker w-rst\n' >"$SD/specs/w-rst.md"
: >"$WORK/tabs.log"
OUT=$(timeout 30 "$DELEGATE" wait w-rst --forever 2>&1); RC=$?
if [ "$RC" -ne 0 ]; then pass 'restart at DeepSeek max refuses'; else fail "restart did not refuse: rc=$RC out=$OUT"; fi
case $OUT in *"refusing to restart"*"DeepSeek"*) pass 'restart refusal names the DeepSeek policy' ;; *) fail 'restart refusal reason missing' "$OUT" ;; esac
if tabs_empty; then pass 'no tab was opened for the refused restart'; else fail 'a tab was opened for max restart' "$(cat "$WORK/tabs.log")"; fi
OUT=$(timeout 30 "$DELEGATE" repair w-rst 2>&1); RC=$?
if [ "$RC" -ne 0 ]; then pass 'repair/retry at DeepSeek max refuses'; else fail "repair did not refuse: rc=$RC out=$OUT"; fi
if tabs_empty; then pass 'no tab was opened by repair either'; else fail 'repair opened a tab' "$(cat "$WORK/tabs.log")"; fi

new_case 'GPT/Astra keeps its mapping and is not blocked by the DeepSeek max policy'
export HOME="$home_gpt"
reset_state
run_spawn bare remote medium '' '' w-gptmed --paths a.txt --cwd "$PRJ" "task w-gptmed"
if [ "$RC" -eq 0 ]; then pass 'GPT/Astra medium spawn exits 0'; else fail "GPT medium failed: $OUT"; fi
if tabs_has '--thinking medium'; then pass 'GPT/Astra medium stays medium'; else fail 'GPT/Astra medium argv wrong' "$(cat "$WORK/tabs.log")"; fi
if assert_rec w-gptmed '{"thinking":"medium","choiceLevel":"medium","model":"openrouter/~openai/gpt-astra-latest","modelProvider":"openrouter","deepseekMaxConsent":false}'; then
	pass 'GPT/Astra record has its own model and no DeepSeek consent'
else
	fail 'GPT/Astra record wrong' "$(cat "$REC")"
fi
reset_state
run_spawn bare remote max '' '' w-gptmax --paths a.txt --cwd "$PRJ" "task w-gptmax"
if [ "$RC" -eq 0 ]; then pass 'GPT/Astra max needs no DeepSeek consent'; else fail "GPT max failed: $OUT"; fi
if tabs_has '--thinking max'; then pass 'GPT/Astra max argv stays max'; else fail 'GPT/Astra max argv wrong' "$(cat "$WORK/tabs.log")"; fi
if assert_rec w-gptmax '{"thinking":"max","choiceLevel":"max","model":"openrouter/~openai/gpt-astra-latest","applied":null,"appliedSource":"niet geobserveerd"}'; then
	pass 'GPT/Astra max records applied unknown and unchanged policy'
else
	fail 'GPT/Astra max record wrong' "$(cat "$REC")"
fi


# ------------------------------------------- correction-round blockers B1-B6 --
export HOME="$home_deep"
hc_has() { grep -q -- "$1" "$WORK/hc.log"; }

new_case 'B1 automatic recovery refuses DeepSeek max from the existing record before any hc send or keys'
for delivery in pending failed draft; do
	reset_state
	printf '{"w-rec":{"slug":"w-rec","kind":"tab","space":"sp1","spaceName":"thinking","tab":"tb1","pane":"p1","terminal":"t1","cwd":"%s","mode":"bare","thinking":"max","choiceLevel":"max","model":"deepseek/deepseek-flash","modelProvider":"deepseek","modelId":"deepseek-flash","modelSource":".pi/agent/models.json","rule":"deepseek-reference","thinkingStatus":"started","spec":"%s/specs/w-rec.md","report":"%s/reports/w-rec.md","taskDelivery":"%s","deepseekMaxConsent":true}}\n' "$PRJ" "$SD" "$SD" "$delivery" >"$REC"
	printf '# Worker w-rec\n' >"$SD/specs/w-rec.md"
	OUT=$(timeout 30 "$DELEGATE" list 2>&1); RC=$?
	if [ "$RC" -eq 0 ]; then pass "list with DeepSeek max $delivery still prints"; else fail "list failed for $delivery: $OUT"; fi
	if hc_has '^send ' || hc_has '^keys '; then fail "recovery $delivery called hc send/keys for DeepSeek max" "$(cat "$WORK/hc.log")"; else pass "recovery $delivery made no hc send or hc keys call"; fi
	if assert_dec recover '{"decision":"refused"}'; then pass "recovery $delivery recorded refused decision"; else fail "missing refused recovery decision for $delivery" "$(cat "$DEC")"; fi
done
reset_state
printf '{"w-rec":{"slug":"w-rec","kind":"tab","space":"sp1","spaceName":"thinking","tab":"tb1","pane":"p1","terminal":"t1","cwd":"%s","mode":"bare","thinking":"max","choiceLevel":"max","model":"openrouter/~openai/gpt-astra-latest","modelProvider":"openrouter","modelId":"~openai/gpt-astra-latest","modelSource":".pi/agent/models.json","rule":"nearest-supported","thinkingStatus":"started","spec":"%s/specs/w-rec.md","report":"%s/reports/w-rec.md","taskDelivery":"pending"}}\n' "$PRJ" "$SD" "$SD" >"$REC"
printf '# Worker w-rec\n' >"$SD/specs/w-rec.md"
OUT=$(timeout 30 env HOME="$home_gpt" "$DELEGATE" list 2>&1); RC=$?
if [ "$RC" -eq 0 ] && hc_has '^send '; then pass 'neighbour GPT max recovery still delivers through hc send'; else fail 'GPT max recovery did not send' "$OUT" "$(cat "$WORK/hc.log")"; fi
reset_state
printf '{"w-draft":{"slug":"w-draft","kind":"tab","space":"sp1","spaceName":"thinking","tab":"tb1","pane":"p1","terminal":"t1","cwd":"%s","mode":"bare","thinking":"low","choiceLevel":"low","model":"deepseek/deepseek-flash","modelProvider":"deepseek","modelId":"deepseek-flash","modelSource":".pi/agent/models.json","rule":"deepseek-reference","thinkingStatus":"started","spec":"%s/specs/w-draft.md","report":"%s/reports/w-draft.md","taskDelivery":"draft"}}\n' "$PRJ" "$SD" "$SD" >"$REC"
printf '# Worker w-draft\n' >"$SD/specs/w-draft.md"
OUT=$(PI_TASK_VERIFY_TRIES=1 PI_TASK_VERIFY_PAUSE=0 HC_GET_JSON='{"state":"live","first_message":{"sent":false}}' timeout 30 "$DELEGATE" list 2>&1); RC=$?
if [ "$RC" -eq 0 ] && hc_has '^keys '; then pass 'neighbour non-max draft recovery still uses hc keys'; else fail 'draft recovery did not press keys' "$OUT" "$(cat "$WORK/hc.log")"; fi

new_case 'B2 unverifiable mappings refuse fail-closed and OpenRouter DeepSeek is detected'
home_missing="$WORK/home-missing"; mkdir -p "$home_missing/.pi/agent"
home_nosettings="$WORK/home-nosettings"; mkdir -p "$home_nosettings/.pi/agent"
home_bad="$WORK/home-bad"; mkdir -p "$home_bad/.pi/agent"
printf '{not json\n' >"$home_bad/.pi/agent/settings.json"
cp "$fixture" "$home_bad/.pi/agent/models.json"
home_badcat="$WORK/home-badcat"; mkdir -p "$home_badcat/.pi/agent"
printf '%s\n' '{"defaultProvider":"deepseek","defaultModel":"deepseek-flash"}' >"$home_badcat/.pi/agent/settings.json"
printf '{not json\n' >"$home_badcat/.pi/agent/models.json"
home_incomplete="$WORK/home-incomplete"; mkdir -p "$home_incomplete/.pi/agent"
printf '%s\n' '{"defaultProvider":"deepseek","defaultModel":"missing-model"}' >"$home_incomplete/.pi/agent/settings.json"
cp "$fixture" "$home_incomplete/.pi/agent/models.json"
home_noflag="$WORK/home-noflag"; mkdir -p "$home_noflag/.pi/agent"
printf '%s\n' '{"defaultProvider":"deepseek","defaultModel":"no-reasoning-flag"}' >"$home_noflag/.pi/agent/settings.json"
printf '{"providers":{"deepseek":{"models":[{"id":"no-reasoning-flag","thinkingLevelMap":{"max":"max"}}]}}}\n' >"$home_noflag/.pi/agent/models.json"
home_or="$WORK/home-or"; mkdir -p "$home_or/.pi/agent"
printf '%s\n' '{"defaultProvider":"openrouter","defaultModel":"~deepseek/deepseek-chat"}' >"$home_or/.pi/agent/settings.json"
printf '{"providers":{"openrouter":{"models":[{"id":"~deepseek/deepseek-chat","reasoning":true,"thinkingLevelMap":{"low":"low","high":"high","max":"max"}}]}}}\n' >"$home_or/.pi/agent/models.json"
for h in "$home_missing" "$home_nosettings" "$home_bad" "$home_badcat" "$home_incomplete" "$home_noflag"; do
	OUT=$(map_for "$h" max)
	if printf '%s' "$OUT" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);if(j.level!==""||j.deepseek!==null||!j.error)process.exit(1)})'; then
		pass "unverifiable mapping $(basename "$h") has empty level, null deepseek and an error"
	else
		fail "mapping did not fail closed for $(basename "$h")" "$OUT"
	fi
	if HOME="$h" bash -c '. "$1"; deepseek_max_needs_consent max' _ "$DELEGATE"; then
		pass "unknown mapping $(basename "$h") never authorizes max without consent"
	else
		fail "guard fail-open for $(basename "$h")"
	fi
done
OUT=$(map_for "$home_or" max)
if printf '%s' "$OUT" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);if(j.level!=="max"||j.deepseek!==true)process.exit(1)})'; then
	pass 'OpenRouter DeepSeek model is detected as deepseek:true'
else
	fail 'OpenRouter DeepSeek not detected' "$OUT"
fi
if HOME="$home_or" bash -c '. "$1"; deepseek_max_needs_consent max' _ "$DELEGATE"; then
	pass 'OpenRouter DeepSeek max needs consent in the guard'
else
	fail 'OpenRouter DeepSeek max guard was open'
fi
OUT=$(map_for "$home_gpt" max)
if printf '%s' "$OUT" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);if(j.level!=="max"||j.deepseek!==false)process.exit(1)})'; then
	pass 'proven non-DeepSeek keeps deepseek:false (distinct from unknown null)'
else
	fail 'GPT max no longer proves non-DeepSeek' "$OUT"
fi
reset_state
OUT=$(HOME="$home_missing" STUB_JEV_MODE=bare STUB_JEV_ROUTE=remote STUB_JEV_THINKING=medium STUB_JEV_DEFAULTS='' STUB_JEV_ANSWER_THINKING='' timeout 60 "$DELEGATE" spawn w-or2 --paths a.txt --cwd "$PRJ" --thinking max --thinking-reason 'manual max' "task w-or2" 2>&1); RC=$?
if [ "$RC" -ne 0 ] && tabs_empty; then pass 'spawn direct max with missing settings refuses without a tab'; else fail "missing-settings max spawn did not refuse: rc=$RC $OUT"; fi

new_case 'B3 whitespace-only consent and thinking reason are refused, not normalized to empty'
for label in tab cr lf mixed; do
	case $label in tab) ws=$'\t' ;; cr) ws=$'\r' ;; lf) ws=$'\n' ;; mixed) ws=$' \t\r\n ' ;; esac
	reset_state
	run_spawn bare remote medium '' '' "w-ws-$label" --paths a.txt --cwd "$PRJ" --thinking high --thinking-reason "$ws" "task w-ws"
	if [ "$RC" -ne 0 ] && tabs_empty; then pass "thinking-reason $label whitespace refused, no tab"; else fail "thinking-reason $label accepted: rc=$RC $OUT"; fi
	reset_state
	run_spawn bare remote max '' '' "w-wc-$label" --paths a.txt --cwd "$PRJ" --deepseek-max-consent "$ws" "task w-wc"
	if [ "$RC" -ne 0 ] && tabs_empty; then pass "consent $label whitespace refused, no tab"; else fail "consent $label accepted: rc=$RC $OUT"; fi
	case $OUT in *consent*) pass "consent $label refusal names consent" ;; *) fail "consent $label refusal reason missing" "$OUT" ;; esac
done

new_case 'B4 safe reasons are bounded categories and never echo task text, secrets or token case/spacing variants'
if [ "$(bash -c '. "$1"; safe_reason "taak: klant X BEARER dummy-123 password = test"' _ "$DELEGATE")" = recorded-category ]; then
	pass 'safe_reason literal task/secret text returns a fixed category'
else
	fail 'safe_reason echoed caller text'
fi
reset_state
run_spawn bare remote medium '' '' w-bearer --paths a.txt --cwd "$PRJ" --thinking high --thinking-reason 'taak: klant X BEARER dummy-123 password = test' "task w-bearer klant X"
if [ "$RC" -eq 0 ]; then pass 'spawn with task-like/reason-like text succeeds using bounded category'; else fail "spawn failed: $OUT"; fi
if node -e '
	const fs=require("fs");const rec=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))["w-bearer"]||{};
	const rows=fs.readFileSync(process.argv[2],"utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
	const fields=["modeReason","routeReason","thinkingReason","overrideReason","deepseekMaxConsentReason"];
	const raw=[...fields.map(k=>rec[k]),...rows.flatMap(r=>fields.map(k=>r[k]))].map(v=>String(v||"")).join("\n");
	const bad=/BEARER|dummy-123|password\s*=\s*test|klant X|taak:/i.test(raw);
	process.exit(bad?1:0)' "$REC" "$DEC"; then
	pass 'no task text, uppercase bearer, spaced password or token in reason fields'
else
	fail 'caller text or secret leaked into reason fields' "$(cat "$REC")" "$(cat "$DEC")"
fi
reset_state
run_spawn bare remote max '' '' w-bconsent --paths a.txt --cwd "$PRJ" --deepseek-max-consent 'Mark consent BEARER dummy-999 password = test task text' "task w-bconsent"
if [ "$RC" -eq 0 ] && node -e '
	const fs=require("fs");const rec=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))["w-bconsent"]||{};
	const rows=fs.readFileSync(process.argv[2],"utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
	const fields=["modeReason","routeReason","thinkingReason","overrideReason","deepseekMaxConsentReason"];
	const raw=[...fields.map(k=>rec[k]),...rows.flatMap(r=>fields.map(k=>r[k]))].map(v=>String(v||"")).join("\n");
	const bad=/BEARER|dummy-999|password\s*=\s*test|task text/i.test(raw);
	process.exit(bad?1:0)' "$REC" "$DEC"; then
	pass 'consent reason is a bounded category without raw caller prose'
else
	fail 'consent text leaked into reason fields or spawn failed' "$OUT" "$(cat "$REC")" "$(cat "$DEC")"
fi

new_case 'B5 refused spawn records refusal status, requested level, null choice and no executed override'
reset_state
run_spawn bare remote medium '' '' w-ref --paths a.txt --cwd "$PRJ" --thinking max --thinking-reason 'manual max' "task w-ref"
if [ "$RC" -ne 0 ] && tabs_empty; then pass 'refused max spawn still refused'; else fail "expected refusal rc=$RC $OUT"; fi
if assert_dec thinking '{"decision":"refused","thinkingStatus":"refused","requestedLevel":"max","choiceLevel":null,"applied":null,"thinkingOverridden":false,"requestedThinkingOverridden":true,"deepseekMaxConsent":false}'; then
	pass 'refused decision row separates requested level from executed choice/override'
else
	fail 'refused thinking decision fields wrong' "$(tail -1 "$DEC")"
fi
if node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(Object.keys(j).length===0?0:1)}catch{process.exit(1)}' "$REC"; then
	pass 'refused spawn has no worker record'
else
	fail 'refused spawn wrote a worker record' "$(cat "$REC")"
fi

new_case 'B6 restart uses one validated resolution for argv and record across model changes'
reset_state
printf '{"w-rs":{"slug":"w-rs","kind":"tab","space":"sp1","spaceName":"thinking","tab":"tb1","pane":"p1","terminal":"t1","cwd":"%s","mode":"bare","thinking":"xhigh","choiceLevel":"xhigh","model":"openrouter/~openai/gpt-astra-latest","modelProvider":"openrouter","modelId":"~openai/gpt-astra-latest","modelSource":".pi/agent/models.json","rule":"nearest-supported","thinkingStatus":"started","spec":"%s/specs/w-rs.md","report":"%s/reports/w-rs.md"}}\n' "$PRJ" "$SD" "$SD" >"$REC"
printf '# Worker w-rs\n' >"$SD/specs/w-rs.md"
OUT=$(timeout 30 env HOME="$home_deep" "$DELEGATE" wait w-rs --forever 2>&1); RC=$?
if tabs_has '--thinking high' && ! tabs_has '--thinking xhigh'; then pass 'GPT xhigh restarted under DeepSeek passes mapped high, not xhigh, in argv'; else fail 'restart argv not validated mapped level' "$OUT" "$(cat "$WORK/tabs.log")"; fi
if assert_rec w-rs '{"thinking":"high","choiceLevel":"high","model":"deepseek/deepseek-flash","modelProvider":"deepseek","modelId":"deepseek-flash","rule":"deepseek-reference","thinkingStatus":"started"}'; then
	pass 'restart record matches validated argv mapping'
else
	fail 'restart record not updated with validated resolution' "$(cat "$REC")"
fi
reset_state
printf '{"w-rsmax":{"slug":"w-rsmax","kind":"tab","space":"sp1","spaceName":"thinking","tab":"tb1","pane":"p1","terminal":"t1","cwd":"%s","mode":"bare","thinking":"max","choiceLevel":"max","model":"openrouter/~openai/gpt-astra-latest","modelProvider":"openrouter","modelId":"~openai/gpt-astra-latest","modelSource":".pi/agent/models.json","rule":"nearest-supported","thinkingStatus":"started","spec":"%s/specs/w-rsmax.md","report":"%s/reports/w-rsmax.md"}}\n' "$PRJ" "$SD" "$SD" >"$REC"
printf '# Worker w-rsmax\n' >"$SD/specs/w-rsmax.md"
OUT=$(timeout 30 env HOME="$home_deep" "$DELEGATE" wait w-rsmax --forever 2>&1); RC=$?
if [ "$RC" -ne 0 ] && tabs_empty; then pass 'GPT max record restarted under DeepSeek max refuses with no tab'; else fail "DeepSeek max restart not refused: rc=$RC $OUT tabs=$(cat "$WORK/tabs.log")"; fi

new_case 'resume uses the stored choice and does not silently recompute Jev-medium to Low'
reset_state
printf '{"w-rslow":{"slug":"w-rslow","kind":"tab","space":"sp1","spaceName":"thinking","tab":"tb1","pane":"p1","terminal":"t1","cwd":"%s","mode":"bare","thinking":"low","choiceLevel":"low","model":"deepseek/deepseek-flash","modelProvider":"deepseek","modelId":"deepseek-flash","modelSource":".pi/agent/models.json","rule":"deepseek-reference","thinkingStatus":"started","spec":"%s/specs/w-rslow.md","report":"%s/reports/w-rslow.md"}}\n' "$PRJ" "$SD" "$SD" >"$REC"
printf '# Worker w-rslow\n' >"$SD/specs/w-rslow.md"
OUT=$(timeout 30 "$DELEGATE" wait w-rslow --forever 2>&1); RC=$?
if tabs_has '--thinking low'; then pass 'stored Low resume keeps Low in argv'; else fail "stored Low resume failed: rc=$RC $OUT tabs=$(cat "$WORK/tabs.log")"; fi
if assert_rec w-rslow '{"thinking":"low","choiceLevel":"low","thinkingStatus":"started"}'; then
	pass 'stored Low resume record keeps Low'
else
	fail 'stored Low resume record wrong' "$(cat "$REC")"
fi
reset_state
printf '{"w-rsmed":{"slug":"w-rsmed","kind":"tab","space":"sp1","spaceName":"thinking","tab":"tb1","pane":"p1","terminal":"t1","cwd":"%s","mode":"bare","thinking":"medium","choiceLevel":"medium","model":"deepseek/deepseek-flash","modelProvider":"deepseek","modelId":"deepseek-flash","modelSource":".pi/agent/models.json","rule":"deepseek-reference","thinkingStatus":"started","spec":"%s/specs/w-rsmed.md","report":"%s/reports/w-rsmed.md"}}\n' "$PRJ" "$SD" "$SD" >"$REC"
printf '# Worker w-rsmed\n' >"$SD/specs/w-rsmed.md"
OUT=$(timeout 30 "$DELEGATE" wait w-rsmed --forever 2>&1); RC=$?
if tabs_has '--thinking high' && ! tabs_has '--thinking low'; then pass 'stored medium resume keeps existing High mapping, not the Jev-medium Low'; else fail "stored medium resume wrong: rc=$RC $OUT tabs=$(cat "$WORK/tabs.log")"; fi
if assert_rec w-rsmed '{"thinking":"high","choiceLevel":"high","thinkingStatus":"started"}'; then
	pass 'stored medium resume record uses validated high'
else
	fail 'stored medium resume record wrong' "$(cat "$REC")"
fi

printf '\n%s passed, %s failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
