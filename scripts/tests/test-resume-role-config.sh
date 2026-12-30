#!/usr/bin/env bash
# test-resume-role-config — after a reboot the reliably registered role travels on the resume line
# and reaches the real context settings, meter and compaction trigger.
#
# Radar basis: #29 harness quality evaluation (measured, not felt).
#
# The live failure: after a reboot the harness Overleg tab (`t3nj`, a timestamp session, not
# overleg.jsonl) was resumed with its plain argv and no role at all, so bin/pi-bare fell back to
# Boss and the Overleg session ran with 120000 instead of the harness 64000. This suite proves the
# fix offline, end to end, from the restore fixture to the real extension modules:
#
#   1. A realistic restore path: a hermetic space-record folder (`harness`, id equal to the
#      entry's `space`, with `overleg_tab`/`overleg_terminals`/`overleg_argv` and
#      `boss_claim.tab`/`uberboss_tab`/`terminals`/`boss_argv`) and resume entries shaped like the
#      live ones (mode plain, labels `harness / Overleg` / `harness / Boss`, timestamp sessions).
#   2. The real `scripts/herdr-resume.mjs` is run with a stub `hc` core; the exact line it typed
#      for each entry is what this suite then executes, unchanged, in a clean child.
#   3. The line runs the real `bin/pi-bare` and `bin/context-settings` (no sandbox, no live
#      state) and ends in a stub `pi` (`PI_BIN`) that runs a probe against the real extension
#      modules: `agent/extensions/context-loop-guard.ts`, `context-usage-meter.ts` and
#      `agent/extensions/lib/context-limits.ts` — reading the process environment the launcher
#      produced and measuring the actual compaction request boundary (one token below and on it).
#
# Covers S1-S8 of state/spaces/harness/specs/overleg-role-restore.md:
#   S1 POSIX official Overleg on a timestamp session (both role vars, 64000 meter and trigger);
#   S2 PowerShell: pure structure tests always, the real pwsh/powershell execution test when the
#      host has it (a missing host is reported as SKIP/ONBEWEZEN, never counted green);
#   S3 Werk-Boss 120000; S4 unregistered/Tijdelijk overleg 120000 via the fallback;
#   S5 unregistered, conflicting, duplicate, empty/whitespace registration fail closed;
#   S6 worker markers keep 180000; S7 valid overrides and one-off PI_CONTEXT_MAX_TOKENS;
#   S8 exactly one --session per entry shape and cmd.exe carries no role environment.
#
# No network, no model call, no real tabs, sessions or state; temporary folders and env only.
set -uo pipefail

ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
RESUME="$ROOT/scripts/herdr-resume.mjs"
TERMINAL="$ROOT/scripts/herdr-terminal.mjs"
GUARD="$ROOT/agent/extensions/context-loop-guard.ts"
METER="$ROOT/agent/extensions/context-usage-meter.ts"
LIMITS="$ROOT/agent/extensions/lib/context-limits.ts"

WORK=$(mktemp -d "${TMPDIR:-/tmp}/resume-role-XXXXXX") || exit 2
trap 'rm -rf -- "$WORK"' EXIT
export PI_SPACE_ROOT="$WORK/root"
STATE="$PI_SPACE_ROOT/state"
mkdir -p "$STATE/spaces/harness" "$STATE/spaces/demo" "$STATE/spaces/conflict" \
	"$STATE/spaces/dup-a" "$STATE/spaces/dup-b" \
	"$WORK/harness" "$WORK/proj" "$WORK/conflict" "$WORK/dup" "$WORK/home" "$WORK/stub" "$WORK/sessions" "$WORK/entries"

SESSION_OVERLEG="$WORK/sessions/2026-12-30T06-35-35-414Z_01a2c156-a.jsonl"
SESSION_BOSS="$WORK/sessions/2026-12-30T06-35-35-414Z_01a2c156-b.jsonl"
SESSION_TIME="$WORK/sessions/2026-12-30T06-35-35-414Z_01a2c156-c.jsonl"
SESSION_WORKER="$WORK/sessions/2026-12-30T06-35-35-414Z_01a2c156-d.jsonl"
SESSION_CONFLICT="$WORK/sessions/2026-12-30T06-35-35-414Z_01a2c156-e.jsonl"
SESSION_WRONG="$WORK/sessions/2026-12-30T06-35-35-414Z_01a2c156-f.jsonl"
for s in "$SESSION_OVERLEG" "$SESSION_BOSS" "$SESSION_TIME" "$SESSION_WORKER" "$SESSION_CONFLICT" "$SESSION_WRONG"; do
	printf '{"role":"user","content":"resume fixture"}\n' >"$s"
done
OVERLEG_JSONL="$WORK/sessions/overleg.jsonl"
: >"$OVERLEG_JSONL"

record_argv() { printf '"%s/bin/pi-bare","--provider","openai","--model","gpt-6.3-astra","--thinking","medium","--session","%s"' "$ROOT" "$1"; }

printf '{"name":"harness","id":"sp1","kind":"harness","project":"%s","boss":"Boss","overleg":"Overleg","boss_argv":[%s],"overleg_argv":[%s],"terminals":["t3my"],"overleg_terminals":["t3cy"],"overleg_tab":"tb-overleg","boss_claim":{"tab":"tb-boss"},"uberboss_tab":"tb-boss"}\n' \
	"$WORK/harness" "$(record_argv "$WORK/sessions/boss.jsonl")" "$(record_argv "$OVERLEG_JSONL")" \
	>"$STATE/spaces/harness/space.json"
printf '{"retention":0,"overleg_max_context_tokens":64000}\n' >"$STATE/spaces/harness/context-settings.json"
printf '{"name":"demo","id":"sp2","kind":"project","project":"%s","boss":"Boss","overleg":"Overleg","boss_argv":[%s],"overleg_argv":[%s],"terminals":["t4my"],"overleg_terminals":["t4cy"],"overleg_tab":"tb-demo-overleg","boss_claim":{"tab":"tb-demo-boss"},"uberboss_tab":"tb-demo-boss"}\n' \
	"$WORK/proj" "$(record_argv "$WORK/sessions/boss.jsonl")" "$(record_argv "$OVERLEG_JSONL")" \
	>"$STATE/spaces/demo/space.json"
printf '{"name":"conflict","id":"sp9","kind":"project","project":"%s","boss":"Boss","overleg":"Overleg","boss_argv":[%s],"overleg_argv":[%s],"terminals":["t5c"],"overleg_terminals":["t5c"],"overleg_tab":"tb-conflict","boss_claim":{"tab":"tb-conflict"},"uberboss_tab":"tb-conflict"}\n' \
	"$WORK/conflict" "$(record_argv "$WORK/sessions/boss.jsonl")" "$(record_argv "$OVERLEG_JSONL")" \
	>"$STATE/spaces/conflict/space.json"
for dup in dup-a dup-b; do
	printf '{"name":"%s","id":"sp-dup","kind":"project","project":"%s","boss_argv":[%s],"overleg_argv":[%s],"terminals":["t9my"],"overleg_terminals":["t9cy"],"overleg_tab":"tb-dup-overleg","boss_claim":{"tab":"tb-dup-boss"},"uberboss_tab":"tb-dup-boss"}\n' \
		"$dup" "$WORK/dup" "$(record_argv "$WORK/sessions/boss.jsonl")" "$(record_argv "$OVERLEG_JSONL")" \
		>"$STATE/spaces/$dup/space.json"
done

# Stub hc: a live recovered shell until the first send, then a running pi; every call is logged.
cat >"$WORK/stub/hc" <<'STUB'
#!/usr/bin/env node
const fs = require("node:fs");
const log = process.env.FAKE_HC_LOG;
const calls = fs.existsSync(log) ? JSON.parse(fs.readFileSync(log, "utf8")) : [];
const args = process.argv.slice(2);
calls.push(args);
fs.writeFileSync(log, JSON.stringify(calls));
if (args[0] === "server") { process.stdout.write(JSON.stringify({ core: { id: "scratch" }, live: 1 })); process.exit(0); }
if (args[0] === "ls") {
	const known = ["t3cy", "t3my", "t3tmp", "t3w", "t3c", "t4my", "t4cy", "t5c", "t9cy", "t9my"];
	process.stdout.write(JSON.stringify({ terminals: known.map((address) => ({ address })) }));
	process.exit(0);
}
if (args[0] === "get") {
	const sent = calls.filter((call) => call[0] === "send").length;
	if (sent > 0) {
		process.stdout.write(JSON.stringify({ state: "live", argv: ["pi"], foreground: { argv: ["pi"], name: "pi", pid: 1 } }));
		process.exit(0);
	}
	const shell = process.env.FAKE_HC_SHELL === "cmd"
		? ["C:\\WINDOWS\\system32\\cmd.exe"]
		: ["/usr/bin/zsh"];
	process.stdout.write(JSON.stringify({ state: "live", argv: shell, foreground: { argv: shell, name: shell[0], pid: process.pid } }));
	process.exit(0);
}
if (args[0] === "send") { process.stdout.write(JSON.stringify({ sent: true })); process.exit(0); }
process.exit(2);
STUB

# Stub pi (`PI_BIN`) as the final launcher: answers the Boss Astra credential metadata check and
# runs the probe in the exact environment the resume line and bin/pi-bare produced.
cat >"$WORK/stub/pi" <<'STUB'
#!/usr/bin/env bash
if [ "${1:-} ${2:-}" = "auth check" ]; then
	printf '{"status":"ready","authType":"oauth"}\n'
	exit 0
fi
session=""
prev=""
for a in "$@"; do
	if [ "$prev" = "--session" ]; then session=$a; fi
	prev=$a
done
exec node "$PROBE" "$GUARD" "$METER" "$LIMITS" "$PWD" "$session"
STUB
# A plain tab's own launcher (no wrapper): the same probe, no pi-bare.
cat >"$WORK/stub/plain-cli.js" <<'STUB'
#!/usr/bin/env bash
session=""
prev=""
for a in "$@"; do
	if [ "$prev" = "--session" ]; then session=$a; fi
	prev=$a
done
exec node "$PROBE" "$GUARD" "$METER" "$LIMITS" "$PWD" "$session"
STUB
chmod +x "$WORK/stub/hc" "$WORK/stub/pi" "$WORK/stub/plain-cli.js"

# The probe: what the final launcher's process environment really means.
cat >"$WORK/probe.mjs" <<'JS'
import { pathToFileURL } from "node:url";

const [guardPath, meterPath, limitsPath, cwd, sessionFile] = process.argv.slice(2);
const guard = await import(pathToFileURL(guardPath).href);
const meter = await import(pathToFileURL(meterPath).href);
const limits = await import(pathToFileURL(limitsPath).href);

function ctxOf(tokens) {
	return {
		cwd,
		model: { contextWindow: 400000 },
		ui: { notify() {}, setStatus() {} },
		isIdle: () => true,
		hasPendingMessages: () => false,
		getContextUsage: () => (tokens === null ? undefined : { tokens }),
		sessionManager: {
			getSessionId: () => "probe-session",
			getBranch: () => [],
			getEntries: () => [],
			getSessionFile: () => sessionFile,
			getCwd: () => cwd,
		},
	};
}

const policy = guard.policyForSession(ctxOf(0), process.env);
const threshold = policy.thresholdTokens;
const cfg = meter.readConfig(process.env);
const state = limits.stateDir(process.env);
const slug = limits.resolveSpaceSlug(state, cwd, process.env);
const settings = limits.readContextSettings(state, slug);
const limitsRole = limits.roleForSession(sessionFile, process.env);
const tokenLimit = limits.tokenLimitFor(settings, limitsRole);

async function compactionsAt(tokens) {
	const handlers = new Map();
	const pi = {
		on(event, fn) {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(fn);
		},
		registerCommand() {},
		sendMessage() {},
	};
	guard.default(pi, {});
	const calls = [];
	const ctx = ctxOf(tokens);
	ctx.compact = (opts) => calls.push(opts ?? {});
	const emit = async (event, payload) => {
		for (const fn of handlers.get(event) ?? []) await fn(payload, ctx);
	};
	await emit("turn_end", { entries: [], continue: false, outcome: "completed" });
	await emit("agent_settled", { type: "agent_settled", aborted: false });
	return calls.length;
}

const below = await compactionsAt(threshold - 1);
const at = await compactionsAt(threshold);
process.stdout.write(
	JSON.stringify({
		role: guard.sessionRole(process.env, sessionFile),
		envRole: process.env.PI_CONTEXT_ROLE ?? null,
		spaceRole: process.env.PI_SPACE_ROLE ?? null,
		workerEnv: process.env.PI_WORKER ?? null,
		agentSlug: process.env.AGENT_SLUG ?? null,
		maxTokens: process.env.PI_CONTEXT_MAX_TOKENS ?? null,
		threshold,
		meterInput: cfg.limits.input,
		meterTotal: cfg.limits.total,
		meterRole: meter.resolveRole(process.env),
		limitsRole,
		slug,
		tokenLimit,
		limitsLine: limits.limitsLine(settings),
		sessionBase: String(sessionFile ?? "").split("/").pop(),
		below,
		at,
	}) + "\n",
);
JS

for f in "$STATE/spaces/harness/space.json" "$STATE/spaces/demo/space.json" "$STATE/spaces/conflict/space.json" \
	"$STATE/spaces/harness/context-settings.json" "$WORK/stub/hc" "$WORK/stub/pi" "$WORK/stub/plain-cli.js" "$WORK/probe.mjs"; do
	if [ ! -s "$f" ]; then
		printf 'FATAL: fixture %s is missing or empty\n' "$f" >&2
		exit 1
	fi
done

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

field() { node -e 'const o=JSON.parse(process.argv[1]);const k=process.argv[2];process.stdout.write(String(k.split(".").reduce((a,p)=>a==null?a:a[p],o)))' "$1" "$2"; }

# run_resume <entry-json> [posix|cmd] — run the real restore script on one entry; leaves the log in
# $WORK/last-resume.log and the send calls in $WORK/hc-calls.json.
run_resume() {
	local entry="$1" shell="${2:-posix}"
	rm -rf -- "$WORK/entries"
	mkdir -p -- "$WORK/entries"
	printf '%s\n' "$entry" >"$WORK/entries/t.json"
	printf '[]\n' >"$WORK/hc-calls.json"
	PATH="$WORK/stub:$PATH" \
		PI_HERDR_RESUME_DIR="$WORK/entries" \
		PI_HERDR_RESUME_SPACES="$STATE/spaces" \
		PI_HERDR_RESUME_WAIT_MS=0 \
		PI_HERDR_RESUME_ENTRY_MS=0 \
		PI_HERDR_RESUME_START_MS=1500 \
		FAKE_HC_LOG="$WORK/hc-calls.json" \
		FAKE_HC_SHELL="$shell" \
		node "$RESUME" >"$WORK/last-resume.log" 2>&1
}
send_count() {
	node -e 'const fs=require("node:fs");const c=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(String(c.filter(x=>x[0]==="send").length))' "$WORK/hc-calls.json"
}
sent_line() {
	node -e 'const fs=require("node:fs");const c=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const s=c.filter(x=>x[0]==="send");process.stdout.write(s.length?s[0][2]:"")' "$WORK/hc-calls.json"
}
# resume_line <entry-json> [posix|cmd] — the exact line the restore script typed; fails loudly
# when it typed none or more than one.
resume_line() {
	run_resume "$1" "${2:-posix}"
	local n
	n=$(send_count)
	if [ "$n" != 1 ]; then
		fail "the restore script must type exactly one line (got $n)" "$(cat "$WORK/last-resume.log")"
		printf ''
		return 1
	fi
	sent_line
}
resume_none() {
	run_resume "$1" "${2:-posix}"
	local n
	n=$(send_count)
	if [ "$n" != 0 ]; then
		fail "expected no send for a skipped/doubtful entry (got $n)" "$(sent_line)"
		return 1
	fi
	return 0
}

# run_line <line> <cwd> [VAR=VALUE ...] — execute the typed line unchanged in a clean child with
# the stub pi as the final launcher and the hermetic space root. Prints the probe's JSON line.
run_line() {
	local line="$1" cwd="$2"
	shift 2
	(
		cd "$cwd" || exit 2
		env -i \
			HOME="$WORK/home" \
			PATH="$(dirname "$(command -v node)"):$WORK/stub:/usr/bin:/bin" \
			PI_SPACE_ROOT="$PI_SPACE_ROOT" \
			PI_BIN="$WORK/stub/pi" \
			PROBE="$WORK/probe.mjs" \
			GUARD="$GUARD" \
			METER="$METER" \
			LIMITS="$LIMITS" \
			"$@" \
			bash -c "$line"
	)
}

line_role_env() { # <line> — the explicit PI_CONTEXT_ROLE on the line, or empty.
	node -e 'const m=/PI_CONTEXT_ROLE=([A-Za-z0-9_-]+)/.exec(process.argv[1]);process.stdout.write(m?m[1]:"")' "$1"
}
session_count() {
	node -e 'process.stdout.write(String((process.argv[1].match(/--session\b/g)||[]).length))' "$1"
}
expect() {
	local got
	got=$(field "$1" "$2")
	if [ "$got" = "$3" ]; then
		pass "$2 = $3"
	else
		fail "$2: expected $3, got $got" "$1"
	fi
}

# --------------------------------------------------------------------------- S1 POSIX Overleg ---
new_case "S1 official Overleg with a timestamp session, registered by tab and terminal"
LINE=$(resume_line "$(printf '{"version":1,"terminal":"t3cy","tab":"tb-overleg","space":"sp1","mode":"plain","cwd":"%s","session_path":"%s","session_id":"s1","argv":["/stale/cli.js"],"labels":{"herdr.space":"sp1","herdr.tab":"tb-overleg","where":"harness / Overleg"}}' "$WORK/harness" "$SESSION_OVERLEG")")
case $LINE in
"exec /usr/bin/env PI_CONTEXT_ROLE=overleg PI_SPACE_ROLE=overleg $ROOT/bin/pi-bare "*) pass "the line carries both role variables before bin/pi-bare" ;;
*) fail "the line must carry PI_CONTEXT_ROLE and PI_SPACE_ROLE=overleg" "$LINE" ;;
esac
[ "$(session_count "$LINE")" = 1 ] && pass "exactly one --session" || fail "exactly one --session" "$LINE"
case $LINE in
*"--session $SESSION_OVERLEG") pass "the timestamp session is the one resumed" ;;
*) fail "the timestamp session is the one resumed" "$LINE" ;;
esac
case $LINE in
*overleg.jsonl*) fail "the session must not be rewritten to overleg.jsonl" "$LINE" ;;
*) pass "overleg.jsonl is not substituted for the timestamp session" ;;
esac
OUT=$(run_line "$LINE" "$WORK/harness")
expect "$OUT" role overleg
expect "$OUT" envRole overleg
expect "$OUT" spaceRole overleg
expect "$OUT" maxTokens 64000
expect "$OUT" threshold 64000
expect "$OUT" meterInput 64000
expect "$OUT" meterTotal 64000
expect "$OUT" limitsRole overleg
expect "$OUT" tokenLimit 64000
expect "$OUT" limitsLine "limiet 120k · Overleg 64k"
expect "$OUT" slug harness
expect "$OUT" sessionBase "$(basename "$SESSION_OVERLEG")"
expect "$OUT" below 0
expect "$OUT" at 1

new_case "S1 official Overleg registered only by its terminal still gets the explicit role"
LINE=$(resume_line "$(printf '{"version":1,"terminal":"t3cy","tab":"tb-unrelated","space":"sp1","mode":"plain","cwd":"%s","session_path":"%s","session_id":"s1","argv":["/stale/cli.js"],"labels":{"herdr.space":"sp1","herdr.tab":"tb-unrelated"}}' "$WORK/harness" "$SESSION_OVERLEG")")
if [ "$(line_role_env "$LINE")" = overleg ]; then pass "terminal registration gives overleg"; else fail "terminal registration must give overleg" "$LINE"; fi
OUT=$(run_line "$LINE" "$WORK/harness")
expect "$OUT" role overleg
expect "$OUT" maxTokens 64000
expect "$OUT" below 0
expect "$OUT" at 1

new_case "S1 official Overleg started from a shell with worker markers still gets overleg at 64000"
LINE=$(resume_line "$(printf '{"version":1,"terminal":"t3cy","tab":"tb-overleg","space":"sp1","mode":"plain","cwd":"%s","session_path":"%s","session_id":"s1","argv":["/stale/cli.js"],"labels":{"herdr.space":"sp1","herdr.tab":"tb-overleg"}}' "$WORK/harness" "$SESSION_OVERLEG")")
OUT=$(run_line "$LINE" "$WORK/harness" AGENT_SLUG=other-worker PI_WORKER=1 PI_WORKER_PORT=3450 PI_WORKER_PORTS=3459)
expect "$OUT" role overleg
expect "$OUT" envRole overleg
expect "$OUT" maxTokens 64000
expect "$OUT" threshold 64000

# ------------------------------------------------------------------------------ S2 PowerShell ---
new_case "S2 PowerShell pure string and structure checks (always run)"
PURE=$(node --input-type=module -e '
import { pathToFileURL } from "node:url";
const { resumeLine } = await import(pathToFileURL(process.argv[1]).href);
const facts = { state: "live", foreground: { argv: ["C:\\Program Files\\PowerShell\\7\\pwsh.exe"] } };
const cmdFacts = { state: "live", foreground: { argv: ["C:\\WINDOWS\\system32\\cmd.exe"] } };
const entry = { argv: ["C:\\stub.js"], session_path: "C:\\s.jsonl" };
const role = resumeLine(entry, facts, "overleg");
const none = resumeLine(entry, facts);
const invalid = resumeLine(entry, facts, "admin");
const boss = resumeLine(entry, facts, "boss");
const cmdPlain = resumeLine(entry, cmdFacts);
const cmdRole = resumeLine(entry, cmdFacts, "overleg");
process.stdout.write(JSON.stringify({
  startsBlock: role.startsWith("& { "),
  hasTry: role.includes("try { "),
  savesBeforeSet: role.indexOf("$piResumeRoleCtxSet=$false") < role.indexOf("try { "),
  savesBoth: role.includes("if (Test-Path Env:PI_CONTEXT_ROLE) { $piResumeRoleCtx=$env:PI_CONTEXT_ROLE; $piResumeRoleCtxSet=$true }") && role.includes("if (Test-Path Env:PI_SPACE_ROLE) { $piResumeRoleSpace=$env:PI_SPACE_ROLE; $piResumeRoleSpaceSet=$true }"),
  changedAfterInventory: role.includes("$piResumeRoleChanged=$false") && role.indexOf("$piResumeRoleSpaceSet=$true") < role.indexOf("$piResumeRoleChanged=$true") && role.indexOf("$piResumeRoleChanged=$true") < role.indexOf("$env:PI_CONTEXT_ROLE="),
  setsInside: role.includes("$env:PI_CONTEXT_ROLE=\x27overleg\x27; $env:PI_SPACE_ROLE=\x27overleg\x27; & "),
  keepsExit: role.includes("$piResumeRoleExit=$LASTEXITCODE") && role.includes("if ($null -ne $piResumeRoleExit) { $global:LASTEXITCODE=$piResumeRoleExit }"),
  hasFinally: role.includes("} finally { "),
  restoresOnlyAfterChange: role.includes("} finally { if ($piResumeRoleChanged) { if ($piResumeRoleCtxSet) { $env:PI_CONTEXT_ROLE=$piResumeRoleCtx } else { Remove-Item Env:PI_CONTEXT_ROLE -ErrorAction SilentlyContinue }; if ($piResumeRoleSpaceSet) { $env:PI_SPACE_ROLE=$piResumeRoleSpace } else { Remove-Item Env:PI_SPACE_ROLE -ErrorAction SilentlyContinue } }; if ($null -ne $piResumeRoleExit)"),
  noUserVars: !/\$r1|\$r2/.test(role),
  noExec: !/\bexec\b/.test(role),
  oneSession: (role.match(/--session/g) || []).length === 1,
  nonePlain: none.startsWith("& ") && !/PI_CONTEXT_ROLE|PI_SPACE_ROLE|try \{|finally/.test(none),
  invalidPlain: invalid === none,
  bossRole: boss.includes("$env:PI_CONTEXT_ROLE=\x27boss\x27"),
  cmdNoEnv: cmdRole === cmdPlain && !/PI_CONTEXT_ROLE|PI_SPACE_ROLE/.test(cmdRole),
}));
' "$TERMINAL")
for check in startsBlock hasTry savesBeforeSet savesBoth changedAfterInventory setsInside keepsExit hasFinally restoresOnlyAfterChange noUserVars noExec oneSession nonePlain invalidPlain bossRole cmdNoEnv; do
	if [ "$(field "$PURE" "$check")" = "true" ]; then
		pass "structure: $check"
	else
		fail "structure: $check" "$PURE"
	fi
done

PWSH=$(command -v pwsh || command -v powershell || true)
if [ -z "$PWSH" ]; then
	printf 'SKIP %s: no pwsh/powershell on this host — the real PowerShell execution test is ONBEWEZEN (open decision point), never green\n' "$CASE"
	PWSH_SKIP=1
else
	PWSH_SKIP=0
	PS_LOG="$WORK/ps-starts.log"
	: >"$PS_LOG"
	cat >"$WORK/stub/ps-ok.js" <<'JS'
const fs = require("node:fs");
process.stdout.write(`STUB [${process.env.PI_CONTEXT_ROLE ?? ""}] [${process.env.PI_SPACE_ROLE ?? ""}]\n`);
fs.appendFileSync(process.env.PS_STUB_LOG, "ok\n");
JS
	cat >"$WORK/stub/ps-fail.js" <<'JS'
const fs = require("node:fs");
process.stdout.write(`STUB [${process.env.PI_CONTEXT_ROLE ?? ""}] [${process.env.PI_SPACE_ROLE ?? ""}]\n`);
fs.appendFileSync(process.env.PS_STUB_LOG, "fail\n");
process.exit(7);
JS
	ps_line() { # <js-path> <role or "">
		node --input-type=module -e '
			import { pathToFileURL } from "node:url";
			const { resumeLine } = await import(pathToFileURL(process.argv[1]).href);
			const facts = { state: "live", foreground: { argv: ["C:\\Program Files\\PowerShell\\7\\pwsh.exe"] } };
			const role = process.argv[3];
			process.stdout.write(resumeLine({ argv: [process.argv[2]], session_path: "C:\\s.jsonl" }, facts, role));
		' "$TERMINAL" "$1" "$2"
	}
	PS_OK=$(ps_line "$WORK/stub/ps-ok.js" overleg)
	PS_FAIL=$(ps_line "$WORK/stub/ps-fail.js" boss)
	PS_PLAIN=$(ps_line "$WORK/stub/ps-ok.js" "")
	{ # success, failure, restore absent and present, user $r1/$r2, next plain call
		printf '%s\n' "Remove-Item Env:PI_CONTEXT_ROLE -ErrorAction SilentlyContinue" "Remove-Item Env:PI_SPACE_ROLE -ErrorAction SilentlyContinue"
		printf '%s\n' '$r1="user1"; $r2="user2"'
		printf '%s\n' "$PS_OK"
		printf '%s\n' '"[ok-exit] $LASTEXITCODE"' '"[ok-env] [$env:PI_CONTEXT_ROLE] [$env:PI_SPACE_ROLE]"' '"[vars] $r1 $r2"'
		printf '%s\n' "$PS_FAIL"
		printf '%s\n' '"[fail-exit] $LASTEXITCODE"' '"[fail-env] [$env:PI_CONTEXT_ROLE] [$env:PI_SPACE_ROLE]"'
		printf '%s\n' '$env:PI_CONTEXT_ROLE="keep"; $env:PI_SPACE_ROLE="keep2"'
		printf '%s\n' "$PS_OK"
		printf '%s\n' '"[present-env] [$env:PI_CONTEXT_ROLE] [$env:PI_SPACE_ROLE]"'
		printf '%s\n' "Remove-Item Env:PI_CONTEXT_ROLE -ErrorAction SilentlyContinue" "Remove-Item Env:PI_SPACE_ROLE -ErrorAction SilentlyContinue"
		printf '%s\n' "$PS_PLAIN"
		printf '%s\n' '"[plain-env] [$env:PI_CONTEXT_ROLE] [$env:PI_SPACE_ROLE]"'
	} >"$WORK/ps-run.ps1"
	PS_OUT=$(PS_STUB_LOG="$PS_LOG" "$PWSH" -NoProfile -NonInteractive -File "$WORK/ps-run.ps1" 2>&1)
	ps_has() { case $PS_OUT in *"$1"*) pass "$2" ;; *) fail "$2 (missing: $1)" "$PS_OUT" ;; esac; }
	ps_has "[ok-exit] 0" "the successful stub leaves LASTEXITCODE 0"
	ps_has "[ok-env] [] []" "the role env is removed again when it was absent"
	ps_has "[vars] user1 user2" "the user's \$r1/\$r2 are untouched"
	ps_has "[fail-exit] 7" "the failing stub's real LASTEXITCODE 7 survives the restore"
	ps_has "[fail-env] [] []" "the failed call leaks no role env"
	ps_has "[present-env] [keep] [keep2]" "existing env values are restored after the call"
	ps_has "[plain-env] [] []" "the next plain call inherits no role"
	ps_has "STUB [overleg] [overleg]" "the stub received both explicit role variables"
	ps_has "STUB [boss] [boss]" "the failing stub received its registered role"
	# invalid role: no env at all
	PS_BAD=$(ps_line "$WORK/stub/ps-ok.js" "admin")
	if [ "$PS_BAD" = "$PS_PLAIN" ]; then pass "an invalid role produces a plain call with no env"; else fail "an invalid role must produce no env" "$PS_BAD"; fi
	# failing preparation with pre-existing values: both originals are inventoried before any change,
	# pi must not start, and existing env values must NOT be removed by finally
	{ printf '%s\n' '$env:PI_CONTEXT_ROLE="keep"; $env:PI_SPACE_ROLE="keep2"'
		printf '%s\n' '$r1="user1"; $r2="user2"'
		printf '%s\n' "function Test-Path { param(\$p) if (\$p -eq 'Env:PI_SPACE_ROLE') { throw 'prep boom' } else { Microsoft.PowerShell.Management\\Test-Path \$p } }"
		printf '%s\n' "\$ErrorActionPreference='Stop'" "\$caught=''" 'try {' "$PS_OK" '} catch { $caught="yes" }'
		printf '%s\n' '"[prep] [$caught] [$env:PI_CONTEXT_ROLE] [$env:PI_SPACE_ROLE] [$r1] [$r2]"'
	} >"$WORK/ps-prep.ps1"
	PREP_OUT=$(PS_STUB_LOG="$PS_LOG" "$PWSH" -NoProfile -NonInteractive -File "$WORK/ps-prep.ps1" 2>&1)
	case $PREP_OUT in
	*"[prep] [yes] [keep] [keep2] [user1] [user2]"*) pass "a failing preparation keeps pre-existing env values and user vars" ;;
	*) fail "a failing preparation must leave pre-existing env values untouched" "$PREP_OUT" ;;
	esac
	# count starts: 4 from ps-run (ok, fail, ok-present, plain) + 0 from the failed preparation
	STARTS=$(wc -l <"$PS_LOG" | tr -d ' ')
	if [ "$STARTS" = 4 ]; then pass "a failing preparation started no pi"; else fail "expected 4 stub starts (failed preparation starts none), got $STARTS" "$(cat "$PS_LOG")"; fi
fi

# ---------------------------------------------------------------------------------- S3 Boss ---
new_case "S3 Werk-Boss with a timestamp session, registered by boss_claim.tab and terminals"
LINE=$(resume_line "$(printf '{"version":1,"terminal":"t3my","tab":"tb-boss","space":"sp1","mode":"plain","cwd":"%s","session_path":"%s","session_id":"s1","argv":["/stale/cli.js"],"labels":{"herdr.space":"sp1","herdr.tab":"tb-boss","where":"harness / Boss"}}' "$WORK/harness" "$SESSION_BOSS")")
if [ "$(line_role_env "$LINE")" = boss ]; then pass "the registered Boss carries the explicit boss role"; else fail "the registered Boss must carry boss" "$LINE"; fi
OUT=$(run_line "$LINE" "$WORK/harness")
expect "$OUT" role boss
expect "$OUT" envRole boss
expect "$OUT" maxTokens 120000
expect "$OUT" threshold 120000
expect "$OUT" meterInput 120000
expect "$OUT" meterTotal 120000
expect "$OUT" limitsRole boss
expect "$OUT" tokenLimit 120000
expect "$OUT" limitsLine "limiet 120k · Overleg 64k"
expect "$OUT" below 0
expect "$OUT" at 1

new_case "S3 Werk-Boss registered only by its terminal also gets the explicit role"
LINE=$(resume_line "$(printf '{"version":1,"terminal":"t3my","tab":"tb-other","space":"sp1","mode":"plain","cwd":"%s","session_path":"%s","session_id":"s1","argv":["/stale/cli.js"],"labels":{"herdr.space":"sp1","herdr.tab":"tb-other"}}' "$WORK/harness" "$SESSION_BOSS")")
if [ "$(line_role_env "$LINE")" = boss ]; then pass "terminals registration gives boss"; else fail "terminals registration must give boss" "$LINE"; fi
OUT=$(run_line "$LINE" "$WORK/harness")
expect "$OUT" role boss
expect "$OUT" maxTokens 120000

# ------------------------------------------------------------------- S4 temporary overleg ---
new_case "S4 Tijdelijk overleg is not registered: no explicit role, stays 120000"
LINE=$(resume_line "$(printf '{"version":1,"terminal":"t3tmp","tab":"tb-tijdelijk","space":"sp1","mode":"plain","cwd":"%s","session_path":"%s","session_id":"s1","argv":["%s/stub/plain-cli.js"],"labels":{"herdr.space":"sp1","herdr.tab":"tb-tijdelijk","where":"harness / Tijdelijk overleg"}}' "$WORK/harness" "$SESSION_TIME" "$WORK")")
case $LINE in
*PI_CONTEXT_ROLE* | *PI_SPACE_ROLE*) fail "an unregistered tab must carry no explicit role" "$LINE" ;;
*) pass "no explicit role on the line" ;;
esac
if [ "$LINE" = "exec $WORK/stub/plain-cli.js --session $SESSION_TIME" ]; then pass "the existing argv is unchanged"; else fail "the existing argv must be unchanged" "$LINE"; fi
OUT=$(run_line "$LINE" "$WORK/harness" PI_CONTEXT_LOOP_GUARD=1)
expect "$OUT" role boss
expect "$OUT" envRole null
expect "$OUT" spaceRole null
expect "$OUT" maxTokens null
expect "$OUT" threshold 120000
expect "$OUT" meterInput 120000
expect "$OUT" meterTotal 120000
expect "$OUT" below 0
expect "$OUT" at 1

# ----------------------------------------------------------------------- S5 fail closed ---
new_case "S5 the label harness / Overleg alone, without registration, gives no role"
LINE=$(resume_line "$(printf '{"version":1,"terminal":"t3tmp","tab":"tb-labelonly","space":"sp1","mode":"plain","cwd":"%s","session_path":"%s","session_id":"s1","argv":["%s/stub/plain-cli.js"],"labels":{"herdr.space":"sp1","herdr.tab":"tb-labelonly","where":"harness / Overleg"}}' "$WORK/harness" "$SESSION_TIME" "$WORK")")
if [ -z "$(line_role_env "$LINE")" ]; then pass "the label text is not a role source"; else fail "the label text must not give a role" "$LINE"; fi
OUT=$(run_line "$LINE" "$WORK/harness" PI_CONTEXT_LOOP_GUARD=1)
expect "$OUT" role boss
expect "$OUT" threshold 120000
expect "$OUT" meterInput 120000
expect "$OUT" below 0
expect "$OUT" at 1

new_case "S5 a conflicting Boss and Overleg registration gives no role, no escalation and a message"
LINE=$(resume_line "$(printf '{"version":1,"terminal":"t5c","tab":"tb-conflict","space":"sp9","mode":"plain","cwd":"%s","session_path":"%s","session_id":"s1","argv":["%s/stub/plain-cli.js"],"labels":{"herdr.space":"sp9","herdr.tab":"tb-conflict","where":"harness / Boss"}}' "$WORK/conflict" "$SESSION_CONFLICT" "$WORK")")
LOG=$(cat "$WORK/last-resume.log")
case $LOG in
*"no role for terminal t5c (tb-conflict): registered as both Boss and Overleg"*) pass "the conflict is said out loud" ;;
*) fail "the conflict must be logged with a clear message" "$LOG" ;;
esac
case $LINE in
*PI_CONTEXT_ROLE* | *PI_SPACE_ROLE*) fail "a conflict must not pass an explicit role" "$LINE" ;;
*) pass "no explicit role on the line" ;;
esac
OUT=$(run_line "$LINE" "$WORK/harness" PI_CONTEXT_LOOP_GUARD=1)
expect "$OUT" role boss
expect "$OUT" envRole null
expect "$OUT" threshold 120000
expect "$OUT" meterInput 120000

new_case "S5 two space records with the same id give no role and a message"
LINE=$(resume_line "$(printf '{"version":1,"terminal":"t9cy","tab":"tb-dup-overleg","space":"sp-dup","mode":"plain","cwd":"%s","session_path":"%s","session_id":"s1","argv":["%s/stub/plain-cli.js"],"labels":{"herdr.space":"sp-dup","herdr.tab":"tb-dup-overleg"}}' "$WORK/dup" "$SESSION_WRONG" "$WORK")")
LOG=$(cat "$WORK/last-resume.log")
case $LOG in
*"more than one space record with id sp-dup"*) pass "the duplicate record is said out loud" ;;
*) fail "a duplicate space record must be logged" "$LOG" ;;
esac
case $LINE in
*PI_CONTEXT_ROLE* | *PI_SPACE_ROLE*) fail "a duplicate record must not pass an explicit role" "$LINE" ;;
*) pass "no explicit role on the line" ;;
esac
OUT=$(run_line "$LINE" "$WORK/harness" PI_CONTEXT_LOOP_GUARD=1)
expect "$OUT" role boss
expect "$OUT" threshold 120000

new_case "S5 an entry naming a space whose record does not register it gives no role and a message"
LINE=$(resume_line "$(printf '{"version":1,"terminal":"t3cy","tab":"tb-overleg","space":"sp-missing","mode":"plain","cwd":"%s","session_path":"%s","session_id":"s1","argv":["%s/stub/plain-cli.js"],"labels":{"herdr.space":"sp-missing","herdr.tab":"tb-overleg","where":"harness / Overleg"}}' "$WORK/harness" "$SESSION_WRONG" "$WORK")")
LOG=$(cat "$WORK/last-resume.log")
case $LOG in
*"no space record with id sp-missing"*) pass "the missing record is said out loud" ;;
*) fail "a missing record must be logged" "$LOG" ;;
esac
if [ -z "$(line_role_env "$LINE")" ]; then pass "no explicit role on the line"; else fail "no explicit role may be passed" "$LINE"; fi
OUT=$(run_line "$LINE" "$WORK/harness" PI_CONTEXT_LOOP_GUARD=1)
expect "$OUT" role boss
expect "$OUT" threshold 120000

new_case "S5 unregistered entry with an overleg.jsonl session through bin/pi-bare is skipped (nul sends)"
resume_none "$(printf '{"version":1,"terminal":"t3tmp","tab":"tb-unregistered","space":"sp1","mode":"plain","cwd":"%s","session_path":"%s","session_id":"s1","argv":["%s/bin/pi-bare","--provider","openai","--model","gpt-6.3-astra","--thinking","medium"],"labels":{"herdr.space":"sp1","herdr.tab":"tb-unregistered"}}' "$WORK/harness" "$OVERLEG_JSONL" "$ROOT")" && pass "no line typed into the tab"
LOG=$(cat "$WORK/last-resume.log")
case $LOG in
*"not registered"*"would still claim overleg"*) pass "the reason names the doubtful registration and the fallback" ;;
*) fail "the skip must be logged with a clear message" "$LOG" ;;
esac

new_case "S5 whitespace-only space id with an overleg.jsonl session through bin/pi-bare is skipped"
resume_none "$(printf '{"version":1,"terminal":"t3tmp","tab":"tb-unregistered","space":"   ","mode":"plain","cwd":"%s","session_path":"%s","session_id":"s1","argv":["%s/bin/pi-bare","--provider","openai","--model","gpt-6.3-astra","--thinking","medium"],"labels":{"herdr.space":"   ","herdr.tab":"tb-unregistered"}}' "$WORK/harness" "$OVERLEG_JSONL" "$ROOT")" && pass "no line typed for a whitespace space id"
LOG=$(cat "$WORK/last-resume.log")
case $LOG in
*"no space id"*"would still claim overleg"*) pass "the message names the missing id and the fallback" ;;
*) fail "the whitespace id must be logged as a missing space id" "$LOG" ;;
esac

new_case "S5 whitespace-only space id with a valid leftover herdr.space label gives no role"
LINE=$(resume_line "$(printf '{"version":1,"terminal":"t3cy","tab":"tb-overleg","space":"   ","mode":"plain","cwd":"%s","session_path":"%s","session_id":"s1","argv":["%s/stub/plain-cli.js"],"labels":{"herdr.space":"sp1","herdr.tab":"tb-overleg","where":"harness / Overleg"}}' "$WORK/harness" "$SESSION_TIME" "$WORK")")
LOG=$(cat "$WORK/last-resume.log")
case $LOG in
*"no role for terminal t3cy (tb-overleg): no space id"*) pass "the whitespace space id is logged and the valid label is not used" ;;
*) fail "a whitespace space id must be logged as no space id despite the label" "$LOG" ;;
esac
if [ -z "$(line_role_env "$LINE")" ]; then pass "the leftover herdr.space label gives no explicit role"; else fail "a whitespace space id must not get a role via the label" "$LINE"; fi
OUT=$(run_line "$LINE" "$WORK/harness" PI_CONTEXT_LOOP_GUARD=1)
expect "$OUT" role boss
expect "$OUT" threshold 120000

new_case "S5 whitespace-only tab id with a valid leftover herdr.tab label gives no role"
LINE=$(resume_line "$(printf '{"version":1,"terminal":"t3tmp","tab":"   ","space":"sp1","mode":"plain","cwd":"%s","session_path":"%s","session_id":"s1","argv":["%s/stub/plain-cli.js"],"labels":{"herdr.space":"sp1","herdr.tab":"tb-overleg","where":"harness / Overleg"}}' "$WORK/harness" "$SESSION_TIME" "$WORK")")
LOG=$(cat "$WORK/last-resume.log")
case $LOG in
*"no role for terminal t3tmp (   ): no tab id"*) pass "the whitespace tab id is logged clearly and the valid label is not used" ;;
*) fail "a whitespace tab id must be logged as no tab id despite the label" "$LOG" ;;
esac
if [ -z "$(line_role_env "$LINE")" ]; then pass "the leftover herdr.tab label gives no explicit role"; else fail "a whitespace tab id must not get a role via the label" "$LINE"; fi
OUT=$(run_line "$LINE" "$WORK/harness" PI_CONTEXT_LOOP_GUARD=1)
expect "$OUT" role boss
expect "$OUT" threshold 120000

new_case "S5 positive control: a manual timestamp session without a space id still resumes as Boss (120000)"
LINE=$(resume_line "$(printf '{"version":1,"terminal":"t3tmp","tab":"tb-manual","mode":"plain","cwd":"%s","session_path":"%s","session_id":"s1","argv":["%s/stub/plain-cli.js"],"labels":{}}' "$WORK/harness" "$SESSION_TIME" "$WORK")")
if [ -z "$(line_role_env "$LINE")" ]; then pass "no explicit role on a manual session"; else fail "a manual session must carry no role" "$LINE"; fi
if [ "$LINE" = "exec $WORK/stub/plain-cli.js --session $SESSION_TIME" ]; then pass "the manual session resumes unchanged"; else fail "the manual session must resume unchanged" "$LINE"; fi
OUT=$(run_line "$LINE" "$WORK/harness" PI_CONTEXT_LOOP_GUARD=1)
expect "$OUT" role boss
expect "$OUT" threshold 120000
expect "$OUT" below 0
expect "$OUT" at 1

new_case "S5 positive control: bin/pi-bare on its own still reads overleg from an overleg.jsonl session"
OUT=$(run_line "exec $ROOT/bin/pi-bare --session $OVERLEG_JSONL" "$WORK/harness")
expect "$OUT" role overleg
expect "$OUT" envRole overleg
expect "$OUT" maxTokens 64000
expect "$OUT" threshold 64000

# -------------------------------------------------------------------------------- S6 worker ---
new_case "S6 a worker with markers keeps its 180000 meter and trigger"
LINE=$(resume_line "$(printf '{"version":1,"terminal":"t3w","tab":"tb-worker","space":"sp1","mode":"plain","cwd":"%s","session_path":"%s","session_id":"s1","argv":["%s/bin/pi-bare","--provider","openai","--model","gpt-6.3-astra","--thinking","medium"],"labels":{"herdr.space":"sp1","herdr.tab":"tb-worker","where":"harness / worker"}}' "$WORK/harness" "$SESSION_WORKER" "$ROOT")")
case $LINE in
*PI_CONTEXT_ROLE*) fail "a worker entry gets no explicit role from the resume line" "$LINE" ;;
*) pass "the worker entry keeps its own argv and no explicit role" ;;
esac
[ "$(session_count "$LINE")" = 1 ] && pass "exactly one --session" || fail "exactly one --session" "$LINE"
OUT=$(run_line "$LINE" "$WORK/harness" AGENT_SLUG=resume-role-config PI_WORKER=1 PI_WORKER_PORT=3450 PI_WORKER_PORTS=3459)
expect "$OUT" role worker
expect "$OUT" envRole worker
expect "$OUT" maxTokens 180000
expect "$OUT" threshold 180000
expect "$OUT" meterInput 180000
expect "$OUT" meterTotal 180000
expect "$OUT" below 0
expect "$OUT" at 1

# ----------------------------------------------------------------------------- S7 overrides ---
new_case "S7 a valid per-space override works and the harness 64000 Overleg is not overwritten"
printf '{"max_context_tokens":150000}\n' >"$STATE/context-settings.json"
printf '{"max_context_tokens":200000,"overleg_max_context_tokens":32000}\n' >"$STATE/spaces/demo/context-settings.json"
LINE=$(resume_line "$(printf '{"version":1,"terminal":"t4cy","tab":"tb-demo-overleg","space":"sp2","mode":"plain","cwd":"%s","session_path":"%s","session_id":"s1","argv":["/stale/cli.js"],"labels":{"herdr.space":"sp2","herdr.tab":"tb-demo-overleg","where":"demo / Overleg"}}' "$WORK/proj" "$SESSION_OVERLEG")")
if [ "$(line_role_env "$LINE")" = overleg ]; then pass "the registered demo Overleg carries the explicit role"; else fail "demo Overleg must carry the explicit role" "$LINE"; fi
OUT=$(run_line "$LINE" "$WORK/proj")
expect "$OUT" role overleg
expect "$OUT" maxTokens 32000
expect "$OUT" threshold 32000
expect "$OUT" meterInput 32000
expect "$OUT" limitsLine "limiet 200k · Overleg 32k"
expect "$OUT" below 0
expect "$OUT" at 1
LINE=$(resume_line "$(printf '{"version":1,"terminal":"t4my","tab":"tb-demo-boss","space":"sp2","mode":"plain","cwd":"%s","session_path":"%s","session_id":"s1","argv":["/stale/cli.js"],"labels":{"herdr.space":"sp2","herdr.tab":"tb-demo-boss","where":"demo / Boss"}}' "$WORK/proj" "$SESSION_BOSS")")
if [ "$(line_role_env "$LINE")" = boss ]; then pass "the registered demo Boss carries the explicit role"; else fail "demo Boss must carry the explicit role" "$LINE"; fi
OUT=$(run_line "$LINE" "$WORK/proj")
expect "$OUT" role boss
expect "$OUT" maxTokens 200000
expect "$OUT" threshold 200000
expect "$OUT" meterInput 200000
expect "$OUT" limitsLine "limiet 200k · Overleg 32k"
LINE=$(resume_line "$(printf '{"version":1,"terminal":"t3cy","tab":"tb-overleg","space":"sp1","mode":"plain","cwd":"%s","session_path":"%s","session_id":"s1","argv":["/stale/cli.js"],"labels":{"herdr.space":"sp1","herdr.tab":"tb-overleg","where":"harness / Overleg"}}' "$WORK/harness" "$SESSION_OVERLEG")")
OUT=$(run_line "$LINE" "$WORK/harness")
expect "$OUT" role overleg
expect "$OUT" maxTokens 64000
expect "$OUT" threshold 64000
expect "$OUT" meterInput 64000
expect "$OUT" limitsLine "limiet 150k · Overleg 64k"
rm -f "$STATE/context-settings.json" "$STATE/spaces/demo/context-settings.json"

new_case "S7 a one-off PI_CONTEXT_MAX_TOKENS for Boss still works when no file override is set"
LINE=$(resume_line "$(printf '{"version":1,"terminal":"t3my","tab":"tb-boss","space":"sp1","mode":"plain","cwd":"%s","session_path":"%s","session_id":"s1","argv":["/stale/cli.js"],"labels":{"herdr.space":"sp1","herdr.tab":"tb-boss"}}' "$WORK/harness" "$SESSION_BOSS")")
OUT=$(run_line "$LINE" "$WORK/harness" PI_CONTEXT_MAX_TOKENS=140000)
expect "$OUT" role boss
expect "$OUT" maxTokens 140000
expect "$OUT" threshold 140000
expect "$OUT" meterInput 140000
expect "$OUT" below 0
expect "$OUT" at 1

# ------------------------------------------------------------------------ S8 session/cmd ---
new_case "S8 an unregistered entry with stale --session options gets exactly one --session and keeps the rest"
LINE=$(resume_line "$(printf '{"version":1,"terminal":"t3tmp","tab":"tb-tijdelijk","space":"sp1","mode":"plain","cwd":"%s","session_path":"%s","session_id":"s1","argv":["%s/stub/plain-cli.js","--session","/old/one.jsonl","--session=/old/two.jsonl","-c","--thinking","high"],"labels":{"herdr.space":"sp1","herdr.tab":"tb-tijdelijk"}}' "$WORK/harness" "$SESSION_TIME" "$WORK")")
[ "$(session_count "$LINE")" = 1 ] && pass "exactly one --session on an unregistered line" || fail "exactly one --session" "$LINE"
case $LINE in
*"/old/"*) fail "no stale session path may survive" "$LINE" ;;
*) pass "the stale session paths are gone" ;;
esac
case $LINE in
*"--thinking high"*) pass "the other arguments are kept" ;;
*) fail "the other arguments must be kept" "$LINE" ;;
esac

new_case "S8 cmd.exe carries no role environment and reports the role it cannot carry"
CMD_ROLE_REPORT=$(node --input-type=module -e '
import { pathToFileURL } from "node:url";
const { roleNotCarried } = await import(pathToFileURL(process.argv[1]).href);
process.stdout.write(roleNotCarried("overleg", "cmd"));
' "$TERMINAL")
if [ "$CMD_ROLE_REPORT" = "cmd cannot carry an explicit environment" ]; then
	pass "the caller is told that cmd cannot carry the role"
else
	fail "roleNotCarried must report the missing cmd role" "$CMD_ROLE_REPORT"
fi
# A cmd-terminal foreground is not one of the recovered shells (main has never typed into cmd), so
# the resume loop leaves it alone: nothing is sent and the busy reason is logged.
resume_none "$(printf '{"version":1,"terminal":"t3cy","tab":"tb-overleg","space":"sp1","mode":"plain","cwd":"%s","session_path":"%s","session_id":"s1","argv":["C:\\\\stale\\\\cli.js"],"labels":{"herdr.space":"sp1","herdr.tab":"tb-overleg"}}' "$WORK/harness" "$SESSION_OVERLEG")" cmd && pass "no line typed into a cmd terminal"
LOG=$(cat "$WORK/last-resume.log")
case $LOG in
*"terminal is busy (C:\\WINDOWS\\system32\\cmd.exe)"*) pass "the cmd terminal is left busy" ;;
*) fail "the cmd terminal must be left alone as busy" "$LOG" ;;
esac

new_case "S8 cmd.exe skips a contradictory overleg.jsonl fallback with a message"
resume_none "$(printf '{"version":1,"terminal":"t3tmp","tab":"tb-unregistered","space":"sp1","mode":"plain","cwd":"%s","session_path":"%s","session_id":"s1","argv":["%s/bin/pi-bare","--provider","openai","--model","gpt-6.3-astra","--thinking","medium"],"labels":{"herdr.space":"sp1","herdr.tab":"tb-unregistered"}}' "$WORK/harness" "$OVERLEG_JSONL" "$ROOT")" cmd && pass "cmd types nothing for the contradictory fallback"
LOG=$(cat "$WORK/last-resume.log")
case $LOG in
*"would still claim overleg"*) pass "the cmd skip reason is logged" ;;
*) fail "cmd must log why the fallback was skipped" "$LOG" ;;
esac

printf '\n%s: %d passed, %d failed' "${0##*/}" "$PASS_N" "$FAIL_N"
if [ "${PWSH_SKIP:-0}" = 1 ]; then
	printf ' (S2 real PowerShell execution: SKIP/ONBEWEZEN — no pwsh/powershell on this host)'
fi
printf '\n'
[ "$FAIL_N" -eq 0 ]
