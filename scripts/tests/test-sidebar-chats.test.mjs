// The Chats sidebar mod: flat one-row-per-space labels, and where a row click lands.
//
// Plain node: no herdr-app, no gpui-*, no home folder. The pure helper builds the rows and
// the click plan from herdr's spaces/panes shapes, and the source pins keep the panel's
// title and its app calls from drifting away from the spec.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
	SPINNER_FRAMES,
	advanceMessageCount,
	bossSessionPath,
	bossTabId,
	bossTerminal,
	chatRows,
	chatTabId,
	clickPlan,
	isWorking,
	dirnameOf,
	messageCount,
	newestSessionName,
	parseChatRead,
	readCountOf,
	rowLabel,
	sessionMessages,
	sessionsDirFor,
	spaceTerminalIds,
	spaceWorking,
	spinnerFrame,
	unreadCount,
	utf8Length,
	withInitialRead,
	withOpenRead,
} from "../../herdr-mods/chats/chats.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const MAIN = readFileSync(`${HERE}../../herdr-mods/chats/main.js`, "utf8");
const HELPER = readFileSync(`${HERE}../../herdr-mods/chats/chats.mjs`, "utf8");
const MOD = JSON.parse(readFileSync(`${HERE}../../herdr-mods/chats/mod.json`, "utf8"));

const space = (id, name, tabs = [], extra = {}) => ({ id, name, named: true, index: 1, active: false, tabs, ...extra });
const tab = (id, name) => ({ id, name, index: 1, active: false });
const record = (id, name, extra = {}) => ({ id, name, boss: "Boss", terminals: [], ...extra });

test("rows: one per space, flat, in the Spaces list's order, label = space name", () => {
	const spaces = [
		space("sp-b", "beta", [tab("tb-1", "Boss")]),
		space("sp-a", "alpha", [tab("tb-2", "Boss")], { active: true }),
		space("sp-c", "", []),
	];
	const records = [record("sp-b", "beta"), record("sp-c", "gamma")];
	const rows = chatRows(spaces, records);
	assert.deepEqual(
		rows.map((row) => row.id),
		["sp-b", "sp-a", "sp-c"],
		"the rows follow spaces() and are not re-sorted into groups",
	);
	assert.deepEqual(
		rows.map((row) => row.label),
		["beta", "alpha", "gamma"],
		"a row is the space name; an unnamed space falls back to its record",
	);
	assert.equal(rowLabel(space("sp-x", ""), null), "sp-x");
});

test("boss terminal: live pane in the Boss tab first, then the record's terminal", () => {
	const tabs = [tab("tb-other", "worker"), tab("tb-boss", "Boss")];
	const sp = space("sp-1", "harness", tabs);
	const rec = record("sp-1", "harness", { uberboss_tab: "tb-boss", terminals: ["t-old"] });
	const panes = [
		{ pane: "p1", terminal: "t-worker", tab: "tb-other" },
		{ pane: "p2", terminal: "t-boss", tab: "tb-boss" },
	];
	assert.equal(bossTerminal(rec, panes, sp), "t-boss");
	// No live pane in the Boss tab: the recorded terminal is the fallback.
	assert.equal(bossTerminal(rec, [{ pane: "p1", terminal: "t-worker", tab: "tb-other" }], sp), "t-old");
	// A record without terminals and no panes: nothing to point at.
	assert.equal(bossTerminal(record("sp-1", "harness", { uberboss_tab: "tb-boss" }), [], sp), "");
	assert.equal(bossTerminal(null, panes, sp), "");
	assert.equal(bossTabId(rec, sp), "tb-boss");
});

test("chat tab: the boss terminal's own chat tab wins, else the space's chat tab", () => {
	const tabs = [tab("tb-1", "Boss"), tab("tb-2", "other"), tab("tb-3", "chat")];
	const sp = space("sp-1", "harness", tabs);
	const panes = [
		{ pane: "p1", terminal: null, mod: "chat", tab: "tb-2", props: { terminal: "t-other" } },
		{ pane: "p2", terminal: null, mod: "chat", tab: "tb-3", props: { terminal: "t-boss" } },
		{ pane: "p3", terminal: "t-boss", tab: "tb-1" },
	];
	assert.equal(chatTabId(sp, panes, "t-boss"), "tb-3");
	// panes() does not expose mod props today: the space's first chat tab is still its chat.
	const withoutProps = panes.map(({ pane, mod, tab }) => ({ pane, terminal: null, mod, tab }));
	assert.equal(chatTabId(sp, withoutProps, "t-boss"), "tb-2");
	assert.equal(chatTabId(sp, [{ pane: "p1", terminal: "t1", tab: "tb-1" }], "t1"), "");
});

test("click: existing chat tab is selected; otherwise a chat tab opens for the Boss terminal", () => {
	const tabs = [tab("tb-boss", "Boss"), tab("tb-chat", "Chat")];
	const sp = space("sp-1", "harness", tabs);
	const rec = record("sp-1", "harness", { uberboss_tab: "tb-boss", terminals: ["t-boss"] });
	const chatPane = { pane: "p9", terminal: null, mod: "chat", tab: "tb-chat", props: { terminal: "t-boss" } };
	assert.deepEqual(clickPlan({ space: sp, record: rec, panes: [chatPane] }), [
		{ name: "space.select", args: { id: "sp-1" } },
		{ name: "tab.select", args: { id: "tb-chat" } },
	]);

	const opened = clickPlan({ space: sp, record: rec, panes: [{ pane: "p1", terminal: "t-boss", tab: "tb-boss" }] });
	assert.deepEqual(opened, [
		{ name: "space.select", args: { id: "sp-1" } },
		{
			name: "tab.new",
			args: { space: "sp-1", name: "Chat", mod: "chat", props: { terminal: "t-boss" }, focus: true },
		},
	]);

	// No Boss terminal to point a chat at: focus the Boss terminal tab itself.
	const bossOnly = space("sp-2", "kaal", [tab("tb-boss", "Boss")]);
	const recNoTerm = record("sp-2", "kaal", { uberboss_tab: "tb-boss" });
	assert.deepEqual(clickPlan({ space: bossOnly, record: recNoTerm, panes: [] }), [
		{ name: "space.select", args: { id: "sp-2" } },
		{ name: "tab.select", args: { id: "tb-boss" } },
	]);

	assert.deepEqual(clickPlan({ space: space("sp-3", "leeg", []), record: null, panes: [] }), [
		{ name: "space.select", args: { id: "sp-3" } },
	]);
});

test("the mod: title Chats, flat rows, uses spaces/panes/run and stays pure in the helper", () => {
	assert.deepEqual(MOD, { place: "none", focusable: true });
	assert.match(MAIN, /child\("Chats"\)/);
	assert.match(MAIN, /chatRows\(this\.spaces, this\.records\)/);
	assert.match(MAIN, /run\(command\.name, command\.args\)/);
	assert.match(MAIN, /from "herdr"/);
	assert.match(MAIN, /\bspaces\b/);
	assert.match(MAIN, /\bpanes\b/);
	assert.match(MAIN, /clickPlan\(/);
	assert.doesNotMatch(MAIN, /"Agents"/, "the panel is Chats, never a second Agents heading");
	// The helper is plain node: no app import, no fs read.
	assert.doesNotMatch(HELPER, /^\s*import\s/m);
	assert.doesNotMatch(HELPER, /readTextFile|from "herdr"|from "gpui-/);
});

test("activity: a row is working when an agent or terminal in that space has a working status", () => {
	const sp = space("sp-1", "harness", [tab("tb-boss", "Boss"), tab("tb-w", "worker")]);
	const rec = record("sp-1", "harness", { terminals: ["t-boss"] });
	const panes = [
		{ pane: "p1", terminal: "t-boss", tab: "tb-boss" },
		{ pane: "p2", terminal: "t-worker", tab: "tb-w" },
		{ pane: "p3", terminal: "t-other", tab: "tb-elsewhere" },
	];
	assert.deepEqual([...spaceTerminalIds(sp, rec, panes)].sort(), ["t-boss", "t-worker"]);
	assert.equal(spaceWorking(sp, rec, panes, [], [{ terminal: "t-boss", status: "idle" }]), false);
	assert.equal(spaceWorking(sp, rec, panes, [{ terminal: "t-worker", status: "working" }], []), true);
	// State/activity/phase are the other words herdr's agent list uses for the same thing.
	assert.equal(spaceWorking(sp, rec, panes, [{ address: "t-boss", state: "thinking" }], []), true);
	assert.equal(spaceWorking(sp, rec, panes, [], [{ terminal: "t-boss", activity: "busy" }]), true);
	// A working terminal in another space does not light this row.
	assert.equal(spaceWorking(sp, rec, panes, [{ terminal: "t-other", status: "working" }], []), false);
	// An agent that names its space directly also counts.
	assert.equal(spaceWorking(sp, rec, [], [{ id: "a1", spaceName: "harness", status: "working" }], []), true);
	assert.equal(isWorking({ status: "idle" }), false);
	assert.equal(isWorking({ status: "running" }), true);
});

test("unread: user, assistant and worker messages count; tool noise does not", () => {
	const jsonl = [
		JSON.stringify({ type: "message", timestamp: "2026-12-20T10:00:00Z", message: { role: "user", content: [{ type: "text", text: "hoi" }] } }),
		JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "hallo" }] } }),
		JSON.stringify({ type: "message", message: { role: "user", content: '<hc from="t9">delegate: w1 klaar</hc>' } }),
		JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "toolResult", text: "x" }] } }),
		JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "stil" }] } }),
		JSON.stringify({ type: "model_change", provider: "x", modelId: "y" }),
		"not json",
	].join("\n");
	const messages = sessionMessages(jsonl);
	assert.equal(messages.length, 3);
	assert.deepEqual(messages.map((m) => m.role), ["user", "assistant", "user"]);
	assert.equal(messageCount(jsonl), 3);
	assert.equal(unreadCount(7, 3), 4);
	assert.equal(unreadCount(2, 5), 0, "a shorter session never shows a negative badge");
	assert.equal(unreadCount(3, 0), 3);
});

test("read state: first visit records the current count with no unread line; only new messages set unreadFrom", () => {
	assert.deepEqual(parseChatRead('{"t1z5":{"lastReadCount":4,"unreadFrom":2},"bad":7,"x":{"lastReadCount":-1},"y":{"lastReadCount":3,"unreadFrom":null}}'), {
		t1z5: { lastReadCount: 4, unreadFrom: 2 },
		x: { lastReadCount: 0, unreadFrom: null },
		y: { lastReadCount: 3, unreadFrom: null },
	});
	assert.deepEqual(parseChatRead(undefined), {});

	// First visit to a chat with 4 visible messages: all read, no marker at the top.
	const fresh = withInitialRead({}, "t1z5", 4);
	assert.equal(fresh.changed, true);
	assert.deepEqual(fresh.reads.t1z5, { lastReadCount: 4, unreadFrom: null });
	assert.equal(withInitialRead(fresh.reads, "t1z5", 4).changed, false, "an existing state is left alone");
	assert.equal(unreadCount(4, readCountOf(fresh.reads, "t1z5")), 0, "first visit shows no badge");
	assert.equal(fresh.reads.t1z5.unreadFrom, null, "first visit shows no unread line");

	// A new message arrives: badge rises, but unreadFrom stays null until the chat is opened.
	assert.equal(unreadCount(5, readCountOf(fresh.reads, "t1z5")), 1);
	assert.equal(fresh.reads.t1z5.unreadFrom, null);
	const opened = withOpenRead(fresh.reads, "t1z5", 5);
	assert.equal(opened.unreadFrom, 4, "the marker starts at the old lastReadCount");
	assert.deepEqual(opened.reads.t1z5, { lastReadCount: 5, unreadFrom: 4 });
	assert.equal(unreadCount(5, readCountOf(opened.reads, "t1z5")), 0, "opening clears the badge");

	// Opening with no new messages clears the marker to null.
	const again = withOpenRead(opened.reads, "t1z5", 5);
	assert.equal(again.unreadFrom, null);
	assert.deepEqual(again.reads.t1z5, { lastReadCount: 5, unreadFrom: null });

	const before = {
		t1z5: { lastReadCount: 2, unreadFrom: null },
		t2gb: { lastReadCount: 5, unreadFrom: 5 },
	};
	const openedBefore = withOpenRead(before, "t1z5", 9);
	assert.equal(openedBefore.unreadFrom, 2);
	assert.deepEqual(openedBefore.reads.t1z5, { lastReadCount: 9, unreadFrom: 2 });
	assert.deepEqual(openedBefore.reads.t2gb, { lastReadCount: 5, unreadFrom: 5 }, "other terminals are kept");
	assert.deepEqual(before.t1z5, { lastReadCount: 2, unreadFrom: null }, "the old map is not mutated");
});

test("boss session: the record's own argv names the chat session, and falls back cleanly", () => {
	const rec = record("sp-1", "harness", {
		boss: "harness-boss",
		tabs: [
			{ name: "worker", argv: ["pi", "--session", "/tmp/worker.jsonl"] },
			{ name: "harness-boss", argv: ["/home/mark/.pi/bin/pi-bare", "--session", "/tmp/boss.jsonl"] },
		],
	});
	assert.equal(bossSessionPath(rec, space("sp-1", "harness")), "/tmp/boss.jsonl");
	assert.equal(
		bossSessionPath({ ...rec, tabs: [], boss_argv: ["pi", "--session=/tmp/bare.jsonl"] }, null),
		"/tmp/bare.jsonl",
	);
	assert.equal(bossSessionPath(record("sp-2", "kaal"), space("sp-2", "kaal")), "");
	assert.equal(sessionsDirFor("/home/mark", "/home/mark/.pi"), "/home/mark/.pi/agent/sessions/--home-mark-.pi--");
	assert.equal(newestSessionName(["2026-01.jsonl", "2026-02.jsonl", "x.txt"]), "2026-02.jsonl");
});

test("live badge: first visit has no unread line, a new message raises the badge, opening sets unreadFrom at its index", () => {
	const line = (role, text) =>
		JSON.stringify({ type: "message", message: { role, content: [{ type: "text", text }] } });
	const states = {};
	const counts = {};
	let reads = {};
	const feed = (id, chunk) => {
		const previous = states[id] ?? { count: 0, pending: "" };
		const next = advanceMessageCount(previous, chunk);
		states[id] = next;
		counts[id] = next.count;
	};
	const total = (id, terminal) => unreadCount(counts[id] ?? 0, readCountOf(reads, terminal));

	feed("sp-a", `${line("user", "hoi")}\n`);
	feed("sp-b", `${line("assistant", "eerste")}\n`);

	// First visit: both chats start read at their current count, no badge and no unread line.
	reads = withInitialRead(reads, "t-a", counts["sp-a"]).reads;
	reads = withInitialRead(reads, "t-b", counts["sp-b"]).reads;
	assert.equal(reads["t-a"].unreadFrom, null);
	assert.equal(reads["t-b"].unreadFrom, null);
	assert.equal(total("sp-a", "t-a"), 0);
	assert.equal(total("sp-b", "t-b"), 0);

	// jurysysteem (sp-b) gets a new message: its badge rises without a reload; sp-a stays zero.
	feed("sp-b", `${line("user", "nieuw bericht")}\n`);
	assert.equal(total("sp-b", "t-b"), 1, "a new message in another space raises that space's badge live");
	assert.equal(reads["t-b"].unreadFrom, null, "no marker until the chat is opened");
	assert.equal(total("sp-a", "t-a"), 0);

	// Opening sp-b clears its badge and sets unreadFrom to the old lastReadCount (1).
	const opened = withOpenRead(reads, "t-b", counts["sp-b"]);
	reads = opened.reads;
	assert.equal(opened.unreadFrom, 1);
	assert.deepEqual(reads["t-b"], { lastReadCount: 2, unreadFrom: 1 });
	assert.equal(total("sp-b", "t-b"), 0);

	// A tool/thinking-only entry does not count; a message split over two chunks counts once.
	feed("sp-b", `${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "stil" }] } })}\n`);
	assert.equal(counts["sp-b"], 2);
	const split = line("user", "in twee delen");
	feed("sp-a", split.slice(0, 25));
	assert.equal(counts["sp-a"], 1);
	feed("sp-a", `${split.slice(25)}\n`);
	assert.equal(counts["sp-a"], 2);
	assert.equal(total("sp-a", "t-a"), 1, "a new message after the first visit shows up in the badge");

	// Opening sp-a now records unreadFrom 1 (old lastReadCount) and clears its badge.
	const openedA = withOpenRead(reads, "t-a", counts["sp-a"]);
	reads = openedA.reads;
	assert.deepEqual(reads["t-a"], { lastReadCount: 2, unreadFrom: 1 });
	assert.equal(total("sp-a", "t-a"), 0);
	// Opening it again with no unread clears the marker.
	const againA = withOpenRead(reads, "t-a", counts["sp-a"]);
	reads = againA.reads;
	assert.equal(reads["t-a"].unreadFrom, null);

	// The persisted shared file restores the cleared badges after a reload.
	const reloaded = parseChatRead(JSON.stringify(reads));
	assert.equal(unreadCount(counts["sp-a"], readCountOf(reloaded, "t-a")), 0);
	assert.equal(unreadCount(counts["sp-b"], readCountOf(reloaded, "t-b")), 0);
	assert.equal(reloaded["t-b"].unreadFrom, 1, "the marker stays until the chat opens again");
});

test("incremental reads: byte offsets, folders and the mod's live follow hooks", () => {
	assert.equal(utf8Length("abc"), 3);
	assert.equal(utf8Length("é"), 2);
	assert.equal(utf8Length("😀"), 4);
	assert.equal(dirnameOf("/home/mark/.pi/agent/sessions/x/s.jsonl"), "/home/mark/.pi/agent/sessions/x");
	assert.equal(dirnameOf("file.jsonl"), "");
	assert.deepEqual(advanceMessageCount({ count: 2, pending: "" }, ""), { count: 2, pending: "" });
	assert.deepEqual(advanceMessageCount(undefined, "\n"), { count: 0, pending: "" });
});

test("spinner: frames cycle while a space is working and animate only then", () => {
	assert.ok(SPINNER_FRAMES.length >= 4);
	const seen = new Set();
	for (let tick = 0; tick < SPINNER_FRAMES.length; tick++) seen.add(spinnerFrame(tick));
	assert.equal(seen.size, SPINNER_FRAMES.length, "every tick shows a different frame");
	assert.equal(spinnerFrame(SPINNER_FRAMES.length), SPINNER_FRAMES[0], "the frames wrap around");
	assert.equal(spinnerFrame(-1), SPINNER_FRAMES[SPINNER_FRAMES.length - 1]);
	assert.match(MAIN, /cx\.timer\.every\(SPIN_MS/);
	assert.match(MAIN, /if \(!this\.anyWorking\(\)\) return;/);
	assert.match(MAIN, /this\.spinTick = \(this\.spinTick \+ 1\) % SPINNER_FRAMES\.length/);
	assert.match(MAIN, /spinnerFrame\(this\.spinTick\)/);
	assert.match(MAIN, /anyWorking\(\)/);
	assert.doesNotMatch(MAIN, /\.rounded\(4\)\.bg\(t\.working\)/, "the static yellow dot is gone");
});

test("the mod: rows show a spinner and an unread badge, share chat-read.json, and persist reads on click", () => {
	assert.match(MAIN, /\bagents\b/);
	assert.match(MAIN, /\bterminals\b/);
	assert.match(MAIN, /spaceWorking\(/);
	assert.match(MAIN, /unreadCount\(/);
	assert.match(MAIN, /readCountOf\(/);
	assert.match(MAIN, /chats-activity-/);
	assert.match(MAIN, /chats-unread-/);
	assert.match(MAIN, /chat-read\.json/);
	assert.match(MAIN, /writeTextFile\(READ_FILE/);
	assert.match(MAIN, /parseChatRead\(/);
	assert.match(MAIN, /withInitialRead\(/);
	assert.match(MAIN, /withOpenRead\(/);
	assert.match(MAIN, /bossTerminal\(row\.record/);
	assert.match(MAIN, /advanceMessageCount\(/);
	assert.match(MAIN, /watchFolder\(/);
	assert.match(MAIN, /refreshLater\(/);
	assert.match(MAIN, /dirnameOf\(/);
	assert.match(MAIN, /markRead\(row, cx\)/);
	const openStart = MAIN.indexOf("open(row, cx)");
	const openBody = MAIN.slice(openStart, MAIN.indexOf("run(command.name", openStart));
	assert.ok(openBody.includes("this.markRead(row, cx)"), "the badge clears before the open command runs");
	assert.doesNotMatch(MAIN, /"Agents"/, "the panel is Chats, never a second heading");
});
