#!/usr/bin/env node
/**
 * context-loop-replay — offline, deterministic replay simulator for a compaction guard policy.
 *
 * Radar Vol. 35 blip 29 (harness quality evaluation, Assess): a policy that is only described in
 * prose is not evaluated. This tool replays synthetic metadata through the policy and prints
 * what the policy did, so a rule about futile compaction loops can be compared before any live
 * hook exists.
 *
 * It is a SIMULATION on synthetic metadata only. It reads no Pi session, settings, project file,
 * memory, credential, or model; it opens no network socket and starts no listener. Every number
 * it prints is a policy-simulation count, NOT actual model quality, token use, or cost savings.
 *
 * What is simulated:
 *   - an unguarded replay of the recorded incident shape: four same-summary compactions in 37s
 *     at 43895, 42763, 40391, 40268 tokens;
 *   - the guard policy: per-session futility tracking, exponential backoff on repeated
 *     same-summary compactions with no meaningful progress, reset on meaningful progress,
 *     manual `/compact` bypass, emergency context-pressure bypass, session isolation, and
 *     bounded per-session history / bounded session store;
 *   - the same synthetic workload under the 120k, 40k and 32k compaction thresholds, and a
 *     simulated 5-year stream to show the state stays bounded.
 *
 * Policy decision (per session, synthetic):
 *   meaningful progress  -> resets backoff and last-summary tracking
 *   manual request       -> always allowed (manual-bypass), does not reset backoff
 *   repeated summary in backoff window -> blocked unless emergency context pressure
 *   emergency pressure   -> context >= contextWindowTokens - reserveTokens, always allowed
 *
 * Keep 120k as the default threshold; the 40k and 32k columns exist for comparison only.
 *
 * Usage:
 *   node bin/context-loop-replay.mjs [--scenario all|reproduce|compare|years5|thresholds]
 *                                     [--threshold 120|40|32] [--years N] [--json]
 *
 * Exit: 0 on a completed simulation, 2 on bad usage or invalid input.
 */

import { pathToFileURL } from "node:url";

export const SIMULATION_NOTICE =
	"Simulation of a compaction guard policy on synthetic metadata only; not actual model quality, token use, cost savings, or live Pi behavior.";

export const INCIDENT_SUMMARY_TEXT = "synthetic summary of 93895 characters (identical on every event)";

export const INCIDENT_EVENTS = Object.freeze([
	Object.freeze({ atSeconds: 0, tokens: 43895 }),
	Object.freeze({ atSeconds: 12, tokens: 42763 }),
	Object.freeze({ atSeconds: 25, tokens: 40391 }),
	Object.freeze({ atSeconds: 37, tokens: 40268 }),
]);

export const THRESHOLD_NAMES = Object.freeze(["120k", "40k", "32k"]);

export const DEFAULT_POLICY = Object.freeze({
	name: "120k",
	thresholdTokens: 120000,
	contextWindowTokens: 120000,
	reserveTokens: 16384,
	tailTokens: 6000,
	summaryTokens: 1500,
	backoffSeconds: Object.freeze([60, 300, 900, 3600, 21600]),
	maxHistory: 8,
	maxSessions: 64,
	maxStateBytes: 131072,
});

export const THRESHOLD_POLICIES = Object.freeze({
	"120k": Object.freeze({ ...DEFAULT_POLICY, name: "120k", thresholdTokens: 120000 }),
	"40k": Object.freeze({ ...DEFAULT_POLICY, name: "40k", thresholdTokens: 40000 }),
	"32k": Object.freeze({ ...DEFAULT_POLICY, name: "32k", thresholdTokens: 32000 }),
});

/** Deterministic FNV-1a 32-bit hash; synthetic summary identity, not cryptography. */
export function syntheticSummaryHash(text) {
	const input = String(text);
	let hash = 0x811c9dc5;
	for (let i = 0; i < input.length; i++) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return `sim-${hash.toString(16).padStart(8, "0")}`;
}

export const INCIDENT_SUMMARY_HASH = syntheticSummaryHash(INCIDENT_SUMMARY_TEXT);

export function emergencyTokens(policy) {
	return policy.contextWindowTokens - policy.reserveTokens;
}

function assertFiniteNumber(value, name) {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new TypeError(`${name} must be a finite number`);
	}
}

function assertNonNegativeInteger(value, name) {
	assertFiniteNumber(value, name);
	if (value < 0 || !Number.isInteger(value)) {
		throw new TypeError(`${name} must be a non-negative integer`);
	}
}

function normalizePolicy(policy) {
	if (!policy || typeof policy !== "object") throw new TypeError("policy must be an object");
	const merged = { ...DEFAULT_POLICY, ...policy };
	assertNonNegativeInteger(merged.thresholdTokens, "thresholdTokens");
	assertNonNegativeInteger(merged.contextWindowTokens, "contextWindowTokens");
	assertNonNegativeInteger(merged.reserveTokens, "reserveTokens");
	assertNonNegativeInteger(merged.tailTokens, "tailTokens");
	assertNonNegativeInteger(merged.summaryTokens, "summaryTokens");
	assertNonNegativeInteger(merged.maxHistory, "maxHistory");
	assertNonNegativeInteger(merged.maxSessions, "maxSessions");
	assertNonNegativeInteger(merged.maxStateBytes, "maxStateBytes");
	if (!Array.isArray(merged.backoffSeconds) || merged.backoffSeconds.length === 0) {
		throw new TypeError("backoffSeconds must be a non-empty array");
	}
	for (const [index, seconds] of merged.backoffSeconds.entries()) {
		assertNonNegativeInteger(seconds, `backoffSeconds[${index}]`);
		if (seconds === 0) throw new TypeError("backoffSeconds entries must be positive");
	}
	if (merged.maxHistory === 0) throw new TypeError("maxHistory must be positive");
	if (merged.maxSessions === 0) throw new TypeError("maxSessions must be positive");
	return merged;
}

function newSessionState(id) {
	return {
		id,
		backoffLevel: 0,
		nextAllowedAt: 0,
		lastSummaryHash: null,
		lastCompactionAt: null,
		history: [],
		compactions: 0,
		blocked: 0,
		manual: 0,
		emergency: 0,
		progressResets: 0,
	};
}

/**
 * Create a bounded session store. Sessions are held in Map insertion order and touched on
 * access, so exceeding maxSessions evicts the least recently used session (bounded memory).
 */
export function createStore(policyInput = DEFAULT_POLICY) {
	const policy = normalizePolicy(policyInput);
	return {
		policy,
		sessions: new Map(),
		evictions: 0,
		totalRequests: 0,
	};
}

export function getSession(store, sessionId) {
	const id = String(sessionId);
	if (store.sessions.has(id)) {
		const existing = store.sessions.get(id);
		store.sessions.delete(id);
		store.sessions.set(id, existing);
		return existing;
	}
	const state = newSessionState(id);
	store.sessions.set(id, state);
	while (store.sessions.size > store.policy.maxSessions) {
		const oldest = store.sessions.keys().next().value;
		store.sessions.delete(oldest);
		store.evictions++;
	}
	return state;
}

function pushHistory(store, state, entry) {
	state.history.push(entry);
	const limit = store.policy.maxHistory;
	if (state.history.length > limit) {
		state.history.splice(0, state.history.length - limit);
	}
}

function resetForProgress(state) {
	state.backoffLevel = 0;
	state.nextAllowedAt = 0;
	state.lastSummaryHash = null;
	state.progressResets++;
}

/** Record meaningful progress outside a compaction request; resets the futility backoff. */
export function observeProgress(store, sessionId, atSeconds) {
	assertFiniteNumber(atSeconds, "atSeconds");
	const state = getSession(store, sessionId);
	resetForProgress(state);
	return {
		sessionId: state.id,
		atSeconds,
		backoffLevel: state.backoffLevel,
		nextAllowedAt: state.nextAllowedAt,
	};
}

/**
 * Decide one compaction request. `request.summaryHash` is synthetic event metadata describing
 * the summary this compaction would write; a manual request bypasses the guard, and emergency
 * context pressure bypasses backoff so the context cannot silently overflow.
 */
export function decideCompaction(store, request) {
	if (!request || typeof request !== "object") throw new TypeError("request must be an object");
	const sessionId = String(request.sessionId ?? "");
	if (!sessionId) throw new TypeError("request.sessionId is required");
	assertFiniteNumber(request.atSeconds, "request.atSeconds");
	assertNonNegativeInteger(request.tokens, "request.tokens");
	if (typeof request.summaryHash !== "string" || request.summaryHash.length === 0) {
		throw new TypeError("request.summaryHash must be a non-empty string");
	}
	const policy = store.policy;
	const state = getSession(store, sessionId);
	store.totalRequests++;

	const at = request.atSeconds;
	const emergencyLimit = emergencyTokens(policy);
	const emergency = request.tokens >= emergencyLimit;

	if (request.meaningfulProgress === true) resetForProgress(state);

	if (request.manual === true) {
		state.manual++;
		state.compactions++;
		state.lastSummaryHash = request.summaryHash;
		state.lastCompactionAt = at;
		pushHistory(store, state, {
			at,
			decision: "allow",
			reason: "manual-bypass",
			tokens: request.tokens,
		});
		return {
			sessionId,
			decision: "allow",
			reason: "manual-bypass",
			backoffLevel: state.backoffLevel,
			nextAllowedAt: state.nextAllowedAt,
			emergency,
		};
	}

	const repeated =
		state.lastSummaryHash !== null &&
		state.lastSummaryHash === request.summaryHash &&
		request.meaningfulProgress !== true;
	const withinBackoff = at < state.nextAllowedAt;

	if (withinBackoff && repeated && !emergency) {
		state.blocked++;
		pushHistory(store, state, { at, decision: "block", reason: "backoff", tokens: request.tokens });
		return {
			sessionId,
			decision: "block",
			reason: "backoff",
			backoffLevel: state.backoffLevel,
			nextAllowedAt: state.nextAllowedAt,
			emergency,
		};
	}

	let reason = "allow";
	if (emergency && withinBackoff) {
		reason = "emergency";
		state.emergency++;
	} else if (request.meaningfulProgress === true) {
		reason = "progress-reset";
	}

	const progressReset = request.meaningfulProgress === true;
	state.lastSummaryHash = request.summaryHash;
	state.lastCompactionAt = at;
	state.compactions++;

	if (progressReset) {
		state.backoffLevel = 0;
		state.nextAllowedAt = 0;
	} else if (repeated) {
		const schedule = policy.backoffSeconds;
		state.backoffLevel = Math.min(state.backoffLevel + 1, schedule.length);
		state.nextAllowedAt = at + schedule[state.backoffLevel - 1];
	} else {
		// A fresh summary still starts a guard window, so a same-summary retry right after is caught.
		state.backoffLevel = 1;
		state.nextAllowedAt = at + policy.backoffSeconds[0];
	}

	pushHistory(store, state, { at, decision: "allow", reason, tokens: request.tokens });
	return {
		sessionId,
		decision: "allow",
		reason,
		backoffLevel: state.backoffLevel,
		nextAllowedAt: state.nextAllowedAt,
		emergency,
	};
}

function normalizeEvents(events) {
	if (!Array.isArray(events)) throw new TypeError("events must be an array");
	return events.map((event, index) => {
		if (!event || typeof event !== "object") throw new TypeError(`events[${index}] must be an object`);
		const atSeconds = event.atSeconds;
		const tokens = event.tokens;
		assertFiniteNumber(atSeconds, `events[${index}].atSeconds`);
		assertNonNegativeInteger(tokens, `events[${index}].tokens`);
		const summaryHash = String(event.summaryHash ?? INCIDENT_SUMMARY_HASH);
		return {
			sessionId: String(event.sessionId ?? "incident"),
			atSeconds,
			tokens,
			summaryHash,
			meaningfulProgress: event.meaningfulProgress === true,
			manual: event.manual === true,
		};
	});
}

/** Replay a synthetic event stream. `guard: false` produces the unguarded baseline. */
export function replayEvents(events, policyInput = DEFAULT_POLICY, options = {}) {
	const guard = options.guard !== false;
	const policy = normalizePolicy(policyInput);
	const normalized = normalizeEvents(events);
	const store = createStore(policy);
	const decisions = [];
	let unguardedCompactions = 0;
	const summaryHashes = new Set();

	for (const event of normalized) {
		summaryHashes.add(event.summaryHash);
		if (!guard) {
			unguardedCompactions++;
			decisions.push({
				sessionId: event.sessionId,
				atSeconds: event.atSeconds,
				tokens: event.tokens,
				decision: "allow",
				reason: "unguarded",
			});
			continue;
		}
		const result = decideCompaction(store, event);
		decisions.push({ atSeconds: event.atSeconds, tokens: event.tokens, ...result });
	}

	const first = normalized[0];
	const last = normalized[normalized.length - 1];
	const spanSeconds = first && last ? last.atSeconds - first.atSeconds : 0;
	const allowed = decisions.filter((d) => d.decision === "allow").length;
	const blocked = decisions.filter((d) => d.decision === "block").length;
	return {
		simulation: true,
		notice: SIMULATION_NOTICE,
		guard,
		thresholdTokens: policy.thresholdTokens,
		events: normalized.length,
		spanSeconds,
		compactions: guard ? allowed : unguardedCompactions,
		blocked,
		identicalSummaries: summaryHashes.size === 1,
		tokens: normalized.map((event) => event.tokens),
		decisions,
		stateBytes: Buffer.byteLength(JSON.stringify(snapshotStore(store))),
	};
}

/** Snapshot the bounded state without leaking anything but synthetic metadata. */
export function snapshotStore(store) {
	const sessions = {};
	for (const [id, state] of store.sessions) {
		sessions[id] = {
			id: state.id,
			backoffLevel: state.backoffLevel,
			nextAllowedAt: state.nextAllowedAt,
			lastSummaryHash: state.lastSummaryHash,
			lastCompactionAt: state.lastCompactionAt,
			history: state.history.map((entry) => ({ ...entry })),
			compactions: state.compactions,
			blocked: state.blocked,
			manual: state.manual,
			emergency: state.emergency,
			progressResets: state.progressResets,
		};
	}
	return {
		simulation: true,
		notice: SIMULATION_NOTICE,
		thresholdTokens: store.policy.thresholdTokens,
		totalRequests: store.totalRequests,
		evictions: store.evictions,
		sessions,
	};
}

export function incidentEvents(sessionId = "incident") {
	return INCIDENT_EVENTS.map((event) => ({
		sessionId,
		atSeconds: event.atSeconds,
		tokens: event.tokens,
		summaryHash: INCIDENT_SUMMARY_HASH,
		meaningfulProgress: false,
		manual: false,
	}));
}

/** Reproduce the four same-summary events in 37s, unguarded and guarded. */
export function reproduceIncident(policyInput = THRESHOLD_POLICIES["40k"]) {
	const events = incidentEvents();
	const baseline = replayEvents(events, policyInput, { guard: false });
	const guarded = replayEvents(events, policyInput, { guard: true });
	return {
		simulation: true,
		notice: SIMULATION_NOTICE,
		incident: {
			events: INCIDENT_EVENTS.length,
			spanSeconds: 37,
			tokens: INCIDENT_EVENTS.map((event) => event.tokens),
			summaryHash: INCIDENT_SUMMARY_HASH,
			summaryText: INCIDENT_SUMMARY_TEXT,
		},
		baseline: {
			compactions: baseline.compactions,
			blocked: baseline.blocked,
			identicalSummaries: baseline.identicalSummaries,
			spanSeconds: baseline.spanSeconds,
			tokens: baseline.tokens,
		},
		guarded: {
			thresholdTokens: guarded.thresholdTokens,
			compactions: guarded.compactions,
			blocked: guarded.blocked,
			decisions: guarded.decisions.map((d) => ({
				atSeconds: d.atSeconds,
				tokens: d.tokens,
				decision: d.decision,
				reason: d.reason,
				nextAllowedAt: d.nextAllowedAt,
			})),
		},
	};
}

/**
 * Deterministic synthetic workload: no randomness, no I/O. Context grows each 10-minute tick,
 * progress arrives every 12h, and a compaction request fires once context reaches the policy
 * threshold. Simulates policy behavior only — not task quality or real token cost.
 */
export function simulateWorkload(policyInput = DEFAULT_POLICY, options = {}) {
	const policy = normalizePolicy(policyInput);
	const days = options.days ?? 30;
	const tickSeconds = options.tickSeconds ?? 30;
	const progressEverySeconds = options.progressEverySeconds ?? 43200;
	assertNonNegativeInteger(days, "days");
	assertNonNegativeInteger(tickSeconds, "tickSeconds");
	assertNonNegativeInteger(progressEverySeconds, "progressEverySeconds");
	if (days === 0) throw new TypeError("days must be positive");
	if (tickSeconds === 0) throw new TypeError("tickSeconds must be positive");
	if (progressEverySeconds === 0) throw new TypeError("progressEverySeconds must be positive");
	const retainedTokens = policy.tailTokens + policy.summaryTokens;
	const store = createStore(policy);
	const sessionId = options.sessionId ?? "synthetic-main";
	const series = {
		compactions: 0,
		blocked: 0,
		emergency: 0,
		progressResets: 0,
		overflowTicks: 0,
		peakContextTokens: 0,
		finalContextTokens: 0,
	};
	let contextTokens = 4000;
	let progressEpoch = 0;
	let firstCompactionAt = null;

	for (let t = 0; t < days * 86400; t += tickSeconds) {
		const tick = t / tickSeconds;
		contextTokens += 30 + ((tick * 137) % 40);
		const progress = t > 0 && t % progressEverySeconds === 0;
		if (progress) {
			progressEpoch++;
			observeProgress(store, sessionId, t);
		}
		if (contextTokens > policy.contextWindowTokens) series.overflowTicks++;
		if (contextTokens > series.peakContextTokens) series.peakContextTokens = contextTokens;

		if (contextTokens >= policy.thresholdTokens) {
			const summaryHash = syntheticSummaryHash(`epoch-${progressEpoch}-synthetic-summary`);
			const result = decideCompaction(store, {
				sessionId,
				atSeconds: t,
				tokens: contextTokens,
				summaryHash,
				meaningfulProgress: progress,
				manual: false,
			});
			if (result.decision === "allow") {
				if (firstCompactionAt === null) firstCompactionAt = t;
				series.compactions++;
				if (result.reason === "emergency") series.emergency++;
				// A synthetic futile-loop window: compaction runs but does not shrink the context,
				// so the next ticks request the same summary again at the same threshold.
				const futileWindow = t % 21600 >= 21000;
				if (!futileWindow) contextTokens = retainedTokens;
			} else {
				series.blocked++;
			}
		}
	}

	const session = store.sessions.get(sessionId);
	series.progressResets = session ? session.progressResets : 0;
	series.finalContextTokens = contextTokens;
	series.firstCompactionAt = firstCompactionAt;
	series.stateBytes = Buffer.byteLength(JSON.stringify(snapshotStore(store)));
	return {
		simulation: true,
		notice: SIMULATION_NOTICE,
		thresholdName: policy.name,
		thresholdTokens: policy.thresholdTokens,
		days,
		...series,
	};
}

/** Compare the same synthetic workload under 120k, 40k and 32k thresholds. */
export function compareThresholds(options = {}) {
	const results = THRESHOLD_NAMES.map((name) =>
		simulateWorkload(THRESHOLD_POLICIES[name], options),
	);
	return {
		simulation: true,
		notice: SIMULATION_NOTICE,
		workload: {
			days: options.days ?? 30,
			tickSeconds: options.tickSeconds ?? 600,
			progressEverySeconds: options.progressEverySeconds ?? 43200,
		},
		results,
	};
}

/**
 * Simulated 5-year metadata stream over many sessions, to show per-session history and the
 * session store stay bounded regardless of elapsed simulated time.
 */
export function simulateYears(years = 5, policyInput = DEFAULT_POLICY) {
	assertNonNegativeInteger(years, "years");
	if (years === 0) throw new TypeError("years must be positive");
	const policy = normalizePolicy(policyInput);
	const store = createStore(policy);
	const stepSeconds = 6 * 3600;
	const totalSeconds = years * 365 * 24 * 3600;
	let tick = 0;
	let progressEpoch = 0;

	for (let t = 0; t < totalSeconds; t += stepSeconds) {
		tick++;
		// A small active set fills per-session history; occasional one-off sessions exercise LRU eviction.
		const sessionId =
			tick % 50 === 0 ? `synthetic-ephemeral-${tick}` : `synthetic-session-${tick % 8}`;
		const progress = tick % 16 === 0;
		if (progress) {
			progressEpoch++;
			observeProgress(store, sessionId, t);
		}
		const manual = tick % 97 === 0;
		const tokens = 40000 + ((tick * 211) % 1500);
		const summaryHash = syntheticSummaryHash(`year-${progressEpoch}-${manual ? "manual" : "auto"}`);
		decideCompaction(store, {
			sessionId,
			atSeconds: t,
			tokens,
			summaryHash,
			meaningfulProgress: progress,
			manual,
		});
		if (tokens >= emergencyTokens(policy) && tick % 11 === 0) {
			decideCompaction(store, {
				sessionId,
				atSeconds: t,
				tokens: emergencyTokens(policy) + 15000,
				summaryHash,
				meaningfulProgress: false,
				manual: false,
			});
		}
	}

	const snapshot = snapshotStore(store);
	const stateBytes = Buffer.byteLength(JSON.stringify(snapshot));
	let maxHistorySeen = 0;
	for (const session of store.sessions.values()) {
		if (session.history.length > maxHistorySeen) maxHistorySeen = session.history.length;
	}
	return {
		simulation: true,
		notice: SIMULATION_NOTICE,
		years,
		ticks: tick,
		requests: store.totalRequests,
		sessions: store.sessions.size,
		evictions: store.evictions,
		maxSessions: policy.maxSessions,
		maxHistory: policy.maxHistory,
		maxHistorySeen,
		stateBytes,
		maxStateBytes: policy.maxStateBytes,
		bounded:
			store.sessions.size <= policy.maxSessions &&
			maxHistorySeen <= policy.maxHistory &&
			stateBytes <= policy.maxStateBytes,
	};
}

function parseArgs(argv) {
	const opts = { scenario: "all", threshold: "120k", years: 5, json: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--json") opts.json = true;
		else if (arg === "--scenario") opts.scenario = argv[++i];
		else if (arg === "--threshold") {
			const raw = String(argv[++i] ?? "");
			opts.threshold = raw.endsWith("k") ? raw : `${raw}k`;
		}
		else if (arg === "--years") opts.years = Number(argv[++i]);
		else if (arg === "--help" || arg === "-h") opts.scenario = "help";
		else throw new Error(`unknown argument: ${arg}`);
	}
	if (!["all", "reproduce", "compare", "years5", "thresholds", "help"].includes(opts.scenario)) {
		throw new Error(`unknown scenario: ${opts.scenario}`);
	}
	if (!THRESHOLD_NAMES.includes(opts.threshold)) {
		throw new Error(`unknown threshold: ${opts.threshold}`);
	}
	if (!Number.isInteger(opts.years) || opts.years <= 0) {
		throw new Error("--years must be a positive integer");
	}
	return opts;
}

function renderText(result) {
	const lines = [`NOTICE: ${SIMULATION_NOTICE}`, "simulation=true"];
	if (result.reproduce) {
		const { baseline, guarded, incident } = result.reproduce;
		lines.push(
			`incident: ${incident.events} same-summary events in ${incident.spanSeconds}s at ${incident.tokens.join(",")}`,
		);
		lines.push(`unguarded: ${baseline.compactions} compactions`);
		lines.push(
			`guarded(${guarded.thresholdTokens}): ${guarded.compactions} allowed, ${guarded.blocked} blocked`,
		);
	}
	if (result.compare) {
		for (const row of result.compare.results) {
			lines.push(
				`threshold ${row.thresholdTokens} (${row.thresholdName}): ` +
					`allowed=${row.compactions} blocked=${row.blocked} emergency=${row.emergency} ` +
					`peak=${row.peakContextTokens} stateBytes=${row.stateBytes}`,
			);
		}
	}
	if (result.years5) {
		const y = result.years5;
		lines.push(
			`${y.years}y: ticks=${y.ticks} sessions=${y.sessions}/${y.maxSessions} ` +
				`history=${y.maxHistorySeen}/${y.maxHistory} stateBytes=${y.stateBytes}/${y.maxStateBytes} ` +
				`bounded=${y.bounded}`,
		);
	}
	return `${lines.join("\n")}\n`;
}

export function run(argv = []) {
	const opts = parseArgs(argv);
	if (opts.scenario === "help") {
		return { opts, result: null };
	}
	const result = { simulation: true, notice: SIMULATION_NOTICE };
	if (opts.scenario === "all" || opts.scenario === "reproduce") {
		result.reproduce = reproduceIncident(THRESHOLD_POLICIES[opts.threshold]);
	}
	if (opts.scenario === "all" || opts.scenario === "compare" || opts.scenario === "thresholds") {
		result.compare = compareThresholds();
	}
	if (opts.scenario === "all" || opts.scenario === "years5") {
		result.years5 = simulateYears(opts.years, DEFAULT_POLICY);
	}
	return { opts, result };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
	try {
		const { opts, result } = run(process.argv.slice(2));
		if (!result) {
			process.stdout.write(
				"usage: node bin/context-loop-replay.mjs [--scenario all|reproduce|compare|years5|thresholds] " +
					"[--threshold 120k|40k|32k] [--years N] [--json]\n",
			);
		} else if (opts.json) {
			process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
		} else {
			process.stdout.write(renderText(result));
		}
	} catch (error) {
		process.stderr.write(`context-loop-replay: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 2;
	}
}
