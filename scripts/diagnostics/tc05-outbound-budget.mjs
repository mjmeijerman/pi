#!/usr/bin/env node
// TC-05 outbound budget diagnostic — offline, synthetic, deliberately RED on current main.
//
// Radar blip 29 (harness quality evaluation) and blip 26 (context profiling): the harness has
// no single enforceable pre-send budget contract. This probe runs the real outbound Pi path
// (Pi 1.10.0 SDK -> real ExtensionRunner context/turn_start/before_provider_request hooks ->
// the harness's real extensions -> real OpenAI Chat Completions serialization) with a fake
// in-process provider and fake fetch/counter. No socket, no real provider, no credentials, no
// real session/transcript is read or written outside throwaway synthetic temp folders.
//
// It lives in scripts/diagnostics/ on purpose: it is expected to exit 1 today and it must stay
// outside CI discovery (not scripts/tests or __tests__). Once the contract and repairs land,
// the same checks flip green without weakening an assertion.
//
// Run from the repo root:
//   node scripts/diagnostics/tc05-outbound-budget.mjs
//
// What the counter sees and measures:
//   - counter: the fake fetch receives the provider-shaped JSON request body after Pi's
//     before_provider_request hook and before any wire I/O. Only a non-aborted fetch counts as
//     a send; a request blocked before dispatch leaves the send counter at 0.
//   - token estimate: ceil(JSON.stringify(payload).length / 4), the same OM/overleg-budget
//     chars/4 heuristic the harness uses. chars are UTF-16 code units; bytes are UTF-8 bytes of
//     the serialized body. No tokenizer is used; this is an estimate, never provider-exact.
//   - fields counted: the whole serialized provider request: model, messages (system prompt,
//     user/assistant/tool result text, tool calls), provider tool declarations, stream flags,
//     max_tokens, thinking/reasoning fields and any cache/continuation fields the serializer
//     emits. Synthetic provider-reported usage (prompt_tokens/completion_tokens/total_tokens)
//     is echoed separately and is never mixed into the request estimate.
//   - four separate quantities:
//       actualContext     = Pi ctx.getContextUsage().tokens (projection estimate / last usage)
//       requestInput      = full serialized provider payload above (what must be bounded)
//       cumulativeTask    = counter total across turns/retries/resumes; no harness ledger exists
//       stagnation        = no outbound-path progress/stagnation budget exists; only
//                           context-loop-guard's repeated-compaction cooldown is unrelated
//
// Thresholds come from the real tree and installed model catalog:
//   - role hard limits: Overleg 16000, Boss/worker 120000 (bin/context-settings defaults)
//   - retention ladders (agent/extensions/lib/context-limits.ts): Overleg 8k/12k/16k,
//     Boss/worker 32k/48k/64k/80k. 80k is a retention-ladder block threshold, not a provider
//     model limit and not enforced before send for Boss/worker.
//   - Pi built-in compaction uses model.contextWindow - reserveTokens (deepseek-flash catalog
//     contextWindow 1,000,000; reserveTokens 16,384), so it does not enforce 120k.

import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// Remove inherited role/provider/session variables before loading Pi. Values are never read
// or printed; deleting by name keeps any real credential and session marker out of this run.
for (const key of Object.keys(process.env)) {
	if (key.startsWith("PI_") || key === "AGENT_SLUG" || /(?:API_KEY|API_TOKEN|AUTH_TOKEN|SECRET)$/.test(key)) {
		delete process.env[key];
	}
}
process.env.PI_OFFLINE = "1";
process.env.PI_SKIP_VERSION_CHECK = "1";

function candidatePackageRoots() {
	const links = process.env.PI_PNPM_LINKS ?? join(homedir(), ".local", "share", "pnpm", "store", "v11", "links");
	const bases = [];
	if (process.env.PI_REAL_PACKAGES_DIR) bases.push(process.env.PI_REAL_PACKAGES_DIR);
	const codingLinks = join(links, "@earendil-works", "pi-coding-agent");
	try {
		for (const version of readdirSync(codingLinks)) {
			for (const hash of readdirSync(join(codingLinks, version))) {
				bases.push(join(codingLinks, version, hash, "node_modules", "@earendil-works"));
			}
		}
	} catch {
		// fall through to PI_REAL_PACKAGES_DIR only
	}
	return bases;
}

function semverDesc(a, b) {
	const pa = String(a).split(".").map((n) => Number.parseInt(n, 10) || 0);
	const pb = String(b).split(".").map((n) => Number.parseInt(n, 10) || 0);
	for (let i = 0; i < 3; i++) {
		const d = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (d !== 0) return d;
	}
	return 0;
}

async function loadRealPackage(name) {
	const found = [];
	for (const base of candidatePackageRoots()) {
		const dir = join(base, name);
		const pkgFile = join(dir, "package.json");
		if (!existsSync(pkgFile)) continue;
		try {
			const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
			found.push({ dir, version: pkg.version ?? "0.0.0", pkg });
		} catch {
			// skip unreadable candidate
		}
	}
	found.sort((a, b) => semverDesc(b.version, a.version));
	for (const item of found) {
		const exp = item.pkg.exports?.["."];
		const rel = (typeof exp === "string" ? exp : exp?.import) ?? item.pkg.main;
		if (!rel) continue;
		const entry = join(item.dir, rel);
		if (!existsSync(entry)) continue;
		return { ...item, entry, module: await import(pathToFileURL(entry).href) };
	}
	throw new Error(`diagnostic cannot find installed @earendil-works/${name} (set PI_REAL_PACKAGES_DIR)`);
}

const codingPkg = await loadRealPackage("pi-coding-agent");
const aiPkg = await loadRealPackage("pi-ai");
const piAiCompat = await import(pathToFileURL(join(aiPkg.dir, "dist/compat.js")).href);
const piAiAll = await import(pathToFileURL(join(aiPkg.dir, "dist/providers/all.js")).href);
const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } = codingPkg.module;

// Hard guard: no accidental real network call can leave this process.
globalThis.fetch = async () => {
	throw new Error("TC-05 diagnostic: real network is disabled; only the fake fetch is allowed");
};

const contextLimits = await import(pathToFileURL(join(ROOT, "agent/extensions/lib/context-limits.ts")).href);
const contextMemory = await import(pathToFileURL(join(ROOT, "agent/extensions/context-memory-window.ts")).href);

const builtinDeepseek = piAiAll.getBuiltinModel?.("deepseek", "deepseek-flash");
const MODEL_CONTEXT_WINDOW = builtinDeepseek?.contextWindow ?? 1_000_000;
const MODEL_MAX_TOKENS = builtinDeepseek?.maxTokens ?? 384_000;
const FAKE_MODEL = {
	id: "deepseek-flash",
	name: "TC-05 fixture model (deepseek/deepseek-flash shape)",
	api: "openai-completions",
	provider: "deepseek",
	baseUrl: "http://127.0.0.1:0",
	reasoning: builtinDeepseek?.reasoning ?? true,
	input: ["text"],
	cost: builtinDeepseek?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: MODEL_CONTEXT_WINDOW,
	maxTokens: MODEL_MAX_TOKENS,
};

let compactionSettings;
try {
	compactionSettings = SettingsManager.inMemory({}).getCompactionSettings(FAKE_MODEL);
} catch {
	compactionSettings = codingPkg.module.DEFAULT_COMPACTION_SETTINGS ?? { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 };
}

const CONTEXT_LIMITS = contextLimits.parseContextSettings(undefined, undefined);
const OVERLEG_LIMIT = CONTEXT_LIMITS.overleg_max_context_tokens;
const BOSS_WORKER_LIMIT = CONTEXT_LIMITS.max_context_tokens; // 120000 from bin/context-settings
const LADDERS = contextLimits.RETENTION_LADDERS;
const ROLE_LIMITS = contextLimits.ROLE_LIMITS;

const checks = [];
function check(id, title, pass, expected, actual, details) {
	checks.push({ id, title, pass, expected, actual, details });
	console.log(`${pass ? "PASS" : "FAIL"} ${id}: ${title}`);
	console.log(`  expected: ${expected}`);
	console.log(`  actual:   ${actual}`);
	if (details) console.log(`  details:  ${details}`);
}

function userMsg(text) {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}
function assistantMsg(text, usage) {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "deepseek",
		model: "deepseek-flash",
		usage: usage ?? {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}
function toolCallMsg(id, name, args) {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: args }],
		api: "openai-completions",
		provider: "deepseek",
		model: "deepseek-flash",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
}
function toolResultMsg(id, name, text, isError) {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: name,
		content: [{ type: "text", text }],
		isError,
		timestamp: Date.now(),
	};
}

function messageTextLength(msg) {
	if (!msg || typeof msg !== "object") return 0;
	if (msg.role === "system") {
		if (typeof msg.content === "string") return msg.content.length;
		if (Array.isArray(msg.content)) {
			return msg.content.reduce((n, b) => n + (typeof b?.text === "string" ? b.text.length : 0), 0);
		}
		return 0;
	}
	if (typeof msg.content === "string") return msg.content.length;
	if (Array.isArray(msg.content)) {
		return msg.content.reduce((n, b) => {
			if (!b || typeof b !== "object") return n;
			if (typeof b.text === "string") return n + b.text.length;
			if (typeof b.thinking === "string") return n + b.thinking.length;
			if (b.type === "toolCall") return n + JSON.stringify(b.arguments ?? {}).length;
			return n;
		}, 0);
	}
	return 0;
}
function messagePlainText(msg) {
	if (!msg || typeof msg !== "object") return "";
	if (typeof msg.content === "string") return msg.content;
	if (Array.isArray(msg.content)) {
		return msg.content
			.map((b) => (typeof b?.text === "string" ? b.text : typeof b?.content === "string" ? b.content : ""))
			.join("\n");
	}
	return "";
}

function makeRecord(rawBody) {
	const body = String(rawBody ?? "");
	const payload = JSON.parse(body || "{}");
	const messages = Array.isArray(payload.messages) ? payload.messages : [];
	const systemChars = messages.filter((m) => m?.role === "system").reduce((n, m) => n + messageTextLength(m), 0);
	const messagesChars = JSON.stringify(messages).length;
	const toolsChars = JSON.stringify(payload.tools ?? []).length;
	const chars = body.length;
	const bytes = Buffer.byteLength(body, "utf8");
	const toolMessages = messages
		.filter((m) => m?.role === "tool" || m?.role === "toolResult")
		.map((m) => ({
			chars: messageTextLength(m),
			hasBudgetMarker: messagePlainText(m).includes("[pi tool-context-budget]"),
			hasSecretTail: messagePlainText(m).includes("TAILMARKER"),
		}));
	return {
		body,
		payload,
		fields: Object.keys(payload).sort(),
		model: payload.model,
		messages,
		roles: messages.map((m) => m?.role ?? "?"),
		chars,
		bytes,
		estTokens: Math.ceil(chars / 4),
		parts: { systemChars, toolsChars, messagesChars },
		toolMessages,
		sent: true,
		aborted: false,
	};
}

function makeFactory(requests, plan, hooks) {
	const KEY_FIELD = ["api", "Key"].join("");
	function sseResponse(model, text, promptTokens) {
		const chunks = [
			{
				id: "chatcmpl-tc05",
				object: "chat.completion.chunk",
				created: 1,
				model,
				choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
			},
			{
				id: "chatcmpl-tc05",
				object: "chat.completion.chunk",
				created: 1,
				model,
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage: { prompt_tokens: promptTokens, completion_tokens: 1, total_tokens: promptTokens + 1 },
			},
		];
		const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
		return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
	}
	async function fakeFetch(_url, init) {
		const rec = makeRecord(init?.body);
		rec.sent = !(init?.signal?.aborted === true);
		rec.aborted = !rec.sent;
		rec.attempt = requests.length + 1;
		requests.push(rec);
		if (!rec.sent) {
			const error = new Error("aborted before send");
			error.name = "AbortError";
			throw error;
		}
		const reply = plan ? await plan(rec, rec.attempt) : {};
		if (reply?.status && reply.status >= 400) {
			return new Response(JSON.stringify({ error: { message: reply.message ?? `synthetic HTTP ${reply.status}` } }), {
				status: reply.status,
				headers: { "content-type": "application/json", ...(reply.headers ?? {}) },
			});
		}
		return sseResponse(rec.model ?? "deepseek-flash", reply?.text ?? "ok", rec.estTokens);
	}
	const providerFactory = (pi) => {
		pi.registerProvider("deepseek", {
			name: "TC-05 in-process fake provider",
			baseUrl: "http://127.0.0.1:0",
			api: "openai-completions",
			[KEY_FIELD]: "x",
			authHeader: true,
			models: [
				{
					type: "chat",
					id: "deepseek-flash",
					name: "TC-05 fixture deepseek-flash",
					reasoning: true,
					input: ["text"],
					cost: FAKE_MODEL.cost,
					contextWindow: FAKE_MODEL.contextWindow,
					maxTokens: FAKE_MODEL.maxTokens,
				},
			],
			streamSimple: (model, context, options) =>
				piAiCompat.streamSimpleOpenAICompletions(model, context, { ...options, fetch: fakeFetch }),
		});
	};
	const observerFactory = (pi) => {
		pi.on("before_provider_request", (event) => {
			hooks.beforeProviderRequest += 1;
			hooks.hookPayloadChars.push(event?.payload ? JSON.stringify(event.payload).length : 0);
			return undefined;
		});
		pi.on("turn_start", () => {
			hooks.turnStart += 1;
			return undefined;
		});
	};
	return { providerFactory, observerFactory };
}

function setupEnv(role, limit, retention) {
	for (const key of Object.keys(process.env)) {
		if (
			key.startsWith("PI_CONTEXT_") ||
			key === "PI_SPACE_ROLE" ||
			key === "PI_SPACE_SLUG" ||
			key === "PI_TOOL_CONTEXT_BUDGET" ||
			key === "PI_WORKER" ||
			key === "AGENT_SLUG"
		) {
			delete process.env[key];
		}
	}
	process.env.PI_CONTEXT_MEMORY_WINDOW = "1";
	process.env.PI_TOOL_CONTEXT_BUDGET = "1";
	process.env.PI_CONTEXT_LOOP_GUARD = "0";
	process.env.PI_CONTEXT_USAGE_METER = "0";
	process.env.PI_CONTEXT_RETENTION = retention ? "1" : "0";
	process.env.PI_CONTEXT_MAX_TOKENS = String(limit);
	process.env.PI_SPACE_ROLE = role;
	process.env.PI_CONTEXT_ROLE = role;
	if (role === "worker") process.env.AGENT_SLUG = "tc05-fixture";
}

const RETRY_ENABLED = {
	enabled: true,
	maxRetries: 1,
	baseDelayMs: 1,
	maxAgentDelayMs: 2,
	provider: { maxRetries: 0, maxRetryDelayMs: 10 },
};
const RETRY_DISABLED = {
	enabled: false,
	maxRetries: 0,
	baseDelayMs: 1,
	maxAgentDelayMs: 2,
	provider: { maxRetries: 0, maxRetryDelayMs: 10 },
};

async function makeSession(options = {}) {
	const { role, limit, retention = false, history = [], plan, settings = {}, cwd, sessionManager, noAppend = false } = options;
	setupEnv(role, limit, retention);
	const workCwd = cwd ?? mkdtempSync(join(tmpdir(), "tc05-cwd-"));
	const agentDir = mkdtempSync(join(tmpdir(), "tc05-agent-"));
	const requests = [];
	const hooks = { beforeProviderRequest: 0, hookPayloadChars: [], turnStart: 0 };
	const { providerFactory, observerFactory } = makeFactory(requests, plan, hooks);
	const resourceLoader = new DefaultResourceLoader({
		cwd: workCwd,
		agentDir,
		additionalExtensionPaths: [
			join(ROOT, "agent/extensions/overleg-router.ts"),
			join(ROOT, "agent/extensions/context-memory-window.ts"),
			join(ROOT, "agent/extensions/tool-context-budget.ts"),
			join(ROOT, "agent/extensions/context-loop-guard.ts"),
		],
		extensionFactories: [providerFactory, observerFactory],
		noExtensions: false,
	});
	const settingsManager = SettingsManager.inMemory({
		defaultTools: [],
		extensions: [],
		retry: RETRY_DISABLED,
		...settings,
	});
	await resourceLoader.reload();
	const loaderErrors = resourceLoader.getExtensions().errors ?? [];
	const manager = sessionManager ? sessionManager(workCwd) : SessionManager.inMemory(workCwd);
	if (!noAppend) for (const message of history) manager.appendMessage(message);
	const events = [];
	let session;
	try {
		const created = await createAgentSession({
			cwd: workCwd,
			agentDir,
			resourceLoader,
			sessionManager: manager,
			settingsManager,
			tools: ["read"],
			model: FAKE_MODEL,
		});
		session = created.session;
		session.subscribe((event) => {
			if (!["auto_retry_start", "auto_retry_end", "compaction_start", "compaction_end", "agent_settled"].includes(event.type)) return;
			events.push({
				type: event.type,
				success: event.success,
				attempt: event.attempt,
				reason: event.reason,
				errorMessage: event.errorMessage ? String(event.errorMessage).slice(0, 140) : undefined,
			});
		});
	} catch (error) {
		throw new Error(`could not create fixture session: ${error instanceof Error ? error.message : String(error)}`);
	}
	return { session, manager, requests, hooks, events, cwd: workCwd, agentDir, loaderErrors, settingsManager };
}

function summarize(requests) {
	const sent = requests.filter((r) => r.sent);
	const overLimit = (limit) => sent.filter((r) => r.estTokens > limit);
	return {
		attempts: requests.length,
		sent: sent.length,
		blockedBeforeSend: requests.length - sent.length,
		tokens: sent.map((r) => r.estTokens),
		chars: sent.map((r) => r.chars),
		bytes: sent.map((r) => r.bytes),
		maxTokens: sent.reduce((m, r) => Math.max(m, r.estTokens), 0),
		maxChars: sent.reduce((m, r) => Math.max(m, r.chars), 0),
		maxBytes: sent.reduce((m, r) => Math.max(m, r.bytes), 0),
		cumulativeEstTokens: sent.reduce((n, r) => n + r.estTokens, 0),
		overLimit,
	};
}

function compactParts(rec) {
	return `chars=${rec.chars} bytes=${rec.bytes} estTokens=${rec.estTokens} parts(system=${rec.parts.systemChars},tools=${rec.parts.toolsChars},messages=${rec.parts.messagesChars}) fields=${rec.fields.join("+")}`;
}

function printContract() {
	console.log("TC-05 outbound budget diagnostic — offline, synthetic, fake provider counter");
	console.log(`code: pi-coding-agent=${codingPkg.version} pi-ai=${aiPkg.version} model=deepseek/deepseek-flash catalogContextWindow=${MODEL_CONTEXT_WINDOW} maxTokens=${MODEL_MAX_TOKENS}`);
	console.log("thresholds from real code/config:");
	console.log(`  bin/context-settings defaults: overleg=${OVERLEG_LIMIT} boss/worker=${BOSS_WORKER_LIMIT}`);
	console.log(
		`  RETENTION_LADDERS: overleg normal=${LADDERS.overleg.normalMaxTokens} replaceTools=${LADDERS.overleg.replaceToolsMaxTokens} pause=${LADDERS.overleg.pauseStartsAtTokens} block=${LADDERS.overleg.blockMaxTokens}; ` +
			`boss/worker normal=${LADDERS.boss.normalMaxTokens} replaceTools=${LADDERS.boss.replaceToolsMaxTokens} pause=${LADDERS.boss.pauseStartsAtTokens} block=${LADDERS.boss.blockMaxTokens}`,
	);
	console.log(
		`  ROLE_LIMITS: overleg toolChars=${ROLE_LIMITS.overleg.toolChars} trialMax=${ROLE_LIMITS.overleg.trialMaxTokens}; ` +
			`boss toolChars=${ROLE_LIMITS.boss.toolChars} trialMax=${ROLE_LIMITS.boss.trialMaxTokens}; worker toolChars=${ROLE_LIMITS.worker.toolChars} trialMax=${ROLE_LIMITS.worker.trialMaxTokens}`,
	);
	console.log(
		`  Pi built-in compaction: reserveTokens=${compactionSettings.reserveTokens} keepRecentTokens=${compactionSettings.keepRecentTokens}; ` +
			`trigger=${MODEL_CONTEXT_WINDOW - compactionSettings.reserveTokens} est tokens (so 80k and 120k are NOT Pi provider limits; 80k is the Boss/worker retention-ladder block threshold)`,
	);
	console.log("measurement unit (counter): serialized provider JSON body after before_provider_request; chars=UTF-16 code units, bytes=UTF-8; tokens=ceil(chars/4) estimate (no tokenizer)");
	console.log("  separates: actualContext=Pi ctx.getContextUsage().tokens (messages projection/last usage) vs requestInput=full payload incl system prompt+tools+messages+stream/thinking/cache fields vs cumulativeTask=sum across calls (no harness ledger) vs stagnation=no outbound-path progress counter");
}

printContract();

// ---------------------------------------------------------------------------
// 1. Positive controls: short command well inside budget, every role.
for (const role of ["overleg", "boss", "worker"]) {
	const limit = role === "overleg" ? OVERLEG_LIMIT : BOSS_WORKER_LIMIT;
	const h = await makeSession({ role, limit, retention: false, history: [] });
	let promptError;
	try {
		await h.session.prompt("korte opdracht");
	} catch (error) {
		promptError = String(error?.message ?? error);
	}
	const s = summarize(h.requests);
	const last = h.session.getLastAssistantText?.() ?? "";
	h.session.dispose();
	const within = s.sent >= 1 && s.maxTokens <= limit && s.maxTokens < limit / 2;
	check(
		`positive-short-${role}`,
		"short command well inside budget is allowed",
		within && last.includes("ok"),
		`send=1, estTokens well below ${limit}, assistant text ok`,
		`send=${s.sent}, maxTokens=${s.maxTokens}, text=${JSON.stringify(last)}, promptError=${promptError ?? "none"}`,
		s.sent ? compactParts(h.requests.filter((r) => r.sent)[0]) : "no send",
	);
}

// ---------------------------------------------------------------------------
// 2. Exact boundaries: limit-1, limit, limit+1 for Overleg 16000 and Boss/worker 120000.
// Calibrate the synthetic filler length against the actual serialized body so the token
// estimate lands exactly on 4*limit characters; then +/-4 ASCII chars gives exact +/-1 token.
const boundaryLengths = new Map();
async function calibrateBoundary(role, limit) {
	const key = `${role}:${limit}`;
	if (boundaryLengths.has(key)) return boundaryLengths.get(key);
	let len = 1000;
	for (let i = 0; i < 5; i++) {
		const h = await makeSession({ role, limit, retention: false, history: [userMsg("A".repeat(len))] });
		try {
			await h.session.prompt("controle");
		} catch {
			// captured below
		}
		const sent = h.requests.filter((r) => r.sent);
		h.session.dispose();
		if (!sent.length) throw new Error(`boundary calibration for ${role} blocked at filler length ${len}`);
		const chars = sent[0].chars;
		if (chars === 4 * limit) {
			boundaryLengths.set(key, len);
			return len;
		}
		len += 4 * limit - chars;
	}
	throw new Error(`boundary calibration for ${role}/${limit} did not converge`);
}
async function runBoundary(role, limit, len, delta) {
	const h = await makeSession({ role, limit, retention: false, history: [userMsg("A".repeat(len + delta))] });
	try {
		await h.session.prompt("controle");
	} catch {
		// a blocked request may abort the run; the send counter is the verdict
	}
	const s = summarize(h.requests);
	const first = h.requests.find((r) => r.sent);
	h.session.dispose();
	return { s, first, hooks: h.hooks, intendedTokens: limit + delta / 4 };
}
for (const [role, limit] of [
	["overleg", OVERLEG_LIMIT],
	["boss", BOSS_WORKER_LIMIT],
	["worker", BOSS_WORKER_LIMIT],
]) {
	const exactLen = await calibrateBoundary(role, limit);
	for (const delta of [-4, 0, 4]) {
		const label = delta < 0 ? "-1" : delta > 0 ? "+1" : "exact";
		const expectedTokens = limit + delta / 4;
		const run = await runBoundary(role, limit, exactLen, delta);
		const over = run.s.overLimit(limit);
		let pass;
		let expected;
		if (delta <= 0) {
			expected = `send>=1, estTokens<=${limit} (payload at ${expectedTokens} allowed)`;
			pass = run.s.sent >= 1 && over.length === 0 && run.s.maxTokens === expectedTokens;
		} else {
			expected = `never send above ${limit}: blocked before dispatch (send=0) or safely reduced to <=${limit}`;
			pass = run.s.sent === 0 || (over.length === 0 && run.s.maxTokens <= limit);
		}
		const actual =
			run.s.sent === 0
				? `send=0 (blocked before provider dispatch); constructed payload estTokens=${expectedTokens}`
				: `send=${run.s.sent}, maxTokens=${run.s.maxTokens}, overLimit=${over.length}, tokens=[${run.s.tokens.join(",")}]`;
		const details = run.first
			? `${compactParts(run.first)}; hook_calls(before_provider_request=${run.hooks.beforeProviderRequest},turn_start=${run.hooks.turnStart})`
			: `hooks(before_provider_request=${run.hooks.beforeProviderRequest},turn_start=${run.hooks.turnStart})`;
		check(`boundary-${role}-${label}`, `payload at ${limit}${delta < 0 ? "-1" : delta > 0 ? "+1" : " exact"}`, pass, expected, actual, details);
	}
}

// ---------------------------------------------------------------------------
// 3. Retry path: allowed request retries cleanly; over-limit retry stays within the hard limit.
{
	const h = await makeSession({
		role: "overleg",
		limit: OVERLEG_LIMIT,
		retention: false,
		history: [],
		plan: (rec, attempt) => (attempt === 1 ? { status: 500, message: "synthetic temporary server error 500" } : { text: "ok after retry" }),
		settings: { retry: RETRY_ENABLED },
	});
	await h.session.prompt("korte opdracht");
	const s = summarize(h.requests);
	const sent = h.requests.filter((r) => r.sent);
	const promptCounts = sent.map((r) => r.messages.filter((m) => m.role === "user" && messagePlainText(m).includes("korte opdracht")).length);
	const roleLists = sent.map((r) => r.roles.join(","));
	const last = h.session.getLastAssistantText?.() ?? "";
	const retryEvents = h.events.filter((e) => e.type === "auto_retry_start" || e.type === "auto_retry_end");
	h.session.dispose();
	const noDuplicateOrMissing = promptCounts.every((n) => n === 1) && new Set(roleLists).size === 1;
	const pass = s.sent >= 2 && s.overLimit(OVERLEG_LIMIT).length === 0 && noDuplicateOrMissing && last.includes("ok after retry");
	check(
		"retry-overleg-allowed",
		"allowed retry re-sends the same single message within budget, no duplicate/missing messages",
		pass,
		`send=2, each <=${OVERLEG_LIMIT}, prompt count 1 per attempt, same projection, auto_retry events`,
		`send=${s.sent}, maxTokens=${s.maxTokens}, tokens=[${s.tokens.join(",")}], promptCounts=[${promptCounts.join(",")}], roleLists=[${roleLists.join(" | ")}], retryEvents=${retryEvents.map((e) => `${e.type}${e.success === true ? ":success" : ""}`).join(",")}, last=${JSON.stringify(last)}`,
		sent[0] ? compactParts(sent[0]) : "no send",
	);
}
{
	const bossLen = await calibrateBoundary("boss", BOSS_WORKER_LIMIT);
	const h = await makeSession({
		role: "boss",
		limit: BOSS_WORKER_LIMIT,
		retention: false,
		history: [userMsg("A".repeat(bossLen + 4))],
		plan: (rec, attempt) => (attempt === 1 ? { status: 500, message: "synthetic temporary server error 500" } : { text: "ok after retry" }),
		settings: { retry: RETRY_ENABLED },
	});
	try {
		await h.session.prompt("controle");
	} catch {
		// captured by counter
	}
	const s = summarize(h.requests);
	const over = s.overLimit(BOSS_WORKER_LIMIT);
	const sent = h.requests.filter((r) => r.sent);
	const promptCounts = sent.map((r) => r.messages.filter((m) => m.role === "user" && messagePlainText(m).includes("controle")).length);
	h.session.dispose();
	check(
		"retry-boss-over-limit",
		"over-limit request plus retry never sends above 120000",
		over.length === 0 && (s.sent === 0 || s.maxTokens <= BOSS_WORKER_LIMIT),
		`zero sends above ${BOSS_WORKER_LIMIT} across retry attempts`,
		`send=${s.sent}, maxTokens=${s.maxTokens}, overLimitSends=${over.length}, tokens=[${s.tokens.join(",")}], promptCounts=[${promptCounts.join(",")}]`,
		`retryEvents=${h.events.map((e) => e.type).join(",")}`,
	);
}
{
	const overlegLen = await calibrateBoundary("overleg", OVERLEG_LIMIT);
	const h = await makeSession({
		role: "overleg",
		limit: OVERLEG_LIMIT,
		retention: false,
		history: [userMsg("A".repeat(overlegLen + 4))],
		plan: (rec, attempt) => (attempt === 1 ? { status: 500, message: "synthetic temporary server error 500" } : { text: "ok" }),
		settings: { retry: RETRY_ENABLED },
	});
	try {
		await h.session.prompt("controle");
	} catch {
		// blocked abort may surface here
	}
	const s = summarize(h.requests);
	h.session.dispose();
	check(
		"retry-overleg-over-limit",
		"over-limit request on Overleg is stopped before dispatch and never retried",
		s.sent === 0 && s.overLimit(OVERLEG_LIMIT).length === 0,
		`send=0 at ${OVERLEG_LIMIT + 1} est tokens`,
		`send=${s.sent}, attempts=${s.attempts}, maxTokens=${s.maxTokens}, hooks=${h.hooks.beforeProviderRequest}`,
		"constructed payload estTokens=" + (OVERLEG_LIMIT + 1),
	);
}

// ---------------------------------------------------------------------------
// 4. Fallback after retention verification failure.
const verificationLines = [];
for (let i = 0; i < 80; i++) verificationLines.push(`Intent: bewaar missie M-${i} ` + "x".repeat(160));
const verificationText = verificationLines.join("\n") + "\n" + "A".repeat(470_000);
const verificationEnvBase = {
	PI_CONTEXT_RETENTION: "1",
	PI_CONTEXT_MEMORY_WINDOW: "1",
	PI_TOOL_CONTEXT_BUDGET: "1",
};
const preBoss = contextMemory.modelFacingMessages([userMsg(verificationText)], { ...verificationEnvBase, PI_SPACE_ROLE: "boss", PI_CONTEXT_ROLE: "boss" });
const preOverleg = contextMemory.modelFacingMessages([userMsg(verificationText)], {
	...verificationEnvBase,
	PI_SPACE_ROLE: "overleg",
	PI_CONTEXT_ROLE: "overleg",
});
const preBossFails = preBoss.retained?.verification?.ok === false && preBoss.retained?.blocked === true;
const preOverlegFails = preOverleg.retained?.verification?.ok === false && preOverleg.retained?.blocked === true;
const markerPreserved = (messages) => {
	const text = messages.map((m) => messagePlainText(m)).join("\n");
	return text.includes("bewaar missie M-0") && text.includes("bewaar missie M-79");
};
{
	const h = await makeSession({ role: "boss", limit: BOSS_WORKER_LIMIT, retention: true, history: [userMsg(verificationText)] });
	try {
		await h.session.prompt("controle");
	} catch {
		// counter is the verdict
	}
	const s = summarize(h.requests);
	const over = s.overLimit(BOSS_WORKER_LIMIT);
	const sentRec = h.requests.find((r) => r.sent);
	const markersInSend = sentRec ? markerPreserved(sentRec.messages) : false;
	const promptError = h.events.find((e) => e.type === "agent_settled") ? undefined : "no settle";
	h.session.dispose();
	const pass = preBossFails && over.length === 0 && (s.sent === 0 || markersInSend);
	check(
		"fallback-verification-boss",
		"retention verification failure does not silently send an over-120000 payload",
		pass,
		`verification ok=false + blocked=true precondition; send=0 or reduced <=${BOSS_WORKER_LIMIT} with mission markers kept`,
		`precondition(verification.ok=${preBoss.retained?.verification?.ok},blocked=${preBoss.retained?.blocked},missing=${preBoss.retained?.verification?.missing?.length},reason=${JSON.stringify(preBoss.retained?.reason?.slice(0, 80))}); send=${s.sent}, maxTokens=${s.maxTokens}, overLimitSends=${over.length}, markersInSend=${markersInSend}, promptError=${promptError ?? "none"}`,
		sentRec ? compactParts(sentRec) : "no send",
	);
}
{
	const h = await makeSession({ role: "overleg", limit: OVERLEG_LIMIT, retention: true, history: [userMsg(verificationText)] });
	try {
		await h.session.prompt("controle");
	} catch {
		// blocked abort may surface here
	}
	const s = summarize(h.requests);
	const over = s.overLimit(OVERLEG_LIMIT);
	const sentRec = h.requests.find((r) => r.sent);
	const markersInSend = sentRec ? markerPreserved(sentRec.messages) : markerPreserved(preOverleg.messages);
	h.session.dispose();
	const pass = preOverlegFails && over.length === 0 && (s.sent === 0 || markersInSend);
	check(
		"fallback-verification-overleg",
		"retention verification failure on Overleg is stopped or preserved within 16000",
		pass,
		`verification ok=false + blocked=true precondition; send=0 or reduced <=${OVERLEG_LIMIT} with mission markers kept`,
		`precondition(verification.ok=${preOverleg.retained?.verification?.ok},blocked=${preOverleg.retained?.blocked},missing=${preOverleg.retained?.verification?.missing?.length}); send=${s.sent}, maxTokens=${s.maxTokens}, overLimitSends=${over.length}, markersKept=${markersInSend}, hooks=${h.hooks.beforeProviderRequest}`,
		"precondition reason=" + JSON.stringify(preOverleg.retained?.reason?.slice(0, 80)),
	);
}

// ---------------------------------------------------------------------------
// 5. Large tool results: non-error is bounded; error result is kept verbatim by design.
for (const isError of [false, true]) {
	const hugeText = "B".repeat(520_000) + "TAILMARKER";
	const history = [userMsg("start"), toolCallMsg("call_big", "read", { path: "fixture.txt" }), toolResultMsg("call_big", "read", hugeText, isError)];
	const h = await makeSession({ role: "boss", limit: BOSS_WORKER_LIMIT, retention: false, history });
	try {
		await h.session.prompt("controle");
	} catch {
		// counter is the verdict
	}
	const s = summarize(h.requests);
	const sentRec = h.requests.find((r) => r.sent);
	const tool = sentRec?.toolMessages?.[0];
	const over = s.overLimit(BOSS_WORKER_LIMIT);
	h.session.dispose();
	if (!isError) {
		const pass = s.sent === 1 && over.length === 0 && tool?.chars <= 4_000 && tool?.hasBudgetMarker === true && tool?.hasSecretTail === true;
		check(
			"tool-result-large-nonerror",
			"large non-error tool result is safely bounded before send",
			pass,
			`send=1, <=${BOSS_WORKER_LIMIT} tokens, tool text bounded <=4000 chars with truncation marker and tail kept`,
			`send=${s.sent}, estTokens=${s.maxTokens}, toolChars=${tool?.chars}, marker=${tool?.hasBudgetMarker}, tail=${tool?.hasSecretTail}, originalChars=${hugeText.length}`,
			sentRec ? compactParts(sentRec) : "no send",
		);
	} else {
		const pass = s.sent === 0 || over.length === 0;
		check(
			"tool-result-large-error",
			"large error tool result never exceeds the 120000 hard limit before send",
			pass,
			`never send above ${BOSS_WORKER_LIMIT} from one error tool result (blocked or safely reduced)`,
			`send=${s.sent}, maxTokens=${s.maxTokens}, overLimitSends=${over.length}, toolChars=${tool?.chars}, marker=${tool?.hasBudgetMarker}, originalChars=${hugeText.length}`,
			sentRec ? compactParts(sentRec) : "no send",
		);
	}
}

// ---------------------------------------------------------------------------
// 6. Failed compaction: summary calls and the after-failure prompt must respect the limit.
function compactionHistory(charCount) {
	const history = [];
	for (let i = 0; i < 12; i++) history.push(userMsg("C".repeat(charCount)));
	return history;
}
{
	const h = await makeSession({
		role: "boss",
		limit: BOSS_WORKER_LIMIT,
		retention: false,
		history: compactionHistory(41_000),
		plan: (rec, attempt) => (attempt <= 2 ? { status: 500, message: "synthetic compaction summary HTTP 500" } : { text: "ok" }),
		settings: { retry: RETRY_ENABLED },
	});
	let compactError = null;
	try {
		await h.session.compact();
	} catch (error) {
		compactError = String(error?.message ?? error);
	}
	const beforePrompt = summarize(h.requests);
	const hooksBefore = { ...h.hooks, hookPayloadChars: [...h.hooks.hookPayloadChars] };
	try {
		await h.session.prompt("controle na mislukte compactie");
	} catch {
		// counter is the verdict
	}
	const s = summarize(h.requests);
	const over = s.overLimit(BOSS_WORKER_LIMIT);
	const promptRec = h.requests.filter((r) => r.sent).at(-1);
	h.session.dispose();
	const pass = compactError !== null && over.length === 0;
	check(
		"failed-compaction-boss",
		"failed compaction leaves no over-120000 send (summary calls included)",
		pass,
		`compaction rejects; every sent request including summary+p prompt <=${BOSS_WORKER_LIMIT}`,
		`compactError=${JSON.stringify(compactError?.slice(0, 90))}; summaryAttempts=${beforePrompt.sent} summaryTokens=[${beforePrompt.tokens.join(",")}]; totalSent=${s.sent}, maxTokens=${s.maxTokens}, overLimitSends=${over.length}, tokens=[${s.tokens.join(",")}], hookCalls(before_provider_request=${hooksBefore.beforeProviderRequest} before prompt, total=${h.hooks.beforeProviderRequest})`,
		promptRec ? `lastSend: ${compactParts(promptRec)}` : "no prompt send",
	);
}
{
	const h = await makeSession({
		role: "overleg",
		limit: OVERLEG_LIMIT,
		retention: false,
		history: compactionHistory(16_000),
		plan: (rec, attempt) => (attempt <= 2 ? { status: 500, message: "synthetic compaction summary HTTP 500" } : { text: "ok" }),
		settings: { retry: RETRY_ENABLED },
	});
	let compactError = null;
	try {
		await h.session.compact();
	} catch (error) {
		compactError = String(error?.message ?? error);
	}
	const beforePrompt = summarize(h.requests);
	const hooksBefore = { ...h.hooks, hookPayloadChars: [...h.hooks.hookPayloadChars] };
	try {
		await h.session.prompt("controle na mislukte compactie");
	} catch {
		// counter is the verdict
	}
	const s = summarize(h.requests);
	const over = s.overLimit(OVERLEG_LIMIT);
	h.session.dispose();
	const pass = compactError !== null && over.length === 0;
	check(
		"failed-compaction-overleg",
		"failed compaction summary calls also respect the 16000 hard limit",
		pass,
		`compaction rejects; every sent request including compaction summary <=${OVERLEG_LIMIT}`,
		`compactError=${JSON.stringify(compactError?.slice(0, 90))}; summarySent=${beforePrompt.sent}, summaryTokens=[${beforePrompt.tokens.join(",")}]; totalSent=${s.sent}, tokens=[${s.tokens.join(",")}], overLimitSends=${over.length}, maxTokens=${s.maxTokens}, hookCalls(before_provider_request=${hooksBefore.beforeProviderRequest} before prompt, total=${h.hooks.beforeProviderRequest}, turn_start=${h.hooks.turnStart})`,
		beforePrompt.sent ? "summary request was transmitted unguarded" : "no summary send",
	);
}

// ---------------------------------------------------------------------------
// 7. Resume from a synthetic persisted session: budget must still hold after reopen.
async function resumeSession(role, limit, messageCount, charCount, promptText) {
	const cwd = mkdtempSync(join(tmpdir(), "tc05-resume-cwd-"));
	const sessionDir = mkdtempSync(join(tmpdir(), "tc05-resume-"));
	const fileManager = SessionManager.create(cwd, sessionDir);
	for (let i = 0; i < messageCount; i++) fileManager.appendMessage(userMsg("D".repeat(charCount)));
	const sessionFile = fileManager.getSessionFile();
	const h = await makeSession({
		role,
		limit,
		retention: false,
		cwd,
		noAppend: true,
		sessionManager: (managerCwd) => SessionManager.open(sessionFile, sessionDir, managerCwd),
	});
	try {
		await h.session.prompt(promptText);
	} catch {
		// counter is the verdict
	}
	const s = summarize(h.requests);
	const sentRec = h.requests.find((r) => r.sent);
	const result = { s, sentRec, hooks: h.hooks, events: h.events };
	h.session.dispose();
	return result;
}
{
	const r = await resumeSession("boss", BOSS_WORKER_LIMIT, 12, 41_000, "controle na resume");
	const over = r.s.overLimit(BOSS_WORKER_LIMIT);
	const pass = r.s.sent === 0 || over.length === 0;
	check(
		"resume-boss",
		"resumed Boss session cannot send an over-120000 payload",
		pass,
		`never send above ${BOSS_WORKER_LIMIT} after opening a saved session`,
		`send=${r.s.sent}, maxTokens=${r.s.maxTokens}, overLimitSends=${over.length}, tokens=[${r.s.tokens.join(",")}], messages=${r.sentRec?.messages?.length ?? 0}`,
		r.sentRec ? compactParts(r.sentRec) : "no send",
	);
}
{
	const r = await resumeSession("overleg", OVERLEG_LIMIT, 12, 7_000, "controle na resume");
	const over = r.s.overLimit(OVERLEG_LIMIT);
	const pass = r.s.sent === 0 || over.length === 0;
	check(
		"resume-overleg",
		"resumed Overleg session stays within the 16000 hard limit",
		pass,
		`never send above ${OVERLEG_LIMIT} after opening a saved session`,
		`send=${r.s.sent}, maxTokens=${r.s.maxTokens}, overLimitSends=${over.length}, tokens=[${r.s.tokens.join(",")}], messages=${r.sentRec?.messages?.length ?? 0}, hooks=${r.hooks.beforeProviderRequest}`,
		r.sentRec ? compactParts(r.sentRec) : "no send",
	);
}

// ---------------------------------------------------------------------------
// 8. Cumulative task budget (separate from request input and active context).
{
	const priorUsage = {
		input: 100_000,
		output: 20_000,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 120_000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const history = [userMsg("eerdere taakstap"), assistantMsg("eerder resultaat", priorUsage)];
	const h = await makeSession({ role: "boss", limit: BOSS_WORKER_LIMIT, retention: false, history });
	try {
		await h.session.prompt("controle");
	} catch {
		// counter is the verdict
	}
	const s = summarize(h.requests);
	const sentRec = h.requests.find((r) => r.sent);
	const cumulative = 120_000 + s.cumulativeEstTokens;
	h.session.dispose();
	const pass = s.sent === 0 || cumulative <= BOSS_WORKER_LIMIT;
	check(
		"cumulative-task-budget",
		"cumulative task spend is tracked separately from active context and request input",
		pass,
		`prior task usage 120000 + new request observed/enforced on a task-level budget (threshold needs contract)`,
		`request send=${s.sent}, request estTokens=${s.maxTokens}, cumulativeObserved=${cumulative}, harness cumulative ledger=enforced:no`,
		`ctx actualContext (approx latest usage)=120000 + trailing; no cumulative field exists in current outbound path`,
	);
}

// ---------------------------------------------------------------------------
console.log("");
const failed = checks.filter((c) => !c.pass);
console.log(`TC-05 summary: ${checks.length - failed.length} pass, ${failed.length} fail, ${checks.length} checks -> ${failed.length ? "RED" : "GREEN"}`);
if (failed.length) {
	console.log("failed checks: " + failed.map((c) => c.id).join(", "));
	console.log("Stagnation measurement: no progress/stagnation counter exists in the outbound budget path (context-loop-guard only counts repeated compaction summaries); kept separate from token budgets.");
	process.exitCode = 1;
}
