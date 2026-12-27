/**
 * context-memory-window — an opt-in, model-facing bound on the OM compaction summary.
 *
 * Radar basis: blip 29 harness quality evaluation (Assess) and blip 26 context profiling
 * (Assess). Requirement 6 and 9 of the approved context-budget plan: an observational-memory
 * summary (the block pi-observational-memory renders into every compaction) is measured and
 * bounded as one whole — the fixed OM instructions header ("overhead"), JOURNEY, the memory
 * map and the timestamped observations together. Real incidents measured one identical
 * 93,895-character summary injected four times in 37 seconds; a small memory map no longer
 * hides a large JOURNEY or observation buffer once the whole block is bounded.
 *
 * Verified payload and hook order (installed Pi 1.10.0 and pi-observational-memory):
 *   - OM renders the summary with `renderSummary(journey, map, observations)` in
 *     `src/ledger/render.ts`: the fixed instructions block first, then optional
 *     `## Journey`, `## Memory map`, `## Observations` sections in that order.
 *   - Pi persists it as a `compaction` entry; `buildContextEntries()` turns that into a
 *     `CompactionSummaryMessage` (`role: "compactionSummary"`, `summary`, `tokensBefore`,
 *     `timestamp` — dist/core/messages.js, docs/message-types.md).
 *   - Right before each LLM call, `ExtensionRunner.emitContext()` (dist/core/extensions/
 *     runner.js) fires `context` handlers with `event.messages` = the projected transcript
 *     without system messages, as a structured clone, and later handlers receive the
 *     previous handler's returned list. This file registers one `context` handler; it is
 *     independent of OM's `turn_end` compaction hook, so registration order does not
 *     matter. Pi turns the returned messages back into the provider request; the session
 *     JSONL, the OM ledger, `/session`, resume and fork keep the original summary.
 *
 * How it stays safe:
 *   - Opt-in only: nothing happens unless `PI_CONTEXT_MEMORY_WINDOW=1`. No config file, no
 *     session state, no timers.
 *   - Model-facing only: only the `summary` string of a `compactionSummary` message is
 *     replaced in a shallow copy; every other message (user/assistant/tool calls/tool
 *     results, their pairing and ordering) passes through by reference. Nothing is written
 *     to disk, no original ledger or session entry is edited, no network call is made.
 *   - Only OM summaries are touched: a summary that does not start with OM's instructions
 *     header (for example Pi's built-in Goal/Progress summary) stays exactly as it was.
 *   - Protected lines are kept verbatim in every section when they fit the budget, and only
 *     real protected items match: structural labels at the start of a line (after an
 *     observation timestamp, a bullet, a checkbox or bold emphasis) such as "Decision:",
 *     "Approved:", "Open task:", "TODO:", "Next step:", "Agreement:", "DECISION NEEDED:" and
 *     their Dutch forms, plus explicit strong rule phrases anywhere ("hard rule",
 *     "non-negotiable", "must never", "must not", "do not", "never", "always", "nooit",
 *     "mag niet", …). Bare words like "task", "todo", "decision", "approved" or "must"
 *     inside narrative prose no longer protect the line. When protected lines together exceed
 *     the budget they are omitted with the marker and original pointer instead of falling back
 *     to the whole summary. The newest facts survive too: the newest memory-map topics (by
 *     `updated` date) and the newest observation and Journey lines.
 *   - Explicit warning: a bounded summary starts with a marker naming the exact original
 *     and kept character counts (measured), the estimated token counts (OM's own
 *     `ceil(chars/4)` heuristic — an estimate, never a claim about real model tokens), the
 *     configured budget, the protected-line count, what was omitted per section, and where
 *     the untouched original lives (the session ledger compaction entry and the `.memory`
 *     files referenced by the map).
 *   - Safe fallback: an unrecognised, malformed, out-of-order or duplicate-section summary,
 *     or a budget too small to hold the header and marker, leaves the summary and the
 *     transcript unchanged and reports the reason once per distinct warning through
 *     `ctx.ui.notify` (when a UI exists).
 *   - Deterministic and idempotent: no clock, no randomness, no environment read beyond the
 *     opt-in flag and budget; the same input always yields byte-identical output, and a
 *     bounded summary (no longer starting with the OM header) is returned unchanged when
 *     fed back in.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	readRetentionOptions,
	retainTail,
	RETENTION_MARKER_PREFIX,
	currentTurnText,
	stateHead,
	sessionFileOf,
	type RetentionResult,
} from "./lib/context-limits.ts";

/** Env flag: absent or anything other than "1" leaves every message exactly as it was. */
export const ENABLE_ENV = "PI_CONTEXT_MEMORY_WINDOW";

/** Budget env value, in OM's estimated tokens (ceil(chars / 4)). */
export const BUDGET_TOKENS_ENV = "PI_CONTEXT_MEMORY_WINDOW_TOKENS";

/** Max-context threshold from bin/context-settings; bounds the default budget with it. */
export const MAX_CONTEXT_ENV = "PI_CONTEXT_MAX_TOKENS";

/** Default budget for the whole injected OM summary, matching the plan's 8,000-token target. */
export const DEFAULT_BUDGET_TOKENS = 8000;

/** Below this a budget cannot hold the header and its marker; the value falls back to default. */
export const MIN_BUDGET_TOKENS = 500;

/** Hard ceiling so a typo in the env cannot silently disable the bound. */
export const MAX_BUDGET_TOKENS = 60_000;

/** Prefix of the explicit warning marker and of the fallback notifications. */
export const MARKER_PREFIX = "[pi context-memory-window]";

/** First line of pi-observational-memory's fixed instructions header (render.ts). */
export const OM_FIRST_LINE = "These are condensed memories from earlier in this session.";

export const JOURNEY_HEADING = "## Journey";
export const MAP_HEADING = "## Memory map";
export const OBSERVATIONS_HEADING = "## Observations";

/** Bound on distinct fallback warnings remembered per session (oldest evicted). */
export const MAX_WARN_KEYS = 64;

export interface WindowBudget {
	enabled: boolean;
	/** Budget in estimated tokens. */
	maxTokens: number;
	/** The same budget in exact characters: estimated tokens <= maxTokens iff chars <= maxChars. */
	maxChars: number;
}

export interface OmSections {
	/** The fixed instructions block, verbatim, without trailing blank lines. */
	header: string;
	journey: string[] | null;
	map: { intro: string[]; entries: string[] } | null;
	observations: string[] | null;
}

export type ParseOutcome = { ok: true; sections: OmSections } | { ok: false; reason: string };

export interface BoundSummary {
	text: string;
	status: "unchanged" | "bounded" | "fallback";
	changed: boolean;
	/** Named cause when status is "fallback". */
	reason?: string;
	/** Chars the header, section pointers and protected lines need (set on a budget fallback). */
	requiredChars?: number;
	/** Measured character counts of the summary string (exact). */
	originalChars: number;
	shownChars: number;
	/** OM's ceil(chars/4) heuristic — estimates, not measured model tokens. */
	estimatedOriginalTokens: number;
	estimatedShownTokens: number;
	keptProtectedLines: number;
	droppedJourneyLines: number;
	droppedMapEntries: number;
	droppedObservationLines: number;
}

export interface BoundMessagesResult {
	messages: any[];
	changed: boolean;
	boundedCount: number;
	fallbacks: { originalChars: number; reason: string }[];
}

export interface ExtensionOptions {
	env?: NodeJS.ProcessEnv;
}

/** Opt-in flag: only the literal "1" turns the hook on. */
export function isEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[ENABLE_ENV] === "1";
}

/** Parse the budget env value; absent, non-integer or below the minimum falls back to default. */
export function parseBudgetTokens(raw: string | undefined): number {
	const n = Number(raw);
	if (!Number.isInteger(n) || n < MIN_BUDGET_TOKENS) return DEFAULT_BUDGET_TOKENS;
	return Math.min(n, MAX_BUDGET_TOKENS);
}

/**
 * The default budget when no explicit budget is set: the plan's 8,000 tokens, bounded to a tenth
 * of the session's max-context threshold when that is lower (40k -> 4,000; absent or a larger
 * threshold keeps the default). An explicit budget, or an absent/invalid max, keeps the old default.
 */
export function defaultBudgetTokens(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env[MAX_CONTEXT_ENV];
	const maxContext = raw === undefined || raw === "" ? NaN : Number(raw);
	if (!Number.isInteger(maxContext) || maxContext <= 0) return DEFAULT_BUDGET_TOKENS;
	const tenth = Math.floor(maxContext / 10);
	return Math.max(MIN_BUDGET_TOKENS, Math.min(DEFAULT_BUDGET_TOKENS, tenth));
}

export function readBudget(env: NodeJS.ProcessEnv = process.env): WindowBudget {
	const explicit = env[BUDGET_TOKENS_ENV];
	const fallback = defaultBudgetTokens(env);
	const maxTokens = explicit !== undefined && explicit !== "" ? parseBudgetTokens(explicit) : fallback;
	return { enabled: isEnabled(env), maxTokens, maxChars: maxTokens * 4 };
}

/** OM's own token estimate: ceil(chars / 4). The character count is exact. */
export function estimateTokens(chars: number): number {
	return Math.ceil(chars / 4);
}

/** Observation timestamp prefix (`2026-01-01T00:00:00  ...`), optional fractional seconds. */
const LINE_TIMESTAMP_RE = /^\s*\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?\s+/;

/** Strip the timestamp, bullets, quote/heading marks, bold emphasis and numeric enumeration. */
function lineHead(line: string): string {
	let head = line.replace(LINE_TIMESTAMP_RE, "");
	head = head.replace(/^[\s>*\-+#]+/, "");
	head = head.replace(/^(?:\*\*|__)/, "");
	head = head.replace(/^\d+[.)]\s+/, "");
	return head;
}

/**
 * Structural label at the start of a protected item (English and Dutch): a keyword followed
 * immediately by a colon (`Decision: …`, `TODO: …`, `DECISION NEEDED: …`) or by whitespace and
 * a separator or strong rule modal (`Agreement must keep …`, `- Task — verify`). A keyword glued
 * into a slug (`todo-hooks task spec`, `taskbar`) does not match.
 */
export const PROTECTED_LABEL_RE =
	/^(?:hard[- ]rules?|agreements?|afspraken?|decision needed|beslissing nodig|beslissing vereist|decisions?|beslissing(?:en)?|besluit|approved|goedgekeurd|(?:open|active|remaining)\s+tasks?|tasks?|todos?|next steps?|actiepunten?|vervolgstappen?)\b(?:\*\*|__)?(?::|\s+[:\-–—]|\s+(?:must|shall|never|always|nooit|altijd)\b)/i;

/** A markdown task checkbox at the start of the line (`- [ ] …`, `- [x] …`). */
export const PROTECTED_CHECKBOX_RE = /^\[[ xX]\]\s+/;

/**
 * Explicit strong rule phrases anywhere in a line (English and Dutch): never a common single
 * word like task, todo, decision, approved or must on its own.
 */
export const PROTECTED_PATTERNS: readonly RegExp[] = [
	/\bhard[- ]rules?\b/i,
	/\bnon[- ]negotiable\b|\bnon negotiable\b/i,
	/\bmust never\b/i,
	/\bmust not\b|\bmustn't\b/i,
	/\bshall not\b/i,
	/\bdo not\b|\bdon't\b/i,
	/\bnever\b/i,
	/\balways\b/i,
	/\brequired\b/i,
	/\bforbidden\b|\bprohibited\b/i,
	/\bnooit\b/i,
	/\baltijd\b/i,
	/\bmag niet\b|\bverboden\b/i,
	/\b(?:you|we) (?:must|shall)\b/i,
	/\bwe decided\b/i,
	/\bwe chose\b|\bchosen\b|\bgekozen\b/i,
	/\bbesloten\b|\bbesluit\b/i,
	/\bgoedgekeurd\b/i,
	/\bbeslissing nodig\b|\bbeslissing vereist\b/i,
	/\bin progress\b/i,
];

/**
 * A line is protected when it starts with a structural label or checkbox, or carries an explicit
 * strong rule phrase. Ordinary narrative that merely mentions task, todo, decision, approved or
 * must stays unprotected so the budget can bound it.
 */
export function isProtectedLine(line: string): boolean {
	const head = lineHead(line);
	if (PROTECTED_LABEL_RE.test(head) || PROTECTED_CHECKBOX_RE.test(head)) return true;
	return PROTECTED_PATTERNS.some((re) => re.test(line));
}

const SECTION_HEADS: readonly string[] = [JOURNEY_HEADING, MAP_HEADING, OBSERVATIONS_HEADING];

/**
 * Parse the OM summary format. Returns ok only for a summary that starts with OM's
 * instructions header and has its known sections in canonical order with no duplicates;
 * anything else is unsafe and falls back to the original text.
 */
export function parseOmSummary(summary: string): ParseOutcome {
	const lines = summary.replace(/\r\n/g, "\n").split("\n");
	let first = 0;
	while (first < lines.length && lines[first].trim() === "") first += 1;
	if (lines[first] !== OM_FIRST_LINE) {
		return { ok: false, reason: "not an OM summary (missing OM instructions header)" };
	}
	const found: { heading: string; index: number }[] = [];
	for (let i = first; i !== lines.length; i += 1) {
		const rank = SECTION_HEADS.indexOf(lines[i]);
		if (rank < 0) continue;
		const previous = found[found.length - 1];
		if (previous && rank <= SECTION_HEADS.indexOf(previous.heading)) {
			return { ok: false, reason: `OM section out of order or duplicated: ${lines[i]}` };
		}
		found.push({ heading: lines[i], index: i });
	}
	if (found.length === 0) return { ok: false, reason: "no OM sections (Journey, Memory map, Observations) found" };
	const headerLines = lines.slice(first, found[0].index);
	while (headerLines[headerLines.length - 1].trim() === "") headerLines.pop();
	const sections: OmSections = {
		header: headerLines.join("\n"),
		journey: null,
		map: null,
		observations: null,
	};
	for (let s = 0; s < found.length; s += 1) {
		const body = lines.slice(found[s].index + 1, s + 1 < found.length ? found[s + 1].index : lines.length);
		while (body.length > 0 && body[0].trim() === "") body.shift();
		while (body.length > 0 && body[body.length - 1].trim() === "") body.pop();
		const heading = found[s].heading;
		if (heading === JOURNEY_HEADING) sections.journey = body;
		else if (heading === OBSERVATIONS_HEADING) sections.observations = body;
		else {
			const intro: string[] = [];
			const entries: string[] = [];
			for (const line of body) {
				if (line.startsWith("- `")) entries.push(line);
				else intro.push(line);
			}
			sections.map = { intro, entries };
		}
	}
	return { ok: true, sections };
}

const UPDATED_RE = /\(updated (\d{4}-\d{2}-\d{2})\)\s*$/;

/** Rank of a memory-map topic line: its `updated` date (missing = oldest), then original index. */
export function mapEntryDate(line: string): string {
	const match = UPDATED_RE.exec(line);
	return match ? match[1] : "";
}

/**
 * Retrieval pointer named in the output: the session ledger compaction entry plus whatever
 * `.memory/<session>/` root the map itself references (no disk read, derived from the text).
 */
export function retrievalPointer(sections: OmSections): string {
	const generic = "Full original: the session ledger compaction entry and the .memory files referenced by the memory map.";
	if (sections.map === null) return generic;
	for (const line of sections.map.entries) {
		const close = line.indexOf("`", 3);
		if (close === -1) continue;
		const path = line.slice(3, close);
		const slash = path.lastIndexOf("/");
		if (slash <= 0) continue;
		const root = path.slice(0, slash);
		return `Full original: the session ledger compaction entry and the .memory files (${root}/JOURNEY.md, ${root}/INDEX.md).`;
	}
	return generic;
}

export interface MarkerInput {
	originalChars: number;
	/** Characters of bounded content, marker excluded (measured). */
	keptChars: number;
	maxTokens: number;
	keptProtected: number;
	droppedJourney: number;
	droppedMap: number;
	droppedObservations: number;
	pointer: string;
}

/** The explicit warning marker; carries exact character counts and estimated token counts only. */
export function renderMarker(input: MarkerInput): string {
	const estOriginal = estimateTokens(input.originalChars);
	const estKept = estimateTokens(input.keptChars);
	return (
		`${MARKER_PREFIX} bounded OM summary: original=${input.originalChars} chars (~${estOriginal} est. tokens, ` +
		`OM ceil(chars/4) heuristic, not measured model tokens); kept=${input.keptChars} content chars (~${estKept} est. tokens) ` +
		`within ${input.maxTokens} est.-token budget; protected lines kept=${input.keptProtected}; omitted: ` +
		`journey=${input.droppedJourney} map=${input.droppedMap} observations=${input.droppedObservations}; char counts exact. ` +
		`${input.pointer}`
	);
}

function omissionLine(kind: "Journey" | "memory-map" | "observation", dropped: number): string {
	return `[... ${dropped} ${kind} line(s) omitted by context-memory-window; see the full original pointer above]`;
}

interface LineInfo {
	text: string;
	protected: boolean;
}

function linesOf(raw: string[]): LineInfo[] {
	return raw.map((text) => ({ text, protected: isProtectedLine(text) }));
}

/**
 * Drop lines the current (kept) turn already carries, so the same chronology is not sent
 * twice: the model pays for the summary and the retained turn on every later request.
 */
function dedupeLines(lines: LineInfo[] | null, duplicateText?: string): LineInfo[] | null {
	if (lines === null || duplicateText === undefined) return lines;
	return lines.filter((line) => {
		const key = stateHead(line.text);
		return key === "" || !duplicateText.includes(key);
	});
}

function sumCost(lines: LineInfo[]): number {
	let total = 0;
	for (const line of lines) total += line.text.length + 1;
	return total;
}

function countProtected(lines: LineInfo[] | null): number {
	if (lines === null) return 0;
	let total = 0;
	for (const line of lines) if (line.protected) total += 1;
	return total;
}

function protectedCost(lines: LineInfo[] | null): number {
	if (lines === null) return 0;
	let total = 0;
	for (const line of lines) if (line.protected) total += line.text.length + 1;
	return total;
}

function keepProtected(lines: LineInfo[] | null, kept: Set<number>): void {
	if (lines === null) return;
	lines.forEach((line, index) => {
		if (line.protected) kept.add(index);
	});
}

function countKeptProtected(lines: LineInfo[] | null, kept: Set<number>): number {
	if (lines === null) return 0;
	let total = 0;
	lines.forEach((line, index) => {
		if (line.protected && kept.has(index)) total += 1;
	});
	return total;
}

/**
 * Bound one OM summary string to the budget. Pure and deterministic: no disk, no clock, no
 * model call. Returns the original string unchanged (status "unchanged") when it already fits
 * or the hook is off, and unchanged with a named reason (status "fallback") when the format or
 * budget is unsafe.
 */
export function boundSummary(summary: string, budget: WindowBudget, duplicateText?: string): BoundSummary {
	const originalChars = summary.length;
	const unchanged = (
		status: "unchanged" | "fallback",
		reason?: string,
		requiredChars?: number,
	): BoundSummary => ({
		text: summary,
		status,
		changed: false,
		...(reason === undefined ? {} : { reason }),
		...(requiredChars === undefined ? {} : { requiredChars }),
		originalChars,
		shownChars: originalChars,
		estimatedOriginalTokens: estimateTokens(originalChars),
		estimatedShownTokens: estimateTokens(originalChars),
		keptProtectedLines: 0,
		droppedJourneyLines: 0,
		droppedMapEntries: 0,
		droppedObservationLines: 0,
	});
	if (!budget.enabled || originalChars <= budget.maxChars) return unchanged("unchanged");

	const parsed = parseOmSummary(summary.replace(/\r\n/g, "\n"));
	if (!parsed.ok) return unchanged("fallback", parsed.reason);
	const { sections } = parsed;

	const journey = dedupeLines(sections.journey === null ? null : linesOf(sections.journey), duplicateText);
	const map =
		sections.map === null
			? null
			: {
					intro: dedupeLines(linesOf(sections.map.intro), duplicateText) as LineInfo[],
					entries: dedupeLines(linesOf(sections.map.entries), duplicateText) as LineInfo[],
				};
	const observations = dedupeLines(sections.observations === null ? null : linesOf(sections.observations), duplicateText);

	const protectedCount = countProtected(journey) + countProtected(map === null ? null : map.entries) + countProtected(observations);
	const markerPointer = retrievalPointer(sections);

	// Conservative marker size: every number rendered with at most as many digits as the
	// largest value it can take, so the real marker can only be shorter.
	const markerReserve = renderMarker({
		originalChars,
		keptChars: budget.maxChars,
		maxTokens: budget.maxTokens,
		keptProtected: protectedCount,
		droppedJourney: Number.MAX_SAFE_INTEGER,
		droppedMap: Number.MAX_SAFE_INTEGER,
		droppedObservations: Number.MAX_SAFE_INTEGER,
		pointer: markerPointer,
	}).length;

	// Structural overhead: header, per-section separator (2) and heading line, map intro lines,
	// and one reserved omission pointer per section that could lose a line.
	let structural = sections.header.length;
	if (map !== null) {
		structural +=
			2 + MAP_HEADING.length + sumCost(map.intro) + omissionLine("memory-map", map.entries.length).length + 1;
	}
	if (journey !== null) {
		structural += 2 + JOURNEY_HEADING.length + 1 + omissionLine("Journey", journey.length).length + 1;
	}
	if (observations !== null) {
		structural += 2 + OBSERVATIONS_HEADING.length + 1 + omissionLine("observation", observations.length).length + 1;
	}
	// Stryker disable next-line ArithmeticOperator: markerReserve reserves every digit at its
	// maximum, so its slack is far larger than the 1-char separator and the bound stays safe.
	const base = markerReserve + 1 + structural;
	if (base > budget.maxChars) {
		return unchanged(
			"fallback",
			`budget too small to keep the OM header and marker: needs ${base} chars, budget is ${budget.maxChars}`,
			base,
		);
	}
	let remaining = budget.maxChars - base;

	const keptJourney = new Set<number>();
	const keptMap = new Set<number>();
	const keptObservations = new Set<number>();
	// Keep every protected line only when they all fit; when they do not, protected lines are
	// omitted with the marker and original pointer instead of falling back to the whole summary.
	const protectedTotal =
		protectedCost(journey) + protectedCost(map === null ? null : map.entries) + protectedCost(observations);
	if (protectedTotal <= remaining) {
		keepProtected(journey, keptJourney);
		keepProtected(map === null ? null : map.entries, keptMap);
		keepProtected(observations, keptObservations);
		remaining -= protectedTotal;
	}
	const keptProtectedCount =
		countKeptProtected(journey, keptJourney) +
		countKeptProtected(map === null ? null : map.entries, keptMap) +
		countKeptProtected(observations, keptObservations);

	// Priority 1: the newest observations — a contiguous suffix, so the latest facts survive
	// and no older line is kept while a newer one is dropped. Observations outrank the map
	// because a dropped map line still leaves the INDEX.md pointer, while a dropped newest
	// observation loses a fact nothing else records.
	if (observations !== null) {
		for (let i = observations.length - 1; i >= 0; i -= 1) {
			if (observations[i].protected) continue;
			const cost = observations[i].text.length + 1;
			if (cost > remaining) break;
			keptObservations.add(i);
			remaining -= cost;
		}
	}

	// Priority 2: the newest memory-map topics (by updated date, missing oldest), all pointers
	// worth keeping; a topic that does not fit is skipped so smaller ones still make it.
	if (map !== null) {
		const entries = map.entries;
		const order = entries
			.map((line, index) => ({ index, updated: mapEntryDate(line.text) }))
			.filter((entry) => !entries[entry.index].protected)
			.sort((a, b) => (a.updated < b.updated ? 1 : a.updated > b.updated ? -1 : a.index - b.index));
		for (const entry of order) {
			const cost = entries[entry.index].text.length + 1;
			if (cost <= remaining) {
				keptMap.add(entry.index);
				remaining -= cost;
			}
		}
	}

	// Priority 3: the newest Journey lines — again a contiguous suffix.
	if (journey !== null) {
		for (let i = journey.length - 1; i >= 0; i -= 1) {
			if (journey[i].protected) continue;
			const cost = journey[i].text.length + 1;
			if (cost > remaining) break;
			keptJourney.add(i);
			remaining -= cost;
		}
	}

	const parts: string[] = [sections.header];
	let droppedMapEntries = 0;
	let droppedJourneyLines = 0;
	let droppedObservationLines = 0;
	if (journey !== null) {
		const body: string[] = [];
		const dropped = journey.length - keptJourney.size;
		droppedJourneyLines = dropped;
		if (dropped > 0) body.push(omissionLine("Journey", dropped));
		journey.forEach((line, i) => {
			if (keptJourney.has(i)) body.push(line.text);
		});
		parts.push(body.length === 0 ? JOURNEY_HEADING : `${JOURNEY_HEADING}\n${body.join("\n")}`);
	}
	if (map !== null) {
		const body: string[] = [...map.intro.map((l) => l.text)];
		const dropped = map.entries.length - keptMap.size;
		droppedMapEntries = dropped;
		map.entries.forEach((line, i) => {
			if (keptMap.has(i)) body.push(line.text);
		});
		if (dropped > 0) body.push(omissionLine("memory-map", dropped));
		parts.push(body.length === 0 ? MAP_HEADING : `${MAP_HEADING}\n${body.join("\n")}`);
	}
	if (observations !== null) {
		const body: string[] = [];
		const dropped = observations.length - keptObservations.size;
		droppedObservationLines = dropped;
		if (dropped > 0) body.push(omissionLine("observation", dropped));
		observations.forEach((line, i) => {
			if (keptObservations.has(i)) body.push(line.text);
		});
		parts.push(body.length === 0 ? OBSERVATIONS_HEADING : `${OBSERVATIONS_HEADING}\n${body.join("\n")}`);
	}

	const content = parts.join("\n\n");
	const marker = renderMarker({
		originalChars,
		keptChars: content.length,
		maxTokens: budget.maxTokens,
		keptProtected: keptProtectedCount,
		droppedJourney: droppedJourneyLines,
		droppedMap: droppedMapEntries,
		droppedObservations: droppedObservationLines,
		pointer: markerPointer,
	});
	const text = `${marker}\n${content}`;
	const shownChars = text.length;
	return {
		text,
		status: "bounded",
		changed: true,
		originalChars,
		shownChars,
		estimatedOriginalTokens: estimateTokens(originalChars),
		estimatedShownTokens: estimateTokens(shownChars),
		keptProtectedLines: keptProtectedCount,
		droppedJourneyLines,
		droppedMapEntries,
		droppedObservationLines,
	};
}

/**
 * Bound every `compactionSummary` message in a transcript copy. Nothing else is touched:
 * user, assistant, system and tool-result messages, their ordering and tool call/result pairs
 * pass through by reference. When nothing changes the original array is returned.
 */
export function boundMessages(messages: any[], budget: WindowBudget, duplicateText?: string): BoundMessagesResult {
	if (!budget.enabled) return { messages, changed: false, boundedCount: 0, fallbacks: [] };
	const fallbacks: { originalChars: number; reason: string }[] = [];
	let boundedCount = 0;
	const out = messages.map((msg) => {
		if (!msg || msg.role !== "compactionSummary" || typeof msg.summary !== "string") return msg;
		const result = boundSummary(msg.summary, budget, duplicateText);
		if (result.status === "fallback") {
			fallbacks.push({ originalChars: result.originalChars, reason: result.reason ?? "unsafe summary" });
			return msg;
		}
		if (!result.changed) return msg;
		boundedCount += 1;
		return { ...msg, summary: result.text };
	});
	if (boundedCount === 0) return { messages, changed: false, boundedCount, fallbacks };
	return { messages: out, changed: true, boundedCount, fallbacks };
}

export interface ModelFacingResult {
	messages: any[];
	changed: boolean;
	bound: BoundMessagesResult;
	retained: RetentionResult | null;
}

/**
 * The deterministic model-facing transcript for one session: the OM summary bound to its
 * component budget and, when retention is on, the role-aware retained tail. Pure copy: the
 * session message objects themselves are never mutated. Role comes from env or the
 * overleg.jsonl session file. The context hook and the budget gate both call this.
 */
export function modelFacingMessages(
	messages: any[],
	env: NodeJS.ProcessEnv = process.env,
	sessionFile?: string,
): ModelFacingResult {
	const list = Array.isArray(messages) ? messages : [];
	const retention = readRetentionOptions(env, sessionFile);
	const base = readBudget(env);
	const omTokens = retention.enabled
		? Math.min(retention.budget.om, base.enabled ? base.maxTokens : retention.budget.om)
		: base.maxTokens;
	const budget: WindowBudget = {
		enabled: base.enabled || retention.enabled,
		maxTokens: omTokens,
		maxChars: omTokens * 4,
	};
	const bound = boundMessages(list, budget, retention.enabled ? currentTurnText(list) : undefined);
	let out = bound.changed ? bound.messages : list;
	let changed = bound.changed;
	let retained: RetentionResult | null = null;
	if (retention.enabled) {
		const kept = retainTail(out, retention);
		retained = kept;
		if (kept.changed) {
			out = kept.messages;
			changed = true;
		}
	}
	return { messages: out, changed, bound, retained };
}

export default function contextMemoryWindow(pi: ExtensionAPI, options: ExtensionOptions = {}) {
	const warned = new Set<string>();
	function warnOnce(ctx: any, text: string): void {
		if (warned.has(text)) return;
		if (warned.size >= MAX_WARN_KEYS) {
			const oldest = warned.values().next().value;
			if (oldest !== undefined) warned.delete(oldest);
		}
		warned.add(text);
		if (typeof ctx?.ui?.notify === "function") ctx.ui.notify(text, "warning");
	}
	pi.on("context", async (event: any, ctx: any) => {
		const env = options.env ?? process.env;
		const result = modelFacingMessages(event.messages, env, sessionFileOf(ctx));
		for (const fallback of result.bound.fallbacks) {
			warnOnce(
				ctx,
				`${MARKER_PREFIX} left OM summary unchanged (${fallback.originalChars} chars): ${fallback.reason}`,
			);
		}
		const kept = result.retained;
		if (kept) {
			if (!kept.verification.ok) {
				warnOnce(ctx, `${RETENTION_MARKER_PREFIX} left the retained tail unchanged: ${kept.reason!}`);
			}
			if (kept.blocked) {
				warnOnce(ctx, `${RETENTION_MARKER_PREFIX} blocked/deferred: ${kept.reason!}`);
			}
		}
		if (!result.changed) return undefined;
		return { messages: result.messages };
	});
}
