/**
 * audit-due: the harness says out loud when nobody has audited it for a month.
 *
 * Radar basis: blip 30 Harness quality evaluation (Assess) — the measured problem is that no rule
 * in this repo is ever retired for being unmeasured, and a rule file that grows unwatched grows.
 * `bin/harness-audit` is the measurement; this is the part that makes it happen, because a report
 * nobody is reminded to run is a report nobody runs.
 *
 * At `session_start`, one file read — `state/audit/last.json`, the record `bin/harness-audit`
 * writes — and either one visible line or nothing at all:
 *
 *   AUDIT DUE — no harness audit since 2026-11-08 (31 days). Run bin/harness-audit.
 *   AUDIT DUE — no harness audit has ever run (never). Run bin/harness-audit.
 *
 * What it must never be is a question. The `/om on` incident of 2026-12-08 is the failure mode:
 * a notice delivered as something the worker has to answer derailed three of them, because a
 * worker answers what it is asked and stops doing what it was spawned for. So this is a custom
 * message entry with `display: true`, queued for the next turn (`deliverAs: "nextTurn"`): it shows
 * in the transcript, it never starts a turn, and `pi.sendUserMessage` — the call that makes a
 * prompt — is never made. `audit-due.test.ts` asserts the absence of that call, not just the
 * presence of the text.
 *
 * Cheap and quiet on purpose: no network, no timer, no log line when the audit is fresh. Once per
 * session, keyed by session id; a reload or resume re-reads the file, so the line comes back only
 * while the audit is still overdue and the transcript does not already carry it. Nothing it can
 * read breaks a session: a missing, unreadable or nonsense record is treated as "never audited",
 * never thrown.
 *
 * `PI_AUDIT_DUE=0` turns it off; `PI_AUDIT_DUE_DAYS` (default 30) moves the window.
 */
import fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** The window in days when nothing says otherwise. */
export const DEFAULT_AUDIT_DAYS = 30;
/** The custom entry type, so a transcript can be asked whether it already carries the line. */
export const AUDIT_CUSTOM_TYPE = "audit-due";
const DAY_MS = 86_400_000;
const NEVER = "AUDIT DUE — no harness audit has ever run (never). Run bin/harness-audit.";

/**
 * The harness root, resolved the way `discord-notify.ts` resolves it: `$PI_HOME` when the installer
 * wrote one, `$HOME/.pi` otherwise. Never a hardcoded path.
 */
export function harnessRoot(env: NodeJS.ProcessEnv = process.env): string {
	return env.PI_HOME || join(homedir(), ".pi");
}

export function auditStatePath(root: string = harnessRoot()): string {
	return join(root, "state", "audit", "last.json");
}

/** What the record says, or null when it says nothing usable. */
export interface AuditState {
	/** The `ts` field, when it parses as a date. */
	ts: string;
}

/**
 * The record, or null: a missing file, a file that is not JSON, a `ts` that is not a string, and a
 * `ts` that is not a date are all "no audit" — the same answer, because the reader can only act on
 * the same thing.
 */
export function readAuditState(file: string = auditStatePath()): AuditState | null {
	try {
		// Stryker disable next-line StringLiteral: equivalent. Without the encoding the read
		// returns a Buffer, and `JSON.parse` of a Buffer parses the same text.
		const raw: any = JSON.parse(fs.readFileSync(file, "utf8"));
		// Stryker disable next-line OptionalChaining: equivalent. `raw.ts` on a record that is `null`
		// throws into the `catch` below, which answers "no audit" — the same answer `?.` gives.
		const ts = typeof raw?.ts === "string" ? raw.ts : null;
		// Stryker disable next-line ConditionalExpression: equivalent. `Date.parse(null)` is NaN, so a
		// mutant that drops the `ts === null` half still returns null on the very next test.
		if (ts === null || !Number.isFinite(Date.parse(ts))) return null;
		return { ts };
	} catch {
		return null;
	}
}

/** Whole days between the record and `now`; negative ages (a clock that moved) are 0. */
export function auditAgeDays(ts: string, now: number): number {
	const when = Date.parse(ts);
	if (!Number.isFinite(when)) return Number.POSITIVE_INFINITY;
	return Math.max(0, Math.floor((now - when) / DAY_MS));
}

/** `2026-11-08` from an ISO timestamp: the date a person recognises, not a millisecond count. */
export function isoDay(ts: string): string {
	const when = Date.parse(ts);
	return Number.isFinite(when) ? new Date(when).toISOString().slice(0, 10) : ts;
}

/** A window in days: a positive number, or the default. A zero, a negative and a word are not. */
function positiveDays(value: number | undefined): number {
	const given = value ?? DEFAULT_AUDIT_DAYS;
	return given > 0 ? given : DEFAULT_AUDIT_DAYS;
}

/**
 * The line to queue, or null when the audit is fresh. Pure: the whole decision, no clock, no fs.
 */
export function decideAuditDue(input: { state: AuditState | null; now: number; windowDays?: number }): string | null {
	const windowDays = positiveDays(input.windowDays);
	if (!input.state) return NEVER;
	const age = auditAgeDays(input.state.ts, input.now);
	if (age <= windowDays) return null;
	return `AUDIT DUE — no harness audit since ${isoDay(input.state.ts)} (${age} days). Run bin/harness-audit.`;
}

/** A positive `PI_AUDIT_DUE_DAYS`, or the default. A zero or a word is not a window. */
export function windowDays(env: NodeJS.ProcessEnv = process.env): number {
	// Stryker disable next-line StringLiteral: equivalent. The default is only read when the variable
	// is unset, and `Number.parseInt` of a placeholder is NaN, which is what the empty string gives.
	return positiveDays(Number.parseInt(env.PI_AUDIT_DUE_DAYS ?? "", 10));
}

/** Does the branch already carry this line? A reload must not say the same thing twice. */
export function alreadyQueued(entries: unknown): boolean {
	if (!Array.isArray(entries)) return false;
	// Stryker disable next-line ConditionalExpression: equivalent. A non-object has no `customType`
	// to compare, so forcing the `typeof` test true leaves the clause that decides it unchanged.
	return entries.some((entry: any) => entry !== null && typeof entry === "object" && entry.customType === AUDIT_CUSTOM_TYPE);
}

/** The session this start belongs to, or `unknown` when the context cannot say. */
// Stryker disable BlockStatement: equivalent. Whatever this catch returns is only ever a key in the
// `told` Set, and one stable spelling per process is all the dedupe needs: `undefined` works.
function sessionIdOf(ctx: any): string {
	try {
		return String(ctx.sessionManager.getSessionId());
	} catch {
		// Stryker disable next-line StringLiteral: equivalent. See above: the spelling is a Set key.
		return "unknown";
	}
}
// Stryker restore BlockStatement

/** The branch's entries, or null when the context cannot say. */
// Stryker disable BlockStatement: equivalent. `undefined` and `null` are both "no transcript", and
// `alreadyQueued` answers false for either.
function entriesOf(ctx: any): unknown {
	try {
		return ctx.sessionManager.getEntries();
	} catch {
		return null;
	}
}
// Stryker restore BlockStatement

export default function auditDue(pi: ExtensionAPI): void {
	/** Session ids that have already been told, so a resume in the same session is silent. */
	const told = new Set<string>();

	pi.on("session_start", (_event: unknown, ctx: any) => {
		try {
			if (process.env.PI_AUDIT_DUE === "0") return;
			const sessionId = sessionIdOf(ctx);
			if (told.has(sessionId)) return;
			if (alreadyQueued(entriesOf(ctx))) return;

			const message = decideAuditDue({
				state: readAuditState(),
				now: Date.now(),
				windowDays: windowDays(),
			});
			if (!message) return;

			const send = (pi as any).sendMessage;
			// Stryker disable next-line ConditionalExpression: equivalent. Without the guard, a pi with
			// no `sendMessage` throws a TypeError into the `catch` below — the same silence.
			if (typeof send !== "function") return;
			send.call(pi, { customType: AUDIT_CUSTOM_TYPE, content: message, display: true }, { deliverAs: "nextTurn" });
			told.add(sessionId);
		} catch {
			// A reminder that can end a session is worse than a session that is not reminded.
		}
	});
}
