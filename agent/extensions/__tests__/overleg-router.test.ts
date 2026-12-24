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
 *   7. one human-typed turn spends at most two Astra calls (turn_start continuations included);
 *      the third and later continuation calls run on DeepSeek Flash high with one notice, and
 *      automated turns are never counted as Astra.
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
	MAX_ASTRA_CALLS,
	OPTOUT_ENV,
	OVERLEG_SESSION,
	ROLE_ENV,
	WINDOW_ENV,
	astraAvailability,
	applyModel,
	breakerOpen,
	capNoticeText,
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
			ctx.model = model;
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

describe("Astra call cap per human turn", () => {
	test("the cap is two calls, and the notice names it and DeepSeek Flash high", () => {
		assert.equal(MAX_ASTRA_CALLS, 2);
		assert.match(capNoticeText(), /2 Astra calls/);
		assert.match(capNoticeText(), /DeepSeek Flash high/);
		assert.match(capNoticeText(3), /3 Astra calls/);
	});

	test("two Astra calls per human turn are allowed and counted", async () => {
		const h = setup();
		await h.input("hoi");
		assert.equal(h.router.state.astraCalls, 0);
		await h.turnStart(0);
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.ctx.thinkingLevel, "medium");
		assert.equal(h.router.state.astraCalls, 1);
		await h.turnStart(1);
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.ctx.model.id, "gpt-6.3-astra");
		assert.equal(h.ctx.thinkingLevel, "medium");
		assert.equal(h.router.state.astraCalls, 2);
		assert.equal(h.notices.length, 0);
	});

	test("the third call of a human turn is routed to DeepSeek Flash high with one notice", async () => {
		const h = setup();
		await h.input("hoi");
		await h.turnStart(0);
		await h.turnStart(1);
		await h.turnStart(2);
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.ctx.model.id, "deepseek-flash");
		assert.equal(h.ctx.thinkingLevel, "high");
		assert.equal(h.router.state.astraCalls, 2);
		assert.equal(h.notices.length, 1);
		assert.equal(h.notices[0].level, "warning");
		assert.match(h.notices[0].message, /2 Astra calls/);
		// Further continuations stay on DeepSeek without a second notice.
		await h.turnStart(3);
		await h.turnStart(4);
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.router.state.astraCalls, 2);
		assert.equal(h.notices.length, 1);
	});

	test("the next human turn resets the count and goes back to Astra", async () => {
		const h = setup();
		await h.input("eerste");
		await h.turnStart(0);
		await h.turnStart(1);
		await h.turnStart(2);
		assert.equal(h.ctx.model.provider, "deepseek");
		await h.input("tweede");
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.ctx.model.id, "gpt-6.3-astra");
		assert.equal(h.ctx.thinkingLevel, "medium");
		assert.equal(h.router.state.astraCalls, 0);
		await h.turnStart(0);
		await h.turnStart(1);
		assert.equal(h.ctx.model.provider, "openai");
		assert.equal(h.router.state.astraCalls, 2);
		assert.equal(h.notices.length, 1);
	});

	test("automated turns never count as Astra calls and never hit the cap notice", async () => {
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
			assert.equal(h.router.state.astraCalls, 0);
			assert.equal(h.router.state.humanTurn, false);
			assert.equal(h.ctx.model.provider, "deepseek");
			assert.equal(h.notices.length, 0);
		}
	});

	test("an automated turn after a capped human turn starts uncounted on DeepSeek", async () => {
		const h = setup();
		await h.input("hoi");
		await h.turnStart(0);
		await h.turnStart(1);
		await h.turnStart(2);
		assert.equal(h.notices.length, 1);
		await h.input("delegate: w1 is reported — go", { source: "extension" });
		assert.equal(h.router.state.astraCalls, 0);
		await h.turnStart(0);
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.router.state.astraCalls, 0);
		assert.equal(h.notices.length, 1);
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

	test("the default export registers the input, turn_start, response and message_end hooks", () => {
		const fake = createFakePi();
		mod.default(fake.pi);
		assert.deepEqual([...fake.handlers.keys()].sort(), [
			"after_provider_response",
			"input",
			"message_end",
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
