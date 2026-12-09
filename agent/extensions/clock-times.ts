/**
 * clock-times: a short arrival time in front of every message in the transcript.
 *
 * Radar basis: #29 harness quality evaluation (Assess). A transcript that cannot
 * say when a message arrived cannot be read back: "five minutes ago" and
 * "yesterday" look identical, so a returning reader re-reads the whole session
 * to place it. One stamp per message is the measurement.
 *
 * What it does, and all it does:
 *   - a markdown transformer on `user`, `assistant` and `custom` only. Thinking
 *     is noise when stamped, and a stamped changelog is wrong;
 *   - the prefix is the time in the reader's zone and one space — `HH:MM ` on
 *     the same day, `MM-DD HH:MM ` otherwise — so the message still renders as
 *     markdown and survives a copy-paste into a report. The zone is the IANA
 *     name in `state/timezone` (Europe/Amsterdam when that file is missing):
 *     this box runs UTC, so `TZ` is not the reader's clock;
 *   - the time, in order: the restored entry's own ISO `timestamp`; the
 *     `message_start` of the same role (the live case, Unix ms); `Date.now()`,
 *     memoised per message for three seconds so a re-render at a new terminal
 *     width or a streaming update cannot drift the stamp;
 *   - never twice: markdown that already starts with a stamp is returned as is;
 *   - skipped while `isStreaming`, and off entirely with `PI_CLOCK_TIMES=0`.
 *
 * Display-only, as the hook is: no session read, no process, no write, and one
 * small file read per process for the zone. A bad timestamp falls through to the next source,
 * and the last resort is the markdown unchanged.
 */
import fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** The reader's zone when `state/timezone` is missing or unreadable. */
export const DEFAULT_TIMEZONE = "Europe/Amsterdam";

/** The surfaces a stamp belongs on. Thinking, summary and changelog are out. */
export const MESSAGE_TYPES = ["user", "assistant", "custom"] as const;

/** A re-render within three seconds keeps the stamp it already showed. */
const MEMO_MS = 3000;

/** How many `message_start` arrivals are remembered, newest last. */
const RING_SIZE = 64;

/** At most this many memo keys are kept; old ones are pruned as they expire. */
const MEMO_SIZE = 128;

/** `HH:MM ` or `MM-DD HH:MM ` — the stamp this module puts in front. */
const STAMPED = /^(\d\d:\d\d|\d\d-\d\d \d\d:\d\d) /;

let cachedZone: string | null = null;

/**
 * The reader's IANA zone: `state/timezone` under the pi home, else Europe/Amsterdam.
 *
 * This box runs UTC, and pi inherits that, so `TZ` is not the answer: the person's
 * clock is the file's zone. Cache-breaking is `resetClockTimesState()`; a session
 * that needs a different zone restarts, one file read per process.
 */
export function timezone(): string {
	if (cachedZone) return cachedZone;
	let name = DEFAULT_TIMEZONE;
	try {
		const home = process.env.PI_HOME || join(homedir(), ".pi");
		const written = fs.readFileSync(join(home, "state", "timezone"), "utf8").trim();
		if (written) name = written;
	} catch {
		name = DEFAULT_TIMEZONE;
	}
	try {
		// Throws for a name Intl does not know, so a typo falls back rather than
		// printing UTC (Intl's own default) and calling it local.
		new Intl.DateTimeFormat("sv-SE", { timeZone: name });
	} catch {
		name = DEFAULT_TIMEZONE;
	}
	cachedZone = name;
	return name;
}

/** A markdown transformer's context: only the fields this module reads. */
export interface RenderingContext {
	messageType?: string;
	isStreaming?: boolean;
	messageId?: string;
	/** ISO 8601, present when rendering a persisted session entry. */
	timestamp?: string;
}

const recentStarts: { role: string; ms: number }[] = [];
const memo = new Map<string, { at: number; ms: number }>();

/** Drop the recorded arrivals, memoised stamps and the cached zone. For tests, not for pi. */
export function resetClockTimesState(): void {
	recentStarts.length = 0;
	memo.clear();
	cachedZone = null;
}

/** Remember when a message of `role` arrived (Unix ms), from `message_start`. */
export function recordMessageStart(role: string | undefined, ms: number | undefined): void {
	if (typeof role !== "string" || role === "") return;
	if (typeof ms !== "number" || !Number.isFinite(ms)) return;
	recentStarts.push({ role, ms });
	if (recentStarts.length > RING_SIZE) recentStarts.shift();
}

function lastStartFor(role: string | undefined): number | undefined {
	if (!role) return undefined;
	for (let i = recentStarts.length - 1; i >= 0; i--) {
		if (recentStarts[i].role === role) return recentStarts[i].ms;
	}
	return undefined;
}

/** The zone's local wall clock for `ms`, as `YYYY-MM-DD` and `HH:MM`. */
function localParts(ms: number): { day: string; clock: string } {
	const written = new Intl.DateTimeFormat("sv-SE", {
		timeZone: timezone(),
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
	}).format(new Date(ms));
	const [day = "", clock = ""] = written.split(" ");
	return { day, clock };
}

/** `HH:MM` in the reader's zone on the same local day as `nowMs`, else `MM-DD HH:MM`. */
export function formatStamp(ms: number, nowMs: number): string {
	const then = localParts(ms);
	const now = localParts(nowMs);
	if (then.day === now.day) return then.clock;
	const [, month = "", date = ""] = then.day.split("-");
	return `${month}-${date} ${then.clock}`;
}

function memoKey(markdown: string, ctx: RenderingContext): string {
	return ctx.messageId ?? `${ctx.messageType ?? "?"}:${markdown.slice(0, 64)}`;
}

/** `nowMs`, or the time already shown for this message within the last 3 s. */
function memoisedNow(key: string, nowMs: number): number {
	const hit = memo.get(key);
	if (hit && nowMs - hit.at < MEMO_MS) return hit.ms;
	if (memo.size >= MEMO_SIZE) {
		for (const [staleKey, entry] of memo) {
			if (nowMs - entry.at >= MEMO_MS) memo.delete(staleKey);
		}
		if (memo.size >= MEMO_SIZE) memo.delete(memo.keys().next().value as string);
	}
	memo.set(key, { at: nowMs, ms: nowMs });
	return nowMs;
}

/**
 * The pure part: one message's markdown, stamped. `nowMs` is the render's clock
 * — it decides the day and the memo window, so a test can pin it.
 */
export function stamp(markdown: string, ctx: RenderingContext = {}, nowMs: number = Date.now()): string {
	try {
		if (process.env.PI_CLOCK_TIMES === "0") return markdown;
		if (!markdown || ctx.isStreaming) return markdown;
		if (STAMPED.test(markdown)) return markdown;

		let ms: number | undefined;
		if (ctx.timestamp) {
			const parsed = Date.parse(ctx.timestamp);
			if (Number.isFinite(parsed)) ms = parsed;
		}
		if (ms === undefined) ms = lastStartFor(ctx.messageType);
		if (ms === undefined) ms = memoisedNow(memoKey(markdown, ctx), nowMs);

		return `${formatStamp(ms, nowMs)} ${markdown}`;
	} catch {
		return markdown;
	}
}

export default function clockTimes(pi: ExtensionAPI): void {
	pi.on("message_start", (event: any) => {
		try {
			const message = event?.message ?? {};
			recordMessageStart(message.role, message.timestamp);
		} catch {
			// A display-only stamp is never worth an error in the session.
		}
	});

	pi.registerMarkdownTransformer((markdown: string, ctx: any) => stamp(markdown, ctx ?? {}, Date.now()), {
		messageTypes: [...MESSAGE_TYPES],
	});
}
