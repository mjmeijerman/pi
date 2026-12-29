#!/usr/bin/env bash
# Regression tests for the local retention rescue (Radar Vol. 35 blip 29):
#   - bin/context-settings env emits explicit PI_CONTEXT_RETENTION=0 for new harness sessions
#     (Boss, Overleg and worker-tab), only for harness spaces, with a reversible switch;
#   - bin/pi-bare recognises Boss and Overleg (Overleg router active) while a real worker stays
#     worker and keeps PI_WORKER=1 for its write protections;
#   - tool budget, sandbox, guards and the 16k Overleg hard limit stay active, >16k is refused;
#   - a synthetic main task >48k tokens survives 20/20 with retention off (PI_CONTEXT_RETENTION=0);
#     the historical 0/20 with retention on is measured and logged only (Mark's test decision), and
#     an independent structural test pins that retention on drops the task tail until the
#     retainTail structural fix lands, when both 20/20 must hold.
# Everything uses synthetic space records and stubs under one mktemp -d: no network, no pi.
set -uo pipefail
unset AGENT_SLUG PI_WORKER PI_WORKER_PORT PI_WORKER_PORTS PI_SELF_LEARN PI_SELF_LEARN_SLUG \
	PI_DELEGATE_SLUG PI_BARE PI_SPACE_SLUG PI_SPACE_ROLE PI_CONTEXT_ROLE PI_CONTEXT_RETENTION \
	PI_CONTEXT_SAVINGS PI_CONTEXT_MAX_TOKENS PI_TOOL_CONTEXT_BUDGET PI_CONTEXT_USAGE_METER \
	PI_CONTEXT_READ_WINDOW PI_CONTEXT_MEMORY_WINDOW PI_CONTEXT_RETRIEVAL PI_CONTEXT_LOOP_GUARD \
	PI_CONTEXT_SKILL_ROUTING

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SETTINGS="$ROOT/bin/context-settings"
BARE="$ROOT/bin/pi-bare"
SANDBOXED="$ROOT/bin/pi-sandboxed"
for prog in "$SETTINGS" "$BARE" "$SANDBOXED"; do
	[ -x "$prog" ] || {
		printf 'FATAL: %s is missing or not executable\n' "$prog" >&2
		exit 1
	}
done

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
mkdir -p "$HOME" "$WORK/harness" "$WORK/other" "$WORK/bin" "$WORK/sessions" \
	"$WORK/root/state/spaces/harness" "$WORK/root/state/spaces/other"
printf '{"name":"harness","kind":"harness","project":"%s"}\n' "$WORK/harness" >"$WORK/root/state/spaces/harness/space.json"
printf '{"name":"other","kind":"project","project":"%s"}\n' "$WORK/other" >"$WORK/root/state/spaces/other/space.json"

cat >"$WORK/bin/pi" <<'STUB'
#!/usr/bin/env bash
if [ "${1:-}" = "auth" ]; then exit 0; fi
for v in PI_BARE PI_WORKER PI_CONTEXT_ROLE PI_SPACE_ROLE PI_CONTEXT_RETENTION PI_TOOL_CONTEXT_BUDGET \
	PI_CONTEXT_USAGE_METER PI_CONTEXT_READ_WINDOW PI_CONTEXT_MEMORY_WINDOW PI_CONTEXT_RETRIEVAL \
	PI_CONTEXT_LOOP_GUARD PI_CONTEXT_SKILL_ROUTING PI_CONTEXT_MAX_TOKENS AGENT_SLUG PI_WORKER_PORT \
	PI_WORKER_PORTS; do
	printf 'ENV %s=%s\n' "$v" "$(eval "printf '%s' \"\${$v-<unset>}\"")"
done
printf 'ARGV %s\n' "$*"
STUB
cat >"$WORK/bin/sandbox-stub" <<'STUB'
#!/usr/bin/env bash
printf 'SANDBOX PI_WORKER=%s PI_BARE=%s ARGS=%s\n' "${PI_WORKER-<unset>}" "${PI_BARE-<unset>}" "$*"
STUB
chmod +x "$WORK/bin/pi" "$WORK/bin/sandbox-stub"
export PI_BIN="$WORK/bin/pi"
export PI_BOSS_PISANDBOX="$WORK/bin/sandbox-stub"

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
run_settings() {
	OUT=$("$SETTINGS" "$@" 2>"$WORK/err")
	RC=$?
	ERR=$(cat "$WORK/err")
}
expect_rc() {
	if [ "$RC" -eq "$1" ]; then pass "exit $1"; else fail "expected exit $1, got $RC" "stdout: $OUT" "stderr: $ERR"; fi
}
expect_out() {
	case $OUT in
	*"$1"*) pass "stdout has '$1'" ;;
	*) fail "stdout is missing '$1'" "$OUT" ;;
	esac
}
expect_no_out() {
	case $OUT in
	*"$1"*) fail "stdout unexpectedly has '$1'" "$OUT" ;;
	*) pass "stdout does not have '$1'" ;;
	esac
}
run_bare() { # run_bare <cwd> [VAR=VALUE ...] [--] [args...]
	local cwd=$1 envs=() argv=()
	shift
	while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do
		case $1 in *=*) envs+=("$1") ;; *) argv+=("$1") ;; esac
		shift
	done
	[ "$#" -eq 0 ] || shift
	argv+=("$@")
	OUT=$(cd "$cwd" && env "${envs[@]+"${envs[@]}"}" "$BARE" "${argv[@]}" 2>"$WORK/err")
	RC=$?
	ERR=$(cat "$WORK/err")
}

new_case 'activation emits PI_CONTEXT_RETENTION=0 only for harness sessions and keeps everything else'
run_settings env --space harness --role boss
expect_rc 0
expect_no_out 'PI_CONTEXT_RETENTION='
expect_out 'export PI_TOOL_CONTEXT_BUDGET=1'
expect_out 'export PI_CONTEXT_LOOP_GUARD=1'
expect_out 'export PI_CONTEXT_MAX_TOKENS=120000'
run_settings set retention 0
expect_rc 0
expect_out 'retention=0'
run_settings show --space harness
expect_out 'retention=0 (global)'
for role in boss overleg worker; do
	run_settings env --space harness --role "$role"
	expect_rc 0
	expect_out 'export PI_CONTEXT_RETENTION=0'
	expect_out 'export PI_TOOL_CONTEXT_BUDGET=1'
	case $role in
	overleg) expect_out 'export PI_CONTEXT_MAX_TOKENS=16000' ;;
	*) expect_out 'export PI_CONTEXT_MAX_TOKENS=120000' ;;
	esac
done
run_settings env --space other --role boss
expect_rc 0
expect_no_out 'PI_CONTEXT_RETENTION'
expect_out 'export PI_TOOL_CONTEXT_BUDGET=1'
run_settings env --cwd "$WORK/harness" --role boss
expect_out 'export PI_CONTEXT_RETENTION=0'
run_settings env --cwd "$WORK/other" --role boss
expect_no_out 'PI_CONTEXT_RETENTION'
run_settings set retention 2
expect_rc 2

new_case 'launcher gives Boss and Overleg their role, worker stays worker, sandbox stays on'
run_bare "$WORK/harness" --session "$WORK/sessions/boss.jsonl" --thinking low
expect_rc 0
printf '%s\n' "$OUT" >"$WORK/env-boss.txt"
expect_out 'ENV PI_BARE=1'
expect_out 'ENV PI_WORKER=<unset>'
expect_out 'ENV PI_CONTEXT_ROLE=boss'
expect_out 'ENV PI_SPACE_ROLE=boss'
expect_out 'ENV PI_CONTEXT_RETENTION=0'
expect_out 'ENV PI_TOOL_CONTEXT_BUDGET=1'
expect_out 'ENV PI_CONTEXT_LOOP_GUARD=1'
expect_out 'ENV PI_CONTEXT_MAX_TOKENS=120000'

run_bare "$WORK/harness" --session "$WORK/sessions/overleg.jsonl" --thinking low
expect_rc 0
printf '%s\n' "$OUT" >"$WORK/env-overleg.txt"
expect_out 'ENV PI_WORKER=<unset>'
expect_out 'ENV PI_CONTEXT_ROLE=overleg'
expect_out 'ENV PI_SPACE_ROLE=overleg'
expect_out 'ENV PI_CONTEXT_RETENTION=0'
expect_out 'ENV PI_TOOL_CONTEXT_BUDGET=1'
expect_out 'ENV PI_CONTEXT_MAX_TOKENS=16000'

run_bare "$WORK/harness" AGENT_SLUG=wrk1 PI_WORKER_PORT=3410 PI_WORKER_PORTS=3419 --thinking low --session "$WORK/sessions/boss.jsonl"
expect_rc 0
printf '%s\n' "$OUT" >"$WORK/env-worker.txt"
expect_out 'ENV PI_WORKER=1'
expect_out 'ENV PI_CONTEXT_ROLE=worker'
expect_out 'ENV PI_SPACE_ROLE=worker'
expect_out 'ENV PI_CONTEXT_RETENTION=0'
expect_out 'ENV PI_TOOL_CONTEXT_BUDGET=1'
expect_out 'ENV PI_CONTEXT_MAX_TOKENS=120000'

OUT=$(cd "$WORK/harness" && env AGENT_SLUG=wrk2 PI_WORKER_PORT=3410 PI_WORKER_PORTS=3419 "$SANDBOXED" --thinking low 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_rc 0
expect_out 'SANDBOX PI_WORKER=1'
expect_out '-- --thinking low'

new_case 'rollback removes the explicit retention opt-out and restores the default'
run_settings unset retention
expect_rc 0
run_settings show --space harness
expect_out 'retention=1 (default)'
run_settings env --space harness --role boss
expect_no_out 'PI_CONTEXT_RETENTION'
expect_out 'export PI_TOOL_CONTEXT_BUDGET=1'
run_bare "$WORK/harness" --session "$WORK/sessions/boss.jsonl" --thinking low
expect_rc 0
expect_out 'ENV PI_CONTEXT_RETENTION=<unset>'
expect_out 'ENV PI_CONTEXT_ROLE=boss'
expect_out 'ENV PI_TOOL_CONTEXT_BUDGET=1'
run_settings env --space other --role overleg
expect_out 'export PI_CONTEXT_MAX_TOKENS=16000'

new_case 'router role truth, 16k refusal, tool budget and the >48k replay measurement'
cat >"$WORK/verify.mjs" <<'JS'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const [root, bossFile, overlegFile, workerFile] = process.argv.slice(2);
const limits = await import(`${root}/agent/extensions/lib/context-limits.ts`);
const router = await import(`${root}/agent/extensions/overleg-router.ts`);
const budget = await import(`${root}/agent/extensions/lib/overleg-budget.ts`);
const tcb = await import(`${root}/agent/extensions/tool-context-budget.ts`);
const marker = await import(`${root}/agent/extensions/lib/not-boss-marker.ts`);
const fake = await import(`${root}/agent/extensions/__tests__/helpers/fake-pi.ts`);

function loadEnv(file) {
	const env = {};
	for (const line of readFileSync(file, "utf8").trim().split("\n")) {
		if (!line.startsWith("ENV ")) continue;
		const body = line.slice(4);
		const at = body.indexOf("=");
		const key = body.slice(0, at);
		const value = body.slice(at + 1);
		if (value !== "<unset>") env[key] = value;
	}
	return env;
}
const boss = loadEnv(bossFile);
const overleg = loadEnv(overlegFile);
const worker = loadEnv(workerFile);

// Roles: Boss and Overleg are recognised, Overleg router active; worker stays worker.
assert.equal(boss.PI_WORKER, undefined);
assert.equal(limits.roleSignal(boss), "boss");
assert.equal(limits.retentionRole(boss, "/s/boss.jsonl"), "boss");
assert.equal(router.routingEnabled(boss), true);
assert.equal(router.isOverlegRole(boss, "/s/boss.jsonl"), false);
assert.equal(marker.notABossMarker(boss), "");

assert.equal(overleg.PI_WORKER, undefined);
assert.equal(overleg.PI_SPACE_ROLE, "overleg");
assert.equal(limits.roleSignal(overleg), "overleg");
assert.equal(router.routingEnabled(overleg), true);
assert.equal(router.isOverlegRole(overleg, "/s/overleg.jsonl"), true);
assert.equal(router.isOverlegRole(overleg), true);

assert.equal(worker.PI_WORKER, "1");
assert.equal(limits.roleSignal(worker), "worker");
assert.equal(marker.notABossMarker(worker), "AGENT_SLUG");
assert.equal(router.routingEnabled(worker), true);
assert.equal(router.isOverlegRole(worker, "/s/overleg.jsonl"), false);

// The Overleg router really acts on an Overleg session and stays quiet on Boss/worker.
const ASTRA = { provider: "openai", id: "gpt-6.3-astra" };
const DEEPSEEK = { provider: "deepseek", id: "deepseek-flash" };
async function routerCalls(env, sessionFile) {
	const models = new Map([["openai/gpt-6.3-astra", ASTRA], ["deepseek/deepseek-flash", DEEPSEEK]]);
	const registry = {
		find: (p, id) => models.get(`${p}/${id}`),
		getError: () => undefined,
		getProviderAuthStatus: () => ({ configured: true, source: "stored" }),
		isUsingOAuth: () => true,
	};
	const calls = [];
	const fakePi = fake.createFakePi({
		async setModel(model) {
			calls.push(model);
			return true;
		},
		getAllTools: () => [],
	});
	const bundle = fake.createFakeCtx({
		model: DEEPSEEK,
		thinkingLevel: "high",
		modelRegistry: registry,
		getSystemPrompt: () => "sys",
		sessionManager: { getSessionFile: () => sessionFile, buildSessionProjection: () => ({ messages: [] }) },
	});
	router.createOverlegRouter(fakePi.pi, { env, argv: ["pi", "--session", sessionFile], now: () => 1000 });
	await fakePi.emit("input", { source: "interactive", text: "hallo" }, bundle.ctx);
	await fakePi.emit("turn_start", {}, bundle.ctx);
	return calls;
}
const overlegCalls = await routerCalls(overleg, "/s/overleg.jsonl");
assert.ok(overlegCalls.some((m) => m.provider === "openai" && m.id === "gpt-6.3-astra"), "Overleg-router must switch an Overleg turn to Astra");
assert.equal((await routerCalls(boss, "/s/boss.jsonl")).length, 0);
assert.equal((await routerCalls(worker, "/s/overleg.jsonl")).length, 0);

// Retention opt-out turns the ladder off while tool budget stays active.
assert.equal(limits.retentionEnabled(boss), false);
assert.equal(tcb.isEnabled(boss), true);
assert.equal(tcb.readBudget(boss).enabled, true);

// >16k is refused on the Overleg hard limit even with retention off.
const refused = budget.fitAstraRequest({
	parts: { system: { huge: "x".repeat(70000) }, tools: [], messages: [] },
	limitTokens: budget.ASTRA_MAX_TOKENS,
	summarize: budget.condenseOm,
});
assert.equal(budget.ASTRA_MAX_TOKENS, 16000);
assert.equal(refused.allowed, false);
assert.equal(refused.reason, "request-too-large");
assert.ok(refused.finalTokens > 16000);

// Synthetic main task >48k tokens: replay with retention (ladder active) loses the task tail 0/20;
// without retention (the launcher env PI_CONTEXT_RETENTION=0) the task survives 20/20. Per Mark's
// test decision the historical 0/20 is measured and logged only; 20/20 without retention is
// required, and the structural defect is pinned by its own independent test below (red for the
// structure, not for the historical count — after the retainTail fix it flips with onPass 20/20).
const MARKER = "MAIN-TASK-TAIL-9f3a";
const mainTask = "Mission: synthetic main task >48k tokens\n" + "x".repeat(196000) + "\n" + MARKER;
const messages = [{ role: "user", content: mainTask }];
const withRetentionEnv = { ...boss };
delete withRetentionEnv.PI_CONTEXT_RETENTION;
const onOptions = limits.readRetentionOptions(withRetentionEnv, "/s/boss.jsonl");
const offOptions = limits.readRetentionOptions(boss, "/s/boss.jsonl");
assert.equal(limits.payloadTokens(messages) > 48000, true);
const textOf = (r) => r.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
// Independent red structural test: with retention on, one deterministic replay already drops the
// main task tail. It is not the historical 0/20 count — it fails for the structure and must be
// flipped to "kept" together with onPass 20/20 when retainTail itself is fixed.
assert.equal(
	textOf(limits.retainTail(messages, onOptions)).includes(MARKER),
	false,
	"structural: retention on drops the main task tail",
);
let onPass = 0;
let offPass = 0;
for (let i = 0; i < 20; i += 1) {
	if (textOf(limits.retainTail(messages, onOptions)).includes(MARKER)) onPass += 1;
	if (textOf(limits.retainTail(messages, offOptions)).includes(MARKER)) offPass += 1;
}
console.log(`retention replay main task >48k: with retention ${onPass}/20, without retention ${offPass}/20`);
assert.equal(offPass, 20);
JS
OUT=$(node "$WORK/verify.mjs" "$ROOT" "$WORK/env-boss.txt" "$WORK/env-overleg.txt" "$WORK/env-worker.txt" 2>&1)
RC=$?
ERR=$OUT
if [ "$RC" -eq 0 ]; then
	pass 'node role/router/16k/replay checks pass'
	printf '%s\n' "$OUT" | sed 's/^/     /'
	case $OUT in
	*'without retention 20/20'*) pass 'replay measurement keeps without retention 20/20' ;;
	*) fail 'replay measurement missing without retention 20/20' "$OUT" ;;
	esac
else
	fail 'node role/router/16k/replay checks failed' "$OUT"
fi

printf '\n%s: %d passed, %d failed\n' "${0##*/}" "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
