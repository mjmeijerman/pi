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
 */
import { createHash } from "node:crypto";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const ENV_FLAG = "PI_CONTEXT_LOOP_GUARD";
/** Max-context threshold written by bin/context-settings (via bin/pi-bare / bin/delegate). */
export const MAX_CONTEXT_ENV = "PI_CONTEXT_MAX_TOKENS";
export const COMMAND_NAME = "context-loop-guard";
export const CUSTOM_TYPE = "context-loop-guard";
export const STATUS_KEY = "context-loop-guard";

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

/** Opt-in: the guard is off unless this flag says otherwise (or the session is turned on). */
export function guardEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env[ENV_FLAG];
	return raw === "1" || raw === "true";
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
	const policy = options.policy ?? policyFromEnv(env());
	const now = () => (options.now ? options.now() : Date.now());
	const store = createSessionStore(policy);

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

	pi.on("session_before_compact", async (event: any, ctx: any) => {
		const state = getSessionState(store, sessionId(ctx));
		const active = activity(state);
		if (!active.enabled) return undefined;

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

	pi.on("turn_end", async (event: any, ctx: any) => {
		const entries: any[] = Array.isArray(event?.entries) ? event.entries : [];
		const drafts = entries.filter((entry) => entry && entry.type === "compaction");
		const state = getSessionState(store, sessionId(ctx));
		const active = activity(state);
		if (!active.enabled) return undefined;

		const tokens = contextTokens(ctx);
		const atMs = now();
		// The configured max-context threshold (PI_CONTEXT_MAX_TOKENS) is the compaction trigger:
		// once a completed turn leaves the context at or above it, ask Pi to compact. Pi runs the
		// registered compaction hook (OM supplies its summary) and normal compaction rules apply.
		// One request per backoff window, so a refused compaction cannot turn into a request storm.
		const completed = event?.outcome === undefined || event.outcome === "completed";
		if (drafts.length === 0 && completed && tokens !== null && tokens >= policy.thresholdTokens) {
			const last = state.lastCompactRequestMs;
			if (last === null || atMs - last >= policy.backoffSeconds[0] * 1000) {
				state.lastCompactRequestMs = atMs;
				safeCall(() => {
					if (typeof ctx?.compact === "function") ctx.compact({});
				}, undefined);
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

	pi.registerCommand(COMMAND_NAME, {
		description: "Opt-in compaction loop guard: on | off | status (per session)",
		handler: async (args: string, ctx: any) => {
			const state = getSessionState(store, sessionId(ctx));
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
