/**
 * local-llm-pin: Qwen stays on the verified local Ollama runtime or does not run.
 *
 * Paths under test: agent/extensions/lib/local-qwen-pin.ts, agent/extensions/local-llm.ts,
 * agent/extensions/qwen-local-only.ts, agent/models.json.
 *
 * Every error path is driven with a stubbed global fetch that records each URL: a non-loopback
 * endpoint, a wrong provider, an alias, an offline runtime, a missing model and a redirect must
 * all leave zero external requests, and the offline/missing paths must append a durable deferred
 * job with a visible notice. The normal local call is asserted to hit only loopback with
 * redirect: "manual".
 */
import "./helpers/hooks.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";

/**
 * The checkout root holding agent/models.json and bin/local-run.mjs. Mutation testing copies only
 * agent/ into a sandbox, so the test file's own ../../.. is the sandbox there; walking up finds
 * the real checkout in the tree and the worktree and never guesses.
 */
function findRoot(startDir: string): string {
	let dir = startDir;
	for (let depth = 0; depth < 8; depth += 1) {
		if (existsSync(join(dir, "agent", "models.json")) && existsSync(join(dir, "bin", "local-run.mjs"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	throw new Error(`checkout root not found above ${startDir}`);
}
const ROOT = findRoot(dirname(fileURLToPath(import.meta.url)));
const tmp = mkdtempSync(join(tmpdir(), "qwen-local-pin-test-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

// local-llm.ts imports two packages that are not resolvable from ~/.pi/agent (typebox) and whose
// test stub lacks StringEnum. Map both to a tiny runtime-compatible stub for this process only.
const stubDir = join(tmp, "stubs");
mkdirSync(stubDir, { recursive: true });
writeFileSync(
	join(stubDir, "typebox.mjs"),
	`export const Type = { Object: (properties) => ({ type: "object", properties }), String: (o) => ({ type: "string", ...o }), Optional: (s) => s };\n`,
);
writeFileSync(
	join(stubDir, "pi-ai.mjs"),
	`export function StringEnum(values) { return { type: "string", enum: [...values] }; }\n`,
);
registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === "typebox") return { url: pathToFileURL(join(stubDir, "typebox.mjs")).href, shortCircuit: true };
		if (specifier === "@earendil-works/pi-ai" && !context.parentURL?.startsWith(pathToFileURL(stubDir).href)) {
			return { url: pathToFileURL(join(stubDir, "pi-ai.mjs")).href, shortCircuit: true };
		}
		return nextResolve(specifier, context);
	},
});

const pin = await import("../lib/local-qwen-pin.ts");
const localLlm = (await import("../local-llm.ts")).default;
const qwenLocalOnly = (await import("../qwen-local-only.ts")).default;

let envCounter = 0;
interface EnvRun<T> {
	result: T;
	calls: { url: string; opts: any }[];
	notices: { message: string; level: string }[];
	queue: string;
}
type FetchLike = (url: string, opts: any) => Promise<any> | any;

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
	const saved: Record<string, string | undefined> = {};
	for (const key of Object.keys(vars)) {
		saved[key] = process.env[key];
		if (vars[key] === undefined) delete process.env[key];
		else process.env[key] = vars[key];
	}
	return Promise.resolve()
		.then(fn)
		.finally(() => {
			for (const key of Object.keys(saved)) {
				if (saved[key] === undefined) delete process.env[key];
				else process.env[key] = saved[key];
			}
		});
}

async function withFetch<T>(stub: FetchLike, fn: (calls: { url: string; opts: any }[]) => Promise<T>): Promise<T> {
	const original = (globalThis as any).fetch;
	const calls: { url: string; opts: any }[] = [];
	(globalThis as any).fetch = async (url: any, opts: any) => {
		calls.push({ url: String(url), opts: opts ?? {} });
		return stub(String(url), opts ?? {});
	};
	try {
		return await fn(calls);
	} finally {
		(globalThis as any).fetch = original;
	}
}

function response(status: number, payload: unknown, text?: string) {
	return {
		ok: status >= 200 && status < 300,
		status,
		json: async () => payload,
		text: async () => (text !== undefined ? text : JSON.stringify(payload)),
	};
}

function localTool() {
	let tool: any;
	const fake = createFakePi({
		registerTool(def: any) {
			tool = def;
		},
	});
	localLlm(fake.pi);
	return { fake, tool };
}

function localCtxOptions() {
	const fakeCtx = createFakeCtx();
	return fakeCtx;
}

function envFor(overrides: Record<string, string | undefined> = {}) {
	const queue = join(tmp, `queue-${envCounter++}.jsonl`);
	return {
		queue,
		env: {
			PI_OLLAMA_URL: "http://localhost:11434",
			PI_LOCAL_MODEL: "qwen3.8:27b",
			PI_LOCAL_QUEUE: queue,
			...overrides,
		} as Record<string, string | undefined>,
	};
}

function deferredWarning(notices: { message: string; level: string }[]) {
	const found = notices.find((notice) => notice.level === "warning" && /job deferred/.test(notice.message));
	assert.ok(found, `no warning deferred notice in ${JSON.stringify(notices)}`);
	return found!;
}

function queuedRows(path: string): any[] {
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

describe("local-qwen-pin: pure pin and model registry", () => {
	test("models.json registers qwen3.8:27b on ollama at the loopback URL and nowhere else", () => {
		// Keeps agent/models.json local-only: verified, not assumed.
		const models = JSON.parse(readFileSync(join(ROOT, "agent/models.json"), "utf8"));
		const ollama = models.providers.ollama;
		assert.ok(ollama, "ollama provider is registered");
		assert.equal(ollama.baseUrl, "http://localhost:11434/v1");
		assert.equal(ollama.apiKey, "ollama");
		assert.equal(pin.isLoopbackEndpoint(ollama.baseUrl), true);
		assert.deepEqual(
			ollama.models.map((m: any) => m.id).filter((id: string) => pin.isQwenModelId(id)),
			["qwen3.8:27b"],
		);
		for (const [name, provider] of Object.entries<any>(models.providers)) {
			if (name === "ollama") continue;
			for (const model of provider.models ?? []) {
				assert.equal(pin.isQwenModelId(model.id), false, `${name}/${model.id} must not serve Qwen`);
			}
		}
	});

	test("stripThinkingSuffix drops only real thinking levels", () => {
		assert.equal(pin.stripThinkingSuffix("qwen3.8:27b:high"), "qwen3.8:27b");
		assert.equal(pin.stripThinkingSuffix("qwen3.8:27b:MAX"), "qwen3.8:27b");
		assert.equal(pin.stripThinkingSuffix("qwen3.8:27b"), "qwen3.8:27b");
		assert.equal(pin.stripThinkingSuffix("qwen3.8:27b:batch"), "qwen3.8:27b:batch");
		assert.equal(pin.stripThinkingSuffix(":high"), ":high");
		assert.equal(pin.stripThinkingSuffix("plain"), "plain");
		for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
			assert.equal(pin.stripThinkingSuffix(`qwen3.8:27b:${level}`), "qwen3.8:27b", `${level} must be stripped`);
			assert.equal(pin.stripThinkingSuffix(`qwen3.8:27b:${level.toUpperCase()}`), "qwen3.8:27b", `${level} in caps`);
		}
	});

	test("published status and deliberate-selection keys keep their documented names", () => {
		assert.equal(pin.STATUS_KEY, "qwen-local-only");
		assert.equal(Symbol.keyFor(pin.DELIBERATE_SELECTIONS_KEY), "pi.qwen-local-only.deliberate-selections");
		assert.equal(pin.LEARNER_ENV, "PI_SELF_LEARN");
		assert.equal(pin.learnerSession({ PI_SELF_LEARN: "1" }), true);
		assert.equal(pin.learnerSession({ PI_SELF_LEARN: "0" }), false);
		assert.equal(pin.learnerSession({ PI_SELF_LEARN: "" }), false);
		assert.equal(pin.learnerSession({ PI_SELF_LEARN: "true" }), false);
		assert.equal(pin.learnerSession({}), false);
	});

	test("isQwenModelId catches bare, prefixed, thinking-suffixed and aliased ids", () => {
		for (const id of [
			"qwen3.8:27b",
			"QWEN3.8:27B",
			"qwen3.8:27b:high",
			"ollama/qwen3.8:27b",
			"openrouter/qwen/qwen3.8:27b",
			"qwen3.8",
			"local-qwen",
			"qwen-local",
			"qwen",
			"qwen3-coder",
		]) {
			assert.equal(pin.isQwenModelId(id), true, `${id} must be treated as Qwen`);
		}
		for (const id of ["deepseek-v4-flash", "gpt-6.3-astra", "llama3.2", "", "myqwenvariant", undefined, 7]) {
			assert.equal(pin.isQwenModelId(id as any), false, `${String(id)} is not Qwen`);
		}
	});

	test("isLoopbackEndpoint accepts only verified loopback without userinfo", () => {
		for (const url of [
			"http://localhost:11434",
			"http://localhost:11434/v1",
			"http://127.0.0.1:11434/api/chat",
			"http://[::1]:11434/v1",
			"https://LOCALHOST:11434/v1",
			"  http://localhost:11434/v1  ",
		]) {
			assert.equal(pin.isLoopbackEndpoint(url), true, url);
		}
		for (const url of [
			"https://openrouter.ai/api/v1",
			"http://192.168.1.5:11434/v1",
			"http://10.0.0.1:11434",
			"http://localhost.evil.com:11434",
			"http://user:pass@localhost:11434/v1",
			"http://user@localhost:11434/v1",
			"http://:pass@localhost:11434/v1",
			"ftp://localhost:11434",
			"localhost:11434",
			"",
			"   ",
			undefined,
			42,
			{ toString: () => "http://localhost:11434" },
		]) {
			assert.equal(pin.isLoopbackEndpoint(url as any), false, String(url));
		}
	});

	test("endpointBlockReason rejects non-loopback and any proxy variable", () => {
		assert.equal(pin.endpointBlockReason("http://localhost:11434", {}), undefined);
		const bad = pin.endpointBlockReason("https://openrouter.ai/api/v1", {});
		assert.match(bad ?? "", /loopback/);
		assert.match(pin.endpointBlockReason(undefined, {}) ?? "", /loopback/);
		for (const key of pin.PROXY_ENV_KEYS) {
			const reason = pin.endpointBlockReason("http://localhost:11434", { [key]: "http://proxy.example:8080" });
			assert.match(reason ?? "", /proxy/, `${key} must block`);
		}
		assert.equal(pin.endpointBlockReason("http://localhost:11434", { HTTP_PROXY: "   " }), undefined);
		assert.equal(pin.hasExternalProxy({ HTTPS_PROXY: "" }), false);
		assert.equal(pin.hasExternalProxy({ HTTPS_PROXY: "http://proxy" }), true);
	});

	test("ollamaRoot strips /v1 and trailing path", () => {
		assert.equal(pin.ollamaRoot("http://localhost:11434/v1"), "http://localhost:11434");
		assert.equal(pin.ollamaRoot("http://127.0.0.1:11434"), "http://127.0.0.1:11434");
		assert.equal(pin.ollamaRoot("http://[::1]:11434/v1/"), "http://[::1]:11434");
	});
});

describe("local-qwen-pin: provider and endpoint verdicts", () => {
	const LOCAL_MODEL = { provider: "ollama", id: "qwen3.8:27b", baseUrl: "http://localhost:11434/v1" };
	const OPENROUTER_MODEL = {
		provider: "openrouter",
		id: "qwen/qwen3.8:27b",
		baseUrl: "https://openrouter.ai/api/v1",
	};

	test("normal local call on ollama loopback is allowed, and non-Qwen models pass untouched", () => {
		assert.equal(
			pin.qwenBlockReason({
				askedModel: "qwen3.8:27b",
				askedProvider: "ollama",
				model: LOCAL_MODEL,
				env: {},
			}),
			undefined,
		);
		assert.equal(
			pin.qwenBlockReason({
				askedModel: "qwen3.8:27b:high",
				model: { provider: "ollama", id: "qwen3.8:27b", baseUrl: "http://127.0.0.1:11434/v1" },
				env: {},
			}),
			undefined,
		);
		assert.equal(
			pin.qwenBlockReason({
				askedModel: "deepseek-v4-flash",
				model: { provider: "openrouter", id: "deepseek-v4-flash", baseUrl: "https://openrouter.ai/api/v1" },
				env: {},
			}),
			undefined,
		);
		assert.equal(pin.qwenBlockReason({ model: { provider: "openai", id: "gpt-6.3-astra" }, env: {} }), undefined);
		assert.equal(
			pin.qwenBlockReason({ askedModel: "qwen3.8:27b", askedProvider: " OLLAMA ", model: LOCAL_MODEL, env: {} }),
			undefined,
		);
		const noModel = pin.qwenBlockReason({ askedModel: "qwen3.8:27b", env: {} });
		assert.match(noModel ?? "", /no provider\/no model/);
		const emptyId = pin.qwenBlockReason({
			askedModel: "qwen3.8:27b",
			model: { provider: "ollama", id: "" },
			env: {},
		});
		assert.match(emptyId ?? "", /no model/);
	});

	test("openrouter, aliases, retries and other providers are rejected before any request", () => {
		const cases: { name: string; facts: pin.QwenFacts; needle: RegExp }[] = [
			{
				name: "openrouter bare qwen",
				facts: { askedModel: "qwen3.8:27b", model: OPENROUTER_MODEL, env: {} },
				needle: /openrouter/,
			},
			{
				name: "openrouter prefixed id",
				facts: { askedModel: "openrouter/qwen/qwen3.8:27b", model: OPENROUTER_MODEL, env: {} },
				needle: /openrouter/,
			},
			{
				name: "alias qwen3.8",
				facts: { askedModel: "qwen3.8", model: { provider: "openrouter", id: "qwen3.8" }, env: {} },
				needle: /openrouter/,
			},
			{
				name: "retried qwen with thinking suffix",
				facts: {
					askedModel: "qwen3.8:27b:high",
					model: { provider: "openrouter", id: "openrouter/qwen/qwen3.8:27b" },
					env: {},
				},
				needle: /openrouter/,
			},
			{
				name: "silent fallback to deepseek",
				facts: {
					askedModel: "qwen3.8:27b",
					model: { provider: "deepseek", id: "deepseek-flash", baseUrl: "https://api.deepseek.com/v1" },
					env: {},
				},
				needle: /deepseek/,
			},
			{
				name: "explicit wrong provider",
				facts: { askedModel: "qwen3.8:27b", askedProvider: "openrouter", model: LOCAL_MODEL, env: {} },
				needle: /requested provider is openrouter/,
			},
			{
				name: "ollama resolved to another model",
				facts: {
					askedModel: "qwen3.8:27b",
					model: { provider: "ollama", id: "llama3.2", baseUrl: "http://localhost:11434/v1" },
					env: {},
				},
				needle: /llama3\.2/,
			},
			{
				name: "ollama at a non-loopback baseUrl",
				facts: {
					askedModel: "qwen3.8:27b",
					model: { provider: "ollama", id: "qwen3.8:27b", baseUrl: "http://10.0.0.5:11434/v1" },
					env: {},
				},
				needle: /loopback/,
			},
			{
				name: "ollama endpoint missing",
				facts: { askedModel: "qwen3.8:27b", model: { provider: "ollama", id: "qwen3.8:27b" }, env: {} },
				needle: /loopback/,
			},
			{
				name: "userinfo in baseUrl",
				facts: {
					askedModel: "qwen3.8:27b",
					model: { provider: "ollama", id: "qwen3.8:27b", baseUrl: "http://user@localhost:11434/v1" },
					env: {},
				},
				needle: /loopback/,
			},
			{
				name: "proxy env set",
				facts: {
					askedModel: "qwen3.8:27b",
					model: LOCAL_MODEL,
					env: { HTTPS_PROXY: "http://proxy.example:8080" },
				},
				needle: /proxy/,
			},
			{
				name: "registry error",
				facts: { askedModel: "qwen3.8:27b", model: LOCAL_MODEL, registryError: "bad models.json", env: {} },
				needle: /registry reported an error/,
			},
		];
		for (const item of cases) {
			const reason = pin.qwenBlockReason(item.facts);
			assert.ok(reason, `${item.name} must be blocked`);
			assert.match(reason, item.needle, `${item.name}: ${reason}`);
			assert.match(reason, /No request was sent/, `${item.name} must say no request was sent`);
		}
	});

	test("providerBaseUrl is used only when the model carries no baseUrl", () => {
		assert.equal(
			pin.qwenBlockReason({
				askedModel: "qwen3.8:27b",
				model: { provider: "ollama", id: "qwen3.8:27b" },
				providerBaseUrl: "http://localhost:11434/v1",
				env: {},
			}),
			undefined,
		);
		assert.match(
			pin.qwenBlockReason({
				askedModel: "qwen3.8:27b",
				model: { provider: "ollama", id: "qwen3.8:27b" },
				providerBaseUrl: "https://openrouter.ai/api/v1",
				env: {},
			}) ?? "",
			/loopback/,
		);
		assert.equal(
			pin.qwenBlockReason({
				askedModel: "qwen3.8:27b",
				model: { provider: "ollama", id: "qwen3.8:27b", baseUrl: "http://localhost:11434/v1" },
				providerBaseUrl: "https://openrouter.ai/api/v1",
				env: {},
			}),
			undefined,
		);
	});

	test("localTargetBlockReason refuses non-loopback, proxy and missing model", () => {
		assert.equal(pin.localTargetBlockReason("qwen3.8:27b", "http://localhost:11434", {}), undefined);
		assert.match(pin.localTargetBlockReason("qwen3.8:27b", "https://openrouter.ai", {}) ?? "", /loopback/);
		assert.match(
			pin.localTargetBlockReason("qwen3.8:27b", "http://localhost:11434", { ALL_PROXY: "http://p" }) ?? "",
			/proxy/,
		);
		assert.match(pin.localTargetBlockReason("", "http://localhost:11434", {}) ?? "", /no local model/);
		assert.match(pin.localTargetBlockReason(undefined, "http://localhost:11434", {}) ?? "", /no local model/);
	});

	test("readArgv handles both flag forms and ignores values that are flags", () => {
		assert.deepEqual(pin.readArgv(["node", "pi", "--model", "qwen3.8:27b", "--provider", "ollama"]), {
			model: "qwen3.8:27b",
			provider: "ollama",
			inlineApiKey: false,
		});
		assert.deepEqual(pin.readArgv(["node", "pi", "--model=openrouter/qwen3.8:27b", "--provider=openrouter", "--api-key=x"]), {
			model: "openrouter/qwen3.8:27b",
			provider: "openrouter",
			inlineApiKey: true,
		});
		assert.deepEqual(pin.readArgv(["node", "pi", "--model", "--provider", "openrouter"]), {
			model: undefined,
			provider: "openrouter",
			inlineApiKey: false,
		});
		assert.deepEqual(pin.readArgv(["node", "pi", "--api-key", "k"]), {
			model: undefined,
			provider: undefined,
			inlineApiKey: true,
		});
		assert.deepEqual(pin.readArgv([null, 42, undefined, {}, "--provider=ollama"]), {
			model: undefined,
			provider: "ollama",
			inlineApiKey: false,
		});
	});
});

describe("local-qwen-pin: durable queue and context facts", () => {
	test("queue path honours PI_LOCAL_QUEUE, then PI_HOME, then HOME", () => {
		assert.equal(pin.localQueuePath({ PI_LOCAL_QUEUE: "/tmp/q.jsonl" }), "/tmp/q.jsonl");
		assert.equal(pin.localQueuePath({ PI_LOCAL_QUEUE: "  ", PI_HOME: "/tmp/pi" }), "/tmp/pi/state/local-qwen-queue.jsonl");
		assert.equal(pin.localQueuePath({ PI_HOME: "", HOME: "/tmp/home" }), "/tmp/home/.pi/state/local-qwen-queue.jsonl");
	});

	test("deferLocalQwenJob appends durable JSON lines with distinct ids and a notice", () => {
		const queue = join(tmp, "durable-queue.jsonl");
		const first = pin.deferLocalQwenJob({ kind: "local_llm", model: "qwen3.8:27b", endpoint: "http://localhost:11434", reason: "offline", task: "tidy" }, { PI_LOCAL_QUEUE: queue });
		const second = pin.deferLocalQwenJob({ kind: "local-run", model: "qwen3.8:27b", endpoint: "http://localhost:11434", reason: "missing", task: "summarize" }, { PI_LOCAL_QUEUE: queue });
		assert.equal(first.path, queue);
		assert.equal(second.path, queue);
		const rows = queuedRows(queue);
		assert.equal(rows.length, 2);
		assert.equal(rows[0].status, "deferred");
		assert.equal(rows[0].kind, "local_llm");
		assert.equal(rows[1].task, "summarize");
		assert.notEqual(rows[0].id, rows[1].id);
		assert.match(pin.deferredNotice(queue, "offline"), /job deferred to .*durable-queue\.jsonl/);
		assert.match(pin.deferredNotice(queue, "offline"), /no cloud fallback/);
	});

	test("factsFromContext reads registry errors and provider baseUrl fallbacks", () => {
		const ctx = {
			model: { provider: "ollama", id: "qwen3.8:27b" },
			modelRegistry: {
				getError: () => "registry broke",
				getRegisteredProviderConfig: () => ({ baseUrl: "http://localhost:11434/v1" }),
				getProvider: () => ({ baseUrl: "http://127.0.0.1:11434/v1" }),
			},
		};
		const facts = pin.factsFromContext(ctx, "qwen3.8:27b", "ollama");
		assert.equal(facts.registryError, "registry broke");
		assert.equal(facts.providerBaseUrl, "http://localhost:11434/v1");
		assert.equal(facts.askedModel, "qwen3.8:27b");
		assert.equal(facts.askedProvider, "ollama");
		assert.equal(facts.model, ctx.model);

		const native = pin.factsFromContext({
			model: { provider: "ollama", id: "qwen3.8:27b" },
			modelRegistry: { getProvider: () => ({ baseUrl: "http://[::1]:11434/v1" }) },
		});
		assert.equal(native.providerBaseUrl, "http://[::1]:11434/v1");

		const throwing = pin.factsFromContext({
			model: { provider: "ollama", id: "qwen3.8:27b" },
			modelRegistry: {
				getError() {
					throw new Error("getError boom");
				},
				getRegisteredProviderConfig() {
					throw new Error("lookup boom");
				},
			},
		});
		assert.match(throwing.registryError ?? "", /getError boom/);

		const lookupThrows = pin.factsFromContext({
			model: { provider: "ollama", id: "qwen3.8:27b" },
			modelRegistry: {
				getError: () => undefined,
				getRegisteredProviderConfig() {
					throw new Error("lookup boom");
				},
			},
		});
		assert.match(lookupThrows.registryError ?? "", /lookup boom/);

		const withBase = pin.factsFromContext({
			model: { provider: "ollama", id: "qwen3.8:27b", baseUrl: "http://localhost:11434/v1" },
			modelRegistry: {
				getRegisteredProviderConfig: () => ({ baseUrl: "https://evil.example/v1" }),
			},
		});
		assert.equal(withBase.providerBaseUrl, undefined);

		const emptyModel = pin.factsFromContext({ modelRegistry: {} });
		assert.equal(emptyModel.model, undefined);
		const noCtx = pin.factsFromContext(undefined);
		assert.equal(noCtx.model, undefined);
		assert.equal(noCtx.registryError, undefined);
		const stringModel = pin.factsFromContext({ model: "deepseek", modelRegistry: {} });
		assert.equal(stringModel.model, undefined);
		const providerMissing = pin.factsFromContext({ model: { id: "qwen3.8:27b" }, modelRegistry: {} });
		assert.equal(providerMissing.providerBaseUrl, undefined);
	});

	test("branch, session and boundary helpers survive unreadable state", () => {
		assert.equal(pin.sessionIdOf(undefined), undefined);
		assert.equal(pin.sessionIdOf({ sessionManager: { getSessionId: () => "abc" } }), "abc");
		assert.equal(pin.sessionIdOf({ sessionManager: { getSessionId: () => "" } }), undefined);
		assert.equal(pin.sessionIdOf({ sessionManager: { getSessionId() { throw new Error("x"); } } }), undefined);
		assert.equal(pin.branchLength(undefined), undefined);
		assert.equal(pin.branchLength({ sessionManager: { getBranch: () => [1, 2] } }), 2);
		assert.equal(pin.branchLength({ sessionManager: { getBranch: () => "nope" } }), undefined);
		assert.equal(pin.branchLength({ sessionManager: { getBranch() { throw new Error("x"); } } }), undefined);

		assert.equal(pin.selectionAfterBoundary(undefined, 0), undefined);
		assert.equal(pin.selectionAfterBoundary({ sessionManager: { getBranch: () => [] } }, undefined), undefined);
		assert.equal(pin.selectionAfterBoundary({ sessionManager: { getBranch: () => "nope" } }, 0), undefined);
		assert.equal(pin.selectionAfterBoundary({ sessionManager: { getBranch() { throw new Error("x"); } } }, 0), undefined);
		assert.equal(
			pin.selectionAfterBoundary(
				{ sessionManager: { getBranch: () => [{ type: "model_change", provider: "deepseek", modelId: "" }] } },
				0,
			),
			undefined,
		);
		const selection = pin.selectionAfterBoundary(
			{
				sessionManager: {
					getBranch: () => [
						{ type: "model_change", provider: "openrouter", modelId: "qwen3.8:27b" },
						{ type: "message", provider: "x", modelId: "y" },
						{ type: "model_change", provider: 7, modelId: "deepseek-flash" },
					],
				},
			},
			0,
		);
		assert.deepEqual(selection, { provider: "", modelId: "deepseek-flash" });
	});
});

describe("local-qwen-pin: local_llm extension", () => {
	test("normal local call is allowed and hits only loopback without following redirects", async () => {
		const { env, queue } = envFor();
		const { tool } = localTool();
		const { ctx, notices } = localCtxOptions();
		const run = await withEnv(env, () =>
			withFetch(
				async () =>
					response(200, {
						choices: [{ message: { content: "  done  " } }],
						usage: { prompt_tokens: 3, completion_tokens: 4 },
					}),
				(calls) =>
					tool.execute("t1", { task: "summarize", text: "hello" }, undefined, undefined, ctx).then((result: any) => ({
						result,
						calls,
					})),
			),
		);
		assert.equal(run.result.content[0].text, "done");
		assert.equal(run.result.details.model, "qwen3.8:27b");
		assert.equal(run.result.details.promptTokens, 3);
		assert.equal(run.result.details.completionTokens, 4);
		assert.equal(run.calls.length, 1);
		assert.equal(run.calls[0].url, "http://localhost:11434/v1/chat/completions");
		assert.equal(run.calls[0].opts.redirect, "manual");
		assert.match(run.calls[0].opts.body, /"model":"qwen3\.8:27b"/);
		assert.equal(notices.length, 0);
		assert.equal(existsSync(queue), false);
	});

	test("non-loopback PI_OLLAMA_URL is rejected before any request and nothing is queued", async () => {
		const { env, queue } = envFor({ PI_OLLAMA_URL: "https://openrouter.ai/api/v1" });
		const { tool } = localTool();
		const { ctx, notices } = localCtxOptions();
		const run = await withEnv(env, () =>
			withFetch(
				async () => {
					throw new Error("must not be called");
				},
				(calls) =>
					tool.execute("t1", { task: "tidy", text: "hi" }, undefined, undefined, ctx).then((result: any) => ({
						result,
						calls,
					})),
			),
		);
		assert.equal(run.calls.length, 0);
		assert.equal(run.result.isError, true);
		assert.equal(run.result.details.blocked, true);
		assert.equal(run.result.details.deferred, false);
		assert.match(run.result.content[0].text, /refused local target/);
		assert.match(run.result.content[0].text, /loopback/);
		assert.equal(notices.length, 1);
		assert.equal(notices[0].level, "warning");
		assert.equal(existsSync(queue), false);
	});

	test("proxy, userinfo and provider-prefixed local model are refused before fetch", async () => {
		for (const overrides of [
			{ PI_OLLAMA_URL: "http://user@localhost:11434" },
			{ PI_OLLAMA_URL: "http://10.1.2.3:11434" },
		]) {
			const { env, queue } = envFor(overrides);
			const { tool } = localTool();
			const run = await withEnv(env, () =>
				withFetch(
					async () => {
						throw new Error("must not be called");
					},
					(calls) =>
						tool.execute("t1", { task: "tidy", text: "hi" }).then((result: any) => ({ result, calls })),
				),
			);
			assert.equal(run.calls.length, 0, JSON.stringify(overrides));
			assert.equal(run.result.details.blocked, true);
			assert.equal(existsSync(queue), false);
		}
		const proxied = envFor();
		const { tool } = localTool();
		const run = await withEnv({ ...proxied.env, HTTPS_PROXY: "http://proxy.example:8080" }, () =>
			withFetch(
				async () => {
					throw new Error("must not be called");
				},
				(calls) =>
					tool.execute("t1", { task: "tidy", text: "hi" }).then((result: any) => ({ result, calls })),
			),
		);
		assert.equal(run.calls.length, 0);
		assert.match(run.result.content[0].text, /proxy/);
	});

	test("IPv6 loopback and trailing slash base URL are allowed", async () => {
		const { env } = envFor({ PI_OLLAMA_URL: "http://[::1]:11434///" });
		const { tool } = localTool();
		const run = await withEnv(env, () =>
			withFetch(
				async () => response(200, { choices: [{ message: { content: "v6 ok" } }] }),
				(calls) =>
					tool.execute("t1", { task: "tidy", text: "hi" }).then((result: any) => ({ result, calls })),
			),
		);
		assert.equal(run.result.content[0].text, "v6 ok");
		assert.equal(run.calls[0].url, "http://[::1]:11434/v1/chat/completions");
	});

	test("offline local model defers durably with a visible notice and zero external requests", async () => {
		const { env, queue } = envFor();
		const { tool } = localTool();
		const { ctx, notices } = localCtxOptions();
		const run = await withEnv(env, () =>
			withFetch(
				async () => {
					throw new Error("connect ECONNREFUSED 127.0.0.1:11434");
				},
				(calls) =>
					tool.execute("t1", { task: "extract", text: "body", instruction: "fields" }, undefined, undefined, ctx).then(
						(result: any) => ({ result, calls }),
					),
			),
		);
		assert.equal(run.calls.length, 1);
		assert.match(run.calls[0].url, /^http:\/\/localhost:11434\//);
		assert.equal(run.result.isError, true);
		assert.equal(run.result.details.deferred, true);
		assert.equal(run.result.details.queue, queue);
		assert.match(run.result.content[0].text, /job deferred/);
		assert.match(run.result.content[0].text, /no cloud fallback/);
		assert.equal(notices.length, 1);
		assert.match(notices[0].message, /job deferred/);
		const rows = queuedRows(queue);
		assert.equal(rows.length, 1);
		assert.equal(rows[0].kind, "local_llm");
		assert.equal(rows[0].task, "extract");
		assert.equal(rows[0].model, "qwen3.8:27b");
		assert.equal(rows[0].endpoint, "http://localhost:11434");
		assert.match(rows[0].reason, /ECONNREFUSED/);
		assert.match(rows[0].prompt, /fields/);
		assert.equal(rows[0].instruction, "fields");
	});

	test("missing model (HTTP 404 or not-found body) defers locally; other HTTP errors do not", async () => {
		for (const [status, payload, expectDeferred] of [
			[404, { error: "model 'qwen3.8:27b' not found" }, true],
			[500, { error: "model not found, try pulling it first" }, true],
			[500, { error: "server exploded" }, false],
		] as [number, unknown, boolean][]) {
			const { env, queue } = envFor();
			const { tool } = localTool();
			const { ctx } = localCtxOptions();
			const run = await withEnv(env, () =>
				withFetch(
					async () => response(status, payload),
					(calls) =>
						tool.execute("t1", { task: "tidy", text: "hi" }, undefined, undefined, ctx).then((result: any) => ({
							result,
							calls,
						})),
				),
			);
			assert.equal(run.calls.length, 1);
			assert.match(run.calls[0].url, /^http:\/\/localhost:11434\//);
			assert.equal(run.result.details.deferred, expectDeferred, `${status} ${JSON.stringify(payload)}`);
			assert.equal(existsSync(queue), expectDeferred, `${status} queue existence`);
			if (expectDeferred) {
				assert.match(queuedRows(queue)[0].reason, /not found/);
			} else {
				assert.match(run.result.content[0].text, /local model HTTP 500/);
				assert.match(run.result.content[0].text, /No cloud request was made/);
			}
		}
	});

	test("redirect responses are refused, not followed, and never deferred", async () => {
		const { env, queue } = envFor();
		const { tool } = localTool();
		const { ctx } = localCtxOptions();
		const run = await withEnv(env, () =>
			withFetch(
				async () => response(302, {}),
				(calls) =>
					tool.execute("t1", { task: "tidy", text: "hi" }, undefined, undefined, ctx).then((result: any) => ({
						result,
						calls,
					})),
			),
		);
		assert.equal(run.calls.length, 1);
		assert.equal(run.calls[0].opts.redirect, "manual");
		assert.equal(run.result.details.deferred, false);
		assert.match(run.result.content[0].text, /redirected \(HTTP 302\)/);
		assert.equal(existsSync(queue), false);
	});

	test("empty model response is an error without deferral, and non-Error throws are stringified", async () => {
		const { env, queue } = envFor();
		const { tool } = localTool();
		const empty = await withEnv(env, () =>
			withFetch(
				async () => response(200, { choices: [{ message: { content: "  " } }] }),
				(calls) =>
					tool.execute("t1", { task: "tidy", text: "hi" }).then((result: any) => ({ result, calls })),
			),
		);
		assert.match(empty.result.content[0].text, /empty response/);
		assert.equal(empty.result.details.deferred, false);
		assert.equal(existsSync(queue), false);
		const thrown = await withEnv(env, () =>
			withFetch(
				async () => {
					throw "string failure";
				},
				(calls) =>
					tool.execute("t1", { task: "tidy", text: "hi" }).then((result: any) => ({ result, calls })),
			),
		);
		assert.match(thrown.result.content[0].text, /string failure/);
		assert.equal(thrown.result.details.deferred, true);
	});

	test("/local command refuses non-loopback, reports ready/MISSING and rejects redirects", async () => {
		const fake = createFakePi();
		const commands = new Map<string, any>();
		fake.pi.registerTool = () => {};
		fake.pi.registerCommand = (name: string, def: any) => commands.set(name, def);
		localLlm(fake.pi);
		const local = commands.get("local");
		assert.ok(local);

		const blocked = envFor({ PI_OLLAMA_URL: "https://openrouter.ai" });
		const refusedRun = await withEnv(blocked.env, () =>
			withFetch(
				async () => {
					throw new Error("must not be called");
				},
				async (calls) => {
					const { ctx, notices } = createFakeCtx();
					await local.handler(undefined, ctx);
					return { calls, notices };
				},
			),
		);
		assert.equal(refusedRun.calls.length, 0);
		assert.match(refusedRun.notices[0].message, /refused/);

		for (const [payload, level, needle] of [
			[{ models: [{ name: "qwen3.8:27b" }] }, "info", /ready qwen3\.8:27b/],
			[{ models: [{ name: "other" }] }, "warning", /MISSING qwen3\.8:27b/],
			[{ models: [] }, "warning", /MISSING qwen3\.8:27b/],
		] as [unknown, string, RegExp][]) {
			const { env } = envFor();
			const run = await withEnv(env, () =>
				withFetch(
					async (url) => {
						assert.equal(url, "http://localhost:11434/api/tags");
						return response(200, payload);
					},
					async () => {
						const { ctx, notices } = createFakeCtx();
						await local.handler(undefined, ctx);
						return { notices };
					},
				),
			);
			assert.equal(run.notices[0].level, level);
			assert.match(run.notices[0].message, needle);
		}

		const redirectRun = await withEnv(envFor().env, () =>
			withFetch(
				async (_url, opts) => {
					assert.equal(opts.redirect, "manual");
					return response(302, {});
				},
				async () => {
					const { ctx, notices } = createFakeCtx();
					await local.handler(undefined, ctx);
					return { notices };
				},
			),
		);
		assert.match(redirectRun.notices[0].message, /redirected/);

		const httpRun = await withEnv(envFor().env, () =>
			withFetch(
				async () => response(503, {}),
				async () => {
					const { ctx, notices } = createFakeCtx();
					await local.handler(undefined, ctx);
					return { notices };
				},
			),
		);
		assert.match(httpRun.notices[0].message, /HTTP 503/);

		const offlineRun = await withEnv(envFor().env, () =>
			withFetch(
				async () => {
					throw new Error("down");
				},
				async () => {
					const { ctx, notices } = createFakeCtx();
					await local.handler(undefined, ctx);
					return { notices };
				},
			),
		);
		assert.match(offlineRun.notices[0].message, /unreachable/);
	});
});

describe("local-qwen-pin: qwen-local-only extension and probe", () => {
	function sessionCtx(
		model: any,
		branch: any[] = [],
		opts: { abort?: () => void; id?: string; localModel?: any } = {},
	) {
		const { ctx, notices, statuses } = createFakeCtx();
		ctx.model = model;
		ctx.cwd = "/tmp/project";
		ctx.sessionManager = {
			getSessionId: () => opts.id ?? "session-1",
			getBranch: () => branch,
		};
		ctx.modelRegistry = {
			getError: () => undefined,
			getProvider: (name: string) => (name === "ollama" ? { baseUrl: "http://localhost:11434/v1" } : undefined),
			find: (provider: string, modelId: string) =>
				provider === "ollama" && modelId === "qwen3.8:27b" && opts.localModel !== null
					? (opts.localModel ?? { provider: "ollama", id: "qwen3.8:27b", baseUrl: "http://localhost:11434/v1" })
					: undefined,
		};
		ctx.aborted = 0;
		ctx.abort = () => {
			ctx.aborted += 1;
			opts.abort?.();
		};
		return { ctx, notices, statuses };
	}

	async function instantiate(
		argv: string[],
		model: any,
		branch: any[] = [],
		opts: {
			setModel?: (model: any) => boolean | Promise<boolean>;
			localModel?: any;
		} = {},
	) {
		const savedArgv = process.argv;
		process.argv = ["node", "pi", ...argv];
		const { ctx, notices, statuses } = sessionCtx(model, branch, { localModel: opts.localModel });
		const setModelCalls: any[] = [];
		const fake = createFakePi({
			setModel: async (next: any) => {
				setModelCalls.push(next);
				const result = opts.setModel ? await opts.setModel(next) : true;
				if (result !== false) ctx.model = next;
				return result !== false;
			},
		});
		try {
			qwenLocalOnly(fake.pi);
		} finally {
			process.argv = savedArgv;
		}
		return { fake, ctx, notices, statuses, setModelCalls };
	}

	const LOCAL = { provider: "ollama", id: "qwen3.8:27b", baseUrl: "http://localhost:11434/v1" };
	const OPENROUTER_QWEN = {
		provider: "openrouter",
		id: "qwen/qwen3.8:27b",
		baseUrl: "https://openrouter.ai/api/v1",
	};
	const DEEPSEEK = { provider: "deepseek", id: "deepseek-flash", baseUrl: "https://api.deepseek.com/v1" };

	test("direct CLI model choice for openrouter qwen is pinned before input and every run hook", async () => {
		const { fake, ctx, notices, statuses } = await instantiate(
			["--provider", "openrouter", "--model", "qwen3.8:27b"],
			OPENROUTER_QWEN,
		);
		await fake.emit("session_start", { reason: "startup" }, ctx);
		assert.equal(notices.length, 1);
		assert.match(notices[0].message, /openrouter/);
		assert.match(statuses.get(pin.STATUS_KEY) ?? "", /Qwen blocked/);
		const input = await fake.emit("input", { text: "hello", source: "user" }, ctx);
		assert.deepEqual(input[0], { action: "handled" });
		await fake.emit("before_agent_start", {}, ctx);
		assert.equal(ctx.aborted, 1);
		const decision = await fake.emit("cache_warming_decision", {}, ctx);
		assert.deepEqual(decision[0], { action: "stop" });
		await fake.emit("context", {}, ctx);
		assert.equal(ctx.aborted, 2);
		const calls = await withFetch(
			async () => {
				throw new Error("must not be called");
			},
			async (fetched) => {
				await fake.emit("before_provider_request", { payload: { model: "qwen3.8:27b" } }, ctx);
				return fetched;
			},
		);
		assert.equal(calls.length, 0);
		assert.equal(ctx.aborted, 3);
		// Non-Qwen request passes untouched.
		const other = await fake.emit("before_provider_request", { payload: { model: "deepseek-flash" } }, ctx);
		assert.equal(other[0], undefined);
	});

	test("a valid local ollama qwen selection is allowed when the model probe answers", async () => {
		const { env, queue } = envFor();
		const { fake, ctx, notices, statuses } = await instantiate(["--provider", "ollama", "--model", "qwen3.8:27b"], LOCAL);
		const run = await withEnv(env, () =>
			withFetch(
				async (url) => {
					assert.equal(url, "http://localhost:11434/api/tags");
					return response(200, { models: [{ name: "qwen3.8:27b" }] });
				},
				async (calls) => {
					await fake.emit("session_start", { reason: "startup" }, ctx);
					const input = await fake.emit("input", { text: "do it", source: "user" }, ctx);
					await fake.emit("before_agent_start", {}, ctx);
					const decision = await fake.emit("cache_warming_decision", {}, ctx);
					await fake.emit("context", {}, ctx);
					await fake.emit("before_provider_request", { payload: { model: "qwen3.8:27b" } }, ctx);
					return { input, decision, calls };
				},
			),
		);
		assert.deepEqual(run.input[0], { action: "continue" });
		assert.equal(run.decision[0], undefined);
		assert.equal(ctx.aborted, 0);
		assert.equal(notices.length, 0);
		assert.equal(statuses.get(pin.STATUS_KEY), undefined);
		assert.equal(existsSync(queue), false);
		assert.equal(run.calls.length, 1);
		assert.equal(run.calls[0].opts.redirect, "manual");
	});

	test("offline or missing local model on a qwen session defers the prompt visibly, zero external requests", async () => {
		for (const [stub, needle] of [
			[
				async () => {
					throw new Error("connect ECONNREFUSED");
				},
				/ECONNREFUSED/,
			],
			[async () => response(200, { models: [{ name: "other" }] }), /not installed/],
			[async () => response(302, {}), /redirected/],
		] as [FetchLike, RegExp][]) {
			const { env, queue } = envFor();
			const { fake, ctx, notices, statuses } = await instantiate(["--model", "qwen3.8:27b"], LOCAL);
			const run = await withEnv(env, () =>
				withFetch(stub, async (calls) => {
					await fake.emit("session_start", { reason: "startup" }, ctx);
					const input = await fake.emit("input", { text: "write the summary", source: "user" }, ctx);
					return { input, calls };
				}),
			);
			assert.deepEqual(run.input[0], { action: "handled" });
			assert.equal(run.calls.length, 1);
			assert.match(run.calls[0].url, /^http:\/\/localhost:11434\/api\/tags$/);
			assert.match(notices[0].message, /job deferred/);
			assert.match(notices[0].message, needle);
			assert.match(statuses.get(pin.STATUS_KEY) ?? "", /deferred/);
			const rows = queuedRows(queue);
			assert.equal(rows.length, 1);
			assert.equal(rows[0].kind, "model-request");
			assert.equal(rows[0].prompt, "write the summary");
			assert.equal(rows[0].cwd, "/tmp/project");
			assert.equal(rows[0].model, "qwen3.8:27b");
		}
	});

	test("model_select away from qwen ends the launch question; selecting qwen again re-arms it", async () => {
		const { fake, ctx, notices, statuses } = await instantiate(["--model", "qwen3.8:27b"], OPENROUTER_QWEN);
		await fake.emit("session_start", { reason: "startup" }, ctx);
		assert.match(notices[0].message, /qwen-local-only/);
		ctx.model = DEEPSEEK;
		await fake.emit("model_select", { model: DEEPSEEK, source: "set" }, ctx);
		assert.equal(statuses.get(pin.STATUS_KEY), undefined);
		const afterSwitch = (await fake.emit("input", { text: "hi", source: "user" }, ctx))[0];
		assert.deepEqual(afterSwitch, { action: "continue" });
		// Selecting qwen again while it resolves to openrouter blocks again.
		ctx.model = OPENROUTER_QWEN;
		await fake.emit("model_select", { model: OPENROUTER_QWEN, source: "set" }, ctx);
		// The model_select handler itself must report the block, not wait for the next input.
		assert.match(statuses.get(pin.STATUS_KEY) ?? "", /Qwen blocked/);
		assert.match(notices.at(-1)?.message ?? "", /qwen-local-only/);
		const blockedAgain = (await fake.emit("input", { text: "hi", source: "user" }, ctx))[0];
		assert.deepEqual(blockedAgain, { action: "handled" });
		// session_shutdown without reload forgets the deliberate selection.
		await fake.emit("session_shutdown", { reason: "quit" }, ctx);
		assert.equal(pin.deliberateSelections().has("session-1"), false);
	});

	test("a transcript model_change past the boundary proves a deliberate non-qwen selection", async () => {
		const branch: any[] = [];
		const { fake, ctx, notices } = await instantiate(["--model", "qwen3.8:27b"], OPENROUTER_QWEN, branch);
		await fake.emit("session_start", { reason: "startup" }, ctx);
		assert.equal(notices.length, 1);
		branch.push({ type: "model_change", provider: "deepseek", modelId: "deepseek-flash" });
		ctx.model = DEEPSEEK;
		const input = (await fake.emit("input", { text: "hi", source: "user" }, ctx))[0];
		assert.deepEqual(input, { action: "continue" });
		assert.equal(pin.deliberateSelections().has("session-1"), true);
	});

	test("reload keeps a deliberate selection recorded for the same session", async () => {
		pin.deliberateSelections().add("session-reload");
		const savedArgv = process.argv;
		process.argv = ["node", "pi", "--model", "qwen3.8:27b"];
		const { ctx } = sessionCtx(OPENROUTER_QWEN, [], { id: "session-reload" });
		const fake = createFakePi();
		try {
			qwenLocalOnly(fake.pi);
		} finally {
			process.argv = savedArgv;
		}
		ctx.model = DEEPSEEK;
		await fake.emit("session_start", { reason: "reload" }, ctx);
		const input = (await fake.emit("input", { text: "hi", source: "user" }, ctx))[0];
		assert.deepEqual(input, { action: "continue" });
		pin.deliberateSelections().delete("session-reload");
	});

	test("learner sandbox pins the session to local qwen and allows a valid proposal", async () => {
		const { env, queue } = envFor({ PI_SELF_LEARN: "1" });
		const run = await withEnv(env, () =>
			withFetch(
				async (url) => {
					assert.equal(url, "http://localhost:11434/api/tags");
					return response(200, { models: [{ name: "qwen3.8:27b" }] });
				},
				async (calls) => {
					const { fake, ctx, notices, statuses, setModelCalls } = await instantiate(
						[],
						DEEPSEEK,
						[],
						{ localModel: LOCAL },
					);
					await fake.emit("session_start", { reason: "startup" }, ctx);
					const input = await fake.emit("input", { text: "write a rule", source: "user" }, ctx);
					await fake.emit("before_agent_start", {}, ctx);
					await fake.emit("before_provider_request", { payload: { model: "qwen3.8:27b" } }, ctx);
					return { input, calls, notices, statuses, setModelCalls, ctx };
				},
			),
		);
		assert.equal(run.setModelCalls.length, 1);
		assert.equal(run.setModelCalls[0].provider, "ollama");
		assert.equal(run.setModelCalls[0].id, "qwen3.8:27b");
		assert.equal(run.ctx.model, LOCAL);
		assert.deepEqual(run.input[0], { action: "continue" });
		assert.equal(run.ctx.aborted, 0);
		assert.equal(run.notices.length, 0);
		assert.equal(run.statuses.get(pin.STATUS_KEY), undefined);
		assert.equal(existsSync(queue), false);
		assert.equal(run.calls.length, 1);
		assert.match(run.calls[0].url, /^http:\/\/localhost:11434\/api\/tags$/);

		// Proposal application stays host-side and gated: a valid proposal still merges, and the
		// learner sandbox's files are applied only by applySpaceProposal.
		const proposalRoot = join(tmp, "learner-proposal-root");
		mkdirSync(proposalRoot, { recursive: true });
		const proposal = join(tmp, "learner-proposal.md");
		writeFileSync(
			proposal,
			'## How this project works\n\n- tests are node --test\n\n## How this person reacts\n\n- no preamble\n',
		);
		const selfLearn: any = await import("../self-learn.ts");
		const applied = await selfLearn.applySpaceProposal({
			proposal,
			slug: "proj",
			now: 1_800_000_000_000,
			root: proposalRoot,
		});
		assert.equal(applied.outcome, "applied");
		const rules = readFileSync(join(proposalRoot, "proj", "space-rules.md"), "utf8");
		assert.match(rules, /tests are node --test \(learned 2027-01-15\)/);
	});

	test("learner offline route defers locally with a visible notice and zero external requests", async () => {
		const { env, queue } = envFor({ PI_SELF_LEARN: "1" });
		const run = await withEnv(env, () =>
			withFetch(
				async () => {
					throw new Error("connect ECONNREFUSED 127.0.0.1:11434");
				},
				async (calls) => {
					const { fake, ctx, notices, statuses, setModelCalls } = await instantiate(
						[],
						DEEPSEEK,
						[],
						{ localModel: LOCAL },
					);
					await fake.emit("session_start", { reason: "startup" }, ctx);
					const input = await fake.emit("input", { text: "propose a rule", source: "user" }, ctx);
					const statusAfterInput = statuses.get(pin.STATUS_KEY);
					await fake.emit("before_provider_request", { payload: { model: "deepseek-flash" } }, ctx);
					await fake.emit("before_provider_request", { payload: { model: "qwen3.8:27b" } }, ctx);
					return { input, calls, notices, statuses, setModelCalls, ctx, statusAfterInput };
				},
			),
		);
		assert.equal(run.setModelCalls.length, 1);
		assert.deepEqual(run.input[0], { action: "handled" });
		assert.equal(run.calls.length, 1);
		assert.match(run.calls[0].url, /^http:\/\/localhost:11434\/api\/tags$/);
		const warning = deferredWarning(run.notices);
		assert.equal(warning.level, "warning");
		assert.match(warning.message, /ECONNREFUSED/);
		assert.match(run.statusAfterInput ?? "", /deferred/);
		assert.match(run.statuses.get(pin.STATUS_KEY) ?? "", /blocked|deferred/);
		// A cloud payload is aborted even when the selected model is local qwen; Qwen payload is not.
		assert.equal(run.ctx.aborted, 1);
		const rows = queuedRows(queue);
		assert.equal(rows.length, 1);
		assert.equal(rows[0].kind, "model-request");
		assert.equal(rows[0].prompt, "propose a rule");
		assert.equal(rows[0].model, "qwen3.8:27b");
		assert.equal(rows[0].endpoint, "http://localhost:11434/v1");
		assert.match(rows[0].reason, /ECONNREFUSED/);
	});

	test("learner without a usable local qwen model defers and never calls a provider", async () => {
		for (const localModel of [null, { provider: "openrouter", id: "qwen3.8:27b", baseUrl: "https://openrouter.ai" }]) {
			const { env, queue } = envFor({ PI_SELF_LEARN: "1" });
			const run = await withEnv(env, () =>
				withFetch(
					async () => {
						throw new Error("must not be called");
					},
					async (calls) => {
						const { fake, ctx, notices, statuses, setModelCalls } = await instantiate([], DEEPSEEK, [], {
							localModel,
						});
						await fake.emit("session_start", { reason: "startup" }, ctx);
						const input = await fake.emit("input", { text: "learner task", source: "user" }, ctx);
						const statusAfterInput = statuses.get(pin.STATUS_KEY);
						await fake.emit("before_agent_start", {}, ctx);
						const decision = await fake.emit("cache_warming_decision", {}, ctx);
						await fake.emit("context", {}, ctx);
						await fake.emit("before_provider_request", { payload: { model: "deepseek-flash" } }, ctx);
						return { input, calls, notices, statuses, setModelCalls, ctx, decision, statusAfterInput };
					},
				),
			);
			assert.equal(run.setModelCalls.length, 0);
			assert.equal(run.calls.length, 0, "no fetch for an unusable local model");
			assert.deepEqual(run.input[0], { action: "handled" });
			const warning = deferredWarning(run.notices);
			assert.match(warning.message, /qwen3\.8:27b/);
			assert.match(run.statusAfterInput ?? "", /deferred/);
			assert.match(run.statuses.get(pin.STATUS_KEY) ?? "", /blocked|deferred/);
			assert.equal(run.ctx.aborted, 3);
			assert.deepEqual(run.decision[0], { action: "stop" });
			const rows = queuedRows(queue);
			assert.equal(rows.length, 1);
			assert.equal(rows[0].kind, "model-request");
			assert.equal(rows[0].prompt, "learner task");
			assert.equal(rows[0].endpoint, "http://localhost:11434");
		}
	});

	test("learner setModel failure or throw fails closed and defers locally", async () => {
		for (const setModel of [
			async () => false,
			async () => {
				throw new Error("No API key for ollama");
			},
		]) {
			const { env, queue } = envFor({ PI_SELF_LEARN: "1" });
			const run = await withEnv(env, () =>
				withFetch(
					async () => {
						throw new Error("must not be called");
					},
					async (calls) => {
						const { fake, ctx, notices } = await instantiate([], DEEPSEEK, [], { localModel: LOCAL, setModel });
						await fake.emit("session_start", { reason: "startup" }, ctx);
						const input = await fake.emit("input", { text: "still local", source: "user" }, ctx);
						return { input, calls, notices, ctx };
					},
				),
			);
			assert.equal(run.calls.length, 0);
			assert.deepEqual(run.input[0], { action: "handled" });
			deferredWarning(run.notices);
			const rows = queuedRows(queue);
			assert.equal(rows.length, 1);
			assert.equal(rows[0].prompt, "still local");
		}
	});

	test("learner model_select to a cloud model is re-pinned to local qwen", async () => {
		const { env } = envFor({ PI_SELF_LEARN: "1" });
		await withEnv(env, () =>
			withFetch(
				async () => {
					throw new Error("must not be called");
				},
				async (calls) => {
					const { fake, ctx, notices, statuses, setModelCalls } = await instantiate([], DEEPSEEK, [], {
						localModel: LOCAL,
					});
					await fake.emit("session_start", { reason: "startup" }, ctx);
					assert.equal(setModelCalls.length, 1);
					ctx.model = DEEPSEEK;
					await fake.emit("model_select", { model: DEEPSEEK, source: "set" }, ctx);
					assert.equal(setModelCalls.length, 2);
					assert.equal(ctx.model, LOCAL);
					assert.equal(notices.length, 0);
					assert.equal(statuses.get(pin.STATUS_KEY), undefined);
					assert.equal(calls.length, 0);
				},
			),
		);
	});

	test("learner without pi.setModel fails closed and defers the prompt", async () => {
		const { env, queue } = envFor({ PI_SELF_LEARN: "1" });
		const run = await withEnv(env, () =>
			withFetch(
				async () => {
					throw new Error("must not be called");
				},
				async (calls) => {
					const savedArgv = process.argv;
					process.argv = ["node", "pi"];
					const { ctx, notices, statuses } = sessionCtx(DEEPSEEK, [], { localModel: LOCAL });
					const fake = createFakePi();
					delete (fake.pi as any).setModel;
					try {
						qwenLocalOnly(fake.pi);
					} finally {
						process.argv = savedArgv;
					}
					await fake.emit("session_start", { reason: "startup" }, ctx);
					const input = await fake.emit("input", { text: "", source: "user" }, ctx);
					return { input, calls, notices, statuses };
				},
			),
		);
		assert.equal(run.calls.length, 0);
		assert.deepEqual(run.input[0], { action: "handled" });
		deferredWarning(run.notices);
		const rows = queuedRows(queue);
		assert.equal(rows.length, 1);
		assert.equal(rows[0].prompt, "");
	});

	test("session_shutdown with reason reload keeps a deliberate selection; any other reason forgets it", async () => {
		const { fake, ctx } = await instantiate([], DEEPSEEK);
		ctx.sessionManager.getSessionId = () => "session-shutdown-reload";
		pin.deliberateSelections().add("session-shutdown-reload");
		try {
			await fake.emit("session_shutdown", { reason: "reload" }, ctx);
			assert.equal(pin.deliberateSelections().has("session-shutdown-reload"), true);
			await fake.emit("session_shutdown", { reason: "quit" }, ctx);
			assert.equal(pin.deliberateSelections().has("session-shutdown-reload"), false);
		} finally {
			pin.deliberateSelections().delete("session-shutdown-reload");
		}
	});

	test("learner defer keeps a verified loopback baseUrl and falls back to the default for an empty one", async () => {
		const altBase = "http://127.0.0.1:11434/v1";
		for (const [model, expected] of [
			[{ provider: "ollama", id: "qwen3.8:27b", baseUrl: altBase }, altBase],
			[{ provider: "ollama", id: "qwen3.8:27b", baseUrl: "" }, pin.OLLAMA_DEFAULT_URL],
			[undefined, pin.OLLAMA_DEFAULT_URL],
		] as [any, string][]) {
			const { env, queue } = envFor({ PI_SELF_LEARN: "1", HTTP_PROXY: "http://proxy.example:8080" });
			await withEnv(env, () =>
				withFetch(
					async () => {
						throw new Error("must not be called");
					},
					async (calls) => {
						const { fake, ctx } = await instantiate([], model, [], { localModel: null });
						await fake.emit("session_start", { reason: "startup" }, ctx);
						const input = await fake.emit("input", { text: "proxied learner task", source: "user" }, ctx);
						assert.deepEqual(input[0], { action: "handled" });
						assert.equal(calls.length, 0);
						return { calls };
					},
				),
			);
			const rows = queuedRows(queue);
			assert.equal(rows.length, 1);
			assert.equal(rows[0].endpoint, expected, `model ${JSON.stringify(model)} must queue ${expected}`);
		}
	});

	test("learner defer queues an empty cwd when the context has no cwd string", async () => {
		for (const cwd of [undefined, 42]) {
			const { env, queue } = envFor({ PI_SELF_LEARN: "1" });
			await withEnv(env, () =>
				withFetch(
					async () => {
						throw new Error("must not be called");
					},
					async (calls) => {
						const { fake, ctx } = await instantiate([], DEEPSEEK, [], { localModel: null });
						(ctx as any).cwd = cwd;
						await fake.emit("session_start", { reason: "startup" }, ctx);
						const input = await fake.emit("input", { text: "learner task", source: "user" }, ctx);
						assert.deepEqual(input[0], { action: "handled" });
						assert.equal(calls.length, 0);
						return { calls };
					},
				),
			);
			const rows = queuedRows(queue);
			assert.equal(rows.length, 1);
			assert.equal(rows[0].cwd, "");
		}
	});

	test("learner never invokes a pi.setModel that is not a function", async () => {
		const { env } = envFor({ PI_SELF_LEARN: "1" });
		const run = await withEnv(env, () =>
			withFetch(
				async () => {
					throw new Error("must not be called");
				},
				async () => {
					const savedArgv = process.argv;
					process.argv = ["node", "pi"];
					const { ctx } = sessionCtx(DEEPSEEK, [], { localModel: LOCAL });
					const fake = createFakePi();
					let reads = 0;
					const invoked: any[] = [];
					Object.defineProperty(fake.pi, "setModel", {
						configurable: true,
						get() {
							reads += 1;
							// A host accessor: the first probe looks like a function, a later read does not.
							return reads === 1 ? (model: any) => invoked.push(model) : undefined;
						},
					});
					try {
						qwenLocalOnly(fake.pi);
					} finally {
						process.argv = savedArgv;
					}
					await fake.emit("session_start", { reason: "startup" }, ctx);
					return { invoked, reads };
				},
			),
		);
		assert.equal(run.invoked.length, 0, "a non-function setModel must never be invoked");
		assert.equal(run.reads, 2, "the guard probes setModel before the call site reads it");
	});

	test("blocked hooks tolerate a missing context or a non-function abort", async () => {
		const { fake, ctx } = await instantiate(["--model", "qwen3.8:27b"], OPENROUTER_QWEN);
		await fake.emit("session_start", { reason: "startup" }, ctx);
		await fake.emit("context", {}, undefined);
		const noAbort = createFakeCtx().ctx;
		noAbort.model = OPENROUTER_QWEN;
		noAbort.sessionManager = { getSessionId: () => "s-no-abort", getBranch: () => [] };
		noAbort.modelRegistry = { getError: () => undefined };
		delete noAbort.abort;
		await fake.emit("context", {}, noAbort);
		noAbort.abort = "not a function";
		await fake.emit("context", {}, noAbort);
	});

	test("probeLocalModel reports ok, blocked, redirect, HTTP error, missing model and offline", async () => {
		assert.deepEqual(await pin.probeLocalModel("https://openrouter.ai", "qwen3.8:27b", { fetchImpl: async () => {
			throw new Error("must not be called");
		}, env: {} }), {
			ok: false,
			reason: "endpoint https://openrouter.ai is not a verified loopback (localhost/127.0.0.1/::1) address with no userinfo",
		});
		assert.deepEqual(
			await pin.probeLocalModel("http://localhost:11434/v1", "qwen3.8:27b", {
				fetchImpl: async () => response(200, { models: [{ name: "qwen3.8:27b" }] }),
				env: {},
			}),
			{ ok: true },
		);
		assert.match(
			(await pin.probeLocalModel("http://localhost:11434", "qwen3.8:27b", {
				fetchImpl: async () => response(200, { models: [{ name: 3 }, {}] }),
				env: {},
			})).reason ?? "",
			/not installed/,
		);
		assert.match(
			(await pin.probeLocalModel("http://localhost:11434", "qwen3.8:27b", {
				fetchImpl: async () => response(302, {}),
				env: {},
			})).reason ?? "",
			/redirected/,
		);
		assert.match(
			(await pin.probeLocalModel("http://localhost:11434", "qwen3.8:27b", {
				fetchImpl: async () => response(500, {}),
				env: {},
			})).reason ?? "",
			/HTTP 500/,
		);
		assert.match(
			(await pin.probeLocalModel("http://localhost:11434", "qwen3.8:27b", {
				fetchImpl: async () => {
					throw "offline string";
				},
				env: {},
			})).reason ?? "",
			/offline string/,
		);
		assert.match(
			(await pin.probeLocalModel("http://localhost:11434", "qwen3.8:27b", {
				fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
				env: {},
			})).reason ?? "",
			/not installed/,
		);
	});
});
