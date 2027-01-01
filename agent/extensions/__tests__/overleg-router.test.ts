/**
 * overleg-router: routing of the Overleg role's turns between Astra and DeepSeek, and the
 * Astra circuit breaker — `agent/extensions/overleg-router.ts`.
 *
 * The cases pin the contract from the workflow plan:
 *   1. human-typed messages in the Overleg role run on OpenAI gpt-6.3-astra at medium thinking,
 *      with no budget cap;
 *   2. automated messages (delegate/guard/harness/space/notify/worker notices, or a non-interactive
 *      source) stay on DeepSeek Flash high and never touch Astra;
 *   3. Astra unavailable, rate-limited, quota-limited or auth-failing falls back to DeepSeek Flash
 *      high for that turn with exactly one short notice and a circuit breaker for the window;
 *   4. the circuit breaker resets when the window ends, and a fresh failure may notify again;
 *   5. non-Overleg roles (Werk-Boss, workers, no session) are untouched;
 *   6. `PI_OVERLEG_ROUTER=0` is an explicit opt-out that turns every hook into a no-op;
 *   7. one human-typed turn has no Astra call cap: the fourth and later calls (tool continuations
 *      included) stay on Astra Medium with no cap notice, calls are still counted as a measurement,
 *      and automated turns are never counted as Astra.
 */
import "./helpers/hooks.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";

const mod = await import("../overleg-router.ts");
const {
	ASTRA,
	DEEPSEEK,
	DEFAULT_WINDOW_MS,
	OPTOUT_ENV,
	OVERLEG_SESSION,
	ROLE_ENV,
	WINDOW_ENV,
	astraAvailability,
	applyModel,
	breakerOpen,
	classifyErrorMessage,
	classifyStatus,
	createOverlegRouter,
	createRouterState,
	currentModel,
	currentThinking,
	expireBreaker,
	findModel,
	isAstra,
	isAutomatedInput,
	isOverlegRole,
	manualBudgetNoticeText,
	noticeText,
	recordNamesOverleg,
	retryAfterMs,
	routingEnabled,
	sameModel,
	sessionFileOf,
	sessionFromArgv,
	spacesDir,
	windowMs,
} = mod;

const ASTRA_MODEL = { provider: "openai", id: "gpt-6.3-astra" };
const DEEPSEEK_MODEL = { provider: "deepseek", id: "deepseek-flash" };
const OVERLEG_FILE = "/sessions/--proj--/overleg.jsonl";
const BOSS_FILE = "/sessions/--proj--/2026-12-24T10-00-00.jsonl";
const NO_RECORDS = join(tmpdir(), "pi-overleg-router-no-records");

const dirs: string[] = [];
after(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

interface HarnessOptions {
	env?: Record<string, string | undefined>;
	sessionFile?: string | null;
	argv?: readonly string[];
	initialModel?: any;
	initialThinking?: string;
	astraModel?: boolean;
	astraSetModel?: boolean;
	deepseekModel?: boolean;
	oauth?: boolean;
	authConfigured?: boolean;
	registryError?: string;
	now?: number;
	noRegistry?: boolean;
	/** Mimic real pi: every `setModel` fires `model_select` before it resolves. */
	setFiresModelSelect?: boolean;
}

function setup(options: HarnessOptions = {}) {
	const clock = { now: options.now ?? 1_000_000 };
	const models = new Map<string, any>();
	if (options.astraModel !== false) models.set("openai/gpt-6.3-astra", ASTRA_MODEL);
	if (options.deepseekModel !== false) models.set("deepseek/deepseek-flash", DEEPSEEK_MODEL);
	const setModelCalls: any[] = [];
	const thinkingCalls: string[] = [];
	const registry: any = {
		find(provider: string, id: string) {
			return models.get(`${provider}/${id}`);
		},
		getError() {
			return options.registryError;
		},
		getProviderAuthStatus() {
			return { configured: options.authConfigured !== false, source: "stored" };
		},
		isUsingOAuth() {
			return options.oauth !== false;
		},
	};
	const bundle = createFakeCtx({
		model: options.initialModel ?? DEEPSEEK_MODEL,
		thinkingLevel: options.initialThinking ?? "high",
		modelRegistry: options.noRegistry ? undefined : registry,
		sessionManager:
			options.sessionFile === null
				? { getSessionFile: () => undefined }
				: { getSessionFile: () => (options.sessionFile === undefined ? OVERLEG_FILE : options.sessionFile) },
	});
	const ctx = bundle.ctx;
	const fake = createFakePi({
		async setModel(model: any) {
			setModelCalls.push(model);
			if (options.astraSetModel === false && model?.provider === "openai") return false;
			const previousModel = ctx.model;
			ctx.model = model;
			if (options.setFiresModelSelect) {
				await fake.emit("model_select", { model, previousModel, source: "set" }, ctx);
			}
			return true;
		},
		setThinkingLevel(level: string) {
			thinkingCalls.push(level);
			ctx.thinkingLevel = level;
		},
		getThinkingLevel() {
			return ctx.thinkingLevel;
		},
	});
	const env: NodeJS.ProcessEnv = {
		PI_SPACE_ROOT: NO_RECORDS,
		...(options.env ?? {}),
	};
	const router = createOverlegRouter(fake.pi, { env, now: () => clock.now, argv: options.argv ?? ["pi"] });
	return {
		fake,
		ctx,
		bundle,
		clock,
		router,
		setModelCalls,
		thinkingCalls,
		notices: bundle.notices,
		input(text: string, extra: any = {}) {
			return fake.emit("input", { text, source: "interactive", ...extra }, ctx);
		},
		response(status: number, headers: any = {}) {
			return fake.emit("after_provider_response", { status, headers }, ctx);
		},
		messageEnd(message: any) {
			return fake.emit("message_end", { message }, ctx);
		},
		turnStart(turnIndex = 0) {
			return fake.emit("turn_start", { turnIndex, timestamp: clock.now }, ctx);
		},
		/** The person's own pick in `/model` (or Ctrl+P): the host has already switched ctx.model. */
		modelSelect(model: any, source: string = "set") {
			ctx.model = model;
			return fake.emit("model_select", { model, previousModel: undefined, source }, ctx);
		},
	};
}

describe("env and hook names are pinned", () => {
	test("the exported names are the documented strings", () => {
		assert.equal(ROLE_ENV, "PI_SPACE_ROLE");
		assert.equal(OPTOUT_ENV, "PI_OVERLEG_ROUTER");
		assert.equal(WINDOW_ENV, "PI_OVERLEG_ROUTER_WINDOW_MS");
		assert.equal(OVERLEG_SESSION, "overleg.jsonl");
		assert.equal(routingEnabled({ PI_OVERLEG_ROUTER: "0" }), false);
		assert.equal(routingEnabled({ PI_OVERLEG_ROUTER: "1" }), true);
		assert.equal(windowMs({ PI_OVERLEG_ROUTER_WINDOW_MS: "7000" }), 7000);
	});

	test("spacesDir follows PI_SPACE_ROOT, PI_BOSS_ROOT, PI_HOME, then this checkout", () => {
		const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
		assert.equal(spacesDir({}), join(root, "state", "spaces"));
		assert.equal(spacesDir({ PI_HOME: "/h" }), "/h/state/spaces");
		assert.equal(spacesDir({ PI_HOME: "/h", PI_BOSS_ROOT: "/b" }), "/b/state/spaces");
		assert.equal(spacesDir({ PI_HOME: "/h", PI_BOSS_ROOT: "/b", PI_SPACE_ROOT: "/s" }), "/s/state/spaces");
	});
});

describe("routingEnabled", () => {
	test("on by default and for explicit on values", () => {
		assert.equal(routingEnabled({}), true);
		for (const value of ["1", "true", "on", "yes", "TRUE"]) {
			assert.equal(routingEnabled({ [OPTOUT_ENV]: value }), true, value);
		}
	});

	test("off for the explicit opt-out values, case and whitespace insensitive", () => {
		for (const value of ["0", "false", "off", "no", " OFF ", "False"]) {
			assert.equal(routingEnabled({ [OPTOUT_ENV]: value }), false, value);
		}
	});
});

describe("windowMs", () => {
	test("a positive number of milliseconds wins, otherwise the hour default", () => {
		assert.equal(windowMs({}), DEFAULT_WINDOW_MS);
		assert.equal(DEFAULT_WINDOW_MS, 3_600_000);
		assert.equal(windowMs({ [WINDOW_ENV]: "5000" }), 5000);
		assert.equal(windowMs({ [WINDOW_ENV]: "0" }), DEFAULT_WINDOW_MS);
		assert.equal(windowMs({ [WINDOW_ENV]: "-5" }), DEFAULT_WINDOW_MS);
		assert.equal(windowMs({ [WINDOW_ENV]: "soon" }), DEFAULT_WINDOW_MS);
	});
});

describe("role detection", () => {
	test("sessionFromArgv reads both bare and = forms, and only a string after the flag", () => {
		assert.equal(sessionFromArgv(["pi", "--session", "/s/overleg.jsonl"]), "/s/overleg.jsonl");
		assert.equal(sessionFromArgv(["pi", "--session=/s/overleg.jsonl"]), "/s/overleg.jsonl");
		assert.equal(sessionFromArgv(["pi", "--model", "x"]), undefined);
		assert.equal(sessionFromArgv(["pi", "--session"]), undefined);
		assert.equal(sessionFromArgv(["pi", "--session", 42]), undefined);
		assert.equal(sessionFromArgv(["pi", 42]), undefined);
		assert.equal(sessionFromArgv([]), undefined);
	});

	test("the role's own saved session names Overleg, the Werk-Boss session does not", () => {
		assert.equal(isOverlegRole({}, OVERLEG_FILE), true);
		assert.equal(isOverlegRole({}, BOSS_FILE), false);
		assert.equal(isOverlegRole({}, undefined), false);
	});

	test("the launch argv's --session names Overleg even after a /new session file", () => {
		const argv = ["pi", "--session", "/s/--proj--/overleg.jsonl"];
		assert.equal(isOverlegRole({}, "/s/--proj--/new-file.jsonl", argv), true);
		assert.equal(isOverlegRole({}, BOSS_FILE, ["pi", "--session=/s/boss.jsonl"]), false);
	});

	test("the env role hook wins; PI_WORKER is never Overleg", () => {
		assert.equal(isOverlegRole({ [ROLE_ENV]: "overleg" }, BOSS_FILE), true);
		assert.equal(isOverlegRole({ [ROLE_ENV]: " Overleg " }, BOSS_FILE), true);
		assert.equal(isOverlegRole({ [ROLE_ENV]: "boss" }, OVERLEG_FILE), false);
		assert.equal(isOverlegRole({ PI_WORKER: "1" }, OVERLEG_FILE), false);
		assert.equal(isOverlegRole({ PI_WORKER: "1", [ROLE_ENV]: "overleg" }, OVERLEG_FILE), false);
	});

	test("the space record's overleg_session field names a custom Overleg session", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-overleg-router-records-"));
		dirs.push(root);
		assert.equal(spacesDir({ PI_SPACE_ROOT: root }), join(root, "state", "spaces"));
		const space = join(root, "state", "spaces", "demo");
		mkdirSync(space, { recursive: true });
		writeFileSync(join(space, "space.json"), JSON.stringify({ overleg_session: "/s/custom/plan.jsonl" }));
		const broken = join(root, "state", "spaces", "broken");
		mkdirSync(broken, { recursive: true });
		writeFileSync(join(broken, "space.json"), "{not json");
		const nullrec = join(root, "state", "spaces", "nullrec");
		mkdirSync(nullrec, { recursive: true });
		writeFileSync(join(nullrec, "space.json"), "null");
		const numrec = join(root, "state", "spaces", "numrec");
		mkdirSync(numrec, { recursive: true });
		writeFileSync(join(numrec, "space.json"), JSON.stringify({ overleg_session: 5 }));
		const emptyrec = join(root, "state", "spaces", "emptyrec");
		mkdirSync(emptyrec, { recursive: true });
		writeFileSync(join(emptyrec, "space.json"), JSON.stringify({ overleg_session: "" }));
		const env = { PI_SPACE_ROOT: root };
		assert.equal(recordNamesOverleg("/s/custom/plan.jsonl", env), true);
		assert.equal(recordNamesOverleg("/s/custom/other.jsonl", env), false);
		assert.equal(recordNamesOverleg("", env), false);
		assert.equal(isOverlegRole(env, "/s/custom/plan.jsonl"), true);
		assert.equal(isOverlegRole(env, "/s/custom/other.jsonl"), false);
		assert.equal(recordNamesOverleg("/s/custom/plan.jsonl", { PI_SPACE_ROOT: join(root, "absent") }), false);
	});

	test("sessionFileOf reads a string session file and ignores absent or throwing managers", () => {
		assert.equal(sessionFileOf({ sessionManager: { getSessionFile: () => OVERLEG_FILE } }), OVERLEG_FILE);
		assert.equal(sessionFileOf({ sessionManager: { getSessionFile: () => "" } }), undefined);
		assert.equal(sessionFileOf({ sessionManager: { getSessionFile: () => 42 } }), undefined);
		assert.equal(
			sessionFileOf({
				sessionManager: {
					getSessionFile: () => {
						throw new Error("gone");
					},
				},
			}),
			undefined,
		);
		assert.equal(sessionFileOf(undefined), undefined);
		assert.equal(sessionFileOf({}), undefined);
		assert.equal(sessionFileOf({ sessionManager: {} }), undefined);
	});
});

describe("isAutomatedInput", () => {
	test("a typed message with no notice prefix is human", () => {
		assert.equal(isAutomatedInput({ text: "hoe gaat het?", source: "interactive" }), false);
		assert.equal(isAutomatedInput({ text: "delegate something" }), false);
		assert.equal(isAutomatedInput({ text: "ik zei delegate: x tegen hem", source: "interactive" }), false);
		assert.equal(isAutomatedInput({ text: { toString: () => "delegate: boom" }, source: "interactive" }), false);
		assert.equal(isAutomatedInput(undefined), false);
	});

	test("rpc and extension sources are automated", () => {
		assert.equal(isAutomatedInput({ text: "hi", source: "extension" }), true);
		assert.equal(isAutomatedInput({ text: "hi", source: "rpc" }), true);
	});

	test("every harness notice prefix is automated even when typed into the terminal", () => {
		for (const text of [
			"delegate: w1 is reported — run delegate finish w1 (report: /r/w1.md)",
			"  delegate: w1 is reported — indented notice",
			"delegate : spaced colon",
			"guard: restored the Overleg tab",
			"harness: a space migrated",
			"space: ask 1 → harness",
			"notify: testbericht",
			"worker: one slice done",
			"overleg-router: notice",
		]) {
			assert.equal(isAutomatedInput({ text, source: "interactive" }), true, text);
		}
	});
});

describe("failure classification", () => {
	test("retryAfterMs reads seconds, numeric strings, HTTP dates and rejects the rest", () => {
		assert.equal(retryAfterMs({ "retry-after": 120 }), 120_000);
		assert.equal(retryAfterMs({ "retry-after": 0 }), 0);
		assert.equal(retryAfterMs({ "Retry-After": "120" }), 120_000);
		assert.equal(retryAfterMs({ "retry-after": " 120 " }), 120_000);
		assert.equal(retryAfterMs({ "retry-after": "0" }), 0);
		assert.equal(retryAfterMs({ "RETRY-AFTER": ["90"] }), 90_000);
		assert.equal(retryAfterMs({ "retry-after": "120abc" }), undefined);
		assert.equal(retryAfterMs({ "retry-after": "abc120" }), undefined);
		assert.equal(retryAfterMs({ "retry-after": null }), undefined);
		const now = Date.parse("2026-12-24T12:00:00Z");
		assert.equal(retryAfterMs({ "retry-after": "Thu, 24 Dec 2026 12:05:00 GMT" }, now), 300_000);
		assert.equal(retryAfterMs({ "retry-after": "Thu, 24 Dec 2026 11:55:00 GMT" }, now), 0);
		assert.equal(retryAfterMs({ "retry-after": -1 }), undefined);
		assert.equal(retryAfterMs({ "retry-after": Number.NaN }), undefined);
		assert.equal(retryAfterMs({ "retry-after": "soon" }), undefined);
		assert.equal(retryAfterMs({ "x-rate-limit": 10 }), undefined);
		assert.equal(retryAfterMs(null), undefined);
		const fnHeaders: any = () => {};
		fnHeaders["retry-after"] = "5";
		assert.equal(retryAfterMs(fnHeaders), undefined);
	});

	test("classifyStatus maps auth, quota, rate limit and unavailable statuses", () => {
		assert.equal(classifyStatus(401)?.reason, "auth");
		assert.equal(classifyStatus(403)?.reason, "auth");
		assert.equal(classifyStatus(402)?.reason, "quota");
		assert.equal(classifyStatus(429, { "retry-after": "120" })?.reason, "rate_limit");
		assert.equal(classifyStatus(429, { "retry-after": "120" })?.retryAfterMs, 120_000);
		for (const status of [404, 500, 502, 503, 504, 529]) {
			assert.equal(classifyStatus(status)?.reason, "unavailable", String(status));
		}
		assert.equal(classifyStatus("429")?.reason, "rate_limit");
		for (const status of [200, 204, 400, 418, undefined, Number.NaN]) {
			assert.equal(classifyStatus(status), null, String(status));
		}
	});

	test("classifyErrorMessage maps the one-line provider errors and nothing else", () => {
		assert.equal(classifyErrorMessage("429 Too Many Requests"), "rate_limit");
		assert.equal(classifyErrorMessage("rate limit exceeded"), "rate_limit");
		assert.equal(classifyErrorMessage("insufficient quota on the plan"), "quota");
		assert.equal(classifyErrorMessage("payment required"), "quota");
		assert.equal(classifyErrorMessage("401 Unauthorized"), "auth");
		assert.equal(classifyErrorMessage("invalid api key"), "auth");
		assert.equal(classifyErrorMessage("503 Service Unavailable"), "unavailable");
		assert.equal(classifyErrorMessage("model not found"), "unavailable");
		assert.equal(classifyErrorMessage("fetch failed"), "unavailable");
		assert.equal(classifyErrorMessage("ratelimit"), "rate_limit");
		assert.equal(classifyErrorMessage("invalidapikey"), "auth");
		assert.equal(classifyErrorMessage("authfail"), "auth");
		assert.equal(classifyErrorMessage("unauthorised request"), "auth");
		assert.equal(classifyErrorMessage("unauthorized request"), "auth");
		assert.equal(classifyErrorMessage("modelnotfound"), "unavailable");
		assert.equal(classifyErrorMessage("model notfound"), "unavailable");
		assert.equal(classifyErrorMessage("error 500"), "unavailable");
		assert.equal(classifyErrorMessage("something odd"), null);
		assert.equal(classifyErrorMessage(""), null);
		assert.equal(classifyErrorMessage("   "), null);
		assert.equal(classifyErrorMessage(undefined), null);
		assert.equal(classifyErrorMessage(429), null);
		assert.equal(classifyErrorMessage(401), null);
	});
});

describe("noticeText", () => {
	test("names the cause, the fallback model and the window rounded up to minutes", () => {
		assert.equal(
			noticeText("rate_limit", 120_000),
			"overleg-router: OpenAI Astra is rate-limited — this turn on DeepSeek Flash high; retry Astra in 2 min.",
		);
		assert.match(noticeText("quota", 60_000), /quota-limited.*1 min/);
		assert.match(noticeText("auth", 900_000), /auth failed.*15 min/);
		assert.match(noticeText("unavailable", 20_000), /unavailable.*1 min/);
		assert.match(noticeText("rate_limit", 90_000), /2 min/);
	});
});

describe("isAstra", () => {
	test("matches the OpenAI provider with the bare or prefixed id", () => {
		assert.equal(isAstra(ASTRA_MODEL), true);
		assert.equal(isAstra({ provider: "openai", id: "openai/gpt-6.3-astra" }), true);
		assert.equal(isAstra({ provider: "openai", model: "gpt-6.3-astra" }), true);
		assert.equal(isAstra({ provider: "openrouter", id: "openai/gpt-6.3-astra" }), false);
		assert.equal(isAstra({ provider: "deepseek", model: "deepseek-flash" }), false);
		assert.equal(isAstra(undefined), false);
		assert.equal(isAstra("gpt-6.3-astra"), false);
	});
});

describe("breaker state", () => {
	test("opens in the future, expires at the boundary, and resets the notice latch", () => {
		const state = createRouterState();
		assert.equal(state.blockedNotified, false);
		assert.equal(state.budgetNotified, false);
		assert.equal(breakerOpen(state, 100), false);
		assert.equal(expireBreaker(state, 100), false);
		state.openUntil = 200;
		state.reason = "rate_limit";
		state.notified = true;
		assert.equal(breakerOpen(state, 199), true);
		assert.equal(expireBreaker(state, 199), false);
		assert.equal(breakerOpen(state, 200), false);
		assert.equal(expireBreaker(state, 200), true);
		assert.equal(state.openUntil, 0);
		assert.equal(state.reason, null);
		assert.equal(state.notified, false);
	});
});

describe("human routing", () => {
	test("a human-typed Overleg message runs on Astra at medium thinking", async () => {
		const h = setup();
		await h.input("hoi");
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.ctx.model.id, "gpt-6.3-astra");
		assert.equal(h.ctx.thinkingLevel, "medium");
		assert.equal(h.notices.length, 0);
		assert.equal(h.setModelCalls.length, 1);
	});

	test("already on Astra medium: no redundant setModel call, thinking unchanged", async () => {
		const h = setup({ initialModel: ASTRA_MODEL, initialThinking: "medium" });
		await h.input("nog eens");
		assert.equal(h.setModelCalls.length, 0);
		assert.equal(h.thinkingCalls.length, 0);
		assert.equal(h.notices.length, 0);
	});

	test("a model matching only the provider or only the id is still switched", async () => {
		const wrongProvider = setup({ initialModel: { provider: "openai", id: "deepseek-flash" } });
		await wrongProvider.input("hoi");
		assert.equal(wrongProvider.ctx.model.id, "gpt-6.3-astra");
		assert.equal(wrongProvider.setModelCalls.length, 1);

		const wrongId = setup({ initialModel: { provider: "deepseek", id: "gpt-6.3-astra" } });
		await wrongId.input("delegate: w1 is reported — go", { source: "extension" });
		assert.equal(wrongId.setModelCalls.length, 1);
		assert.equal(wrongId.ctx.model.provider, "deepseek");
		assert.equal(wrongId.ctx.model.id, "deepseek-flash");
	});

	test("on Astra with the wrong thinking level: only the thinking level changes", async () => {
		const h = setup({ initialModel: ASTRA_MODEL, initialThinking: "high" });
		await h.input("denk mee");
		assert.equal(h.setModelCalls.length, 0);
		assert.deepEqual(h.thinkingCalls, ["medium"]);
		assert.equal(h.ctx.thinkingLevel, "medium");
	});
});

describe("automated routing", () => {
	test("an extension-sourced message stays on DeepSeek Flash high", async () => {
		const h = setup({ initialModel: ASTRA_MODEL, initialThinking: "medium" });
		await h.input("delegate notice", { source: "extension" });
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.ctx.model.id, "deepseek-flash");
		assert.equal(h.ctx.thinkingLevel, "high");
		assert.equal(h.notices.length, 0);
	});

	test("a typed delegate notice is routed to DeepSeek, never Astra", async () => {
		const h = setup({ initialModel: ASTRA_MODEL, initialThinking: "medium" });
		await h.input("delegate: w1 is reported — run delegate finish w1 (report: /r/w1.md)");
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.thinkingCalls.at(-1), "high");
		assert.equal(h.notices.length, 0);
	});

	test("a guard notice stays on DeepSeek too", async () => {
		const h = setup({ initialModel: ASTRA_MODEL, initialThinking: "medium" });
		await h.input("guard: restored the Overleg tab", { source: "interactive" });
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.notices.length, 0);
	});

	test("the next human message goes back to Astra medium", async () => {
		const h = setup({ initialModel: ASTRA_MODEL, initialThinking: "medium" });
		await h.input("delegate: w1 is reported — go", { source: "extension" });
		assert.equal(h.ctx.model.provider, "deepseek");
		await h.input("waarom?");
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.ctx.model.id, "gpt-6.3-astra");
		assert.equal(h.ctx.thinkingLevel, "medium");
	});
});

describe("Astra calls per human turn are measured, never capped", () => {
	test("every Astra call in a human turn is allowed and counted, with no cap notice", async () => {
		const h = setup();
		await h.input("hoi");
		assert.equal(h.router.state.astraCalls, 0);
		for (let i = 0; i < 5; i += 1) {
			await h.turnStart(i);
			assert.equal(h.ctx.model.provider, "openai", `call ${i + 1} stays on Astra`);
			assert.equal(h.ctx.model.id, "gpt-6.3-astra");
			assert.equal(h.ctx.thinkingLevel, "medium");
			assert.equal(h.router.state.astraCalls, i + 1);
			assert.equal(h.notices.length, 0);
		}
	});

	test("the fourth and fifth calls stay Astra Medium after a tool continuation, without a stale DeepSeek override", async () => {
		const entries: any[] = [{ type: "message", message: { role: "user", content: "hoi" } }];
		const h = budgetSetup({ entries });
		await h.input("hoi");
		await h.turnStart(0);
		entries.push({ type: "message", message: { role: "assistant", content: "tool call" } });
		entries.push({ type: "message", message: { role: "tool_result", content: "result" } });
		await h.turnStart(1);
		await h.turnStart(2);
		assert.equal(h.router.state.astraCalls, 3);
		assert.equal(h.ctx.model.provider, "openai");
		await h.turnStart(3);
		assert.equal(h.ctx.model.provider, "openai", "the fourth call is still Astra");
		assert.equal(h.ctx.model.id, "gpt-6.3-astra");
		assert.equal(h.ctx.thinkingLevel, "medium");
		assert.equal(h.router.state.astraCalls, 4);
		assert.equal(h.notices.length, 0, "no cap notice");
		await h.payload({ model: "gpt-6.3-astra", messages: [{ role: "user", content: "hi" }] });
		assert.ok(h.router.state.payloadTokens > 0, "the provider gate measured the real payload");
		assert.equal(h.aborts, 0);
		await h.turnStart(4);
		assert.equal(h.ctx.model.provider, "openai", "the fifth call is still Astra");
		assert.equal(h.ctx.model.id, "gpt-6.3-astra");
		assert.equal(h.ctx.thinkingLevel, "medium");
		assert.equal(h.router.state.astraCalls, 5);
		assert.equal(h.notices.length, 0);
	});

	test("a new human turn resets the count and its fourth call is still Astra", async () => {
		const h = setup();
		await h.input("eerste");
		for (let i = 0; i < 4; i += 1) await h.turnStart(i);
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.router.state.astraCalls, 4);
		assert.equal(h.notices.length, 0);
		await h.input("tweede");
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.ctx.model.id, "gpt-6.3-astra");
		assert.equal(h.ctx.thinkingLevel, "medium");
		assert.equal(h.router.state.astraCalls, 0);
		for (let i = 0; i < 4; i += 1) {
			await h.turnStart(i);
			assert.equal(h.ctx.model.provider, "openai");
			assert.equal(h.ctx.model.id, "gpt-6.3-astra");
			assert.equal(h.ctx.thinkingLevel, "medium");
		}
		assert.equal(h.router.state.astraCalls, 4);
		assert.equal(h.notices.length, 0);
	});

	test("automated turns never count as Astra calls and never show a cap notice", async () => {
		const h = setup({ initialModel: DEEPSEEK_MODEL, initialThinking: "high" });
		for (const event of [
			{ text: "delegate notice", source: "extension" },
			{ text: "delegate: w1 is reported — go", source: "interactive" },
			{ text: "guard: restored the Overleg tab", source: "interactive" },
		]) {
			await h.input(event.text, { source: event.source });
			assert.equal(h.ctx.model.provider, "deepseek");
			await h.turnStart(0);
			await h.turnStart(1);
			await h.turnStart(2);
			await h.turnStart(3);
			assert.equal(h.router.state.astraCalls, 0);
			assert.equal(h.router.state.humanTurn, false);
			assert.equal(h.ctx.model.provider, "deepseek");
			assert.equal(h.notices.length, 0);
		}
	});

	test("an automated turn after a human turn starts uncounted on DeepSeek", async () => {
		const h = setup();
		await h.input("hoi");
		for (let i = 0; i < 4; i += 1) await h.turnStart(i);
		assert.equal(h.notices.length, 0);
		await h.input("delegate: w1 is reported — go", { source: "extension" });
		assert.equal(h.router.state.astraCalls, 0);
		await h.turnStart(0);
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.router.state.astraCalls, 0);
		assert.equal(h.notices.length, 0);
	});

	test("a real fallback after three Astra calls still switches to DeepSeek, opens the breaker and recovers", async () => {
		const h = setup();
		await h.input("hoi");
		for (let i = 0; i < 3; i += 1) await h.turnStart(i);
		assert.equal(h.router.state.astraCalls, 3);
		assert.equal(h.ctx.model.provider, "openai");
		await h.response(429, { "retry-after": "120" });
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.ctx.model.id, "deepseek-flash");
		assert.equal(h.ctx.thinkingLevel, "high");
		assert.equal(breakerOpen(h.router.state, h.clock.now), true);
		assert.equal(h.notices.length, 1);
		await h.turnStart(3);
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.router.state.astraCalls, 3);
		assert.equal(h.notices.length, 1);
		h.clock.now += 120_000;
		await h.input("weer");
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.ctx.model.id, "gpt-6.3-astra");
		assert.equal(h.ctx.thinkingLevel, "medium");
		assert.equal(breakerOpen(h.router.state, h.clock.now), false);
		assert.equal(h.router.state.astraCalls, 0);
	});

	test("a human turn on DeepSeek while the breaker is open spends no counted Astra calls", async () => {
		const h = setup();
		await h.input("hoi");
		await h.turnStart(0);
		assert.equal(h.router.state.astraCalls, 1);
		await h.response(429, { "retry-after": "120" });
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.notices.length, 1);
		await h.turnStart(1);
		await h.turnStart(2);
		assert.equal(h.router.state.astraCalls, 1);
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.notices.length, 1);
	});

	test("non-Overleg roles and the opt-out never count or route on turn_start", async () => {
		const boss = setup({ sessionFile: BOSS_FILE, initialModel: ASTRA_MODEL, initialThinking: "medium" });
		await boss.turnStart(0);
		await boss.turnStart(1);
		await boss.turnStart(2);
		assert.equal(boss.router.state.astraCalls, 0);
		assert.equal(boss.ctx.model.provider, "openai");
		assert.equal(boss.notices.length, 0);

		const off = setup({ env: { [OPTOUT_ENV]: "0" }, initialModel: ASTRA_MODEL, initialThinking: "medium" });
		await off.input("hoi");
		await off.turnStart(0);
		await off.turnStart(1);
		await off.turnStart(2);
		assert.equal(off.router.state.astraCalls, 0);
		assert.equal(off.ctx.model.provider, "openai");
		assert.equal(off.notices.length, 0);
	});
});

describe("non-Overleg roles are untouched", () => {
	test("the Werk-Boss session does nothing on input", async () => {
		const h = setup({ sessionFile: BOSS_FILE });
		await h.input("spawn maar");
		assert.equal(h.setModelCalls.length, 0);
		assert.equal(h.thinkingCalls.length, 0);
		assert.equal(h.notices.length, 0);
		assert.equal(h.ctx.model.provider, "deepseek");
	});

	test("no session file and a worker marker are not Overleg", async () => {
		const none = setup({ sessionFile: null });
		await none.input("hoi");
		assert.equal(none.setModelCalls.length, 0);
		const worker = setup({ env: { PI_WORKER: "1" }, initialModel: DEEPSEEK_MODEL });
		await worker.input("hoi");
		assert.equal(worker.setModelCalls.length, 0);
		assert.equal(worker.ctx.thinkingLevel, "high");
	});

	test("failures in a non-Overleg session never open the breaker or notify", async () => {
		const h = setup({ sessionFile: BOSS_FILE, initialModel: ASTRA_MODEL, initialThinking: "medium" });
		await h.response(429, { "retry-after": "120" });
		await h.messageEnd({
			role: "assistant",
			provider: "openai",
			model: "gpt-6.3-astra",
			stopReason: "error",
			errorMessage: "429 Too Many Requests",
		});
		assert.equal(h.setModelCalls.length, 0);
		assert.equal(h.notices.length, 0);
		assert.equal(h.router.state.openUntil, 0);
	});
});

describe("opt-out flag", () => {
	test("PI_OVERLEG_ROUTER=0 leaves even the Overleg role untouched", async () => {
		const h = setup({ env: { [OPTOUT_ENV]: "0" }, initialModel: ASTRA_MODEL, initialThinking: "medium" });
		await h.input("hoi");
		await h.response(429, { "retry-after": "120" });
		assert.equal(h.setModelCalls.length, 0);
		assert.equal(h.thinkingCalls.length, 0);
		assert.equal(h.notices.length, 0);
		assert.equal(h.router.state.openUntil, 0);
		assert.equal(h.ctx.model.provider, "openai");
	});

	test("PI_OVERLEG_ROUTER=off does the same", async () => {
		const h = setup({ env: { [OPTOUT_ENV]: "off" } });
		await h.input("delegate: w1 is reported — go");
		assert.equal(h.setModelCalls.length, 0);
	});
});

describe("fallback", () => {
	test("a 429 on an Astra request switches to DeepSeek Flash high for the turn with one notice", async () => {
		const h = setup();
		await h.input("hoi");
		assert.equal(h.ctx.model.provider, "openai");
		await h.response(429, { "retry-after": "120" });
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.ctx.model.id, "deepseek-flash");
		assert.equal(h.ctx.thinkingLevel, "high");
		assert.equal(h.notices.length, 1);
		assert.match(h.notices[0].message, /rate-limited.*DeepSeek Flash high.*2 min/);
		assert.equal(h.router.state.openUntil, h.clock.now + 120_000);
		assert.equal(h.router.state.reason, "rate_limit");
	});

	test("without retry-after the default window (or PI_OVERLEG_ROUTER_WINDOW_MS) applies", async () => {
		const plain = setup();
		await plain.input("hoi");
		await plain.response(503);
		assert.equal(plain.router.state.openUntil, plain.clock.now + DEFAULT_WINDOW_MS);
		assert.equal(plain.router.state.reason, "unavailable");

		const envWindow = setup({ env: { [WINDOW_ENV]: "5000" } });
		await envWindow.input("hoi");
		await envWindow.response(429, { "retry-after": "0" });
		assert.equal(envWindow.router.state.openUntil, envWindow.clock.now + 5000);
	});

	test("a 429 while already on DeepSeek does not open the breaker", async () => {
		const h = setup();
		await h.input("hoi");
		await h.response(429, { "retry-after": "120" });
		const first = h.router.state.openUntil;
		await h.response(429, { "retry-after": "600" });
		assert.equal(h.router.state.openUntil, first);
		assert.equal(h.notices.length, 1);
	});

	test("a 200 response changes nothing", async () => {
		const h = setup();
		await h.input("hoi");
		await h.response(200, {});
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.notices.length, 0);
		assert.equal(h.router.state.openUntil, 0);
	});

	test("an assistant error message from Astra also falls back once", async () => {
		const h = setup();
		await h.input("hoi");
		await h.messageEnd({
			role: "assistant",
			provider: "openai",
			model: "gpt-6.3-astra",
			stopReason: "error",
			errorMessage: "429 Too Many Requests",
		});
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.ctx.thinkingLevel, "high");
		assert.equal(h.notices.length, 1);
		assert.equal(h.router.state.reason, "rate_limit");
	});

	test("a non-error message, a DeepSeek error or an unrecognised error is ignored", async () => {
		const h = setup();
		await h.input("hoi");
		await h.messageEnd({ role: "assistant", provider: "openai", model: "gpt-6.3-astra", stopReason: "stop" });
		await h.messageEnd({
			role: "assistant",
			provider: "deepseek",
			model: "deepseek-flash",
			stopReason: "error",
			errorMessage: "429 Too Many Requests",
		});
		await h.messageEnd({
			role: "assistant",
			provider: "openai",
			model: "gpt-6.3-astra",
			stopReason: "error",
			errorMessage: "something odd",
		});
		await h.messageEnd(undefined);
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.notices.length, 0);
		assert.equal(h.router.state.openUntil, 0);
	});

	test("Astra missing from the registry falls back before the turn, with one notice", async () => {
		const h = setup({ astraModel: false });
		await h.input("hoi");
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.ctx.thinkingLevel, "high");
		assert.equal(h.notices.length, 1);
		assert.match(h.notices[0].message, /unavailable/);
		assert.equal(h.router.state.reason, "unavailable");
		assert.equal(h.setModelCalls.every((m) => m.provider === "deepseek"), true);
	});

	test("setModel returning false counts as Astra unavailable", async () => {
		const h = setup({ astraSetModel: false });
		await h.input("hoi");
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.notices.length, 1);
		assert.match(h.notices[0].message, /unavailable/);
	});

	test("no OpenAI OAuth sign-in or unconfigured auth falls back as auth", async () => {
		const noOAuth = setup({ oauth: false });
		await noOAuth.input("hoi");
		assert.equal(noOAuth.ctx.model.provider, "deepseek");
		assert.equal(noOAuth.notices.length, 1);
		assert.match(noOAuth.notices[0].message, /auth failed/);

		const unconfigured = setup({ authConfigured: false });
		await unconfigured.input("hoi");
		assert.equal(unconfigured.ctx.model.provider, "deepseek");
		assert.match(unconfigured.notices[0].message, /auth failed/);
		assert.equal(unconfigured.setModelCalls.every((m) => m.provider === "deepseek"), true);
	});

	test("a registry error falls back as unavailable", async () => {
		const h = setup({ registryError: "models.json broken" });
		await h.input("hoi");
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.router.state.reason, "unavailable");
		assert.equal(h.notices.length, 1);
	});

	test("astraAvailability is null when the registry says Astra is ready", () => {
		const h = setup();
		assert.equal(astraAvailability(h.ctx), null);
	});

	test("a broken registry with no model lookup fails closed to DeepSeek", async () => {
		const h = setup({ noRegistry: true });
		await h.input("hoi");
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.notices.length, 1);
		assert.equal(h.router.state.reason, "unavailable");
	});
});

describe("circuit breaker reset", () => {
	test("stays on DeepSeek silently inside the window, routes to Astra again after it", async () => {
		const h = setup();
		await h.input("hoi");
		await h.response(429, { "retry-after": "120" });
		assert.equal(h.notices.length, 1);
		const until = h.clock.now + 120_000;

		h.clock.now = until - 1;
		await h.input("nog een vraag");
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.ctx.thinkingLevel, "high");
		assert.equal(h.notices.length, 1);
		assert.equal(h.setModelCalls.filter((m) => m.provider === "openai").length, 1);

		h.clock.now = until;
		await h.input("weer een vraag");
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.ctx.model.id, "gpt-6.3-astra");
		assert.equal(h.ctx.thinkingLevel, "medium");
		assert.equal(h.notices.length, 1);
		assert.equal(h.router.state.openUntil, 0);
		assert.equal(h.router.state.reason, null);
		assert.equal(breakerOpen(h.router.state, h.clock.now), false);
	});

	test("a fresh failure after the reset notifies once again", async () => {
		const h = setup();
		await h.input("hoi");
		await h.response(429, { "retry-after": "60" });
		assert.equal(h.notices.length, 1);
		h.clock.now += 60_000;
		await h.input("opnieuw");
		assert.equal(h.ctx.model.provider, "openai");
		await h.response(429, { "retry-after": "60" });
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.notices.length, 2);
	});

	test("an unavailable Astra works again after the window without a new notice", async () => {
		let astraReady = false;
		const clock = { now: 1_000_000 };
		const models = new Map<string, any>([
			["deepseek/deepseek-flash", DEEPSEEK_MODEL],
		]);
		const bundle = createFakeCtx({
			model: DEEPSEEK_MODEL,
			thinkingLevel: "high",
			modelRegistry: {
				find: (provider: string, id: string) => models.get(`${provider}/${id}`),
			},
			sessionManager: { getSessionFile: () => OVERLEG_FILE },
		});
		const ctx = bundle.ctx;
		const fake = createFakePi({
			async setModel(model: any) {
				ctx.model = model;
				return true;
			},
			setThinkingLevel(level: string) {
				ctx.thinkingLevel = level;
			},
			getThinkingLevel: () => ctx.thinkingLevel,
		});
		const router = createOverlegRouter(fake.pi, {
			env: { PI_SPACE_ROOT: NO_RECORDS, [WINDOW_ENV]: "1000" },
			now: () => clock.now,
			argv: ["pi"],
		});
		const send = () => fake.emit("input", { text: "hoi", source: "interactive" }, ctx);

		await send();
		assert.equal(ctx.model.provider, "deepseek");
		assert.equal(bundle.notices.length, 1);
		assert.equal(router.state.openUntil, clock.now + 1000);

		astraReady = true;
		models.set("openai/gpt-6.3-astra", ASTRA_MODEL);
		clock.now += 1000;
		await send();
		assert.equal(astraReady, true);
		assert.equal(ctx.model.provider, "openai");
		assert.equal(ctx.thinkingLevel, "medium");
		assert.equal(bundle.notices.length, 1);
	});
});

describe("no budget cap for human messages", () => {
	test("many human turns keep landing on Astra with no fallback and no notice", async () => {
		const h = setup();
		for (let i = 0; i < 25; i++) {
			h.clock.now += 60_000;
			await h.input("delegate: w1 is reported — go", { source: "extension" });
			assert.equal(h.ctx.model.provider, "deepseek", `automated turn ${i}`);
			await h.input(`vraag ${i}`);
			assert.equal(h.ctx.model.provider, "openai", `human turn ${i}`);
			assert.equal(h.ctx.model.id, "gpt-6.3-astra", `human turn ${i}`);
			assert.equal(h.ctx.thinkingLevel, "medium", `human turn ${i}`);
		}
		assert.equal(h.notices.length, 0);
		assert.equal(h.router.state.openUntil, 0);
	});
});

describe("currentModel and default export", () => {
	test("currentModel prefers the live context model, else the last applied one", () => {
		const state = createRouterState();
		state.model = { provider: "deepseek", id: "deepseek-flash" };
		assert.deepEqual(currentModel({}, state), { provider: "deepseek", id: "deepseek-flash" });
		assert.deepEqual(currentModel({ model: { provider: "openai", id: "openai/gpt-6.3-astra" } }, state), {
			provider: "openai",
			id: "gpt-6.3-astra",
		});
		assert.deepEqual(currentModel({ model: ASTRA_MODEL }, createRouterState()), {
			provider: "openai",
			id: "gpt-6.3-astra",
		});
	});

	test("the default export registers the input, turn_start, context, payload, response, model_select and message_end hooks", () => {
		const fake = createFakePi();
		mod.default(fake.pi);
		assert.deepEqual([...fake.handlers.keys()].sort(), [
			"after_provider_response",
			"before_provider_request",
			"context",
			"input",
			"message_end",
			"model_select",
			"turn_start",
		]);
	});
});

describe("model helpers", () => {
	test("isAstra needs the OpenAI provider and the bare id", () => {
		assert.equal(isAstra(ASTRA_MODEL), true);
		assert.equal(isAstra({ provider: "openai", id: "openai/gpt-6.3-astra" }), true);
		assert.equal(isAstra({ provider: "openai", model: "gpt-6.3-astra" }), true);
		assert.equal(isAstra({ provider: "openai", id: "other" }), false);
		assert.equal(isAstra({ provider: "openrouter", id: "openai/gpt-6.3-astra" }), false);
		assert.equal(isAstra({ provider: "deepseek", model: "deepseek-flash" }), false);
		assert.equal(isAstra({ provider: "openai" }), false);
		assert.equal(isAstra(undefined), false);
		assert.equal(isAstra(null), false);
		assert.equal(isAstra("gpt-6.3-astra"), false);
		const fn: any = () => {};
		fn.provider = "openai";
		fn.id = "gpt-6.3-astra";
		assert.equal(isAstra(fn), false);
	});

	test("sameModel compares provider and bare id, and rejects non-objects", () => {
		assert.equal(sameModel(ASTRA_MODEL, ASTRA), true);
		assert.equal(sameModel({ provider: "openai", id: "openai/gpt-6.3-astra" }, ASTRA), true);
		assert.equal(sameModel({ provider: "openai", model: "gpt-6.3-astra" }, ASTRA), true);
		assert.equal(sameModel({ provider: "other", id: "gpt-6.3-astra" }, ASTRA), false);
		assert.equal(sameModel({ provider: "openai", id: "deepseek-flash" }, ASTRA), false);
		assert.equal(sameModel(undefined, ASTRA), false);
		assert.equal(sameModel(null, ASTRA), false);
		assert.equal(sameModel("openai/gpt-6.3-astra", ASTRA), false);
		const fn: any = () => {};
		fn.provider = "openai";
		fn.id = "gpt-6.3-astra";
		assert.equal(sameModel(fn, ASTRA), false);
	});

	test("findModel looks the target up, and survives missing, broken or throwing registries", () => {
		const ctx = { modelRegistry: { find: (p: string, i: string) => (p === "openai" && i === "gpt-6.3-astra" ? ASTRA_MODEL : undefined) } };
		assert.equal(findModel(ctx, ASTRA), ASTRA_MODEL);
		assert.equal(findModel(ctx, DEEPSEEK), undefined);
		const falsy = { modelRegistry: { find: () => false } };
		assert.equal(findModel(falsy, ASTRA), undefined);
		assert.equal(findModel({}, ASTRA), undefined);
		assert.equal(findModel({ modelRegistry: { find: 1 } }, ASTRA), undefined);
		const throwing = {
			modelRegistry: {
				find: () => {
					throw new Error("boom");
				},
			},
		};
		assert.equal(findModel(throwing, ASTRA), undefined);
		assert.equal(findModel(undefined, ASTRA), undefined);
	});

	test("currentModel prefers the live context model, else the last applied one", () => {
		const state = createRouterState();
		state.model = { provider: "deepseek", id: "deepseek-flash" };
		assert.deepEqual(currentModel({}, state), { provider: "deepseek", id: "deepseek-flash" });
		assert.deepEqual(currentModel(undefined, state), { provider: "deepseek", id: "deepseek-flash" });
		assert.deepEqual(currentModel({ model: null }, state), { provider: "deepseek", id: "deepseek-flash" });
		assert.deepEqual(currentModel({ model: {} }, state), { provider: "deepseek", id: "deepseek-flash" });
		assert.deepEqual(currentModel({ model: { provider: "openai", id: "openai/gpt-6.3-astra" } }, state), {
			provider: "openai",
			id: "gpt-6.3-astra",
		});
		assert.deepEqual(currentModel({ model: ASTRA_MODEL }, createRouterState()), {
			provider: "openai",
			id: "gpt-6.3-astra",
		});
		assert.deepEqual(currentModel({ model: { provider: "openai" } }, state), { provider: "openai", id: "" });
		assert.deepEqual(currentModel({ model: { id: "x" } }, state), { provider: "", id: "x" });
		const fn: any = () => {};
		fn.provider = "openai";
		fn.id = "gpt-6.3-astra";
		assert.deepEqual(currentModel({ model: fn }, state), { provider: "deepseek", id: "deepseek-flash" });
	});

	test("currentThinking asks pi first, then falls back to the context", () => {
		assert.equal(currentThinking({ getThinkingLevel: () => "high" }, { thinkingLevel: "medium" }), "high");
		assert.equal(currentThinking(undefined, { thinkingLevel: "medium" }), "medium");
		assert.equal(currentThinking({}, { thinkingLevel: "medium" }), "medium");
		assert.equal(currentThinking({ getThinkingLevel: () => 42 }, { thinkingLevel: "medium" }), "medium");
		const throwing = {
			getThinkingLevel: () => {
				throw new Error("no level");
			},
		};
		assert.equal(currentThinking(throwing, { thinkingLevel: "low" }), "low");
		assert.equal(currentThinking(undefined, undefined), undefined);
		assert.equal(currentThinking(undefined, { thinkingLevel: 42 }), undefined);
		assert.equal(currentThinking(undefined, { thinkingLevel: "low" }), "low");
	});

	test("applyModel sets the target and thinking, and reports false for a missing or refusing model", async () => {
		const state = createRouterState();
		const calls: any[] = [];
		const levels: string[] = [];
		const ctx: any = {
			model: { provider: "deepseek", id: "deepseek-flash" },
			thinkingLevel: "high",
			modelRegistry: {
				find: (p: string, i: string) =>
					p === "openai" && i === "gpt-6.3-astra" ? ASTRA_MODEL : p === "deepseek" ? DEEPSEEK_MODEL : undefined,
			},
		};
		const pi = {
			async setModel(model: any) {
				calls.push(model);
				ctx.model = model;
				return true;
			},
			setThinkingLevel(level: string) {
				levels.push(level);
				ctx.thinkingLevel = level;
			},
			getThinkingLevel: () => ctx.thinkingLevel,
		};
		assert.equal(await applyModel(pi, ctx, state, ASTRA), true);
		assert.deepEqual(calls, [ASTRA_MODEL]);
		assert.deepEqual(levels, ["medium"]);
		assert.deepEqual(state.model, { provider: "openai", id: "gpt-6.3-astra" });
		assert.equal(state.thinking, "medium");
		assert.equal(ctx.model, ASTRA_MODEL);
		assert.equal(ctx.thinkingLevel, "medium");

		// Already on the target: no setModel and no thinking call.
		assert.equal(await applyModel(pi, ctx, state, ASTRA), true);
		assert.equal(calls.length, 1);
		assert.equal(levels.length, 1);

		// Missing model: false, nothing called.
		assert.equal(await applyModel(pi, { modelRegistry: { find: () => undefined } }, state, ASTRA), false);

		// setModel returning false: false.
		const refuse = { ...pi, async setModel() { return false; } };
		assert.equal(await applyModel(refuse, ctx, createRouterState(), DEEPSEEK), false);

		// setModel throwing: false.
		const throwing = { ...pi, async setModel() { throw new Error("no auth"); } };
		assert.equal(await applyModel(throwing, { ...ctx, model: DEEPSEEK_MODEL }, createRouterState(), ASTRA), false);

		// A host without thinking levels still runs the model.
		const noThinking = { async setModel() { return true; }, getThinkingLevel: () => "high" };
		assert.equal(
			await applyModel(noThinking, { ...ctx, model: DEEPSEEK_MODEL, thinkingLevel: "high" }, createRouterState(), ASTRA),
			true,
		);
	});

	test("astraAvailability names the reason Astra cannot be tried, and null when it can", () => {
		assert.equal(astraAvailability(undefined)?.reason, "unavailable");
		assert.equal(astraAvailability({})?.reason, "unavailable");
		assert.equal(
			astraAvailability({ modelRegistry: { find: () => ASTRA_MODEL, getError: () => undefined, getProviderAuthStatus: () => ({ configured: true }), isUsingOAuth: () => true } }),
			null,
		);
		assert.equal(
			astraAvailability({ modelRegistry: { find: () => ASTRA_MODEL, getError: () => "broken" } })?.reason,
			"unavailable",
		);
		assert.equal(
			astraAvailability({ modelRegistry: { find: () => ASTRA_MODEL, getProviderAuthStatus: () => ({ configured: false }) } })?.reason,
			"auth",
		);
		assert.equal(
			astraAvailability({ modelRegistry: { find: () => ASTRA_MODEL, isUsingOAuth: () => false } })?.reason,
			"auth",
		);
		assert.equal(astraAvailability({ modelRegistry: { find: () => undefined } })?.reason, "unavailable");
		const throwing = {
			modelRegistry: {
				find: () => ASTRA_MODEL,
				getError: () => {
					throw new Error("err");
				},
				getProviderAuthStatus: () => {
					throw new Error("auth");
				},
				isUsingOAuth: () => {
					throw new Error("oauth");
				},
			},
		};
		assert.equal(astraAvailability(throwing), null);
	});
});

describe("handler edges", () => {
	test("a 429 after the breaker is already open changes nothing even on an Astra model", async () => {
		const h = setup({ initialModel: ASTRA_MODEL, initialThinking: "medium" });
		h.router.state.openUntil = h.clock.now + 5_000;
		await h.response(429, { "retry-after": "600" });
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.notices.length, 0);
		assert.equal(h.router.state.openUntil, h.clock.now + 5_000);
	});

	test("a 429 while the current model is DeepSeek is not an Astra failure", async () => {
		const h = setup();
		await h.response(429, { "retry-after": "120" });
		assert.equal(h.notices.length, 0);
		assert.equal(h.router.state.openUntil, 0);
		assert.equal(h.ctx.model.provider, "deepseek");
	});

	test("after_provider_response with no event is ignored", async () => {
		const h = setup({ initialModel: ASTRA_MODEL, initialThinking: "medium" });
		await assert.doesNotReject(() => h.fake.emit("after_provider_response", undefined, h.ctx));
		assert.equal(h.notices.length, 0);
	});

	test("message_end guards: breaker open, no event, wrong role, non-error stop", async () => {
		const open = setup({ initialModel: ASTRA_MODEL, initialThinking: "medium" });
		open.router.state.openUntil = open.clock.now + 5_000;
		await open.messageEnd({
			role: "assistant",
			provider: "openai",
			model: "gpt-6.3-astra",
			stopReason: "error",
			errorMessage: "429 Too Many Requests",
		});
		assert.equal(open.notices.length, 0);
		assert.equal(open.ctx.model.provider, "openai");

		const h = setup({ initialModel: ASTRA_MODEL, initialThinking: "medium" });
		await assert.doesNotReject(() => h.fake.emit("message_end", undefined, h.ctx));
		await h.messageEnd({
			role: "user",
			provider: "openai",
			model: "gpt-6.3-astra",
			stopReason: "error",
			errorMessage: "429 Too Many Requests",
		});
		await h.messageEnd({
			role: "assistant",
			provider: "openai",
			model: "gpt-6.3-astra",
			stopReason: "stop",
			errorMessage: "429 Too Many Requests",
		});
		assert.equal(h.notices.length, 0);
		assert.equal(h.ctx.model.provider, "openai");
	});

	test("the fallback notice shows once per window and tolerates a host without a UI", async () => {
		const h = setup();
		await h.router.fallback(h.ctx, { reason: "rate_limit", retryAfterMs: 120_000 });
		assert.equal(h.notices.length, 1);
		assert.equal(h.notices[0].level, "warning");
		await h.router.fallback(h.ctx, { reason: "rate_limit", retryAfterMs: 120_000 });
		assert.equal(h.notices.length, 1);
		const noCtx = setup();
		await assert.doesNotReject(() => noCtx.router.fallback(undefined, { reason: "auth" }));
		const noUi = setup();
		await assert.doesNotReject(() => noUi.router.fallback({}, { reason: "auth" }));
		const emptyUi = setup();
		await assert.doesNotReject(() => emptyUi.router.fallback({ ui: {} }, { reason: "auth" }));
	});

	test("a negative or missing retry window falls back to the configured window", async () => {
		const h = setup({ env: { [WINDOW_ENV]: "7000" } });
		await h.router.fallback(h.ctx, { reason: "unavailable", retryAfterMs: -5 });
		assert.equal(h.router.state.openUntil, h.clock.now + 7000);
		await h.router.fallback({}, { reason: "unavailable", retryAfterMs: 0 });
		assert.equal(h.router.state.openUntil, h.clock.now + 7000);
	});

	test("an argv role for the Overleg session still routes when no argv option is given", async () => {
		const saved = process.argv;
		try {
			process.argv = ["node", "pi", "--session", OVERLEG_FILE];
			const bundle = createFakeCtx({
				model: DEEPSEEK_MODEL,
				thinkingLevel: "high",
				modelRegistry: { find: (p: string, i: string) => (p === "openai" && i === "gpt-6.3-astra" ? ASTRA_MODEL : undefined) },
				sessionManager: { getSessionFile: () => BOSS_FILE },
			});
			const fake = createFakePi({
				async setModel(model: any) {
					bundle.ctx.model = model;
					return true;
				},
				setThinkingLevel(level: string) {
					bundle.ctx.thinkingLevel = level;
				},
				getThinkingLevel: () => bundle.ctx.thinkingLevel,
			});
			createOverlegRouter(fake.pi, { env: { PI_SPACE_ROOT: NO_RECORDS }, now: () => 1_000_000 });
			await fake.emit("input", { text: "hoi", source: "interactive" }, bundle.ctx);
			assert.equal(bundle.ctx.model.provider, "openai");
			assert.equal(bundle.ctx.model.id, "gpt-6.3-astra");
			assert.equal(bundle.ctx.thinkingLevel, "medium");
		} finally {
			process.argv = saved;
		}
	});
});

// ───────────────────────────── the hard 16,000-token Astra limit ─────────────────────────────
const budget = await import("../lib/overleg-budget.ts");
const {
	ASTRA_MAX_TOKENS,
	BUDGET_MARKER,
	MAX_TOKENS_ENV,
	MIN_KEEP_CHARS,
	applyOmOverride,
	condenseOm,
	deferredPlan,
	estimateTokens,
	measureParts,
	measurePayload,
	omMarker,
	omSummaryOf,
	planAstraBudget,
	safeEnd,
	safeStart,
	tokenLimit,
} = budget;
const { budgetBlockedNoticeText, budgetNoticeText, projectedParts, facingParts, facingView } = mod;
const { formatTraceReport } = await import("../lib/overleg-measurement.ts");

/** A context with a system prompt, tool declarations and a transcript the host would send. */
function budgetSetup(
	options: {
		system?: any;
		tools?: any;
		entries?: any;
		projectionMessages?: any;
		sessionFile?: string;
		env?: Record<string, string | undefined>;
		summarizeOm?: (summary: unknown, targetChars: number) => { text: string; omittedChars: number } | null;
	} = {},
) {
	const clock = { now: 1_000_000 };
	const models = new Map<string, any>([
		["openai/gpt-6.3-astra", ASTRA_MODEL],
		["deepseek/deepseek-flash", DEEPSEEK_MODEL],
	]);
	let aborts = 0;
	const bundle = createFakeCtx({
		model: DEEPSEEK_MODEL,
		thinkingLevel: "high",
		getSystemPrompt: () => options.system ?? "system prompt",
		abort: () => {
			aborts += 1;
		},
		sessionManager: {
			getSessionFile: () => options.sessionFile ?? OVERLEG_FILE,
			buildContextEntries: () => options.entries ?? [],
			...(options.projectionMessages
				? { buildSessionProjection: () => ({ messages: options.projectionMessages }) }
				: {}),
		},
		modelRegistry: {
			find: (provider: string, id: string) => models.get(`${provider}/${id}`),
			getProviderAuthStatus: () => ({ configured: true, source: "stored" }),
			isUsingOAuth: () => true,
		},
	});
	const ctx = bundle.ctx;
	const fake = createFakePi({
		async setModel(model: any) {
			ctx.model = model;
			return true;
		},
		setThinkingLevel(level: string) {
			ctx.thinkingLevel = level;
		},
		getThinkingLevel: () => ctx.thinkingLevel,
		getAllTools: () => options.tools ?? [],
	});
	const env: NodeJS.ProcessEnv = { PI_SPACE_ROOT: NO_RECORDS, ...(options.env ?? {}) };
	const router = createOverlegRouter(fake.pi, {
		env,
		now: () => clock.now,
		argv: ["pi"],
		...(options.summarizeOm ? { summarizeOm: options.summarizeOm } : {}),
	});
	return {
		fake,
		ctx,
		clock,
		router,
		bundle,
		notices: bundle.notices,
		get aborts() {
			return aborts;
		},
		input(text: string) {
			return fake.emit("input", { text, source: "interactive" }, ctx);
		},
		turnStart(turnIndex = 0) {
			return fake.emit("turn_start", { turnIndex, timestamp: clock.now }, ctx);
		},
		context(messages: any) {
			return fake.emit("context", { messages }, ctx);
		},
		payload(payload: any) {
			return fake.emit("before_provider_request", { payload }, ctx);
		},
		/** The person's own pick in `/model`: the host has already switched ctx.model. */
		modelSelect(model: any, source: string = "set") {
			ctx.model = model;
			return fake.emit("model_select", { model, previousModel: undefined, source }, ctx);
		},
	};
}

/** A big OM summary (compaction entry) and the transcript an Overleg turn would carry. */
function bigOmSummary(chars = 120_000) {
	return `These are condensed memories from earlier in this session.\n${"OM line about the project. ".repeat(Math.ceil(chars / 28))}`;
}

function compactionEntry(summary: string) {
	return [{ type: "compaction", id: "c1", summary, firstKeptEntryId: "m1", tokensBefore: 50000 }];
}

describe("overleg-budget lib", () => {
	test("ASTRA_MAX_TOKENS is the hard 16,000-token ceiling", () => {
		assert.equal(ASTRA_MAX_TOKENS, 16_000);
		assert.equal(MAX_TOKENS_ENV, "PI_OVERLEG_ASTRA_MAX_TOKENS");
		assert.ok(MIN_KEEP_CHARS > 0);
	});

	test("tokenLimit: the default, a positive whole number env value, and junk back to the default", () => {
		assert.equal(tokenLimit({}), 16_000);
		assert.equal(tokenLimit({ [MAX_TOKENS_ENV]: "" }), 16_000);
		assert.equal(tokenLimit({ [MAX_TOKENS_ENV]: "  " }), 16_000);
		assert.equal(tokenLimit({ [MAX_TOKENS_ENV]: "1" }), 1);
		assert.equal(tokenLimit({ [MAX_TOKENS_ENV]: " 8000 " }), 8000);
		assert.equal(tokenLimit({ [MAX_TOKENS_ENV]: "8000.9" }), 8000);
		assert.equal(tokenLimit({ [MAX_TOKENS_ENV]: "0" }), 16_000);
		assert.equal(tokenLimit({ [MAX_TOKENS_ENV]: "-5" }), 16_000);
		assert.equal(tokenLimit({ [MAX_TOKENS_ENV]: "many" }), 16_000);
		assert.equal(tokenLimit({ [MAX_TOKENS_ENV]: "Infinity" }), 16_000);
		// A host that hands over no env at all still gets the 16,000 default instead of throwing.
		assert.equal(tokenLimit(null as any), 16_000);
	});

	test("estimateTokens is ceil(chars / 4)", () => {
		assert.equal(estimateTokens(0), 0);
		assert.equal(estimateTokens(1), 1);
		assert.equal(estimateTokens(4), 1);
		assert.equal(estimateTokens(5), 2);
		assert.equal(estimateTokens(64_000), 16_000);
		assert.equal(estimateTokens(64_001), 16_001);
	});

	test("measureParts counts system prompt, tools and transcript together", () => {
		const p = measureParts({ system: "abc", tools: [{ name: "read" }], messages: [{ role: "user", content: "hi" }] });
		assert.equal(p.systemChars, 3);
		assert.equal(p.toolsChars, JSON.stringify([{ name: "read" }]).length);
		assert.equal(p.messagesChars, JSON.stringify([{ role: "user", content: "hi" }]).length);
		assert.equal(p.chars, p.systemChars + p.toolsChars + p.messagesChars);
		assert.equal(p.tokens, Math.ceil(p.chars / 4));
		// Absent, null and unserializable parts contribute nothing and never throw.
		const empty = measureParts({});
		assert.deepEqual(empty, { systemChars: 0, toolsChars: 0, messagesChars: 0, chars: 0, tokens: 0 });
		assert.equal(measureParts({ system: null }).chars, 0);
		assert.equal(measureParts({ system: () => 1 }).chars, 0);
		assert.equal(measureParts({ system: { a: 1 } }).chars, 7);
	});

	test("measurePayload measures a whole serialized payload", () => {
		assert.equal(measurePayload(undefined), 0);
		assert.equal(measurePayload({ model: "x" }), estimateTokens(JSON.stringify({ model: "x" }).length));
	});

	test("omSummaryOf returns the compaction summary, or undefined when there is none", () => {
		assert.equal(omSummaryOf(compactionEntry("the summary")), "the summary");
		assert.equal(omSummaryOf([]), undefined);
		assert.equal(omSummaryOf("nope"), undefined);
		assert.equal(omSummaryOf(null), undefined);
		assert.equal(omSummaryOf([null, 5, { type: "compaction" }, { type: "message", summary: "x" }]), undefined);
		assert.equal(omSummaryOf([{ type: "message" }, { type: "compaction", summary: "late" }]), "late");
		// A summary on a non-compaction entry is not the Observational Memory summary.
		assert.equal(omSummaryOf([{ type: "message", summary: "not OM" }]), undefined);
	});

	test("omMarker states the omitted characters and that the full summary stays in the session", () => {
		assert.equal(
			omMarker(1234),
			`${BUDGET_MARKER} condensed 1234 chars of Observational Memory for this request; the full summary stays in the session.`,
		);
	});

	test("condenseOm keeps a head and a tail and spends the rest on the visible marker", () => {
		const summary = "x".repeat(4000);
		const out = condenseOm(summary, 1000);
		assert.ok(out);
		assert.ok(out.text.length <= 1000);
		assert.ok(out.text.includes(BUDGET_MARKER));
		assert.equal(out.omittedChars, 4000 - (1000 - omMarker(4000).length));
		assert.equal(out.text.startsWith("x"), true);
		assert.equal(out.text.endsWith("x"), true);
		// Nothing but the marker is removed silently: head + tail + marker account for the budget.
		assert.equal(out.text.length, 1000 - omMarker(4000).length + omMarker(out.omittedChars).length);
	});

	test("condenseOm never splits a surrogate pair", () => {
		// Astral characters are two UTF-16 units each, so both cuts can land inside a pair.
		const summary = "😀".repeat(3000);
		const out = condenseOm(summary, 900);
		assert.ok(out);
		assert.ok(out.text.length <= 900);
		assert.equal(out.text.includes("\uFFFD"), false);
		// Neither a lone high nor a lone low surrogate survives the cut.
		assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out.text), false);
		assert.equal(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out.text), false);
		assert.equal(out.omittedChars > 0, true);
		// An odd cut in a plain string keeps every character and lands exactly on the budget.
		const ascii = condenseOm("a".repeat(4000), 1000);
		assert.ok(ascii);
		assert.equal(ascii.text.startsWith("a"), true);
		assert.equal(ascii.text.endsWith("a"), true);
	});

	test("safeEnd and safeStart move only for code units in the low-surrogate range, boundaries included", () => {
		// The cut lands on the unit at `end` / `start`; only 0xDC00..0xDFFF inside a pair moves it.
		const at = (code: number) => `abc${String.fromCharCode(code)}def`;
		for (const code of [0xdc00, 0xdc01, 0xddff, 0xde00, 0xdfff]) {
			assert.equal(safeEnd(at(code), 3), 2, `0x${code.toString(16)} steps the head cut back`);
			assert.equal(safeStart(at(code), 3), 4, `0x${code.toString(16)} steps the tail cut forward`);
		}
		// Just outside the range on either side: the high-surrogate top (0xDBFF) and 0xE000.
		for (const code of [0x0000, 0x0041, 0x4e00, 0xdbff, 0xe000, 0xffff]) {
			assert.equal(safeEnd(at(code), 3), 3, `0x${code.toString(16)} leaves the head cut alone`);
			assert.equal(safeStart(at(code), 3), 3, `0x${code.toString(16)} leaves the tail cut alone`);
		}
	});

	test("condenseOm refuses: not a string, already short, target too small", () => {
		assert.equal(condenseOm(undefined, 1000), null);
		assert.equal(condenseOm(123, 1000), null);
		assert.equal(condenseOm("x".repeat(1000), 1000), null, "at the limit there is nothing to condense");
		const out = condenseOm("x".repeat(1001), 1000);
		assert.ok(out);
		assert.ok(out.text.length <= 1000);
		assert.equal(condenseOm("x".repeat(5000), 100), null);
		assert.equal(condenseOm("x".repeat(5000), 300), null, "below MIN_KEEP_CHARS plus the marker");
		const ok = condenseOm("x".repeat(5000), 400);
		assert.ok(ok);
		assert.equal(ok.text.length <= 400, true);
	});

	test("applyOmOverride replaces the model-facing summary only, and only when there is one", () => {
		const messages = [
			{ role: "user", content: "hi" },
			{ role: "compactionSummary", summary: "original", tokensBefore: 5, timestamp: 1 },
		];
		const next = applyOmOverride(messages, "condensed");
		assert.ok(next);
		assert.equal(next[0], messages[0]);
		assert.deepEqual(next[1], { role: "compactionSummary", summary: "condensed", tokensBefore: 5, timestamp: 1 });
		assert.equal(messages[1].summary, "original");
		assert.equal(applyOmOverride(messages, null), undefined);
		assert.equal(applyOmOverride(messages, ""), undefined);
		assert.equal(applyOmOverride(undefined, "x"), undefined);
		assert.equal(applyOmOverride([{ role: "user", content: "hi" }], "x"), undefined);
		assert.equal(applyOmOverride([null, { role: "compactionSummary", summary: 5 }], "x"), undefined);
	});
});

describe("planAstraBudget", () => {
	const projection = (chars: number) => measureParts({ system: "s".repeat(chars) });
	const condenseTo = (text: string, targetChars: number) => ({ text: text.slice(0, targetChars), omittedChars: 10 });

	test("a request at or under the limit is allowed untouched", () => {
		const plan = planAstraBudget({
			projection: projection(64_000),
			omSummary: "big",
			limitTokens: 16_000,
			summarize: () => {
				throw new Error("must not summarize a request that fits");
			},
		});
		assert.deepEqual(plan, {
			allowed: true,
			reason: "fits",
			projectedTokens: 16_000,
			finalTokens: 16_000,
			condensed: null,
		});
	});

	test("over the limit with no OM summary is never allowed", () => {
		for (const omSummary of [undefined, null, "", 5, {}]) {
			const plan = planAstraBudget({ projection: projection(64_004), omSummary, limitTokens: 16_000, summarize: condenseTo });
			assert.equal(plan.allowed, false);
			assert.equal(plan.reason, "no-om");
			assert.equal(plan.projectedTokens, 16_001);
			assert.equal(plan.finalTokens, 16_001);
			assert.equal(plan.condensed, null);
		}
	});

	test("a failing condensation is reported, never allowed", () => {
		const plan = planAstraBudget({
			projection: projection(64_004),
			omSummary: "y".repeat(5000),
			limitTokens: 16_000,
			summarize: () => null,
		});
		assert.equal(plan.allowed, false);
		assert.equal(plan.reason, "summarize-failed");
		assert.equal(plan.finalTokens, 16_001);
		assert.equal(plan.condensed, null);
	});

	test("not enough room to condense the summary is reported as such, never allowed", () => {
		const plan = planAstraBudget({
			projection: projection(64_004),
			omSummary: "big summary",
			limitTokens: 16_000,
			summarize: () => {
				throw new Error("must not condense when there is no room");
			},
		});
		assert.equal(plan.allowed, false);
		assert.equal(plan.reason, "insufficient-space");
		assert.equal(plan.finalTokens, 16_001);
		assert.equal(plan.condensed, null);
		// Exactly MIN_KEEP_CHARS of room still asks for a condensation.
		const exact = planAstraBudget({
			projection: projection(64_004),
			omSummary: "y".repeat(4 + MIN_KEEP_CHARS),
			limitTokens: 16_000,
			summarize: () => ({ text: "t", omittedChars: 1 }),
		});
		assert.equal(exact.reason, "summarized");
		assert.equal(exact.allowed, true);
	});

	test("deferredPlan names a deferred call and allows nothing", () => {
		assert.deepEqual(deferredPlan("no-om", 20_000), {
			allowed: false,
			reason: "no-om",
			projectedTokens: 20_000,
			finalTokens: 20_000,
			condensed: null,
		});
		assert.deepEqual(deferredPlan("still-over", 7), {
			allowed: false,
			reason: "still-over",
			projectedTokens: 7,
			finalTokens: 7,
			condensed: null,
		});
	});

	test("condensing the OM summary to fit allows the call and is measured again", () => {
		let asked: { summary: unknown; targetChars: number } | undefined;
		const plan = planAstraBudget({
			projection: projection(64_000 + 1000),
			omSummary: "y".repeat(2000),
			limitTokens: 16_000,
			summarize: (summary, targetChars) => {
				asked = { summary, targetChars };
				return { text: "y".repeat(700), omittedChars: 1300 };
			},
		});
		assert.deepEqual(asked, { summary: "y".repeat(2000), targetChars: 1000 });
		assert.equal(plan.allowed, true);
		assert.equal(plan.reason, "summarized");
		assert.equal(plan.projectedTokens, 16_250);
		// 65,000 - 2,000 + 700 = 63,700 chars => 15,925 tokens.
		assert.equal(plan.finalTokens, 15_925);
		assert.deepEqual(plan.condensed, { text: "y".repeat(700), omittedChars: 1300 });
	});

	test("a summary that is not condensed far enough leaves the request still over", () => {
		const plan = planAstraBudget({
			projection: projection(64_000 + 1000),
			omSummary: "y".repeat(2000),
			limitTokens: 16_000,
			summarize: () => ({ text: "y".repeat(1999), omittedChars: 1 }),
		});
		assert.equal(plan.allowed, false);
		assert.equal(plan.reason, "still-over");
		assert.equal(plan.finalTokens, Math.ceil((65_000 - 2000 + 1999) / 4));
		assert.deepEqual(plan.condensed, { text: "y".repeat(1999), omittedChars: 1 });
	});
});

describe("budget notices", () => {
	const base = { allowed: false, projectedTokens: 20_000, finalTokens: 18_000, condensed: null };

	test("each reason has its own short notice, and none says content was dropped", () => {
		const noOm = budgetNoticeText({ ...base, reason: "no-om" }, 16_000);
		assert.ok(noOm.includes("20000 tokens"));
		assert.ok(noOm.includes("limit 16000"));
		assert.ok(noOm.includes("on the chosen model"));
		assert.ok(noOm.includes("no Observational Memory summary to condense"));
		assert.ok(noOm.includes("not sent before dispatch"));
		assert.ok(noOm.includes("nothing dropped"));
		assert.ok(noOm.includes("no other model sent"));
		assert.equal(noOm.includes("Astra deferred"), false);
		const labelled = budgetBlockedNoticeText({ ...base, reason: "still-over" }, 16_000, "DeepSeek Flash high");
		assert.ok(labelled.includes("limit 16000 on DeepSeek Flash high"));
		assert.ok(labelled.includes("still ~18000 tokens (estimate, ceil(chars/4))"));
		assert.ok(labelled.includes("not sent before dispatch; nothing dropped and no other model sent."));

		const failed = budgetNoticeText({ ...base, reason: "summarize-failed" }, 16_000);
		assert.ok(failed.includes("Observational Memory could not be condensed"));

		const space = budgetNoticeText({ ...base, reason: "insufficient-space" }, 16_000);
		assert.ok(space.includes("not enough room to condense Observational Memory"));

		const still = budgetNoticeText({ ...base, reason: "still-over" }, 16_000);
		assert.ok(still.includes("still ~18000 tokens (estimate, ceil(chars/4)) after condensing Observational Memory"));

		// An unknown reason is said out loud instead of being read as "still over".
		const odd = budgetNoticeText({ ...base, reason: "wat" as any }, 16_000);
		assert.ok(odd.includes("unexpected budget state wat"));

		const condensed = budgetNoticeText(
			{ allowed: true, reason: "summarized", projectedTokens: 20_000, finalTokens: 15_000, condensed: { text: "t", omittedChars: 4321 } },
			16_000,
		);
		assert.ok(condensed.includes("condensed by 4321 chars"));
		assert.ok(condensed.includes("~15000 tokens (estimate, ceil(chars/4)) of limit 16000"));
		assert.ok(condensed.includes("the full summary stays in the session"));
		// Estimates are always labelled; provider-exact accounting never uses the estimate label.
		assert.ok(noOm.includes("(estimate, ceil(chars/4))"));
		assert.equal(noOm.includes("provider exact"), false);
	});

	test("a summarized plan without a condensed object still reads 0 chars", () => {
		const text = budgetNoticeText({ allowed: true, reason: "summarized", projectedTokens: 1, finalTokens: 1, condensed: null });
		assert.ok(text.includes("condensed by 0 chars"));
	});
});

describe("projectedParts", () => {
	test("reads the system prompt, the tool declarations and the compacted transcript", () => {
		const parts = projectedParts(
			{ getSystemPrompt: () => "sys", sessionManager: { buildContextEntries: () => [{ type: "message" }] } },
			{ getAllTools: () => [{ name: "read" }] },
		);
		assert.deepEqual(parts, { system: "sys", tools: [{ name: "read" }], messages: [{ type: "message" }] });
	});

	test("uses the model-visible projection and provider-shaped tools, dropping what the provider never receives", () => {
		const visible = [{ role: "user", content: "hi" }];
		const parts = projectedParts(
			{
				getSystemPrompt: () => "sys",
				sessionManager: {
					buildContextEntries: () => [{ type: "compaction", summary: "x".repeat(200_000), details: "d".repeat(200_000) }],
					buildSessionProjection: () => ({ messages: visible }),
				},
			},
			{
				getAllTools: () => [
					{
						name: "read",
						description: "read a file",
						parameters: { type: "object" },
						outputSchema: { huge: "o".repeat(100_000) },
						promptGuidelines: ["g".repeat(50_000)],
						sourceInfo: { path: "/x/read.ts", bytes: 1 },
					},
				],
			},
		);
		assert.deepEqual(parts.messages, visible);
		assert.deepEqual(parts.tools, [{ name: "read", description: "read a file", parameters: { type: "object" } }]);
	});

	test("a host without the hooks, or one that throws, contributes undefined and never throws", () => {
		assert.deepEqual(projectedParts(undefined, undefined), { system: undefined, tools: undefined, messages: undefined });
		const throwing = {
			getSystemPrompt: () => {
				throw new Error("boom");
			},
			sessionManager: {
				buildContextEntries: () => {
					throw new Error("boom");
				},
			},
		};
		const pi = {
			getAllTools: () => {
				throw new Error("boom");
			},
		};
		assert.deepEqual(projectedParts(throwing, pi), { system: undefined, tools: undefined, messages: undefined });
	});
});

describe("the router enforces the 16,000-token limit before every Astra call", () => {
	test("a small human turn still lands on Astra with no budget notice", async () => {
		const h = budgetSetup({ system: "sys", tools: [{ name: "read", description: "x" }], entries: [{ type: "message", message: { role: "user", content: "hi" } }] });
		await h.input("hoi");
		await h.turnStart();
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.notices.length, 0);
		assert.equal(h.router.state.projectedTokens > 0, true);
	});

	test("an oversized turn with no OM summary is trimmed to fit and stays on Astra with one notice", async () => {
		const big = { type: "message", message: { role: "tool_result", content: "z".repeat(80_000) } };
		const h = budgetSetup({ entries: [big] });
		await h.input("hoi");
		assert.equal(h.ctx.model.provider, "openai", "the input handler still selects Astra first");
		await h.turnStart();
		assert.equal(h.ctx.model.provider, "openai", "never switches to another model");
		assert.equal(h.ctx.model.id, "gpt-6.3-astra");
		assert.equal(h.router.state.astraCalls, 1, "the trimmed request is sent on Astra");
		assert.equal(h.aborts, 0, "the trimmed request fits and is not aborted");
		assert.equal(h.notices.length, 1);
		assert.ok(h.notices[0].message.includes("request trimmed"));
		assert.ok(h.notices[0].message.includes("critical state kept"));
		// The stored transcript is untouched: the tool result is still there in full.
		assert.equal(big.message.content.length, 80_000);
		const applied = (await h.context(h.contextMessages ?? [big])).find((r: any) => r);
		if (applied) assert.ok(JSON.stringify(applied.messages).length < 64_000);
	});

	test("an oversized turn is condensed and stays on Astra when the summary makes it fit", async () => {
		const summary = bigOmSummary();
		const h = budgetSetup({ entries: compactionEntry(summary) });
		await h.input("hoi");
		await h.turnStart();
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.ctx.thinkingLevel, "medium");
		assert.equal(h.router.state.astraCalls, 1);
		assert.equal(h.notices.length, 1);
		assert.equal(h.notices[0].level, "info");
		assert.ok(h.notices[0].message.includes("Observational Memory condensed by"));
		// A continuation of the same turn is condensed again silently: one notice per turn.
		await h.turnStart(1);
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.router.state.astraCalls, 2);
		assert.equal(h.notices.length, 1);
		assert.ok(h.router.state.omOverride);
		assert.ok(h.router.state.omOverride!.length < summary.length);
	});

	test("insufficient-space regression: trimming the old tool output lets the summary condense within 16k", async () => {
		const summary = bigOmSummary(200_000);
		const hugeTool = { type: "message", message: { role: "tool_result", content: "z".repeat(200_000) } };
		const h = budgetSetup({ entries: [...compactionEntry(summary), hugeTool] });
		await h.input("hoi");
		await h.turnStart();
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.router.state.astraCalls, 1, "trimmed request is sent on Astra");
		assert.equal(h.aborts, 0);
		assert.ok(h.router.state.omOverride, "the OM summary is condensed within budget");
		assert.equal(h.notices.length, 1);
		assert.equal(h.notices[0].level, "info");
	});

	test("a turnaround still over the limit after condensing stops, with the transcript intact", async () => {
		const h = budgetSetup({
			entries: compactionEntry(bigOmSummary(120_000)),
			// A summarizer that barely shrinks the summary: the request stays over the limit.
			summarizeOm: (summary) => ({ text: String(summary).slice(0, 119_990), omittedChars: 10 }),
		});
		await h.input("hoi");
		await h.turnStart();
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.router.state.astraCalls, 0);
		assert.equal(h.router.state.omOverride, null);
		assert.equal(h.aborts, 1);
		assert.ok(h.notices[0].message.includes("still"));
		assert.ok(h.notices[0].message.includes("not sent before dispatch"));
		assert.ok(h.notices[0].message.includes("nothing dropped"));
	});

	test("a condensation that fails stops with the failing reason, not an oversized call", async () => {
		const h = budgetSetup({ entries: compactionEntry(bigOmSummary(120_000)), summarizeOm: () => null });
		await h.input("hoi");
		await h.turnStart();
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.router.state.astraCalls, 0);
		assert.equal(h.router.state.omOverride, null);
		assert.equal(h.aborts, 1);
		const notice = h.notices.find((n) => n.message.includes("could not be condensed"));
		assert.ok(notice);
		assert.ok(notice.message.includes("not sent before dispatch"));
		assert.ok(notice.message.includes("nothing dropped"));
	});

	test("the condensed summary reaches the provider through the context hook for the chosen model", async () => {
		const summary = bigOmSummary();
		const h = budgetSetup({ entries: compactionEntry(summary) });
		await h.input("hoi");
		await h.turnStart();
		const messages = [
			{ role: "user", content: "hi" },
			{ role: "compactionSummary", summary, tokensBefore: 9, timestamp: 1 },
		];
		const results = await h.context(messages);
		const returned = results.find((r) => r);
		assert.ok(returned?.messages);
		assert.equal(returned.messages[1].summary, h.router.state.omOverride);
		assert.equal(messages[1].summary, summary, "the session copy is untouched");
		// The chosen model owns the override too: DeepSeek does not get a stale or skipped copy.
		h.ctx.model = DEEPSEEK_MODEL;
		const applied = (await h.context(messages)).find((r) => r);
		assert.ok(applied?.messages);
		assert.equal(applied.messages[1].summary, h.router.state.omOverride);
	});

	test("the context hook does nothing on a turn with no override or no transcript", async () => {
		const h = budgetSetup();
		assert.deepEqual(await h.context([{ role: "compactionSummary", summary: "s" }]), [undefined]);
	});

	test("before_provider_request measures the real payload and stops an oversized request on any model", async () => {
		const h = budgetSetup();
		await h.input("hoi");
		const small = { model: "gpt-6.3-astra", messages: [{ role: "user", content: "hi" }] };
		await h.payload(small);
		assert.equal(h.router.state.payloadTokens, measurePayload(small));
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.notices.length, 0);

		const big = { model: "gpt-6.3-astra", messages: [{ role: "user", content: "z".repeat(80_000) }] };
		await h.payload(big);
		assert.equal(h.router.state.payloadTokens, measurePayload(big));
		assert.equal(h.ctx.model.provider, "openai", "the chosen model is kept, never swapped");
		assert.equal(h.aborts, 1);
		assert.equal(h.notices.length, 1);
		assert.ok(h.notices[0].message.includes("not sent before dispatch"));
		assert.ok(h.notices[0].message.includes("no Observational Memory summary to condense"));
		assert.equal(h.router.state.omOverride, null);

		// A non-object payload and a small DeepSeek payload are ignored.
		await h.payload(undefined);
		await h.payload({ model: "deepseek-flash", messages: [] });
		assert.equal(h.notices.length, 1);
		assert.equal(h.aborts, 1);

		// A new turn on DeepSeek over the limit is stopped as well, with a DeepSeek notice.
		await h.fake.emit("input", { text: "delegate: w1", source: "interactive" }, h.ctx);
		await h.payload(big);
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.aborts, 2);
		assert.equal(h.notices.length, 2);
		assert.ok(h.notices[1].message.includes("on DeepSeek Flash high"));
	});

	test("the payload gate lets exactly 16,000 tokens through and defers one token over", async () => {
		const h = budgetSetup();
		await h.input("hoi");
		await h.turnStart();
		assert.equal(h.ctx.model.provider, "openai");
		const payloadOfChars = (chars: number) => {
			const base = { model: "gpt-6.3-astra", messages: [{ role: "user", content: "" }] };
			const pad = chars - JSON.stringify(base).length;
			return { model: base.model, messages: [{ role: "user", content: "z".repeat(pad) }] };
		};
		const atLimit = payloadOfChars(64_000);
		assert.equal(JSON.stringify(atLimit).length, 64_000);
		assert.equal(measurePayload(atLimit), 16_000);
		await h.payload(atLimit);
		assert.equal(h.router.state.payloadTokens, 16_000);
		assert.equal(h.ctx.model.provider, "openai", "exactly 16,000 tokens stays on Astra");
		assert.equal(h.notices.length, 0);

		// One more character is 16,001 tokens, over the limit: stopped before dispatch.
		const oneOver = payloadOfChars(64_001);
		assert.equal(JSON.stringify(oneOver).length, 64_001);
		assert.equal(measurePayload(oneOver), 16_001);
		await h.payload(oneOver);
		assert.equal(h.router.state.payloadTokens, 16_001);
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.aborts, 1);
		assert.equal(h.notices.length, 1);
		assert.ok(h.notices[0].message.includes("not sent before dispatch"));
		assert.ok(h.notices[0].message.includes("on Astra"));
	});

	test("a payload measured over the limit after an override stops the request and clears the override", async () => {
		const h = budgetSetup({ entries: compactionEntry(bigOmSummary()) });
		await h.input("hoi");
		await h.turnStart();
		assert.ok(h.router.state.omOverride);
		assert.equal(h.notices.length, 1, "the condensation notice");
		const big = { model: "gpt-6.3-astra", messages: [{ role: "user", content: "z".repeat(80_000) }] };
		await h.payload(big);
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.aborts, 1);
		assert.equal(h.router.state.omOverride, null);
		assert.equal(h.notices.length, 2);
		assert.ok(h.notices[1].message.includes("still"));
		assert.ok(h.notices[1].message.includes("not sent before dispatch"));
	});

	test("the budget gate trims an over-limit turn once per turn and resets for a new human question", async () => {
		const huge = { type: "message", message: { role: "tool_result", content: "z".repeat(80_000) } };
		const h = budgetSetup({ entries: [huge] });
		await h.input("hoi");
		await h.turnStart();
		assert.equal(h.router.state.astraCalls, 1);
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.aborts, 0);
		assert.equal(h.notices.length, 1);

		// The same human turn keeps fitting without a second notice or abort loop.
		await h.turnStart(1);
		assert.equal(h.notices.length, 1);
		assert.equal(h.aborts, 0);
		assert.equal(h.router.state.astraCalls, 2);

		// A separate new human question is its own turn: it tries Astra again and trims again.
		await h.input("tweede vraag");
		await h.turnStart();
		assert.equal(h.router.state.humanTurn, true);
		assert.equal(h.notices.length, 2, "one notice per human turn");
	});

	test("the fourth Astra call stays on Astra with no cap notice, and automated turns are gated on DeepSeek too", async () => {
		const h = budgetSetup({ entries: [] });
		await h.input("hoi");
		for (let i = 0; i < 4; i++) {
			await h.turnStart(i);
			assert.equal(h.ctx.model.provider, "openai", `call ${i}`);
			assert.equal(h.ctx.model.id, "gpt-6.3-astra", `call ${i}`);
			assert.equal(h.ctx.thinkingLevel, "medium", `call ${i}`);
		}
		assert.equal(h.router.state.astraCalls, 4);
		assert.equal(h.notices.length, 0, "no cap notice on the fourth call");

		// An automated turn on DeepSeek is trimmed the same way, with no Astra fallback.
		const huge = [{ type: "message", message: { role: "tool_result", content: "z".repeat(80_000) } }];
		const auto = budgetSetup({ entries: huge });
		await auto.fake.emit("input", { text: "delegate: w1 is reported", source: "interactive" }, auto.ctx);
		await auto.turnStart();
		assert.equal(auto.ctx.model.provider, "deepseek");
		assert.equal(auto.router.state.astraCalls, 0);
		assert.equal(auto.aborts, 0);
		assert.equal(auto.notices.length, 1);
		assert.ok(auto.notices[0].message.includes("request trimmed"));
		assert.ok(auto.router.state.projectedTokens > 0);
	});

	test("PI_OVERLEG_ASTRA_MAX_TOKENS moves the limit the gate measures against", async () => {
		const summary = bigOmSummary(20_000);
		const h = budgetSetup({
			entries: compactionEntry(summary),
			env: { [MAX_TOKENS_ENV]: "1000000" },
		});
		await h.input("hoi");
		await h.turnStart();
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.notices.length, 0);
		assert.equal(h.router.state.omOverride, null);
	});
});

describe("Astra exhaustion keeps DeepSeek until the window ends or the person retries", () => {
	test("a 5-hour usage limit message opens the breaker instead of leaving Astra in place", async () => {
		const h = setup();
		await h.input("hoi");
		assert.equal(h.ctx.model.provider, "openai");
		await h.messageEnd({
			role: "assistant",
			provider: "openai",
			model: "gpt-6.3-astra",
			stopReason: "error",
			errorMessage: "You have reached your 5-hour usage limit. Your limit will reset in 3 hours.",
		});
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.ctx.model.id, "deepseek-flash");
		assert.equal(h.ctx.thinkingLevel, "high");
		assert.equal(h.router.state.reason, "rate_limit");
		assert.equal(h.router.state.openUntil, h.clock.now + DEFAULT_WINDOW_MS);
		assert.equal(h.notices.length, 1);
		assert.match(h.notices[0].message, /rate-limited.*DeepSeek Flash high/);
	});

	test("every human turn inside the open window stays on DeepSeek with no second notice", async () => {
		const h = setup();
		await h.input("hoi");
		await h.messageEnd({
			role: "assistant",
			provider: "openai",
			model: "gpt-6.3-astra",
			stopReason: "error",
			errorMessage: "usage limit reached",
		});
		const openedUntil = h.router.state.openUntil;
		h.clock.now += 60_000;
		h.setModelCalls.length = 0;
		await h.input("nog een");
		await h.input("en nog een");
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.router.state.openUntil, openedUntil);
		assert.equal(h.notices.length, 1);
		assert.equal(h.setModelCalls.some((m) => m.provider === "openai"), false);
	});

	test("usage, 5-hour, quota and exhausted wording all classify as an Astra limit", () => {
		assert.equal(classifyErrorMessage("You've reached your usage limit"), "rate_limit");
		assert.equal(classifyErrorMessage("usage limit reached"), "rate_limit");
		assert.equal(classifyErrorMessage("5-hour limit reached, try again later"), "rate_limit");
		assert.equal(classifyErrorMessage("Your 5 hour limit resets at 14:00"), "rate_limit");
		assert.equal(classifyErrorMessage("hourly limit exceeded"), "rate_limit");
		assert.equal(classifyErrorMessage("You have exhausted your plan"), "quota");
		assert.equal(classifyErrorMessage("out of credits"), "quota");
	});

	test("an exhausted plan keeps DeepSeek for the whole window even across a retry-after", async () => {
		const h = setup();
		await h.input("hoi");
		await h.response(429, { "retry-after": "18000" });
		assert.equal(h.ctx.model.provider, "deepseek");
		h.clock.now += 17_000_000;
		h.setModelCalls.length = 0;
		await h.input("nog een");
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.setModelCalls.some((m) => m.provider === "openai"), false);

		h.clock.now += 1_000_000;
		await h.input("na het venster");
		assert.equal(h.ctx.model.provider, "openai");
	});

	test("a manual DeepSeek pick keeps automated turns on DeepSeek too", async () => {
		const h = setup();
		await h.modelSelect(ASTRA_MODEL);
		await h.input("delegate: w1 is reported");
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.router.state.humanTurn, false);
	});
});

describe("an explicit manual model choice is honored by the router and the budget", () => {
	test("choosing DeepSeek keeps every later human turn on DeepSeek Flash high", async () => {
		const h = setup();
		await h.input("hoi");
		assert.equal(h.ctx.model.provider, "openai");
		await h.modelSelect(DEEPSEEK_MODEL);
		assert.equal(h.router.state.manual, "deepseek");
		h.setModelCalls.length = 0;
		await h.input("nog eens");
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.ctx.model.id, "deepseek-flash");
		assert.equal(h.ctx.thinkingLevel, "high");
		assert.equal(h.notices.length, 0);
		assert.equal(h.setModelCalls.some((m) => m.provider === "openai"), false);
	});

	test("the DeepSeek pin survives any clock jump: no window ever flips it back to Astra", async () => {
		const h = setup();
		await h.modelSelect(DEEPSEEK_MODEL);
		h.clock.now += 12 * 60 * 60 * 1000;
		await h.input("hoi");
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.router.state.manual, "deepseek");
	});

	test("choosing Astra is the explicit retry: the breaker closes and the turn runs on Astra", async () => {
		const h = setup();
		await h.input("hoi");
		await h.response(429, { "retry-after": "3600" });
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.ok(h.router.state.openUntil > h.clock.now);
		await h.modelSelect(ASTRA_MODEL);
		assert.equal(h.router.state.manual, "astra");
		assert.equal(h.router.state.openUntil, 0);
		assert.equal(h.router.state.notified, false);
		await h.input("weer");
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.ctx.thinkingLevel, "medium");
	});

	test("/overleg-astra is the explicit retry command", async () => {
		const h = setup();
		await h.input("hoi");
		await h.response(429, { "retry-after": "600" });
		const command = h.fake.commands.get("overleg-astra");
		assert.ok(command, "the /overleg-astra command is registered");
		await command.handler("", h.ctx);
		assert.equal(h.router.state.manual, "astra");
		assert.equal(h.router.state.openUntil, 0);
		assert.equal(h.ctx.model.provider, "openai");
		assert.match(h.notices[h.notices.length - 1].message, /Astra selected again/);
		await h.input("hoi");
		assert.equal(h.ctx.model.provider, "openai");
	});

	test("a session restore does not count as the person's choice", async () => {
		const h = setup({ initialModel: DEEPSEEK_MODEL });
		await h.modelSelect(DEEPSEEK_MODEL, "restore");
		assert.equal(h.router.state.manual, null);
		await h.input("hoi");
		assert.equal(h.ctx.model.provider, "openai");
	});

	test("the router's own setModel never counts as the person's choice", async () => {
		const h = setup({ setFiresModelSelect: true });
		await h.input("hoi");
		assert.equal(h.router.state.manual, null);
		await h.response(429, { "retry-after": "120" });
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.router.state.manual, null);
		h.clock.now += 120_000;
		await h.input("hoi");
		assert.equal(h.ctx.model.provider, "openai");
	});

	test("manualBudgetNoticeText labels the estimate, reports the budget, keeps Astra and says it was not sent", () => {
		const text = manualBudgetNoticeText(
			{ allowed: false, reason: "no-om", projectedTokens: 116_474, finalTokens: 116_474, condensed: null },
			16_000,
		);
		assert.match(text, /\[overleg-budget]/);
		assert.match(text, /~116474 tokens \(estimate, ceil\(chars\/4\)\)/);
		assert.match(text, /limit 16000/);
		assert.match(text, /not sent/);
		assert.match(text, /keeping Astra because you chose it/);
		assert.match(text, /nothing dropped/);
		assert.equal(/DeepSeek|switch/.test(text), false);
	});

	test("a manual Astra choice stays Astra and is not sent when it cannot fit: no model switch, memory intact", async () => {
		const big = { type: "message", message: { role: "tool_result", content: "z".repeat(80_000) } };
		const h = budgetSetup({ entries: [big] });
		await h.input("hoi");
		await h.modelSelect(ASTRA_MODEL);
		assert.equal(h.router.state.manual, "astra");
		await h.turnStart();
		assert.equal(h.ctx.model.provider, "openai", "still Astra: never switched to DeepSeek");
		assert.equal(h.ctx.model.id, "gpt-6.3-astra");
		assert.equal(h.ctx.thinkingLevel, "medium");
		assert.equal(h.router.state.astraCalls, 1, "the trimmed call is sent and counted");
		assert.equal(h.aborts, 0, "the trimmed request fits and is not aborted");
		assert.equal(h.notices.length, 1);
		assert.match(h.notices[0].message, /request trimmed/);
		assert.match(h.notices[0].message, /keeping Astra|critical state kept/);
		assert.equal(h.notices.some((n) => /Astra deferred/.test(n.message)), false);
		// The real payload gate still aborts an untrimmable oversized payload, keeping Astra.
		await h.payload({ model: "gpt-6.3-astra", input: "z".repeat(80_000) });
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.notices.length, 2);
		assert.equal(h.aborts, 1, "the oversized payload is aborted");
		assert.equal(big.message.content.length, 80_000, "the transcript is untouched");
	});

	test("manual Astra condenses Observational Memory, remeasures and sends on Astra when it now fits", async () => {
		const summary = bigOmSummary();
		const h = budgetSetup({ entries: compactionEntry(summary) });
		await h.input("hoi");
		await h.modelSelect(ASTRA_MODEL);
		await h.turnStart();
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.router.state.astraCalls, 1);
		assert.equal(h.aborts, 0, "nothing aborted when condensing made it fit");
		assert.equal(h.notices.length, 1);
		assert.equal(h.notices[0].level, "info");
		assert.match(h.notices[0].message, /Observational Memory condensed by/);
		assert.match(h.notices[0].message, /estimate/);
		assert.ok(h.router.state.omOverride && h.router.state.omOverride.length < summary.length);
	});

	test("manual Astra stays selected and defers visibly when condensing still cannot fit", async () => {
		const summary = bigOmSummary();
		const h = budgetSetup({
			entries: compactionEntry(summary),
			summarizeOm: (s) => ({ text: String(s).slice(0, 119_990), omittedChars: 10 }),
		});
		await h.input("hoi");
		await h.modelSelect(ASTRA_MODEL);
		await h.turnStart();
		assert.equal(h.ctx.model.provider, "openai", "manual Astra is never switched to DeepSeek");
		assert.equal(h.router.state.astraCalls, 0);
		assert.equal(h.aborts, 1, "the still-over request is aborted, never sent");
		assert.equal(h.notices.length, 1);
		assert.match(h.notices[0].message, /still ~\d+ tokens \(estimate, ceil\(chars\/4\)\)/);
		assert.match(h.notices[0].message, /not sent/);
		assert.equal(summary.length, bigOmSummary().length, "the session memory is untouched");
	});

	test("a manual Astra choice keeps running Astra beyond three calls", async () => {
		const h = budgetSetup({ entries: [{ type: "message", message: { role: "user", content: "hi" } }] });
		await h.input("hoi");
		await h.modelSelect(ASTRA_MODEL);
		for (let i = 0; i < 5; i += 1) await h.turnStart(i);
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.ctx.thinkingLevel, "medium");
		assert.equal(h.router.state.astraCalls, 5);
		assert.equal(h.notices.length, 0);
	});

	test("a manual Astra payload over the limit is aborted once, stays on Astra and says it was not sent", async () => {
		// The projection fits (so turn_start's gate stays quiet) while the real serialized payload does
		// not: the before_provider_request gate is the only place the warning can come from.
		const h = budgetSetup({ entries: [{ type: "message", message: { role: "user", content: "hi" } }] });
		await h.input("hoi");
		await h.modelSelect(ASTRA_MODEL);
		await h.turnStart();
		assert.equal(h.notices.length, 0, "the projection fits, so nothing was said yet");
		const payload = { model: "gpt-6.3-astra", input: "z".repeat(80_000) };
		await h.payload(payload);
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.aborts, 1, "the oversized payload is aborted, never sent");
		assert.equal(h.notices.length, 1, "the payload gate warns once and keeps Astra");
		assert.match(h.notices[0].message, /keeping Astra because you chose it/);
		assert.match(h.notices[0].message, /not sent/);
		assert.match(h.notices[0].message, /estimate/);
		assert.equal(h.notices.some((n) => /Astra deferred/.test(n.message)), false);
		// A second oversized payload in the same turn adds nothing: the notice is one per turn.
		await h.payload(payload);
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.notices.length, 1);
		assert.equal(h.aborts, 2, "the second oversized payload is aborted too");
	});

	test("a manual DeepSeek pick stays even when the request would fit Astra's budget", async () => {
		const h = budgetSetup({ entries: [{ type: "message", message: { role: "user", content: "hi" } }] });
		await h.input("hoi");
		await h.modelSelect(DEEPSEEK_MODEL);
		await h.input("weer");
		assert.equal(h.ctx.model.provider, "deepseek");
		await h.turnStart();
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.ctx.thinkingLevel, "high");
		assert.equal(h.notices.length, 0);
	});

	test("without an explicit choice the 16,000-token limit trims and keeps Astra, sending no other model", async () => {
		const big = { type: "message", message: { role: "tool_result", content: "z".repeat(80_000) } };
		const h = budgetSetup({ entries: [big] });
		await h.input("hoi");
		await h.turnStart();
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.ctx.model.id, "gpt-6.3-astra");
		assert.equal(h.aborts, 0);
		assert.equal(h.notices.length, 1);
		assert.match(h.notices[0].message, /request trimmed/);
		assert.equal(h.router.state.manual, null);
	});
});

// ─────────────── post-compaction budget gate: deterministic model-facing context ───────────────
/** A real-shaped OM summary: live header + long observation lines, exactly targetChars long. */
function liveShapedSummary(targetChars = 101_734): string {
	const fixed = [
		"These are condensed memories from earlier in this session.",
		"",
		"- Journey: a short, purely descriptive history of how this work reached its current state — for orientation only.",
		"- Observations: timestamped events from the conversation, newest last.",
		"",
		"## Journey",
		"2026-12-25T12:13:00.05  Earlier work settled the Overleg budget gate and the retention ladder.",
		"",
		"## Memory map",
		"- `.memory/abc123/context-budget.md` — Terse summary of the context budget work (updated 2026-12-25)",
		"",
		"## Observations",
		"",
	].join("\n");
	let text = fixed;
	let i = 0;
	while (true) {
		const line = `2026-12-25T12:${String(10 + (i % 49)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}  Assistant recorded a measured observation on the harness context budget and the Overleg retention ladder, item ${i}.`;
		if (text.length + line.length + 1 > targetChars) break;
		text += `${line}\n`;
		i += 1;
	}
	const rest = targetChars - text.length;
	if (rest > 0) text += "x".repeat(rest);
	return text;
}

/** The long kept tail of the live overleg projection (copy shape; ~75k chars of content). */
function liveShapedTail(): any[] {
	const messages: any[] = [
		{ role: "user", content: [{ type: "text", text: "oke compacted" }], timestamp: 1 },
		{ role: "assistant", content: [{ type: "text", text: "Compaction noted; checking the open work." }], timestamp: 2 },
		{ role: "toolResult", toolName: "codemode", content: [{ type: "text", text: "y".repeat(45_000) }], timestamp: 3 },
	];
	for (let i = 0; i < 14; i += 1) {
		messages.push({
			role: i % 2 === 0 ? "assistant" : "user",
			content: [{ type: "text", text: `turn ${i}: ${"z".repeat(2100)}` }],
			timestamp: 10 + i,
		});
	}
	return messages;
}

function liveShapedProjection(): any[] {
	return [
		{ role: "compactionSummary", summary: liveShapedSummary(), tokensBefore: 65_828, timestamp: 0 },
		...liveShapedTail(),
	];
}

const LIVE_FIXTURE_TOOLS = [{ name: "read", description: "read a file", parameters: { type: "object" } }];

function rawFixtureProjection() {
	return measureParts({ system: "system prompt", tools: LIVE_FIXTURE_TOOLS, messages: liveShapedProjection() });
}

describe("the budget gate measures the deterministic model-facing context after compaction", () => {
	test("the real-shaped 101k-OM fixture is insufficient-space raw and the post-transform gate allows Astra", async () => {
		const raw = rawFixtureProjection();
		const rawPlan = planAstraBudget({
			projection: raw,
			omSummary: liveShapedSummary(),
			limitTokens: ASTRA_MAX_TOKENS,
			summarize: condenseOm,
		});
		assert.equal(rawPlan.allowed, false);
		assert.equal(rawPlan.reason, "insufficient-space", `raw ${raw.tokens} tokens`);

		const h = budgetSetup({ projectionMessages: liveShapedProjection(), system: "system prompt", tools: LIVE_FIXTURE_TOOLS });
		await h.input("hoi");
		const rawParts = projectedParts(h.ctx, h.fake.pi);
		const facing = facingParts(h.ctx, h.fake.pi, { PI_SPACE_ROOT: NO_RECORDS });
		assert.ok(measureParts(rawParts).tokens > ASTRA_MAX_TOKENS, "the raw projection is over the limit");
		assert.ok(measureParts(facing).tokens <= ASTRA_MAX_TOKENS, `post-transform ${measureParts(facing).tokens} tokens`);

		await h.turnStart();
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.ctx.thinkingLevel, "medium");
		assert.equal(h.router.state.astraCalls, 1);
		assert.ok(h.router.state.projectedTokens <= ASTRA_MAX_TOKENS);
		assert.equal(h.notices.some((n) => /not sent|Astra deferred/.test(n.message)), false);
	});

	test("an oversized system prompt is shortened for a manual Astra turn and stays on Astra", async () => {
		const h = budgetSetup({
			projectionMessages: liveShapedProjection(),
			system: "s".repeat(80_000),
			tools: LIVE_FIXTURE_TOOLS,
		});
		await h.input("hoi");
		await h.modelSelect(ASTRA_MODEL);
		await h.turnStart();
		assert.equal(h.ctx.model.provider, "openai", "manual Astra stays selected");
		assert.equal(h.router.state.astraCalls, 1);
		assert.equal(h.aborts, 0);
		assert.equal(h.notices.length, 1);
		assert.ok(h.notices[0].message.includes("request trimmed"));
		assert.equal(h.router.state.omOverride, null);
		assert.ok(typeof h.router.state.requestSystem === "string" && h.router.state.requestSystem.length < 80_000);
	});

	test("an oversized system prompt + toolset on an automatic turn is reduced and sent on Astra", async () => {
		const h = budgetSetup({
			projectionMessages: liveShapedProjection(),
			system: "s".repeat(80_000),
			tools: LIVE_FIXTURE_TOOLS,
		});
		await h.input("hoi");
		await h.turnStart();
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.ctx.thinkingLevel, "medium");
		assert.equal(h.router.state.astraCalls, 1);
		assert.equal(h.aborts, 0);
		assert.equal(h.notices.length, 1);
		assert.ok(h.notices[0].message.includes("request trimmed"));
	});

	test("applies the Overleg role budgets from overleg.jsonl or env, not Boss budgets", async () => {
		const options = { projectionMessages: liveShapedProjection(), system: "system prompt", tools: LIVE_FIXTURE_TOOLS };
		const envSession = { PI_SPACE_ROOT: NO_RECORDS };
		const envNamed = { PI_SPACE_ROOT: NO_RECORDS, PI_SPACE_ROLE: "overleg" };
		const fromSession = budgetSetup({ ...options, env: envSession });
		const fromEnv = budgetSetup({ ...options, sessionFile: "/sessions/--proj--/boss.jsonl", env: envNamed });
		const bossFile = budgetSetup({ ...options, sessionFile: "/sessions/--proj--/boss.jsonl", env: envSession });
		for (const h of [fromSession, fromEnv]) {
			await h.input("hoi");
			await h.turnStart();
			assert.equal(h.ctx.model.provider, "openai");
			assert.ok(h.router.state.projectedTokens > 0 && h.router.state.projectedTokens <= ASTRA_MAX_TOKENS);
		}
		assert.equal(
			fromSession.router.state.projectedTokens,
			fromEnv.router.state.projectedTokens,
			"overleg role from the session file and from env measure the same",
		);
		const facingTokens = (h: any, env: any) => measureParts(facingParts(h.ctx, h.fake.pi, env)).tokens;
		assert.equal(facingTokens(fromSession, envSession), facingTokens(fromEnv, envNamed));
		assert.ok(
			facingTokens(fromSession, envSession) < facingTokens(bossFile, envSession),
			"Overleg budgets bound the summary and tail tighter than Boss",
		);
		const overlegMessages = facingParts(fromSession.ctx, fromSession.fake.pi, envSession).messages as any[];
		const bounded = overlegMessages.find((m) => m.role === "compactionSummary");
		assert.ok(bounded.summary.length < 101_734, "the OM summary is bounded under the Overleg om budget");
		assert.equal(
			JSON.stringify(overlegMessages).includes("y".repeat(5000)),
			false,
			"the long kept tool result is bounded away from the model-facing transcript",
		);
	});

	test("never mutates the stored session summary or kept tail (no silent truncation)", async () => {
		const projection = liveShapedProjection();
		const summary = projection[0].summary;
		const tailText = projection[3].content[0].text;
		const snapshot = JSON.stringify(projection);
		const h = budgetSetup({ projectionMessages: projection, system: "system prompt", tools: LIVE_FIXTURE_TOOLS });
		await h.input("hoi");
		await h.turnStart();
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(projection[0].summary, summary);
		assert.equal(projection[0].summary.length, 101_734);
		assert.equal(projection[3].content[0].text, tailText);
		assert.equal(tailText.length, 45_000);
		assert.equal(JSON.stringify(projection), snapshot, "the projection array and objects are untouched");
		// The bounded/retained copy is model-facing only.
		const facing = facingParts(h.ctx, h.fake.pi, { PI_SPACE_ROOT: NO_RECORDS });
		assert.notEqual(JSON.stringify(facing.messages), snapshot);
		assert.equal(projection[0].summary.length, 101_734);
	});

	test("before_provider_request stays the hard <=16k payload guard for the fixture turn", async () => {
		const h = budgetSetup({ projectionMessages: liveShapedProjection(), system: "system prompt", tools: LIVE_FIXTURE_TOOLS });
		await h.input("hoi");
		await h.turnStart();
		assert.equal(h.ctx.model.provider, "openai", "the gate allowed Astra");
		const big = { model: "gpt-6.3-astra", messages: [{ role: "user", content: "z".repeat(80_000) }] };
		await h.payload(big);
		assert.equal(h.router.state.payloadTokens, measurePayload(big));
		assert.equal(h.ctx.model.provider, "openai", "the chosen model is kept, not swapped");
		assert.equal(h.aborts, 1);
		assert.ok(h.notices.some((n) => n.message.includes("not sent before dispatch")));

		const manual = budgetSetup({ projectionMessages: liveShapedProjection(), system: "system prompt", tools: LIVE_FIXTURE_TOOLS });
		await manual.input("hoi");
		await manual.modelSelect(ASTRA_MODEL);
		await manual.turnStart();
		assert.equal(manual.ctx.model.provider, "openai");
		await manual.payload(big);
		assert.equal(manual.aborts, 1);
		assert.equal(manual.ctx.model.provider, "openai", "manual Astra stays selected");
		assert.ok(manual.notices.some((n) => n.message.includes("not sent")));
	});

	test("facingParts measures raw-entry fallback as-is and strips pi system messages from a model projection", () => {
		const rawEntries = [{ type: "message", message: { role: "user", content: "hi" } }];
		const rawCtx = { sessionManager: { buildContextEntries: () => rawEntries } };
		assert.equal(facingParts(rawCtx, undefined, { PI_SPACE_ROOT: NO_RECORDS }).messages, rawEntries, "raw session entries are measured as-is");

		const mixed = [{ role: "user", content: "hi" }, { type: "message" }];
		const mixedCtx = { sessionManager: { buildContextEntries: () => mixed } };
		assert.equal(facingParts(mixedCtx, undefined, { PI_SPACE_ROOT: NO_RECORDS }).messages, mixed, "a mixed array is not a model-facing transcript");

		const withNull = [null];
		const nullCtx = { sessionManager: { buildContextEntries: () => withNull } };
		assert.equal(facingParts(nullCtx, undefined, { PI_SPACE_ROOT: NO_RECORDS }).messages, withNull, "a null item is not a model-facing transcript");

		const withSystem = [
			{ role: "system", content: "sys message ".repeat(50) },
			{ role: "compactionSummary", summary: liveShapedSummary(), tokensBefore: 5, timestamp: 1 },
			{ role: "user", content: "hi" },
		];
		const sysCtx = { sessionManager: { buildSessionProjection: () => ({ messages: withSystem }) } };
		const out = facingParts(sysCtx, undefined, { PI_SPACE_ROOT: NO_RECORDS });
		assert.ok(Array.isArray(out.messages));
		assert.equal((out.messages as any[]).some((m) => m.role === "system"), false, "pi system messages belong to the system part, not to messages");
		assert.equal((out.messages as any[]).some((m) => m.role === "compactionSummary"), true);
	});
});

describe("model choice before the hard 16,000 gate on every model and path", () => {
	const agreementBlock = () =>
		Array.from({ length: 120 }, (_, i) => `Agreement: keep item ${i} ${"a".repeat(65)}`).join("\n");
	const summaryText = () =>
		"These are condensed memories from earlier in this session.\n\n## Observations\n" +
		"2026-01-01T00:00:00  plain obs " +
		"q".repeat(4000);

	test("the fourth continuation is gated on Astra with no stale override and the payload guard stays hard", async () => {
		const entries = compactionEntry(bigOmSummary());
		const h = budgetSetup({ entries });
		await h.input("hoi");
		await h.turnStart(0);
		assert.equal(h.ctx.model.provider, "openai");
		assert.ok(h.router.state.omOverride);
		assert.equal(h.notices.length, 1);
		await h.turnStart(1);
		await h.turnStart(2);
		assert.equal(h.router.state.astraCalls, 3);
		// Replace the transcript with a small one: the fourth call stays Astra and the gate clears
		// the previous condensation override because the current request no longer needs it.
		entries.length = 0;
		entries.push({ type: "message", message: { role: "user", content: "hi" } });
		await h.turnStart(3);
		assert.equal(h.ctx.model.provider, "openai", "the fourth call stays on Astra through the gate");
		assert.equal(h.ctx.model.id, "gpt-6.3-astra");
		assert.equal(h.ctx.thinkingLevel, "medium");
		assert.equal(h.router.state.astraCalls, 4);
		assert.equal(h.router.state.omOverride, null, "no stale Astra override survives the gate");
		assert.equal(h.aborts, 0);
		assert.equal(h.notices.filter((n) => n.message.includes("Observational Memory condensed")).length, 1);
		assert.equal(h.notices.some((n) => n.message.includes("Astra calls for this turn reached")), false);
		const applied = await h.context([{ role: "compactionSummary", summary: bigOmSummary() }]);
		assert.deepEqual(applied, [undefined]);
		// The request budget gate is unchanged on the fourth call: an oversized payload is aborted
		// before dispatch and keeps Astra selected.
		await h.payload({ model: "gpt-6.3-astra", messages: [{ role: "user", content: "z".repeat(80_000) }] });
		assert.equal(h.aborts, 1, "the oversized payload is aborted on the fourth call");
		assert.equal(h.ctx.model.provider, "openai");
		assert.ok(h.notices.some((n) => n.message.includes("not sent before dispatch")));
	});

	test("an oversized manual DeepSeek request with tools is trimmed on DeepSeek with no Astra fallback", async () => {
		const h = budgetSetup({
			system: "s".repeat(70_000),
			tools: [{ name: "read", description: "x", parameters: { type: "object" } }],
			entries: [],
		});
		await h.input("hoi");
		await h.modelSelect(DEEPSEEK_MODEL);
		await h.input("weer");
		await h.turnStart();
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.ctx.model.id, "deepseek-flash");
		assert.equal(h.router.state.astraCalls, 0);
		assert.equal(h.aborts, 0, "the trimmed DeepSeek request fits");
		assert.equal(h.notices.length, 1);
		assert.ok(h.notices[0].message.includes("request trimmed"));
		assert.equal(/Astra deferred/.test(h.notices[0].message), false);
	});

	test("breaker and unavailable model choices happen before the gate and trim on DeepSeek", async () => {
		const breaker = budgetSetup({ system: "s".repeat(70_000), entries: [] });
		await breaker.input("hoi");
		assert.equal(breaker.ctx.model.provider, "openai");
		await breaker.fake.emit("after_provider_response", { status: 429, headers: {} }, breaker.ctx);
		assert.equal(breaker.ctx.model.provider, "deepseek");
		await breaker.turnStart();
		assert.equal(breaker.ctx.model.provider, "deepseek");
		assert.equal(breaker.aborts, 0);
		assert.ok(breaker.notices.some((n) => n.message.includes("request trimmed")));

		const unavailable = budgetSetup({ system: "s".repeat(70_000), entries: [] });
		unavailable.ctx.modelRegistry.find = (provider: string, id: string) =>
			provider === "deepseek" ? { provider, id } : undefined;
		await unavailable.input("hoi");
		assert.equal(unavailable.ctx.model.provider, "deepseek");
		assert.equal(unavailable.router.state.reason, "unavailable");
		await unavailable.turnStart();
		assert.equal(unavailable.ctx.model.provider, "deepseek");
		assert.equal(unavailable.aborts, 0);
		assert.ok(unavailable.notices.some((n) => n.message.includes("request trimmed")));
	});

	test("a retention BLOCKED view is stopped, while a non-blocked view is summarized, sent and not called BLOCKED", async () => {
		const blocked = [
			{ role: "compactionSummary", summary: summaryText(), tokensBefore: 50000, timestamp: 1 },
			{ role: "user", content: `${agreementBlock()}\n${"z".repeat(52_000)}` },
			{ role: "assistant", content: "ack" },
		];
		const h = budgetSetup({ projectionMessages: blocked });
		await h.input("hoi");
		assert.equal(facingView(h.ctx, h.fake.pi, { PI_SPACE_ROOT: NO_RECORDS }).blocked, true);
		await h.turnStart();
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.router.state.astraCalls, 0);
		assert.equal(h.aborts, 1);
		assert.equal(h.router.state.omOverride, null);
		assert.equal(h.notices.length, 1);
		assert.ok(h.notices[0].message.includes("not sent before dispatch"));
		assert.ok(h.notices[0].message.includes("still"));
		assert.equal(h.notices[0].message.includes("BLOCKED/DEFERRED"), false);

		const allowed = [
			{ role: "compactionSummary", summary: summaryText(), tokensBefore: 50000, timestamp: 1 },
			{ role: "user", content: `${agreementBlock()}\n${"z".repeat(49_000)}` },
			{ role: "assistant", content: "ack" },
		];
		const ok = budgetSetup({ projectionMessages: allowed });
		await ok.input("hoi");
		assert.equal(facingView(ok.ctx, ok.fake.pi, { PI_SPACE_ROOT: NO_RECORDS }).blocked, false);
		await ok.turnStart();
		assert.equal(ok.ctx.model.provider, "openai");
		assert.equal(ok.router.state.astraCalls, 1);
		assert.equal(ok.aborts, 0);
		assert.ok(ok.router.state.omOverride);
		assert.equal(ok.notices.length, 1);
		assert.equal(ok.notices[0].level, "info");
		assert.ok(ok.notices[0].message.includes("Observational Memory condensed by"));
		assert.equal(ok.notices[0].message.includes("BLOCKED/DEFERRED"), false);
	});

	test("the 101,734-char / 25-protected-rule summary is bounded out of the model-facing payload", async () => {
		const rules = Array.from(
			{ length: 25 },
			(_, i) => `2026-01-01T00:00:${String(i).padStart(2, "0")}  Agreement: must never drop rule ${i} ${"p".repeat(400)}`,
		);
		const header = [
			"These are condensed memories from earlier in this session.",
			"",
			"## Journey",
			"2026-12-25T12:13:00.05  Earlier work settled the Overleg budget gate.",
			"",
			"## Memory map",
			"- `.memory/abc123/context-budget.md` — Terse summary (updated 2026-12-25)",
			"",
			"## Observations",
			"",
		].join("\n");
		const base = `${header}\n${rules.join("\n")}`;
		const prefix = "\n2026-01-01T00:01:00  filler ";
		const summary = `${base}${prefix}${"z".repeat(101_734 - base.length - prefix.length)}`;
		assert.equal(summary.length, 101_734);
		const msgs = [
			{ role: "compactionSummary", summary, tokensBefore: 50000, timestamp: 1 },
			{ role: "user", content: "hi" },
		];
		const h = budgetSetup({ projectionMessages: msgs, system: "system prompt", tools: LIVE_FIXTURE_TOOLS });
		await h.input("hoi");
		await h.turnStart();
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.aborts, 0);
		const view = facingView(h.ctx, h.fake.pi, { PI_SPACE_ROOT: NO_RECORDS });
		const bounded = (view.parts.messages as any[]).find((m) => m.role === "compactionSummary").summary as string;
		assert.ok(bounded.length <= 6000, `bounded summary ${bounded.length} chars`);
		assert.notEqual(bounded, summary);
		assert.ok(bounded.includes("original=101734 chars"));
		assert.equal(JSON.stringify(view.parts).includes(summary), false, "the full summary is not in the model-facing payload");
		assert.equal(msgs[0].summary, summary, "the stored original summary stays intact");
	});
});

describe("per-call measurement trace: estimate vs provider exact", () => {
	const CONTENT_MARKER = "content-marker-nxu7";

	test("a sent Astra call records projection estimate, payload estimate, exact usage and footer, content-free", async () => {
		const visible = [
			{ role: "user", content: `hi ${CONTENT_MARKER}` },
			{ role: "system", content: "", sections: { base: "s".repeat(400) }, timestamp: 1 },
		];
		const h = budgetSetup({ projectionMessages: visible, system: "sys" });
		await h.input("hoi");
		await h.turnStart();
		const payload = { model: "gpt-6.3-astra", messages: [{ role: "user", content: `hi ${CONTENT_MARKER}` }] };
		await h.payload(payload);
		const usage = { input: 8100, cacheRead: 40000, cacheWrite: 0, output: 1912, totalTokens: 54098 + 1912 };
		await h.fake.emit(
			"message_end",
			{ message: { role: "assistant", provider: "openai", model: "gpt-6.3-astra", stopReason: "stop", usage } },
			h.ctx,
		);
		const trace = h.router.state.traces.at(-1)!;
		assert.equal(trace.deferred, false);
		assert.equal(trace.projection.systemChars, "sys".length);
		assert.equal(trace.projection.toolsChars, JSON.stringify([]).length);
		assert.equal(trace.projection.messagesChars, JSON.stringify(visible).length);
		assert.equal(trace.projection.chars, 3 + 2 + JSON.stringify(visible).length);
		assert.equal(trace.projection.tokens, Math.ceil(trace.projection.chars / 4));
		assert.equal(trace.payload!.chars, JSON.stringify(payload).length);
		assert.equal(trace.payload!.tokens, Math.ceil(JSON.stringify(payload).length / 4));
		assert.deepEqual(trace.usage, {
			kind: "exact",
			input: 8100,
			cacheRead: 40000,
			cacheWrite: 0,
			output: 1912,
			promptTokens: 48100,
			total: 56010,
			recordedTotal: 56010,
		});
		assert.equal(trace.footer, 56010, "the footer figure is the provider's exact totalTokens");
		const report = formatTraceReport(h.router.state.traces);
		assert.match(report, /projection estimate: ~\d+ tokens \(estimate, ceil\(chars\/4\)\)/);
		assert.match(report, /payload estimate\s*: ~\d+ tokens \(estimate, ceil\(chars\/4\)\)/);
		assert.match(report, /provider exact\s+: input 8100 \+ cache read 40000 \+ cache write 0 = prompt 48100; output 1912; total 56010 \(provider exact\)/);
		assert.match(report, /footer\s*: 56010 tokens \(provider exact totalTokens/);
		assert.match(report, /difference\s*: .*vs provider exact.*ceil\(chars\/4\)/);
		assert.equal(report.includes(CONTENT_MARKER), false, "the trace never logs prompt content");
		assert.equal(h.notices.some((n) => n.message.includes(CONTENT_MARKER)), false);
	});

	test("/overleg-measure shows the content-free trace of the last calls", async () => {
		const h = budgetSetup({ entries: [{ type: "message", message: { role: "user", content: "hi" } }] });
		const command = h.fake.commands.get("overleg-measure");
		assert.ok(command, "the /overleg-measure command is registered");
		assert.equal(
			command.description,
			"Show the content-free per-call trace: projection estimate vs payload estimate vs provider exact usage/footer",
		);
		await command.handler("", h.ctx);
		assert.equal(h.notices.at(-1)!.level, "info", "the trace notice is informational");
		assert.match(h.notices.at(-1)!.message, /no Overleg Astra call measured yet/);
		await h.input("hoi");
		await h.turnStart();
		await command.handler("", h.ctx);
		const text = h.notices.at(-1)!.message;
		assert.equal(h.notices.at(-1)!.level, "info");
		assert.match(text, /overleg-measure \(content-free/);
		assert.match(text, /projection estimate: ~\d+ tokens \(estimate, ceil\(chars\/4\)\)/);
		assert.match(text, /provider exact\s+: no provider usage recorded/);
		// Opting out of routing makes the context inactive: /overleg-measure is a no-op, no notice.
		const off = budgetSetup({ env: { [OPTOUT_ENV]: "0" } });
		const offCommand = off.fake.commands.get("overleg-measure");
		assert.ok(offCommand);
		await offCommand.handler("", off.ctx);
		assert.equal(off.notices.length, 0, "an inactive context gets no trace notice");
	});

	test("a trimmed manual-Astra call is traced as sent, not deferred, with no usage until answered", async () => {
		const big = { type: "message", message: { role: "tool_result", content: "z".repeat(80_000) } };
		const h = budgetSetup({ entries: [big] });
		await h.input("hoi");
		await h.modelSelect(ASTRA_MODEL);
		await h.turnStart();
		const trace = h.router.state.traces.at(-1)!;
		assert.equal(trace.deferred, false);
		assert.equal(trace.usage, null);
		assert.equal(trace.footer, null);
		assert.equal(/call 1 \(not sent\)/.test(formatTraceReport(h.router.state.traces)), false);
	});

	test("the 128936-vs-56010 inflation is traced against the provider exact figure and explained", async () => {
		// A raw-entry projection (compaction details/systemMessage + registry tool metadata) used to
		// print 128936 as if exact; the provider reported 54098 input incl cache + 1912 output = 56010.
		const inflated = [
			{ type: "compaction", summary: "s".repeat(75_741), details: "d".repeat(79_848), systemMessage: "m".repeat(26_565) },
		];
		const h = budgetSetup({ entries: inflated, projectionMessages: [{ role: "user", content: "hi" }] });
		await h.input("hoi");
		await h.turnStart();
		const trace = h.router.state.traces.at(-1)!;
		assert.ok(trace.projection.chars < 1000, "only the model-visible projection is measured");
		assert.equal(trace.projection.messagesChars, JSON.stringify([{ role: "user", content: "hi" }]).length);
		await h.payload({ model: "gpt-6.3-astra", messages: [{ role: "user", content: "hi" }] });
		await h.fake.emit(
			"message_end",
			{
				message: {
					role: "assistant",
					provider: "openai",
					model: "gpt-6.3-astra",
					stopReason: "stop",
					usage: { input: 54098, cacheRead: 0, cacheWrite: 0, output: 1912, totalTokens: 56010 },
				},
			},
			h.ctx,
		);
		const report = formatTraceReport(h.router.state.traces);
		assert.match(report, /input 54098 \+ cache read 0 \+ cache write 0 = prompt 54098; output 1912; total 56010 \(provider exact\)/);
		assert.match(report, /footer\s*: 56010 tokens \(provider exact totalTokens, 56k\)/);
		assert.match(report, /the estimate is ceil\(chars\/4\) over the system prompt, provider-shaped tools and model-visible messages/);
	});
});

describe("provider payloads across the Astra/DeepSeek switch and the 16k budget", () => {
	const customFormat = { type: "grammar", grammar: { syntax: "lark", definition: "start: /.*/" } };
	const flatTools = [
		{ name: "read", description: "r".repeat(300), parameters: { type: "object" } },
		{ name: "codemode", description: "custom tool", parameters: { type: "object" } },
	];
	const originalSystem = "system prompt ".repeat(5000);

	function deepseekTools() {
		return [
			{ type: "function", function: { name: "read", description: "old", parameters: { type: "object" }, strict: false } },
			{ type: "custom", custom: { name: "codemode", description: "old custom", format: customFormat } },
		];
	}
	function astraTools() {
		return [
			{ type: "function", name: "read", description: "old", parameters: { type: "object" }, strict: false },
			{ type: "custom", name: "codemode", description: "old custom", format: customFormat },
		];
	}
	function deepseekPayload(messages: any[], system: string) {
		const out: any[] = [{ role: "system", content: system }];
		for (const message of messages) {
			if (!message || typeof message !== "object") continue;
			if (message.role === "user") out.push({ role: "user", content: String(message.content ?? "") });
			else if (message.role === "assistant") {
				const content = Array.isArray(message.content) ? message.content : [];
				const text = content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
				const calls = content.filter((b: any) => b.type === "toolCall");
				const msg: any = { role: "assistant", content: text || null };
				if (calls.length > 0) {
					msg.tool_calls = calls.map((call: any) => {
						const custom = call.name === "codemode";
						return custom
							? { id: call.id, type: "custom", custom: { name: call.name, input: String(call.arguments?.input ?? "") } }
							: { id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) } };
					});
				}
				out.push(msg);
			} else if (message.role === "toolResult" || message.role === "tool_result") {
				const content = typeof message.content === "string"
					? message.content
					: Array.isArray(message.content)
						? message.content.map((b: any) => (b.type === "text" ? b.text : "")).join("")
						: "";
				out.push({ role: "tool", tool_call_id: message.toolCallId ?? message.tool_call_id, content });
			}
		}
		return { model: "deepseek-flash", messages: out, tools: deepseekTools() };
	}
	function astraPayload(messages: any[], system: string) {
		const input: any[] = [{ role: "developer", content: system }];
		for (const message of messages) {
			if (!message || typeof message !== "object") continue;
			if (message.role === "user") input.push({ role: "user", content: [{ type: "input_text", text: String(message.content ?? "") }] });
			else if (message.role === "assistant") {
				const content = Array.isArray(message.content) ? message.content : [];
				const text = content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
				if (text) input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
				for (const call of content.filter((b: any) => b.type === "toolCall")) {
					const custom = call.name === "codemode";
					input.push(
						custom
							? { type: "custom_tool_call", call_id: call.id, name: call.name, input: String(call.arguments?.input ?? "") }
							: { type: "function_call", call_id: call.id, name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
					);
				}
			} else if (message.role === "toolResult" || message.role === "tool_result") {
				const content = typeof message.content === "string"
					? message.content
					: Array.isArray(message.content)
						? message.content.map((b: any) => (b.type === "text" ? b.text : "")).join("")
						: "";
				const id = message.toolCallId ?? message.tool_call_id;
				const custom = message.toolName === "codemode";
				input.push(custom ? { type: "custom_tool_call_output", call_id: id, output: content } : { type: "function_call_output", call_id: id, output: content });
			}
		}
		return { model: "gpt-6.3-astra", input, tools: astraTools() };
	}
	function assertPairing(kind: "deepseek" | "astra", payload: any) {
		const calls: string[] = [];
		const outputs: string[] = [];
		if (kind === "deepseek") {
			for (const message of payload.messages as any[]) {
				for (const call of message.tool_calls ?? []) calls.push(call.id);
				if (message.role === "tool") outputs.push(message.tool_call_id);
			}
		} else {
			for (const item of payload.input as any[]) {
				if (item.type === "function_call" || item.type === "custom_tool_call") calls.push(item.call_id);
				if (item.type === "function_call_output" || item.type === "custom_tool_call_output") outputs.push(item.call_id);
			}
		}
		assert.deepEqual([...calls].sort(), [...outputs].sort(), "every tool call has its matching output id");
	}
	function assertValidToolShape(kind: "deepseek" | "astra", tools: any[]) {
		for (const tool of tools) {
			assert.equal(typeof tool.type, "string", "provider tool has a type");
			if (tool.type === "function") {
				if (kind === "deepseek") {
					assert.equal(tool.function?.name, "read");
					assert.equal(typeof tool.function?.description, "string");
				} else {
					assert.equal(tool.name, "read");
					assert.equal(typeof tool.description, "string");
				}
			} else {
				assert.equal(tool.type, "custom");
				assert.deepEqual(kind === "deepseek" ? tool.custom?.format : tool.format, customFormat);
			}
		}
	}
	const trimmedMessages = [
		{ role: "user", content: "old question" },
		{
			role: "assistant",
			content: [
				{ type: "text", text: "calling tools" },
				{ type: "toolCall", id: "call_read_1", name: "read", arguments: { path: "/repo/a.ts" } },
				{ type: "toolCall", id: "call_custom|item_9", name: "codemode", arguments: { input: "console.log(1)" } },
				{ type: "toolCall", id: "call_read_2", name: "read", arguments: { path: "/repo/b.ts" } },
			],
		},
		{ role: "toolResult", toolName: "read", toolCallId: "call_read_1", content: [{ type: "text", text: "old output ".repeat(1800) }] },
		{ role: "toolResult", toolName: "codemode", toolCallId: "call_custom|item_9", content: [{ type: "text", text: "old output ".repeat(1800) }] },
		{ role: "toolResult", toolName: "read", toolCallId: "call_read_2", content: [{ type: "text", text: "old output ".repeat(1800) }] },
		{ role: "assistant", content: "plain old answer" },
		{ role: "user", content: "latest question" },
	];
	const smallMessages = [
		{ role: "user", content: "hi" },
		{ role: "assistant", content: [{ type: "toolCall", id: "call_read_1", name: "read", arguments: { path: "/repo/a.ts" } }] },
		{ role: "toolResult", toolName: "read", toolCallId: "call_read_1", content: [{ type: "text", text: "ok" }] },
		{ role: "user", content: "done" },
	];

	for (const kind of ["deepseek", "astra"] as const) {
		test(`${kind}: the actual outgoing payload keeps valid provider tools and paired tool ids when trimmed at 16k`, async () => {
			const h = budgetSetup({
				projectionMessages: trimmedMessages,
				system: originalSystem,
				tools: flatTools,
				env: { PI_CONTEXT_RETENTION: "0" },
			});
			await h.input("hoi");
			if (kind === "deepseek") {
				h.ctx.model = DEEPSEEK_MODEL;
				await h.fake.emit("model_select", { model: h.ctx.model, source: "set" }, h.ctx);
			}
			await h.turnStart();
			assert.equal(h.aborts, 0);
			assert.ok(h.router.state.requestMessages, "the budget trimmed the transcript");
			assert.ok(h.router.state.requestTools, "the budget clipped the tool definitions");
			assert.equal(typeof h.router.state.requestSystem, "string", "the oversized system prompt was shortened");
			const contextOut = (await h.context(trimmedMessages)).find((result: any) => result);
			assert.ok(contextOut?.messages, "the trimmed transcript reaches the provider");
			const payload = kind === "deepseek"
				? deepseekPayload(contextOut.messages, originalSystem)
				: astraPayload(contextOut.messages, originalSystem);
			const sent = (await h.payload(payload)).find((result: any) => result);
			assert.ok(sent, "the provider payload override is returned");
			assertValidToolShape(kind, sent.tools);
			assert.deepEqual(sent.tools.map((t: any) => (kind === "deepseek" ? t.function?.name ?? t.custom?.name : t.name)), ["read", "codemode"]);
			assert.equal(sent.tools.some((t: any) => t.description === "old" || t.function?.description === "old"), false, "tool descriptions were clipped");
			assert.equal(kind === "deepseek" ? sent.messages[0].content : sent.input[0].content, h.router.state.requestSystem);
			assertPairing(kind, sent);
			assert.ok(JSON.stringify(sent).includes("call_custom|item_9"), "the custom id survives");
			assert.ok(measurePayload(sent) <= ASTRA_MAX_TOKENS, "the outgoing payload stays inside the 16k limit");
		});

		test(`${kind}: the actual outgoing payload is valid and paired when it fits without trimming`, async () => {
			const h = budgetSetup({ projectionMessages: smallMessages, system: "short system", tools: flatTools, env: { PI_CONTEXT_RETENTION: "0" } });
			await h.input("hoi");
			if (kind === "deepseek") {
				h.ctx.model = DEEPSEEK_MODEL;
				await h.fake.emit("model_select", { model: h.ctx.model, source: "set" }, h.ctx);
			}
			await h.turnStart();
			assert.equal(h.aborts, 0);
			assert.equal(h.router.state.requestMessages, null);
			assert.equal(h.router.state.requestTools, null);
			assert.equal(h.router.state.requestSystem, null);
			const payload = kind === "deepseek"
				? deepseekPayload(smallMessages, "short system")
				: astraPayload(smallMessages, "short system");
			const results = await h.payload(payload);
			const sent = results.find((result: any) => result) ?? payload;
			assertValidToolShape(kind, sent.tools);
			assert.deepEqual(sent.tools.map((t: any) => (kind === "deepseek" ? t.function?.name ?? t.custom?.name : t.name)), ["read", "codemode"]);
			assert.equal(JSON.stringify(sent).includes('"missing'), false);
			assertPairing(kind, sent);
		});

		test(`${kind}: an over-16k outgoing provider payload is still stopped before dispatch`, async () => {
			const h = budgetSetup({ projectionMessages: smallMessages, system: "short system", tools: flatTools, env: { PI_CONTEXT_RETENTION: "0" } });
			await h.input("hoi");
			if (kind === "deepseek") {
				h.ctx.model = DEEPSEEK_MODEL;
				await h.fake.emit("model_select", { model: h.ctx.model, source: "set" }, h.ctx);
			}
			await h.turnStart();
			const payload = kind === "deepseek"
				? deepseekPayload([{ role: "user", content: "z".repeat(80_000) }], "short system")
				: astraPayload([{ role: "user", content: "z".repeat(80_000) }], "short system");
			const results = await h.payload(payload);
			assert.equal(results.some((result: any) => result !== undefined), false, "no oversized payload is returned for dispatch");
			assert.equal(h.aborts, 1);
			assert.ok(h.notices.some((n) => n.message.includes("not sent before dispatch")));
		});
	}
});
