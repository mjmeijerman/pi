// Tests for bin/context-loop-replay.mjs — offline deterministic replay of the compaction guard
// policy on synthetic metadata.
//
// Radar Vol. 35 blip 29 (harness quality evaluation, Assess): a policy described only in prose
// has no verdict. These cases pin the incident reproduction (four same-summary compactions in
// 37s at 43895/42763/40391/40268), the guard's backoff, progress reset, manual bypass, emergency
// context pressure, session isolation, the 120k/40k/32k comparison, and bounded state over a
// simulated 5 years. Every assertion is simulation metadata, not actual quality or cost savings.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
	DEFAULT_POLICY,
	INCIDENT_EVENTS,
	INCIDENT_SUMMARY_HASH,
	SIMULATION_NOTICE,
	THRESHOLD_POLICIES,
	compareThresholds,
	createStore,
	decideCompaction,
	emergencyTokens,
	incidentEvents,
	observeProgress,
	replayEvents,
	reproduceIncident,
	simulateWorkload,
	simulateYears,
	snapshotStore,
	syntheticSummaryHash,
} from "../bin/context-loop-replay.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BIN = join(ROOT, "bin/context-loop-replay.mjs");

test("reproduces four same-summary events in 37s at the recorded token counts", () => {
	const reproduced = reproduceIncident(THRESHOLD_POLICIES["40k"]);
	assert.equal(reproduced.simulation, true);
	assert.equal(reproduced.notice, SIMULATION_NOTICE);
	assert.equal(reproduced.incident.events, 4);
	assert.equal(reproduced.incident.spanSeconds, 37);
	assert.deepEqual(reproduced.incident.tokens, [43895, 42763, 40391, 40268]);
	assert.deepEqual(
		INCIDENT_EVENTS.map((e) => e.tokens),
		[43895, 42763, 40391, 40268],
	);
	assert.equal(reproduced.baseline.compactions, 4);
	assert.equal(reproduced.baseline.blocked, 0);
	assert.equal(reproduced.baseline.identicalSummaries, true);
	assert.equal(reproduced.baseline.spanSeconds, 37);
	assert.equal(reproduced.guarded.compactions, 1);
	assert.equal(reproduced.guarded.blocked, 3);
	assert.deepEqual(
		reproduced.guarded.decisions.map((d) => d.decision),
		["allow", "block", "block", "block"],
	);
});

test("unguarded replay allows every event; guarded replay blocks repeats", () => {
	const events = incidentEvents();
	const unguarded = replayEvents(events, DEFAULT_POLICY, { guard: false });
	assert.equal(unguarded.compactions, 4);
	assert.equal(unguarded.blocked, 0);
	assert.equal(unguarded.identicalSummaries, true);
	const guarded = replayEvents(events, DEFAULT_POLICY, { guard: true });
	assert.equal(guarded.compactions, 1);
	assert.equal(guarded.blocked, 3);
	assert.equal(guarded.identicalSummaries, true);
});

test("backoff grows exponentially and a same-summary retry after expiry is allowed", () => {
	const store = createStore(DEFAULT_POLICY);
	const [s1, s2, s3, s4, s5] = DEFAULT_POLICY.backoffSeconds;
	const req = (atSeconds) => ({
		sessionId: "s",
		atSeconds,
		tokens: 43895,
		summaryHash: INCIDENT_SUMMARY_HASH,
	});
	const r1 = decideCompaction(store, req(0));
	assert.equal(r1.decision, "allow");
	assert.equal(r1.reason, "allow");
	assert.equal(r1.backoffLevel, 1);
	assert.equal(r1.nextAllowedAt, s1);

	const r2 = decideCompaction(store, req(30));
	assert.equal(r2.decision, "block");
	assert.equal(r2.reason, "backoff");
	assert.equal(r2.nextAllowedAt, s1);

	const r3 = decideCompaction(store, req(s1));
	assert.equal(r3.decision, "allow");
	assert.equal(r3.backoffLevel, 2);
	assert.equal(r3.nextAllowedAt, s1 + s2);

	const r4 = decideCompaction(store, req(s1 + 10));
	assert.equal(r4.decision, "block");

	const r5 = decideCompaction(store, req(s1 + s2));
	assert.equal(r5.decision, "allow");
	assert.equal(r5.backoffLevel, 3);
	assert.equal(r5.nextAllowedAt, s1 + s2 + s3);

	const session = store.sessions.get("s");
	assert.equal(session.blocked, 2);
	assert.equal(session.compactions, 3);
	assert.equal(session.history.length, 5);
	assert.equal(s4 > s3 && s5 > s4, true);
});

test("meaningful progress resets backoff and skips the repeat block", () => {
	const store = createStore(DEFAULT_POLICY);
	const base = { sessionId: "s", tokens: 43895, summaryHash: INCIDENT_SUMMARY_HASH };
	assert.equal(decideCompaction(store, { ...base, atSeconds: 0 }).decision, "allow");
	assert.equal(decideCompaction(store, { ...base, atSeconds: 10 }).decision, "block");

	const progressed = decideCompaction(store, { ...base, atSeconds: 20, meaningfulProgress: true });
	assert.equal(progressed.decision, "allow");
	assert.equal(progressed.reason, "progress-reset");
	assert.equal(progressed.backoffLevel, 0);
	assert.equal(progressed.nextAllowedAt, 0);
	assert.equal(store.sessions.get("s").progressResets, 1);

	// observeProgress resets an active backoff without a compaction request.
	assert.equal(decideCompaction(store, { ...base, atSeconds: 120 }).decision, "allow");
	assert.equal(decideCompaction(store, { ...base, atSeconds: 130 }).decision, "block");
	observeProgress(store, "s", 131);
	const state = store.sessions.get("s");
	assert.equal(state.backoffLevel, 0);
	assert.equal(state.nextAllowedAt, 0);
	assert.equal(state.progressResets, 2);
});

test("manual compaction bypasses the guard without clearing its backoff", () => {
	const store = createStore(DEFAULT_POLICY);
	const base = { sessionId: "s", tokens: 43895, summaryHash: INCIDENT_SUMMARY_HASH };
	assert.equal(decideCompaction(store, { ...base, atSeconds: 0 }).decision, "allow");
	assert.equal(decideCompaction(store, { ...base, atSeconds: 10 }).decision, "block");
	const manual = decideCompaction(store, { ...base, atSeconds: 15, manual: true });
	assert.equal(manual.decision, "allow");
	assert.equal(manual.reason, "manual-bypass");
	assert.equal(store.sessions.get("s").manual, 1);
	assert.equal(store.sessions.get("s").backoffLevel, 1);
	assert.equal(store.sessions.get("s").nextAllowedAt, 60);
	// An automatic retry still inside the original window remains blocked.
	assert.equal(decideCompaction(store, { ...base, atSeconds: 20 }).decision, "block");
});

test("emergency context pressure bypasses backoff; below the emergency line it does not", () => {
	const store = createStore(DEFAULT_POLICY);
	const base = { sessionId: "s", summaryHash: INCIDENT_SUMMARY_HASH };
	assert.equal(decideCompaction(store, { ...base, atSeconds: 0, tokens: 43895 }).decision, "allow");
	const limit = emergencyTokens(DEFAULT_POLICY);
	assert.equal(limit, 120000 - 16384);

	const below = decideCompaction(store, { ...base, atSeconds: 10, tokens: limit - 1 });
	assert.equal(below.decision, "block");
	assert.equal(below.emergency, false);

	const emergency = decideCompaction(store, { ...base, atSeconds: 20, tokens: limit });
	assert.equal(emergency.decision, "allow");
	assert.equal(emergency.reason, "emergency");
	assert.equal(emergency.emergency, true);
	assert.equal(store.sessions.get("s").emergency, 1);
});

test("sessions are isolated: one session's backoff does not block another", () => {
	const store = createStore(DEFAULT_POLICY);
	const base = { tokens: 43895, summaryHash: INCIDENT_SUMMARY_HASH };
	assert.equal(decideCompaction(store, { ...base, sessionId: "a", atSeconds: 0 }).decision, "allow");
	const aBlocked = decideCompaction(store, { ...base, sessionId: "a", atSeconds: 10 });
	assert.equal(aBlocked.decision, "block");

	const bAllowed = decideCompaction(store, { ...base, sessionId: "b", atSeconds: 10 });
	assert.equal(bAllowed.decision, "allow");
	assert.equal(bAllowed.reason, "allow");
	assert.equal(store.sessions.get("a").blocked, 1);
	assert.equal(store.sessions.get("b").blocked, 0);
	assert.equal(store.sessions.get("b").compactions, 1);
	assert.equal(store.sessions.size, 2);
});

test("state stays bounded over a simulated five years", () => {
	const oneYear = simulateYears(1, DEFAULT_POLICY);
	const fiveYears = simulateYears(5, DEFAULT_POLICY);
	for (const result of [oneYear, fiveYears]) {
		assert.equal(result.simulation, true);
		assert.equal(result.notice, SIMULATION_NOTICE);
		assert.equal(result.bounded, true);
		assert.ok(result.sessions <= result.maxSessions, `${result.sessions} <= ${result.maxSessions}`);
		assert.ok(result.maxHistorySeen <= result.maxHistory);
		assert.ok(result.stateBytes <= result.maxStateBytes);
		assert.ok(result.stateBytes > 0);
	}
	assert.equal(fiveYears.years, 5);
	assert.equal(fiveYears.ticks, 5 * 365 * 4);
	assert.ok(fiveYears.evictions > 0, "eviction exercised over 5 years");
	assert.equal(fiveYears.maxHistorySeen, DEFAULT_POLICY.maxHistory);
	assert.equal(fiveYears.sessions, DEFAULT_POLICY.maxSessions);
	assert.ok(fiveYears.stateBytes < DEFAULT_POLICY.maxStateBytes);
	// The bounded store does not scale with simulated years.
	assert.ok(fiveYears.stateBytes <= oneYear.stateBytes * 2);
});

test("compares the same synthetic workload across 120k, 40k and 32k", () => {
	const compared = compareThresholds();
	assert.equal(compared.simulation, true);
	assert.equal(compared.notice, SIMULATION_NOTICE);
	assert.deepEqual(
		compared.results.map((r) => [r.thresholdName, r.thresholdTokens]),
		[
			["120k", 120000],
			["40k", 40000],
			["32k", 32000],
		],
	);
	const [at120, at40, at32] = compared.results;
	for (const row of compared.results) {
		assert.equal(row.simulation, true);
		assert.equal(row.notice, SIMULATION_NOTICE);
		assert.equal(row.days, 30);
		assert.ok(row.compactions > 0);
		assert.ok(row.stateBytes <= DEFAULT_POLICY.maxStateBytes);
	}
	assert.ok(at120.compactions < at40.compactions, "120k compacts less often than 40k");
	assert.ok(at40.compactions < at32.compactions, "40k compacts less often than 32k");
	assert.ok(at32.blocked > 0, "guard blocks a futile loop at 32k");
	assert.ok(at32.blocked >= at40.blocked);
	assert.ok(at32.peakContextTokens < at40.peakContextTokens);
	assert.equal(DEFAULT_POLICY.thresholdTokens, 120000, "keep 120k as the default threshold");
});

test("the policy toggles are deterministic and input validation refuses bad metadata", () => {
	assert.equal(syntheticSummaryHash("x"), syntheticSummaryHash("x"));
	assert.notEqual(syntheticSummaryHash("x"), syntheticSummaryHash("y"));
	assert.match(syntheticSummaryHash("x"), /^sim-[0-9a-f]{8}$/);

	const events = incidentEvents();
	assert.deepEqual(
		replayEvents(events, DEFAULT_POLICY),
		replayEvents(events, DEFAULT_POLICY),
	);

	const store = createStore(DEFAULT_POLICY);
	assert.throws(
		() =>
			decideCompaction(store, {
				sessionId: "s",
				atSeconds: 0,
				tokens: -1,
				summaryHash: "h",
			}),
		/tokens/,
	);
	assert.throws(
		() => decideCompaction(store, { sessionId: "s", atSeconds: 0, tokens: 1, summaryHash: "" }),
		/summaryHash/,
	);
	assert.throws(() => simulateWorkload(DEFAULT_POLICY, { days: 0 }), /days/);
	const snapshot = snapshotStore(store);
	assert.equal(snapshot.simulation, true);
});

test("CLI prints simulation-labelled JSON and refuses bad usage", () => {
	const run = spawnSync(process.execPath, [BIN, "--json"], { encoding: "utf8" });
	assert.equal(run.status, 0, run.stderr);
	const parsed = JSON.parse(run.stdout);
	assert.equal(parsed.simulation, true);
	assert.ok(parsed.notice.startsWith("Simulation"));
	assert.equal(parsed.reproduce.baseline.compactions, 4);
	assert.equal(parsed.reproduce.guarded.compactions, 1);
	assert.equal(parsed.compare.results.length, 3);
	assert.equal(parsed.years5.bounded, true);

	const text = spawnSync(process.execPath, [BIN], { encoding: "utf8" });
	assert.equal(text.status, 0, text.stderr);
	assert.ok(text.stdout.includes("NOTICE: Simulation"));
	assert.ok(text.stdout.includes("43895,42763,40391,40268"));

	const bad = spawnSync(process.execPath, [BIN, "--scenario", "nope"], { encoding: "utf8" });
	assert.equal(bad.status, 2);
});
