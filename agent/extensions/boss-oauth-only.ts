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
 * A deliberate switch away from the launch model ends the launch question, and `/reload` re-runs
 * this factory with the same process argv, so the launch question would come back and block the
 * session on the model the person chose. Two things end it again after a reload, both positive
 * proof of a deliberate selection in this process: a `model_select` event naming a non-astra model
 * (recorded per session id in a `Symbol.for` global, the same shape calm-view uses), and a
 * non-astra `model_change` entry appended to the session transcript after the last `session_start`
 * (pi appends one on every `setModel`, even when the model is unchanged and `_emitModelSelect`
 * suppresses the event, so a same-model `/model` re-selection leaves that trace and no event). A
 * resolved model that merely looks different is not evidence — a silent fallback is still blocked —
 * and no record crosses a session or a process.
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
/** Process-global record of session ids where a `model_select` event picked a non-astra model. */
export const DELIBERATE_SELECTIONS_KEY = Symbol.for("pi.boss-oauth-only.deliberate-selections");

/**
 * Session ids whose launch question was ended by a deliberate `model_select` in this process.
 * Shared through `globalThis` because `/reload` evaluates this module again in the same process,
 * and keyed by session id so `/new` or `/resume` cannot inherit another session's choice.
 */
export function deliberateSelections(): Set<string> {
	const record = globalThis as unknown as Record<symbol, Set<string> | undefined>;
	let set = record[DELIBERATE_SELECTIONS_KEY];
	if (!set) {
		set = new Set<string>();
		record[DELIBERATE_SELECTIONS_KEY] = set;
	}
	return set;
}

/** The session id a live context carries, or undefined when the host has no usable session manager. */
export function sessionIdOf(ctx: any): string | undefined {
	if (!ctx) return undefined;
	const manager = ctx.sessionManager;
	let id: unknown;
	try {
		id = manager.getSessionId();
	} catch {
		// Missing or throwing getSessionId: the session cannot name itself, so there is no evidence.
	}
	return typeof id === "string" && id ? id : undefined;
}

/** How many entries the session branch holds right now, or undefined when it cannot be read. */
export function branchLength(ctx: any): number | undefined {
	if (!ctx) return undefined;
	const manager = ctx.sessionManager;
	let branch: unknown;
	try {
		branch = manager.getBranch();
	} catch {
		// Missing or throwing getBranch: an unreadable branch is no boundary; the gate stays closed.
	}
	return Array.isArray(branch) ? branch.length : undefined;
}

/**
 * The last `model_change` entry added to the branch at or after `boundary`. Pi appends one on every
 * `setModel` / `cycleModel` call — even when the model did not change and `model_select` is skipped —
 * so it is the transcript's own proof of a selection. Entries that were already there at startup
 * (a resumed session, a fallback that answered as another model) are never read.
 */
export function selectionAfterBoundary(
	ctx: any,
	boundary: number | undefined,
): { provider: string; modelId: string } | undefined {
	if (typeof boundary !== "number") return undefined;
	if (!ctx) return undefined;
	const manager = ctx.sessionManager;
	let branch: unknown;
	try {
		branch = manager.getBranch();
	} catch {
		// Missing or throwing getBranch: an unreadable transcript is no proof; the launch question stays.
	}
	if (!Array.isArray(branch)) return undefined;
	let last: { provider: string; modelId: string } | undefined;
	for (const entry of branch.slice(boundary)) {
		if (entry?.type !== "model_change") continue;
		if (typeof entry.modelId !== "string" || !entry.modelId) continue;
		last = { provider: typeof entry.provider === "string" ? entry.provider : "", modelId: entry.modelId };
	}
	return last;
}

/** Drop a session's record; a context that names no session has nothing to drop. */
function forgetSession(ctx: any): void {
	deliberateSelections().delete(sessionIdOf(ctx) as string);
}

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
	// Entries already on the session branch when this instance starts are not this process's proof.
	let transcriptBoundary: number | undefined;

	// A `model_change` entry past the boundary is a `setModel`/`cycleModel` in this process: it drops
	// the launch question and is recorded for the next reload, exactly as a `model_select` event is.
	const applyTranscriptSelection = (ctx: any): void => {
		const selection = selectionAfterBoundary(ctx, transcriptBoundary);
		if (!selection) return;
		if (!isBossAstraId(selection.modelId)) {
			requestedModel = undefined;
			const id = sessionIdOf(ctx);
			if (id) deliberateSelections().add(id);
		} else {
			forgetSession(ctx);
		}
	};
	const verdict = (ctx: any): string | undefined => {
		applyTranscriptSelection(ctx);
		return bossAstraBlocked({ ...factsFromContext(ctx), asked: { model: requestedModel, inlineApiKey: keyed } });
	};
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

	// Says it at startup, including a resumed session whose recorded model is the Boss's. A reload
	// re-runs this factory with the same argv, so a deliberate switch recorded for this session is
	// the one proof that re-ends the launch question; nothing else — not the resolved model — does.
	pi.on("session_start", async (event: any, ctx: any) => {
		// Everything already in the transcript is the past; only what lands after this point is proof.
		transcriptBoundary = branchLength(ctx);
		if (event?.reason === "reload") {
			const id = sessionIdOf(ctx);
			if (id && deliberateSelections().has(id)) requestedModel = undefined;
		}
		const message = verdict(ctx);
		if (message) report(ctx, message);
		else clear(ctx);
	});

	// `/model`, Ctrl+P or `pi.setModel()` can pick the Boss's model after startup — including a
	// deliberate switch away from the launch model, which ends the launch question. Only a
	// `model_select` event naming a real non-astra model is recorded for the reload that follows.
	pi.on("model_select", async (event: any, ctx: any) => {
		const selected = event?.model?.id;
		const id = sessionIdOf(ctx);
		if (!isBossAstraId(selected)) {
			requestedModel = undefined;
			if (id && typeof selected === "string" && selected) deliberateSelections().add(id);
		} else {
			forgetSession(ctx);
		}
		const message = verdict(ctx);
		if (message) report(ctx, message);
		else clear(ctx);
	});

	// A session that ends without a reload takes its record with it: `/new` and `/resume` load
	// another session, and a finished session's choice is not evidence for a later one.
	pi.on("session_shutdown", async (event: any, ctx: any) => {
		if (event?.reason === "reload") return;
		forgetSession(ctx);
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
