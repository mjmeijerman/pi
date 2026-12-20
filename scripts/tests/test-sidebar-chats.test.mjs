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
	bossSessionPath,
	bossTabId,
	bossTerminal,
	chatRows,
	chatTabId,
	clickPlan,
	isWorking,
	messageCount,
	newestSessionName,
	parseReadCounts,
	rowLabel,
	sessionMessages,
	sessionsDirFor,
	spaceTerminalIds,
	spaceWorking,
	unreadCount,
	withReadCount,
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

test("read state: parses the persisted map, marks a space read and keeps other spaces", () => {
	assert.deepEqual(parseReadCounts('{"sp-1":4,"sp-2":0,"bad":-1,"x":"nope"}'), { "sp-1": 4, "sp-2": 0 });
	assert.deepEqual(parseReadCounts(undefined), {});
	const before = { "sp-1": 2, "sp-2": 5 };
	const after = withReadCount(before, "sp-1", 9);
	assert.deepEqual(after, { "sp-1": 9, "sp-2": 5 });
	assert.deepEqual(before, { "sp-1": 2, "sp-2": 5 }, "the old map is not mutated");
	assert.equal(unreadCount(9, after["sp-1"]), 0, "opening the chat clears its badge");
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

test("the mod: rows show an activity dot and an unread badge, and persist reads on click", () => {
	assert.match(MAIN, /\bagents\b/);
	assert.match(MAIN, /\bterminals\b/);
	assert.match(MAIN, /spaceWorking\(/);
	assert.match(MAIN, /unreadCount\(/);
	assert.match(MAIN, /chats-activity-/);
	assert.match(MAIN, /chats-unread-/);
	assert.match(MAIN, /chats-read\.json/);
	assert.match(MAIN, /writeTextFile\(READ_FILE/);
	assert.match(MAIN, /messageCount\(/);
	assert.match(MAIN, /markRead\(row, cx\)/);
	assert.doesNotMatch(MAIN, /"Agents"/, "the panel is Chats, never a second heading");
});
