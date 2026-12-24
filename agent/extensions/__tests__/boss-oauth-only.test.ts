/**
 * boss-oauth-only: the Boss's Astra model runs on a ChatGPT sign-in or not at all.
 *
 * Pins the incident: `--model openai/gpt-6.3-astra` with only OpenRouter credentials resolved to
 * `openrouter/openai/gpt-6.3-astra` and cost $26.16. Every way that can happen — OpenRouter-only,
 * an OpenAI API key without OAuth, no credential at all, a stored credential that does not resolve,
 * an inline `--api-key`, a registry error, an ambiguous resolution to another provider — must block
 * before a request with `/login openai` in the message, and nothing else may be touched.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";
import { loadRealModule } from "./stubs/real-packages.mjs";

const mod = await import("../boss-oauth-only.ts");
const realModelRegistry = await loadRealModule("pi-coding-agent", "dist/core/model-registry.js");
const RealModelRegistry = realModelRegistry?.ModelRegistry;
const missingRegistry = "real @earendil-works/pi-coding-agent dist/core/model-registry.js not found";
const bossOauthOnly = mod.default;
const {
	BOSS_MODEL_ID,
	BOSS_MODEL_REFERENCE,
	BOSS_PROVIDER,
	DELIBERATE_SELECTIONS_KEY,
	INLINE_API_KEY_FLAG,
	LOGIN_COMMAND,
	STATUS_KEY,
	bossAstraBlocked,
	branchLength,
	deliberateSelections,
	factsFromContext,
	isBossAstraId,
	readArgv,
	selectionAfterBoundary,
	sessionIdOf,
	stripThinking,
} = mod;

const ASTRA = { provider: "openai", id: BOSS_MODEL_ID };
const OPENROUTER_ASTRA = { provider: "openrouter", id: "openai/gpt-6.3-astra" };
const DEEPSEEK = { provider: "deepseek", id: "deepseek-flash" };

function allowed(overrides: Record<string, unknown> = {}) {
	return {
		model: ASTRA,
		asked: { model: BOSS_MODEL_ID, inlineApiKey: false },
		openaiOAuth: true,
		openaiAuth: { configured: true, source: "stored" },
		registryError: undefined,
		...overrides,
	};
}

describe("stripThinking", () => {
	test("drops a valid thinking suffix", () => {
		assert.equal(stripThinking("gpt-6.3-astra:high"), "gpt-6.3-astra");
		assert.equal(stripThinking("openai/gpt-6.3-astra:medium"), "openai/gpt-6.3-astra");
	});

	test("every thinking level is stripped", () => {
		for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
			assert.equal(stripThinking(`gpt-6.3-astra:${level}`), "gpt-6.3-astra", `${level} must be stripped`);
			assert.equal(stripThinking(`gpt-6.3-astra:${level.toUpperCase()}`), "gpt-6.3-astra", `${level} in caps too`);
		}
	});

	test("keeps a colon suffix that is not a thinking level", () => {
		assert.equal(stripThinking("openai/gpt-6.3-astra:batch"), "openai/gpt-6.3-astra:batch");
	});

	test("no colon, and a leading colon, are left alone", () => {
		assert.equal(stripThinking("gpt-6.3-astra"), "gpt-6.3-astra");
		assert.equal(stripThinking(":high"), ":high");
	});
});

describe("isBossAstraId", () => {
	test("the Boss's id is bare or provider-prefixed, with or without a thinking suffix", () => {
		for (const id of [
			"gpt-6.3-astra",
			"openai/gpt-6.3-astra",
			"GPT-6.3-Astra",
			"gpt-6.3-astra:high",
			" openai/gpt-6.3-astra ",
		]) {
			assert.equal(isBossAstraId(id), true, `${id} should be the Boss's id`);
		}
	});

	test("other astra models and other ids are not the Boss's", () => {
		for (const id of [
			"gpt-6.2-astra",
			"gpt-6-astra",
			"gpt-6.3-astra-healthcare",
			"openai/gpt-6.3-astra:batch",
			"deepseek-flash",
			"",
			"gpt-6.3-astra-two",
		]) {
			assert.equal(isBossAstraId(id), false, `${id} must pass through`);
		}
	});

	test("a non-string is never the Boss's id", () => {
		assert.equal(isBossAstraId(undefined), false);
		assert.equal(isBossAstraId(null), false);
		assert.equal(isBossAstraId(42), false);
	});
});

describe("readArgv", () => {
	test("reads --flag value pairs", () => {
		assert.deepEqual(
			readArgv(["pi", "--provider", "openai", "--model", "gpt-6.3-astra", "--thinking", "medium"]),
			{ model: "gpt-6.3-astra", provider: "openai", inlineApiKey: false },
		);
	});

	test("reads --flag=value forms", () => {
		assert.deepEqual(readArgv(["pi", "--provider=openai", "--model=openai/gpt-6.3-astra"]), {
			model: "openai/gpt-6.3-astra",
			provider: "openai",
			inlineApiKey: false,
		});
	});

	test("sees an inline --api-key in both spellings", () => {
		assert.equal(readArgv(["pi", "--api-key", "sk-x"]).inlineApiKey, true);
		assert.equal(readArgv(["pi", "--api-key=sk-x"]).inlineApiKey, true);
		assert.equal(readArgv(["pi", "--tools", "read"]).inlineApiKey, false);
	});

	test("a trailing --model or --provider with no value is absent, not the flag", () => {
		assert.deepEqual(readArgv(["pi", "--model", "--provider"]), {
			model: undefined,
			provider: undefined,
			inlineApiKey: false,
		});
		assert.deepEqual(readArgv(["pi", "--model"]), { model: undefined, provider: undefined, inlineApiKey: false });
		assert.deepEqual(readArgv(["pi", "--provider"]), { model: undefined, provider: undefined, inlineApiKey: false });
	});

	test("non-string argv entries are ignored, never coerced into flags", () => {
		assert.deepEqual(readArgv([undefined, 7, { a: 1 }]), {
			model: undefined,
			provider: undefined,
			inlineApiKey: false,
		});
		assert.deepEqual(readArgv([42, "--model", "gpt-6.3-astra", { x: 1 }, "--provider", "openai"]), {
			model: "gpt-6.3-astra",
			provider: "openai",
			inlineApiKey: false,
		});
		assert.deepEqual(readArgv(["pi", "--model", 7, "--provider", false]), {
			model: undefined,
			provider: undefined,
			inlineApiKey: false,
		});
		assert.deepEqual(readArgv(["--model=openai/gpt-6.3-astra", ["--api-key"]]), {
			model: "openai/gpt-6.3-astra",
			provider: undefined,
			inlineApiKey: false,
		});
		assert.equal(readArgv(["pi", "--api-key", undefined]).inlineApiKey, true);
	});
});

describe("bossAstraBlocked — allows", () => {
	test("OpenAI OAuth on openai/gpt-6.3-astra is the one allowed shape", () => {
		assert.equal(bossAstraBlocked(allowed()), undefined);
	});

	test("a provider-prefixed requested model that resolved to openai with OAuth is allowed", () => {
		assert.equal(
			bossAstraBlocked(allowed({ asked: { model: "openai/gpt-6.3-astra" } })),
			undefined,
		);
	});

	test("a restored session that asked for nothing is still allowed by its model when OAuth is present", () => {
		assert.equal(bossAstraBlocked(allowed({ asked: { model: undefined } })), undefined);
	});

	test("no asked record at all passes when the resolved model is a signed-in Boss Astra", () => {
		const facts = allowed();
		delete (facts as any).asked;
		assert.equal(bossAstraBlocked(facts), undefined);
	});

	test("every unrelated model passes with no OAuth and no auth status at all", () => {
		for (const model of [DEEPSEEK, { provider: "openrouter", id: "moonshotai/kimi-k2" }, undefined]) {
			assert.equal(
				bossAstraBlocked({
					model,
					asked: { model: "deepseek-flash" },
					openaiOAuth: false,
					openaiAuth: { configured: false },
					registryError: "some error",
				}),
				undefined,
			);
		}
	});

	test("a custom model on another provider is not judged even when its id resembles astra", () => {
		assert.equal(
			bossAstraBlocked({
				model: { provider: "myserver", id: "gpt-6.2-astra" },
				asked: { model: "gpt-6.2-astra" },
				openaiOAuth: false,
			}),
			undefined,
		);
	});
});

describe("bossAstraBlocked — blocks", () => {
	test("OpenRouter-only: --model openai/gpt-6.3-astra resolved to openrouter", () => {
		const message = bossAstraBlocked({
			model: OPENROUTER_ASTRA,
			asked: { model: "openai/gpt-6.3-astra" },
			openaiOAuth: false,
			openaiAuth: { configured: false },
		});
		assert.ok(message, "OpenRouter's astra must be blocked");
		assert.match(message, /openrouter\/openai\/gpt-6\.3-astra/);
		assert.match(message, new RegExp(LOGIN_COMMAND.replace("/", "\\/")));
		assert.match(message, /no request was sent/);
	});

	test("an ambiguous resolution to any other provider is blocked and names what it resolved to", () => {
		const message = bossAstraBlocked(
			allowed({ model: { provider: "openrouter", id: BOSS_MODEL_ID }, openaiOAuth: false }),
		);
		assert.ok(message);
		assert.match(message, /resolved to openrouter\/gpt-6\.3-astra instead of openai\/gpt-6\.3-astra/);
	});

	test("an OpenAI API key without OAuth is blocked as a key, not a sign-in", () => {
		const message = bossAstraBlocked(
			allowed({ openaiOAuth: false, openaiAuth: { configured: true, source: "stored" } }),
		);
		assert.ok(message);
		assert.match(message, /API key, not a ChatGPT sign-in/);
	});

	test("an environment API key is blocked the same way", () => {
		const message = bossAstraBlocked(allowed({ openaiOAuth: false, openaiAuth: { configured: true, source: "environment" } }));
		assert.ok(message);
		assert.match(message, /API key, not a ChatGPT sign-in/);
	});

	test("no OpenAI credential at all is blocked as missing sign-in", () => {
		const message = bossAstraBlocked(allowed({ openaiOAuth: false, openaiAuth: { configured: false } }));
		assert.ok(message);
		assert.match(message, /no OpenAI ChatGPT sign-in is configured/);
	});

	test("a stored credential that does not resolve says so instead of pretending", () => {
		const message = bossAstraBlocked(
			allowed({ openaiOAuth: false, openaiAuth: { configured: false, source: "stored" } }),
		);
		assert.ok(message);
		assert.match(message, /stored OpenAI credential does not resolve/);
	});

	test("unknown auth state fails closed without claiming it is an API key", () => {
		const message = bossAstraBlocked(allowed({ openaiOAuth: false, openaiAuth: undefined }));
		assert.ok(message);
		assert.match(message, /not authenticated with a ChatGPT sign-in/);
		assert.doesNotMatch(message, /API key/);
	});

	test("an empty auth status is unknown, not an API key", () => {
		const message = bossAstraBlocked(allowed({ openaiOAuth: false, openaiAuth: {} }));
		assert.ok(message);
		assert.match(message, /not authenticated with a ChatGPT sign-in/);
	});

	test("an inline --api-key is refused even when OAuth is present", () => {
		const message = bossAstraBlocked(allowed({ asked: { model: BOSS_MODEL_ID, inlineApiKey: true } }));
		assert.ok(message);
		assert.match(message, /inline --api-key/);
	});

	test("a registry error blocks the Boss (and only the Boss)", () => {
		const message = bossAstraBlocked(allowed({ registryError: "models.json: bad provider" }));
		assert.ok(message);
		assert.match(message, /model registry reported an error \(models\.json: bad provider\)/);
	});

	test("Boss Astra asked for at launch but the session fell back to another model is blocked", () => {
		const message = bossAstraBlocked(allowed({ model: DEEPSEEK, asked: { model: BOSS_MODEL_ID } }));
		assert.ok(message);
		assert.match(message, /resolved to deepseek\/deepseek-flash instead of openai\/gpt-6\.3-astra/);
	});

	test("a model with no provider or no id reads as unresolved and blocks, naming what is missing", () => {
		for (const [model, named] of [
			[{ provider: "openai" }, "openai/no model"],
			[{ id: BOSS_MODEL_ID }, "no provider/gpt-6.3-astra"],
			[{}, "no provider/no model"],
		]) {
			const message = bossAstraBlocked(allowed({ model }));
			assert.ok(message, `model ${JSON.stringify(model)} must not pass`);
			assert.ok(message?.includes(named), `expected ${named} in: ${message}`);
			assert.ok(message?.includes("instead of openai/gpt-6.3-astra"));
		}
	});

	test("no model at all with astra asked for still blocks and names both halves as missing", () => {
		const message = bossAstraBlocked({ asked: { model: BOSS_MODEL_ID }, openaiOAuth: true });
		assert.ok(message);
		assert.ok(message.includes("it resolved to no provider/no model instead of openai/gpt-6.3-astra"), message);
	});

	test("the provider match is exact: a case variant never passes as openai", () => {
		const message = bossAstraBlocked(allowed({ model: { provider: "OpenAI", id: BOSS_MODEL_ID } }));
		assert.ok(message);
		assert.match(message, /OpenAI\/gpt-6\.3-astra instead of openai/);
	});

	test("a thinking suffix and surrounding spaces on the resolved id are stripped before the comparison", () => {
		assert.equal(bossAstraBlocked(allowed({ model: { provider: "openai", id: `${BOSS_MODEL_ID}:high` } })), undefined);
		assert.equal(bossAstraBlocked(allowed({ model: { provider: "openai", id: ` ${BOSS_MODEL_ID} ` } })), undefined);
	});

	test("every block message carries the one command and says nothing was sent", () => {
		const cases = [
			{ model: OPENROUTER_ASTRA },
			{ openaiOAuth: false, openaiAuth: { configured: false } },
			{ openaiOAuth: false, openaiAuth: { configured: true, source: "stored" } },
			{ registryError: "boom" },
		];
		for (const c of cases) {
			const message = bossAstraBlocked(allowed(c));
			assert.ok(message);
			assert.ok(message.includes(`Run ${LOGIN_COMMAND}`), message);
			assert.ok(message.includes("no request was sent"), message);
			assert.ok(message.includes("ChatGPT-subscription only"), message);
		}
	});
});

describe("factsFromContext", () => {
	function registry(overrides: Record<string, unknown> = {}) {
		const runtime = {
			getError: () => undefined,
			isUsingOAuth: (provider: string) => provider === BOSS_PROVIDER,
			getProviderAuthStatus: (provider: string) =>
				provider === BOSS_PROVIDER ? { configured: true, source: "stored" } : { configured: false },
		};
		return {
			getError: runtime.getError,
			// Mirrors the public ModelRegistry wrapper: it takes a model and reads model.provider.
			isUsingOAuth: (model: any) => runtime.isUsingOAuth(model?.provider),
			getProviderAuthStatus: runtime.getProviderAuthStatus,
			...overrides,
		};
	}

	test("reads model, OAuth, status and error from the registry", () => {
		const facts = factsFromContext(
			{ model: ASTRA, modelRegistry: registry({ getError: () => "bad config" }) },
			["pi", "--model", BOSS_MODEL_ID],
		);
		assert.equal(facts.model, ASTRA);
		assert.equal(facts.openaiOAuth, true);
		assert.deepEqual(facts.openaiAuth, { configured: true, source: "stored" });
		assert.equal(facts.registryError, "bad config");
	});

	test("an empty registry error is no error", () => {
		assert.equal(factsFromContext({ model: ASTRA, modelRegistry: registry({ getError: () => "" }) }).registryError, undefined);
	});

	test("a missing registry fails closed: not OAuth", () => {
		const facts = factsFromContext({ model: ASTRA }, []);
		assert.equal(facts.openaiOAuth, false);
		assert.equal(facts.openaiAuth, undefined);
		assert.equal(facts.registryError, undefined);
		assert.ok(bossAstraBlocked(facts));
	});

	test("a registry that answers a truthy non-true value is not OAuth", () => {
		const facts = factsFromContext({ model: ASTRA, modelRegistry: registry({ isUsingOAuth: () => "yes" }) });
		assert.equal(facts.openaiOAuth, false);
	});

	test("a throwing registry answers are recorded as an error, never a pass", () => {
		const facts = factsFromContext({
			model: ASTRA,
			modelRegistry: registry({
				getError: () => {
					throw new Error("registry gone");
				},
				isUsingOAuth: () => {
					throw "boom";
				},
			}),
		});
		assert.equal(facts.registryError, "getError failed: registry gone");
		assert.equal(facts.openaiOAuth, false);
		assert.ok(bossAstraBlocked(facts));
	});

	test("only the first failure names the registry error", () => {
		const facts = factsFromContext({
			model: ASTRA,
			modelRegistry: registry({
				isUsingOAuth: () => {
					throw new Error("one");
				},
				getProviderAuthStatus: () => {
					throw new Error("two");
				},
			}),
		});
		assert.equal(facts.registryError, "isUsingOAuth failed: one");
	});

	test("a throwing getProviderAuthStatus alone is recorded", () => {
		const facts = factsFromContext({
			modelRegistry: registry({
				getProviderAuthStatus: () => {
					throw new Error("three");
				},
			}),
		});
		assert.equal(facts.registryError, "getProviderAuthStatus failed: three");
	});

	test("a non-object auth status is ignored, not stored", () => {
		assert.equal(factsFromContext({ modelRegistry: registry({ getProviderAuthStatus: () => "ready" }) }).openaiAuth, undefined);
		assert.equal(factsFromContext({ modelRegistry: registry({ getProviderAuthStatus: () => null }) }).openaiAuth, undefined);
	});

	test("no context and an empty context both read as no model, no OAuth and no error", () => {
		for (const ctx of [undefined, {}, { model: undefined, modelRegistry: undefined }]) {
			const facts = factsFromContext(ctx);
			assert.equal(facts.model, undefined);
			assert.equal(facts.openaiOAuth, false);
			assert.equal(facts.openaiAuth, undefined);
			assert.equal(facts.registryError, undefined);
			assert.ok(bossAstraBlocked({ ...facts, asked: { model: BOSS_MODEL_ID } }));
		}
	});

	test("a model that is not an object never calls isUsingOAuth and records no error", () => {
		for (const model of [undefined, null, "openai", 42]) {
			const facts = factsFromContext({
				model,
				modelRegistry: registry({
					isUsingOAuth: () => {
						throw new Error("must not be called without a model object");
					},
				}),
			});
			assert.equal(facts.openaiOAuth, false, `model ${String(model)} must not be read as OAuth`);
			assert.equal(facts.registryError, undefined, `model ${String(model)} must not raise a registry error`);
		}
	});

	test("a registry without isUsingOAuth leaves OAuth false and records no error", () => {
		const facts = factsFromContext({ model: ASTRA, modelRegistry: { getProviderAuthStatus: () => ({ configured: true }) } });
		assert.equal(facts.openaiOAuth, false);
		assert.equal(facts.registryError, undefined);
		assert.ok(bossAstraBlocked({ ...facts, asked: { model: BOSS_MODEL_ID } }));
	});
});

describe("real ModelRegistry wrapper semantics", () => {
	type RealOptions = {
		oauth?: boolean;
		status?: { configured: boolean; source?: string } | undefined;
		error?: string;
		throwOn?: "getError" | "isUsingOAuth" | "getProviderAuthStatus";
	};

	function realRegistry(options: RealOptions = {}) {
		const calls: { method: string; arg?: string }[] = [];
		const oauth = options.oauth === true;
		const runtime = {
			getError: () => {
				calls.push({ method: "getError" });
				if (options.throwOn === "getError") throw new Error("getError boom");
				return options.error;
			},
			isUsingOAuth: (provider: string) => {
				calls.push({ method: "isUsingOAuth", arg: provider });
				if (options.throwOn === "isUsingOAuth") throw new Error("isUsingOAuth boom");
				return oauth && provider === BOSS_PROVIDER;
			},
			getProviderAuthStatus: (provider: string) => {
				calls.push({ method: "getProviderAuthStatus", arg: provider });
				if (options.throwOn === "getProviderAuthStatus") throw new Error("status boom");
				return options.status ?? (oauth && provider === BOSS_PROVIDER ? { configured: true, source: "stored" } : { configured: false });
			},
		};
		return { registry: new RealModelRegistry(runtime), calls };
	}

	test("the real wrapper takes a model object: a provider string reads as no OAuth", { skip: RealModelRegistry ? false : missingRegistry }, () => {
		const { registry } = realRegistry({ oauth: true });
		assert.equal(registry.isUsingOAuth(BOSS_PROVIDER), false, "the old string call reproduces the false API-key block");
		assert.equal(registry.isUsingOAuth(ASTRA), true, "the model object is the supported contract");
	});

	test("a signed-in Boss passes through the real wrapper", { skip: RealModelRegistry ? false : missingRegistry }, () => {
		const { registry, calls } = realRegistry({ oauth: true });
		const facts = factsFromContext({ model: ASTRA, modelRegistry: registry });
		assert.equal(facts.openaiOAuth, true);
		assert.equal(facts.registryError, undefined);
		assert.equal(bossAstraBlocked({ ...facts, asked: { model: BOSS_MODEL_ID } }), undefined);
		assert.deepEqual(calls.filter((c) => c.method === "isUsingOAuth"), [{ method: "isUsingOAuth", arg: BOSS_PROVIDER }]);
		assert.equal(registry.isUsingOAuth(BOSS_PROVIDER), false);
	});

	test("an API-key-only OpenAI credential still blocks through the real wrapper", { skip: RealModelRegistry ? false : missingRegistry }, () => {
		const { registry } = realRegistry({ oauth: false, status: { configured: true, source: "stored" } });
		const facts = factsFromContext({ model: ASTRA, modelRegistry: registry });
		assert.equal(facts.openaiOAuth, false);
		const message = bossAstraBlocked({ ...facts, asked: { model: BOSS_MODEL_ID } });
		assert.ok(message);
		assert.match(message, /API key, not a ChatGPT sign-in/);
	});

	test("no OpenAI credential at all blocks as missing sign-in through the real wrapper", { skip: RealModelRegistry ? false : missingRegistry }, () => {
		const { registry } = realRegistry({ oauth: false });
		const facts = factsFromContext({ model: ASTRA, modelRegistry: registry });
		assert.equal(facts.openaiOAuth, false);
		const message = bossAstraBlocked({ ...facts, asked: { model: BOSS_MODEL_ID } });
		assert.ok(message);
		assert.match(message, /no OpenAI ChatGPT sign-in is configured/);
	});

	test("a throwing real wrapper records the registry error and fails closed", { skip: RealModelRegistry ? false : missingRegistry }, () => {
		const { registry } = realRegistry({ throwOn: "isUsingOAuth" });
		const facts = factsFromContext({ model: ASTRA, modelRegistry: registry });
		assert.equal(facts.registryError, "isUsingOAuth failed: isUsingOAuth boom");
		const message = bossAstraBlocked({ ...facts, asked: { model: BOSS_MODEL_ID } });
		assert.ok(message);
		assert.match(message, /model registry reported an error \(isUsingOAuth failed: isUsingOAuth boom\)/);
	});

	test("the real wrapper blocks an API-key-only Boss at input and allows a signed-in one", { skip: RealModelRegistry ? false : missingRegistry }, async () => {
		const saved = process.argv;
		process.argv = ["node", "pi", "--provider", "openai", "--model", BOSS_MODEL_ID];
		try {
			const denied = realRegistry({ oauth: false, status: { configured: true, source: "stored" } });
			const deniedPi = createFakePi();
			bossOauthOnly(deniedPi.pi);
			const deniedCtx = createFakeCtx({ mode: "tui", hasUI: true, model: ASTRA, modelRegistry: denied.registry });
			assert.deepEqual(await deniedPi.emit("input", { text: "go" }, deniedCtx.ctx), [{ action: "handled" }]);
			assert.match(deniedCtx.notices[0].message, /API key, not a ChatGPT sign-in/);

			const allowed = realRegistry({ oauth: true });
			const allowedPi = createFakePi();
			bossOauthOnly(allowedPi.pi);
			const allowedCtx = createFakeCtx({ mode: "tui", hasUI: true, model: ASTRA, modelRegistry: allowed.registry });
			assert.deepEqual(await allowedPi.emit("input", { text: "go" }, allowedCtx.ctx), [{ action: "continue" }]);
			assert.equal(allowedCtx.notices.length, 0);
		} finally {
			process.argv = saved;
		}
	});
});

describe("wiring", () => {
	function setup(options: { oauth?: boolean; model?: unknown; error?: string; argv?: string[] } = {}) {
		const saved = process.argv;
		process.argv = options.argv ?? ["node", "pi", "--provider", "openai", "--model", BOSS_MODEL_ID];
		const fake = createFakePi();
		bossOauthOnly(fake.pi);
		const registry = {
			getError: () => options.error,
			// Mirrors the public ModelRegistry wrapper: it takes a model and reads model.provider.
			isUsingOAuth: (model: any) => options.oauth === true && model?.provider === BOSS_PROVIDER,
			getProviderAuthStatus: () => (options.oauth === true ? { configured: true, source: "stored" } : { configured: false }),
		};
		const made = createFakeCtx({ mode: "tui", hasUI: true, model: options.model ?? ASTRA, modelRegistry: registry });
		const abort = { calls: 0 };
		made.ctx.modelRegistry = registry;
		made.ctx.model = options.model ?? ASTRA;
		made.ctx.abort = () => {
			abort.calls += 1;
		};
		return { ...fake, ...made, abort, restore: () => (process.argv = saved) };
	}

	test("session_start reports the block and sets the footer status", async () => {
		const t = setup({ oauth: false });
		try {
			await t.emit("session_start", { type: "session_start", reason: "startup" }, t.ctx);
			assert.equal(t.notices.length, 1);
			assert.equal(t.notices[0].level, "error");
			assert.match(t.notices[0].message, /boss-oauth-only: Boss Astra/);
			assert.match(t.notices[0].message, /\/login openai/);
			assert.match(t.statuses.get(STATUS_KEY) ?? "", /Boss Astra blocked — \/login openai/);
		} finally {
			t.restore();
		}
	});

	test("session_start stays quiet and clears the status when the Boss is signed in", async () => {
		const t = setup({ oauth: true });
		try {
			await t.emit("session_start", { type: "session_start", reason: "startup" }, t.ctx);
			assert.equal(t.notices.length, 0);
			assert.equal(t.statuses.get(STATUS_KEY), undefined);
		} finally {
			t.restore();
		}
	});

	test("a resumed session on an unrelated model stays silent even with no OpenAI login", async () => {
		const t = setup({ oauth: false, model: DEEPSEEK, argv: ["node", "pi", "--session", "/tmp/s.jsonl"] });
		try {
			await t.emit("session_start", { type: "session_start", reason: "resume" }, t.ctx);
			assert.equal(t.notices.length, 0);
			await t.emit("input", { text: "hello" }, t.ctx);
			assert.deepEqual(await t.emit("input", { text: "hello" }, t.ctx), [{ action: "continue" }]);
		} finally {
			t.restore();
		}
	});

	test("model_select is gated the same way", async () => {
		const t = setup({ oauth: false });
		try {
			await t.emit("model_select", { type: "model_select", model: ASTRA, source: "set" }, t.ctx);
			assert.equal(t.notices.length, 1);
			assert.match(t.statuses.get(STATUS_KEY) ?? "", /blocked/);
		} finally {
			t.restore();
		}
	});

	test("model_select clears the status when a safe model is selected", async () => {
		const t = setup({ oauth: true });
		try {
			t.ctx.model = DEEPSEEK;
			await t.emit("model_select", { type: "model_select", model: DEEPSEEK, source: "set" }, t.ctx);
			assert.equal(t.notices.length, 0);
			assert.equal(t.statuses.get(STATUS_KEY), undefined);
		} finally {
			t.restore();
		}
	});

	test("a deliberate switch to another model drops the launch question, even without OpenAI login", async () => {
		const t = setup({ oauth: false });
		try {
			assert.deepEqual(await t.emit("input", { text: "blocked" }, t.ctx), [{ action: "handled" }]);
			t.ctx.model = DEEPSEEK;
			await t.emit("model_select", { type: "model_select", model: DEEPSEEK, source: "set" }, t.ctx);
			assert.deepEqual(await t.emit("input", { text: "now manual deepseek" }, t.ctx), [{ action: "continue" }]);
		} finally {
			t.restore();
		}
	});

	test("selecting the Boss's Astra again is blocked again", async () => {
		const t = setup({ oauth: false, model: DEEPSEEK });
		try {
			t.ctx.model = DEEPSEEK;
			await t.emit("model_select", { type: "model_select", model: DEEPSEEK, source: "set" }, t.ctx);
			t.ctx.model = ASTRA;
			await t.emit("model_select", { type: "model_select", model: ASTRA, source: "cycle" }, t.ctx);
			assert.deepEqual(await t.emit("input", { text: "back" }, t.ctx), [{ action: "handled" }]);
		} finally {
			t.restore();
		}
	});

	test("a model_select event without a model or without an event never throws and clears the launch question", async () => {
		for (const event of [{ type: "model_select", source: "set" }, undefined]) {
			const t = setup({ oauth: false, model: DEEPSEEK });
			try {
				await t.emit("model_select", event, t.ctx);
				assert.deepEqual(await t.emit("input", { text: "x" }, t.ctx), [{ action: "continue" }]);
			} finally {
				t.restore();
			}
		}
	});

	test("an inline --api-key at launch stays refused after a model switch", async () => {
		const t = setup({ oauth: true, argv: ["node", "pi", "--model", BOSS_MODEL_ID, "--api-key", "sk-x"] });
		try {
			assert.deepEqual(await t.emit("input", { text: "one" }, t.ctx), [{ action: "handled" }]);
			assert.match(t.notices[0].message, /inline --api-key/);
		} finally {
			t.restore();
		}
	});

	test("input handles the prompt without a run and tells the person how to sign in", async () => {
		const t = setup({ oauth: false });
		try {
			const results = await t.emit("input", { text: "do the thing", source: "interactive" }, t.ctx);
			assert.deepEqual(results, [{ action: "handled" }]);
			assert.equal(t.notices.length, 1);
			assert.equal(t.notices[0].level, "error");
		} finally {
			t.restore();
		}
	});

	test("input continues unchanged when the Boss has OAuth", async () => {
		const t = setup({ oauth: true });
		try {
			const results = await t.emit("input", { text: "do the thing", source: "interactive" }, t.ctx);
			assert.deepEqual(results, [{ action: "continue" }]);
			assert.equal(t.notices.length, 0);
		} finally {
			t.restore();
		}
	});

	test("before_agent_start reports and aborts the run before its first request", async () => {
		const t = setup({ oauth: false });
		try {
			await t.emit("before_agent_start", { type: "before_agent_start", messageType: "user" }, t.ctx);
			assert.equal(t.notices.length, 1);
			assert.equal(t.abort.calls, 1);
		} finally {
			t.restore();
		}
	});

	test("before_agent_start leaves an OAuth run alone", async () => {
		const t = setup({ oauth: true });
		try {
			await t.emit("before_agent_start", { type: "before_agent_start", messageType: "user" }, t.ctx);
			assert.equal(t.notices.length, 0);
			assert.equal(t.abort.calls, 0);
		} finally {
			t.restore();
		}
	});

	test("cache_warming_decision stops warming for a blocked Boss and passes otherwise", async () => {
		const blocked = setup({ oauth: false });
		try {
			assert.deepEqual(
				await blocked.emit("cache_warming_decision", { action: "warm" }, blocked.ctx),
				[{ action: "stop" }],
			);
		} finally {
			blocked.restore();
		}
		const ok = setup({ oauth: true });
		try {
			assert.deepEqual(await ok.emit("cache_warming_decision", { action: "warm" }, ok.ctx), [undefined]);
		} finally {
			ok.restore();
		}
	});

	test("context aborts a blocked Boss before the payload leaves, and not an allowed one", async () => {
		const blocked = setup({ oauth: false });
		try {
			await blocked.emit("context", { messages: [] }, blocked.ctx);
			assert.equal(blocked.abort.calls, 1);
		} finally {
			blocked.restore();
		}
		const ok = setup({ oauth: true });
		try {
			await ok.emit("context", { messages: [] }, ok.ctx);
			assert.equal(ok.abort.calls, 0);
		} finally {
			ok.restore();
		}
	});

	test("a throwing notify or setStatus never takes the session down", async () => {
		const t = setup({ oauth: false });
		try {
			t.ctx.ui.notify = () => {
				throw new Error("no screen");
			};
			t.ctx.ui.setStatus = () => {
				throw new Error("no footer");
			};
			const results = await t.emit("input", { text: "hi" }, t.ctx);
			assert.deepEqual(results, [{ action: "handled" }]);
			await t.emit("before_agent_start", {}, t.ctx);
			await t.emit("context", {}, t.ctx);
			assert.equal(t.abort.calls, 2);
		} finally {
			t.restore();
		}
	});

	test("a ctx with no ui, no notify, no setStatus and no abort is survived by every handler", async () => {
		const t = setup({ oauth: false });
		try {
			for (const bare of [undefined, {}, { model: ASTRA, modelRegistry: t.ctx.modelRegistry }, { ui: {} }]) {
				await t.emit("session_start", { type: "session_start" }, bare);
				await t.emit("model_select", { type: "model_select", model: ASTRA }, bare);
				assert.deepEqual(await t.emit("input", { text: "x" }, bare), [{ action: "handled" }]);
				await t.emit("before_agent_start", {}, bare);
				await t.emit("context", {}, bare);
				assert.deepEqual(await t.emit("cache_warming_decision", {}, bare), [{ action: "stop" }]);
			}
		} finally {
			t.restore();
		}
	});

	test("an allowed ctx with no setStatus does not throw on clear", async () => {
		const t = setup({ oauth: true });
		try {
			for (const bare of [undefined, {}, { ui: {} }, { model: DEEPSEEK, modelRegistry: t.ctx.modelRegistry, ui: {} }]) {
				await t.emit("session_start", { type: "session_start" }, bare);
				await t.emit("model_select", { type: "model_select", model: DEEPSEEK }, bare);
			}
		} finally {
			t.restore();
		}
	});

	test("a blocked session_start overwrites a stale footer status and an allowed one clears it", async () => {
		const t = setup({ oauth: false });
		try {
			t.statuses.set(STATUS_KEY, "stale");
			await t.emit("session_start", { type: "session_start" }, t.ctx);
			assert.match(t.statuses.get(STATUS_KEY) ?? "", /Boss Astra blocked/);
			t.ctx.modelRegistry = {
				getError: () => undefined,
				isUsingOAuth: (model: any) => model?.provider === BOSS_PROVIDER,
				getProviderAuthStatus: () => ({ configured: true, source: "stored" }),
			};
			await t.emit("session_start", { type: "session_start" }, t.ctx);
			assert.equal(t.statuses.get(STATUS_KEY), undefined);
		} finally {
			t.restore();
		}
	});

	test("an allowed model_select clears a stale footer status", async () => {
		const t = setup({ oauth: false, model: DEEPSEEK, argv: ["node", "pi", "--model", "deepseek-flash"] });
		try {
			t.statuses.set(STATUS_KEY, "stale");
			await t.emit("model_select", { type: "model_select", model: DEEPSEEK }, t.ctx);
			assert.equal(t.statuses.get(STATUS_KEY), undefined);
		} finally {
			t.restore();
		}
	});

	test("a throwing setStatus on the allowed path is swallowed too", async () => {
		const t = setup({ oauth: true });
		try {
			t.ctx.ui.setStatus = () => {
				throw new Error("no footer");
			};
			await t.emit("session_start", { type: "session_start" }, t.ctx);
			assert.equal(t.notices.length, 0);
		} finally {
			t.restore();
		}
	});

	test("after /login openai the very next prompt is no longer handled", async () => {
		const t = setup({ oauth: false });
		try {
			assert.deepEqual(await t.emit("input", { text: "one" }, t.ctx), [{ action: "handled" }]);
			t.ctx.modelRegistry = {
				getError: () => undefined,
				isUsingOAuth: (model: any) => model?.provider === BOSS_PROVIDER,
				getProviderAuthStatus: () => ({ configured: true, source: "stored" }),
			};
			assert.deepEqual(await t.emit("input", { text: "two" }, t.ctx), [{ action: "continue" }]);
		} finally {
			t.restore();
		}
	});
});

describe("reload after a deliberate model switch", () => {
	const launchArgv = ["node", "pi", "--provider", "openai", "--model", BOSS_MODEL_ID];
	let reloadSequence = 0;

	/** A fresh module evaluation, the way `/reload` re-runs this factory in the same process. */
	async function freshFactory() {
		reloadSequence += 1;
		const fresh = await import(`../boss-oauth-only.ts?reload=${reloadSequence}`);
		return fresh.default;
	}

	type BootOptions = {
		argv?: string[];
		model?: unknown;
		oauth?: boolean;
		status?: { configured: boolean; source?: string };
		error?: string;
		sessionId?: string;
		reload?: boolean;
		branch?: any[];
	};

	/** One extension instance on a fake pi, with a fake context carrying the given session id. */
	async function boot(options: BootOptions = {}) {
		const saved = process.argv;
		process.argv = options.argv ?? launchArgv;
		try {
			const factory = options.reload ? await freshFactory() : bossOauthOnly;
			const fake = createFakePi();
			factory(fake.pi);
			const oauth = options.oauth === true;
			const registry = {
				getError: () => options.error,
				isUsingOAuth: (model: any) => oauth && model?.provider === BOSS_PROVIDER,
				getProviderAuthStatus: (provider: string) =>
					provider === BOSS_PROVIDER
						? (options.status ?? (oauth ? { configured: true, source: "stored" } : { configured: false }))
						: { configured: false },
			};
			const made = createFakeCtx({ mode: "tui", hasUI: true, model: options.model ?? ASTRA, modelRegistry: registry });
			made.ctx.modelRegistry = registry;
			made.ctx.model = options.model ?? ASTRA;
			if (options.sessionId !== undefined || options.branch !== undefined) {
				const branch = options.branch ?? [];
				made.ctx.sessionManager = { getSessionId: () => options.sessionId, getBranch: () => branch };
			}
			const abort = { calls: 0 };
			made.ctx.abort = () => {
				abort.calls += 1;
			};
			return { ...fake, ...made, abort };
		} finally {
			process.argv = saved;
		}
	}

	test("a deliberate DeepSeek switch survives /reload with 0 false blocks, for both launch spellings", async () => {
		const spellings = [
			["node", "pi", "--provider", "openai", "--model", BOSS_MODEL_ID],
			["node", "pi", "--model", "openai/gpt-6.3-astra"],
		];
		for (const [i, argv] of spellings.entries()) {
			const id = `reload-deliberate-1-${i}`;
			try {
				const first = await boot({ argv, sessionId: id, model: ASTRA, oauth: false });
				await first.emit("session_start", { type: "session_start", reason: "startup" }, first.ctx);
				assert.equal(first.notices.length, 1, "the launch guard is live before the switch");
				first.ctx.model = DEEPSEEK;
				await first.emit("model_select", { type: "model_select", model: DEEPSEEK, source: "set" }, first.ctx);
				assert.deepEqual(await first.emit("input", { text: "deepseek" }, first.ctx), [{ action: "continue" }]);
				await first.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, first.ctx);

				const second = await boot({ argv, sessionId: id, model: DEEPSEEK, oauth: false, reload: true });
				await second.emit("session_start", { type: "session_start", reason: "reload" }, second.ctx);
				assert.equal(second.notices.length, 0, "reload must not report a block after a deliberate switch");
				assert.equal(second.statuses.get(STATUS_KEY), undefined);
				assert.deepEqual(await second.emit("input", { text: "again" }, second.ctx), [{ action: "continue" }]);
				await second.emit("before_agent_start", { type: "before_agent_start", messageType: "user" }, second.ctx);
				await second.emit("context", { messages: [] }, second.ctx);
				assert.deepEqual(await second.emit("cache_warming_decision", { action: "warm" }, second.ctx), [undefined]);
				assert.equal(second.abort.calls, 0);
			} finally {
				deliberateSelections().delete(id);
			}
		}
	});

	test("a silent fallback to DeepSeek is still blocked after /reload", async () => {
		const id = "reload-fallback-2";
		try {
			const first = await boot({ sessionId: id, model: DEEPSEEK, oauth: false });
			await first.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, first.ctx);
			const second = await boot({ sessionId: id, model: DEEPSEEK, oauth: false, reload: true });
			await second.emit("session_start", { type: "session_start", reason: "reload" }, second.ctx);
			assert.equal(second.notices.length, 1);
			assert.match(second.notices[0].message, /resolved to deepseek\/deepseek-flash instead of openai\/gpt-6\.3-astra/);
			assert.deepEqual(await second.emit("input", { text: "go" }, second.ctx), [{ action: "handled" }]);
		} finally {
			deliberateSelections().delete(id);
		}
	});

	test("a deliberate switch in one session is not evidence for another session", async () => {
		const a = "reload-session-a-3";
		const b = "reload-session-b-3";
		try {
			const first = await boot({ sessionId: a, model: ASTRA, oauth: false });
			first.ctx.model = DEEPSEEK;
			await first.emit("model_select", { type: "model_select", model: DEEPSEEK, source: "set" }, first.ctx);
			assert.equal(deliberateSelections().has(a), true);
			await first.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, first.ctx);
			const other = await boot({ sessionId: b, model: DEEPSEEK, oauth: false, reload: true });
			await other.emit("session_start", { type: "session_start", reason: "reload" }, other.ctx);
			assert.equal(other.notices.length, 1);
			assert.match(other.notices[0].message, /resolved to deepseek\/deepseek-flash/);
		} finally {
			deliberateSelections().delete(a);
			deliberateSelections().delete(b);
		}
	});

	test("re-selecting Astra restores the launch question across /reload", async () => {
		const id = "reload-back-4";
		try {
			const first = await boot({ sessionId: id, model: DEEPSEEK, oauth: false });
			await first.emit("model_select", { type: "model_select", model: DEEPSEEK, source: "set" }, first.ctx);
			assert.equal(deliberateSelections().has(id), true);
			first.ctx.model = ASTRA;
			await first.emit("model_select", { type: "model_select", model: ASTRA, source: "set" }, first.ctx);
			assert.equal(deliberateSelections().has(id), false);
			await first.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, first.ctx);
			const second = await boot({ sessionId: id, model: DEEPSEEK, oauth: false, reload: true });
			await second.emit("session_start", { type: "session_start", reason: "reload" }, second.ctx);
			assert.equal(second.notices.length, 1);
			assert.match(second.notices[0].message, /resolved to deepseek\/deepseek-flash/);
		} finally {
			deliberateSelections().delete(id);
		}
	});

	test("without a session id a deliberate switch does not survive /reload", async () => {
		const before = deliberateSelections().size;
		const first = await boot({ model: ASTRA, oauth: false });
		first.ctx.model = DEEPSEEK;
		await first.emit("model_select", { type: "model_select", model: DEEPSEEK, source: "set" }, first.ctx);
		assert.deepEqual(await first.emit("input", { text: "in-memory" }, first.ctx), [{ action: "continue" }]);
		assert.equal(deliberateSelections().size, before, "no session id must record nothing");
		first.ctx.model = ASTRA;
		await first.emit("model_select", { type: "model_select", model: ASTRA, source: "set" }, first.ctx);
		assert.equal(deliberateSelections().size, before);
		await first.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, first.ctx);
		assert.equal(deliberateSelections().size, before);
		const second = await boot({ model: DEEPSEEK, oauth: false, reload: true });
		await second.emit("session_start", { type: "session_start", reason: "reload" }, second.ctx);
		assert.equal(second.notices.length, 1);
		assert.match(second.notices[0].message, /instead of openai\/gpt-6\.3-astra/);
	});

	test("a model_select without a real non-astra id is never recorded across /reload", async () => {
		const events = [
			{ type: "model_select", source: "set" },
			{ type: "model_select", model: { id: "" } },
			{ type: "model_select", model: { id: 7 } },
			undefined,
		];
		for (const [i, event] of events.entries()) {
			const id = `reload-malformed-6-${i}`;
			try {
				const first = await boot({ sessionId: id, model: DEEPSEEK, oauth: false });
				await first.emit("model_select", event, first.ctx);
				assert.equal(deliberateSelections().has(id), false);
				await first.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, first.ctx);
				const second = await boot({ sessionId: id, model: DEEPSEEK, oauth: false, reload: true });
				await second.emit("session_start", { type: "session_start", reason: "reload" }, second.ctx);
				assert.equal(second.notices.length, 1, `event ${JSON.stringify(event)} must not persist`);
			} finally {
				deliberateSelections().delete(id);
			}
		}
	});

	test("a session that ends without a reload drops its record", async () => {
		for (const reason of ["new", "resume", "fork", "quit"]) {
			const id = `reload-shutdown-7-${reason}`;
			try {
				const first = await boot({ sessionId: id, model: ASTRA, oauth: false });
				first.ctx.model = DEEPSEEK;
				await first.emit("model_select", { type: "model_select", model: DEEPSEEK, source: "set" }, first.ctx);
				assert.equal(deliberateSelections().has(id), true);
				await first.emit("session_shutdown", { type: "session_shutdown", reason }, first.ctx);
				assert.equal(deliberateSelections().has(id), false);
				const second = await boot({ sessionId: id, model: DEEPSEEK, oauth: false, reload: true });
				await second.emit("session_start", { type: "session_start", reason: "reload" }, second.ctx);
				assert.equal(second.notices.length, 1, `shutdown reason ${reason} must drop the record`);
			} finally {
				deliberateSelections().delete(id);
			}
		}
	});

	test("only a reload session_start honors the recorded switch", async () => {
		for (const reason of ["startup", "new", "resume", "fork", undefined]) {
			const id = `reload-reason-8-${String(reason)}`;
			try {
				const first = await boot({ sessionId: id, model: ASTRA, oauth: false });
				first.ctx.model = DEEPSEEK;
				await first.emit("model_select", { type: "model_select", model: DEEPSEEK, source: "set" }, first.ctx);
				await first.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, first.ctx);
				const second = await boot({ sessionId: id, model: DEEPSEEK, oauth: false, reload: true });
				await second.emit("session_start", { type: "session_start", reason }, second.ctx);
				assert.equal(second.notices.length, 1, `reason ${String(reason)} must not drop the launch question`);
				assert.deepEqual(await second.emit("input", { text: "go" }, second.ctx), [{ action: "handled" }]);
			} finally {
				deliberateSelections().delete(id);
			}
		}
	});

	test("after a reload every fail-closed cause still blocks when Astra is selected again", async () => {
		const cases: {
			name: string;
			oauth?: boolean;
			status?: { configured: boolean; source?: string };
			error?: string;
			argv?: string[];
			model?: unknown;
			pattern: RegExp;
		}[] = [
			{
				name: "missing sign-in",
				oauth: false,
				status: { configured: false },
				pattern: /no OpenAI ChatGPT sign-in is configured/,
			},
			{
				name: "API key only",
				oauth: false,
				status: { configured: true, source: "stored" },
				pattern: /API key, not a ChatGPT sign-in/,
			},
			{
				name: "wrong provider",
				oauth: true,
				model: OPENROUTER_ASTRA,
				pattern: /resolved to openrouter\/openai\/gpt-6\.3-astra/,
			},
			{
				name: "registry error",
				oauth: true,
				error: "models.json: bad provider",
				pattern: /model registry reported an error/,
			},
			{
				name: "inline key",
				oauth: true,
				argv: ["node", "pi", "--provider", "openai", "--model", BOSS_MODEL_ID, "--api-key", "sk-x"],
				pattern: /inline --api-key/,
			},
		];
		for (const [i, c] of cases.entries()) {
			const id = `reload-failclosed-9-${i}`;
			try {
				const first = await boot({ sessionId: id, argv: c.argv, model: ASTRA, oauth: false });
				first.ctx.model = DEEPSEEK;
				await first.emit("model_select", { type: "model_select", model: DEEPSEEK, source: "set" }, first.ctx);
				await first.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, first.ctx);
				const second = await boot({
					sessionId: id,
					argv: c.argv,
					model: DEEPSEEK,
					oauth: c.oauth,
					status: c.status,
					error: c.error,
					reload: true,
				});
				await second.emit("session_start", { type: "session_start", reason: "reload" }, second.ctx);
				assert.equal(second.notices.length, 0, `${c.name}: the deliberate switch still applies after reload`);
				second.ctx.model = c.model ?? ASTRA;
				await second.emit("model_select", { type: "model_select", model: second.ctx.model, source: "set" }, second.ctx);
				assert.equal(second.notices.length, 1, `${c.name}: selecting Astra again must block`);
				assert.match(second.notices[0].message, c.pattern);
			} finally {
				deliberateSelections().delete(id);
			}
		}
	});

	test("a same-model /model re-selection after /reload unblocks on the next prompt with no model_select event", async () => {
		const id = "reload-same-model-10";
		const branch: any[] = [
			{ type: "message", id: "m1", message: { role: "user", content: "hi" } },
			{ type: "model_change", id: "c1", provider: "deepseek", modelId: "deepseek-flash" },
		];
		try {
			const first = await boot({ sessionId: id, branch, model: DEEPSEEK, oauth: false });
			await first.emit("session_start", { type: "session_start", reason: "startup" }, first.ctx);
			assert.equal(first.notices.length, 1, "old transcript entries do not unblock a launch-astra session");
			await first.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, first.ctx);

			const second = await boot({ sessionId: id, branch, model: DEEPSEEK, oauth: false, reload: true });
			await second.emit("session_start", { type: "session_start", reason: "reload" }, second.ctx);
			assert.equal(second.notices.length, 1, "reload alone carries no new evidence");
			// `/model deepseek/deepseek-flash` on the current model: pi appends a model_change entry,
			// but `_emitModelSelect` skips the equal model, so no model_select event is emitted.
			branch.push({ type: "model_change", id: "c2", provider: "deepseek", modelId: "deepseek-flash" });
			assert.deepEqual(await second.emit("input", { text: "next" }, second.ctx), [{ action: "continue" }]);
			assert.equal(deliberateSelections().has(id), true);

			// The transcript proof is recorded for the reload that follows.
			await second.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, second.ctx);
			const third = await boot({ sessionId: id, branch, model: DEEPSEEK, oauth: false, reload: true });
			await third.emit("session_start", { type: "session_start", reason: "reload" }, third.ctx);
			assert.equal(third.notices.length, 0);
			assert.deepEqual(await third.emit("input", { text: "still deepseek" }, third.ctx), [{ action: "continue" }]);
		} finally {
			deliberateSelections().delete(id);
		}
	});

	test("a transcript model_change back to Astra clears the recorded selection without an event", async () => {
		const id = "reload-transcript-astra-11";
		const branch: any[] = [];
		try {
			const first = await boot({ sessionId: id, branch, model: DEEPSEEK, oauth: false });
			await first.emit("session_start", { type: "session_start", reason: "startup" }, first.ctx);
			branch.push({ type: "model_change", id: "c1", provider: "deepseek", modelId: "deepseek-flash" });
			assert.deepEqual(await first.emit("input", { text: "x" }, first.ctx), [{ action: "continue" }]);
			assert.equal(deliberateSelections().has(id), true);
			branch.push({ type: "model_change", id: "c2", provider: "openai", modelId: BOSS_MODEL_ID });
			await first.emit("input", { text: "y" }, first.ctx);
			assert.equal(deliberateSelections().has(id), false);
			await first.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, first.ctx);
			const second = await boot({ sessionId: id, branch, model: DEEPSEEK, oauth: false, reload: true });
			await second.emit("session_start", { type: "session_start", reason: "reload" }, second.ctx);
			assert.equal(second.notices.length, 1);
			assert.match(second.notices[0].message, /resolved to deepseek\/deepseek-flash/);
		} finally {
			deliberateSelections().delete(id);
		}
	});

	test("a transcript selection without a session id unblocks in memory but records nothing", async () => {
		const before = deliberateSelections().size;
		const branch: any[] = [];
		const first = await boot({ branch, model: DEEPSEEK, oauth: false });
		await first.emit("session_start", { type: "session_start", reason: "startup" }, first.ctx);
		assert.equal(first.notices.length, 1);
		branch.push({ type: "model_change", id: "c1", provider: "deepseek", modelId: "deepseek-flash" });
		assert.deepEqual(await first.emit("input", { text: "x" }, first.ctx), [{ action: "continue" }]);
		assert.equal(deliberateSelections().size, before, "no session id must record nothing");
	});

	test("an event-less session_start and session_shutdown never throw", async () => {
		const id = "reload-no-event-12";
		try {
			const first = await boot({ sessionId: id, model: DEEPSEEK, oauth: false });
			await first.emit("session_start", undefined, first.ctx);
			assert.equal(first.notices.length, 1, "no event is not a reload");
			await first.emit("session_shutdown", undefined, first.ctx);
		} finally {
			deliberateSelections().delete(id);
		}
	});
});

describe("transcript selection helpers", () => {
	test("branchLength reads the branch array or undefined", () => {
		assert.equal(branchLength({ sessionManager: { getBranch: () => [{}, {}] } }), 2);
		assert.equal(branchLength({ sessionManager: { getBranch: () => "no" } }), undefined);
		assert.equal(branchLength({ sessionManager: { getBranch: () => ({ length: 2 }) } }), undefined);
		assert.equal(
			branchLength({
				sessionManager: {
					getBranch: () => {
						throw new Error("boom");
					},
				},
			}),
			undefined,
		);
		assert.equal(branchLength({ sessionManager: {} }), undefined);
		assert.equal(branchLength({ sessionManager: undefined }), undefined);
		assert.equal(branchLength({}), undefined);
		assert.equal(branchLength(undefined), undefined);
	});

	test("selectionAfterBoundary returns the last real model_change after the boundary", () => {
		const branch: any[] = [
			{ type: "model_change", provider: "openrouter", modelId: "moonshotai/kimi-k2" },
			undefined,
			{ type: "message" },
			{ type: "model_change", provider: "openai", modelId: BOSS_MODEL_ID },
			{ type: "model_change", provider: "x" },
			{ type: "model_change", provider: "y", modelId: "" },
			{ type: "model_change", provider: 7, modelId: "deepseek-flash" },
			{ type: "model_change", provider: "y2", modelId: "" },
			{ type: "model_change", provider: "z", modelId: 7 },
		];
		const ctx = { sessionManager: { getBranch: () => branch } };
		assert.equal(selectionAfterBoundary(ctx, undefined), undefined);
		assert.equal(selectionAfterBoundary(ctx, "2" as any), undefined);
		assert.equal(selectionAfterBoundary(ctx, branch.length), undefined);
		assert.equal(selectionAfterBoundary(ctx, branch.length - 1), undefined);
		assert.equal(selectionAfterBoundary(ctx, branch.length + 5), undefined);
		assert.deepEqual(selectionAfterBoundary(ctx, 0), { provider: "", modelId: "deepseek-flash" });
		assert.deepEqual(selectionAfterBoundary(ctx, 2), { provider: "", modelId: "deepseek-flash" });
		assert.deepEqual(selectionAfterBoundary(ctx, 3), { provider: "", modelId: "deepseek-flash" });
		assert.deepEqual(selectionAfterBoundary(ctx, 6), { provider: "", modelId: "deepseek-flash" });
		const early = { sessionManager: { getBranch: () => [{ type: "model_change", provider: "openrouter", modelId: "moonshotai/kimi-k2" }] } };
		assert.deepEqual(selectionAfterBoundary(early, 0), { provider: "openrouter", modelId: "moonshotai/kimi-k2" });
		assert.equal(selectionAfterBoundary({ sessionManager: { getBranch: () => "no" } }, 0), undefined);
		assert.equal(selectionAfterBoundary({ sessionManager: { getBranch: () => ({ length: 2 }) } }, 0), undefined);
		assert.equal(selectionAfterBoundary({ sessionManager: {} }, 0), undefined);
		assert.equal(selectionAfterBoundary({}, 0), undefined);
		assert.equal(selectionAfterBoundary(undefined, 0), undefined);
		assert.equal(
			selectionAfterBoundary(
				{
					sessionManager: {
						getBranch: () => {
							throw new Error("boom");
						},
					},
				},
				0,
			),
			undefined,
		);
	});
});

describe("sessionIdOf and deliberateSelections", () => {
	test("reads only a non-empty string session id and survives a broken manager", () => {
		assert.equal(sessionIdOf({ sessionManager: { getSessionId: () => "s-1" } }), "s-1");
		assert.equal(sessionIdOf({ sessionManager: { getSessionId: () => 42 } }), undefined);
		assert.equal(sessionIdOf({ sessionManager: { getSessionId: () => "" } }), undefined);
		assert.equal(
			sessionIdOf({
				sessionManager: {
					getSessionId: () => {
						throw new Error("gone");
					},
				},
			}),
			undefined,
		);
		assert.equal(sessionIdOf({ sessionManager: {} }), undefined);
		assert.equal(sessionIdOf({ sessionManager: undefined }), undefined);
		assert.equal(sessionIdOf({}), undefined);
		assert.equal(sessionIdOf(undefined), undefined);
	});

	test("the record is one process-global set under the shared symbol", () => {
		const first = deliberateSelections();
		const second = deliberateSelections();
		assert.ok(first instanceof Set);
		assert.equal(first, second);
		assert.equal((globalThis as any)[DELIBERATE_SELECTIONS_KEY], first);
		assert.equal(Symbol.keyFor(DELIBERATE_SELECTIONS_KEY), "pi.boss-oauth-only.deliberate-selections");
	});
});

describe("the constants the other layers use", () => {
	test("the footer status key is the extension's own name", () => {
		assert.equal(STATUS_KEY, "boss-oauth-only");
	});

	test("the reference is provider/id", () => {
		assert.equal(BOSS_MODEL_REFERENCE, `${BOSS_PROVIDER}/${BOSS_MODEL_ID}`);
		assert.equal(BOSS_MODEL_REFERENCE, "openai/gpt-6.3-astra");
	});
});
