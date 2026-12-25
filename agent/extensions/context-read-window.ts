/**
 * context-read-window — opt-in bounded targeted reads for the built-in Pi
 * `read` tool, replacing whole-file reads with a page that says exactly what
 * it showed, what it omitted and which offset continues.
 *
 * Radar basis: blip 29 harness quality evaluation (Assess), blip 5 progressive
 * context disclosure (Adopt). Requirement 4 of specs/areas/context-budget.md:
 * "no whole-file reads without offset/limit in tests; measured tool characters
 * drop on the fixed task set". A single whole-file read of a 200-line source
 * file puts ~12KB on the wire for every later request; the bounded page keeps
 * the needed window and leaves the rest on disk.
 *
 * How it stays safe:
 *   - Opt-in only: nothing happens unless `PI_CONTEXT_READ_WINDOW=1`. No
 *     default activation, no config file, no session state.
 *   - Supported Pi APIs only: a `tool_call` handler mutates `event.input`
 *     (offset/limit) before the built-in `read` runs, and a `tool_result`
 *     handler replaces only the continuation notice with a truthful one. No
 *     filesystem access, no own tool, no shell, no subprocess. Secret guard
 *     still sees the same path and still blocks what it blocks; errors and
 *     image results pass through untouched.
 *   - Explicit limits win: a call that already has `limit`, or a non-positive
 *     / fractional offset, is left byte-for-byte alone. Required full docs and
 *     instructions (AGENTS.md, CLAUDE.md, SKILL.md, README.md, markdown under
 *     docs/ or skills/) are never windowed.
 *   - Truthful accounting: the marker states shown line numbers, total lines
 *     when Pi reported them, omitted line count, and the next offset (or end
 *     of file). Long lines that exceed Pi's 50KB read limit are reported as
 *     omitted with the bash fallback; a line trimmed by this window's char
 *     bound is reported as a mid-line cut with the next offset advanced so
 *     repeated paging always makes progress.
 *   - Unicode-safe: mid-line cuts never split a surrogate pair.
 *   - No duplicate truncation: the window's character bound is capped by the
 *     active `tool-context-budget` bound (`PI_TOOL_CONTEXT_BUDGET` /
 *     `PI_TOOL_CONTEXT_BUDGET_CHARS`), and the result (marker included) is
 *     shaped to fit that bound, so the budget hook sees nothing to truncate
 *     and never adds a second marker.
 *
 * Cost: pure string work on the read result already in memory.
 */
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_MAX_CHARS as BUDGET_DEFAULT_MAX_CHARS,
	ENABLE_ENV as BUDGET_ENABLE_ENV,
	MAX_CHARS_ENV as BUDGET_CHARS_ENV,
	parseMaxChars,
} from "./tool-context-budget.ts";
import { toolResultChars, toolRole, type RetentionRole } from "./lib/context-limits.ts";

/** Opt-in flag: only the literal "1" turns the window on. */
export const ENABLE_ENV = "PI_CONTEXT_READ_WINDOW";
export const LINES_ENV = "PI_CONTEXT_READ_WINDOW_LINES";
export const CHARS_ENV = "PI_CONTEXT_READ_WINDOW_CHARS";

export const DEFAULT_WINDOW_LINES = 60;
export const MAX_WINDOW_LINES = 500;
export const DEFAULT_WINDOW_CHARS = 4000;
export const MIN_WINDOW_CHARS = 500;
export const MAX_WINDOW_CHARS = 20_000;
export const MAX_TRACKED_PLANS = 256;
export const MARKER_PREFIX = "[pi context-read-window]";

export interface ReadWindowConfig {
	enabled: boolean;
	lines: number;
	/** Hard cap for the shaped result, marker included. */
	maxChars: number;
}

export interface WindowPlan {
	startLine: number;
	lines: number;
	maxChars: number;
}

export interface WindowArgs {
	offset: number;
	limit: number;
	plan: WindowPlan;
}

export interface LongLineNotice {
	line: number;
	size: string;
	limit: string;
	path: string;
	bytes: string;
}

export interface ReadNotice {
	kind: "none" | "remaining" | "truncated" | "long-line";
	body: string;
	remaining?: number;
	nextOffset?: number;
	shownFirst?: number;
	shownLast?: number;
	totalLines?: number;
	longLine?: LongLineNotice;
}

export interface PartialLine {
	line: number;
	shownChars: number;
	totalChars: number;
}

export interface MarkerFacts {
	startLine: number;
	shownFirst: number;
	shownLast: number;
	totalLines: number | null;
	omittedLines: number | null;
	nextOffset: number | null;
	partial?: PartialLine;
	longLine?: LongLineNotice;
}

export function isEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[ENABLE_ENV] === "1";
}

export function parseWindowLines(raw: string | undefined, fallback = DEFAULT_WINDOW_LINES): number {
	const n = Number(raw);
	if (!Number.isInteger(n) || n < 1) return fallback;
	return Math.min(n, MAX_WINDOW_LINES);
}

export function parseWindowChars(raw: string | undefined, fallback = DEFAULT_WINDOW_CHARS): number {
	const n = Number(raw);
	if (!Number.isInteger(n) || n < MIN_WINDOW_CHARS) return fallback;
	return Math.min(n, MAX_WINDOW_CHARS);
}

/**
 * Read the window config. When tool-context-budget is enabled, its effective
 * cap is the ceiling: a page that fits it is never truncated a second time by
 * the budget hook in the `context` phase.
 */
export function readConfig(env: NodeJS.ProcessEnv = process.env, role?: RetentionRole): ReadWindowConfig {
	const lines = parseWindowLines(env[LINES_ENV]);
	let maxChars = parseWindowChars(env[CHARS_ENV]);
	if (env[BUDGET_ENABLE_ENV] === "1") {
		const budgetMax = parseMaxChars(env[BUDGET_CHARS_ENV], BUDGET_DEFAULT_MAX_CHARS);
		maxChars = Math.min(maxChars, budgetMax);
	}
	// A read page is never larger than the role's tool cap (Overleg 1,500 · Boss 3,000 ·
	// worker 6,000 chars); the marker gives the next offset so the rest is read on demand.
	const effective = role ?? toolRole(env);
	if (effective !== undefined) maxChars = Math.min(maxChars, toolResultChars(effective));
	return { enabled: isEnabled(env), lines, maxChars };
}

const FULL_READ_BASENAMES = new Set(["agents.md", "claude.md", "skill.md", "readme.md"]);

/** Required full docs/instructions are never windowed. */
export function isFullReadPath(path: string): boolean {
	const norm = path.replace(/\\/g, "/");
	const base = norm.slice(norm.lastIndexOf("/") + 1).toLowerCase();
	if (FULL_READ_BASENAMES.has(base)) return true;
	return /(^|\/)(docs|skills)\//i.test(norm) && /\.(md|mdx|txt)$/i.test(norm);
}

/**
 * Decide the bounded arguments for a read call. Returns null when nothing
 * should change: disabled, not a path, explicit limit already present, a
 * required full doc, or an offset this extension does not understand.
 */
export function windowArgs(input: any, config: ReadWindowConfig): WindowArgs | null {
	if (!config.enabled) return null;
	if (!input || typeof input.path !== "string" || input.path.length === 0) return null;
	if (input.limit !== undefined) return null;
	if (isFullReadPath(input.path)) return null;
	const start = input.offset === undefined ? 1 : input.offset;
	if (!Number.isInteger(start) || start < 1) return null;
	return {
		offset: start,
		limit: config.lines,
		plan: { startLine: start, lines: config.lines, maxChars: config.maxChars },
	};
}

const REMAINING_RE = /\n\n\[(\d+) more lines in file\. Use offset=(\d+) to continue\.\]$/;
const TRUNCATED_RE =
	/\n\n\[Showing lines (\d+)-(\d+) of (\d+)(?: \([^)]*\))?\. Use offset=(\d+) to continue\.\]$/;
const LONG_LINE_RE = /^\[Line (\d+) is ([^,]+), exceeds (\S+) limit\. Use bash: sed -n '\d+p' (.+) \| head -c (\d+)\]$/;

/** Parse the built-in read tool's own continuation notices. */
export function parseReadNotice(text: string): ReadNotice {
	const long = LONG_LINE_RE.exec(text);
	if (long) {
		return {
			kind: "long-line",
			body: "",
			longLine: {
				line: Number(long[1]),
				size: long[2],
				limit: long[3],
				path: long[4],
				bytes: long[5],
			},
		};
	}
	const trunc = TRUNCATED_RE.exec(text);
	if (trunc) {
		return {
			kind: "truncated",
			body: text.slice(0, trunc.index),
			shownFirst: Number(trunc[1]),
			shownLast: Number(trunc[2]),
			totalLines: Number(trunc[3]),
			nextOffset: Number(trunc[4]),
		};
	}
	const rem = REMAINING_RE.exec(text);
	if (rem) {
		return {
			kind: "remaining",
			body: text.slice(0, rem.index),
			remaining: Number(rem[1]),
			nextOffset: Number(rem[2]),
		};
	}
	return { kind: "none", body: text };
}

/** Pi-compatible line count: a trailing newline leaves an empty last line. */
export function countLines(body: string): number {
	return body.length === 0 ? 0 : body.split("\n").length;
}

/** Next line offset after `shownLast`, or null at end of file. */
export function nextOffsetFor(shownLast: number, totalLines: number): number | null {
	return shownLast < totalLines ? shownLast + 1 : null;
}

/** First `maxUnits` UTF-16 units without splitting a surrogate pair. */
export function safePrefix(text: string, maxUnits: number): string {
	let end = Math.max(0, Math.min(maxUnits, text.length));
	const prev = text.charCodeAt(end - 1);
	const next = text.charCodeAt(end);
	if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
	return text.slice(0, end);
}

/** The explicit marker: counts and guidance only, never omitted content. */
export function formatWindowMarker(facts: MarkerFacts): string {
	if (facts.longLine) {
		const l = facts.longLine;
		return (
			`${MARKER_PREFIX} line ${l.line} omitted (${l.size}, exceeds Pi ${l.limit} read limit); ` +
			`inspect with bash: sed -n '${l.line}p' ${l.path} | head -c ${l.bytes}; ` +
			`next read offset=${l.line + 1}; original file unchanged.`
		);
	}
	const shown = facts.partial
		? `line ${facts.partial.line} partially shown (${facts.partial.shownChars} of ${facts.partial.totalChars} chars, mid-line cut)`
		: `lines ${facts.shownFirst}-${facts.shownLast}`;
	const totalSuffix = facts.totalLines === null ? "" : ` of ${facts.totalLines}`;
	let omitted: string;
	if (facts.partial) {
		const later = (facts.totalLines as number) - facts.partial.line;
		omitted =
			later > 0
				? `rest of line ${facts.partial.line} + ${later} more lines`
				: `rest of line ${facts.partial.line}`;
	} else if (facts.omittedLines !== null) {
		omitted = `${facts.omittedLines} lines`;
	} else {
		omitted = "more lines";
	}
	const next = facts.nextOffset === null ? "end of file" : `next read offset=${facts.nextOffset}`;
	// Marker contents are bounded above; nothing else is added here.
	return `${MARKER_PREFIX} shown ${shown}${totalSuffix}; omitted=${omitted}; ${next}; original file unchanged.`;
}

function withMarker(body: string, marker: string): string {
	return `${body}\n\n${marker}`;
}

/**
 * Shape one read result into a bounded page with a truthful marker. Returns
 * the input string unchanged when the whole requested range already fits.
 */
export function shapeWindowText(original: string, plan: WindowPlan, maxChars: number = plan.maxChars): string {
	const notice = parseReadNotice(original);
	if (notice.kind === "long-line") {
		const l = notice.longLine as LongLineNotice;
		const marker = formatWindowMarker({
			startLine: plan.startLine,
			shownFirst: 0,
			shownLast: 0,
			totalLines: null,
			omittedLines: null,
			nextOffset: null,
			longLine: l,
		});
		return safePrefix(marker, maxChars);
	}

	const body = notice.body;
	if (body.length === 0) return original;
	const bodyLines = body.split("\n");
	const bodyCount = bodyLines.length;

	let shownFirst = plan.startLine;
	let initialShownLast: number;
	let totalLines: number;

	if (notice.kind === "truncated") {
		shownFirst = notice.shownFirst as number;
		initialShownLast = notice.shownLast as number;
		totalLines = notice.totalLines as number;
	} else if (notice.kind === "remaining") {
		initialShownLast = shownFirst + bodyCount - 1;
		totalLines = initialShownLast + (notice.remaining as number);
	} else {
		initialShownLast = shownFirst + bodyCount - 1;
		totalLines = initialShownLast;
	}

	const factsFor = (shownLast: number, partial?: PartialLine): MarkerFacts => ({
		startLine: shownFirst,
		shownFirst,
		shownLast,
		totalLines,
		omittedLines: partial ? null : Math.max(0, totalLines - shownLast),
		nextOffset: partial ? nextOffsetFor(shownFirst, totalLines) : nextOffsetFor(shownLast, totalLines),
		partial,
	});

	const hasOmission = initialShownLast < totalLines;
	if (!hasOmission && body.length <= maxChars) return body;

	// Over the character bound: keep whole lines from the front while the
	// marker still fits, then report the exact next offset.
	for (let kept = bodyCount; kept >= 1; kept -= 1) {
		const keptText = bodyLines.slice(0, kept).join("\n");
		const shownLast = shownFirst + kept - 1;
		const candidate = withMarker(keptText, formatWindowMarker(factsFor(shownLast)));
		if (candidate.length <= maxChars) return candidate;
	}

	// Even the first line alone does not fit: show a surrogate-safe prefix, a
	// mid-line cut, and advance the offset by one so paging still progresses.
	const firstLine = bodyLines[0];
	const partialFacts = (p: number): MarkerFacts =>
		factsFor(shownFirst, { line: shownFirst, shownChars: p, totalChars: firstLine.length });
	let lo = 0;
	let hi = firstLine.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		const prefix = safePrefix(firstLine, mid);
		const candidate = withMarker(prefix, formatWindowMarker(partialFacts(prefix.length)));
		if (candidate.length <= maxChars) lo = mid;
		else hi = mid - 1;
	}
	const prefix = safePrefix(firstLine, lo);
	const marker = formatWindowMarker(partialFacts(prefix.length));
	const result = withMarker(prefix, marker);
	return result.length <= maxChars ? result : safePrefix(marker, maxChars);
}

export interface ShapedResult {
	content: any[];
	text: string;
}

/**
 * Shape a tool_result event for a tracked read plan. Errors, image results
 * and multi-block results are returned as null so they pass through untouched.
 */
export function shapeReadResult(event: any, plan: WindowPlan): ShapedResult | null {
	if (!event || event.isError === true) return null;
	const content = event.content;
	if (!Array.isArray(content) || content.length !== 1) return null;
	const block = content[0];
	if (!block || block.type !== "text" || typeof block.text !== "string") return null;
	if (block.text.startsWith("Read image file [")) return null;
	const text = shapeWindowText(block.text, plan, plan.maxChars);
	if (text === block.text) return null;
	return { content: [{ ...block, text }], text };
}

export default function (pi: ExtensionAPI) {
	const plans = new Map<string, WindowPlan>();

	pi.on("tool_call", async (event: any, ctx: any) => {
		if (!isToolCallEventType("read", event)) return undefined;
		const config = readConfig(process.env, toolRole(process.env, ctx));
		const picked = windowArgs(event.input, config);
		if (!picked) return undefined;
		event.input.offset = picked.offset;
		event.input.limit = picked.limit;
		if (typeof event.toolCallId === "string" && event.toolCallId.length > 0) {
			plans.set(event.toolCallId, picked.plan);
			if (plans.size > MAX_TRACKED_PLANS) {
				plans.delete(plans.keys().next().value as string);
			}
		}
		return undefined;
	});

	pi.on("tool_result", async (event: any) => {
		if (!event || event.toolName !== "read") return undefined;
		const plan = plans.get(event.toolCallId);
		if (!plan) return undefined;
		plans.delete(event.toolCallId);
		const shaped = shapeReadResult(event, plan);
		if (!shaped) return undefined;
		return { content: shaped.content };
	});

	pi.on("tool_execution_end", async (event: any) => {
		if (event) plans.delete(event.toolCallId);
	});
}
