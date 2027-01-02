// Pure attention snapshot core for the Herdr Overleg sidebar (D53 T15 step 2a).
//
// Hermetic node --test: no filesystem, no herdr, no network. These tests pin the
// compact snapshot contract, targeted resolve/read changes, projection order and
// priorities, fail-closed validation, and input purity.

import test from "node:test";
import assert from "node:assert/strict";

import {
	markAnswerRead,
	projectAttention,
	resolveAttention,
	validateAttentionSnapshot,
} from "../../herdr-mods/chats/attention.mjs";

function tab(tab_id, { answer_id = null, decision_ids = [], blocked_ids = [] } = {}) {
	return { tab_id, answer_id, decision_ids, blocked_ids };
}

function space(space_id, ...tabs) {
	return { space_id, tabs };
}

function snapshot(...spaces) {
	return { schema: 1, spaces };
}

function liveSpace(space_id, ...tabIds) {
	return { space_id, tabs: tabIds.map((tab_id) => ({ tab_id })) };
}

function frozen(value) {
	if (value !== null && typeof value === "object") {
		for (const child of Object.values(value)) frozen(child);
		Object.freeze(value);
	}
	return value;
}

function assertUnchangedAfter(operation, input, expectedInput = structuredClone(input)) {
	try {
		operation();
	} finally {
		assert.deepEqual(input, expectedInput);
	}
}

test("empty snapshot is valid, projects no attention, and keeps every live row null", () => {
	const empty = snapshot();
	const validated = validateAttentionSnapshot(empty);
	assert.equal(validated.ok, true);
	assert.deepEqual(validated.snapshot, snapshot());

	const live = [liveSpace("sp-b", "t1"), liveSpace("sp-a", "t2")];
	const result = projectAttention(empty, live);
	assert.equal(result.ok, true);
	assert.deepEqual(result.rows, [
		{ space_id: "sp-b", status: null },
		{ space_id: "sp-a", status: null },
	]);
	assert.deepEqual(result.attention, []);
	assert.deepEqual(result.stale, []);
});

test("validation accepts single and multiple open blocked/decision events", () => {
	const input = snapshot(
		space("sp1", tab("t1", { answer_id: "a1", decision_ids: ["d1", "d2"], blocked_ids: ["b1"] })),
		space("sp2", tab("t2", { blocked_ids: ["b2", "b3"] })),
	);
	const validated = validateAttentionSnapshot(input);
	assert.equal(validated.ok, true);
	assert.deepEqual(validated.snapshot, input);
});

test("projection ranks blocked > decision > answer > null", () => {
	const live = [
		liveSpace("sp-b", "t1"),
		liveSpace("sp-a", "t1"),
		liveSpace("sp-c", "t1"),
		liveSpace("sp-d", "t1"),
		liveSpace("sp-e", "t1"),
	];
	const input = snapshot(
		space("sp-a", tab("t1", { answer_id: "a1", decision_ids: ["d1"] })),
		space("sp-b", tab("t1", { answer_id: "a2", decision_ids: ["d2"], blocked_ids: ["b1"] })),
		space("sp-c", tab("t1", { answer_id: "a3" })),
		space("sp-d", tab("t1")),
		space("sp-e", tab("t1", { blocked_ids: ["b2"] })),
	);
	const result = projectAttention(input, live);
	assert.equal(result.ok, true);
	assert.deepEqual(result.rows, [
		{ space_id: "sp-b", status: "blocked" },
		{ space_id: "sp-a", status: "decision" },
		{ space_id: "sp-c", status: "answer" },
		{ space_id: "sp-d", status: null },
		{ space_id: "sp-e", status: "blocked" },
	]);
});

test("attention section holds only red/orange, red before orange, fixed live order within a colour", () => {
	const live = [
		liveSpace("sp-1", "t1"),
		liveSpace("sp-2", "t1"),
		liveSpace("sp-3", "t1"),
		liveSpace("sp-4", "t1"),
		liveSpace("sp-5", "t1"),
	];
	const input = snapshot(
		space("sp-5", tab("t1", { blocked_ids: ["b5"] })),
		space("sp-1", tab("t1", { blocked_ids: ["b1"] })),
		space("sp-3", tab("t1", { decision_ids: ["d3"] })),
		space("sp-2", tab("t1", { answer_id: "a2" })),
		space("sp-4", tab("t1", { decision_ids: ["d4"], answer_id: "a4" })),
	);
	const result = projectAttention(input, live);
	assert.equal(result.ok, true);
	assert.deepEqual(
		result.rows.map((row) => row.space_id),
		["sp-1", "sp-2", "sp-3", "sp-4", "sp-5"],
	);
	assert.deepEqual(result.attention, [
		{ space_id: "sp-1", status: "blocked" },
		{ space_id: "sp-5", status: "blocked" },
		{ space_id: "sp-3", status: "decision" },
		{ space_id: "sp-4", status: "decision" },
	]);
});

test("attention is empty when only green or no status exists", () => {
	const live = [liveSpace("sp-1", "t1"), liveSpace("sp-2", "t1")];
	const input = snapshot(space("sp-1", tab("t1", { answer_id: "a1" })), space("sp-2", tab("t1")));
	const result = projectAttention(input, live);
	assert.equal(result.ok, true);
	assert.deepEqual(result.rows, [
		{ space_id: "sp-1", status: "answer" },
		{ space_id: "sp-2", status: null },
	]);
	assert.deepEqual(result.attention, []);
});

test("multiple open events in one tab: highest wins and resolving one keeps the rest", () => {
	const live = [liveSpace("sp1", "t1"), liveSpace("sp2", "t2")];
	let input = snapshot(
		space("sp1", tab("t1", { answer_id: "a1", decision_ids: ["d1"], blocked_ids: ["b1", "b2"] })),
		space("sp2", tab("t2", { blocked_ids: ["b3"] })),
	);
	assert.equal(projectAttention(input, live).rows[0].status, "blocked");

	let result = resolveAttention(input, { space_id: "sp1", tab_id: "t1", list: "blocked", ref: "b1" });
	assert.equal(result.ok, true);
	assert.equal(result.changed, true);
	assert.deepEqual(result.snapshot.spaces[0].tabs[0].blocked_ids, ["b2"]);
	assert.deepEqual(result.snapshot.spaces[0].tabs[0].decision_ids, ["d1"]);
	assert.equal(result.snapshot.spaces[0].tabs[0].answer_id, "a1");
	assert.deepEqual(result.snapshot.spaces[1].tabs[0].blocked_ids, ["b3"]);
	assert.equal(projectAttention(result.snapshot, live).rows[0].status, "blocked");

	input = result.snapshot;
	result = resolveAttention(input, { space_id: "sp1", tab_id: "t1", list: "blocked", ref: "b2" });
	assert.equal(result.changed, true);
	assert.deepEqual(result.snapshot.spaces[0].tabs[0].blocked_ids, []);
	assert.equal(projectAttention(result.snapshot, live).rows[0].status, "decision");
});

test("resolve removes exactly its target and leaves every other event intact", () => {
	const input = snapshot(
		space("sp1", tab("t1", { answer_id: "a1", decision_ids: ["d1", "d2"], blocked_ids: ["b1", "b2"] })),
		space("sp2", tab("t2", { blocked_ids: ["b3"] })),
	);
	const before = structuredClone(input);
	const result = resolveAttention(input, { space_id: "sp1", tab_id: "t1", list: "decision", ref: "d1" });
	assert.equal(result.ok, true);
	assert.equal(result.changed, true);
	assert.deepEqual(result.snapshot.spaces[0].tabs[0], {
		tab_id: "t1",
		answer_id: "a1",
		decision_ids: ["d2"],
		blocked_ids: ["b1", "b2"],
	});
	assert.deepEqual(result.snapshot.spaces[1], before.spaces[1]);
	assert.deepEqual(input, before);
});

test("resolve stale target, wrong space/tab/list, double resolve and malformed target are no-ops", () => {
	const input = frozen(
		snapshot(
			space("sp1", tab("t1", { answer_id: "a1", decision_ids: ["d1"], blocked_ids: ["b1", "b2"] })),
			space("sp2", tab("t2", { blocked_ids: ["b3"] })),
		),
	);
	const expected = structuredClone(input);
	const targets = [
		{ space_id: "sp1", tab_id: "t1", list: "blocked", ref: "unknown" },
		{ space_id: "sp1", tab_id: "t1", list: "blocked", ref: "d1" },
		{ space_id: "sp1", tab_id: "t1", list: "decision", ref: "b1" },
		{ space_id: "sp1", tab_id: "t1", list: "blocked", ref: "a1" },
		{ space_id: "sp1", tab_id: "t1", list: "answer", ref: "a1" },
		{ space_id: "sp2", tab_id: "t1", list: "blocked", ref: "b1" },
		{ space_id: "sp1", tab_id: "t2", list: "blocked", ref: "b1" },
		{ space_id: "sp1", tab_id: "t1", list: "blocked", ref: "" },
		{ space_id: "sp1", tab_id: "t1", list: "blocked" },
		{ space_id: "sp1", tab_id: "t1", list: "blocked", ref: " b1" },
		null,
	];
	for (const target of targets) {
		const result = resolveAttention(input, target);
		assert.equal(result.ok, true, JSON.stringify(target));
		assert.equal(result.changed, false, JSON.stringify(target));
		assert.deepEqual(result.snapshot, expected, JSON.stringify(target));
	}
	const first = resolveAttention(input, { space_id: "sp1", tab_id: "t1", list: "blocked", ref: "b1" });
	assert.equal(first.changed, true);
	const second = resolveAttention(first.snapshot, { space_id: "sp1", tab_id: "t1", list: "blocked", ref: "b1" });
	assert.equal(second.changed, false);
	assert.deepEqual(second.snapshot, first.snapshot);
	assert.deepEqual(input, expected);
});

test("invalid snapshots fail closed with errors and no destructive change", () => {
	const baseTab = tab("t1", { answer_id: "a1", decision_ids: ["d1"], blocked_ids: ["b1"] });
	const invalidCases = [
		null,
		[],
		"snapshot",
		{ schema: 2, spaces: [] },
		{ schema: "1", spaces: [] },
		{ spaces: [] },
		{ schema: 1, spaces: {} },
		{ schema: 1, spaces: [null] },
		{ schema: 1, spaces: [{ tabs: [] }] },
		{ schema: 1, spaces: [space("", tab("t1"))] },
		{ schema: 1, spaces: [space("   ", tab("t1"))] },
		{ schema: 1, spaces: [space("sp1", tab("t1")), space("sp1", tab("t2"))] },
		{ schema: 1, spaces: [space("sp1", tab(""))] },
		{ schema: 1, spaces: [space("sp1", tab("t1"), tab("t1"))] },
		{ schema: 1, spaces: [space("sp1", { ...baseTab, answer_id: "" })] },
		{ schema: 1, spaces: [space("sp1", { ...baseTab, answer_id: undefined })] },
		{ schema: 1, spaces: [space("sp1", { ...baseTab, decision_ids: undefined })] },
		{ schema: 1, spaces: [space("sp1", { ...baseTab, blocked_ids: "b1" })] },
		{ schema: 1, spaces: [space("sp1", { ...baseTab, decision_ids: [""] })] },
		{ schema: 1, spaces: [space("sp1", tab("t1", { blocked_ids: ["b1", "b1"] }))] },
		{ schema: 1, spaces: [space("sp1", tab("t1", { decision_ids: ["x1"], blocked_ids: ["x1"] }))] },
		{ schema: 1, spaces: [space("sp1", tab("t1", { answer_id: "x1", blocked_ids: ["x1"] }))] },
		{
			schema: 1,
			spaces: [
				space("sp1", tab("t1", { blocked_ids: ["x1"] })),
				space("sp2", tab("t2", { decision_ids: ["x1"] })),
			],
		},
	];
	const live = [liveSpace("sp1", "t1")];
	for (const input of invalidCases) {
		const before = structuredClone(input);
		const validated = validateAttentionSnapshot(input);
		assert.equal(validated.ok, false, JSON.stringify(input));
		assert.ok(Array.isArray(validated.errors) && validated.errors.length > 0, JSON.stringify(input));
		assert.equal("snapshot" in validated, false);

		const resolved = resolveAttention(input, { space_id: "sp1", tab_id: "t1", list: "blocked", ref: "b1" });
		assert.equal(resolved.ok, false);
		assert.equal(resolved.changed, false);
		assert.equal("snapshot" in resolved, false);
		assert.ok(resolved.errors.length > 0);

		const read = markAnswerRead(
			input,
			{ space_id: "sp1", tab_id: "t1", answer_id: "a1" },
			{ focused: { space_id: "sp1", tab_id: "t1" }, live },
		);
		assert.equal(read.ok, false);
		assert.equal(read.changed, false);
		assert.equal("snapshot" in read, false);
		assert.ok(read.errors.length > 0);

		const projected = projectAttention(input, live);
		assert.equal(projected.ok, false);
		assert.ok(projected.errors.length > 0);
		assert.deepEqual(projected.rows, []);
		assert.deepEqual(projected.attention, []);
		assert.deepEqual(projected.stale, []);
		assert.deepEqual(input, before, JSON.stringify(input));
	}
});

test("non-compact snapshots with extra history, seen sets, answer arrays, text payloads or unknown keys fail closed", () => {
	const live = [liveSpace("sp1", "t1")];
	const base = () =>
		snapshot(space("sp1", tab("t1", { answer_id: "a1", decision_ids: ["d1"], blocked_ids: ["b1"] })));
	const withSpace = (extra) => ({
		schema: 1,
		spaces: [
			{
				space_id: "sp1",
				tabs: [tab("t1", { answer_id: "a1", decision_ids: ["d1"], blocked_ids: ["b1"] })],
				...extra,
			},
		],
	});
	const withTab = (extra) => ({
		schema: 1,
		spaces: [space("sp1", { tab_id: "t1", answer_id: "a1", decision_ids: ["d1"], blocked_ids: ["b1"], ...extra })],
	});
	const cases = [
		["snapshot history", { ...base(), history: [{ id: "b1" }] }],
		["snapshot seen_ids", { ...base(), seen_ids: ["b1"] }],
		["snapshot text payload", { ...base(), text: "vrije tekst" }],
		["snapshot unknown key", { ...base(), unknown_extra: true }],
		["space answer_ids", withSpace({ answer_ids: ["a1"] })],
		["space text payload", withSpace({ text: "vrije tekst" })],
		["space unknown key", withSpace({ unknown_extra: "x" })],
		["tab answer_ids", withTab({ answer_ids: ["a1", "a2"] })],
		["tab history", withTab({ history: ["seen"] })],
		["tab seen_ids", withTab({ seen_ids: ["a1"] })],
		["tab text payload", withTab({ text: "vrije tekst" })],
		["tab unknown key", withTab({ unknown_extra: 1 })],
	];
	for (const [label, rawInput] of cases) {
		const input = frozen(rawInput);
		const before = structuredClone(input);
		const raw = JSON.stringify(input);
		const validated = validateAttentionSnapshot(input);
		assert.equal(validated.ok, false, label);
		assert.ok(validated.errors.some((error) => error.includes("not allowed")), label);
		assert.equal("snapshot" in validated, false, label);

		const resolved = resolveAttention(input, { space_id: "sp1", tab_id: "t1", list: "blocked", ref: "b1" });
		assert.equal(resolved.ok, false, label);
		assert.equal(resolved.changed, false, label);
		assert.equal("snapshot" in resolved, false, label);
		assert.ok(resolved.errors.some((error) => error.includes("not allowed")), label);

		const read = markAnswerRead(
			input,
			{ space_id: "sp1", tab_id: "t1", answer_id: "a1" },
			{ focused: { space_id: "sp1", tab_id: "t1" }, live },
		);
		assert.equal(read.ok, false, label);
		assert.equal(read.changed, false, label);
		assert.equal("snapshot" in read, false, label);
		assert.ok(read.errors.some((error) => error.includes("not allowed")), label);

		const projected = projectAttention(input, live);
		assert.equal(projected.ok, false, label);
		assert.ok(projected.errors.some((error) => error.includes("not allowed")), label);
		assert.deepEqual(projected.rows, [], label);
		assert.deepEqual(projected.attention, [], label);
		assert.deepEqual(projected.stale, [], label);
		assert.deepEqual(input, before, label);
		assert.equal(JSON.stringify(input), raw, label);
	}
});

test("answer read clears only the current answer with exact focus on a live-verified tab", () => {
	const live = [liveSpace("sp1", "t1", "t2"), liveSpace("sp2", "t3")];
	const input = frozen(
		snapshot(
			space("sp1", tab("t1", { answer_id: "a1", decision_ids: ["d1"], blocked_ids: ["b1"] }), tab("t2", { answer_id: "a2" })),
			space("sp2", tab("t3", { answer_id: "a3", blocked_ids: ["b3"] })),
		),
	);
	const expected = structuredClone(input);
	const result = markAnswerRead(
		input,
		{ space_id: "sp1", tab_id: "t1", answer_id: "a1" },
		{ focused: { space_id: "sp1", tab_id: "t1" }, live },
	);
	assert.equal(result.ok, true);
	assert.equal(result.changed, true);
	assert.deepEqual(result.snapshot.spaces[0].tabs[0], {
		tab_id: "t1",
		answer_id: null,
		decision_ids: ["d1"],
		blocked_ids: ["b1"],
	});
	assert.equal(result.snapshot.spaces[0].tabs[1].answer_id, "a2");
	assert.equal(result.snapshot.spaces[1].tabs[0].answer_id, "a3");
	assert.deepEqual(input, expected);
	assert.equal(projectAttention(result.snapshot, live).rows[0].status, "blocked");
});

test("answer read is a no-op for wrong focus, active-space-only focus, stale answer and unverified tab", () => {
	const live = [liveSpace("sp1", "t1", "t2"), liveSpace("sp2", "t3")];
	const input = frozen(
		snapshot(
			space("sp1", tab("t1", { answer_id: "a-new", blocked_ids: ["b1"], decision_ids: ["d1"] }), tab("t2", { answer_id: "a2" })),
			space("sp2", tab("t3", { answer_id: "a3" })),
		),
	);
	const expected = structuredClone(input);
	const request = { space_id: "sp1", tab_id: "t1", answer_id: "a-new" };
	const contexts = [
		{ focused: { space_id: "sp2", tab_id: "t1" }, live },
		{ focused: { space_id: "sp1", tab_id: "t2" }, live },
		{ focused: { space_id: "sp1", active: true }, live },
		{ focused: { active_space_id: "sp1", active_tab_id: "t1" }, live },
		{ focused: null, live },
		{ focused: { space_id: "sp1", tab_id: "t1" }, live: [liveSpace("sp1"), liveSpace("sp2", "t3")] },
		{ focused: { space_id: "sp1", tab_id: "t9" }, live },
		{ focused: { space_id: "sp1", tab_id: "t1" }, live: [] },
	];
	for (const context of contexts) {
		const result = markAnswerRead(input, request, context);
		assert.equal(result.ok, true, JSON.stringify(context));
		assert.equal(result.changed, false, JSON.stringify(context));
		assert.deepEqual(result.snapshot, expected, JSON.stringify(context));
	}
	for (const answer_id of ["a-old", "b1", "d1", ""]) {
		const result = markAnswerRead(
			input,
			{ ...request, answer_id },
			{ focused: { space_id: "sp1", tab_id: "t1" }, live },
		);
		assert.equal(result.ok, true, answer_id);
		assert.equal(result.changed, false, answer_id);
		assert.deepEqual(result.snapshot, expected, answer_id);
	}
	const noAnswer = markAnswerRead(
		snapshot(space("sp1", tab("t1"))),
		{ space_id: "sp1", tab_id: "t1", answer_id: "a1" },
		{ focused: { space_id: "sp1", tab_id: "t1" }, live },
	);
	assert.equal(noAnswer.ok, true);
	assert.equal(noAnswer.changed, false);
	const badLive = markAnswerRead(input, request, {
		focused: { space_id: "sp1", tab_id: "t1" },
		live: [{ space_id: "sp1", tabs: [{ tab_id: "t1" }, { tab_id: "t1" }] }],
	});
	assert.equal(badLive.ok, false);
	assert.equal(badLive.changed, false);
	assert.ok(badLive.errors.length > 0);
	assert.deepEqual(input, expected);
});

test("old read request after a newer answer arrives does not clear the newer answer", () => {
	const live = [liveSpace("sp1", "t1")];
	const newer = snapshot(space("sp1", tab("t1", { answer_id: "a-new" })));
	const result = markAnswerRead(
		newer,
		{ space_id: "sp1", tab_id: "t1", answer_id: "a-old" },
		{ focused: { space_id: "sp1", tab_id: "t1" }, live },
	);
	assert.equal(result.ok, true);
	assert.equal(result.changed, false);
	assert.equal(result.snapshot.spaces[0].tabs[0].answer_id, "a-new");
});

test("re-read snapshot keeps a concurrently added event and resolve never drops it", () => {
	const live = [liveSpace("sp1", "t1", "t2"), liveSpace("sp2", "t3")];
	const firstRead = snapshot(space("sp1", tab("t1", { blocked_ids: ["b1"] })));
	const fresh = snapshot(
		space("sp1", tab("t1", { answer_id: "a1", decision_ids: ["d1"], blocked_ids: ["b1", "b2"] }), tab("t2", { decision_ids: ["d2"] })),
		space("sp2", tab("t3", { blocked_ids: ["b3"] })),
	);
	const result = resolveAttention(fresh, { space_id: "sp1", tab_id: "t1", list: "blocked", ref: "b1" });
	assert.equal(result.changed, true);
	assert.deepEqual(result.snapshot.spaces[0].tabs[0], {
		tab_id: "t1",
		answer_id: "a1",
		decision_ids: ["d1"],
		blocked_ids: ["b2"],
	});
	assert.deepEqual(result.snapshot.spaces[0].tabs[1].decision_ids, ["d2"]);
	assert.deepEqual(result.snapshot.spaces[1].tabs[0].blocked_ids, ["b3"]);
	assert.deepEqual(firstRead.spaces[0].tabs[0].blocked_ids, ["b1"]);
	const projected = projectAttention(result.snapshot, live);
	assert.deepEqual(projected.rows, [
		{ space_id: "sp1", status: "blocked" },
		{ space_id: "sp2", status: "blocked" },
	]);
});

test("JSON stringify/parse restart roundtrip gives the same projection", () => {
	const live = [liveSpace("sp1", "t1"), liveSpace("sp2", "t2"), liveSpace("sp3", "t3")];
	const input = snapshot(
		space("sp1", tab("t1", { answer_id: "a1", decision_ids: ["d1"], blocked_ids: ["b1"] })),
		space("sp2", tab("t2", { decision_ids: ["d2"] })),
		space("sp3", tab("t3", { answer_id: "a3" })),
	);
	const restored = JSON.parse(JSON.stringify(input));
	assert.deepEqual(projectAttention(input, live), projectAttention(restored, live));
	assert.deepEqual(validateAttentionSnapshot(input).snapshot, validateAttentionSnapshot(restored).snapshot);
});

test("all operations are pure: frozen input is never mutated and outputs are independent copies", () => {
	const live = frozen([liveSpace("sp1", "t1"), liveSpace("sp2", "t2")]);
	const input = frozen(
		snapshot(
			space("sp1", tab("t1", { answer_id: "a1", decision_ids: ["d1"], blocked_ids: ["b1", "b2"] })),
			space("sp2", tab("t2", { decision_ids: ["d2"] })),
		),
	);
	const expected = structuredClone(input);
	const validated = validateAttentionSnapshot(input);
	const resolved = resolveAttention(input, { space_id: "sp1", tab_id: "t1", list: "blocked", ref: "b1" });
	const read = markAnswerRead(
		input,
		{ space_id: "sp1", tab_id: "t1", answer_id: "a1" },
		{ focused: { space_id: "sp1", tab_id: "t1" }, live },
	);
	const projected = projectAttention(input, live);
	assert.deepEqual(input, expected);

	validated.snapshot.spaces[0].tabs[0].blocked_ids.push("x");
	assert.deepEqual(input, expected);
	assert.notEqual(resolved.snapshot, input);
	assert.deepEqual(resolveAttention(input, { space_id: "sp1", tab_id: "t1", list: "blocked", ref: "b1" }).snapshot, resolved.snapshot);
	assert.deepEqual(read.snapshot.spaces[0].tabs[0].blocked_ids, ["b1", "b2"]);
	assert.equal(projected.rows[0].status, "blocked");
});

test("projection ignores stale snapshot records without guessing names and reports them", () => {
	const live = [liveSpace("sp1", "t1"), liveSpace("sp2", "t2")];
	const input = snapshot(
		space("sp-ghost", tab("t1", { blocked_ids: ["b1"] })),
		space("sp1", tab("t-missing", { blocked_ids: ["b2"] }), tab("t1", { answer_id: "a1" })),
		space("sp2", tab("t2", { decision_ids: ["d2"] })),
	);
	const result = projectAttention(input, live);
	assert.equal(result.ok, true);
	assert.deepEqual(result.rows, [
		{ space_id: "sp1", status: "answer" },
		{ space_id: "sp2", status: "decision" },
	]);
	assert.deepEqual(result.attention, [{ space_id: "sp2", status: "decision" }]);
	assert.deepEqual(result.stale, [
		{ space_id: "sp-ghost", tab_id: "t1", reason: "unknown-space" },
		{ space_id: "sp1", tab_id: "t-missing", reason: "unknown-tab" },
	]);
});

test("invalid live list fails closed with no rows or attention", () => {
	const input = snapshot(space("sp1", tab("t1", { blocked_ids: ["b1"] })));
	const invalidLive = [
		null,
		{},
		[{ tabs: [] }],
		[{ space_id: "sp1", tabs: "t1" }],
		[{ space_id: "sp1", tabs: [{ tab_id: "" }] }],
		[{ space_id: "sp1", tabs: [{ tab_id: "t1" }] }, { space_id: "sp1", tabs: [{ tab_id: "t2" }] }],
		[{ space_id: "sp1", tabs: [{ tab_id: "t1" }, { tab_id: "t1" }] }],
	];
	for (const live of invalidLive) {
		const result = projectAttention(input, live);
		assert.equal(result.ok, false, JSON.stringify(live));
		assert.ok(result.errors.length > 0);
		assert.deepEqual(result.rows, []);
		assert.deepEqual(result.attention, []);
	}
});
