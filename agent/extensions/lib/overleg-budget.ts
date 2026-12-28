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
 * The limit counts everything the provider receives: the system prompt, the provider-shaped tool
 * declarations and the model-visible messages (tool results and continuations included). The
 * transcript is measured through `buildSessionProjection().messages` when the host exposes it,
 * because raw session entries carry fields the provider never receives (a compaction entry's
 * `details` and `systemMessage`, entry ids, timestamps, usage records) and `getAllTools()` carries
 * registry metadata (`outputSchema`, `promptGuidelines`, `sourceInfo`) that is not in the
 * serialized payload. Measuring those inflated a request of 56,010 exact provider tokens to
 * `~128,936` — an estimate printed as if it were exact.
 *
 * The token figure is OM's own estimate, `ceil(chars / 4)`, counted over the JSON of
 * those parts — deterministic, so the same request always measures the same number and a test
 * can assert the boundary. It is always labelled an estimate; provider-reported usage
 * (input, cache read, cache write, output) is the exact figure and is recorded per call by
 * `overleg-measurement.ts`.
 *
 * When a request is over the limit the gate first tries the model-facing OM/retention view: the
 * compaction summary is the one block that is a summary rather than a record, so it is condensed
 * (head and tail kept, a visible `[overleg-budget]` marker in the middle, and oversized protected
 * lines omitted with the original pointer) and the request is measured again. The condensed text
 * is model-facing only: the session, `/session` and the OM ledger keep the original summary.
 * Nothing is ever dropped silently. When there is no OM summary, when the summary cannot be
 * condensed far enough, or when it is still over the limit after condensing, the gate returns
 * "not allowed": the call is stopped before dispatch on every model with one clear visible
 * notice, with no model switch and no retry/fallback loop.
 */
import { RETENTION_MARKER_PREFIX, extractPaths, findRetentionState } from "./context-limits.ts";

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

/**
 * The tool declarations the provider actually receives: name, description and parameters.
 * `pi.getAllTools()` also returns `outputSchema`, `promptGuidelines`, `exposure`, `sourceInfo`
 * and annotations, which never reach the provider and inflated the projection when counted.
 */
export const PROVIDER_TOOL_KEYS = ["name", "description", "parameters"] as const;
export function providerTools(tools: unknown): unknown {
	if (!Array.isArray(tools)) return tools;
	return tools.map((tool) => {
		if (!tool || typeof tool !== "object") return tool;
		const out: Record<string, unknown> = {};
		for (const key of PROVIDER_TOOL_KEYS) {
			const value = (tool as Record<string, unknown>)[key];
			if (value !== undefined) out[key] = value;
		}
		return out;
	});
}

/**
 * The messages pi actually sends: the model-visible session projection when the host exposes it,
 * else the compaction-aware context entries as a fallback. Never the raw session entries with
 * their non-provider fields. Missing or throwing hooks contribute undefined.
 */
export function modelVisibleMessages(manager: any): unknown {
	let projection: any;
	try {
		projection = manager.buildSessionProjection();
	} catch {
		// missing or throwing projection: fall through to the entries fallback
	}
	if (projection && Array.isArray(projection.messages)) return projection.messages;
	try {
		return manager.buildContextEntries();
	} catch {
		return undefined;
	}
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

/** Characters of a real serialized provider payload, before the estimate. */
export function measurePayloadChars(payload: unknown): number {
	return charCount(payload);
}

/** Tokens of a real serialized provider payload — tools, system prompt and messages together. */
export function measurePayload(payload: unknown): number {
	return estimateTokens(charCount(payload));
}

/**
 * The compaction summary — the Observational Memory block — or undefined when none. Reads both
 * a raw session compaction entry (`type: "compaction"`) and the model-visible
 * `compactionSummary` message.
 */
export function omSummaryOf(entries: unknown): string | undefined {
	if (!Array.isArray(entries)) return undefined;
	for (const entry of entries) {
		if (!entry || typeof entry !== "object") continue;
		if (entry.type === "compaction" && typeof entry.summary === "string") return entry.summary;
		if (entry.role === "compactionSummary" && typeof entry.summary === "string") return entry.summary;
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
		if (typeof message.summary !== "string") return message;
		const visible = message.role === "compactionSummary";
		const raw = message.type === "compaction";
		if (!visible && !raw) return message;
		changed = true;
		return { ...message, summary: text };
	});
	return changed ? next : undefined;
}

export type BudgetReason =
	| "fits"
	| "summarized"
	| "trimmed"
	| "no-om"
	| "insufficient-space"
	| "summarize-failed"
	| "still-over"
	| "request-too-large";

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


/** Tool declarations whose definitions we clip before dropping the tool itself. */
export const TOOL_DESCRIPTION_MAX_CHARS = 240;
const TOOL_DESCRIPTION_MARKER = " …[tool description shortened for this request]";
const SYSTEM_MAX_SHARE = 0.35;
const TOOLS_TRIGGER_SHARE = 0.75;
const MESSAGES_RESERVE_SHARE = 0.25;
const CORE_TOOL_NAMES = ["read", "bash", "edit", "write", "grep", "glob", "context_retrieval"];

/** Text of a message or raw session entry, without provider-only metadata. */
function budgetBase(entry: any): any {
	// Stryker disable next-line ConditionalExpression: equivalent. The next check tolerates every primitive; only !entry matters.
	if (!entry || typeof entry !== "object") return entry;
	if (entry.type !== "message") return entry;
	const inner = entry.message;
	// Stryker disable next-line ConditionalExpression,LogicalOperator: equivalent. Primitives have no provider fields.
	return inner && typeof inner === "object" ? inner : entry;
}

function budgetEntryText(entry: any): string {
	const base = budgetBase(entry);
	// Stryker disable next-line ConditionalExpression: equivalent. Primitive property reads safely yield undefined.
	if (!base || typeof base !== "object") return "";
	if (typeof base.content === "string") return base.content;
	if (Array.isArray(base.content)) {
		const parts: string[] = [];
		for (const block of base.content) {
			// Stryker disable next-line ConditionalExpression: equivalent. Property reads on truthy primitives are safe.
			if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") parts.push(block.text);
		}
		return parts.join("\n");
	}
	return typeof base.summary === "string" ? base.summary : "";
}

function withBudgetEntryText(entry: any, text: string): any {
	if (entry.type === "message") return { ...entry, message: withBudgetEntryText(entry.message, text) };
	// Stryker disable next-line ConditionalExpression,StringLiteral: equivalent. The fallback below sets the same content.
	if (typeof entry.content === "string") return { ...entry, content: text };
	if (Array.isArray(entry.content)) {
		let replaced = false;
		const blocks: any[] = [];
		for (const block of entry.content) {
			if (!block || typeof block !== "object") continue;
			if (block.type === "text") {
				if (!replaced && typeof block.text === "string") {
					blocks.push({ ...block, text });
					replaced = true;
				}
				continue;
			}
			blocks.push(block);
		}
		if (!replaced) blocks.push({ type: "text", text });
		return { ...entry, content: blocks };
	}
	return { ...entry, content: text };
}

function budgetEntryRole(entry: any): string | undefined {
	const base = budgetBase(entry);
	// Stryker disable next-line ConditionalExpression: equivalent. Primitive property reads safely yield undefined.
	return base && typeof base === "object" && typeof base.role === "string" ? base.role : undefined;
}

function isBudgetSummary(entry: any): boolean {
	const base = budgetBase(entry);
	// Stryker disable next-line ConditionalExpression: equivalent. Property reads on truthy primitives are safe.
	if (!base || typeof base !== "object" || typeof base.summary !== "string") return false;
	return base.role === "compactionSummary" || base.type === "compaction";
}

function isBudgetToolResult(entry: any): boolean {
	const role = budgetEntryRole(entry);
	return role === "toolResult" || role === "tool_result";
}

/** The call id a tool result answers, from model-facing or raw session shapes. */
function budgetToolResultId(entry: any): string | null {
	const base = budgetBase(entry);
	return [base.toolCallId, base.tool_call_id].find((id: any) => typeof id === "string") ?? null;
}

/** Tool call ids carried by one assistant message. */
function budgetToolCallIds(entry: any): string[] {
	const base = budgetBase(entry);
	if (base?.role !== "assistant" || !Array.isArray(base.content)) return [];
	const ids: string[] = [];
	for (const block of base.content) {
		if (block && typeof block === "object" && typeof block.id === "string" && (block.type === "toolCall" || block.type === "tool_use")) {
			ids.push(block.id);
		}
	}
	return ids;
}

export function clipForRequest(text: string, maxChars: number, note: string): string {
	if (text.length <= maxChars) return text;
	const marker = ` …${BUDGET_MARKER} ${note} original=${text.length} chars; full original stays in the session history (read offset/limit or context_retrieval).`;
	if (maxChars <= marker.length) return text.slice(0, Math.max(0, maxChars));
	return `${text.slice(0, maxChars - marker.length)}${marker}`;
}

/** The visible retrieval reference that replaces an old tool output in the model-facing copy. */
export function toolRetrievalReference(entry: any): string {
	const base = budgetBase(entry);
	const originalChars = budgetEntryText(entry).length;
	const who = typeof base?.toolName === "string" ? ` tool=${base.toolName}` : "";
	const call = typeof base?.toolCallId === "string" ? ` call=${base.toolCallId}` : "";
	const path = extractPaths(budgetEntryText(entry))[0];
	const at = path === undefined ? "" : ` path=${path}`;
	return `${BUDGET_MARKER} old tool output replaced by retrieval reference:${who}${call}${at} original=${originalChars} chars. Full original stays in the session history; retrieve with read offset/limit or context_retrieval.`;
}

/** Replace oversized tool descriptions and drop the lowest-priority tools to fit `maxChars`. */
export function reduceTools(tools: unknown, maxChars: number): { tools: unknown; changed: boolean; dropped: string[] } {
	if (!Array.isArray(tools)) return { tools, changed: false, dropped: [] };
	let clipped = false;
	const clippedTools = tools.map((tool) => {
		// Stryker disable next-line ConditionalExpression: equivalent. Property reads on truthy primitives are safe.
		if (!tool || typeof tool !== "object" || typeof (tool as any).description !== "string") return tool;
		const description = (tool as any).description as string;
		if (description.length <= TOOL_DESCRIPTION_MAX_CHARS) return tool;
		clipped = true;
		const head = TOOL_DESCRIPTION_MAX_CHARS - TOOL_DESCRIPTION_MARKER.length;
		return { ...tool, description: `${description.slice(0, head)}${TOOL_DESCRIPTION_MARKER}` };
	});
	const ranked = clippedTools
		.map((tool, index) => {
			const name = typeof (tool as any)?.name === "string" ? ((tool as any).name as string) : "";
			const core = CORE_TOOL_NAMES.indexOf(name);
			return { tool, index, name, rank: core >= 0 ? core : CORE_TOOL_NAMES.length + index };
		})
		.sort((a, b) => a.rank - b.rank);
	const kept = new Set<number>();
	const dropped: string[] = [];
	let used = 0;
	for (const item of ranked) {
		const itemChars = charCount(item.tool);
		const nextUsed = used + itemChars + (kept.size > 0 ? 1 : 0);
		if (2 + nextUsed <= maxChars) {
			kept.add(item.index);
			used = nextUsed;
		} else {
			dropped.push(item.name || `#${item.index}`);
		}
	}
	const reduced = clippedTools.filter((_, index) => kept.has(index));
	return { tools: reduced, changed: clipped || reduced.length !== tools.length, dropped };
}

/** Shorten an oversized system prompt with a visible marker, never returning more than maxChars. */
export function shrinkSystem(system: unknown, maxChars: number): { system: unknown; changed: boolean } {
	if (typeof system !== "string" || system.length <= maxChars) return { system, changed: false };
	return {
		system: clipForRequest(system, maxChars, "system prompt shortened for this request;"),
		changed: true,
	};
}

export interface TrimmedMessages {
	messages: unknown;
	changed: boolean;
	trimmedToolResults: number;
}

/** Trim a model-facing transcript to `maxChars` (excluding the summary's raw characters). */
export function trimMessagesToBudget(messages: unknown, maxChars: number, summaryChars = 0): TrimmedMessages {
	if (!Array.isArray(messages)) return { messages, changed: false, trimmedToolResults: 0 };
	const entries = messages as any[];
	const nonSummaryChars = (list: any[]): number => Math.max(0, charCount(list) - summaryChars);
	if (nonSummaryChars(entries) <= maxChars) return { messages, changed: false, trimmedToolResults: 0 };
	const state = findRetentionState(
		entries
			.filter((entry) => !isBudgetSummary(entry))
			.map((entry) => budgetEntryText(entry))
			.join("\n"),
	);
	const criticalLines = [
		...new Set([...state.intent, ...state.agreements, ...state.constraints, ...state["open-work"], ...state["follow-up"]]),
	];
	const lastUserIndex = entries.findLastIndex((entry) => budgetEntryRole(entry) === "user");
	const tailStart = lastUserIndex >= 0 ? lastUserIndex : Math.max(0, entries.length - 2);
	// A retained tool output without the assistant message that called it is an invalid request
	// for both OpenAI Responses and Chat Completions. Keep every assistant message that carries a
	// call answered by a tool result we retain (including custom/grammar calls).
	const retainedResultIds = new Set<string | null>();
	for (const entry of entries) {
		if (!isBudgetToolResult(entry)) continue;
		retainedResultIds.add(budgetToolResultId(entry));
	}
	const pairedAssistants = new Set<any>();
	for (const entry of entries) {
		if (budgetToolCallIds(entry).some((id) => retainedResultIds.has(id))) pairedAssistants.add(entry);
	}
	let keepToolIndex = -1;
	let errorIndex = -1;
	// Stryker disable next-line EqualityOperator: equivalent. entries[entries.length] is undefined and isBudgetToolResult(undefined) is false.
	for (let i = 0; i < entries.length; i += 1) {
		if (!isBudgetToolResult(entries[i])) continue;
		keepToolIndex = i;
		const base = budgetBase(entries[i]);
		if (
			base.isError === true ||
			/\b(?:error|failed|fail|exception|assertionerror|not ok)\b/i.test(budgetEntryText(entries[i]))
		) {
			errorIndex = i;
		}
	}
	if (errorIndex >= 0) keepToolIndex = errorIndex;
	const out: any[] = [];
	const protectedStubs = new Set<any>();
	let trimmedToolResults = 0;
	let insertedState = false;
	let stateNote: any = null;
	const insertState = (): void => {
		if (insertedState || criticalLines.length === 0) return;
		insertedState = true;
		stateNote = {
			role: "user",
			content:
				`${RETENTION_MARKER_PREFIX} retained state: agreements, open work and decisions kept for this request ` +
				`(full text stays in the session history; fetch with read offset/limit or context_retrieval).\n` +
				criticalLines.map((line) => `- ${line}`).join("\n"),
		};
		out.push(stateNote);
	};
	for (let i = 0; i < entries.length; i += 1) {
		const entry = entries[i];
		if (isBudgetSummary(entry)) {
			out.push(entry);
			continue;
		}
		insertState();
		const recent = i >= tailStart;
		if (!recent) {
			if (isBudgetToolResult(entry)) {
				if (i === keepToolIndex) out.push(entry);
				else {
					const stub = withBudgetEntryText(entry, toolRetrievalReference(entry));
					protectedStubs.add(stub);
					out.push(stub);
					trimmedToolResults += 1;
				}
			} else if (pairedAssistants.has(entry)) {
				out.push(entry);
			}
			continue;
		}
		if (isBudgetToolResult(entry) && i !== keepToolIndex) {
			const stub = withBudgetEntryText(entry, toolRetrievalReference(entry));
			protectedStubs.add(stub);
			out.push(stub);
			trimmedToolResults += 1;
			continue;
		}
		out.push(entry);
	}
	// Stryker disable next-line ConditionalExpression: equivalent. Treating the synthetic state note as the last user only duplicates its own protection and clipping update.
	let lastUserEntry = out.findLast((entry) => budgetEntryRole(entry) === "user" && entry !== stateNote);
	let keptToolEntry = keepToolIndex >= 0 ? entries[keepToolIndex] : null;
	const protectedEntry = (entry: any): boolean =>
		isBudgetSummary(entry) ||
		entry === stateNote ||
		entry === lastUserEntry ||
		protectedStubs.has(entry) ||
		pairedAssistants.has(entry) ||
		(keptToolEntry !== null && budgetBase(entry) === budgetBase(keptToolEntry));
	while (nonSummaryChars(out) > maxChars) {
		const dropIndex = out.findIndex((entry) => !protectedEntry(entry));
		if (dropIndex >= 0) {
			out.splice(dropIndex, 1);
			continue;
		}
		let target = -1;
		let longest = 0;
		// Stryker disable next-line EqualityOperator: equivalent. out[out.length] is undefined with text length 0.
		for (let i = 0; i < out.length; i += 1) {
			if (isBudgetSummary(out[i])) continue;
			const length = budgetEntryText(out[i]).length;
			if (length > longest) {
				longest = length;
				target = i;
			}
		}
		if (target < 0) break;
		const previous = out[target];
		const text = budgetEntryText(previous);
		const keep = text.length - (nonSummaryChars(out) - maxChars);
		const clipped = withBudgetEntryText(previous, clipForRequest(text, Math.max(0, keep), "message shortened for this request;"));
		// Clipping only runs when every remaining entry is protected; keep the clipped copy protected too.
		protectedStubs.add(clipped);
		out[target] = clipped;
	}
	return { messages: out, changed: true, trimmedToolResults };
}

export interface FitResult {
	allowed: boolean;
	reason: BudgetReason;
	projectedTokens: number;
	finalTokens: number;
	condensed: Condensed | null;
	messages: unknown;
	tools: unknown;
	system: unknown;
	changedMessages: boolean;
	trimmedMessages: boolean;
	changedTools: boolean;
	changedSystem: boolean;
	trimmedToolResults: number;
	droppedTools: string[];
}

/**
 * Fit one model-facing Overleg request inside the hard token limit: reduce system/tools when
 * they themselves are oversized, trim old tool outputs to retrieval references while keeping the
 * latest relevant error/tool result and the explicit critical state, then condense OM if needed.
 */
/** Scale an estimate by the observed provider/estimate ratio; 1 means no calibration. */
export function calibrateTokens(tokens: number, calibration: number = 1): number {
	return Math.ceil(tokens * calibration);
}

export function fitAstraRequest(input: {
	parts: { system?: unknown; tools?: unknown; messages?: unknown };
	omSummary?: unknown;
	limitTokens: number;
	calibration?: number;
	summarize: (summary: unknown, targetChars: number) => Condensed | null;
}): FitResult {
	const { parts, omSummary, limitTokens, summarize } = input;
	const calibration = Number.isFinite(input.calibration) && (input.calibration as number) > 0 ? (input.calibration as number) : 1;
	const scale = (tokens: number): number => calibrateTokens(tokens, calibration);
	const initial = measureParts(parts);
	const initialTokens = scale(initial.tokens);
	if (initialTokens <= limitTokens) {
		return {
			allowed: true,
			reason: "fits",
			projectedTokens: initialTokens,
			finalTokens: initialTokens,
			condensed: null,
			messages: parts.messages,
			tools: parts.tools,
			system: parts.system,
			changedMessages: false,
			trimmedMessages: false,
			changedTools: false,
			changedSystem: false,
			trimmedToolResults: 0,
			droppedTools: [] as string[],
		};
	}
	const limitChars = Math.floor((limitTokens * 4) / calibration);
	const planLimit = Math.floor(limitTokens / calibration);
	let system = parts.system;
	let tools = parts.tools;
	let messages = parts.messages;
	let changedMessages = false;
	let trimmedMessages = false;
	let trimmedToolResults = 0;
	const firstSystem = shrinkSystem(system, Math.floor(limitChars * SYSTEM_MAX_SHARE));
	system = firstSystem.system;
	let changedSystem = firstSystem.changed;
	const systemChars = charCount(system);
	const cap = Math.max(0, limitChars - systemChars - Math.floor(limitChars * MESSAGES_RESERVE_SHARE));
	const reduced = reduceTools(tools, cap);
	tools = reduced.tools;
	const changedTools = reduced.changed;
	const droppedTools = reduced.dropped;
	const summaryText = omSummaryOf(messages) ?? (typeof omSummary === "string" ? omSummary : "");
	const summaryReserve = summaryText.length > 0 ? MIN_KEEP_CHARS + omMarker(summaryText.length).length + 1 : 0;
	const capped = shrinkSystem(system, Math.max(0, limitChars - charCount(tools) - summaryReserve));
	system = capped.system;
	changedSystem = changedSystem || capped.changed;
	const msgBudget = Math.max(0, limitChars - charCount(system) - charCount(tools) - summaryReserve);
	const trimmed = trimMessagesToBudget(messages, msgBudget, summaryText.length);
	if (trimmed.changed) {
		messages = trimmed.messages;
		trimmedMessages = true;
		changedMessages = true;
		trimmedToolResults = trimmed.trimmedToolResults;
	}
	const projection = measureParts({ system, tools, messages });
	const finalSummary = omSummaryOf(messages) ?? omSummary;
	let plan = planAstraBudget({ projection, omSummary: finalSummary, limitTokens: planLimit, summarize });
	if (plan.allowed && plan.condensed) {
		const applied = applyOmOverride(messages, plan.condensed.text);
		if (applied) {
			messages = applied;
			changedMessages = true;
		}
	}
	if (plan.allowed) {
		const reason: BudgetReason = plan.reason === "summarized" ? "summarized" : "trimmed";
		return {
			allowed: true,
			reason,
			projectedTokens: initialTokens,
			finalTokens: scale(plan.finalTokens),
			condensed: plan.condensed,
			messages,
			tools,
			system,
			changedMessages,
			trimmedMessages,
			changedTools,
			changedSystem,
			trimmedToolResults,
			droppedTools,
		};
	}
	const nonSummaryChars = projection.chars - (typeof finalSummary === "string" ? finalSummary.length : 0);
	const reason: BudgetReason = nonSummaryChars >= limitChars ? "request-too-large" : plan.reason;
	return {
		allowed: false,
		reason,
		projectedTokens: initialTokens,
		finalTokens: scale(plan.finalTokens),
		condensed: plan.condensed,
		messages,
		tools,
		system,
		changedMessages,
		trimmedMessages,
		changedTools,
		changedSystem,
		trimmedToolResults,
		droppedTools,
	};
}
