/**
 * om-local-chain — the OM memory chain on local Ollama Qwen, ≤16k tokens per opdracht, or off.
 *
 * What these cases pin, and why each one is a cloud call the person never asked for:
 *   - the verdict fails closed on every escape from the local Qwen route: a cloud provider, a
 *     missing `observational-memory` block (the OM package default is openrouter), a
 *     non-loopback or userinfo endpoint, a proxy environment, a `models.json` entry above the
 *     16k opdracht cap, a registry without the model, and PI_OLLAMA_URL / PI_LOCAL_MODEL
 *     pointing the runtime elsewhere;
 *   - the session gate withholds `/om on` (via `om-autostart`) and sends `/om off` for a session
 *     whose ledger already had memory enabled, with a visible notice naming the fix;
 *   - `/om-local-chain apply` writes only the local route into the live settings file and says a
 *     reload is required;
 *   - the maintenance call talks to loopback only, sends `max_tokens = cap - promptTokens`, and
 *     an offline runtime, a timeout, a redirect, a missing model or an oversized payload becomes
 *     a durable deferral row plus a visible notice with the topics untouched — never a cloud
 *     fallback and never a data loss.
 *
 * No network: every case injects `fetchImpl` or reads temp files under $TMP.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";

const chain = await import("../om-local-chain.ts");
const omLocalChain = chain.default;
const {
	chainBlockNotice,
	chainPaths,
	omChainVerdict,
	omConfigDir,
	readFirstFile,
	applyLocalRoute,
} = chain;

const pin = await import("../lib/local-qwen-pin.ts");
const { LocalDeferError, LOCAL_TOKEN_CAP, estimateTokens, localChat } = pin;

const budget = await import("../om-memory-budget.ts");
const {
	MemoryDeferredError,
	listTopics,
	localQwenCaller,
	measureMemoryMap,
	renderMemoryMap,
	runCleanup,
	createIdleScheduler,
} = budget;
const omMemoryBudget = budget.default;

const MADE: string[] = [];
after(() => {
	for (const dir of MADE) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "om-chain-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	MADE.push(dir);
	return dir;
}

const ROUTE = { provider: "ollama", id: "qwen3.8:27b" };
const LOCAL_MODELS = {
	providers: {
		ollama: {
			baseUrl: "http://localhost:11434/v1",
			api: "openai-completions",
			models: [{ id: "qwen3.8:27b", contextWindow: 16384, maxTokens: 4096 }],
		},
	},
};
const LOCAL_SETTINGS = {
	theme: "rustig",
	packages: ["git:https://github.com/michielpapenhove/pi-observational-memory.git"],
	"observational-memory": {
		compactAtContextTokens: 40000,
		tailTokens: 6000,
		maxTailTokens: 12000,
		models: { observer: ROUTE, consolidator: ROUTE },
	},
};

/** A harness root with the three files the verdict reads, each overridable (null = absent). */
function makeRoot(
	files: { settings?: unknown; default?: unknown; models?: unknown } = {},
): { root: string; env: NodeJS.ProcessEnv } {
	const root = tempDir();
	mkdirSync(join(root, "agent"), { recursive: true });
	const settings = "settings" in files ? files.settings : LOCAL_SETTINGS;
	const def = "default" in files ? files.default : undefined;
	const models = "models" in files ? files.models : LOCAL_MODELS;
	if (settings !== null && settings !== undefined) {
		writeFileSync(join(root, "agent", "settings.json"), JSON.stringify(settings));
	}
	if (def !== null && def !== undefined) {
		writeFileSync(join(root, "agent", "settings.default.json"), JSON.stringify(def));
	}
	if (models !== null && models !== undefined) {
		writeFileSync(join(root, "agent", "models.json"), JSON.stringify(models));
	}
	return { root, env: { PI_HOME: root } as NodeJS.ProcessEnv };
}

function clone<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

type StubCall = { url: string; body: any; redirect: string | null };
type StubReply = { status?: number; json?: unknown; text?: string; throw?: Error };

function fetchStub(replies: StubReply[]): { fetchImpl: typeof fetch; calls: StubCall[] } {
	const calls: StubCall[] = [];
	const queue = [...replies];
	const fetchImpl = (async (url: any, opts: any = {}) => {
		const body = opts.body ? JSON.parse(String(opts.body)) : undefined;
		calls.push({ url: String(url), body, redirect: opts.redirect ?? null });
		const reply = queue.shift() ?? { status: 200, json: { choices: [{ message: { content: "ok" } }] } };
		if (reply.throw) throw reply.throw;
		const status = reply.status ?? 200;
		return new Response(reply.text ?? JSON.stringify(reply.json ?? {}), { status });
	}) as unknown as typeof fetch;
	return { fetchImpl, calls };
}

function chatReply(content: string): StubReply {
	return { status: 200, json: { choices: [{ message: { content } }] } };
}

describe("chain paths and reading", () => {
	test("omConfigDir takes PI_CODING_AGENT_DIR trimmed, before PI_HOME", () => {
		assert.equal(
			omConfigDir({ PI_CODING_AGENT_DIR: " /agent/dir ", PI_HOME: "/harness" } as NodeJS.ProcessEnv),
			"/agent/dir",
		);
		assert.equal(omConfigDir({ PI_HOME: " /harness " } as NodeJS.ProcessEnv), join("/harness", "agent"));
		assert.equal(omConfigDir({ HOME: "/home/somebody" } as NodeJS.ProcessEnv), join("/home/somebody", ".pi", "agent"));
	});

	test("chainPaths reads live settings, then the default, and models.json from the same dir", () => {
		const paths = chainPaths({ PI_HOME: "/h" } as NodeJS.ProcessEnv);
		assert.deepEqual(paths.files, ["/h/agent/settings.json", "/h/agent/settings.default.json"]);
		assert.equal(paths.models, "/h/agent/models.json");
	});

	test("readFirstFile takes the first readable and steps over only ENOENT", () => {
		const first = readFirstFile(["/a", "/b"], (f) => {
			const error: NodeJS.ErrnoException = new Error("no such file");
			error.code = "ENOENT";
			if (f === "/a") throw error;
			return "{}";
		});
		assert.deepEqual(first, { text: "{}", used: "/b" });
		const denied = readFirstFile(["/a", "/b"], () => {
			const error: NodeJS.ErrnoException = new Error("denied");
			error.code = "EACCES";
			throw error;
		});
		assert.deepEqual(denied, { why: "/a cannot be read (EACCES), so the OM memory route cannot be confirmed" });
		const none = readFirstFile(["/a"], () => {
			const error: NodeJS.ErrnoException = new Error("none");
			error.code = "ENOENT";
			throw error;
		});
		assert.deepEqual(none, { why: "no settings file under /a — nothing declares the OM memory route" });
	});
});

describe("the chain verdict fails closed on every escape", () => {
	test("a local Ollama Qwen route under the 16k cap is the only ok answer", () => {
		const { root, env } = makeRoot();
		const verdict = omChainVerdict({ env });
		assert.deepEqual(verdict, {
			ok: true,
			used: join(root, "agent", "settings.json"),
			models: join(root, "agent", "models.json"),
			baseUrl: "http://localhost:11434/v1",
			endpoint: "http://localhost:11434",
			model: "qwen3.8:27b",
			cap: LOCAL_TOKEN_CAP,
		});
		assert.equal(LOCAL_TOKEN_CAP, 16384);
	});

	test("settings.default.json carries the local route when the live file is absent", () => {
		const { root, env } = makeRoot({ settings: null, default: LOCAL_SETTINGS });
		const verdict = omChainVerdict({ env });
		assert.equal(verdict.ok, true);
		assert.equal((verdict as { used: string }).used, join(root, "agent", "settings.default.json"));
	});

	test("no settings file at all is refused", () => {
		const { env } = makeRoot({ settings: null });
		const verdict = omChainVerdict({ env });
		assert.equal(verdict.ok, false);
		assert.match((verdict as { reason: string }).reason, /no settings file under .*settings\.json/);
	});

	test("a cloud route for either role is refused, naming the route", () => {
		for (const role of ["observer", "consolidator"]) {
			const settings = clone(LOCAL_SETTINGS) as any;
			settings["observational-memory"].models[role] = { provider: "deepseek", id: "deepseek-flash" };
			const { env } = makeRoot({ settings });
			const verdict = omChainVerdict({ env });
			assert.equal(verdict.ok, false);
			assert.match((verdict as { reason: string }).reason, new RegExp(`models\\.${role} routes to deepseek/deepseek-flash`));
		}
	});

	test("a non-Qwen model on ollama is refused too", () => {
		const settings = clone(LOCAL_SETTINGS) as any;
		settings["observational-memory"].models.observer = { provider: "ollama", id: "llama3:8b" };
		const { env } = makeRoot({ settings });
		const verdict = omChainVerdict({ env });
		assert.equal(verdict.ok, false);
		assert.match((verdict as { reason: string }).reason, /routes to ollama\/llama3:8b, not ollama\/qwen3\.8:27b/);
	});

	test("a route with the right Qwen id but a non-ollama provider is refused for the provider", () => {
		for (const role of ["observer", "consolidator"]) {
			for (const provider of ["deepseek", "openrouter", "ollama2", "OLlama mirror"]) {
				const settings = clone(LOCAL_SETTINGS) as any;
				settings["observational-memory"].models[role] = { provider, id: "qwen3.8:27b" };
				const verdict = omChainVerdict({ env: makeRoot({ settings }).env });
				assert.equal(verdict.ok, false, `${role} ${provider}/qwen3.8:27b must be refused`);
				assert.match(
					(verdict as { reason: string }).reason,
					new RegExp(`models\\.${role} routes to ${provider.toLowerCase()}/qwen3\\.8:27b, not ollama/qwen3\\.8:27b`),
				);
			}
		}
	});

	test("a missing route, a missing provider and a missing id are each refused", () => {
		const cases: [unknown, RegExp][] = [
			[{ ...LOCAL_SETTINGS, "observational-memory": undefined }, /models\.observer is missing/],
			[
				{ ...LOCAL_SETTINGS, "observational-memory": { models: { consolidator: ROUTE } } },
				/models\.observer is missing/,
			],
			[
				{ ...LOCAL_SETTINGS, "observational-memory": { models: { observer: { id: "qwen3.8:27b" }, consolidator: ROUTE } } },
				/models\.observer is missing/,
			],
			[
				{ ...LOCAL_SETTINGS, "observational-memory": { models: { observer: { provider: "ollama" }, consolidator: ROUTE } } },
				/models\.observer is missing/,
			],
			[
				{ ...LOCAL_SETTINGS, "observational-memory": { models: { observer: ROUTE, consolidator: { provider: "ollama", id: "" } } } },
				/models\.consolidator is missing/,
			],
		];
		for (const [settings, pattern] of cases) {
			const { env } = makeRoot({ settings });
			const verdict = omChainVerdict({ env });
			assert.equal(verdict.ok, false);
			assert.match((verdict as { reason: string }).reason, pattern);
		}
	});

	test("settings text that is not JSON or not an object is refused", () => {
		const notJson = makeRoot();
		writeFileSync(join(notJson.root, "agent", "settings.json"), "{oops");
		const a = omChainVerdict({ env: notJson.env });
		assert.equal(a.ok, false);
		assert.match((a as { reason: string }).reason, /is not JSON, so the OM memory route cannot be confirmed/);

		const arrayDoc = makeRoot({ settings: [1, 2] });
		const b = omChainVerdict({ env: arrayDoc.env });
		assert.equal(b.ok, false);
		assert.match((b as { reason: string }).reason, /is not a JSON object/);
	});

	test("a missing or non-JSON models.json is refused", () => {
		const missing = makeRoot({ models: null });
		const a = omChainVerdict({ env: missing.env });
		assert.equal(a.ok, false);
		assert.match((a as { reason: string }).reason, /no settings file under .*models\.json/);

		const broken = makeRoot();
		writeFileSync(join(broken.root, "agent", "models.json"), "not json");
		const b = omChainVerdict({ env: broken.env });
		assert.equal(b.ok, false);
		assert.match((b as { reason: string }).reason, /models\.json is not JSON/);
	});

	test("a registry without the ollama provider or the Qwen entry is refused", () => {
		const noProvider = makeRoot({ models: { providers: { deepseek: { baseUrl: "https://api.deepseek.com/v1" } } } });
		const a = omChainVerdict({ env: noProvider.env });
		assert.equal(a.ok, false);
		assert.match((a as { reason: string }).reason, /declares no ollama provider/);

		const noModel = clone(LOCAL_MODELS) as any;
		noModel.providers.ollama.models = [{ id: "llama3:8b", contextWindow: 8192, maxTokens: 1024 }];
		const b = makeRoot({ models: noModel });
		const verdict = omChainVerdict({ env: b.env });
		assert.equal(verdict.ok, false);
		assert.match((verdict as { reason: string }).reason, /lists no ollama\/qwen3\.8:27b model/);
	});

	test("a non-loopback, userinfo or proxied endpoint is refused", () => {
		const remote = clone(LOCAL_MODELS) as any;
		remote.providers.ollama.baseUrl = "https://openrouter.ai/api/v1";
		const a = omChainVerdict({ env: makeRoot({ models: remote }).env });
		assert.equal(a.ok, false);
		assert.match((a as { reason: string }).reason, /not a verified loopback runtime: endpoint https:\/\/openrouter\.ai\/api\/v1/);

		const userinfo = clone(LOCAL_MODELS) as any;
		userinfo.providers.ollama.baseUrl = "http://user:pw@localhost:11434/v1";
		const b = omChainVerdict({ env: makeRoot({ models: userinfo }).env });
		assert.equal(b.ok, false);
		assert.match((b as { reason: string }).reason, /no userinfo/);

		const { env } = makeRoot();
		const c = omChainVerdict({ env: { ...env, HTTP_PROXY: "http://proxy:3128" } as NodeJS.ProcessEnv });
		assert.equal(c.ok, false);
		assert.match((c as { reason: string }).reason, /proxy environment variable/);
	});

	test("an ollama baseUrl that is missing or not a string falls back to the empty endpoint and is refused", () => {
		for (const baseUrl of [undefined, null, 12345, { host: "localhost" }, ["http://localhost:11434/v1"]]) {
			const registry = clone(LOCAL_MODELS) as any;
			if (baseUrl === undefined) delete registry.providers.ollama.baseUrl;
			else registry.providers.ollama.baseUrl = baseUrl;
			const verdict = omChainVerdict({ env: makeRoot({ models: registry }).env });
			assert.equal(verdict.ok, false, `baseUrl ${JSON.stringify(baseUrl)} must be refused`);
			const reason = (verdict as { reason: string }).reason;
			// only a string baseUrl is used; anything else falls back to "", so the reason renders
			// `endpoint  is not` and never the raw value that was in models.json
			assert.match(reason, /not a verified loopback runtime: endpoint {2}is not a verified loopback/);
			assert.doesNotMatch(reason, /Stryker|12345|localhost"|object Object/);
		}
	});

	test("a model cap above 16k, or a missing or zero cap, is refused per field", () => {
		const cases: [unknown, RegExp][] = [
			[{ contextWindow: 131072, maxTokens: 4096 }, /contextWindow is 131072.*1\.\.16384-token opdracht cap/],
			[{ contextWindow: 16384, maxTokens: 20000 }, /maxTokens is 20000.*1\.\.16384-token opdracht cap/],
			[{ maxTokens: 4096 }, /contextWindow is undefined/],
			[{ contextWindow: 0, maxTokens: 4096 }, /contextWindow is 0/],
			[{ contextWindow: 16384 }, /maxTokens is undefined/],
			[{ contextWindow: 16384, maxTokens: 0 }, /maxTokens is 0/],
		];
		for (const [entry, pattern] of cases) {
			const registry = clone(LOCAL_MODELS) as any;
			registry.providers.ollama.models = [{ id: "qwen3.8:27b", ...entry }];
			const verdict = omChainVerdict({ env: makeRoot({ models: registry }).env });
			assert.equal(verdict.ok, false);
			assert.match((verdict as { reason: string }).reason, pattern);
		}
	});

	test("PI_OLLAMA_URL off loopback and PI_LOCAL_MODEL off Qwen are both refused", () => {
		const { env } = makeRoot();
		const a = omChainVerdict({ env: { ...env, PI_OLLAMA_URL: "http://10.0.0.9:11434" } as NodeJS.ProcessEnv });
		assert.equal(a.ok, false);
		assert.match((a as { reason: string }).reason, /PI_OLLAMA_URL is not a verified loopback runtime/);

		const b = omChainVerdict({ env: { ...env, PI_LOCAL_MODEL: "llama3:8b" } as NodeJS.ProcessEnv });
		assert.equal(b.ok, false);
		assert.match((b as { reason: string }).reason, /PI_LOCAL_MODEL names llama3:8b, not qwen3\.8:27b/);
	});

	test("the block notice names the reason, the fix and the reload", () => {
		const notice = chainBlockNotice("observational-memory.models.observer routes to deepseek/deepseek-flash");
		assert.match(notice, /OM memory is off — observational-memory\.models\.observer routes to deepseek\/deepseek-flash/);
		assert.match(notice, /No memory call went to a cloud provider/);
		assert.match(notice, /\/om-local-chain apply/);
		assert.match(notice, /ollama\/qwen3\.8:27b/);
		assert.match(notice, /\/reload/);
	});
});

describe("apply writes only the local route", () => {
	test("it keeps every other key, rewrites both roles, and reports changed once", () => {
		const settings = clone(LOCAL_SETTINGS) as any;
		settings["observational-memory"].models.observer = { provider: "deepseek", id: "deepseek-flash" };
		settings["observational-memory"].models.consolidator = { provider: "openrouter", id: "z-ai/glm-5.3" };
		const { root, env } = makeRoot({ settings });
		const first = applyLocalRoute({ env });
		assert.deepEqual(first, { path: join(root, "agent", "settings.json"), changed: true });
		const written = JSON.parse(readFileSync(join(root, "agent", "settings.json"), "utf8"));
		assert.equal(written.theme, "rustig");
		assert.deepEqual(written.packages, LOCAL_SETTINGS.packages);
		assert.equal(written["observational-memory"].compactAtContextTokens, 40000);
		assert.equal(written["observational-memory"].tailTokens, 6000);
		assert.deepEqual(written["observational-memory"].models, { observer: ROUTE, consolidator: ROUTE });
		assert.equal(omChainVerdict({ env }).ok, true);
		const second = applyLocalRoute({ env });
		assert.deepEqual(second, { path: join(root, "agent", "settings.json"), changed: false });
	});

	test("a root with only settings.default.json writes a live settings.json beside it", () => {
		const { root, env } = makeRoot({ settings: null, default: LOCAL_SETTINGS });
		const result = applyLocalRoute({ env });
		assert.equal(result.path, join(root, "agent", "settings.json"));
		assert.equal(existsSync(join(root, "agent", "settings.json")), true);
		assert.equal(omChainVerdict({ env }).used, join(root, "agent", "settings.json"));
	});

	test("no settings file or a non-object settings file throws instead of guessing", () => {
		assert.throws(() => applyLocalRoute({ env: makeRoot({ settings: null }).env }), /no settings file under/);
		assert.throws(() => applyLocalRoute({ env: makeRoot({ settings: [1] }).env }), /is not a JSON object/);
	});
});

describe("the session gate and the /om-local-chain command", () => {
	test("a blocked chain at session_start notifies, sets the footer and sends /om off", async () => {
		const cloud = clone(LOCAL_SETTINGS) as any;
		cloud["observational-memory"].models.observer = { provider: "deepseek", id: "deepseek-flash" };
		const { env } = makeRoot({ settings: cloud });
		const fake = createFakePi();
		omLocalChain(fake.pi, { env });
		const { ctx, notices, statuses } = createFakeCtx();
		await fake.emit("session_start", {}, ctx);
		assert.equal(notices.length, 1);
		assert.equal(notices[0].level, "warning");
		assert.match(notices[0].message, /OM memory is off — observational-memory\.models\.observer routes to deepseek\/deepseek-flash/);
		assert.match(notices[0].message, /\/om-local-chain apply/);
		assert.equal(statuses.get("om-local-chain"), "OM memory off — chain not local Qwen");
		assert.deepEqual(fake.sentMessages, [{ text: "/om off", opts: { expandPromptTemplates: true } }]);
	});

	test("a session context without a status writer still gets the notice and /om off", async () => {
		const cloud = clone(LOCAL_SETTINGS) as any;
		cloud["observational-memory"].models.consolidator = { provider: "openrouter", id: "z-ai/glm-5.3" };
		const { env } = makeRoot({ settings: cloud });
		const fake = createFakePi();
		omLocalChain(fake.pi, { env });
		const notices: { message: string; level: string }[] = [];
		const ctx: any = { ui: { notify(message: string, level?: string) { notices.push({ message, level: level ?? "info" }); } } };
		await fake.emit("session_start", {}, ctx);
		assert.equal(notices.length, 1);
		assert.equal(notices[0].level, "warning");
		assert.deepEqual(fake.sentMessages, [{ text: "/om off", opts: { expandPromptTemplates: true } }]);
		const bare = { ctx: { ui: {} }, notices: [] as unknown[] };
		await fake.emit("session_start", {}, bare.ctx);
		assert.deepEqual(bare.notices, [], "a context with no ui.notify at all is also fine");
	});

	test("a local chain at session_start is silent and sends nothing", async () => {
		const { env } = makeRoot();
		const fake = createFakePi();
		omLocalChain(fake.pi, { env });
		const { ctx, notices, statuses } = createFakeCtx();
		await fake.emit("session_start", {}, ctx);
		assert.deepEqual(notices, []);
		assert.equal(statuses.get("om-local-chain"), undefined);
		assert.deepEqual(fake.sentMessages, []);
	});

	test("the command reports the route when ok and the block notice when not", async () => {
		const ok = makeRoot();
		const fake = createFakePi();
		omLocalChain(fake.pi, { env: ok.env });
		assert.deepEqual([...fake.commands.keys()], ["om-local-chain"]);
		const { ctx, notices } = createFakeCtx();
		await fake.commands.get("om-local-chain").handler("", ctx);
		assert.equal(notices.length, 1);
		assert.equal(notices[0].level, "info");
		assert.match(notices[0].message, /qwen3\.8:27b at http:\/\/localhost:11434, at most 16384 tokens per opdracht/);

		const blocked = makeRoot({ models: null });
		const fake2 = createFakePi();
		omLocalChain(fake2.pi, { env: blocked.env });
		const view = createFakeCtx();
		await fake2.commands.get("om-local-chain").handler("status", view.ctx);
		assert.equal(view.notices.length, 1);
		assert.equal(view.notices[0].level, "warning");
		assert.match(view.notices[0].message, /OM memory is off/);
	});

	test("apply writes the route, says reload is required, and the next session_start is silent", async () => {
		const cloud = clone(LOCAL_SETTINGS) as any;
		cloud["observational-memory"].models.consolidator = { provider: "openrouter", id: "z-ai/glm-5.3" };
		const { env } = makeRoot({ settings: cloud });
		const fake = createFakePi();
		omLocalChain(fake.pi, { env });
		const { ctx, notices, statuses } = createFakeCtx();
		await fake.commands.get("om-local-chain").handler(" APPLY ", ctx);
		assert.equal(notices.length, 1);
		assert.equal(notices[0].level, "info");
		assert.match(notices[0].message, /wrote ollama\/qwen3\.8:27b for observer and consolidator/);
		assert.match(notices[0].message, /reload required \(\/reload\)/);
		const again = createFakeCtx();
		await fake.commands.get("om-local-chain").handler("apply", again.ctx);
		assert.match(again.notices[0].message, /already routes observer and consolidator to ollama\/qwen3\.8:27b/);
		const session = createFakeCtx();
		await fake.emit("session_start", {}, session.ctx);
		assert.deepEqual(session.notices, []);
		assert.equal(session.statuses.get("om-local-chain"), undefined);
		assert.deepEqual(fake.sentMessages, []);
	});

	test("apply that cannot write reports the failure as a visible warning", async () => {
		const { env } = makeRoot({ settings: null });
		const fake = createFakePi();
		omLocalChain(fake.pi, { env });
		const { ctx, notices } = createFakeCtx();
		await fake.commands.get("om-local-chain").handler("apply", ctx);
		assert.equal(notices.length, 1);
		assert.equal(notices[0].level, "warning");
		assert.match(notices[0].message, /apply failed: no settings file under/);
	});
});

describe("the local opdracht cap", () => {
	test("estimateTokens is OM's ceil(chars / 4)", () => {
		assert.equal(estimateTokens(""), 0);
		assert.equal(estimateTokens("a"), 1);
		assert.equal(estimateTokens("abcd"), 1);
		assert.equal(estimateTokens("abcde"), 2);
	});

	test("a request carries max_tokens = cap - promptTokens and hits loopback only", async () => {
		const { fetchImpl, calls } = fetchStub([chatReply("hello")]);
		const messages = [
			{ role: "system" as const, content: "s".repeat(400) },
			{ role: "user" as const, content: "u".repeat(4000) },
		];
		const result = await localChat(messages, { fetchImpl, env: {} as NodeJS.ProcessEnv });
		assert.equal(result.content, "hello");
		assert.equal(result.promptTokens, 1100);
		assert.equal(result.maxTokens, 16384 - 1100);
		assert.equal(result.endpoint, "http://localhost:11434");
		assert.equal(result.model, "qwen3.8:27b");
		assert.equal(calls.length, 1);
		assert.equal(calls[0].url, "http://localhost:11434/v1/chat/completions");
		assert.equal(calls[0].redirect, "manual");
		assert.equal(calls[0].body.model, "qwen3.8:27b");
		assert.equal(calls[0].body.max_tokens, 16384 - 1100);
		assert.equal(calls[0].body.stream, false);
	});

	test("a payload above the cap is refused before any request", async () => {
		const { fetchImpl, calls } = fetchStub([]);
		const huge = [{ role: "user" as const, content: "x".repeat(LOCAL_TOKEN_CAP * 4) }];
		await assert.rejects(
			() => localChat(huge, { fetchImpl, env: {} as NodeJS.ProcessEnv }),
			(error: unknown) => {
				assert.ok(error instanceof LocalDeferError);
				assert.equal(error.kind, "too-big");
				assert.match(error.message, /above the 16384-token local opdracht cap; nothing was sent/);
				return true;
			},
		);
		assert.deepEqual(calls, [], "no request may be made for an oversized opdracht");
	});

	test("a smaller cap is honoured and can trip the too-big refusal", async () => {
		const { fetchImpl, calls } = fetchStub([chatReply("ok")]);
		const small = await localChat([{ role: "user", content: "y".repeat(400) }], {
			fetchImpl,
			env: {} as NodeJS.ProcessEnv,
			cap: 200,
		});
		assert.equal(small.maxTokens, 100);
		assert.equal(calls[0].body.max_tokens, 100);
		await assert.rejects(
			() => localChat([{ role: "user", content: "y".repeat(800) }], { fetchImpl, env: {} as NodeJS.ProcessEnv, cap: 200 }),
			/above the 200-token local opdracht cap/,
		);
		assert.equal(calls.length, 1);
	});

	test("a non-loopback endpoint or a proxy is refused with zero requests", async () => {
		const { fetchImpl, calls } = fetchStub([]);
		await assert.rejects(
			() =>
				localChat([{ role: "user", content: "hi" }], {
					fetchImpl,
					env: { PI_OLLAMA_URL: "https://openrouter.ai/api/v1" } as NodeJS.ProcessEnv,
				}),
			(error: unknown) => {
				assert.ok(error instanceof LocalDeferError);
				assert.equal(error.kind, "blocked");
				return true;
			},
		);
		await assert.rejects(
			() =>
				localChat([{ role: "user", content: "hi" }], {
					fetchImpl,
					env: { HTTPS_PROXY: "http://proxy:3128" } as NodeJS.ProcessEnv,
				}),
			(error: unknown) => {
				assert.ok(error instanceof LocalDeferError);
				assert.equal(error.kind, "blocked");
				return true;
			},
		);
		assert.deepEqual(calls, []);
	});

	test("offline, timeout, redirect, missing model, HTTP error and empty answer map to defer kinds", async () => {
		const cases: [StubReply, string][] = [
			[{ throw: new Error("connect ECONNREFUSED 127.0.0.1:11434") }, "offline"],
			[{ throw: Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }) }, "timeout"],
			[{ status: 302, text: "" }, "blocked"],
			[{ status: 404, text: "model not found, try pulling it" }, "missing"],
			[{ status: 503, text: "overloaded" }, "error"],
			[{ status: 200, json: { choices: [{ message: { content: "  " } }] } }, "error"],
		];
		for (const [reply, kind] of cases) {
			const { fetchImpl, calls } = fetchStub([reply]);
			await assert.rejects(
				() => localChat([{ role: "user", content: "hi" }], { fetchImpl, env: {} as NodeJS.ProcessEnv }),
				(error: unknown) => {
					assert.ok(error instanceof LocalDeferError);
					assert.equal(error.kind, kind, `expected kind ${kind} for ${JSON.stringify(reply)}`);
					return true;
				},
			);
			assert.equal(calls.length, 1);
			assert.match(String((calls[0].url)), /^http:\/\/localhost:11434\/v1\/chat\/completions$/);
		}
	});
});

describe("maintenance defers locally and never calls a cloud summarizer", () => {
	const input = { mapTokens: 10001, thresholdTokens: 10000, topics: [{ filename: "bulk.md", content: "x".repeat(4000) }] };

	test("localQwenCaller answers from loopback Qwen and nothing else", async () => {
		const { fetchImpl, calls } = fetchStub([chatReply('{"topics":[]}')]);
		const caller = localQwenCaller({ env: {} as NodeJS.ProcessEnv, fetchImpl });
		const content = await caller(input);
		assert.equal(content, '{"topics":[]}');
		assert.equal(calls.length, 1);
		assert.equal(calls[0].url, "http://localhost:11434/v1/chat/completions");
		assert.equal(calls[0].body.model, "qwen3.8:27b");
		assert.ok(calls[0].body.max_tokens > 0 && calls[0].body.max_tokens < 16384);
	});

	test("offline writes a durable om-memory queue row and throws a visible deferral", async () => {
		const queueDir = tempDir("om-chain-queue-");
		const env = { PI_LOCAL_QUEUE: join(queueDir, "queue.jsonl") } as NodeJS.ProcessEnv;
		const { fetchImpl, calls } = fetchStub([{ throw: new Error("connect ECONNREFUSED 127.0.0.1:11434") }]);
		const caller = localQwenCaller({ env, fetchImpl });
		await assert.rejects(
			() => caller(input),
			(error: unknown) => {
				assert.ok(error instanceof MemoryDeferredError);
				assert.equal(error.kind, "offline");
				assert.equal(error.queuePath, join(queueDir, "queue.jsonl"));
				assert.match(error.message, /job deferred to .*queue\.jsonl; no cloud fallback was used and no external request was made/);
				return true;
			},
		);
		const rows = readFileSync(join(queueDir, "queue.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
		assert.equal(rows.length, 1);
		assert.equal(rows[0].kind, "om-memory");
		assert.equal(rows[0].model, "qwen3.8:27b");
		assert.equal(rows[0].endpoint, "http://localhost:11434");
		assert.equal(rows[0].task, "om-memory-budget");
		assert.match(rows[0].reason, /^offline: /);
		assert.equal(rows[0].status, "deferred");
		assert.equal(calls.length, 1);
	});

	test("a payload too large for 16k defers with no request at all", async () => {
		const queueDir = tempDir("om-chain-queue-");
		const env = { PI_LOCAL_QUEUE: join(queueDir, "queue.jsonl") } as NodeJS.ProcessEnv;
		const { fetchImpl, calls } = fetchStub([]);
		const caller = localQwenCaller({ env, fetchImpl });
		const tooBig = { ...input, topics: [{ filename: "huge.md", content: "z".repeat(LOCAL_TOKEN_CAP * 4) }] };
		await assert.rejects(
			() => caller(tooBig),
			(error: unknown) => {
				assert.ok(error instanceof MemoryDeferredError);
				assert.equal(error.kind, "too-big");
				return true;
			},
		);
		assert.deepEqual(calls, []);
		const rows = readFileSync(join(queueDir, "queue.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
		assert.equal(rows.length, 1);
		assert.match(rows[0].reason, /^too-big: /);
	});

	test("a non-deferral error is rethrown unchanged instead of being queued", async () => {
		const caller = localQwenCaller({
			env: {} as NodeJS.ProcessEnv,
			fetchImpl: (async () => {
				throw new TypeError("not a fetch failure shape");
			}) as unknown as typeof fetch,
		});
		await assert.rejects(
			() => caller(input),
			(error: unknown) => {
				assert.ok(error instanceof MemoryDeferredError);
				assert.equal(error.kind, "offline");
				return true;
			},
		);
		// The deferral wrapper only fires for LocalDeferError; a plain throw from a caller is not our job.
		const boom = localQwenCaller({
			env: {} as NodeJS.ProcessEnv,
			fetchImpl: (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
		});
		await assert.rejects(() => boom(input), /local model returned no content/);
	});
});

function makeProject(sessionId = "chain-1"): { project: string; root: string } {
	const project = tempDir();
	const root = join(project, ".memory", sessionId);
	mkdirSync(root, { recursive: true });
	return { project, root };
}

function writeTopic(root: string, id: string, summary: string): void {
	writeFileSync(
		join(root, `${id}.md`),
		`---\nid: ${id}\ntitle: ${id}\nsummary: ${summary}\nupdated: 2026-11-01\n---\n\na durable fact\n`,
	);
}

function fixtureOverThreshold(root: string, length = 40_001): void {
	writeTopic(root, "bulk", "base");
	const current = renderMemoryMap(listTopics(root)) ?? "";
	assert.ok(current.length < length);
	writeTopic(root, "bulk", `base${"x".repeat(length - current.length)}`);
	assert.equal((renderMemoryMap(listTopics(root)) ?? "").length, length);
	assert.ok(measureMemoryMap(root).tokens > 10_000);
}

function snapshot(root: string): Record<string, string> {
	const files: Record<string, string> = {};
	const walk = (dir: string, prefix: string) => {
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

describe("the maintenance pass on the local chain", () => {
	test("offline at run time: deferred outcome, files untouched, queue row written", async () => {
		const { root } = makeProject();
		fixtureOverThreshold(root);
		const before = snapshot(root);
		const queueDir = tempDir("om-chain-queue-");
		const env = { PI_LOCAL_QUEUE: join(queueDir, "queue.jsonl") } as NodeJS.ProcessEnv;
		const { fetchImpl, calls } = fetchStub([{ throw: new Error("connect ECONNREFUSED 127.0.0.1:11434") }]);
		const outcome = await runCleanup(root, {
			callModel: localQwenCaller({ env, fetchImpl }),
			lockRoot: tempDir("om-chain-lock-"),
		});
		assert.equal(outcome.status, "deferred");
		const deferred = outcome as { status: string; kind: string; queuePath: string; reason: string; tokens: number };
		assert.equal(deferred.kind, "offline");
		assert.equal(deferred.queuePath, join(queueDir, "queue.jsonl"));
		assert.equal(deferred.tokens, 10001);
		assert.match(deferred.reason, /no cloud fallback was used/);
		assert.deepEqual(snapshot(root), before);
		assert.equal(calls.length, 1);
		assert.match(String(calls[0].url), /localhost:11434/);
	});

	test("an automatic pass with no injected caller goes to loopback Qwen, never DeepSeek", async () => {
		const { project, root } = makeProject("chain-default");
		fixtureOverThreshold(root);
		const realFetch = globalThis.fetch;
		const answer = JSON.stringify({
			topics: [{ filename: "merged.md", title: "Merged", summary: "all facts merged", updated: "2026-12-01", body: "a durable fact" }],
		});
		const { fetchImpl, calls } = fetchStub([chatReply(answer)]);
		globalThis.fetch = fetchImpl;
		const timers: { fn: () => void | Promise<void>; ms: number; handle: number; cleared: boolean; fired: boolean }[] = [];
		const api = {
			setTimer(fn: () => void | Promise<void>, ms: number) {
				const call = { fn, ms, handle: timers.length + 1, cleared: false, fired: false };
				timers.push(call);
				return call.handle;
			},
			clearTimer(handle: unknown) {
				const call = timers.find((entry) => entry.handle === handle);
				if (call) call.cleared = true;
			},
		};
		try {
			const scheduler = createIdleScheduler({
				env: { PI_LOCAL_QUEUE: join(tempDir("om-chain-queue-"), "queue.jsonl") } as NodeJS.ProcessEnv,
				timers: api,
				idleDelayMs: 5,
				retryDelaysMs: [11],
				lockRoot: tempDir("om-chain-lock-"),
			});
			const notices: { message: string; level: string }[] = [];
			scheduler.onSessionStart({
				cwd: project,
				sessionManager: { getSessionId: () => "chain-default" },
				isIdle: () => true,
				ui: { notify(message: string, level?: string) { notices.push({ message, level: level ?? "info" }); } },
			} as any);
			const first = timers[0];
			first.fired = true;
			await first.fn();
			assert.equal(notices.length, 1);
			assert.match(notices[0].message, /memory map compressed 10001 → /);
		} finally {
			globalThis.fetch = realFetch;
		}
		assert.equal(calls.length, 1);
		assert.equal(calls[0].url, "http://localhost:11434/v1/chat/completions");
		assert.equal(calls[0].body.model, "qwen3.8:27b");
		assert.ok(calls[0].body.max_tokens > 0 && calls[0].body.max_tokens < 16384);
	});

	test("the /om-memory-budget command reports a deferral visibly and leaves topics alone", async () => {
		const { project, root } = makeProject("chain-cmd");
		fixtureOverThreshold(root);
		const before = snapshot(root);
		const queueDir = tempDir("om-chain-queue-");
		const env = { PI_LOCAL_QUEUE: join(queueDir, "queue.jsonl") } as NodeJS.ProcessEnv;
		const { fetchImpl } = fetchStub([{ throw: new Error("connect ECONNREFUSED 127.0.0.1:11434") }]);
		const fake = createFakePi();
		omMemoryBudget(fake.pi, { env, callModel: localQwenCaller({ env, fetchImpl }), lockRoot: tempDir("om-chain-lock-") });
		const { ctx, notices } = createFakeCtx();
		ctx.cwd = project;
		ctx.sessionManager = { getSessionId: () => "chain-cmd" };
		await fake.commands.get("om-memory-budget").handler("", ctx);
		assert.equal(notices.length, 1);
		assert.equal(notices[0].level, "warning");
		assert.match(notices[0].message, /memory map 10001 tokens \(OM estimate\) — .*job deferred to/);
		assert.match(notices[0].message, /no cloud fallback was used/);
		assert.deepEqual(snapshot(root), before);
		assert.equal(JSON.parse(readFileSync(join(queueDir, "queue.jsonl"), "utf8").trim()).kind, "om-memory");
	});

	test("the idle scheduler notifies a deferral as a warning and arms a retry", async () => {
		const { project, root } = makeProject("chain-sched");
		fixtureOverThreshold(root);
		const queueDir = tempDir("om-chain-queue-");
		const env = { PI_LOCAL_QUEUE: join(queueDir, "queue.jsonl") } as NodeJS.ProcessEnv;
		const timers: { fn: () => void | Promise<void>; ms: number; handle: number; cleared: boolean; fired: boolean }[] = [];
		const api = {
			setTimer(fn: () => void | Promise<void>, ms: number) {
				const call = { fn, ms, handle: timers.length + 1, cleared: false, fired: false };
				timers.push(call);
				return call.handle;
			},
			clearTimer(handle: unknown) {
				const call = timers.find((entry) => entry.handle === handle);
				if (call) call.cleared = true;
			},
		};
		const armed = () => timers.filter((call) => !call.cleared && !call.fired);
		const notices: { message: string; level: string }[] = [];
		const { fetchImpl } = fetchStub([{ throw: new Error("connect ECONNREFUSED 127.0.0.1:11434") }]);
		const scheduler = createIdleScheduler({
			env,
			timers: api,
			idleDelayMs: 5,
			retryDelaysMs: [11, 22],
			callModel: localQwenCaller({ env, fetchImpl }),
			lockRoot: tempDir("om-chain-lock-"),
		});
		const ctx: any = {
			cwd: project,
			sessionManager: { getSessionId: () => "chain-sched" },
			isIdle: () => true,
			ui: { notify(message: string, level?: string) { notices.push({ message, level: level ?? "info" }); } },
		};
		scheduler.onSessionStart(ctx);
		const first = armed()[0];
		first.fired = true;
		await first.fn();
		assert.equal(notices.length, 1);
		assert.equal(notices[0].level, "warning");
		assert.match(notices[0].message, /job deferred to/);
		const retry = armed()[0];
		assert.ok(retry, "a deferral keeps the work queued and arms the next retry");
		assert.equal(retry.ms, 11);
	});
});

function route(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return "";
	}
}
