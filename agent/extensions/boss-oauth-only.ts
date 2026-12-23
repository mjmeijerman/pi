/**
 * boss-oauth-only: Boss Astra runs on a ChatGPT subscription sign-in, or not at all.
 *
 * Radar basis: #29 harness quality evaluation — the regression is measured, not felt: a Boss
 * launched with `--model openai/gpt-6.3-astra` while only OpenRouter had credentials resolved to
 * `openrouter/openai/gpt-6.3-astra` (pi's `resolveCliModel` lets a sole usable provider win) and
 * billed $26.16 to a pay-per-use key. #17 risk-tiered human oversight: spending is a High-tier
 * action and gets a gate, not a hope.
 *
 * The gate fails closed before any paid request for the Boss's model (id `gpt-6.3-astra`, bare or
 * provider-prefixed): the session must actually call `openai/gpt-6.3-astra`, OpenAI must be signed
 * in with OAuth (a ChatGPT plan), no inline `--api-key` may be present, and the model registry must
 * report no error. Anything else — absent auth, an API-key-only credential, a stored credential
 * that does not resolve, a mis-resolved provider, a registry error — blocks with the one command
 * that fixes it: `/login openai`.
 *
 * What it does not touch: every other model (DeepSeek workers, learners, other astra ids, custom
 * models from models.json) passes straight through; the guard is keyed on the Boss's model id, not
 * on the provider or on who is running.
 *
 * Blocking is layered over the places a run can start, because a hook that throws is only logged:
 * the prompt is handled without a run (`input`), a run that starts anyway is aborted during
 * `before_agent_start`, prompt-cache warming is refused (`cache_warming_decision`), and the last
 * check before a payload leaves (`context`) aborts again. A person who runs `/login openai` in the
 * same session is unblocked on the next prompt: the check reads the registry live, never a latch.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** The one provider the Boss's subscription lives on. */
export const BOSS_PROVIDER = "openai";
/** The Boss's model id, without the provider prefix. */
export const BOSS_MODEL_ID = "gpt-6.3-astra";
/** Provider and id together, what a correct resolution must be. */
export const BOSS_MODEL_REFERENCE = `${BOSS_PROVIDER}/${BOSS_MODEL_ID}`;
/** The one command that gives the Boss a ChatGPT sign-in. */
export const LOGIN_COMMAND = "/login openai";
/** The CLI flag that would bill an API key instead of the plan. */
export const INLINE_API_KEY_FLAG = "--api-key";
/** Status key the footer carries while the gate is closed. */
export const STATUS_KEY = "boss-oauth-only";

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** Drop a trailing `:<thinking>` suffix; any other colon suffix (`:batch`) stays part of the id. */
export function stripThinking(text: string): string {
	const at = text.lastIndexOf(":");
	if (at <= 0) return text;
	return THINKING_LEVELS.has(text.slice(at + 1).toLowerCase()) ? text.slice(0, at) : text;
}

/**
 * Is this the Boss's Astra id? Bare (`gpt-6.3-astra`) or provider-prefixed
 * (`openai/gpt-6.3-astra`, which is OpenRouter's id for the same paid model, and the shape an
 * ambiguous `--model openai/gpt-6.3-astra` kept), optionally with a thinking suffix.
 */
export function isBossAstraId(value: unknown): boolean {
	if (typeof value !== "string") return false;
	const id = stripThinking(value.trim().toLowerCase());
	return id === BOSS_MODEL_ID || id.endsWith(`/${BOSS_MODEL_ID}`);
}

/** What the process argv asked for: the model, the provider and whether an inline key was passed. */
export function readArgv(argv: readonly unknown[]): {
	model: string | undefined;
	provider: string | undefined;
	inlineApiKey: boolean;
} {
	let model: string | undefined;
	let provider: string | undefined;
	let inlineApiKey = false;
	// A value is the next word only when it is a string that is not itself a flag: `--model --
	// provider openai` names no model, it names a provider with the model left out. The value stays
	// in the stream — it cannot start with `--`, so it is never mistaken for a flag — and that keeps
	// the scan a single pass with no index arithmetic.
	const value = (i: number): string | undefined => {
		const next = argv[i + 1];
		return typeof next === "string" && !next.startsWith("--") ? next : undefined;
	};
	argv.forEach((arg, i) => {
		if (arg === "--model") model = value(i);
		else if (typeof arg === "string" && arg.startsWith("--model=")) model = arg.slice("--model=".length);
		else if (arg === "--provider") provider = value(i);
		else if (typeof arg === "string" && arg.startsWith("--provider=")) provider = arg.slice("--provider=".length);
		else if (arg === INLINE_API_KEY_FLAG || (typeof arg === "string" && arg.startsWith(`${INLINE_API_KEY_FLAG}=`))) {
			inlineApiKey = true;
		}
	});
	return { model, provider, inlineApiKey };
}

/** What the runtime says about the OpenAI credential, read through the model registry. */
export interface OpenaiAuthStatus {
	configured?: boolean;
	source?: string;
	label?: string;
}

/** What the process was asked for at launch, as `readArgv` found it. */
export interface AskedModel {
	model?: string | undefined;
	inlineApiKey?: boolean | undefined;
}

/** Everything the decision depends on, so a test can drive it with no pi and no credentials. */
export interface BossAuthFacts {
	/** The model the session will actually call (`ctx.model`). */
	model?: { provider?: unknown; id?: unknown } | undefined;
	/** What was asked for, so a mis-resolved provider or a fallen-back model is caught. */
	asked?: AskedModel | undefined;
	/** `ctx.modelRegistry.isUsingOAuth(ctx.model)` — the public wrapper takes the model, not a provider id. */
	openaiOAuth: boolean;
	/** `ctx.modelRegistry.getProviderAuthStatus("openai")`. */
	openaiAuth?: OpenaiAuthStatus;
	/** `ctx.modelRegistry.getError()`. */
	registryError?: string | undefined;
}

function blockMessage(reason: string): string {
	return `boss-oauth-only: Boss Astra is ChatGPT-subscription only — ${reason}. Run ${LOGIN_COMMAND} (choose "Sign in with ChatGPT"), then retry; no request was sent.`;
}

/**
 * The verdict for one request: `undefined` allows it, a string is the message to show. Only the
 * Boss's Astra is ever judged; every other model is allowed without reading auth at all.
 */
export function bossAstraBlocked(facts: BossAuthFacts): string | undefined {
	const asked = facts.asked ?? {};
	const provider = typeof facts.model?.provider === "string" ? facts.model.provider : "";
	const modelId = typeof facts.model?.id === "string" ? facts.model.id : "";
	const wanted = isBossAstraId(asked.model) || isBossAstraId(modelId);
	if (!wanted) return undefined;
	if (facts.registryError) return blockMessage(`the model registry reported an error (${facts.registryError})`);
	const bare = stripThinking(modelId.trim().toLowerCase());
	if (provider !== BOSS_PROVIDER || bare !== BOSS_MODEL_ID) {
		return blockMessage(`it resolved to ${provider || "no provider"}/${modelId || "no model"} instead of ${BOSS_MODEL_REFERENCE}`);
	}
	if (asked.inlineApiKey) return blockMessage("an inline --api-key would bill the OpenAI API key, not the plan");
	if (!facts.openaiOAuth) {
		const status = facts.openaiAuth;
		if (status?.configured === false && status.source === "stored") {
			return blockMessage("the stored OpenAI credential does not resolve");
		}
		if (status?.configured === false) return blockMessage("no OpenAI ChatGPT sign-in is configured");
		if (status?.configured === true) {
			return blockMessage("OpenAI is authenticated with an API key, not a ChatGPT sign-in");
		}
		return blockMessage("OpenAI is not authenticated with a ChatGPT sign-in");
	}
	return undefined;
}

/** Read the facts from a live extension context. Unreadable answers fail closed for the Boss. */
export function factsFromContext(ctx: any): BossAuthFacts {
	const registry = ctx?.modelRegistry;
	const model = ctx?.model;
	const facts: BossAuthFacts = { model, openaiOAuth: false };
	const note = (error: unknown, what: string) => {
		if (facts.registryError !== undefined) return;
		facts.registryError = `${what}: ${error instanceof Error ? error.message : String(error)}`;
	};
	try {
		if (typeof registry?.getError === "function") {
			const error = registry.getError();
			if (error) facts.registryError = String(error);
		}
	} catch (error) {
		note(error, "getError failed");
	}
	try {
		// ModelRegistry.isUsingOAuth(model) is the supported facade: it reads model.provider and
		// delegates to the runtime, so a provider id string evaluates to undefined and false.
		if (typeof registry?.isUsingOAuth === "function" && model && typeof model === "object") {
			facts.openaiOAuth = registry.isUsingOAuth(model) === true;
		}
	} catch (error) {
		note(error, "isUsingOAuth failed");
	}
	try {
		if (typeof registry?.getProviderAuthStatus === "function") {
			const status = registry.getProviderAuthStatus(BOSS_PROVIDER);
			if (status && typeof status === "object") facts.openaiAuth = status;
		}
	} catch (error) {
		note(error, "getProviderAuthStatus failed");
	}
	return facts;
}

export default function bossOauthOnly(pi: ExtensionAPI) {
	// What the process was asked for at launch. Kept so a Boss that asked for astra and resolved to
	// another provider (or fell back to a default) is still caught, and dropped the moment the person
	// deliberately picks another model in-session (`/model`, Ctrl+P, `pi.setModel()`) so manual
	// unrelated use is not blocked by a stale launch flag. The inline key cannot be dropped: it
	// outlives every model switch in this process.
	const launch = readArgv(process.argv);
	let requestedModel: string | undefined = launch.model;
	const keyed = Boolean(launch.inlineApiKey);
	const verdict = (ctx: any): string | undefined =>
		bossAstraBlocked({ ...factsFromContext(ctx), asked: { model: requestedModel, inlineApiKey: keyed } });
	const report = (ctx: any, message: string): void => {
		try {
			ctx.ui.notify(message, "error");
		} catch {
			// A gate that breaks the session is worse than the message it lost.
		}
		try {
			ctx.ui.setStatus(STATUS_KEY, `Boss Astra blocked — ${LOGIN_COMMAND}`);
		} catch {
			// The status line is a courtesy, the gate is the handler.
		}
	};
	const clear = (ctx: any): void => {
		try {
			ctx.ui.setStatus(STATUS_KEY, undefined);
		} catch {
			// Nothing to clear on a surface whose status line refuses.
		}
	};

	// Says it at startup, including a resumed session whose recorded model is the Boss's.
	pi.on("session_start", async (_event: unknown, ctx: any) => {
		const message = verdict(ctx);
		if (message) report(ctx, message);
		else clear(ctx);
	});

	// `/model`, Ctrl+P or `pi.setModel()` can pick the Boss's model after startup — including a
	// deliberate switch away from the launch model, which ends the launch question.
	pi.on("model_select", async (event: any, ctx: any) => {
		if (!isBossAstraId(event?.model?.id)) requestedModel = undefined;
		const message = verdict(ctx);
		if (message) report(ctx, message);
		else clear(ctx);
	});

	// No run starts at all: the prompt is handled and the person keeps the session, so `/login
	// openai` can be typed right there and the next prompt goes through.
	pi.on("input", async (_event: unknown, ctx: any) => {
		const message = verdict(ctx);
		if (!message) return { action: "continue" };
		report(ctx, message);
		return { action: "handled" };
	});

	// A run that starts anyway (a custom message, a continuation) is aborted before its first
	// model request: pi stops a run aborted during `before_agent_start` at `agent_start`.
	pi.on("before_agent_start", async (_event: unknown, ctx: any) => {
		const message = verdict(ctx);
		if (!message) return;
		report(ctx, message);
		if (ctx && typeof ctx.abort === "function") ctx.abort();
	});

	// An idle session must not warm the prompt cache on a paid provider either.
	pi.on("cache_warming_decision", async (_event: unknown, ctx: any) => {
		return verdict(ctx) ? { action: "stop" } : undefined;
	});

	// Last check before the payload is dispatched.
	pi.on("context", async (_event: unknown, ctx: any) => {
		if (!verdict(ctx)) return;
		if (ctx && typeof ctx.abort === "function") ctx.abort();
	});
}
