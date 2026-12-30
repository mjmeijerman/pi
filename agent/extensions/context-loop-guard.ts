/**
 * context-loop-guard — opt-in automatic compaction loop protection.
 *
 * Radar basis: #29 harness quality evaluation (Vol. 35, Assess) — the compaction guard policy was
 * prose plus an offline replay (bin/context-loop-replay.mjs); it had never run on real Pi hooks.
 * This extension runs that policy on supported hooks and says out loud why it deferred a
 * compaction. Measured by the synthetic event-ordering fixtures in
 * agent/extensions/__tests__/context-loop-guard.test.ts and the offline replay it shares numbers
 * with. It is opt-in: off unless `PI_CONTEXT_LOOP_GUARD=1` (`true` also counts) or the person runs
 * `/context-loop-guard on` for this session. `/context-loop-guard off` disables it for the current
 * session only; `/context-loop-guard status` says what it sees.
 *
 * Policy, the same shapes as bin/context-loop-replay.mjs (a test pins the constants against that
 * module when the checkout has bin/):
 *  - a fresh compaction starts the guard window at level 1 (60 s);
 *  - a committed compaction repeating the previous committed summary raises the level, bounded by
 *    [60, 300, 900, 3600, 21600] s; manual `/compact` and progress (a different summary) never
 *    raise it;
 *  - automatic compaction is deferred (cancelled, or removed from boundary drafts) only when it
 *    repeats an already committed summary inside that window — proven futile, never a guess;
 *  - cooldown expiry allows one attempt (recovery); repeated futility raises the window again;
 *  - manual `/compact`, `reason: "overflow"`, `willRetry`, and context at or above Pi's own
 *    emergency line (`contextWindow - reserveTokens`) are always allowed, so this guard cannot
 *    cause the overflow it exists to prevent;
 *  - unknown context pressure (no usable token number or context window) fails open;
 *  - state is bounded: LRU of 64 sessions, 8 history rows each, 128 KiB of state.
 *
 * Max-context threshold: resolved live on every hook, never captured once at load, from
 * bin/context-settings' own files — the per-space `state/spaces/<slug>/context-settings.json`
 * wins, then the global `state/context-settings.json`, then the role default (16000 for the
 * Overleg role, 120000 for Boss and workers). The role comes from `PI_CONTEXT_ROLE` (bin/pi-bare
 * exports it) or a session saved as `overleg.jsonl`; the space from `PI_SPACE_SLUG` or the space
 * record holding the session's folder. A `PI_CONTEXT_MAX_TOKENS` in the process environment is a
 * snapshot from launch: a settings value always wins over it, and the Overleg role follows
 * settings and its 16000 default, so a long-lived Overleg tab started before the default or a
 * setting changed can never keep the old 40000 threshold. Boss/worker sessions still fall back to
 * a usable `PI_CONTEXT_MAX_TOKENS` when no settings file names the key, which keeps one-off
 * `PI_CONTEXT_MAX_TOKENS=… bin/pi-bare` runs working.
 *
 * Hooks and the installed trigger order, verified against the installed runtime and the installed
 * pi-observational-memory package:
 *  1. Pi's own paths — `/compact`, its between-turn threshold and overflow recovery — fire
 *     `session_before_compact`; returning `{ cancel: true }` aborts the compaction before a
 *     summary is generated (dist/core/agent-session.js reads `result?.cancel` and marks it
 *     `cancelledByExtension`; the runner returns immediately on `result.cancel`, so a later
 *     handler's `compaction` never wins). No summary exists yet at that point, so the only proof
 *     available there is two consecutive identical committed summaries.
 *  2. Installed OM (pi-observational-memory) compacts from its own `turn_end` handler by returning
 *     a `compaction` draft. Pi commits boundary drafts in `_commitBoundaryDrafts` →
 *     `sessionManager.appendCompaction`, emitting only the internal `entry_appended`;
 *     `session_compact` never fires for that path (see self-learn.ts' `compactionEntryIds`
 *     comment). Package resources are added before auto-discovered global extensions
 *     (dist/core/package-manager.js `resolve()`), so OM registers its `turn_end` handler before
 *     this file and the draft is already in `event.entries` here — with its summary text, so the
 *     repeat is proven before it commits. Removing that draft defers the compaction; the rest of
 *     the proposal is kept.
 *  3. Because `session_compact` is not fired on the OM path, committed history is always read
 *     from the session branch's own `compaction` entries — the actual committed record, with its
 *     own timestamps. Nothing is cached that a reload could get wrong.
 *  4. Safe moment for the max-context request: Pi's `compact()` starts with `abort()`, so calling
 *     `ctx.compact()` from `turn_end` kills the active run (and cancels a manual compaction in
 *     flight) — nine of ten Boss compactions were preceded by an `aborted` turn. This guard
 *     therefore only *arms* the request at `turn_end` and calls `ctx.compact()` from
 *     `agent_settled`, after Pi marked the run settled: only when `aborted` is false (a manual
 *     Escape never compacts into or restarts the cancelled run), `ctx.isIdle()` is true (no
 *     active run, no compaction in flight), no messages are queued, and a compaction has not
 *     committed since the request was armed. One request per backoff window, one in flight.
 *     `agent_before_settle` records whether open work remained (`context.canContinue` and not
 *     already continued by Pi or a queued message); a completed compaction (or a failed one that
 *     did not cancel, so the session is not stranded) then sends exactly one hidden continuation
 *     run via `pi.sendMessage(..., { triggerTurn: true })`, never after a cancel and never when
 *     Pi is already continuing on its own. `onError`/a synchronous throw clears the in-flight
 *     flag and says why, so an error path leaves the session usable and never stuck.
 *  5. Active worker compaction (worker role only): an active worker run never reaches
 *     `agent_settled` until the task is done, so a worker over its effective threshold (180000
 *     by default; explicit settings/env overrides respected, resolved by the same functions as
 *     Boss) returns Pi's own `compaction` boundary draft from `turn_end` instead: only on a
 *     completed turn whose tool calls have their results, only with no compaction draft already
 *     proposed, one in flight per session, reading the cut point from Pi's projection rules
 *     (lib/compaction-boundary.ts) and summarizing asynchronously through the session's own
 *     `ctx.modelRegistry.streamSimple` + `ctx.signal`. Pi commits the draft atomically after the
 *     handler returns; the active run continues in the same run, nothing is aborted, no extra
 *     turn/continuation is started, and queued/steering messages stay in Pi's queue and arrive
 *     once after the compaction entry. An error, abort, invalid response or changed branch
 *     commits no draft and leaves task, recent results and queue untouched. Boss and Overleg
 *     sessions never take this path; their threshold and settle-time behaviour is unchanged.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	BOUNDARY_KEEP_RECENT_TOKENS,
	boundaryProjection,
	planBoundaryCompaction,
	summarizeBoundary,
	type BoundarySummaryOutcome,
	type ProjectedEntryLike,
} from "./lib/compaction-boundary.ts";
import { spaceForCwd } from "./space-rules.ts";

const TREE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export const ENV_FLAG = "PI_CONTEXT_LOOP_GUARD";
/** Max-context threshold written by bin/context-settings (via bin/pi-bare / bin/delegate). */
export const MAX_CONTEXT_ENV = "PI_CONTEXT_MAX_TOKENS";
export const COMMAND_NAME = "context-loop-guard";
export const CUSTOM_TYPE = "context-loop-guard";
export const CONTINUE_CUSTOM_TYPE = "context-loop-guard-continue";
export const CONTINUE_PROMPT =
	"context-loop-guard: the context was just compacted; continue the open work without repeating steps or tool calls that already completed.";
export const STATUS_KEY = "context-loop-guard";
export const BOUNDARY_ORIGIN = "turn_end-boundary";

/** Role hook bin/pi-bare exports; `overleg` is the one role with its own threshold key. */
export const ROLE_ENV = "PI_CONTEXT_ROLE";
export const OVERLEG_ROLE = "overleg";
export const BOSS_ROLE = "boss";
export const WORKER_ROLE = "worker";
/** The Overleg role's saved session file (the name bin/space-lib.sh records as `overleg_session`). */
export const OVERLEG_SESSION = "overleg.jsonl";
export const MAX_CONTEXT_KEY = "max_context_tokens";
export const OVERLEG_MAX_CONTEXT_KEY = "overleg_max_context_tokens";

/** Pi's built-in `compaction.reserveTokens`, used when the hook carries no settings. */
export const DEFAULT_RESERVE_TOKENS = 16384;

/** The replay policy this guard runs; `bin/context-loop-replay.mjs` is the same numbers. */
export const POLICY = Object.freeze({
	thresholdTokens: 120000,
	reserveTokens: DEFAULT_RESERVE_TOKENS,
	backoffSeconds: Object.freeze([60, 300, 900, 3600, 21600]),
	maxHistory: 8,
	maxSessions: 64,
	maxStateBytes: 131072,
});

/** The Overleg role's default max-context threshold, the same default bin/context-settings prints. */
export const DEFAULT_OVERLEG_MAX_CONTEXT = 16000;

/**
 * The worker role's default max-context threshold (Mark's binding decision 2026-12-29: the
 * preliminary automatic compaction threshold for workers only is 180000, not 120000). An explicit
 * max_context_tokens in a settings file still overrides it for Boss and workers alike; the Boss
 * default stays 120000.
 */
export const DEFAULT_WORKER_MAX_CONTEXT = 180000;

/** The policy with the max-context threshold from the environment, when it is a usable integer. */
export function policyFromEnv(env: NodeJS.ProcessEnv = process.env, base: Policy = POLICY): Policy {
	const raw = env[MAX_CONTEXT_ENV];
	const n = raw === undefined || raw === "" ? NaN : Number(raw);
	if (!Number.isInteger(n) || n < 1000) return base;
	return { ...base, thresholdTokens: n };
}

export interface Policy {
	thresholdTokens: number;
	reserveTokens: number;
	backoffSeconds: readonly number[];
	maxHistory: number;
	maxSessions: number;
	maxStateBytes: number;
}

export type ContextRole = "overleg" | "boss" | "worker";

/** The two keys bin/context-settings writes; anything else in the file is ignored here. */
export interface ContextSettings {
	max_context_tokens?: number;
	overleg_max_context_tokens?: number;
}

export interface Threshold {
	tokens: number;
	source: "space" | "global" | "default";
}

/** Where this checkout keeps its state, resolved like bin/space-lib.sh: `$PI_SPACE_ROOT/state`. */
export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
	const root = env.PI_SPACE_ROOT || env.PI_BOSS_ROOT || env.PI_MASTER_ROOT || env.PI_HOME || TREE;
	return join(root, "state");
}

/** Parse one context-settings.json document: only positive integers for the two keys count. */
export function parseContextSettings(raw: unknown): ContextSettings {
	let doc: unknown = raw;
	if (typeof raw === "string") {
		// Stryker disable BlockStatement: equivalent. Without the catch's return the raw text
		// reaches the object guard below, which answers {} for any non-object all the same.
		try {
			doc = JSON.parse(raw);
		} catch {
			return {};
		}
		// Stryker restore BlockStatement
	}
	if (!doc || typeof doc !== "object" || Array.isArray(doc)) return {};
	const record = doc as Record<string, unknown>;
	const out: ContextSettings = {};
	for (const key of [MAX_CONTEXT_KEY, OVERLEG_MAX_CONTEXT_KEY] as const) {
		const value = record[key];
		if (typeof value === "number" && Number.isInteger(value) && value > 0) out[key] = value;
	}
	return out;
}

/** Read one settings file; a missing or unreadable file is no setting, never a fault. */
export function readContextSettings(file: string): ContextSettings {
	try {
		return parseContextSettings(readFileSync(file, "utf8"));
	} catch {
		return {};
	}
}

/**
 * The effective threshold: the per-space override wins, then the global file, then the role
 * default (16000 for Overleg, 120000 for Boss, 180000 for a worker). The shared
 * max_context_tokens key is the explicit override for Boss and workers alike; only the default
 * differs by role. Read live on every hook, so a settings change or a new default reaches a
 * long-lived process without a restart.
 */
export function effectiveThreshold(role: ContextRole, global: ContextSettings, space: ContextSettings = {}): Threshold {
	const key = role === "overleg" ? OVERLEG_MAX_CONTEXT_KEY : MAX_CONTEXT_KEY;
	const fromSpace = space[key];
	if (typeof fromSpace === "number") return { tokens: fromSpace, source: "space" };
	const fromGlobal = global[key];
	if (typeof fromGlobal === "number") return { tokens: fromGlobal, source: "global" };
	return {
		tokens:
			role === "overleg"
				? DEFAULT_OVERLEG_MAX_CONTEXT
				: role === "worker"
					? DEFAULT_WORKER_MAX_CONTEXT
					: POLICY.thresholdTokens,
		source: "default",
	};
}

/** The saved session file a live ctx carries, or undefined when it has none. */
export function sessionFileOf(ctx: any): string | undefined {
	const manager = ctx?.sessionManager;
	if (!manager || typeof manager.getSessionFile !== "function") return undefined;
	try {
		const file = manager.getSessionFile();
		return typeof file === "string" && file ? file : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Is this the Overleg role? `PI_CONTEXT_ROLE` names it (bin/pi-bare exports it for every
 * launch); a session whose own saved file is `overleg.jsonl` counts too.
 */
export function isOverlegRole(env: NodeJS.ProcessEnv = process.env, sessionFile?: string): boolean {
	const named = typeof env[ROLE_ENV] === "string" ? env[ROLE_ENV].trim().toLowerCase() : "";
	if (named) return named === OVERLEG_ROLE;
	return typeof sessionFile === "string" && basename(sessionFile) === OVERLEG_SESSION;
}

/**
 * Is this the worker role? A worker marker wins over an inherited role (the same rule
 * context-limits' roleSignal uses): AGENT_SLUG, or the PI_WORKER/PI_WORKER_PORT(S) markers
 * bin/delegate and bin/pi-sandboxed export into a worker tab, even when that tab inherited a
 * Boss or Overleg PI_CONTEXT_ROLE/PI_SPACE_ROLE from its launcher. Only without such a
 * marker do PI_CONTEXT_ROLE / PI_SPACE_ROLE naming worker count as worker.
 */
export function isWorkerRole(env: NodeJS.ProcessEnv = process.env): boolean {
	const slug = typeof env.AGENT_SLUG === "string" ? env.AGENT_SLUG.trim() : "";
	if (slug) return true;
	if (env.PI_WORKER || env.PI_WORKER_PORT || env.PI_WORKER_PORTS) return true;
	const named = typeof env[ROLE_ENV] === "string" ? env[ROLE_ENV].trim().toLowerCase() : "";
	if (named) return named === WORKER_ROLE;
	const spaceRole = typeof env.PI_SPACE_ROLE === "string" ? env.PI_SPACE_ROLE.trim().toLowerCase() : undefined;
	return spaceRole === WORKER_ROLE;
}

/** The session's role for the max-context threshold: worker wins, then Overleg, then Boss. */
export function sessionRole(env: NodeJS.ProcessEnv = process.env, sessionFile?: string): ContextRole {
	if (isWorkerRole(env)) return WORKER_ROLE;
	if (isOverlegRole(env, sessionFile)) return OVERLEG_ROLE;
	return BOSS_ROLE;
}

/** The session's own folder: ctx.cwd, then the session manager's, then this process's. */
export function sessionCwd(ctx: any): string {
	const direct = typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : "";
	if (direct) return direct;
	try {
		const fromManager = ctx?.sessionManager?.getCwd?.();
		if (typeof fromManager === "string" && fromManager) return fromManager;
	} catch {
		// no manager cwd: fall back to this process's folder
	}
	return process.cwd();
}

/** The session's space: `PI_SPACE_SLUG` when it names one, else the space holding the cwd. */
export function sessionSpace(env: NodeJS.ProcessEnv, cwd: string, state: string = stateDir(env)): string | null {
	const named = typeof env.PI_SPACE_SLUG === "string" ? env.PI_SPACE_SLUG.trim() : "";
	if (named) return named;
	return spaceForCwd(cwd, join(state, "spaces"));
}

export interface ThresholdSource {
	env?: NodeJS.ProcessEnv;
	role?: ContextRole;
	/** Parsed `state/spaces/<slug>/context-settings.json` (absent or empty when there is none). */
	space?: ContextSettings;
	/** Parsed `state/context-settings.json` (absent or empty when there is none). */
	global?: ContextSettings;
	base?: Policy;
}

/**
 * The policy a session runs with. A settings file value (per-space, then global) always wins over
 * an environment snapshot, because `PI_CONTEXT_MAX_TOKENS` is what bin/pi-bare exported at launch
 * and a long-lived process (an Overleg tab started before a default or setting changed) still
 * carries the old number. When no settings file names the key, Overleg gets its own default
 * (16000); a Boss session falls back to a usable `PI_CONTEXT_MAX_TOKENS` and then to 120000, and a
 * worker session falls back to a usable `PI_CONTEXT_MAX_TOKENS` and then to 180000 — which keeps
 * one-off `PI_CONTEXT_MAX_TOKENS=… bin/pi-bare` runs working for both roles.
 */
export function policyFor(source: ThresholdSource = {}): Policy {
	const base = source.base ?? POLICY;
	const role: ContextRole =
		source.role === OVERLEG_ROLE ? OVERLEG_ROLE : source.role === WORKER_ROLE ? WORKER_ROLE : BOSS_ROLE;
	const threshold = effectiveThreshold(role, source.global ?? {}, source.space ?? {});
	if (threshold.source !== "default") return { ...base, thresholdTokens: threshold.tokens };
	if (role === "overleg") return { ...base, thresholdTokens: DEFAULT_OVERLEG_MAX_CONTEXT };
	if (role === "worker") {
		// A usable PI_CONTEXT_MAX_TOKENS is the value bin/delegate exported into the worker tab
		// (or an explicit one-off override); without it the worker role default is 180000.
		return policyFromEnv(source.env ?? {}, { ...base, thresholdTokens: DEFAULT_WORKER_MAX_CONTEXT });
	}
	return policyFromEnv(source.env ?? {}, base);
}

/** The live policy for one hook: role and space from the session, settings read from disk. */
export function policyForSession(ctx: any, env: NodeJS.ProcessEnv = process.env, base: Policy = POLICY): Policy {
	const state = stateDir(env);
	const role: ContextRole = sessionRole(env, sessionFileOf(ctx));
	const space = sessionSpace(env, sessionCwd(ctx), state);
	return policyFor({
		env,
		role,
		global: readContextSettings(join(state, "context-settings.json")),
		space: space ? readContextSettings(join(state, "spaces", space, "context-settings.json")) : {},
		base,
	});
}

/** Opt-in: the guard is off unless this flag says otherwise (or the session is turned on). */
export function guardEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env[ENV_FLAG];
	return raw === "1" || raw === "true";
}

/**
 * Does this completed `turn_end` carry the result of every tool call its assistant message made?
 * Pi calls `finishTurn` after the turn's tool results; this guard also refuses an open tool call
 * (a tool call without its result) so a boundary draft is never proposed over unfinished work.
 */
export function allToolResultsPresent(event: any): boolean {
	const content = event?.message?.content;
	if (!Array.isArray(content)) return true;
	const calls = content.filter((block: any) => block?.type === "toolCall");
	const results = Array.isArray(event.toolResults) ? event.toolResults : [];
	if (results.length !== calls.length) return false;
	const callIds = calls.map((call: any) => call.id);
	if (callIds.some((id: any) => typeof id !== "string" || id.length === 0)) return false;
	if (new Set(callIds).size !== callIds.length) return false;
	const resultIds = results.map((result: any) => result?.toolCallId);
	return callIds.every((id: string) => resultIds.includes(id));
}

/** Short stable identity for a summary text; comparisons only, not a security boundary. */
export function summaryHash(text: string): string {
	return createHash("sha256").update(String(text)).digest("hex").slice(0, 12);
}

export interface CommittedCompaction {
	id: string;
	summaryHash: string;
	tokensBefore: number | null;
	atMs: number | null;
}

/** The committed compactions on a branch, oldest first — the actual record, not a cache. */
export function committedCompactions(entries: unknown): CommittedCompaction[] {
	if (!Array.isArray(entries)) return [];
	const out: CommittedCompaction[] = [];
	for (const entry of entries as any[]) {
		if (!entry || entry.type !== "compaction" || typeof entry.summary !== "string") continue;
		const atMs = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
		out.push({
			id: typeof entry.id === "string" ? entry.id : "",
			summaryHash: summaryHash(entry.summary),
			tokensBefore: typeof entry.tokensBefore === "number" ? entry.tokensBefore : null,
			atMs: Number.isFinite(atMs) ? atMs : null,
		});
	}
	return out;
}

export interface Futility {
	/** Trailing run of committed compactions with one identical summary. */
	same: number;
	/** Guard window level: 0 before the first compaction, else min(max(1, same), schedule). */
	backoffLevel: number;
	cooldownSeconds: number;
	cooldownUntilMs: number | null;
	lastSummaryHash: string | null;
	/** Two or more consecutive identical committed summaries: the loop is proven. */
	provenRepeat: boolean;
}

export function futility(committed: CommittedCompaction[], policy: Policy = POLICY): Futility {
	const empty: Futility = {
		same: 0,
		backoffLevel: 0,
		cooldownSeconds: 0,
		cooldownUntilMs: null,
		lastSummaryHash: null,
		provenRepeat: false,
	};
	if (committed.length === 0) return empty;
	const last = committed[committed.length - 1];
	let same = 1;
	for (let i = committed.length - 2; i >= 0; i--) {
		if (committed[i].summaryHash !== last.summaryHash) break;
		same++;
	}
	const schedule = policy.backoffSeconds;
	const backoffLevel = Math.min(Math.max(1, same), schedule.length);
	const cooldownSeconds = schedule[backoffLevel - 1];
	return {
		same,
		backoffLevel,
		cooldownSeconds,
		cooldownUntilMs: last.atMs === null ? null : last.atMs + cooldownSeconds * 1000,
		lastSummaryHash: last.summaryHash,
		provenRepeat: same >= 2,
	};
}

export type OffReason = "opt-in-off" | "session-off";
export type DecisionReason =
	| OffReason
	| "manual-bypass"
	| "overflow-recovery"
	| "emergency-pressure"
	| "unknown-pressure"
	| "backoff"
	| "cooldown-expired"
	| "progress-reset"
	| "fresh";

export interface GuardRequest {
	enabled: boolean;
	offReason: OffReason;
	manual: boolean;
	overflow: boolean;
	/** Context tokens before the compaction, when known. */
	tokens: number | null;
	contextWindowTokens: number | null;
	reserveTokens: number;
	/** The summary a boundary draft would commit; unknown before Pi generates one. */
	draftSummaryHash?: string | null;
	nowMs: number;
}

export interface GuardDecision extends Futility {
	decision: "allow" | "defer";
	reason: DecisionReason;
}

export function decideCompactionGuard(
	request: GuardRequest,
	committed: CommittedCompaction[],
	policy: Policy = POLICY,
): GuardDecision {
	const fut = futility(committed, policy);
	const base = { ...fut };
	const allow = (reason: DecisionReason): GuardDecision => ({ decision: "allow", reason, ...base });
	const defer = (reason: DecisionReason): GuardDecision => ({ decision: "defer", reason, ...base });

	if (!request.enabled) return allow(request.offReason);
	if (request.manual) return allow("manual-bypass");
	if (request.overflow) return allow("overflow-recovery");

	// Safety first: without a usable pressure reading the guard never blocks.
	const window = request.contextWindowTokens;
	const tokens = request.tokens;
	if (typeof window !== "number" || !Number.isFinite(window) || window <= 0) return allow("unknown-pressure");
	if (typeof tokens !== "number" || !Number.isFinite(tokens)) return allow("unknown-pressure");
	const reserve = Number.isFinite(request.reserveTokens) && request.reserveTokens >= 0 ? request.reserveTokens : policy.reserveTokens;
	if (tokens >= window - reserve) return allow("emergency-pressure");

	const nowInWindow = fut.cooldownUntilMs !== null && request.nowMs < fut.cooldownUntilMs;
	const draft = request.draftSummaryHash;
	const repeated = draft != null
		? fut.lastSummaryHash !== null && draft === fut.lastSummaryHash
		: fut.provenRepeat;

	if (repeated && nowInWindow) return defer("backoff");
	if (repeated) return allow("cooldown-expired");
	if (fut.same === 0) return allow("fresh");
	if (draft != null) return allow("progress-reset");
	return allow("fresh");
}

/** The one visible line a person reads when a compaction is deferred. */
export function describeDefer(decision: GuardDecision, hashes: string[]): string {
	const until = decision.cooldownUntilMs === null ? "an unknown time" : new Date(decision.cooldownUntilMs).toISOString();
	const id = hashes.length > 0 ? ` summary ${hashes.join(",")}` : "";
	return (
		`context-loop-guard: deferred automatic compaction —${id} repeats a committed summary ` +
		`${decision.same}x within the ${decision.cooldownSeconds}s cooldown (level ${decision.backoffLevel}, ` +
		`next attempt after ${until}). Manual /compact, overflow recovery and emergency pressure are still ` +
		`allowed; /context-loop-guard off disables this session.`
	);
}

export interface HistoryRow {
	atMs: number;
	origin: string;
	decision: "allow" | "defer";
	reason: DecisionReason;
	summaryHash: string | null;
	backoffLevel: number;
}

export interface SessionState {
	id: string;
	/** "env" follows PI_CONTEXT_LOOP_GUARD; "on" and "off" are this session's own choice. */
	mode: "env" | "on" | "off";
	allowed: number;
	deferred: number;
	history: HistoryRow[];
	lastDeferredUntilMs: number | null;
	/** When this extension last requested ctx.compact() at the max-context threshold. */
	lastCompactRequestMs: number | null;
	/** A completed turn crossed the threshold; ctx.compact() waits for the safe idle moment. */
	pendingCompact: boolean;
	/** Committed compactions in the branch when pendingCompact was armed (detects one since). */
	compactionsAtArm: number;
	/** True from the ctx.compact() call until its onComplete/onError callback: one request. */
	compacting: boolean;
	/** One in-flight worker boundary compaction (turn_end draft + async summary) per session. */
	boundaryCompacting: boolean;
	/** Assistant entry ids whose completed turn already attempted a boundary compaction. */
	boundaryTurns: string[];
	/** The last settle boundary left open work the model still has to answer. */
	openWork: boolean;
}

export interface SessionStore {
	policy: Policy;
	sessions: Map<string, SessionState>;
	evictions: number;
}

export function createSessionStore(policy: Policy = POLICY): SessionStore {
	return { policy, sessions: new Map(), evictions: 0 };
}

/** LRU by access; exceeding maxSessions evicts the least recently used session. */
export function getSessionState(store: SessionStore, id: string): SessionState {
	const key = String(id);
	if (store.sessions.has(key)) {
		const existing = store.sessions.get(key) as SessionState;
		store.sessions.delete(key);
		store.sessions.set(key, existing);
		return existing;
	}
	const state: SessionState = {
		id: key,
		mode: "env",
		allowed: 0,
		deferred: 0,
		history: [],
		lastDeferredUntilMs: null,
		lastCompactRequestMs: null,
		pendingCompact: false,
		compactionsAtArm: 0,
		compacting: false,
		boundaryCompacting: false,
		boundaryTurns: [],
		openWork: false,
	};
	store.sessions.set(key, state);
	while (store.sessions.size > store.policy.maxSessions) {
		const oldest = store.sessions.keys().next().value as string;
		store.sessions.delete(oldest);
		store.evictions++;
	}
	return state;
}

export function recordDecision(store: SessionStore, state: SessionState, row: HistoryRow): void {
	if (row.decision === "defer") state.deferred++;
	else state.allowed++;
	state.history.push(row);
	while (state.history.length > store.policy.maxHistory) state.history.shift();
}

export function storeStateBytes(store: SessionStore): number {
	const sessions: Record<string, unknown> = {};
	for (const [id, state] of store.sessions) sessions[id] = state;
	return Buffer.byteLength(JSON.stringify({ sessions, evictions: store.evictions }));
}

export interface ContextLoopGuardOptions {
	env?: NodeJS.ProcessEnv;
	now?: () => number;
	policy?: Policy;
}

function safeCall<T>(fn: () => T, fallback: T): T {
	try {
		const value = fn();
		return value === undefined || value === null ? fallback : value;
	} catch {
		return fallback;
	}
}

export default function contextLoopGuard(pi: ExtensionAPI, options: ContextLoopGuardOptions = {}) {
	const env = () => options.env ?? process.env;
	const policyForContext = (ctx: any): Policy => options.policy ?? policyForSession(ctx, env());
	const now = () => (options.now ? options.now() : Date.now());
	const store = createSessionStore(options.policy ?? POLICY);

	const sessionId = (ctx: any): string =>
		safeCall(() => String(ctx?.sessionManager?.getSessionId?.() ?? ""), "") || "unknown-session";

	const branchEntries = (ctx: any, fallback?: unknown): unknown[] => {
		const branch = safeCall<unknown>(() => ctx?.sessionManager?.getBranch?.(), undefined);
		if (Array.isArray(branch)) return branch;
		return Array.isArray(fallback) ? fallback : [];
	};

	const contextWindow = (ctx: any): number | null => {
		const value = safeCall<number>(() => ctx?.model?.contextWindow, NaN);
		return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
	};

	const contextTokens = (ctx: any): number | null => {
		const value = safeCall<number>(() => ctx?.getContextUsage?.()?.tokens, NaN);
		return typeof value === "number" && Number.isFinite(value) ? value : null;
	};

	const activity = (state: SessionState): { enabled: boolean; offReason: OffReason } => {
		if (state.mode === "off") return { enabled: false, offReason: "session-off" };
		if (state.mode === "on") return { enabled: true, offReason: "opt-in-off" };
		return { enabled: guardEnabled(env()), offReason: "opt-in-off" };
	};

	const announce = (ctx: any, state: SessionState, decision: GuardDecision, hashes: string[]) => {
		// One visible line per cooldown window; later defers in the same window stay quiet but
		// counted and keep the footer count current.
		safeCall(
			() => ctx?.ui?.setStatus?.(STATUS_KEY, `deferred ${state.deferred} (cooldown ${decision.cooldownSeconds}s)`),
			undefined,
		);
		const key = decision.cooldownUntilMs;
		if (state.lastDeferredUntilMs === key) return;
		state.lastDeferredUntilMs = key;
		safeCall(() => ctx?.ui?.notify?.(describeDefer(decision, hashes), "warning"), undefined);
	};

	const idleNow = (ctx: any): boolean =>
		safeCall(() => (typeof ctx?.isIdle === "function" ? ctx.isIdle() !== false : true), true) === true;

	const hasQueuedMessages = (ctx: any): boolean =>
		safeCall(() => (typeof ctx?.hasPendingMessages === "function" ? ctx.hasPendingMessages() === true : false), false) ===
		true;

	/** Pi throws/marks "Compaction cancelled" on user Escape during compaction or a cancel hook. */
	const isCompactionCancel = (error: unknown): boolean => {
		const message = error instanceof Error ? error.message : String((error as any)?.message ?? error ?? "");
		const name = error instanceof Error ? error.name : "";
		return name === "AbortError" || /cancel(?:led|ed)?/i.test(message);
	};

	/**
	 * The compaction this guard requested finished (or failed/cancelled). Clears in-flight state
	 * first so the session can never stay stuck, says why on error, then sends the one allowed
	 * continuation only when open work remained, the compaction was not cancelled, and Pi is not
	 * already continuing on its own.
	 */
	const finishCompaction = (
		ctx: any,
		state: SessionState,
		failed: boolean,
		openWork: boolean,
		error?: unknown,
	) => {
		// One callback per request: a repeated or stale callback cannot clear a newer request or
		// send a second continuation.
		if (!state.compacting) return;
		state.compacting = false;
		state.pendingCompact = false;
		const cancelled = failed && isCompactionCancel(error);
		if (failed) {
			const detail = error instanceof Error ? error.message : String(error ?? "unknown error");
			const tail = cancelled
				? "nothing was restarted; the next completed turn over the threshold retries"
				: openWork
					? "continuing the open work once in the uncompacted context; the next completed turn over the threshold retries"
					: "no compaction this time; the next completed turn over the threshold retries";
			safeCall(
				() =>
					ctx?.ui?.notify?.(
						`context-loop-guard: compaction ${cancelled ? "cancelled" : `failed (${detail})`} — ${tail}`,
						"warning",
					),
				undefined,
			);
		}
		if (!openWork || cancelled) return;
		if (!activity(state).enabled) return;
		// Exactly one continuation, and only when nothing else is already continuing the work.
		if (!idleNow(ctx) || hasQueuedMessages(ctx)) return;
		safeCall(
			() =>
				pi.sendMessage(
					{ customType: CONTINUE_CUSTOM_TYPE, content: CONTINUE_PROMPT, display: false },
					{ triggerTurn: true },
				),
			undefined,
		);
	};

	pi.on("session_before_compact", async (event: any, ctx: any) => {
		const state = getSessionState(store, sessionId(ctx));
		const active = activity(state);
		if (!active.enabled) return undefined;

		const policy = policyForContext(ctx);
		const preparation = event?.preparation ?? {};
		const settings = preparation.settings ?? {};
		const decision = decideCompactionGuard(
			{
				...active,
				manual: event?.reason === "manual",
				overflow: event?.reason === "overflow" || event?.willRetry === true,
				tokens: typeof preparation.tokensBefore === "number" ? preparation.tokensBefore : null,
				contextWindowTokens: contextWindow(ctx),
				reserveTokens: typeof settings.reserveTokens === "number" ? settings.reserveTokens : policy.reserveTokens,
				nowMs: now(),
			},
			committedCompactions(event?.branchEntries ?? branchEntries(ctx)),
			policy,
		);
		recordDecision(store, state, {
			atMs: now(),
			origin: "session_before_compact",
			decision: decision.decision,
			reason: decision.reason,
			summaryHash: decision.lastSummaryHash,
			backoffLevel: decision.backoffLevel,
		});
		if (decision.decision !== "defer") return undefined;
		const hashes = decision.lastSummaryHash ? [decision.lastSummaryHash] : [];
		announce(ctx, state, decision, hashes);
		safeCall(
			() =>
				(pi as any).appendEntry?.(CUSTOM_TYPE, {
					origin: "session_before_compact",
					decision: "defer",
					reason: decision.reason,
					summaryHash: decision.lastSummaryHash,
					same: decision.same,
					backoffLevel: decision.backoffLevel,
					cooldownUntilMs: decision.cooldownUntilMs,
				}),
			undefined,
		);
		return { cancel: true };
	});

	/** Branch identity used to detect any branch change while a summary is awaited. */
	const branchIdentity = (ctx: any): string =>
		JSON.stringify(branchEntries(ctx).map((entry: any) => [entry?.id, entry?.type]));

	const turnEntryIdOf = (event: any): string | null => {
		const id = event.messageEntryId;
		return typeof id === "string" && id.length > 0 ? id : null;
	};

	const rememberBoundaryTurn = (state: SessionState, turnEntryId: string | null): void => {
		if (turnEntryId !== null) state.boundaryTurns.push(turnEntryId);
		while (state.boundaryTurns.length > 16) state.boundaryTurns.shift();
	};

	const boundaryTurnSeen = (ctx: any, state: SessionState, event: any): boolean => {
		const turnEntryId = turnEntryIdOf(event);
		if (turnEntryId === null) return false;
		if (state.boundaryTurns.includes(turnEntryId)) return true;
		// A restarted guard reads the persisted diagnostic custom entry from the branch itself.
		return branchEntries(ctx).some(
			(entry: any) =>
				entry?.type === "custom" &&
				entry.customType === CUSTOM_TYPE &&
				entry.data?.origin === BOUNDARY_ORIGIN &&
				entry.data.turnEntryId === turnEntryId,
		);
	};

	/** The latest committed compaction came from a persisted boundary allow row (survives restart). */
	const branchHasBoundaryCompaction = (ctx: any): boolean => {
		const branch = branchEntries(ctx);
		let latest = -1;
		// Stryker disable next-line EqualityOperator: equivalent. One extra read of
		// branch[branch.length] is undefined and the optional chain ignores it.
		for (let i = 0; i < branch.length; i++) {
			if (branch[i]?.type === "compaction") latest = i;
		}
		const target = branch[latest];
		for (let i = latest - 1; i >= 0; i--) {
			const entry = branch[i];
			if (entry?.type === "compaction") break;
			if (
				entry?.type === "custom" &&
				entry.customType === CUSTOM_TYPE &&
				entry.data?.origin === BOUNDARY_ORIGIN &&
				entry.data.decision === "allow" &&
				entry.data.firstKeptEntryId === target.firstKeptEntryId
			) {
				return true;
			}
		}
		return false;
	};

	/** Strict worker boundary path: returns undefined, a draft result, or "fallback" for the idle arm. */
	const workerBoundary = async (
		event: any,
		ctx: any,
		state: SessionState,
		active: { enabled: boolean; offReason: OffReason },
		policy: Policy,
		tokens: number | null,
		atMs: number,
	): Promise<{ entries: any[] } | undefined | "fallback"> => {
		if (event?.outcome !== "completed") return "fallback";
		if (boundaryTurnSeen(ctx, state, event)) {
			state.pendingCompact = false;
			return undefined;
		}
		if (state.boundaryCompacting) {
			state.pendingCompact = false;
			return undefined;
		}
		if (!allToolResultsPresent(event)) {
			state.pendingCompact = false;
			return undefined;
		}
		const proposals: any[] = Array.isArray(event.entries) ? event.entries : [];
		const branch = branchEntries(ctx);
		const lastBranchEntry = branch[branch.length - 1] as any;
		if (lastBranchEntry && lastBranchEntry.type === "compaction") {
			state.pendingCompact = false;
			return undefined;
		}
		const contextProposal = proposals.some(
			(entry: any) => entry?.type === "context_edit" || entry?.type === "custom_message",
		);
		const planEntries = (): ProjectedEntryLike[] | null => {
			if (contextProposal) {
				const preview = event.context?.contextEntries;
				return Array.isArray(preview) ? (preview as ProjectedEntryLike[]) : null;
			}
			return boundaryProjection(ctx);
		};
		const beforeEntries = planEntries();
		if (beforeEntries === null) {
			// Earlier proposals change the model context but no canonical preview exists: refuse safely.
			state.pendingCompact = false;
			return undefined;
		}
		const plan = planBoundaryCompaction(beforeEntries, BOUNDARY_KEEP_RECENT_TOKENS);
		if (!plan) {
			if (branchHasBoundaryCompaction(ctx)) {
				state.pendingCompact = false;
				return undefined;
			}
			return "fallback";
		}

		// A real boundary attempt owns this turn: the idle settle fallback must not run as well,
		// whether the summary succeeds, is deferred, or fails.
		state.pendingCompact = false;
		const turnEntryId = turnEntryIdOf(event);
		rememberBoundaryTurn(state, turnEntryId);
		const sessionBefore = sessionId(ctx);
		const identityBefore = branchIdentity(ctx);
		const planIdentityBefore = JSON.stringify(plan);
		state.boundaryCompacting = true;
		let outcome: BoundarySummaryOutcome;
		try {
			outcome = await summarizeBoundary(ctx, plan);
		} finally {
			state.boundaryCompacting = false;
		}
		if (!outcome.ok) {
			if (outcome.reason !== "aborted") {
				const detail = outcome.reason === "error" ? `: ${outcome.detail}` : "";
				safeCall(
					() =>
						ctx.ui.notify(
							`context-loop-guard: boundary compaction skipped (${outcome.reason}${detail}) — the next completed turn over the threshold retries`,
							"warning",
						),
					undefined,
				);
			}
			return undefined;
		}
		// Any session switch, branch change (append, edit, branch switch, any committed compaction)
		// or changed summary input/cut while the summary was awaited makes the stale summary unusable.
		if (sessionId(ctx) !== sessionBefore || branchIdentity(ctx) !== identityBefore) return undefined;
		const afterEntries = planEntries();
		if (afterEntries === null) return undefined;
		const afterPlan = planBoundaryCompaction(afterEntries, BOUNDARY_KEEP_RECENT_TOKENS);
		if (!afterPlan || JSON.stringify(afterPlan) !== planIdentityBefore) return undefined;
		const hash = summaryHash(outcome.summary);
		const decision = decideCompactionGuard(
			{
				...active,
				manual: false,
				overflow: false,
				tokens,
				contextWindowTokens: contextWindow(ctx),
				reserveTokens: policy.reserveTokens,
				draftSummaryHash: hash,
				nowMs: atMs,
			},
			committedCompactions(branchEntries(ctx)),
			policy,
		);
		recordDecision(store, state, {
			atMs,
			origin: BOUNDARY_ORIGIN,
			decision: decision.decision,
			reason: decision.reason,
			summaryHash: hash,
			backoffLevel: decision.backoffLevel,
		});
		const defer = decision.decision === "defer";
		safeCall(
			() =>
				(pi as any).appendEntry(CUSTOM_TYPE, {
					origin: BOUNDARY_ORIGIN,
					decision: decision.decision,
					reason: decision.reason,
					summaryHash: hash,
					backoffLevel: decision.backoffLevel,
					turnEntryId,
					...(defer
						? { same: decision.same, cooldownUntilMs: decision.cooldownUntilMs }
						: { firstKeptEntryId: plan.firstKeptEntryId }),
				}),
			undefined,
		);
		if (defer) {
			announce(ctx, state, decision, [hash]);
			return undefined;
		}
		return {
			entries: [...proposals, { type: "compaction", summary: outcome.summary, firstKeptEntryId: plan.firstKeptEntryId }],
		};
	};

	pi.on("turn_end", async (event: any, ctx: any) => {
		const entries: any[] = Array.isArray(event?.entries) ? event.entries : [];
		const drafts = entries.filter((entry) => entry && entry.type === "compaction");
		const state = getSessionState(store, sessionId(ctx));
		const active = activity(state);
		if (!active.enabled) return undefined;

		const policy = policyForContext(ctx);
		const tokens = contextTokens(ctx);
		const atMs = now();
		// The configured max-context threshold (bin/context-settings, live) is the compaction trigger:
		// once a completed turn leaves the context at or above it, arm the request for the next safe
		// moment. Never call ctx.compact() here: Pi's compact() begins with abort(), which would kill
		// this active run (and any manual compaction in flight). `agent_settled` requests it when the
		// session is idle, one per backoff window; the compaction hook (OM supplies the summary) and
		// normal compaction rules still apply there.
		const completed = event?.outcome === undefined || event.outcome === "completed";
		if (drafts.length === 0 && completed) {
			const workerAtThreshold =
				sessionRole(env(), sessionFileOf(ctx)) === WORKER_ROLE && (tokens as number) >= policy.thresholdTokens;
			if (workerAtThreshold) {
				const result = await workerBoundary(event, ctx, state, active, policy, tokens, atMs);
				if (result !== "fallback") return result;
			}
			if (tokens !== null && tokens >= policy.thresholdTokens) {
				if (!state.pendingCompact) {
					state.pendingCompact = true;
					state.compactionsAtArm = committedCompactions(branchEntries(ctx)).length;
				}
			} else if (tokens !== null && state.pendingCompact) {
				state.pendingCompact = false;
			}
			return undefined;
		}
		if (drafts.length === 0) return undefined;

		const committed = committedCompactions(branchEntries(ctx));
		const window = contextWindow(ctx);
		const remaining = entries.slice();
		const deferredHashes: string[] = [];
		const deferredDecisions: GuardDecision[] = [];

		for (const draft of drafts) {
			const hash = summaryHash(String(draft?.summary ?? ""));
			const decision = decideCompactionGuard(
				{
					...active,
					manual: false,
					overflow: false,
					tokens,
					contextWindowTokens: window,
					reserveTokens: policy.reserveTokens,
					draftSummaryHash: hash,
					nowMs: atMs,
				},
				committed,
				policy,
			);
			recordDecision(store, state, {
				atMs,
				origin: "turn_end",
				decision: decision.decision,
				reason: decision.reason,
				summaryHash: hash,
				backoffLevel: decision.backoffLevel,
			});
			if (decision.decision !== "defer") continue;
			const index = remaining.indexOf(draft);
			if (index >= 0) remaining.splice(index, 1);
			deferredHashes.push(hash);
			deferredDecisions.push(decision);
		}

		if (deferredDecisions.length === 0) return undefined;
		for (const decision of deferredDecisions) announce(ctx, state, decision, deferredHashes);
		const first = deferredDecisions[0];
		return {
			entries: [
				...remaining,
				{
					type: "custom",
					customType: CUSTOM_TYPE,
					data: {
						origin: "turn_end",
						decision: "defer",
						reason: first.reason,
						summaryHashes: deferredHashes,
						same: first.same,
						backoffLevel: first.backoffLevel,
						cooldownUntilMs: first.cooldownUntilMs,
					},
				},
			],
		};
	});

	pi.on("agent_before_settle", async (event: any, ctx: any) => {
		const state = getSessionState(store, sessionId(ctx));
		const context = event?.context ?? {};
		const queued = Array.isArray(context.pendingMessages) ? context.pendingMessages.length : 0;
		// Open work: the transcript ends where the model still must answer (for example a trailing
		// tool result), and Pi is not already continuing it (continue requested or queued messages).
		// Errored turns never trigger compaction or a continuation.
		const continuesItself = event?.continue === true || queued > 0;
		state.openWork = event?.outcome !== "error" && context.canContinue === true && !continuesItself;
		return undefined;
	});

	pi.on("agent_settled", async (event: any, ctx: any) => {
		const state = getSessionState(store, sessionId(ctx));
		const active = activity(state);
		if (!active.enabled) {
			state.pendingCompact = false;
			state.openWork = false;
			return undefined;
		}
		if (event?.aborted === true) {
			// The person cancelled this run (Escape) or something else aborted it: never compact
			// into the cancelled run and never restart it. A later completed turn re-arms.
			state.pendingCompact = false;
			state.openWork = false;
			return undefined;
		}
		if (!state.pendingCompact || state.compacting || state.boundaryCompacting) return undefined;
		const policy = policyForContext(ctx);
		if (committedCompactions(branchEntries(ctx)).length !== state.compactionsAtArm) {
			// Something compacted the session since the threshold was crossed (OM boundary draft,
			// manual /compact, Pi's own path): no second compaction.
			state.pendingCompact = false;
			state.openWork = false;
			return undefined;
		}
		const tokens = contextTokens(ctx);
		if (tokens !== null && tokens < policy.thresholdTokens) {
			state.pendingCompact = false;
			state.openWork = false;
			return undefined;
		}
		const atMs = now();
		const last = state.lastCompactRequestMs;
		if (last !== null && atMs - last < policy.backoffSeconds[0] * 1000) return undefined;
		// Safe moment: Pi is idle (no active run, no compaction in flight) and nothing is queued,
		// so compact()'s abort() has no active work or manual compaction to cancel.
		if (!idleNow(ctx) || hasQueuedMessages(ctx)) return undefined;
		if (typeof ctx?.compact !== "function") return undefined;
		state.lastCompactRequestMs = atMs;
		state.compacting = true;
		const openWork = state.openWork;
		state.openWork = false;
		try {
			ctx.compact({
				onComplete: () => finishCompaction(ctx, state, false, openWork),
				onError: (error: unknown) => finishCompaction(ctx, state, true, openWork, error),
			});
		} catch (error) {
			finishCompaction(ctx, state, true, openWork, error);
		}
		return undefined;
	});

	pi.registerCommand(COMMAND_NAME, {
		description: "Opt-in compaction loop guard: on | off | status (per session)",
		handler: async (args: string, ctx: any) => {
			const state = getSessionState(store, sessionId(ctx));
			const policy = policyForContext(ctx);
			const arg = String(args ?? "").trim().toLowerCase();
			if (arg === "on" || arg === "off") {
				state.mode = arg;
				safeCall(() => ctx?.ui?.setStatus?.(STATUS_KEY, arg === "off" ? undefined : "armed"), undefined);
				safeCall(
					() =>
						ctx?.ui?.notify?.(
							arg === "off"
								? "context-loop-guard: off for this session — automatic compaction is not deferred"
								: "context-loop-guard: on for this session — futile identical compactions are deferred",
							"info",
						),
					undefined,
				);
				return;
			}
			const fut = futility(committedCompactions(branchEntries(ctx)), policy);
			const active = activity(state);
			safeCall(
				() =>
					ctx?.ui?.notify?.(
						`context-loop-guard: ${active.enabled ? "active" : "inactive"} (mode ${state.mode}, ` +
							`${ENV_FLAG}=${guardEnabled(env()) ? "1" : "0"}); max-context ${policy.thresholdTokens}; committed compactions ${fut.same}x identical ` +
							`summary ${fut.lastSummaryHash ?? "none"}, cooldown level ${fut.backoffLevel}` +
							`${fut.cooldownUntilMs === null ? "" : ` until ${new Date(fut.cooldownUntilMs).toISOString()}`}; ` +
							`allowed ${state.allowed}, deferred ${state.deferred}`,
						"info",
					),
				undefined,
			);
		},
	});
}
