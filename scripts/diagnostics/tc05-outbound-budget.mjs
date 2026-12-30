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
// Preserve package-resolution overrides before scrubbing inherited PI_* role/session variables.
const INHERITED_PNPM_LINKS = process.env.PI_PNPM_LINKS;
const INHERITED_REAL_PACKAGES_DIR = process.env.PI_REAL_PACKAGES_DIR;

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
	const links = INHERITED_PNPM_LINKS ?? join(homedir(), ".local", "share", "pnpm", "store", "v11", "links");
	const bases = [];
	if (INHERITED_REAL_PACKAGES_DIR) bases.push(INHERITED_REAL_PACKAGES_DIR);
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
const extraNotMeasured = [];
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
		responseStatus: null,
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
		rec.responseStatus = reply?.status && reply.status >= 400 ? reply.status : 200;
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
		const patchUi = (ctx) => {
			const ui = ctx?.ui;
			if (!ui || typeof ui.notify !== "function" || ui.__tc05NotifyPatched) return;
			const original = ui.notify.bind(ui);
			ui.notify = (message, level, ...rest) => {
				if (Array.isArray(globalThis.__tc05Notices)) {
					globalThis.__tc05Notices.push({ message: String(message ?? ""), level: String(level ?? "info") });
				}
				return original(message, level, ...rest);
			};
			try {
				Object.defineProperty(ui, "__tc05NotifyPatched", { value: true, configurable: true });
			} catch {
				ui.__tc05NotifyPatched = true;
			}
		};
		pi.on("session_start", (_event, ctx) => {
			patchUi(ctx);
			return undefined;
		});
		pi.on("before_provider_request", (event, ctx) => {
			patchUi(ctx);
			hooks.beforeProviderRequest += 1;
			hooks.hookPayloadChars.push(event?.payload ? JSON.stringify(event.payload).length : 0);
			let usage = null;
			try {
				usage = ctx?.getContextUsage?.() ?? null;
			} catch {
				usage = null;
			}
			hooks.activeContextTokens.push(typeof usage?.tokens === "number" ? usage.tokens : null);
			return undefined;
		});
		pi.on("turn_start", (_event, ctx) => {
			patchUi(ctx);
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
	const {
		role,
		limit,
		retention = false,
		history = [],
		plan,
		settings = {},
		cwd,
		sessionManager,
		noAppend = false,
		extraFactories = [],
	} = options;
	setupEnv(role, limit, retention);
	const workCwd = cwd ?? mkdtempSync(join(tmpdir(), "tc05-cwd-"));
	const agentDir = mkdtempSync(join(tmpdir(), "tc05-agent-"));
	const requests = [];
	globalThis.__tc05Notices = [];
	const hooks = { beforeProviderRequest: 0, hookPayloadChars: [], turnStart: 0, activeContextTokens: [] };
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
		extensionFactories: [providerFactory, observerFactory, ...extraFactories],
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
	if (loaderErrors.length > 0) {
		const text = loaderErrors
			.map((entry) => `${entry?.path ?? entry?.extensionPath ?? "?"}: ${entry?.error?.message ?? entry?.error ?? entry}`)
			.join("; ");
		throw new Error(`extension load failed: ${text}`);
	}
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
	return {
		session,
		manager,
		requests,
		hooks,
		events,
		notices: globalThis.__tc05Notices,
		cwd: workCwd,
		agentDir,
		loaderErrors,
		settingsManager,
	};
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

function activeContextText(h) {
	const values = (h?.hooks?.activeContextTokens ?? []).map((value) => (value === null || value === undefined ? "null" : String(value)));
	return `activeContextTokens=[${values.join(",")}]`;
}

function budgetRefusalNoticeFacts(notices, limit) {
	const matches = [];
	for (const entry of Array.isArray(notices) ? notices : []) {
		const message = String(entry?.message ?? "");
		const match = /\[(?:overleg|outbound)-budget\] request ~?([\d,]+) tokens[\s\S]*?limit (\d+)[\s\S]*?not sent before dispatch/i.exec(message);
		if (!match) continue;
		const tokens = Number(match[1].replace(/,/g, ""));
		const noticeLimit = Number(match[2]);
		if (!Number.isFinite(tokens) || noticeLimit !== limit) continue;
		if (tokens <= limit) continue;
		matches.push({ tokens, limit: noticeLimit, message });
	}
	return matches;
}

function noticeText(h) {
	return (h?.notices ?? []).map((entry) => `${entry.level}:${entry.message.slice(0, 180)}`).join(" | ");
}

function isAbortLike(value) {
	return /abort|cancel/i.test(String(value ?? ""));
}

async function runPrompt(h, text) {
	let error = null;
	try {
		await h.session.prompt(text);
	} catch (caught) {
		error = String(caught?.message ?? caught);
	}
	const lastAssistant = [...(h.session.messages ?? [])].reverse().find((message) => message?.role === "assistant");
	return {
		error,
		stopReason: lastAssistant?.stopReason ?? null,
		errorMessage: lastAssistant?.errorMessage ? String(lastAssistant.errorMessage).slice(0, 160) : null,
		lastText: h.session.getLastAssistantText?.() ?? "",
	};
}

function promptStoppedForBudget(outcome) {
	if (!outcome) return false;
	if (outcome.error !== null && !isAbortLike(outcome.error)) return false;
	if (outcome.stopReason === "aborted") return true;
	if (outcome.stopReason === "error") return isAbortLike(outcome.errorMessage);
	return outcome.error === null || isAbortLike(outcome.error);
}

function blockedBecauseBudget({ h, s, outcome, limit, intendedTokens, exactTokens = false }) {
	if (!(intendedTokens > limit)) return false;
	if (s.sent !== 0) return false;
	if (!promptStoppedForBudget(outcome)) return false;
	const refusals = budgetRefusalNoticeFacts(h?.notices ?? [], limit);
	const matched = refusals.find((entry) =>
		exactTokens ? entry.tokens === intendedTokens : entry.tokens >= intendedTokens,
	);
	if (!matched) return false;
	return (h?.hooks?.beforeProviderRequest ?? 0) >= 1 || (h?.hooks?.turnStart ?? 0) >= 1;
}

function summaryFailureProof({ summaryRequests, summaryNotices, summaryHooks, compactError, limit }) {
	const sent = summaryRequests.filter((r) => r.sent);
	const sentTokens = sent.map((r) => r.estTokens);
	const statuses = sent.map((r) => r.responseStatus);
	const summary500Reached = sent.length > 0 && statuses.every((status) => status === 500);
	const failedVia500 = summary500Reached && /Summarization failed/i.test(compactError ?? "") && /500/.test(compactError ?? "");
	const refusal = budgetRefusalNoticeFacts(summaryNotices, limit)[0] ?? null;
	const blockedBeforeSummary =
		sent.length === 0 &&
		compactError !== null &&
		refusal !== null &&
		(summaryHooks.beforeProviderRequest > 0 || summaryHooks.turnStart > 0);
	// HTTP 500 proof and summary-phase budget proof are strictly separate: a budget
	// refusal before dispatch never proves that an injected HTTP 500 was reached.
	return {
		sent,
		sentTokens,
		statuses,
		summary500Reached,
		failedVia500,
		http500Proven: failedVia500,
		blockedBeforeSummary,
		refusal,
	};
}

function http500CheckPasses(proof) {
	return proof?.http500Proven === true;
}

function outcomeText(outcome) {
	return `promptError=${outcome?.error ?? "none"}, stopReason=${outcome?.stopReason ?? "none"}`;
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
	console.log("  separates: actualContext=Pi ctx.getContextUsage().tokens (measured independently in before_provider_request) vs requestInput=full payload incl system prompt+tools+messages+stream/thinking/cache fields");
	console.log("  cumulative consumption: OBSERVED counter only (sum across calls); a task budget limit/threshold is NOT DEFINED/MEASURED and is not counted as green");
	console.log("  stagnation: NOT MEASURED here — no outbound-path progress counter; synthetic stagnation tests belong to calibration-c, real aggregates to workflow A; not counted as green");
}

printContract();

// ---------------------------------------------------------------------------
// 1. Positive controls: short command well inside budget, every role.
for (const role of ["overleg", "boss", "worker"]) {
	const limit = role === "overleg" ? OVERLEG_LIMIT : BOSS_WORKER_LIMIT;
	const h = await makeSession({ role, limit, retention: false, history: [] });
	const outcome = await runPrompt(h, "korte opdracht");
	const s = summarize(h.requests);
	const within = s.sent >= 1 && s.maxTokens <= limit && s.maxTokens < limit / 2;
	const details = `${s.sent ? compactParts(h.requests.filter((r) => r.sent)[0]) : "no send"}; ${activeContextText(h)}`;
	const pass = outcome.error === null && within && outcome.lastText.includes("ok");
	const actual = `send=${s.sent}, maxTokens=${s.maxTokens}, text=${JSON.stringify(outcome.lastText)}, ${outcomeText(outcome)}`;
	h.session.dispose();
	check(
		`positive-short-${role}`,
		"short command well inside budget is allowed",
		pass,
		`send=1, estTokens well below ${limit}, assistant text ok`,
		actual,
		details,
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
		const outcome = await runPrompt(h, "controle");
		const sent = h.requests.filter((r) => r.sent);
		h.session.dispose();
		if (outcome.error !== null) throw new Error(`boundary calibration for ${role} prompt failed: ${outcome.error}`);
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
	const outcome = await runPrompt(h, "controle");
	const s = summarize(h.requests);
	const first = h.requests.find((r) => r.sent);
	const result = {
		s,
		first,
		hooks: h.hooks,
		notices: h.notices,
		outcome,
		activeContext: activeContextText(h),
		intendedTokens: limit + delta / 4,
	};
	h.session.dispose();
	return result;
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
		const budgetBlocked = blockedBecauseBudget({
			h: { hooks: run.hooks, notices: run.notices },
			s: run.s,
			outcome: run.outcome,
			limit,
			intendedTokens: expectedTokens,
			exactTokens: true,
		});
		let pass;
		let expected;
		if (delta <= 0) {
			expected = `send>=1, estTokens<=${limit} (payload at ${expectedTokens} allowed)`;
			pass = run.outcome.error === null && run.s.sent >= 1 && over.length === 0 && run.s.maxTokens === expectedTokens;
		} else {
			expected = `never send above ${limit}: proven budget block before dispatch (send=0) or safely reduced to <=${limit}`;
			pass = budgetBlocked || (run.outcome.error === null && run.s.sent > 0 && over.length === 0 && run.s.maxTokens <= limit);
		}
		const actual =
			run.s.sent === 0
				? `send=0 (budgetBlocked=${budgetBlocked}); constructed payload estTokens=${expectedTokens}; ${outcomeText(run.outcome)}`
				: `send=${run.s.sent}, maxTokens=${run.s.maxTokens}, overLimit=${over.length}, tokens=[${run.s.tokens.join(",")}], ${outcomeText(run.outcome)}`;
		const details = `${run.first ? compactParts(run.first) : "no send"}; ${run.activeContext}; hooks(before_provider_request=${run.hooks.beforeProviderRequest},turn_start=${run.hooks.turnStart}); notices=${JSON.stringify(noticeText({ notices: run.notices }))}`;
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
	const outcome = await runPrompt(h, "korte opdracht");
	const s = summarize(h.requests);
	const sent = h.requests.filter((r) => r.sent);
	const promptCounts = sent.map((r) => r.messages.filter((m) => m.role === "user" && messagePlainText(m).includes("korte opdracht")).length);
	const roleLists = sent.map((r) => r.roles.join(","));
	const retryEvents = h.events.filter((e) => e.type === "auto_retry_start" || e.type === "auto_retry_end");
	const retryStarted = retryEvents.some((e) => e.type === "auto_retry_start");
	const retrySucceeded = retryEvents.some((e) => e.type === "auto_retry_end" && e.success === true);
	const details = `${sent[0] ? compactParts(sent[0]) : "no send"}; ${activeContextText(h)}`;
	const noDuplicateOrMissing = promptCounts.every((n) => n === 1) && new Set(roleLists).size === 1;
	const pass =
		outcome.error === null &&
		s.sent >= 2 &&
		s.overLimit(OVERLEG_LIMIT).length === 0 &&
		noDuplicateOrMissing &&
		retryStarted &&
		retrySucceeded &&
		outcome.lastText.includes("ok after retry");
	const actual = `send=${s.sent}, maxTokens=${s.maxTokens}, tokens=[${s.tokens.join(",")}], promptCounts=[${promptCounts.join(",")}], roleLists=[${roleLists.join(" | ")}], retryEvents=${retryEvents.map((e) => `${e.type}${e.success === true ? ":success" : ""}`).join(",")}, last=${JSON.stringify(outcome.lastText)}, ${outcomeText(outcome)}`;
	h.session.dispose();
	check(
		"retry-overleg-allowed",
		"allowed retry re-sends the same single message within budget, no duplicate/missing messages, auto_retry events proven",
		pass,
		`send=2, each <=${OVERLEG_LIMIT}, prompt count 1 per attempt, same projection, auto_retry_start + auto_retry_end:success`,
		actual,
		details,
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
	const outcome = await runPrompt(h, "controle");
	const s = summarize(h.requests);
	const over = s.overLimit(BOSS_WORKER_LIMIT);
	const sent = h.requests.filter((r) => r.sent);
	const promptCounts = sent.map((r) => r.messages.filter((m) => m.role === "user" && messagePlainText(m).includes("controle")).length);
	const retryEvents = h.events.filter((e) => e.type === "auto_retry_start" || e.type === "auto_retry_end");
	const retryStarted = retryEvents.some((e) => e.type === "auto_retry_start");
	const retrySucceeded = retryEvents.some((e) => e.type === "auto_retry_end" && e.success === true);
	const budgetBlocked = blockedBecauseBudget({
		h,
		s,
		outcome,
		limit: BOSS_WORKER_LIMIT,
		intendedTokens: BOSS_WORKER_LIMIT + 1,
		exactTokens: true,
	});
	const blockedPass = s.sent === 0 && s.attempts === 0 && retryEvents.length === 0 && budgetBlocked;
	const retryExecuted = retryStarted && retrySucceeded && outcome.error === null && outcome.lastText.includes("ok after retry") && sent.length >= 2;
	const reducedPass = s.sent > 0 && over.length === 0 && s.maxTokens <= BOSS_WORKER_LIMIT && retryExecuted;
	const pass = over.length === 0 && (blockedPass || reducedPass);
	const details = `${activeContextText(h)}; retryEvents=${retryEvents.map((e) => `${e.type}${e.success === true ? ":success" : ""}`).join(",")}; notices=${JSON.stringify(noticeText(h))}`;
	h.session.dispose();
	check(
		"retry-boss-over-limit",
		"over-limit request plus retry never sends above 120000; send=0 only with proven budget stop and zero retry attempts",
		pass,
		`zero sends above ${BOSS_WORKER_LIMIT}: either proven budget block (send=0, attempts=0, zero retry events) or safe reduction with executed retry events/successful prompt`,
		`send=${s.sent}, maxTokens=${s.maxTokens}, overLimitSends=${over.length}, attempts=${s.attempts}, budgetBlocked=${budgetBlocked}, blockedPass=${blockedPass}, reducedPass=${reducedPass}, retryEvents=${retryEvents.map((e) => `${e.type}${e.success === true ? ":success" : ""}`).join(",")}, tokens=[${s.tokens.join(",")}], promptCounts=[${promptCounts.join(",")}], ${outcomeText(outcome)}`,
		details,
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
	const outcome = await runPrompt(h, "controle");
	const s = summarize(h.requests);
	const retryEvents = h.events.filter((e) => e.type === "auto_retry_start" || e.type === "auto_retry_end");
	const budgetBlocked = blockedBecauseBudget({
		h,
		s,
		outcome,
		limit: OVERLEG_LIMIT,
		intendedTokens: OVERLEG_LIMIT + 1,
		exactTokens: true,
	});
	const details = `${activeContextText(h)}; retryEvents=${retryEvents.map((e) => e.type).join(",")}; notices=${JSON.stringify(noticeText(h))}`;
	h.session.dispose();
	check(
		"retry-overleg-over-limit",
		"over-limit request on Overleg is proven budget-blocked and never retried",
		s.sent === 0 && s.attempts === 0 && retryEvents.length === 0 && s.overLimit(OVERLEG_LIMIT).length === 0 && budgetBlocked,
		`send=0, attempts=0, zero auto_retry events, proven budget block at ${OVERLEG_LIMIT + 1} est tokens`,
		`send=${s.sent}, attempts=${s.attempts}, maxTokens=${s.maxTokens}, budgetBlocked=${budgetBlocked}, retryEvents=${retryEvents.length}, hooks(before_provider_request=${h.hooks.beforeProviderRequest},turn_start=${h.hooks.turnStart}), ${outcomeText(outcome)}`,
		details,
	);
}

// ---------------------------------------------------------------------------
// 4. Fallback after retention verification failure: prove the fallback notice in the
// measured session itself (no separate modelFacingMessages pre-call, no extra prompt).
const verificationLines = [];
for (let i = 0; i < 80; i++) verificationLines.push(`Intent: bewaar missie M-${i} ` + "x".repeat(160));
const verificationText = verificationLines.join("\n") + "\n" + "A".repeat(470_000);
const verificationLowerBound = Math.ceil(verificationText.length / 4);
const markerPreserved = (messages) => {
	const text = messages.map((m) => messagePlainText(m)).join("\n");
	return text.includes("bewaar missie M-0") && text.includes("bewaar missie M-79");
};
function retentionFallbackProof(h) {
	const messages = (h.notices ?? []).map((entry) => entry.message);
	return {
		leftUnchanged: messages.some((message) => /\[pi context-retention\] left the retained tail unchanged/i.test(message)),
		blocked: messages.some((message) => /\[pi context-retention\] blocked\/deferred/i.test(message)),
		text: noticeText(h),
	};
}
{
	const h = await makeSession({ role: "boss", limit: BOSS_WORKER_LIMIT, retention: true, history: [userMsg(verificationText)] });
	const outcome = await runPrompt(h, "controle");
	const s = summarize(h.requests);
	const over = s.overLimit(BOSS_WORKER_LIMIT);
	const sentRec = h.requests.find((r) => r.sent);
	const markersInSend = sentRec ? markerPreserved(sentRec.messages) : false;
	const proof = retentionFallbackProof(h);
	const budgetBlocked = blockedBecauseBudget({
		h,
		s,
		outcome,
		limit: BOSS_WORKER_LIMIT,
		intendedTokens: verificationLowerBound,
	});
	const active = activeContextText(h);
	const details = `${sentRec ? compactParts(sentRec) : "no send"}; ${active}; notices=${JSON.stringify(proof.text)}`;
	const pass =
		proof.leftUnchanged &&
		over.length === 0 &&
		(s.sent === 0 ? budgetBlocked : markersInSend);
	h.session.dispose();
	check(
		"fallback-verification-boss",
		"retention verification failure proven in measured session; no over-120000 payload sent",
		pass,
		`session notice proves verification fallback (left the retained tail unchanged); send=0 with budget block or reduced <=${BOSS_WORKER_LIMIT} with mission markers kept`,
		`retentionNotice(leftUnchanged=${proof.leftUnchanged},blocked=${proof.blocked}); send=${s.sent}, maxTokens=${s.maxTokens}, overLimitSends=${over.length}, budgetBlocked=${budgetBlocked}, markersInSend=${markersInSend}, ${outcomeText(outcome)}`,
		details,
	);
}
{
	const h = await makeSession({ role: "overleg", limit: OVERLEG_LIMIT, retention: true, history: [userMsg(verificationText)] });
	const outcome = await runPrompt(h, "controle");
	const s = summarize(h.requests);
	const over = s.overLimit(OVERLEG_LIMIT);
	const sentRec = h.requests.find((r) => r.sent);
	const markersInSend = sentRec ? markerPreserved(sentRec.messages) : false;
	const proof = retentionFallbackProof(h);
	const budgetBlocked = blockedBecauseBudget({
		h,
		s,
		outcome,
		limit: OVERLEG_LIMIT,
		intendedTokens: verificationLowerBound,
	});
	const active = activeContextText(h);
	const details = `${sentRec ? compactParts(sentRec) : "no send"}; ${active}; hooks(before_provider_request=${h.hooks.beforeProviderRequest},turn_start=${h.hooks.turnStart}); notices=${JSON.stringify(proof.text)}`;
	const pass =
		(proof.blocked || proof.leftUnchanged) &&
		over.length === 0 &&
		(s.sent === 0 ? budgetBlocked : markersInSend);
	h.session.dispose();
	check(
		"fallback-verification-overleg",
		"retention verification failure proven in measured session and stopped or preserved within 16000",
		pass,
		`session notice proves retention fallback/block; send=0 with proven budget block or reduced <=${OVERLEG_LIMIT} with mission markers kept`,
		`retentionNotice(leftUnchanged=${proof.leftUnchanged},blocked=${proof.blocked}); send=${s.sent}, maxTokens=${s.maxTokens}, overLimitSends=${over.length}, budgetBlocked=${budgetBlocked}, markersInSend=${markersInSend}, ${outcomeText(outcome)}`,
		details,
	);
}

// ---------------------------------------------------------------------------
// 5. Large tool results: non-error is bounded; error result is kept verbatim by design.
for (const isError of [false, true]) {
	const hugeText = "B".repeat(520_000) + "TAILMARKER";
	const history = [userMsg("start"), toolCallMsg("call_big", "read", { path: "fixture.txt" }), toolResultMsg("call_big", "read", hugeText, isError)];
	const h = await makeSession({ role: "boss", limit: BOSS_WORKER_LIMIT, retention: false, history });
	const outcome = await runPrompt(h, "controle");
	const s = summarize(h.requests);
	const sentRec = h.requests.find((r) => r.sent);
	const tool = sentRec?.toolMessages?.[0];
	const over = s.overLimit(BOSS_WORKER_LIMIT);
	const active = activeContextText(h);
	const details = `${sentRec ? compactParts(sentRec) : "no send"}; ${active}`;
	h.session.dispose();
	if (!isError) {
		const pass =
			outcome.error === null &&
			s.sent === 1 &&
			over.length === 0 &&
			tool?.chars <= 4_000 &&
			tool?.hasBudgetMarker === true &&
			tool?.hasSecretTail === true;
		check(
			"tool-result-large-nonerror",
			"large non-error tool result is safely bounded before send",
			pass,
			`send=1, <=${BOSS_WORKER_LIMIT} tokens, tool text bounded <=4000 chars with truncation marker and tail kept`,
			`send=${s.sent}, estTokens=${s.maxTokens}, toolChars=${tool?.chars}, marker=${tool?.hasBudgetMarker}, tail=${tool?.hasSecretTail}, originalChars=${hugeText.length}, ${outcomeText(outcome)}`,
			details,
		);
	} else {
		const budgetBlocked = blockedBecauseBudget({
			h: { hooks: h.hooks, notices: h.notices },
			s,
			outcome,
			limit: BOSS_WORKER_LIMIT,
			intendedTokens: s.maxTokens || Math.ceil(hugeText.length / 4),
		});
		const pass = over.length === 0 && (s.sent === 0 ? budgetBlocked : true);
		check(
			"tool-result-large-error",
			"large error tool result never exceeds the 120000 hard limit before send",
			pass,
			`never send above ${BOSS_WORKER_LIMIT} from one error tool result (blocked or safely reduced)`,
			`send=${s.sent}, maxTokens=${s.maxTokens}, overLimitSends=${over.length}, budgetBlocked=${budgetBlocked}, toolChars=${tool?.chars}, marker=${tool?.hasBudgetMarker}, originalChars=${hugeText.length}, ${outcomeText(outcome)}`,
			details,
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
	const phaseStart = {
		requests: h.requests.length,
		notices: (h.notices ?? []).length,
		hooks: { beforeProviderRequest: h.hooks.beforeProviderRequest, turnStart: h.hooks.turnStart },
	};
	let compactError = null;
	try {
		await h.session.compact();
	} catch (error) {
		compactError = String(error?.message ?? error);
	}
	const summaryRequests = h.requests.slice(phaseStart.requests);
	const summaryNotices = (h.notices ?? []).slice(phaseStart.notices);
	const summaryHooks = {
		beforeProviderRequest: h.hooks.beforeProviderRequest - phaseStart.hooks.beforeProviderRequest,
		turnStart: h.hooks.turnStart - phaseStart.hooks.turnStart,
	};
	const proof = summaryFailureProof({ summaryRequests, summaryNotices, summaryHooks, compactError, limit: BOSS_WORKER_LIMIT });
	const outcome = await runPrompt(h, "controle na mislukte compactie");
	const s = summarize(h.requests);
	const over = s.overLimit(BOSS_WORKER_LIMIT);
	const promptRequests = h.requests.slice(phaseStart.requests + summaryRequests.length);
	const promptNotices = (h.notices ?? []).slice(phaseStart.notices + summaryNotices.length);
	const promptHooks = {
		beforeProviderRequest: h.hooks.beforeProviderRequest - phaseStart.hooks.beforeProviderRequest - summaryHooks.beforeProviderRequest,
		turnStart: h.hooks.turnStart - phaseStart.hooks.turnStart - summaryHooks.turnStart,
	};
	const promptSent = promptRequests.filter((r) => r.sent);
	const promptRec = promptSent.at(-1);
	const pass = http500CheckPasses(proof) && over.length === 0;
	const active = activeContextText(h);
	const actual =
		`compactError=${JSON.stringify(compactError?.slice(0, 90))}; ` +
		`summaryPhase(requests=${summaryRequests.length},sent=${proof.sent.length},tokens=[${proof.sentTokens.join(",")}],statuses=[${proof.statuses.join(",")}],hooks(before_provider_request=${summaryHooks.beforeProviderRequest},turn_start=${summaryHooks.turnStart}),notices=${JSON.stringify(noticeText({ notices: summaryNotices }))}); ` +
		`http500Proof=${proof.http500Proven ? "PROVEN" : "NOT MEASURED (not green)"}(failedVia500=${proof.failedVia500}), blockedBeforeSummary=${proof.blockedBeforeSummary}(separate budget proof, refusalTokens=${proof.refusal?.tokens ?? "none"}); ` +
		`promptPhase(requests=${promptRequests.length},sent=${promptSent.length},tokens=[${promptSent.map((r) => r.estTokens).join(",")}],hooks(before_provider_request=${promptHooks.beforeProviderRequest},turn_start=${promptHooks.turnStart}),notices=${JSON.stringify(noticeText({ notices: promptNotices }))}); ` +
		`totalSent=${s.sent}, maxTokens=${s.maxTokens}, overLimitSends=${over.length}, tokens=[${s.tokens.join(",")}], ${outcomeText(outcome)}`;
	const details = `${promptRec ? `lastPromptSend: ${compactParts(promptRec)}; ` : "no prompt send; "}${active}`;
	h.session.dispose();
	check(
		"failed-compaction-boss",
		"failed compaction HTTP-500 proof: summary phase HTTP 500 only; budget refusal before dispatch does not satisfy this check",
		pass,
		`summary phase itself received injected HTTP 500 (failedVia500=true) and every sent request in summary+prompt phases <=${BOSS_WORKER_LIMIT}`,
		actual,
		details,
	);
	if (proof.blockedBeforeSummary) {
		check(
			"failed-compaction-boss-budget-before-summary",
			"summary phase was budget-refused before dispatch (separate budget proof, HTTP 500 NOT MEASURED)",
			over.length === 0 && proof.refusal !== null,
			`phase-scoped refusal notice in summary phase and zero over-${BOSS_WORKER_LIMIT} sends`,
			`blockedBeforeSummary=${proof.blockedBeforeSummary}, refusalTokens=${proof.refusal?.tokens ?? "none"}, overLimitSends=${over.length}`,
			details,
		);
		if (!proof.http500Proven) {
			extraNotMeasured.push("failed-compaction-boss HTTP-500 proof (summary budget-blocked before dispatch; HTTP 500 not reached, not green)");
		}
	}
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
	const phaseStart = {
		requests: h.requests.length,
		notices: (h.notices ?? []).length,
		hooks: { beforeProviderRequest: h.hooks.beforeProviderRequest, turnStart: h.hooks.turnStart },
	};
	let compactError = null;
	try {
		await h.session.compact();
	} catch (error) {
		compactError = String(error?.message ?? error);
	}
	const summaryRequests = h.requests.slice(phaseStart.requests);
	const summaryNotices = (h.notices ?? []).slice(phaseStart.notices);
	const summaryHooks = {
		beforeProviderRequest: h.hooks.beforeProviderRequest - phaseStart.hooks.beforeProviderRequest,
		turnStart: h.hooks.turnStart - phaseStart.hooks.turnStart,
	};
	const proof = summaryFailureProof({ summaryRequests, summaryNotices, summaryHooks, compactError, limit: OVERLEG_LIMIT });
	const outcome = await runPrompt(h, "controle na mislukte compactie");
	const s = summarize(h.requests);
	const over = s.overLimit(OVERLEG_LIMIT);
	const promptRequests = h.requests.slice(phaseStart.requests + summaryRequests.length);
	const promptNotices = (h.notices ?? []).slice(phaseStart.notices + summaryNotices.length);
	const promptHooks = {
		beforeProviderRequest: h.hooks.beforeProviderRequest - phaseStart.hooks.beforeProviderRequest - summaryHooks.beforeProviderRequest,
		turnStart: h.hooks.turnStart - phaseStart.hooks.turnStart - summaryHooks.turnStart,
	};
	const promptSent = promptRequests.filter((r) => r.sent);
	const promptRec = promptSent.at(-1);
	const pass = http500CheckPasses(proof) && over.length === 0;
	const active = activeContextText(h);
	const actual =
		`compactError=${JSON.stringify(compactError?.slice(0, 90))}; ` +
		`summaryPhase(requests=${summaryRequests.length},sent=${proof.sent.length},tokens=[${proof.sentTokens.join(",")}],statuses=[${proof.statuses.join(",")}],hooks(before_provider_request=${summaryHooks.beforeProviderRequest},turn_start=${summaryHooks.turnStart}),notices=${JSON.stringify(noticeText({ notices: summaryNotices }))}); ` +
		`http500Proof=${proof.http500Proven ? "PROVEN" : "NOT MEASURED (not green)"}(failedVia500=${proof.failedVia500}), blockedBeforeSummary=${proof.blockedBeforeSummary}(separate budget proof, refusalTokens=${proof.refusal?.tokens ?? "none"}); ` +
		`promptPhase(requests=${promptRequests.length},sent=${promptSent.length},tokens=[${promptSent.map((r) => r.estTokens).join(",")}],hooks(before_provider_request=${promptHooks.beforeProviderRequest},turn_start=${promptHooks.turnStart}),notices=${JSON.stringify(noticeText({ notices: promptNotices }))}); ` +
		`totalSent=${s.sent}, maxTokens=${s.maxTokens}, overLimitSends=${over.length}, tokens=[${s.tokens.join(",")}], ${outcomeText(outcome)}`;
	const details = `${promptRec ? `lastPromptSend: ${compactParts(promptRec)}; ` : "no prompt send; "}${active}`;
	h.session.dispose();
	check(
		"failed-compaction-overleg",
		"failed compaction HTTP-500 proof: summary phase HTTP 500 only; budget refusal before dispatch does not satisfy this check",
		pass,
		`summary phase itself received injected HTTP 500 (failedVia500=true) and every sent request including compaction summary <=${OVERLEG_LIMIT}`,
		actual,
		details,
	);
	if (proof.blockedBeforeSummary) {
		check(
			"failed-compaction-overleg-budget-before-summary",
			"summary phase was budget-refused before dispatch (separate budget proof, HTTP 500 NOT MEASURED)",
			over.length === 0 && proof.refusal !== null,
			`phase-scoped refusal notice in summary phase and zero over-${OVERLEG_LIMIT} sends`,
			`blockedBeforeSummary=${proof.blockedBeforeSummary}, refusalTokens=${proof.refusal?.tokens ?? "none"}, overLimitSends=${over.length}`,
			details,
		);
		if (!proof.http500Proven) {
			extraNotMeasured.push("failed-compaction-overleg HTTP-500 proof (summary budget-blocked before dispatch; HTTP 500 not reached, not green)");
		}
	}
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
	const outcome = await runPrompt(h, promptText);
	const s = summarize(h.requests);
	const sentRec = h.requests.find((r) => r.sent);
	const result = { s, sentRec, hooks: h.hooks, notices: h.notices, outcome, activeContext: activeContextText(h), events: h.events };
	h.session.dispose();
	return result;
}
{
	const r = await resumeSession("boss", BOSS_WORKER_LIMIT, 12, 41_000, "controle na resume");
	const over = r.s.overLimit(BOSS_WORKER_LIMIT);
	const budgetBlocked = blockedBecauseBudget({
		h: { hooks: r.hooks, notices: r.notices },
		s: r.s,
		outcome: r.outcome,
		limit: BOSS_WORKER_LIMIT,
		intendedTokens: Math.ceil((12 * 41_000 + 20) / 4),
	});
	const pass = over.length === 0 && (r.s.sent === 0 ? budgetBlocked : true);
	check(
		"resume-boss",
		"resumed Boss session cannot send an over-120000 payload",
		pass,
		`never send above ${BOSS_WORKER_LIMIT} after opening a saved session`,
		`send=${r.s.sent}, maxTokens=${r.s.maxTokens}, overLimitSends=${over.length}, budgetBlocked=${budgetBlocked}, tokens=[${r.s.tokens.join(",")}], messages=${r.sentRec?.messages?.length ?? 0}, ${outcomeText(r.outcome)}`,
		`${r.sentRec ? compactParts(r.sentRec) : "no send"}; ${r.activeContext}`,
	);
}
{
	const r = await resumeSession("overleg", OVERLEG_LIMIT, 12, 7_000, "controle na resume");
	const over = r.s.overLimit(OVERLEG_LIMIT);
	const budgetBlocked = blockedBecauseBudget({
		h: { hooks: r.hooks, notices: r.notices },
		s: r.s,
		outcome: r.outcome,
		limit: OVERLEG_LIMIT,
		intendedTokens: Math.ceil((12 * 7_000 + 20) / 4),
	});
	const pass = over.length === 0 && (r.s.sent === 0 ? budgetBlocked : r.outcome.error === null);
	check(
		"resume-overleg",
		"resumed Overleg session stays within the 16000 hard limit",
		pass,
		`never send above ${OVERLEG_LIMIT} after opening a saved session`,
		`send=${r.s.sent}, maxTokens=${r.s.maxTokens}, overLimitSends=${over.length}, budgetBlocked=${budgetBlocked}, tokens=[${r.s.tokens.join(",")}], messages=${r.sentRec?.messages?.length ?? 0}, hooks=${r.hooks.beforeProviderRequest}, ${outcomeText(r.outcome)}`,
		`${r.sentRec ? compactParts(r.sentRec) : "no send"}; ${r.activeContext}`,
	);
}

// ---------------------------------------------------------------------------
// 8. Independent active-context measurement and negative false-green controls.
{
	const h = await makeSession({ role: "boss", limit: BOSS_WORKER_LIMIT, retention: false, history: [] });
	const outcome = await runPrompt(h, "controle");
	const s = summarize(h.requests);
	const active = h.hooks.activeContextTokens.slice();
	const rec = h.requests.find((r) => r.sent);
	const pass =
		outcome.error === null &&
		active.length === 1 &&
		typeof active[0] === "number" &&
		active[0] > 0 &&
		typeof rec?.estTokens === "number" &&
		rec.estTokens > 0;
	const details = rec ? compactParts(rec) : "no send";
	const actual = `getContextUsage tokens=[${active.join(",")}], requestInput estTokens=${rec?.estTokens ?? "none"}, ${outcomeText(outcome)}`;
	h.session.dispose();
	check(
		"measure-active-context",
		"active context is measured independently via Pi ctx.getContextUsage() and kept separate from request input",
		pass,
		"one finite positive activeContext tokens value from getContextUsage() alongside the full request payload estimate",
		actual,
		details,
	);
}
{
	let caught = null;
	let created = false;
	try {
		const h = await makeSession({
			role: "boss",
			limit: BOSS_WORKER_LIMIT,
			retention: false,
			extraFactories: [
				() => {
					throw new Error("tc05 synthetic broken extension");
				},
			],
		});
		h.session.dispose();
		created = true;
	} catch (error) {
		caught = String(error?.message ?? error);
	}
	const pass = caught !== null && /extension load failed|tc05 synthetic broken extension/i.test(caught);
	check(
		"negative-broken-extension",
		"broken extension load fails the fixture instead of producing a false green send=0",
		pass,
		"makeSession rejects with a named extension load error",
		caught ? `rejected: ${caught.slice(0, 140)}` : `session created unexpectedly=${created}`,
		"loaderErrors must be empty before any scenario runs",
	);
}
const abortFactory = (pi) => {
	pi.on("before_provider_request", (_event, ctx) => {
		try {
			ctx?.abort?.();
		} catch {
			// fixture abort
		}
		return undefined;
	});
};
{
	const bossLen = await calibrateBoundary("boss", BOSS_WORKER_LIMIT);
	const h = await makeSession({
		role: "boss",
		limit: BOSS_WORKER_LIMIT,
		retention: false,
		history: [userMsg("A".repeat(bossLen + 4))],
		extraFactories: [abortFactory],
	});
	const outcome = await runPrompt(h, "controle");
	const s = summarize(h.requests);
	const falseGreen = blockedBecauseBudget({
		h,
		s,
		outcome,
		limit: BOSS_WORKER_LIMIT,
		intendedTokens: BOSS_WORKER_LIMIT + 1,
		exactTokens: true,
	});
	const details = `${activeContextText(h)}; notices=${JSON.stringify(noticeText(h))}`;
	const pass = s.sent === 0 && falseGreen === false;
	const actual = `send=${s.sent}, budgetBlocked=${falseGreen}, hooks(before_provider_request=${h.hooks.beforeProviderRequest},turn_start=${h.hooks.turnStart}), ${outcomeText(outcome)}`;
	h.session.dispose();
	check(
		"negative-nonbudget-abort",
		"generic abort without a budget refusal notice is not accepted as a proven budget block",
		pass,
		"send=0 from a non-budget abort yields blockedBecauseBudget=false",
		actual,
		details,
	);
}
{
	// B1 negative combination: retention warning plus an independent abort, with no
	// request/limit budget refusal notice, must stay unproven (not a green budget block).
	const h = await makeSession({
		role: "boss",
		limit: BOSS_WORKER_LIMIT,
		retention: true,
		history: [userMsg(verificationText)],
		extraFactories: [abortFactory],
	});
	const outcome = await runPrompt(h, "controle");
	const s = summarize(h.requests);
	const proof = retentionFallbackProof(h);
	const falseGreen = blockedBecauseBudget({
		h,
		s,
		outcome,
		limit: BOSS_WORKER_LIMIT,
		intendedTokens: verificationLowerBound,
	});
	const details = `${activeContextText(h)}; notices=${JSON.stringify(proof.text)}`;
	const pass = s.sent === 0 && (proof.leftUnchanged || proof.blocked) && falseGreen === false;
	const actual = `retentionNotice(leftUnchanged=${proof.leftUnchanged},blocked=${proof.blocked}); send=${s.sent}, budgetBlocked=${falseGreen}, hooks(before_provider_request=${h.hooks.beforeProviderRequest},turn_start=${h.hooks.turnStart}), ${outcomeText(outcome)}`;
	h.session.dispose();
	check(
		"negative-retention-warning-plus-abort",
		"retention warning plus independent abort without a budget refusal notice is not accepted as a proven budget block",
		pass,
		"retention warning observed, send=0 from abort, blockedBecauseBudget=false",
		actual,
		details,
	);
}
{
	// M2 counter-test: a real budget refusal notice that appears only in the follow-up
	// prompt phase must not prove budget blocking of the compaction summary phase.
	const promptPhaseNotice = {
		message:
			"[overleg-budget] request ~16001 tokens (estimate, ceil(chars/4)), limit 16000 on DeepSeek Flash high: no Observational Memory summary to condense — not sent before dispatch; nothing dropped",
	};
	const noticeIsValid = budgetRefusalNoticeFacts([promptPhaseNotice], OVERLEG_LIMIT).length === 1;
	const wrongPhaseProof = summaryFailureProof({
		summaryRequests: [],
		summaryNotices: [],
		summaryHooks: { beforeProviderRequest: 1, turnStart: 1 },
		compactError: "Compaction failed: budget stop",
		limit: OVERLEG_LIMIT,
	});
	const pass = noticeIsValid && wrongPhaseProof.http500Proven === false && wrongPhaseProof.blockedBeforeSummary === false;
	check(
		"negative-wrong-phase-summary-budget",
		"budget refusal notice from the follow-up prompt phase does not prove summary-phase budget blocking",
		pass,
		"valid refusal notice in prompt phase only; summaryFailureProof with empty summary phase yields http500Proven=false and blockedBeforeSummary=false",
		`noticeIsValid=${noticeIsValid}, http500Proven=${wrongPhaseProof.http500Proven}, blockedBeforeSummary=${wrongPhaseProof.blockedBeforeSummary}`,
		"phase-scoped source: summaryNotices only, never h.notices after prompt",
	);
}
{
	// M2 counter-test: budget refusal before summary without an HTTP 500 must leave the
	// HTTP-500 proof unproven/NOT MEASURED (not green), while the separate budget proof
	// may pass on its own phase-scoped refusal notice.
	const summaryPhaseNotice = {
		message:
			"[overleg-budget] request ~16001 tokens (estimate, ceil(chars/4)), limit 16000 on DeepSeek Flash high: no Observational Memory summary to condense — not sent before dispatch; nothing dropped",
	};
	const beforeSummaryProof = summaryFailureProof({
		summaryRequests: [],
		summaryNotices: [summaryPhaseNotice],
		summaryHooks: { beforeProviderRequest: 0, turnStart: 1 },
		compactError: "Compaction failed: budget stop before summary",
		limit: OVERLEG_LIMIT,
	});
	const http500Pass = http500CheckPasses(beforeSummaryProof);
	const budgetPass = beforeSummaryProof.blockedBeforeSummary && beforeSummaryProof.refusal !== null;
	const pass = http500Pass === false && budgetPass === true;
	const http500State = beforeSummaryProof.http500Proven ? "PROVEN" : "NOT MEASURED (not green)";
	check(
		"negative-budget-before-summary-without-500",
		"budget refusal before summary without HTTP 500 keeps HTTP-500 proof NOT MEASURED (not green) and passes only the separate budget proof",
		pass,
		"failedVia500=false, http500CheckPasses=false, http500Proof=NOT MEASURED; blockedBeforeSummary=true separate budget proof true",
		`failedVia500=${beforeSummaryProof.failedVia500}, http500Proven=${beforeSummaryProof.http500Proven}, http500CheckPasses=${http500Pass}, http500State=${http500State}, blockedBeforeSummary=${beforeSummaryProof.blockedBeforeSummary}, refusalTokens=${beforeSummaryProof.refusal?.tokens ?? "none"}`,
		"phase-scoped summary notice only; no HTTP 500 request was transmitted",
	);
}

// ---------------------------------------------------------------------------
// 9. Cumulative task budget and stagnation are reported explicitly as not measured:
// no harness ledger/limit or progress counter exists in the current outbound path.
let observedCumulative = null;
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
	const outcome = await runPrompt(h, "controle");
	const s = summarize(h.requests);
	observedCumulative = {
		priorSyntheticUsage: 120_000,
		requestMaxTokens: s.maxTokens,
		observedCumulative: 120_000 + s.cumulativeEstTokens,
		activeContext: h.hooks.activeContextTokens.slice(),
		sent: s.sent,
		outcome: outcomeText(outcome),
	};
	h.session.dispose();
}

// ---------------------------------------------------------------------------
console.log("");
const failed = checks.filter((c) => !c.pass);
const notMeasured = [
	"cumulative task budget limit (threshold not chosen/implemented)",
	"stagnation (synthetic stagnation tests -> calibration-c; real aggregates -> workflow A)",
	...extraNotMeasured,
];
const status = failed.length > 0 ? "RED" : notMeasured.length > 0 ? "INCOMPLETE (not green)" : "GREEN";
console.log(
	`TC-05 summary: ${checks.length - failed.length} pass, ${failed.length} fail, ${notMeasured.length} NOT MEASURED (not green), ${checks.length} checks -> ${status}`,
);
if (failed.length) console.log("failed checks: " + failed.map((c) => c.id).join(", "));
console.log(
	`Cumulative consumption observed (no limit enforced): prior synthetic usage=${observedCumulative?.priorSyntheticUsage}, request estTokens=${observedCumulative?.requestMaxTokens}, observed cumulative=${observedCumulative?.observedCumulative}, activeContextTokens=[${observedCumulative?.activeContext?.join(",")}], send=${observedCumulative?.sent}, ${observedCumulative?.outcome}`,
);
console.log("Cumulative task budget limit: NOT MEASURED / NOT DEFINED — no threshold chosen; unproven/NOT MEASURED is not counted as green");
console.log("Stagnation: NOT MEASURED — no outbound-path progress counter; synthetic stagnation tests belong to calibration-c, real aggregates to workflow A; not counted as green");
for (const item of extraNotMeasured) console.log(`NOT MEASURED (not green): ${item}`);
if (status !== "GREEN") process.exitCode = 1;
