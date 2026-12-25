#!/usr/bin/env bash
# The local-only OM memory chain, proven at the CLI boundary with a fetch stub and temp dirs.
#
# Paths under test: agent/extensions/om-local-chain.ts, agent/extensions/om-autostart.ts,
# agent/extensions/om-memory-budget.ts, agent/extensions/lib/local-qwen-pin.ts,
# agent/settings.default.json, agent/models.json, agent/extensions/local-llm.ts.
#
# Why these cases: "OM memory runs only on local Ollama Qwen, ≤16k tokens per opdracht, zero
# cloud calls" is only worth its line if every escape fails closed with zero request attempts.
# Each case preloads a fetch stub that records every URL, so "no external memory call" is an
# assertion on the log, not an assumption: the shipped default route passes the verdict; a cloud
# route is refused and blocks /om on; offline, timeout and a payload above the 16k cap write a
# durable queue row with the topics byte-identical and a visible notice; the local pass sends
# max_tokens = 16384 - promptTokens to loopback only. No network, no model, temp dirs only.
set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK="$(mktemp -d)"
cleanup() { rm -rf -- "$WORK"; }
trap cleanup EXIT

PASS_N=0
FAIL_N=0
CASE=""
OUT_FILE="$WORK/out.txt"
STUB_LOG="$WORK/fetch-log.txt"
: >"$STUB_LOG"
pass() { PASS_N=$((PASS_N + 1)); printf 'ok   %s: %s\n' "$CASE" "$1"; }
fail() {
	FAIL_N=$((FAIL_N + 1))
	printf 'FAIL %s: %s\n' "$CASE" "$1"
	shift
	while [ "$#" -gt 0 ]; do printf '       %s\n' "$1"; shift; done
}
new_case() {
	CASE="$1"
	printf '\n# %s\n' "$CASE"
	: >"$STUB_LOG"
}
expect_only_loopback() { # expect_only_loopback <file> <what>
	local external
	external="$(grep -Eo 'https?://[^/"]+' "$1" | grep -vE '^(https?://(localhost|127\.0\.0\.1))' || true)"
	if [ -n "$external" ]; then fail "$2" "external URLs requested: $external"; else pass "$2"; fi
}
expect_match() { # expect_match <file> <pattern> <what>
	if grep -qE "$2" "$1"; then pass "$3"; else fail "$3" "$(cat "$1")"; fi
}
expect_no_match() {
	if grep -qE "$2" "$1"; then fail "$3" "$(cat "$1")"; else pass "$3"; fi
}

export STUB_LOG
export PI_HOME="$WORK/home"
export HOME="$WORK/home"
export PI_LOCAL_QUEUE="$WORK/queue.jsonl"
mkdir -p "$WORK/home"

# A fetch stub preloaded with --import: records every URL, answer body and mode, then replies.
cat >"$WORK/fetch-stub.mjs" <<'JS'
import { appendFileSync } from "node:fs";
const mode = process.env.STUB_MODE || "offline";
globalThis.fetch = async (url, opts = {}) => {
	const body = opts.body ? JSON.parse(String(opts.body)) : undefined;
	appendFileSync(
		process.env.STUB_LOG,
		`${JSON.stringify({ url: String(url), redirect: opts.redirect ?? null, model: body?.model ?? null, max_tokens: body?.max_tokens ?? null })}\n`,
	);
	if (mode === "offline") throw new Error("connect ECONNREFUSED 127.0.0.1:11434");
	if (mode === "timeout") throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
	if (mode === "redirect") return new Response("", { status: 302 });
	if (mode === "ok") {
		const content = JSON.stringify({
			topics: [
				{
					filename: "merged.md",
					title: "Merged",
					summary: "all facts merged",
					updated: "2026-12-01",
					body: "a durable fact",
				},
			],
		});
		return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
	}
	throw new Error(`unexpected stub mode ${mode}`);
};
JS

# The driver: every case goes through the committed modules, never a copy.
cat >"$WORK/driver.mjs" <<'JS'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = process.env.REPO_ROOT;
const chain = await import(`${ROOT}/agent/extensions/om-local-chain.ts`);
const budget = await import(`${ROOT}/agent/extensions/om-memory-budget.ts`);
const autostart = await import(`${ROOT}/agent/extensions/om-autostart.ts`);
const pin = await import(`${ROOT}/agent/extensions/lib/local-qwen-pin.ts`);

const ROUTE = { provider: "deepseek", id: "deepseek-flash", thinking: "low" };
const LOCAL_SETTINGS = {
	packages: ["git:https://github.com/michielpapenhove/pi-observational-memory.git"],
	"observational-memory": { models: { observer: ROUTE, consolidator: ROUTE } },
};

function tempDir(prefix = "om-chain-") {
	return mkdtempSync(join(tmpdir(), prefix));
}

function makeRoot(settings, models) {
	const root = tempDir("om-cli-root-");
	mkdirSync(join(root, "agent"), { recursive: true });
	if (settings !== null) writeFileSync(join(root, "agent", "settings.json"), JSON.stringify(settings));
	if (models !== null) writeFileSync(join(root, "agent", "models.json"), JSON.stringify(models));
	return root;
}

function snapshot(root) {
	const files = {};
	const walk = (dir, prefix) => {
		for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
			const full = join(dir, entry.name);
			const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) walk(full, rel);
			else files[rel] = readFileSync(full, "utf8");
		}
	};
	walk(root, "");
	return files;
}

function fixture(root, length = 40_001) {
	writeFileSync(
		join(root, "bulk.md"),
		"---\nid: bulk\ntitle: bulk\nsummary: base\nupdated: 2026-11-01\n---\n\na durable fact\n",
	);
	const current = budget.renderMemoryMap(budget.listTopics(root)) ?? "";
	writeFileSync(
		join(root, "bulk.md"),
		`---\nid: bulk\ntitle: bulk\nsummary: base${"x".repeat(length - current.length)}\nupdated: 2026-11-01\n---\n\na durable fact\n`,
	);
	if (budget.measureMemoryMap(root).tokens <= 10_000) throw new Error("fixture is not over the threshold");
}

function queueRows() {
	const file = process.env.PI_LOCAL_QUEUE;
	try {
		return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
	} catch {
		return [];
	}
}

const scenario = process.argv[2];
let out = {};

if (scenario === "shipped-default") {
	// The committed default route and models.json, exactly as a fresh install copies them.
	const root = tempDir("om-shipped-");
	mkdirSync(join(root, "agent"), { recursive: true });
	writeFileSync(join(root, "agent", "settings.default.json"), readFileSync(`${ROOT}/agent/settings.default.json`, "utf8"));
	writeFileSync(join(root, "agent", "models.json"), readFileSync(`${ROOT}/agent/models.json`, "utf8"));
	const registry = JSON.parse(readFileSync(`${ROOT}/agent/models.json`, "utf8"));
	out = {
		verdict: chain.omChainVerdict({ env: { PI_HOME: root } }),
		entry: registry.providers.ollama.models.find((model) => model.id === "qwen3.8:27b"),
	};
} else if (scenario === "cloud-route") {
	const settings = JSON.parse(JSON.stringify(LOCAL_SETTINGS));
	settings["observational-memory"].models.observer = { provider: "openrouter", id: "z-ai/glm-5.3", thinking: "low" };
	settings["observational-memory"].models.consolidator = { provider: "ollama", id: "qwen3.8:27b" };
	const root = makeRoot(settings, JSON.parse(readFileSync(`${ROOT}/agent/models.json`, "utf8")));
	const env = { PI_HOME: root };
	out = {
		verdict: chain.omChainVerdict({ env }),
		decision: autostart.decision(env, (file) => readFileSync(file, "utf8")),
	};
} else if (scenario === "apply") {
	const settings = JSON.parse(JSON.stringify(LOCAL_SETTINGS));
	settings.theme = "rustig";
	settings["observational-memory"].models.observer = { provider: "ollama", id: "qwen3.8:27b" };
	settings["observational-memory"].models.consolidator = { provider: "openrouter", id: "z-ai/glm-5.3" };
	const root = makeRoot(settings, JSON.parse(readFileSync(`${ROOT}/agent/models.json`, "utf8")));
	const env = { PI_HOME: root };
	const first = chain.applyLocalRoute({ env });
	const second = chain.applyLocalRoute({ env });
	out = {
		first,
		second,
		verdict: chain.omChainVerdict({ env }),
		written: JSON.parse(readFileSync(join(root, "agent", "settings.json"), "utf8")),
	};
} else if (scenario === "maintenance") {
	const project = tempDir("om-cli-project-");
	const root = join(project, ".memory", "cli-session");
	mkdirSync(root, { recursive: true });
	fixture(root);
	const before = JSON.stringify(snapshot(root));
	const promptTokens =
		pin.estimateTokens(budget.MAINTENANCE_SYSTEM_PROMPT) +
		pin.estimateTokens(
			budget.buildMaintenancePrompt({
				mapTokens: 10001,
				thresholdTokens: budget.THRESHOLD_TOKENS,
				topics: [{ filename: "bulk.md", content: readFileSync(join(root, "bulk.md"), "utf8") }],
			}),
		);
	const env = { PI_LOCAL_QUEUE: process.env.PI_LOCAL_QUEUE };
	const outcome = await budget.runCleanup(root, {
		callModel: budget.localQwenCaller({ env }),
		lockRoot: tempDir("om-cli-lock-"),
	});
	out = {
		outcome,
		unchanged: before === JSON.stringify(snapshot(root)),
		queue: queueRows(),
		expectedMaxTokens: pin.LOCAL_TOKEN_CAP - promptTokens,
	};
} else if (scenario === "too-big") {
	const project = tempDir("om-cli-project-");
	const root = join(project, ".memory", "cli-big");
	mkdirSync(root, { recursive: true });
	// One topic alone is above the 16k-token opdracht cap.
	writeFileSync(
		join(root, "bulk.md"),
		`---\nid: bulk\ntitle: bulk\nsummary: base${"y".repeat(pin.LOCAL_TOKEN_CAP * 4)}\nupdated: 2026-11-01\n---\n\na durable fact\n`,
	);
	const before = JSON.stringify(snapshot(root));
	const env = { PI_LOCAL_QUEUE: process.env.PI_LOCAL_QUEUE };
	const outcome = await budget.runCleanup(root, {
		callModel: budget.localQwenCaller({ env }),
		lockRoot: tempDir("om-cli-lock-"),
		maxInputChars: 1_000_000,
	});
	out = { outcome, unchanged: before === JSON.stringify(snapshot(root)), queue: queueRows() };
} else if (scenario === "cap") {
	const messages = [
		{ role: "system", content: "s".repeat(400) },
		{ role: "user", content: "u".repeat(4000) },
	];
	const result = await pin.localChat(messages, { env: {} });
	out = { result };
} else if (scenario === "too-big-chat") {
	try {
		await pin.localChat([{ role: "user", content: "x".repeat(pin.LOCAL_TOKEN_CAP * 4) }], { env: {} });
		out = { sent: true };
	} catch (error) {
		out = { sent: false, kind: error.kind, message: error.message };
	}
} else {
	throw new Error(`unknown scenario ${scenario}`);
}

process.stdout.write(`${JSON.stringify(out)}\n`);
JS

run_driver() { # run_driver <scenario> <stub-mode>
	STUB_MODE="$2" REPO_ROOT="$ROOT_DIR" node --import "$WORK/fetch-stub.mjs" "$WORK/driver.mjs" "$1" >"$OUT_FILE" 2>"$WORK/err.txt"
	local rc=$?
	if [ "$rc" -ne 0 ]; then
		fail "$1 exits 0" "$(tail -5 "$WORK/err.txt")"
	fi
	return 0
}

# --- the shipped config: the default route is the explicit approved route --------------------
new_case "shipped agent/settings.default.json routes the OM chain explicitly to DeepSeek Flash low"
run_driver shipped-default offline
expect_match "$OUT_FILE" '"ok":true' "the shipped default route is the explicit DeepSeek Flash low route"
expect_match "$OUT_FILE" '"provider":"deepseek"' "the verdict reports the explicit provider"
expect_match "$OUT_FILE" '"model":"deepseek-flash"' "the one model is the approved DeepSeek Flash"
expect_match "$OUT_FILE" '"thinking":"low"' "the explicit thinking level is low"
expect_match "$OUT_FILE" '"maxTokens":4096' "models.json still carries the local 4k output cap"
expect_match "$OUT_FILE" '"contextWindow":16384' "models.json still carries the local 16k window"

# --- an unapproved cloud or local-Qwen route is refused, and /om on is withheld ---------------
new_case "an unapproved observer/consolidator route is refused and om-autostart withholds /om on"
run_driver cloud-route offline
expect_match "$OUT_FILE" '"ok":false' "the unapproved route fails the chain verdict"
expect_match "$OUT_FILE" 'observer routes to openrouter/z-ai/glm-5\.3 \(thinking low\), not the explicitly approved' "the reason names the cloud route"
expect_match "$OUT_FILE" '"run":false' "om-autostart does not send /om on"
expect_match "$OUT_FILE" 'OM memory chain is not the explicit DeepSeek Flash low route' "the refusal says why memory stays off"

# --- apply rewrites only the route, and the chain passes afterwards --------------------------
new_case "/om-local-chain apply writes the explicit DeepSeek Flash low route and keeps every other key"
run_driver apply offline
expect_match "$OUT_FILE" '"changed":true' "the first apply reports a change"
expect_match "$OUT_FILE" '"changed":false' "the second apply is a no-op"
expect_match "$OUT_FILE" '"theme":"rustig"' "unrelated settings survive"
expect_match "$OUT_FILE" '"ok":true' "the chain verdict passes after apply"
expect_match "$OUT_FILE" '"thinking":"low"' "apply writes the explicit low thinking level"

# --- offline: deferred, durable queue row, topics untouched, zero requests -------------------
new_case "offline maintenance defers locally with a durable queue row and no data loss"
run_driver maintenance offline
expect_match "$OUT_FILE" '"status":"deferred"' "the pass is a deferral, not a failure"
expect_match "$OUT_FILE" '"kind":"offline"' "the deferral carries the offline kind"
expect_match "$OUT_FILE" '"unchanged":true' "every topic file is byte-identical"
expect_match "$OUT_FILE" '"kind":"om-memory"' "a durable queue row names the memory job"
expect_match "$OUT_FILE" 'job deferred to .*queue\.jsonl; no cloud fallback was used' "the visible notice says nothing went to cloud"
expect_only_loopback "$STUB_LOG" "no request left loopback"
expect_match "$STUB_LOG" 'http://localhost:11434/v1/chat/completions' "the one attempt went to local Ollama"

# --- timeout: the same deferral, visible, no data loss ---------------------------------------
new_case "a timeout defers locally with the timeout kind and no data loss"
run_driver maintenance timeout
expect_match "$OUT_FILE" '"status":"deferred"' "a timeout is a deferral, not a cloud fallback"
expect_match "$OUT_FILE" '"kind":"timeout"' "the deferral carries the timeout kind"
expect_match "$OUT_FILE" '"unchanged":true' "every topic file is byte-identical after a timeout"
expect_only_loopback "$STUB_LOG" "no request left loopback on timeout"

# --- payload too large: refused before any request, deferred, no data loss -------------------
new_case "a payload above the 16k opdracht cap is refused before any request and deferred"
run_driver too-big offline
expect_match "$OUT_FILE" '"status":"deferred"' "an oversized payload defers instead of failing or calling out"
expect_match "$OUT_FILE" '"kind":"too-big"' "the deferral carries the too-big kind"
expect_match "$OUT_FILE" '"unchanged":true' "every topic file is byte-identical"
expect_match "$OUT_FILE" 'above the 16384-token local opdracht cap; nothing was sent' "the refusal names the cap"
if [ -s "$STUB_LOG" ]; then fail "no request for an oversized payload" "$(cat "$STUB_LOG")"; else pass "no request for an oversized payload"; fi

# --- the local pass itself: loopback only, max_tokens = cap - promptTokens -------------------
new_case "the local maintenance call asks loopback for max_tokens = 16384 - promptTokens"
run_driver maintenance ok
expect_match "$OUT_FILE" '"status":"cleaned"' "a local answer cleans the over-threshold map"
expect_match "$STUB_LOG" '"url":"http://localhost:11434/v1/chat/completions"' "the only URL is the loopback chat endpoint"
expect_match "$STUB_LOG" '"model":"qwen3\.8:27b"' "the request names the local Qwen model"
expect_match "$OUT_FILE" '"expectedMaxTokens":[0-9]+' "the driver computed the expected completion budget"
expect_match "$STUB_LOG" "\"max_tokens\":$(grep -Eo '"expectedMaxTokens":[0-9]+' "$OUT_FILE" | grep -Eo '[0-9]+')" "max_tokens is the 16k cap minus the prompt tokens"
expect_no_match "$STUB_LOG" '"max_tokens":16384' "completion budget is below the cap, leaving room for the prompt"
expect_match "$STUB_LOG" '"redirect":"manual"' "redirects are never followed"
expect_only_loopback "$STUB_LOG" "zero external memory calls"
expect_no_match "$STUB_LOG" 'deepseek|openrouter' "no cloud provider is named anywhere"

# --- the chat cap arithmetic ----------------------------------------------------------------
new_case "localChat sizes max_tokens from the 16k cap"
run_driver cap ok
expect_match "$OUT_FILE" '"maxTokens":15284' "the completion budget is cap - promptTokens"
expect_match "$OUT_FILE" '"promptTokens":1100' "the prompt estimate is ceil(chars / 4)"

# --- an oversized chat payload is refused without a request ---------------------------------
new_case "an oversized localChat payload is refused before any request"
run_driver too-big-chat ok
expect_match "$OUT_FILE" '"sent":false' "nothing was sent"
expect_match "$OUT_FILE" '"kind":"too-big"' "the refusal is a too-big deferral"
expect_match "$OUT_FILE" 'above the 16384-token local opdracht cap' "the refusal names the cap"
if [ -s "$STUB_LOG" ]; then fail "zero requests for an oversized chat payload" "$(cat "$STUB_LOG")"; else pass "zero requests for an oversized chat payload"; fi

printf '\n%s passed, %s failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
