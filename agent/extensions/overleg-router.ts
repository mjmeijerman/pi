/**
 * overleg-router — the Overleg role's model router and Astra circuit breaker.
 *
 * Radar basis: #20 stateful guardrails — the rule has state and a window, instead of one
 * per-request decision; #17 risk-tiered human oversight, for the person's own conversation not
 * being paid for on a metered key when a subscription is missing. The problem: the plan puts the
 * human conversation on OpenAI Astra medium (always, no token budget) and the Werk-Boss and every
 * worker/automated notice on DeepSeek, with an automatic fallback when Astra is unavailable,
 * rate-limited, quota-limited or auth-fails. Measured by the new
 * `agent/extensions/__tests__/overleg-router.test.ts`: `bin/test-changed --base main` exits 0.
 *
 * Scope: only the Overleg role routes. The role is identified through the hooks the two fixed tabs
 * already expose: `PI_SPACE_ROLE=overleg` (when a launcher sets it), the role's own saved session
 * (`overleg.jsonl` in `agent/space-lib.sh`'s `space_overleg_session` and in the tab argv), and the
 * space record's `overleg_session` field. A session carrying `PI_WORKER` is never routed: workers
 * stay DeepSeek no matter what their session file is called.
 *
 * Routing, per turn:
 *   - A human-typed message (input event with source "interactive" and none of the automated
 *     notice prefixes) runs on `openai/gpt-6.3-astra` at `medium` thinking, with no budget cap.
 *   - An automated message (anything not typed by the person: `delegate:`, `guard:`, `harness:`,
 *     `space:`, `notify:`, `worker:` notices or an extension/rpc source) runs on
 *     `deepseek/deepseek-flash` at `high` thinking and never touches Astra.
 *   - Every other role (Werk-Boss, workers, learners) is untouched: no handler call does
 *     anything when the role check fails.
 *   - `PI_OVERLEG_ROUTER=0` (also `false`, `off`, `no`) is the explicit opt-out: the extension
 *     does nothing at all.
 *
 * The person's own model choice:
 *   - Picking DeepSeek (`/model` or model cycling) pins this session to DeepSeek Flash high: every
 *     later human turn stays there instead of being switched back to Astra.
 *   - Picking Astra, or running `/overleg-astra`, pins the session to Astra and closes the breaker:
 *     the next human turn tries Astra again and the Astra budget never switches it back. An
 *     over-budget request first condenses Observational Memory and is measured again; when it
 *     still cannot fit, Astra stays selected and the call is visibly not sent (nothing dropped).
 *   - The router's own programmatic switch (`pi.setModel` inside `applyModel`) and a session
 *     restore are not the person's choice and never change the pin.
 *
 * Astra exhaustion:
 *   - A usage limit (the 5-hour subscription window), quota, 402/429, auth failure or
 *     unavailability - as an HTTP status, a response header or the assistant's error message -
 *     opens the breaker for the window and keeps every human turn on DeepSeek until it ends or the
 *     person retries explicitly. A failed Astra attempt is never left in place: the turn falls back. *
 * Per-turn Astra call cap:
 *   - One human-typed Overleg turn spends at most `MAX_ASTRA_CALLS` (3) Astra model calls,
 *     tool-continuation calls included: `turn_start` fires once per provider request, so the
 *     first three Astra calls are counted and any further continuation of that turn is switched to
 *     DeepSeek Flash high with one short notice.
 *   - The count lives on `RouterState.astraCalls` (compact per-human-turn metadata), reset on
 *     every human `input` event. Research and terminal work belongs on DeepSeek via the Werk-Boss
 *     handoff, so this is the ceiling for what an Overleg conversation may spend on Astra.
 *   - Automated turns are never counted: a non-interactive `input` marks the turn non-human and
 *     its `turn_start` calls never touch the counter.
 *
 * Hard payload limit:
 *   - Before every request — on Astra and on DeepSeek Flash, system prompt, provider-shaped tool
 *     declarations and the model-visible messages (tool results, continuation and retry calls
 *     included) — the chosen model is set first, then the request is measured against
 *     `ASTRA_MAX_TOKENS` (16,000; `PI_OVERLEG_ASTRA_MAX_TOKENS` overrides). The gate runs in
 *     `turn_start`, which fires once per provider request, so a continuation or retry after a
 *     model switch is measured like the first call; `before_provider_request` measures the real
 *     serialized payload as well and never lets an oversized payload be sent.
 *   - Over the limit, the Observational Memory summary is condensed (including omitting oversized
 *     protected lines with the marker and original pointer) and the request measured again. The
 *     condensed text is model-facing only: the session keeps the original.
 *   - When there is no OM summary, the condensation fails, or the request is still over the limit,
 *     the call is stopped before dispatch on every model with one clear visible notice; no model
 *     switch, no retry/fallback loop and nothing dropped from the session or memory. The three-call
 *     cap still counts only the Astra calls that were actually sent, and a new human question
 *     still resets it.
 *   - Every estimate is labelled `~N tokens (estimate, ceil(chars/4))`; provider-reported usage
 *     (input, cache read, cache write, output) is recorded per call as exact by
 *     `overleg-measurement.ts` and shown by `/overleg-measure`; it is never confused with the
 *     footer's exact totalTokens.
 *   - The compact research result is what the compacted request carries; the full tool history is
 *     never trimmed here — that is `tool-context-budget`'s job, and this gate only summarizes OM.
 *
 * Fallback and circuit breaker:
 *   - Astra is judged unavailable before a turn when the registry has no such model, reports a
 *     registry error, has no OpenAI credentials, or reports the credential is not an OAuth
 *     sign-in; `pi.setModel()` returning false is the same answer. The turn then runs on DeepSeek
 *     Flash high, one short notice appears, and the breaker opens.
 *   - A failed Astra request — HTTP 401/403 (auth), 402 (quota), 429 (rate limit), 404 or 5xx
 *     (unavailable) on `after_provider_response`, or an assistant message ending in
 *     `stopReason: "error"` with one of those causes — also switches to DeepSeek Flash high for
 *     that turn, shows the notice once, and opens the breaker.
 *   - The breaker stays open for the limit window: the response's `retry-after` header when it
 *     carries one (seconds or an HTTP date), else `PI_OVERLEG_ROUTER_WINDOW_MS` (default 60 min).
 *     While it is open, human turns stay on DeepSeek with no repeated notice. Once the window has
 *     passed the breaker resets and the next human turn tries Astra again; a fresh failure after
 *     that shows one new notice.
 *   - The breaker lives in this Overleg tab's process and is not reset by a new or resumed
 *     session, so a `/new` inside the window does not hammer Astra again.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readdirSync, readFileSync } from "node:fs";
import { handleStatusInput } from "./overleg-status-gate.ts";
import {
	ASTRA_MAX_TOKENS,
	BUDGET_MARKER,
	applyOmOverride,
	condenseOm,
	estimateTokens,
	measureParts,
	deferredPlan,
	measurePayload,
	measurePayloadChars,
	modelVisibleMessages,
	fitAstraRequest,
	omSummaryOf,
	planAstraBudget,
	providerTools,
	tokenLimit,
	type BudgetPlan,
	type Condensed,
	type FitResult,
	type Projection,
} from "./lib/overleg-budget.ts";
import {
	createCallTrace,
	formatTraceReport,
	recordPayload,
	recordUsage,
	type CallTrace,
} from "./lib/overleg-measurement.ts";
import { fmtEstimateTokens } from "./lib/usage-format.ts";
import { basename, dirname, join, resolve } from "node:path";
import { modelFacingMessages } from "./context-memory-window.ts";
import { sessionFileOf } from "./lib/context-limits.ts";
export { sessionFileOf };
import { fileURLToPath } from "node:url";

const TREE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Role env hook a launcher may set; the session/argv/record hooks are read when it is absent. */
export const ROLE_ENV = "PI_SPACE_ROLE";
/** The one role this extension routes. */
export const OVERLEG_ROLE = "overleg";
/** Explicit opt-out flag: `0`, `false`, `off` or `no` turns every hook into a no-op. */
export const OPTOUT_ENV = "PI_OVERLEG_ROUTER";
/** Circuit-breaker window when the provider gives no `retry-after`. */
export const WINDOW_ENV = "PI_OVERLEG_ROUTER_WINDOW_MS";
/** The Overleg role's own saved session file, named by `space_overleg_session` in space-lib.sh. */
export const OVERLEG_SESSION = "overleg.jsonl";
/** Default limit window: one hour. */
export const DEFAULT_WINDOW_MS = 60 * 60 * 1000;
/** Most Astra model calls one human-typed Overleg turn may spend, continuations included. */
export const MAX_ASTRA_CALLS = 3;

/** Human-typed Overleg turns run here, with no budget cap. */
export const ASTRA = { provider: "openai", id: "gpt-6.3-astra", thinking: "medium" } as const;
/** Automated Overleg turns, and the fallback for every failure, run here. */
export const DEEPSEEK = { provider: "deepseek", id: "deepseek-flash", thinking: "high" } as const;

export type FailureReason = "rate_limit" | "quota" | "auth" | "unavailable";

/** The person's own model choice for a session; `null` means the router still decides. */
export type ManualChoice = "astra" | "deepseek";

export interface Failure {
	reason: FailureReason;
	retryAfterMs?: number;
}

export interface RoleModel {
	provider: string;
	id: string;
}

/** Per-process breaker state: the open window, why it opened, whether the notice was shown. */
export interface RouterState {
	openUntil: number;
	reason: FailureReason | null;
	notified: boolean;
	model: RoleModel | undefined;
	thinking: string | undefined;
	/** Astra calls spent in the current human-typed turn; compact metadata for the cap. */
	astraCalls: number;
	/** Is the running turn a human-typed one? Automated turns are never counted. */
	humanTurn: boolean;
	/** Has the cap notice shown for this human turn? One notice per turn. */
	capNotified: boolean;
	/** Tokens of the request projected before the current Astra call (system + tools + transcript). */
	projectedTokens: number;
	/** Tokens of the last real Astra payload pi serialized, measured in before_provider_request. */
	payloadTokens: number;
	/** Content-free measurement trace of the recent Astra calls, newest last (max 20). */
	traces: CallTrace[];
	/** The trace of the call being prepared or awaiting its provider response. */
	pendingTrace: CallTrace | null;
	/** Monotonic Astra call counter for trace ids (never reset per turn). */
	measureCall: number;
	/** Condensed Observational Memory summary for this human turn, model-facing only. */
	omOverride: string | null;
	/** Is the router itself inside `pi.setModel`? A self-switch is not the person's model choice. */
	applying: number;
	/**
	 * The person's explicit model choice for this session: `"astra"` or `"deepseek"` once they pick
	 * one (`/model`, model cycling or `/overleg-astra`), `null` while the router decides. An explicit
	 * choice is honored by the router and by the Astra budget; it is never silently overridden.
	 */
	manual: ManualChoice | null;
	/** Has the budget notice shown for this human turn? One notice per turn. */
	budgetNotified: boolean;
	/** Has the stop notice for an over-limit request shown for this turn? */
	blockedNotified: boolean;
	/** Trimmed model-facing messages prepared for this request, when structural trimming applied. */
	requestMessages: any[] | null;
	/** Reduced provider tool declarations prepared for this request, or null when unchanged. */
	requestTools: unknown;
	/** Shortened system prompt prepared for this request, or null when unchanged. */
	requestSystem: string | null;
}

export function createRouterState(): RouterState {
	return {
		openUntil: 0,
		reason: null,
		notified: false,
		model: undefined,
		thinking: undefined,
		astraCalls: 0,
		humanTurn: false,
		capNotified: false,
		projectedTokens: 0,
		payloadTokens: 0,
		traces: [],
		pendingTrace: null,
		measureCall: 0,
		omOverride: null,
		budgetNotified: false,
		blockedNotified: false,
		applying: 0,
		manual: null,
		requestMessages: null,
		requestTools: null,
		requestSystem: null,
	};
}

/** Default on; the only way off is the explicit opt-out env flag. */
export function routingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = String(env[OPTOUT_ENV]).trim().toLowerCase();
	return !(value === "0" || value === "false" || value === "off" || value === "no");
}

/** A positive whole number of milliseconds, else the one-hour default. */
export function windowMs(env: NodeJS.ProcessEnv = process.env): number {
	const n = Number(env[WINDOW_ENV]);
	return Number.isFinite(n) && n > 0 ? n : DEFAULT_WINDOW_MS;
}

/** The `--session` value in a process argv, bare or `=`, or undefined when there is none. */
export function sessionFromArgv(argv: readonly unknown[]): string | undefined {
	for (const [i, arg] of argv.entries()) {
		if (arg === "--session") {
			const next = argv[i + 1];
			return typeof next === "string" ? next : undefined;
		}
		if (typeof arg === "string" && arg.startsWith("--session=")) return arg.slice("--session=".length);
	}
	return undefined;
}

/** The state folder this checkout keeps its spaces in, resolved like `bin/space-lib.sh`. */
export function spacesDir(env: NodeJS.ProcessEnv = process.env): string {
	const root = env.PI_SPACE_ROOT || env.PI_BOSS_ROOT || env.PI_HOME || TREE;
	return join(root, "state", "spaces");
}

// Stryker disable BlockStatement: equivalent. An empty catch falls through to `undefined`, the
// same "no record" a `return undefined` gives on a file that cannot be read or parsed.
function readSpaceRecord(path: string): any {
	try {
		return JSON.parse(String(readFileSync(path)));
	} catch {
		return undefined;
	}
}
// Stryker restore BlockStatement

/** Is `sessionFile` the `overleg_session` recorded for any space? Unreadable records are skipped. */
export function recordNamesOverleg(sessionFile: string, env: NodeJS.ProcessEnv = process.env): boolean {
	const dir = spacesDir(env);
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return false;
	}
	const needle = resolve(sessionFile);
	for (const name of names) {
		const saved = readSpaceRecord(join(dir, name, "space.json"))?.overleg_session;
		if (typeof saved !== "string" || saved === "") continue;
		if (resolve(saved) === needle) return true;
	}
	return false;
}

/**
 * Is this the Overleg role? Env role hook first (and `PI_WORKER` always wins as "not Overleg"),
 * then the role's own saved session in the current session file or the launch argv, then the
 * space record's `overleg_session` field.
 */
export function isOverlegRole(
	env: NodeJS.ProcessEnv = process.env,
	sessionFile?: string,
	argv?: readonly unknown[],
): boolean {
	if (env.PI_WORKER) return false;
	const named = typeof env[ROLE_ENV] === "string" ? env[ROLE_ENV].trim().toLowerCase() : "";
	if (named) return named === OVERLEG_ROLE;
	if (sessionFile && basename(sessionFile) === OVERLEG_SESSION) return true;
	const argvSession = argv ? sessionFromArgv(argv) : undefined;
	if (argvSession && basename(argvSession) === OVERLEG_SESSION) return true;
	const candidate = sessionFile || argvSession;
	return candidate ? recordNamesOverleg(candidate, env) : false;
}

/** Notice prefixes the harness writes to a role tab; a typed message with one is not the person. */
export const AUTOMATED_PREFIX = /^\s*(?:delegate|guard|harness|space|notify|worker|overleg-router)\s*:/i;

/** True for everything that is not a person typing at the prompt. */
export function isAutomatedInput(event: any): boolean {
	if (!event) return false;
	if (typeof event.source === "string" && event.source !== "interactive") return true;
	return typeof event.text === "string" && AUTOMATED_PREFIX.test(event.text);
}

/** `retry-after` in milliseconds from headers (seconds, numeric string or HTTP date), or undefined. */
export function retryAfterMs(headers: any, now: number = Date.now()): number | undefined {
	if (!headers || typeof headers !== "object") return undefined;
	for (const key of Object.keys(headers)) {
		if (key.toLowerCase() !== "retry-after") continue;
		const value = Array.isArray(headers[key]) ? headers[key][0] : headers[key];
		if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value * 1000 : undefined;
		const text = String(value).trim();
		if (/^\d+$/.test(text)) return Number(text) * 1000;
		const at = Date.parse(text);
		return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
	}
	return undefined;
}

/**
 * Map an HTTP status to a fallback reason: 401/403 auth, 402 quota, 429 rate limit, 404/5xx down.
 * A subscription usage limit (the 5-hour window) arrives as 429 with the limit in the body; the
 * body is classified by classifyErrorMessage, which reads `usage limit` and `5 hour` as a limit.
 */
export function classifyStatus(status: unknown, headers?: any, now: number = Date.now()): Failure | null {
	const code = Number(status);
	let reason: FailureReason | null = null;
	if (code === 401 || code === 403) reason = "auth";
	else if (code === 402) reason = "quota";
	else if (code === 429) reason = "rate_limit";
	else if (code === 404 || code >= 500) reason = "unavailable";
	return reason ? { reason, retryAfterMs: retryAfterMs(headers, now) } : null;
}

const FAILURE_PATTERNS: readonly (readonly [RegExp, FailureReason])[] = [
	[
		/rate.?limit|too many requests|429|usage.?limit|5.?hour|hourly.?limit|session.?limit|limit reached|limit exhausted|out of usage/i,
		"rate_limit",
	],
	[/quota|insufficient|billing|credit balance|payment required|402|exhausted|out of credits?/i, "quota"],
	[/unauthori[sz]ed|forbidden|invalid.?api.?key|authentication|auth.?fail|401|403/i, "auth"],
	[/unavailable|overloaded|model.?not.?found|not found|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|fetch failed|network|5\d\d/i, "unavailable"],
];

/** Map an assistant error message to a fallback reason, or null when it is not an Astra limit. */
export function classifyErrorMessage(text: unknown): FailureReason | null {
	if (typeof text !== "string") return null;
	for (const [pattern, reason] of FAILURE_PATTERNS) if (pattern.test(text)) return reason;
	return null;
}

/** One short notice per breaker window. */
export function noticeText(reason: FailureReason, windowMilliseconds: number): string {
	const words: Record<FailureReason, string> = {
		rate_limit: "rate-limited",
		quota: "quota-limited",
		auth: "auth failed",
		unavailable: "unavailable",
	};
	const minutes = Math.max(1, Math.round(windowMilliseconds / 60000));
	return `overleg-router: OpenAI Astra is ${words[reason]} — this turn on DeepSeek Flash high; retry Astra in ${minutes} min.`;
}

export function breakerOpen(state: RouterState, now: number): boolean {
	return state.openUntil > now;
}

/** One short notice when a human turn reaches the Astra call cap. */
export function capNoticeText(limit: number = MAX_ASTRA_CALLS): string {
	return `overleg-router: ${limit} Astra calls for this turn reached — continuation on DeepSeek Flash high.`;
}

/** Reset an expired breaker: the window is over, so the next failure may notify again. */
export function expireBreaker(state: RouterState, now: number): boolean {
	if (state.openUntil !== 0 && state.openUntil <= now) {
		state.openUntil = 0;
		state.reason = null;
		state.notified = false;
		return true;
	}
	return false;
}

/** Is this model object (registry model or assistant message) OpenAI Astra? */
export function isAstra(model: any): boolean {
	if (!model || typeof model !== "object") return false;
	const provider = String(model.provider);
	const id = String(model.id ?? model.model).split("/").pop();
	return provider === ASTRA.provider && id === ASTRA.id;
}

/** The registry's model for provider/id, or undefined when it is missing or find throws. */
export function findModel(ctx: any, target: RoleModel): any {
	const registry = ctx?.modelRegistry;
	// Stryker disable next-line ConditionalExpression: equivalent. A registry without `find` would
	// throw on the bind below and return undefined from the catch either way.
	if (typeof registry?.find !== "function") return undefined;
	const find = registry.find.bind(registry);
	// Stryker disable BlockStatement: equivalent. An empty catch falls through to `undefined`, the
	// same answer `return undefined` gives when the lookup throws.
	try {
		return find(target.provider, target.id) || undefined;
	} catch {
		return undefined;
	}
	// Stryker restore BlockStatement
}

/** Do two model descriptors name the same provider and bare model id? */
export function sameModel(model: any, target: RoleModel): boolean {
	if (!model || typeof model !== "object") return false;
	const provider = String(model.provider);
	const id = String(model.id ?? model.model).split("/").pop();
	return provider === target.provider && id === target.id;
}

/** The model the session is on now: the live context first, our last applied model second. */
export function currentModel(ctx: any, state: RouterState): RoleModel | undefined {
	const model = ctx?.model;
	if (model && typeof model === "object") {
		const provider = model.provider === undefined ? "" : String(model.provider);
		const id = String(model.id === undefined ? "" : model.id).split("/").pop()!;
		if (provider || id) return { provider, id };
	}
	return state.model;
}

/** The thinking level in force: pi's own first, the context's copy second. */
export function currentThinking(pi: any, ctx: any): string | undefined {
	const get = pi?.getThinkingLevel;
	// Stryker disable next-line ConditionalExpression: equivalent. A missing getThinkingLevel
	// throws inside the try and falls through to the context's copy either way.
	if (typeof get === "function") {
		let level: unknown;
		// Stryker disable next-line BlockStatement: equivalent. `level` is already undefined when the
		// call throws, so an empty catch block is the same as assigning undefined.
		try {
			level = get.call(pi);
		} catch {
			level = undefined;
		}
		if (typeof level === "string") return level;
	}
	const copy = ctx?.thinkingLevel;
	return typeof copy === "string" ? copy : undefined;
}

/** Switch model and thinking only when they differ, so a routed turn adds no empty model_change. */
export async function applyModel(
	pi: any,
	ctx: any,
	state: RouterState,
	target: RoleModel & { thinking: string },
): Promise<boolean> {
	const model = findModel(ctx, target);
	if (!model) return false;
	if (!sameModel(currentModel(ctx, state), target)) {
		state.applying += 1;
		try {
			if ((await pi.setModel(model)) === false) return false;
		} catch {
			return false;
		} finally {
			// pi fires `model_select` inside setModel: the router's own switch is not a user choice.
			state.applying -= 1;
		}
		state.omOverride = null;
	}
	if (currentThinking(pi, ctx) !== target.thinking) {
		try {
			pi.setThinkingLevel(target.thinking);
		} catch {
			// a host without thinking levels can still run the model
		}
	}
	state.model = { provider: target.provider, id: target.id };
	state.thinking = target.thinking;
	return true;
}

/**
 * Can Astra be tried at all? No model, a registry error, no OpenAI credential, or a credential
 * that is not an OAuth sign-in means the turn goes straight to DeepSeek instead of failing once.
 */
export function astraAvailability(ctx: any): Failure | null {
	const registry = ctx?.modelRegistry;
	// Stryker disable next-line ConditionalExpression: equivalent. Without a registry there is no
	// model to be available, so the guarded probes can only end in the `unavailable` answer.
	if (registry) {
		try {
			// Stryker disable next-line OptionalChaining: equivalent. A missing getError throws into the catch.
			if (registry.getError?.()) return { reason: "unavailable" };
		} catch {
			// unreadable registry error is not evidence of an error
		}
		try {
			// Stryker disable next-line OptionalChaining: equivalent. Missing methods throw into the catch.
			if (registry.getProviderAuthStatus?.(ASTRA.provider)?.configured === false) return { reason: "auth" };
		} catch {
			// an auth lookup that throws is not a ready credential; setModel will give the verdict
		}
	}
	const model = findModel(ctx, ASTRA);
	if (!model) return { reason: "unavailable" };
	try {
		// Stryker disable next-line OptionalChaining: equivalent. A missing isUsingOAuth throws into the catch.
		if (registry?.isUsingOAuth?.(model) === false) return { reason: "auth" };
	} catch {
		// unreadable OAuth probe: let setModel decide
	}
	return null;
}

export interface RouterOptions {
	env?: NodeJS.ProcessEnv;
	now?: () => number;
	argv?: readonly unknown[];
	/** How the Observational Memory summary is condensed; `condenseOm` unless a test injects one. */
	summarizeOm?: (summary: unknown, targetChars: number) => Condensed | null;
}

/**
 * The three parts of the coming request as the provider will receive them: the system prompt
 * (`ctx.getSystemPrompt()`), the provider-shaped tool declarations (name, description, parameters
 * only — registry metadata such as outputSchema/sourceInfo is never sent) and the model-visible
 * messages (`buildSessionProjection().messages`, falling back to the compaction-aware context
 * entries). A host without one of those hooks contributes zero, so the gate never throws and
 * never silently skips a part it can read.
 */
/** Ratio between provider-grounded context usage and this gate's chars/4 estimate; 1 when unavailable. */
export function contextCalibration(ctx: any, estimatedTokens: number): number {
	if (!(estimatedTokens > 0)) return 1;
	const usage = safeCall(() => ctx.getContextUsage(), undefined);
	const tokens = usage?.tokens;
	if (!Number.isFinite(tokens) || tokens <= 0) return 1;
	return tokens / estimatedTokens;
}

export function projectedParts(ctx: any, pi: any): { system: unknown; tools: unknown; messages: unknown } {
	const system = safeCall(() => ctx.getSystemPrompt(), undefined);
	const tools = providerTools(safeCall(() => pi.getAllTools(), undefined));
	const messages = modelVisibleMessages(ctx?.sessionManager);
	return { system, tools, messages };
}

/**
 * The same three parts measured on the deterministic model-facing transcript: the projected
 * messages without pi's system messages (the context hooks never see those) after the context
 * hook's own OM summary bound and role-aware retention, with the role from env or the
 * overleg.jsonl session file. A host whose projection falls back to raw session entries (no
 * `role` on the items) is measured as-is heading into the gate's own OM condense step.
 */
export function facingView(
	ctx: any,
	pi: any,
	env: NodeJS.ProcessEnv = process.env,
): { parts: { system: unknown; tools: unknown; messages: unknown }; blocked: boolean } {
	const parts = projectedParts(ctx, pi);
	const raw = parts.messages;
	if (!Array.isArray(raw) || !raw.every((message) => message && typeof message.role === "string")) {
		return { parts, blocked: false };
	}
	const visible = raw.filter((message) => message.role !== "system");
	const result = modelFacingMessages(visible, env, sessionFileOf(ctx));
	return { parts: { ...parts, messages: result.messages }, blocked: result.retained?.blocked === true };
}

export function facingParts(ctx: any, pi: any, env: NodeJS.ProcessEnv = process.env): { system: unknown; tools: unknown; messages: unknown } {
	return facingView(ctx, pi, env).parts;
}

function safeCall(read: () => any, fallback: any): any {
	try {
		return read();
	} catch {
		return fallback;
	}
}

/** Why a plan was not allowed; shared by the automatic and the manual-Astra notices. */
function planWhy(plan: BudgetPlan): string {
	return plan.reason === "trimmed"
		? "request trimmed to fit the limit"
		: plan.reason === "request-too-large"
			? "system prompt, tools and transcript exceed the limit after trimming"
			: plan.reason === "no-om"
				? "no Observational Memory summary to condense"
				: plan.reason === "insufficient-space"
					? "not enough room to condense Observational Memory"
					: plan.reason === "summarize-failed"
						? "Observational Memory could not be condensed"
						: plan.reason === "still-over"
							? `still ${fmtEstimateTokens(plan.finalTokens)} after condensing Observational Memory`
							: `unexpected budget state ${plan.reason}`;
}

/**
 * One notice when an explicitly chosen Astra request is over the budget: Astra stays selected,
 * the call is not sent (aborted before dispatch), and nothing is dropped.
 */
export const BUDGET_RECOVERY_TEXT =
	"Recovery: your session is intact — shorten the request or run /new for a fresh Overleg session; Astra is tried again on the next message.";

export function manualBudgetNoticeText(plan: BudgetPlan, limitTokens: number = ASTRA_MAX_TOKENS): string {
	return (
		`${BUDGET_MARKER} request ${fmtEstimateTokens(plan.projectedTokens)}, limit ${limitTokens}: ${planWhy(plan)} — ` +
		`not sent; keeping Astra because you chose it, nothing dropped. ${BUDGET_RECOVERY_TEXT}`
	);
}

/** One clear visible notice for a request that cannot fit the hard limit and is not sent. */
export function budgetBlockedNoticeText(
	plan: BudgetPlan,
	limitTokens: number = ASTRA_MAX_TOKENS,
	modelName: string = "the chosen model",
): string {
	return (
		`${BUDGET_MARKER} request ${fmtEstimateTokens(plan.projectedTokens)}, limit ${limitTokens} on ${modelName}: ${planWhy(plan)} — ` +
		`not sent before dispatch; nothing dropped and no other model sent. ${BUDGET_RECOVERY_TEXT}`
	);
}

/** One short notice for a trimmed request that stays on the chosen model. */
export function budgetTrimmedNoticeText(fit: FitResult, limitTokens: number = ASTRA_MAX_TOKENS): string {
	const tools = fit.droppedTools.length > 0 ? `; reduced tools: ${fit.droppedTools.join(", ")}` : "";
	const stubs = fit.trimmedToolResults > 0 ? `; ${fit.trimmedToolResults} old tool output(s) became retrieval references` : "";
	return (
		`${BUDGET_MARKER} request trimmed to ${fmtEstimateTokens(fit.finalTokens)} of limit ${limitTokens} ` +
		`(critical state kept${stubs}${tools}); the session stays unchanged.`
	);
}

/** One short notice for the turn: condensation info or a blocked request with nothing dropped. */
export function budgetNoticeText(plan: BudgetPlan, limitTokens: number = ASTRA_MAX_TOKENS): string {
	if (plan.reason === "summarized") {
		return (
			`${BUDGET_MARKER} Observational Memory condensed by ${plan.condensed?.omittedChars ?? 0} chars for this request ` +
			`(${fmtEstimateTokens(plan.finalTokens)} of limit ${limitTokens}); the full summary stays in the session.`
		);
	}
	return budgetBlockedNoticeText(plan, limitTokens);
}

/** The name of a tool declaration in either provider's wire shape. */
function providerToolName(tool: any): string | undefined {
	if (typeof tool.function?.name === "string") return tool.function.name;
	if (typeof tool.custom?.name === "string") return tool.custom.name;
	if (typeof tool.name === "string") return tool.name;
	return undefined;
}

/** Whether a payload tool already has a provider wire shape rather than the flat budget shape. */
function providerShapedTool(tool: any): boolean {
	return !!tool && typeof tool === "object" && ("type" in tool || "function" in tool || "custom" in tool);
}

/**
 * Carry reduced flat declarations onto the provider's existing tool objects. OpenAI Chat
 * Completions wraps a function as `{type:"function", function:{name,description,parameters}}`;
 * OpenAI Responses puts `{type:"function", name,description,parameters}` (or a `type:"custom"`
 * grammar tool) at the top level. Rewriting those with flat objects made the provider reject the
 * request (`tools[0]: missing field type`), and dropping `type:"custom"` lost grammar tool format.
 */
function reduceProviderTools(existing: any[], reduced: any[]): any[] {
	if (!existing.some(providerShapedTool)) return reduced;
	const byName = new Map<any, any>();
	for (const declaration of reduced) {
		byName.set(declaration?.name, declaration);
	}
	const mapped: any[] = [];
	for (const original of existing) {
		if (!providerShapedTool(original)) {
			mapped.push(original);
			continue;
		}
		const name = providerToolName(original);
		if (name === undefined) {
			mapped.push(original);
			continue;
		}
		const declaration = byName.get(name);
		if (!declaration) continue;
		if (original.function && typeof original.function === "object") {
			mapped.push({
				...original,
				function: {
					...original.function,
					name: declaration.name,
					...(declaration.description !== undefined ? { description: declaration.description } : {}),
					...(declaration.parameters !== undefined ? { parameters: declaration.parameters } : {}),
				},
			});
			continue;
		}
		if (original.custom && typeof original.custom === "object") {
			mapped.push({
				...original,
				custom: {
					...original.custom,
					name: declaration.name,
					...(declaration.description !== undefined ? { description: declaration.description } : {}),
				},
			});
			continue;
		}
		const nextTool: any = { ...original, name: declaration.name };
		if (declaration.description !== undefined) nextTool.description = declaration.description;
		if (declaration.parameters !== undefined && original.type !== "custom") nextTool.parameters = declaration.parameters;
		mapped.push(nextTool);
	}
	return mapped;
}

/** Replace the leading system prompt content in a provider message list without touching the rest. */
function withSystemContent(message: any, system: string): any {
	if (Array.isArray(message.content)) {
		const content = message.content.slice();
		const index = content.findIndex(
			(block: any) =>
				block &&
				typeof block === "object" &&
				(block.type === "text" || block.type === "input_text") &&
				typeof block.text === "string",
		);
		if (index >= 0) content[index] = { ...content[index], text: system };
		else content.unshift({ type: "text", text: system });
		return { ...message, content };
	}
	return { ...message, content: system };
}

/** Apply the turn's trimmed tools/system to the provider payload without mutating the input. */
export function applyRequestOverrides(payload: unknown, state: RouterState): { payload: unknown; changed: boolean } {
	if (!payload || typeof payload !== "object") return { payload, changed: false };
	let next: any = payload;
	let changed = false;
	const copy = (): any => {
		if (next === payload) next = { ...(payload as any) };
		return next;
	};
	if (state.requestTools !== null && Array.isArray((payload as any).tools)) {
		const existing = (payload as any).tools as any[];
		const flatReduced = Array.isArray(state.requestTools) ? state.requestTools : [];
		copy().tools = reduceProviderTools(existing, flatReduced);
		changed = true;
	}
	if (typeof state.requestSystem === "string") {
		if (typeof (payload as any).system === "string") {
			copy().system = state.requestSystem;
			changed = true;
		} else if (typeof (payload as any).instructions === "string") {
			copy().instructions = state.requestSystem;
			changed = true;
		} else {
			for (const field of ["messages", "input"] as const) {
				const list = (payload as any)[field];
				if (!Array.isArray(list)) continue;
				const index = list.findIndex(
					(message: any) =>
						message && typeof message === "object" && (message.role === "system" || message.role === "developer") && message.content !== undefined,
				);
				if (index < 0) continue;
				const patched = list.slice();
				patched[index] = withSystemContent(list[index], state.requestSystem);
				copy()[field] = patched;
				changed = true;
				break;
			}
		}
	}
	return { payload: next, changed };
}

/** Install the handlers on one pi instance and return the breaker state they share. */
export function createOverlegRouter(pi: ExtensionAPI, options: RouterOptions = {}) {
	const env = options.env ?? process.env;
	const now = options.now ?? Date.now;
	const argv = options.argv ?? process.argv;
	const summarizeOm = options.summarizeOm ?? condenseOm;
	const state = createRouterState();

	const active = (ctx: any): boolean =>
		routingEnabled(env) && isOverlegRole(env, sessionFileOf(ctx), argv);

	function notify(ctx: any, text: string, level: string = "warning"): void {
		const notify = ctx?.ui?.notify;
		if (typeof notify === "function") notify.call(ctx.ui, text, level);
	}

	/** Stop the coming provider request: an oversized Astra call is never dispatched. */
	function stopRequest(ctx: any): void {
		if (typeof ctx?.abort === "function") {
			try {
				ctx.abort();
			} catch {
				// nothing else to stop
			}
		}
	}

	/** Record one content-free trace, keeping the newest 20. */
	function pushTrace(projection: Projection, limitTokens: number): CallTrace {
		state.measureCall += 1;
		const trace = createCallTrace(state.measureCall, limitTokens, projection);
		state.traces.push(trace);
		if (state.traces.length > 20) state.traces.splice(0, state.traces.length - 20);
		return trace;
	}

	async function fallbackToDeepSeek(ctx: any, failure: Failure): Promise<void> {
		const retry = failure.retryAfterMs ?? 0;
		const window = retry > 0 ? retry : windowMs(env);
		state.openUntil = now() + window;
		state.reason = failure.reason;
		await applyModel(pi, ctx, state, DEEPSEEK);
		if (!state.notified) {
			state.notified = true;
			notify(ctx, noticeText(failure.reason, window));
		}
	}

	/** Close the breaker: the window is over or the person retried, so a failure may notify again. */
	function clearBreaker(): void {
		state.openUntil = 0;
		state.reason = null;
		state.notified = false;
	}

	/** Record an explicit choice and close the breaker: the choice is the retry. */
	function pickManual(choice: ManualChoice): void {
		state.manual = choice;
		clearBreaker();
	}

	function modelLabel(model: RoleModel | undefined): string {
		return isAstra(model) ? "Astra" : "DeepSeek Flash high";
	}

	function notifyBlocked(ctx: any, plan: BudgetPlan, limit: number): void {
		if (state.blockedNotified) return;
		state.blockedNotified = true;
		const model = currentModel(ctx, state);
		const text =
			state.manual === "astra" && isAstra(model)
				? manualBudgetNoticeText(plan, limit)
				: budgetBlockedNoticeText(plan, limit, modelLabel(model));
		notify(ctx, text);
	}

	/** Choose and apply this request's model before any payload gate runs. */
	async function selectTurnModel(ctx: any): Promise<void> {
		if (!state.humanTurn) {
			await applyModel(pi, ctx, state, DEEPSEEK);
			return;
		}
		const at = now();
		expireBreaker(state, at);
		if (state.manual === "deepseek") {
			// The person chose DeepSeek for this session: keep it, never switch back to Astra.
			await applyModel(pi, ctx, state, DEEPSEEK);
			return;
		}
		if (breakerOpen(state, at)) {
			await applyModel(pi, ctx, state, DEEPSEEK);
			return;
		}
		if (state.astraCalls >= MAX_ASTRA_CALLS && state.manual !== "astra") {
			// The cap is reached: this request and every continuation run on DeepSeek.
			if (await applyModel(pi, ctx, state, DEEPSEEK)) {
				if (!state.capNotified) {
					state.capNotified = true;
					notify(ctx, capNoticeText(MAX_ASTRA_CALLS));
				}
			}
			return;
		}
		const unavailable = astraAvailability(ctx);
		if (unavailable) {
			await fallbackToDeepSeek(ctx, unavailable);
			return;
		}
		if (!(await applyModel(pi, ctx, state, ASTRA))) await fallbackToDeepSeek(ctx, { reason: "unavailable" });
	}

	/**
	 * The person's own model choice (`/model`, Ctrl+P cycling): picking DeepSeek keeps this session
	 * on DeepSeek for every later human turn; picking Astra keeps it on Astra and closes the breaker.
	 * The router's own `setModel` (`state.applying`) and a session restore are not choices.
	 */
	pi.on("model_select", async (event: any, ctx: any) => {
		if (!active(ctx)) return;
		if (state.applying > 0) return;
		if (event?.source === "restore") return;
		const model = event?.model ?? currentModel(ctx, state);
		if (sameModel(model, DEEPSEEK)) pickManual("deepseek");
		else if (isAstra(model)) pickManual("astra");
	});

	pi.registerCommand("overleg-astra", {
		description: "Honor Astra again: drop the DeepSeek pin and the Astra breaker, try Astra next turn",
		handler: async (_args: string, ctx: any) => {
			if (!active(ctx)) return;
			pickManual("astra");
			await applyModel(pi, ctx, state, ASTRA);
			notify(ctx, "overleg-router: Astra selected again — the next human turn tries Astra.", "info");
		},
	});

	pi.on("input", async (event: any, ctx: any) => {
		if (!active(ctx)) return;
		// A verified internal status envelope is handled locally before any model call or context
		// injection; a human message, fake prefix or forged envelope returns null and routes as before.
		const gated = handleStatusInput(event, ctx, { env, now });
		if (gated?.handled) return { action: "handled" };
		state.astraCalls = 0;
		state.capNotified = false;
		state.omOverride = null;
		state.budgetNotified = false;
		state.blockedNotified = false;
		state.requestMessages = null;
		state.requestTools = null;
		state.requestSystem = null;
		state.humanTurn = !isAutomatedInput(event);
		await selectTurnModel(ctx);
	});

	/**
	 * Measure the coming request on the model already chosen for this turn. Fits: allowed. Over
	 * the hard limit: shrink through the existing OM/retention view first, then measure again.
	 * Anything still over the limit is never dispatched: it is aborted with one clear visible
	 * notice, on every model, with no model switch and no retry/fallback loop.
	 */
	async function gatePayload(ctx: any): Promise<boolean> {
		const limit = tokenLimit(env);
		const parts = projectedParts(ctx, pi);
		const projection = measureParts(parts);
		const trace = pushTrace(projection, limit);
		state.pendingTrace = trace;
		const view = facingView(ctx, pi, env);
		const measured = measureParts(view.parts);
		const fit = fitAstraRequest({
			parts: view.parts,
			omSummary: omSummaryOf(view.parts.messages),
			limitTokens: limit,
			calibration: contextCalibration(ctx, measured.tokens),
			summarize: summarizeOm,
		});
		let plan: BudgetPlan = {
			allowed: fit.allowed,
			reason: fit.reason,
			projectedTokens: fit.projectedTokens,
			finalTokens: fit.finalTokens,
			condensed: fit.condensed,
		};
		// A deterministic retention view that already reports BLOCKED is never rescued by a
		// further condensation: the request is stopped instead of sent with a false status.
		if (view.blocked && plan.allowed) {
			plan = { allowed: false, reason: "still-over", projectedTokens: measured.tokens, finalTokens: measured.tokens, condensed: null };
		}
		state.projectedTokens = plan.projectedTokens;
		state.omOverride = plan.allowed && plan.condensed ? plan.condensed.text : null;
		state.requestMessages = plan.allowed && fit.trimmedMessages ? (fit.messages as any[]) : null;
		state.requestTools = plan.allowed && fit.changedTools ? fit.tools : null;
		state.requestSystem = plan.allowed && fit.changedSystem ? String(fit.system) : null;
		if (plan.allowed) {
			if (!state.budgetNotified && plan.reason === "summarized") {
				state.budgetNotified = true;
				notify(ctx, budgetNoticeText(plan, limit), "info");
			} else if (!state.budgetNotified && plan.reason === "trimmed") {
				state.budgetNotified = true;
				notify(ctx, budgetTrimmedNoticeText(fit, limit), "info");
			}
			return true;
		}
		trace.deferred = true;
		state.pendingTrace = null;
		state.omOverride = null;
		state.requestMessages = null;
		state.requestTools = null;
		state.requestSystem = null;
		notifyBlocked(ctx, plan, limit);
		stopRequest(ctx);
		return false;
	}

	pi.on("turn_start", async (_event: any, ctx: any) => {
		if (!active(ctx)) return;
		await selectTurnModel(ctx);
		const chosen = currentModel(ctx, state);
		if (!(await gatePayload(ctx))) return;
		if (isAstra(chosen)) state.astraCalls += 1;
	});

	// Trimmed/condensed model-facing messages reach the provider only; the session keeps the original.
	pi.on("context", async (event: any, ctx: any) => {
		if (!active(ctx)) return;
		if (state.requestMessages) return { messages: state.requestMessages };
		if (!state.omOverride) return;
		const messages = applyOmOverride(event?.messages, state.omOverride);
		if (messages) return { messages };
	});

	// The real serialized payload, after tools and system prompt are in it: measured for the
	// content-free trace, and a payload over the hard limit is never sent on any model.
	pi.on("before_provider_request", async (event: any, ctx: any) => {
		if (!active(ctx)) return;
		const raw = event?.payload;
		if (!raw || typeof raw !== "object") return;
		const override = applyRequestOverrides(raw, state);
		const payload = override.payload;
		state.payloadTokens = measurePayload(payload);
		recordPayload(state.pendingTrace, measurePayloadChars(payload));
		const limit = tokenLimit(env);
		if (state.payloadTokens <= limit) return override.changed ? payload : undefined;
		state.projectedTokens = state.payloadTokens;
		const plan = deferredPlan(state.omOverride ? "still-over" : "no-om", state.payloadTokens);
		if (state.pendingTrace) state.pendingTrace.deferred = true;
		state.pendingTrace = null;
		state.omOverride = null;
		state.requestMessages = null;
		state.requestTools = null;
		state.requestSystem = null;
		notifyBlocked(ctx, plan, limit);
		stopRequest(ctx);
	});

	pi.on("after_provider_response", async (event: any, ctx: any) => {
		if (!active(ctx)) return;
		if (breakerOpen(state, now())) return;
		if (!isAstra(currentModel(ctx, state))) return;
		const failure = classifyStatus(event?.status, event?.headers, now());
		if (!failure) return;
		await fallbackToDeepSeek(ctx, failure);
	});

	pi.on("message_end", async (event: any, ctx: any) => {
		if (!active(ctx)) return;
		const message = event?.message;
		// Record the provider's exact usage for the call just answered, content-free.
		if (message?.role === "assistant" && isAstra({ provider: message.provider, id: message.model })) {
			const pending = state.pendingTrace;
			if (pending && !pending.deferred) recordUsage(pending, message.usage);
			state.pendingTrace = null;
		}
		if (breakerOpen(state, now())) return;
		if (!message || message.role !== "assistant" || message.stopReason !== "error") return;
		if (!isAstra({ provider: message.provider, id: message.model })) return;
		const reason = classifyErrorMessage(message.errorMessage);
		if (!reason) return;
		await fallbackToDeepSeek(ctx, { reason });
	});

	pi.registerCommand("overleg-measure", {
		description: "Show the content-free per-call trace: projection estimate vs payload estimate vs provider exact usage/footer",
		handler: async (_args: string, ctx: any) => {
			if (!active(ctx)) return;
			notify(ctx, formatTraceReport(state.traces), "info");
		},
	});

	return { state, fallback: fallbackToDeepSeek };
}

export default function overlegRouter(pi: ExtensionAPI): void {
	createOverlegRouter(pi);
}
