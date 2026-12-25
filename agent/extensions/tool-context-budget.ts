/**
 * tool-context-budget: a bounded, model-facing view of large textual tool
 * outputs, opt-in and non-destructive.
 *
 * Radar basis: blip 29 harness quality evaluation (Assess), blip 5 progressive
 * context disclosure. A single grep or read can put 46,593 characters on the
 * wire in one tool result (measured on a 238-char query: total usage 12,748 ->
 * 32,107 tokens); the model pays for all of it on every later request of the
 * session. This hook caps what the *model* sees per text block while the
 * session history keeps the original untouched — requirements 3 (cap tool
 * output) and 4 (targeted reads) of the context-budget plan.
 *
 * How it stays safe:
 *   - Opt-in only: nothing happens unless `PI_TOOL_CONTEXT_BUDGET=1`. No
 *     default activation, no config file, no session state.
 *   - Model-facing: registered on `context`, which receives a deep copy of the
 *     transcript before each LLM call. Session JSONL, `/session`, resume and
 *     fork keep the full original; no second copy of the content is written
 *     anywhere, so a secret that was in the tool result is not duplicated.
 *   - Security hooks untouched: `tool_call`, `tool_result` (where secret-guard
 *     and friends run), `isError`, `toolCallId`, `toolName`, `details`, `usage`,
 *     image/binary blocks and the message ordering are all left as they are.
 *   - Errors are never truncated: a failed tool result is a short message whose
 *     exact wording matters, and it stays verbatim.
 *   - Unicode-safe: slices never split a surrogate pair, so the model never
 *     receives a lone half of an emoji or astral character.
 *   - Explicit: truncation carries a marker naming what was cut (provenance:
 *     tool name, tool call id, message index, char counts) and how to get the
 *     rest (narrow the command, or read the file with offset/limit). The
 *     marker itself never contains the omitted text.
 *
 * Cost: pure string work on tool-result text blocks already in memory; no
 * network, no filesystem, no timers.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	effectiveToolCharCap,
	retentionEnabled,
	retentionRole,
	toolCharTarget,
	toolResultChars,
	toolRole,
	type RetentionRole,
} from "./lib/context-limits.ts";

/** Env flag: absent or "0" leaves every message exactly as it was. */
export const ENABLE_ENV = "PI_TOOL_CONTEXT_BUDGET";

/** Per-text-block cap, in UTF-16 code units. */
export const MAX_CHARS_ENV = "PI_TOOL_CONTEXT_BUDGET_CHARS";

/** Default per-text-block cap: ~4k characters, about 1k tokens. */
export const DEFAULT_MAX_CHARS = 4000;

/** Hard ceiling so a typo in the env cannot disable the bound. */
export const MAX_ALLOWED_CHARS = 100_000;

/** Fractions of the kept budget: more head than tail, both on line edges. */
const HEAD_SHARE = 0.6;

export interface Budget {
	enabled: boolean;
	/** Maximum characters kept per text block, marker included. */
	maxChars: number;
	/** The role whose tool cap applies, when one is known (Overleg 1,500 · Boss 3,000 · worker 6,000). */
	role?: RetentionRole;
}

export interface TruncatedText {
	text: string;
	truncated: boolean;
	/** Original length in UTF-16 code units. */
	totalChars: number;
	/** Characters kept from the start. */
	headChars: number;
	/** Characters kept from the end. */
	tailChars: number;
}

export interface BoundResult {
	messages: any[];
	/** Number of text blocks whose model-facing text was shortened. */
	truncatedBlocks: number;
}

/** Opt-in flag: only the literal "1" turns the hook on. */
export function isEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[ENABLE_ENV] === "1";
}

/** Parse a positive integer env value, falling back when absent or invalid. */
export function parseMaxChars(raw: string | undefined, fallback = DEFAULT_MAX_CHARS): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < 500) return fallback;
	return Math.min(n, MAX_ALLOWED_CHARS);
}

/**
 * The default cap when `PI_TOOL_CONTEXT_BUDGET_CHARS` is unset: 4,000 characters in a plain
 * run, and with a named role its tool cap (Overleg 1,500 · Boss 3,000 · worker 6,000). An
 * explicit `PI_TOOL_CONTEXT_BUDGET_CHARS` still wins as the ceiling.
 */
export function readBudget(env: NodeJS.ProcessEnv = process.env, role?: RetentionRole): Budget {
	const effective = role ?? (retentionEnabled(env) ? retentionRole(env) : undefined);
	const fallback = effective === undefined ? DEFAULT_MAX_CHARS : toolResultChars(effective);
	return {
		enabled: isEnabled(env),
		maxChars: parseMaxChars(env[MAX_CHARS_ENV], fallback),
		...(effective === undefined ? {} : { role: effective }),
	};
}

/** True when `index` sits between the two halves of a surrogate pair. */
function isMidSurrogatePair(text: string, index: number): boolean {
	if (index <= 0 || index >= text.length) return false;
	const prev = text.charCodeAt(index - 1);
	const next = text.charCodeAt(index);
	return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
}

/** Slice that never cuts a surrogate pair; the lost code unit is dropped. */
function safeHead(text: string, end: number): string {
	const cut = isMidSurrogatePair(text, end) ? end - 1 : end;
	return text.slice(0, Math.max(0, cut));
}

/** Slice from the end that never starts on a lone low surrogate. */
function safeTail(text: string, start: number): string {
	const cut = isMidSurrogatePair(text, start) ? start + 1 : start;
	return text.slice(Math.min(text.length, cut));
}

/**
 * Move the head end back to the last complete line when that keeps at least
 * half of the head budget; otherwise the line itself is longer than the slice
 * and we cut mid-line (reported in the marker).
 */
function lineAwareHead(text: string, end: number): { text: string; midLine: boolean } {
	const slice = safeHead(text, end);
	const nl = slice.lastIndexOf("\n");
	if (nl >= 0 && nl + 1 >= Math.floor(slice.length / 2)) {
		return { text: slice.slice(0, nl + 1), midLine: false };
	}
	// A newline right after the cut means the slice ends on a complete line.
	if (text[slice.length] === "\n") return { text: slice, midLine: false };
	return { text: slice, midLine: true };
}

/**
 * Move the tail start forward to the beginning of a line when that keeps at
 * least half of the tail budget; otherwise report the mid-line cut.
 */
function lineAwareTail(text: string, start: number): { text: string; midLine: boolean } {
	const safe = safeTail(text, start);
	const offset = text.length - safe.length;
	const nl = text.indexOf("\n", offset);
	if (nl >= 0 && nl + 1 - offset <= Math.floor(safe.length / 2)) {
		return { text: text.slice(nl + 1), midLine: false };
	}
	if (offset > 0 && text[offset - 1] === "\n") return { text: safe, midLine: false };
	return { text: safe, midLine: true };
}

export interface MarkerContext {
	toolName?: string;
	toolCallId?: string;
	messageIndex?: number;
	midLine?: boolean;
}

/** The explicit truncation marker; carries counts and guidance, never content. */
export function truncationMarker(
	totalChars: number,
	headChars: number,
	tailChars: number,
	ctx: MarkerContext = {},
): string {
	const omitted = totalChars - headChars - tailChars;
	const who = ctx.toolName ? ` tool=${ctx.toolName}` : "";
	const id = ctx.toolCallId ? ` call=${ctx.toolCallId}` : "";
	const at = ctx.messageIndex === undefined ? "" : ` message=${ctx.messageIndex}`;
	const mid = ctx.midLine ? " Mid-line cut (a single line longer than the bound); narrow the pattern." : "";
	return (
		`\n[pi tool-context-budget] truncated:${who}${id}${at} ` +
		`original=${totalChars} chars shown=${headChars}+${tailChars} omitted=${omitted} ` +
		`(head 1-${headChars}, tail ${totalChars - tailChars + 1}-${totalChars}).${mid} ` +
		"Original intact in session history; this bound is model-facing only. " +
		"Get the rest by narrowing (grep -n pattern, head/tail, sed -n A,Bp) or read with offset/limit.\n"
	);
}

/**
 * Bound one text block. Text at or under the cap is returned untouched. The
 * marker is counted inside the cap, so the returned string never exceeds it.
 */
export function boundText(
	text: string,
	maxChars: number,
	ctx: MarkerContext = {},
): TruncatedText {
	const totalChars = text.length;
	if (totalChars <= maxChars) {
		return { text, truncated: false, totalChars, headChars: totalChars, tailChars: 0 };
	}
	// Size the slices against the marker: its length depends on the numbers it
	// reports, so render it, subtract it from the cap, then re-render once the
	// real counts are known and trim the head by any remaining excess.
	const estimate = truncationMarker(totalChars, 0, 0, ctx).length;
	const usable = Math.max(0, maxChars - estimate);
	let headBudget = Math.max(1, Math.floor(usable * HEAD_SHARE));
	let tailStart = totalChars - Math.max(1, usable - headBudget);
	let head = lineAwareHead(text, headBudget);
	let tail = lineAwareTail(text, tailStart);
	const render = () =>
		truncationMarker(totalChars, head.text.length, tail.text.length, {
			...ctx,
			midLine: head.midLine || tail.midLine,
		});
	let marker = render();
	const excess = head.text.length + tail.text.length + marker.length - maxChars;
	if (excess > 0) {
		headBudget = Math.max(0, headBudget - excess);
		head = lineAwareHead(text, headBudget);
		if (head.text.length + tail.text.length + render().length > maxChars) {
			tailStart += excess;
			tail = lineAwareTail(text, tailStart);
		}
		marker = render();
	}
	const shown = head.text + marker + tail.text;
	return {
		text: shown.length <= maxChars ? shown : safeHead(shown, maxChars),
		truncated: true,
		totalChars,
		headChars: head.text.length,
		tailChars: tail.text.length,
	};
}

/**
 * Bound every non-error tool-result text block in a transcript copy. Nothing
 * else is touched: user/assistant/system messages, image blocks, `details`,
 * `usage`, `isError`, tool names and tool call ids pass through by reference.
 * When nothing is shortened the original array is returned unchanged, so a
 * cache prefix that hits stays a hit.
 */
export function boundMessages(messages: any[], budget: Budget): BoundResult {
	if (!budget.enabled) return { messages, truncatedBlocks: 0 };
	let truncatedBlocks = 0;
	const out = messages.map((msg, index) => {
		if (!msg || msg.role !== "toolResult") return msg;
		if (msg.isError === true) return msg;
		if (!Array.isArray(msg.content)) return msg;
		let touched = false;
		const content = msg.content.map((block: any) => {
			if (!block || block.type !== "text" || typeof block.text !== "string") return block;
			const toolName = typeof msg.toolName === "string" ? msg.toolName : undefined;
			// The per-kind target maximum (git status 500, passing test 500, file list 1,000,
			// search 2,000, failed test 3,000, terminal 3,000, source code 6,000) and the role
			// cap are both ceilings; the explicit budget never widens either.
			const cap =
				budget.role === undefined
					? Math.min(budget.maxChars, toolCharTarget(toolName, block.text))
					: Math.min(budget.maxChars, effectiveToolCharCap(budget.role, toolName, block.text));
			const bounded = boundText(block.text, cap, {
				toolName,
				toolCallId: typeof msg.toolCallId === "string" ? msg.toolCallId : undefined,
				messageIndex: index,
			});
			if (!bounded.truncated) return block;
			touched = true;
			truncatedBlocks += 1;
			return { ...block, text: bounded.text };
		});
		if (!touched) return msg;
		// Shallow copy of the message with new text blocks; every other field
		// (toolCallId, toolName, details, usage, isError, timestamp) is kept.
		return { ...msg, content };
	});
	if (truncatedBlocks === 0) return { messages, truncatedBlocks: 0 };
	return { messages: out, truncatedBlocks };
}

export default function (pi: ExtensionAPI) {
	pi.on("context", async (event: any, ctx: any) => {
		if (!isEnabled(process.env)) return undefined;
		const budget = readBudget(process.env, toolRole(process.env, ctx));
		if (!budget.enabled) return undefined;
		const result = boundMessages(event.messages, budget);
		if (result.truncatedBlocks === 0) return undefined;
		return { messages: result.messages };
	});
}
