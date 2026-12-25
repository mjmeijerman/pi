/**
 * overleg-budget — the hard sixteen-thousand-token limit before every Overleg Astra call.
 *
 * Radar basis: #40 blanket frontier model usage (Caution) and #26 context profiling (Assess).
 * The problem: the Overleg role's human conversation runs on OpenAI Astra, and nothing bounded
 * the size of the request that was sent — `/context` default overleg_max_context_tokens compacts
 * at 16,000 tokens, but a single turn that grew past it (tools, system prompt, tool results,
 * continuation and retry calls included) still went out whole. Measured by the payload
 * measurements here and the tests in `agent/extensions/__tests__/overleg-router.test.ts`:
 * `bin/test-changed --base main` exits 0.
 *
 * The limit counts everything the provider receives: the system prompt, the tool declarations
 * and the transcript (tool results and continuations included). The token figure is OM's own
 * estimate, `ceil(chars / 4)`, counted over the JSON of those parts — deterministic, so the same
 * request always measures the same number and a test can assert the boundary.
 *
 * When a request is over the limit the gate first tries Observational Memory: the compaction
 * summary is the one block that is a summary rather than a record, so it is condensed (head and
 * tail kept, a visible `[overleg-budget]` marker in the middle) and the request is measured
 * again. The condensed text is model-facing only: the session, `/session` and the OM ledger keep
 * the original summary, and the marker says how many characters were left out. Nothing is ever
 * dropped silently, and an active turn is never aborted: when there is no OM summary, when the
 * summary cannot be condensed far enough, or when it is still over the limit after condensing,
 * the gate returns "not allowed" and the router defers the Astra call to DeepSeek Flash high with
 * one visible notice.
 */

/** Hard per-request token ceiling for an Overleg Astra call: tools + system prompt + transcript. */
export const ASTRA_MAX_TOKENS = 16_000;

/** Env override: a positive whole number of tokens; anything else keeps the 16,000 default. */
export const MAX_TOKENS_ENV = "PI_OVERLEG_ASTRA_MAX_TOKENS";

/** Prefix of the condensation marker and of every budget notice. */
export const BUDGET_MARKER = "[overleg-budget]";

/** Fewer kept characters than this cannot hold a useful summary, so the gate defers instead. */
export const MIN_KEEP_CHARS = 200;

/** Of the kept characters, 7/10 stay at the front (the OM header and old decisions) and 3/10 at
 * the end (the newest observations). Whole numbers, so the split is exact and testable. */
export const HEAD_SHARE_NUMERATOR = 7;
export const HEAD_SHARE_DENOMINATOR = 10;

/** The token ceiling for this process, from PI_OVERLEG_ASTRA_MAX_TOKENS or the 16,000 default. */
export function tokenLimit(env: NodeJS.ProcessEnv = process.env): number {
	const raw = String(env?.[MAX_TOKENS_ENV] ?? "").trim();
	const n = Number(raw);
	return raw.length > 0 && Number.isFinite(n) && n >= 1 ? Math.floor(n) : ASTRA_MAX_TOKENS;
}

/** OM's token estimate: ceil(chars / 4). Not a provider tokenizer, and never claimed to be. */
export function estimateTokens(chars: number): number {
	return Math.ceil(chars / 4);
}

/** UTF-16 length of a part as JSON: strings as-is, objects serialized, absent parts as zero. */
function charCount(part: unknown): number {
	if (part === undefined || part === null) return 0;
	if (typeof part === "string") return part.length;
	return JSON.stringify(part)?.length ?? 0;
}

export interface Projection {
	systemChars: number;
	toolsChars: number;
	messagesChars: number;
	chars: number;
	tokens: number;
}

/** Measure the three parts of one request: system prompt, tool declarations, transcript. */
export function measureParts(parts: { system?: unknown; tools?: unknown; messages?: unknown }): Projection {
	const systemChars = charCount(parts.system);
	const toolsChars = charCount(parts.tools);
	const messagesChars = charCount(parts.messages);
	const chars = systemChars + toolsChars + messagesChars;
	return { systemChars, toolsChars, messagesChars, chars, tokens: estimateTokens(chars) };
}

/** Tokens of a real serialized provider payload — tools, system prompt and messages together. */
export function measurePayload(payload: unknown): number {
	return estimateTokens(charCount(payload));
}

/** The compaction entry's summary — the Observational Memory block — or undefined when none. */
export function omSummaryOf(entries: unknown): string | undefined {
	if (!Array.isArray(entries)) return undefined;
	for (const entry of entries) {
		if (!entry || typeof entry !== "object") continue;
		if (entry.type === "compaction" && typeof entry.summary === "string") return entry.summary;
	}
	return undefined;
}

/** The visible marker that stands in for the characters left out of the OM summary. */
export function omMarker(omittedChars: number): string {
	return `${BUDGET_MARKER} condensed ${omittedChars} chars of Observational Memory for this request; the full summary stays in the session.`;
}

export interface Condensed {
	text: string;
	omittedChars: number;
}

/** End of a head slice, stepped back one unit when the cut would land inside a surrogate pair. */
export function safeEnd(text: string, end: number): number {
	const code = text.charCodeAt(end);
	return code >= 0xdc00 && code <= 0xdfff ? end - 1 : end;
}

/** Start of a tail slice, stepped forward one unit when the cut would land inside a pair. */
export function safeStart(text: string, start: number): number {
	const code = text.charCodeAt(start);
	return code >= 0xdc00 && code <= 0xdfff ? start + 1 : start;
}

/**
 * Condense an OM summary to `targetChars` or return null when that cannot be done safely: the
 * input is not a string, it already fits, or keeping fewer than MIN_KEEP_CHARS would leave no
 * summary worth reading. The head and the tail are sliced on UTF-16 units but never through a
 * surrogate pair, so no half character is ever sent, and the marker that separates them states
 * how many characters were left out.
 */
export function condenseOm(summary: unknown, targetChars: number): Condensed | null {
	if (typeof summary !== "string") return null;
	if (summary.length <= targetChars) return null;
	const keep = targetChars - omMarker(summary.length).length;
	if (keep < MIN_KEEP_CHARS) return null;
	const headLen = Math.floor((keep * HEAD_SHARE_NUMERATOR) / HEAD_SHARE_DENOMINATOR);
	const tailLen = keep - headLen;
	const omittedChars = summary.length - keep;
	const head = summary.slice(0, safeEnd(summary, headLen));
	const tail = summary.slice(safeStart(summary, summary.length - tailLen));
	return { text: `${head}${omMarker(omittedChars)}${tail}`, omittedChars };
}

/**
 * The model-facing copy of the transcript with the OM summary replaced by the condensed text.
 * Returns undefined when there is nothing to replace, so the caller leaves the transcript alone.
 */
export function applyOmOverride(messages: unknown, text: string | null): any[] | undefined {
	if (typeof text !== "string" || text.length === 0 || !Array.isArray(messages)) return undefined;
	let changed = false;
	const next = messages.map((message) => {
		if (!message || typeof message !== "object") return message;
		if (message.role !== "compactionSummary" || typeof message.summary !== "string") return message;
		changed = true;
		return { ...message, summary: text };
	});
	return changed ? next : undefined;
}

export type BudgetReason = "fits" | "summarized" | "no-om" | "insufficient-space" | "summarize-failed" | "still-over";

export interface BudgetPlan {
	allowed: boolean;
	reason: BudgetReason;
	/** Tokens before anything was condensing. */
	projectedTokens: number;
	/** Tokens after condensing the OM summary, or the projected tokens when nothing changed. */
	finalTokens: number;
	condensed: Condensed | null;
}

/** The verdict for a call that was already measured too large to send: deferred, none allowed. */
export function deferredPlan(reason: "no-om" | "still-over", tokens: number): BudgetPlan {
	return { allowed: false, reason, projectedTokens: tokens, finalTokens: tokens, condensed: null };
}

/**
 * Decide one Astra call against the limit. Fits, or the OM summary is condensed and the request
 * measured again and now fits, is allowed. Anything else — no OM summary, a condensation that
 * failed, or a request still over the limit after condensing — is not allowed: the caller must
 * defer to DeepSeek with a visible notice rather than send an oversized Astra call.
 */
export function planAstraBudget(input: {
	projection: Projection;
	omSummary: unknown;
	limitTokens: number;
	summarize: (summary: unknown, targetChars: number) => Condensed | null;
}): BudgetPlan {
	const { projection, omSummary, limitTokens, summarize } = input;
	const projectedTokens = projection.tokens;
	if (projectedTokens <= limitTokens) {
		return { allowed: true, reason: "fits", projectedTokens, finalTokens: projectedTokens, condensed: null };
	}
	const omChars = typeof omSummary === "string" ? omSummary.length : 0;
	if (omChars === 0) return deferredPlan("no-om", projectedTokens);
	// Characters the summary may keep: its own length minus what the projection is over the limit.
	const targetChars = omChars - (projection.chars - limitTokens * 4);
	if (targetChars < MIN_KEEP_CHARS) {
		return { allowed: false, reason: "insufficient-space", projectedTokens, finalTokens: projectedTokens, condensed: null };
	}
	const condensed = summarize(omSummary, targetChars);
	if (!condensed) {
		return { allowed: false, reason: "summarize-failed", projectedTokens, finalTokens: projectedTokens, condensed: null };
	}
	const finalTokens = estimateTokens(projection.chars - omChars + condensed.text.length);
	if (finalTokens <= limitTokens) {
		return { allowed: true, reason: "summarized", projectedTokens, finalTokens, condensed };
	}
	return { ...deferredPlan("still-over", projectedTokens), finalTokens, condensed };
}

