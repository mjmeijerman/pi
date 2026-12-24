/**
 * context-loop-guard — opt-in compaction loop protection on supported Pi hooks.
 *
 * Paths this suite pins: agent/extensions/context-loop-guard.ts (the guard and its command) and
 * the policy constants it shares with bin/context-loop-replay.mjs (compared when the checkout has
 * bin/; mutation testing copies only agent/, so that one comparison is skipped there, never
 * guessed).
 *
 * Every case is a synthetic fixture: no real Pi session, no live settings, no memory tree, no
 * model call, no network. What is pinned:
 *   - opt-in: silent and never cancelling unless PI_CONTEXT_LOOP_GUARD=1 or `/context-loop-guard on`;
 *   - the installed OM trigger order: OM's `turn_end` handler returns a `compaction` draft, this
 *     guard's `turn_end` handler runs after it, sees the draft in event.entries, and removes only
 *     the futile draft while keeping the rest of the proposal — four identical summaries at
 *     0/12/25/37 s commit once and defer three times;
 *   - Pi's own `session_before_compact` path: two identical committed summaries prove the loop,
 *     `{ cancel: true }` inside the cooldown, manual `/compact`, `reason: "overflow"`, `willRetry`,
 *     emergency pressure (`contextWindow - reserveTokens`) and unknown pressure all allowed;
 *   - recovery (cooldown expiry allows one attempt), bounded backoff growth and its cap, meaningful
 *     progress (a different summary) resetting the level;
 *   - per-session disable and session isolation, bounded store (64 sessions, 8 history rows,
 *     128 KiB), the visible reason line and the status command.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, test } from "node:test";

import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";
import contextLoopGuard, {
	COMMAND_NAME,
	CUSTOM_TYPE,
	ENV_FLAG,
	POLICY,
	STATUS_KEY,
	committedCompactions,
	createSessionStore,
	decideCompactionGuard,
	describeDefer,
	futility,
	getSessionState,
	guardEnabled,
	policyFromEnv,
	recordDecision,
	storeStateBytes,
	summaryHash,
} from "../context-loop-guard.ts";

const INCIDENT_SUMMARY = `synthetic identical summary of ${"x".repeat(4096)}`;
const OTHER_SUMMARY = "synthetic different summary after meaningful progress";
const INCIDENT_HASH = summaryHash(INCIDENT_SUMMARY);
const OTHER_HASH = summaryHash(OTHER_SUMMARY);
const WINDOW = 120000;

interface Harness {
	fake: ReturnType<typeof createFakePi>;
	ctx: any;
	notices: { message: string; level: string }[];
	statuses: Map<string, string | undefined>;
	appended: any[];
	branch: any[];
	tick: number;
	setNow(ms: number): void;
	commit(summary: string, tokensBefore: number, atMs?: number): void;
	setTokens(tokens: number | null): void;
}

function mount(options: { env?: NodeJS.ProcessEnv; sessionId?: string; now?: number; contextWindow?: number | null } = {}): Harness {
	const appended: any[] = [];
	const fake = createFakePi({
		appendEntry: (customType: string, data: any) => {
			appended.push({ customType, data });
		},
	});
	const session: Harness = {
		fake,
		ctx: null,
		notices: [],
		statuses: new Map(),
		appended,
		branch: [],
		tick: options.now ?? 0,
		setNow(ms: number) {
			session.tick = ms;
		},
		commit(summary: string, tokensBefore: number, atMs?: number) {
			session.branch.push({
				type: "compaction",
				id: `c${session.branch.length + 1}`,
				parentId: null,
				timestamp: new Date(atMs ?? session.tick).toISOString(),
				summary,
				firstKeptEntryId: "e9",
				tokensBefore,
			});
		},
		setTokens(tokens: number | null) {
			session.ctx.getContextUsage = () => (tokens === null ? undefined : { tokens });
		},
	};
	let tokens: number | null = 43895;
	const made = createFakeCtx({ mode: "tui", hasUI: true });
	const ctx = made.ctx;
	ctx.sessionManager = {
		getSessionId: () => options.sessionId ?? "session-1",
		getBranch: () => session.branch,
		getEntries: () => session.branch,
	};
	ctx.model = options.contextWindow === null ? {} : { contextWindow: options.contextWindow ?? WINDOW };
	ctx.getContextUsage = () => (tokens === null ? undefined : { tokens });
	session.ctx = ctx;
	session.notices = made.notices;
	session.statuses = made.statuses;
	contextLoopGuard(fake.pi, {
		env: options.env ?? { [ENV_FLAG]: "1" },
		now: () => session.tick,
	});
	return session;
}

/** The installed OM handler, as compaction-trigger.ts returns it on `turn_end`. */
function omTurnEnd(entries: any[], summary: string): any[] {
	return [
		...entries,
		{
			type: "compaction",
			summary,
			firstKeptEntryId: "e9",
			details: { readFiles: [], modifiedFiles: [], source: "om-fixture" },
		},
	];
}

/** Commit a boundary draft the way pi's `_commitBoundaryDrafts` does: no `session_compact` event. */
function commitDraft(h: Harness, draft: any, tokensBefore: number, atMs: number) {
	h.setNow(atMs);
	h.branch.push({
		type: "compaction",
		id: `c${h.branch.length + 1}`,
		parentId: null,
		timestamp: new Date(atMs).toISOString(),
		summary: draft.summary,
		firstKeptEntryId: draft.firstKeptEntryId,
		tokensBefore,
	});
}

async function turnEnd(h: Harness, summary: string, tokensBefore = 43895) {
	h.setTokens(tokensBefore);
	const event = { entries: omTurnEnd([], summary), continue: false, outcome: "completed" };
	const results = await h.fake.emit("turn_end", event, h.ctx);
	return results[0];
}

function beforeCompact(h: Harness, overrides: Record<string, any> = {}) {
	const event = {
		type: "session_before_compact",
		preparation: {
			firstKeptEntryId: "e9",
			messagesToSummarize: [],
			turnPrefixMessages: [],
			isSplitTurn: false,
			tokensBefore: 43895,
			settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
		},
		branchEntries: h.branch,
		reason: "threshold",
		willRetry: false,
		...overrides,
	};
	return h.fake.emit("session_before_compact", event, h.ctx);
}

describe("context-loop-guard: opt-in and gating", () => {
	test("turn_end requests compaction at the max-context threshold, once per cooldown", async () => {
		const h = mount({ env: { [ENV_FLAG]: "1", PI_CONTEXT_MAX_TOKENS: "40000" } });
		let calls = 0;
		h.ctx.compact = () => { calls += 1; };
		h.setTokens(43895);
		const empty = { entries: [], continue: false, outcome: "completed" };
		await h.fake.emit("turn_end", empty, h.ctx);
		assert.equal(calls, 1);
		h.setNow(1000);
		await h.fake.emit("turn_end", empty, h.ctx);
		assert.equal(calls, 1);
		h.setNow(59999);
		await h.fake.emit("turn_end", empty, h.ctx);
		assert.equal(calls, 1);
		h.setNow(60000);
		await h.fake.emit("turn_end", empty, h.ctx);
		assert.equal(calls, 2);
		// Exactly at the threshold triggers; an errored turn and a missing outcome are handled.
		const hb = mount({ env: { [ENV_FLAG]: "1", PI_CONTEXT_MAX_TOKENS: "40000" } });
		let callsB = 0;
		hb.ctx.compact = () => { callsB += 1; };
		hb.setTokens(40000);
		await hb.fake.emit("turn_end", { entries: [], continue: false, outcome: "completed" }, hb.ctx);
		assert.equal(callsB, 1);
		const hc = mount({ env: { [ENV_FLAG]: "1", PI_CONTEXT_MAX_TOKENS: "40000" } });
		let callsC = 0;
		hc.ctx.compact = () => { callsC += 1; };
		hc.setTokens(43895);
		await hc.fake.emit("turn_end", { entries: [], continue: false, outcome: "error" }, hc.ctx);
		assert.equal(callsC, 0);
		await hc.fake.emit("turn_end", { entries: [], continue: false }, hc.ctx);
		assert.equal(callsC, 1);
		const hd = mount({ env: { [ENV_FLAG]: "1", PI_CONTEXT_MAX_TOKENS: "40000" } });
		hd.setTokens(43895);
		delete hd.ctx.compact;
		await hd.fake.emit("turn_end", { entries: [], continue: false, outcome: "completed" }, hd.ctx);
		// Below the configured threshold (43895 < 120000 default) nothing is requested.
		const h2 = mount();
		let calls2 = 0;
		h2.ctx.compact = () => { calls2 += 1; };
		h2.setTokens(43895);
		await h2.fake.emit("turn_end", empty, h2.ctx);
		assert.equal(calls2, 0);
		// A turn with a compaction draft already proposed is not asked to compact again.
		const h3 = mount({ env: { [ENV_FLAG]: "1", PI_CONTEXT_MAX_TOKENS: "40000" } });
		let calls3 = 0;
		h3.ctx.compact = () => { calls3 += 1; };
		await turnEnd(h3, OTHER_SUMMARY, 43895);
		assert.equal(calls3, 0);
	});

	test("policyFromEnv reads PI_CONTEXT_MAX_TOKENS, invalid or absent keeps 120k", () => {
		assert.equal(policyFromEnv({}), POLICY);
		assert.equal(policyFromEnv({ PI_CONTEXT_MAX_TOKENS: "40000" }).thresholdTokens, 40000);
		assert.equal(policyFromEnv({ PI_CONTEXT_MAX_TOKENS: "120000" }).thresholdTokens, 120000);
		assert.equal(policyFromEnv({ PI_CONTEXT_MAX_TOKENS: "abc" }), POLICY);
		assert.equal(policyFromEnv({ PI_CONTEXT_MAX_TOKENS: "" }), POLICY);
		assert.equal(policyFromEnv({ PI_CONTEXT_MAX_TOKENS: "0" }), POLICY);
		assert.equal(policyFromEnv({ PI_CONTEXT_MAX_TOKENS: "999" }), POLICY);
		assert.equal(policyFromEnv({ PI_CONTEXT_MAX_TOKENS: "40000.5" }), POLICY);
		assert.equal(policyFromEnv({ PI_CONTEXT_MAX_TOKENS: "-40000" }), POLICY);
		assert.equal(policyFromEnv({ PI_CONTEXT_MAX_TOKENS: "1000" }).thresholdTokens, 1000);
		assert.equal(policyFromEnv({}, { ...POLICY, thresholdTokens: 5000 }).thresholdTokens, 5000);
		assert.equal(POLICY.thresholdTokens, 120000);
	});

	test("off by default: nothing cancels and nothing is announced without the env flag", async () => {
		const h = mount({ env: {} });
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.commit(INCIDENT_SUMMARY, 42763, 12000);
		h.setNow(25000);
		assert.equal(await turnEnd(h, INCIDENT_SUMMARY), undefined);
		assert.deepEqual(await beforeCompact(h), [undefined]);
		assert.equal(h.notices.length, 0);
		assert.equal(guardEnabled({}), false);
		assert.equal(guardEnabled({ [ENV_FLAG]: "1" }), true);
		assert.equal(guardEnabled({ [ENV_FLAG]: "true" }), true);
		assert.equal(guardEnabled({ [ENV_FLAG]: "" }), false);
		assert.equal(guardEnabled({ [ENV_FLAG]: "0" }), false);
		assert.equal(guardEnabled({ [ENV_FLAG]: "yes" }), false);
	});

	test("summaryHash is a short stable hex identity, and malformed branch entries are skipped", () => {
		assert.match(summaryHash("anything"), /^[0-9a-f]{12}$/);
		assert.equal(summaryHash("a"), summaryHash("a"));
		assert.notEqual(summaryHash("a"), summaryHash("b"));
		assert.deepEqual(committedCompactions(null), []);
		assert.deepEqual(committedCompactions("not-an-array"), []);
		assert.deepEqual(committedCompactions({}), []);
		const parsed = committedCompactions([
			null,
			{ type: "message", summary: "ignored" },
			{ type: "compaction", summary: 42 },
			{ type: "compaction" },
			{ type: "compaction", summary: "s1", timestamp: "not a date", tokensBefore: "big" },
			{ type: "compaction", id: "c2", summary: "s2", timestamp: "2026-01-01T00:00:10.000Z", tokensBefore: 40391 },
		]);
		assert.equal(parsed.length, 2);
		assert.equal(parsed[0].id, "");
		assert.equal(parsed[0].atMs, null);
		assert.equal(parsed[0].tokensBefore, null);
		assert.equal(parsed[1].id, "c2");
		assert.equal(parsed[1].tokensBefore, 40391);
		assert.equal(parsed[1].atMs, Date.parse("2026-01-01T00:00:10.000Z"));
	});

	test("the command turns the guard on and off for one session", async () => {
		const h = mount({ env: {} });
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.setNow(12000);
		const command = h.fake.commands.get(COMMAND_NAME);
		assert.ok(command, "the command is registered");

		await command.handler("on", h.ctx);
		const armed = await turnEnd(h, INCIDENT_SUMMARY);
		assert.equal(armed.entries.filter((e: any) => e.type === "compaction").length, 0);
		assert.equal(armed.entries.some((e: any) => e.type === "custom" && e.customType === CUSTOM_TYPE), true);

		await command.handler("off", h.ctx);
		assert.equal(await turnEnd(h, INCIDENT_SUMMARY), undefined);
		assert.deepEqual(await beforeCompact(h), [undefined]);

		await command.handler("status", h.ctx);
		const status = h.notices.at(-1);
		assert.equal(status?.level, "info");
		assert.match(status?.message ?? "", /^context-loop-guard: inactive \(mode off, PI_CONTEXT_LOOP_GUARD=0\)/);
		assert.match(
			status?.message ?? "",
			/committed compactions 1x identical summary [0-9a-f]{12}, cooldown level 1 until 1970-01-01T00:01:00.000Z; allowed 0, deferred 1$/,
		);
	});

	test("the status command on a fresh session says none and names no cooldown end", async () => {
		const h = mount({ env: {} });
		await h.fake.commands.get(COMMAND_NAME).handler("", h.ctx);
		const status = h.notices.at(-1)?.message ?? "";
		assert.match(status, /inactive \(mode env, PI_CONTEXT_LOOP_GUARD=0\)/);
		assert.match(status, /committed compactions 0x identical summary none, cooldown level 0; allowed 0, deferred 0$/);
		assert.equal(status.includes(" until "), false);
	});

	test("the status command names the committed proof and the cooldown end when there is one", async () => {
		const h = mount();
		const command = h.fake.commands.get(COMMAND_NAME);
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.commit(INCIDENT_SUMMARY, 42763, 12000);
		h.setNow(25000);
		await turnEnd(h, INCIDENT_SUMMARY);
		await command.handler("status", h.ctx);
		const status = h.notices.at(-1);
		assert.equal(status?.level, "info");
		assert.match(status?.message ?? "", /^context-loop-guard: active \(mode env, PI_CONTEXT_LOOP_GUARD=1\)/);
		assert.match(status?.message ?? "", /committed compactions 2x identical summary [0-9a-f]{12}, cooldown level 2 until 1970-01-01T00:0/);
		assert.match(status?.message ?? "", /allowed 0, deferred 1$/);
	});
});

describe("context-loop-guard: four identical summaries in 37 seconds (OM turn_end order)", () => {
	test("the installed ordering allows the first and defers the three repeats", async () => {
		const h = mount();
		const events = [0, 12000, 25000, 37000];
		let committed = 0;
		let deferred = 0;
		for (const atMs of events) {
			h.setNow(atMs);
			// OM's handler ran first and appended its draft to event.entries; this guard's handler
			// returns undefined when it allows, so the draft is still there for pi to commit.
			const result = await turnEnd(h, INCIDENT_SUMMARY, atMs === 0 ? 43895 : 42763 - (atMs % 2));
			const entries = result?.entries ?? omTurnEnd([], INCIDENT_SUMMARY);
			const drafts = entries.filter((e: any) => e.type === "compaction");
			if (drafts.length > 0) {
				commitDraft(h, drafts[0], 40000, atMs);
				committed++;
			} else {
				deferred++;
			}
		}
		assert.equal(committed, 1);
		assert.equal(deferred, 3);

		const compactions = committedCompactions(h.branch);
		assert.equal(compactions.length, 1);
		assert.equal(compactions[0].summaryHash, INCIDENT_HASH);

		// Visible reason, once for the window, naming the hash and the escape hatches.
		assert.equal(h.notices.length, 1);
		assert.equal(h.notices[0].level, "warning");
		assert.match(h.notices[0].message, /context-loop-guard: deferred automatic compaction/);
		assert.match(h.notices[0].message, new RegExp(INCIDENT_HASH));
		assert.match(h.notices[0].message, /60s cooldown/);
		assert.match(h.notices[0].message, /\/context-loop-guard off/);
		assert.match(h.statuses.get("context-loop-guard") ?? "", /deferred 3/);

		// The deferral is recorded as a durable custom entry, and the rest of the proposal is kept.
		const custom = (await turnEnd(h, INCIDENT_SUMMARY, 43895)).entries.at(-1);
		assert.equal(custom.type, "custom");
		assert.equal(custom.customType, CUSTOM_TYPE);
		assert.equal(custom.data.reason, "backoff");
		assert.deepEqual(custom.data.summaryHashes, [INCIDENT_HASH]);
	});

	test("the deferred draft leaves the other boundary entries untouched", async () => {
		const h = mount();
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.setNow(12000);
		h.setTokens(43895);
		const keep = [
			{ type: "custom", customType: "other", data: { keep: true } },
			{ type: "compaction", summary: INCIDENT_SUMMARY, firstKeptEntryId: "e9" },
		];
		const [result] = await h.fake.emit("turn_end", { entries: keep, continue: true, outcome: "completed" }, h.ctx);
		assert.equal(result.entries.filter((e: any) => e.type === "compaction").length, 0);
		assert.equal(result.entries[0].customType, "other");
		assert.equal("continue" in result, false, "only entries were replaced");
	});

	test("a fresh summary at the same moment is progress, not a repeat", async () => {
		const h = mount();
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.setNow(12000);
		const result = await turnEnd(h, OTHER_SUMMARY);
		assert.equal(result, undefined, "a different summary is allowed through untouched");
		assert.equal(h.notices.length, 0);
	});
});

describe("context-loop-guard: recovery, bounded cooldown and progress", () => {
	test("cooldown expiry allows one attempt, and the next repeat raises the window", async () => {
		const h = mount();
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		// inside the first 60s window: deferred
		h.setNow(37000);
		assert.equal((await turnEnd(h, INCIDENT_SUMMARY)).entries.filter((e: any) => e.type === "compaction").length, 0);
		// after it: recovered, allowed
		h.setNow(60001);
		const allow = await turnEnd(h, INCIDENT_SUMMARY);
		assert.equal(allow, undefined);
		commitDraft(h, { summary: INCIDENT_SUMMARY, firstKeptEntryId: "e9" }, 42763, 60001);
		// same = 2 -> level 2 -> 300s from the last commit -> deferred again at 200s
		h.setNow(260001);
		assert.equal((await turnEnd(h, INCIDENT_SUMMARY)).entries.filter((e: any) => e.type === "compaction").length, 0);
		// level 2 window ends at 360001
		h.setNow(360002);
		assert.equal(await turnEnd(h, INCIDENT_SUMMARY), undefined);
	});

	test("the backoff is bounded by the replay schedule and capped", () => {
		const branch: any[] = [];
		for (let i = 0; i < 12; i++) {
			branch.push({
				type: "compaction",
				id: `c${i}`,
				timestamp: new Date(i * 1000).toISOString(),
				summary: INCIDENT_SUMMARY,
				tokensBefore: 40000,
			});
		}
		const fut = futility(committedCompactions(branch), POLICY);
		assert.equal(fut.same, 12);
		assert.equal(fut.provenRepeat, true);
		assert.equal(fut.backoffLevel, POLICY.backoffSeconds.length);
		assert.equal(fut.cooldownSeconds, 21600);
		assert.equal(fut.cooldownUntilMs, 11000 + 21600 * 1000);
	});

	test("meaningful progress (a different committed summary) resets the level", async () => {
		const h = mount();
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.commit(INCIDENT_SUMMARY, 42763, 12000);
		h.setNow(25000);
		assert.deepEqual(await beforeCompact(h), [{ cancel: true }]);
		// A different summary committed resets the trailing run to one.
		h.commit(OTHER_SUMMARY, 40391, 30000);
		h.setNow(31000);
		assert.deepEqual(await beforeCompact(h), [undefined]);
		const fut = futility(committedCompactions(h.branch), POLICY);
		assert.equal(fut.same, 1);
		assert.equal(fut.backoffLevel, 1);
		assert.equal(fut.provenRepeat, false);
	});
});

describe("context-loop-guard: Pi's own session_before_compact path and overflow safety", () => {
	test("two identical committed summaries prove the loop and cancel inside the cooldown", async () => {
		const h = mount();
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.commit(INCIDENT_SUMMARY, 42763, 12000);
		h.setNow(25000);
		assert.deepEqual(await beforeCompact(h), [{ cancel: true }]);
		assert.equal(h.notices.length, 1);
		assert.match(h.notices[0].message, /deferred automatic compaction/);
		assert.equal(h.appended.length, 1);
		assert.equal(h.appended[0].customType, CUSTOM_TYPE);
		assert.equal(h.appended[0].data.reason, "backoff");
		assert.equal(h.appended[0].data.summaryHash, INCIDENT_HASH);
	});

	test("a single committed compaction is not proof, so Pi's path is never blocked on a guess", async () => {
		const h = mount();
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.setNow(12000);
		assert.deepEqual(await beforeCompact(h), [undefined]);
	});

	test("manual /compact is always allowed and does not reset the proven loop", async () => {
		const h = mount();
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.commit(INCIDENT_SUMMARY, 42763, 12000);
		h.setNow(25000);
		const manual = await beforeCompact(h, { reason: "manual" });
		assert.deepEqual(manual, [undefined]);
		assert.equal(futility(committedCompactions(h.branch), POLICY).provenRepeat, true);
		// The loop is still proven for the next automatic attempt.
		assert.deepEqual(await beforeCompact(h), [{ cancel: true }]);
	});

	test("overflow recovery and willRetry are always allowed, even under a proven loop", async () => {
		const h = mount();
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.commit(INCIDENT_SUMMARY, 42763, 12000);
		h.setNow(25000);
		assert.deepEqual(await beforeCompact(h, { reason: "overflow" }), [undefined]);
		assert.deepEqual(await beforeCompact(h, { willRetry: true }), [undefined]);
	});

	test("emergency pressure (contextWindow - reserveTokens) is allowed; below the line it cancels", async () => {
		const h = mount();
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.commit(INCIDENT_SUMMARY, 42763, 12000);
		h.setNow(25000);
		// 120000 - 16384 = 103616
		const atLine = { preparation: { tokensBefore: 103616, settings: { reserveTokens: 16384 } } };
		assert.deepEqual(await beforeCompact(h, atLine), [undefined]);
		const belowLine = { preparation: { tokensBefore: 103615, settings: { reserveTokens: 16384 } } };
		assert.deepEqual(await beforeCompact(h, belowLine), [{ cancel: true }]);
		// A model-configured reserve moves the line with it.
		const biggerReserve = { preparation: { tokensBefore: 90000, settings: { reserveTokens: 32768 } } };
		assert.deepEqual(await beforeCompact(h, biggerReserve), [undefined]);
	});

	test("unknown context pressure fails open", async () => {
		const h = mount({ contextWindow: null });
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.commit(INCIDENT_SUMMARY, 42763, 12000);
		h.setNow(25000);
		assert.deepEqual(await beforeCompact(h), [undefined]);
		const noWindow = mount();
		noWindow.commit(INCIDENT_SUMMARY, 43895, 0);
		noWindow.commit(INCIDENT_SUMMARY, 42763, 12000);
		noWindow.setNow(25000);
		noWindow.setTokens(null);
		noWindow.ctx.model = {};
		assert.deepEqual(await beforeCompact(noWindow), [undefined]);
	});

	test("a turn_end draft at emergency pressure is not deferred", async () => {
		const h = mount();
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.setNow(12000);
		const result = await turnEnd(h, INCIDENT_SUMMARY, 103616);
		assert.equal(result, undefined);
	});
});

describe("context-loop-guard: session isolation and bounded state", () => {
	test("one session's proven loop never blocks another session", async () => {
		const a = mount({ sessionId: "session-a" });
		a.commit(INCIDENT_SUMMARY, 43895, 0);
		a.commit(INCIDENT_SUMMARY, 42763, 12000);
		a.setNow(25000);
		assert.deepEqual(await beforeCompact(a), [{ cancel: true }]);

		const b = mount({ sessionId: "session-b" });
		b.setNow(25000);
		assert.deepEqual(await beforeCompact(b), [undefined]);
		assert.equal(await turnEnd(b, INCIDENT_SUMMARY), undefined);
	});

	test("the store is bounded: 64 sessions by LRU, 8 history rows, under 128 KiB", () => {
		const store = createSessionStore(POLICY);
		for (let i = 0; i < 200; i++) {
			const state = getSessionState(store, `session-${i}`);
			for (let row = 0; row < 20; row++) {
				recordDecision(store, state, {
					atMs: row,
					origin: "turn_end",
					decision: row % 2 === 0 ? "allow" : "defer",
					reason: "backoff",
					summaryHash: INCIDENT_HASH,
					backoffLevel: 1,
				});
			}
		}
		assert.equal(store.sessions.size, POLICY.maxSessions);
		assert.equal(store.evictions, 200 - POLICY.maxSessions);
		for (const state of store.sessions.values()) assert.equal(state.history.length, POLICY.maxHistory);
		assert.equal(store.sessions.has("session-0"), false);
		assert.equal(store.sessions.has("session-199"), true);
		assert.ok(storeStateBytes(store) <= POLICY.maxStateBytes, `state bytes ${storeStateBytes(store)}`);
		// Touching an old session keeps it alive (LRU, not FIFO).
		const lru = createSessionStore(POLICY);
		for (let i = 0; i < POLICY.maxSessions; i++) getSessionState(lru, `s-${i}`);
		getSessionState(lru, "s-0");
		getSessionState(lru, "s-new");
		assert.equal(lru.sessions.has("s-0"), true);
		assert.equal(lru.sessions.has("s-1"), false);
	});
});

describe("context-loop-guard: the pure decision table and the visible reason", () => {
	test("decideCompactionGuard names every allow reason without ever guessing a defer", () => {
		const committed = [
			{ id: "c1", summaryHash: INCIDENT_HASH, tokensBefore: 43895, atMs: 0 },
			{ id: "c2", summaryHash: INCIDENT_HASH, tokensBefore: 42763, atMs: 12000 },
		];
		const base = {
			enabled: true,
			offReason: "opt-in-off" as const,
			manual: false,
			overflow: false,
			tokens: 43895,
			contextWindowTokens: WINDOW,
			reserveTokens: 16384,
			nowMs: 25000,
		};
		assert.equal(decideCompactionGuard(base, committed).reason, "backoff");
		assert.equal(decideCompactionGuard(base, committed).decision, "defer");
		assert.equal(decideCompactionGuard({ ...base, enabled: false }, committed).reason, "opt-in-off");
		assert.equal(decideCompactionGuard({ ...base, enabled: false, offReason: "session-off" }, committed).reason, "session-off");
		assert.equal(decideCompactionGuard({ ...base, manual: true }, committed).reason, "manual-bypass");
		assert.equal(decideCompactionGuard({ ...base, overflow: true }, committed).reason, "overflow-recovery");
		assert.equal(decideCompactionGuard({ ...base, tokens: 103616 }, committed).reason, "emergency-pressure");
		assert.equal(decideCompactionGuard({ ...base, tokens: null }, committed).reason, "unknown-pressure");
		assert.equal(decideCompactionGuard({ ...base, tokens: Number.NaN }, committed).reason, "unknown-pressure");
		assert.equal(decideCompactionGuard({ ...base, tokens: undefined as any }, committed).reason, "unknown-pressure");
		assert.equal(decideCompactionGuard({ ...base, contextWindowTokens: 0 }, committed).reason, "unknown-pressure");
		assert.equal(decideCompactionGuard({ ...base, contextWindowTokens: Number.NaN }, committed).reason, "unknown-pressure");
		assert.equal(decideCompactionGuard({ ...base, contextWindowTokens: null }, committed).reason, "unknown-pressure");
		assert.equal(decideCompactionGuard({ ...base, nowMs: 400000 }, committed).reason, "cooldown-expired");
		assert.equal(decideCompactionGuard({ ...base, draftSummaryHash: OTHER_HASH }, committed).reason, "progress-reset");
		assert.equal(decideCompactionGuard(base, []).reason, "fresh");
		assert.equal(decideCompactionGuard(base, committed.slice(0, 1)).reason, "fresh");
		// A boundary draft is proven a repeat only when its own summary equals the committed one.
		assert.equal(decideCompactionGuard({ ...base, draftSummaryHash: INCIDENT_HASH }, committed).decision, "defer");
		assert.equal(decideCompactionGuard({ ...base, draftSummaryHash: INCIDENT_HASH }, committed.slice(0, 1)).decision, "defer");
	});

	test("the public names are the ones a person types and the ones pi loads", () => {
		assert.equal(ENV_FLAG, "PI_CONTEXT_LOOP_GUARD");
		assert.equal(COMMAND_NAME, "context-loop-guard");
		assert.equal(CUSTOM_TYPE, "context-loop-guard");
		assert.equal(STATUS_KEY, "context-loop-guard");
		assert.deepEqual([...POLICY.backoffSeconds], [60, 300, 900, 3600, 21600]);
		assert.equal(POLICY.thresholdTokens, 120000);
		assert.equal(POLICY.reserveTokens, 16384);
	});

	test("describeDefer gives one actionable line: what, which summary, how long, how out", () => {
		const decision = decideCompactionGuard(
			{
				enabled: true,
				offReason: "opt-in-off",
				manual: false,
				overflow: false,
				tokens: 43895,
				contextWindowTokens: WINDOW,
				reserveTokens: 16384,
				nowMs: 25000,
			},
			[
				{ id: "c1", summaryHash: INCIDENT_HASH, tokensBefore: 43895, atMs: 0 },
				{ id: "c2", summaryHash: INCIDENT_HASH, tokensBefore: 42763, atMs: 12000 },
			],
		);
		const text = describeDefer(decision, [INCIDENT_HASH]);
		assert.match(text, /deferred automatic compaction/);
		assert.match(text, new RegExp(INCIDENT_HASH));
		assert.match(text, /300s cooldown \(level 2/);
		assert.match(text, /Manual \/compact, overflow recovery and emergency pressure are still allowed/);
		assert.match(text, /\/context-loop-guard off disables this session/);
	});
});

describe("context-loop-guard: same policy as bin/context-loop-replay.mjs", () => {
	const repoRoot = (() => {
		let dir = dirname(fileURLToPath(import.meta.url));
		for (let i = 0; i < 6; i++) {
			if (existsSync(join(dir, "bin", "context-loop-replay.mjs"))) return dir;
			dir = dirname(dir);
		}
		return null;
	})();

	test("the constants are the replay module's, when the checkout has bin/", async () => {
		if (repoRoot === null) return; // mutation sandbox copies only agent/: nothing to compare against
		const replay = await import(pathToFileURL(join(repoRoot, "bin", "context-loop-replay.mjs")).href);
		assert.deepEqual([...POLICY.backoffSeconds], [...replay.DEFAULT_POLICY.backoffSeconds]);
		assert.equal(POLICY.maxHistory, replay.DEFAULT_POLICY.maxHistory);
		assert.equal(POLICY.maxSessions, replay.DEFAULT_POLICY.maxSessions);
		assert.equal(POLICY.maxStateBytes, replay.DEFAULT_POLICY.maxStateBytes);
		assert.equal(POLICY.thresholdTokens, replay.DEFAULT_POLICY.thresholdTokens);
		assert.equal(POLICY.reserveTokens, replay.DEFAULT_POLICY.reserveTokens);

		// The incident, replayed by the offline simulator with synthetic summary knowledge, allows
		// one and blocks three; this guard's turn_end path (draft summary known) decides the same.
		const replayed = replay.reproduceIncident(replay.THRESHOLD_POLICIES["40k"]);
		assert.equal(replayed.baseline.compactions, 4);
		assert.equal(replayed.guarded.compactions, 1);
		assert.equal(replayed.guarded.blocked, 3);
		const decisions = replayed.guarded.decisions.map((d: any) => d.decision);
		assert.deepEqual(decisions, ["allow", "block", "block", "block"]);

		const h = mount();
		const ours: string[] = [];
		for (const atMs of [0, 12000, 25000, 37000]) {
			h.setNow(atMs);
			const result = await turnEnd(h, INCIDENT_SUMMARY, 43895);
			const allowed = result === undefined || result.entries.some((e: any) => e.type === "compaction");
			ours.push(allowed ? "allow" : "block");
			if (allowed) commitDraft(h, { summary: INCIDENT_SUMMARY, firstKeptEntryId: "e9" }, 43895, atMs);
		}
		assert.deepEqual(ours, decisions);
	});
});
