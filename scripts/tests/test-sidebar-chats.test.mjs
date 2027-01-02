// The Chats sidebar mod: flat one-row-per-space labels, and where a row click lands.
//
// Plain node: no herdr-app and no gpui-*. The pure helper builds the rows and the click plan
// from herdr's spaces/panes shapes; the source pins keep the panel's title and its app calls
// from drifting; and the functional block at the bottom imports the real main.js with the
// app's three bare imports mapped to inert stubs (a temp home, a byte-faithful exec, a
// recording element tree) so refresh(), open() and render() run against simulated session
// files — a new message raises the badge and the Nieuw section, a click clears them at once.

import test, { after } from "node:test";
import assert from "node:assert/strict";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

import { extractSessionMessages } from "../../herdr-mods/chat/chat.mjs";
import {
	BASELINE_MARK,
	SCAN_VERSION,
	SEEN_VERSION,
	SPINNER_FRAMES,
	advanceMessageCount,
	applyScanChunk,
	bossSessionPath,
	bossTabId,
	bossTerminal,
	boundedChunk,
	chatRows,
	chatTerminal,
	chatTabId,
	chatViewed,
	clickPlan,
	dropStaleReads,
	isAiAgent,
	isErrored,
	isShell,
	isWaiting,
	isWorking,
	dirnameOf,
	messageCount,
	migrateSeenFile,
	newScan,
	newestSessionName,
	nextScanLimit,
	openReadPlan,
	overlegNavPlan,
	parseBaselineOutput,
	parseChatRead,
	parseChatSeen,
	parseScanFile,
	parseSeenFile,
	readCountOf,
	recordForSpace,
	resumeEntryFile,
	resumeSessionPath,
	rowLabel,
	scanFromBaseline,
	seenCountOf,
	serializeScanFile,
	serializeSeenFile,
	sessionMessages,
	sessionsDirFor,
	spaceActiveCount,
	spaceErrored,
	spaceTerminalIds,
	spaceWorking,
	spaceWorkingCount,
	spinnerFrame,
	syncSeen,
	unreadCount,
	unreadRows,
	utf8Length,
	withInitialRead,
	withOpenRead,
} from "../../herdr-mods/chats/chats.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const MAIN = readFileSync(`${HERE}../../herdr-mods/chats/main.js`, "utf8");
const HELPER = readFileSync(`${HERE}../../herdr-mods/chats/chats.mjs`, "utf8");
const MOD = JSON.parse(readFileSync(`${HERE}../../herdr-mods/chats/mod.json`, "utf8"));

const space = (id, name, tabs = [], extra = {}) => ({ id, name, named: true, index: 1, active: false, tabs, ...extra });
const tab = (id, name, extra = {}) => ({ id, name, index: 1, active: false, ...extra });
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
	assert.equal(spaceWorking(sp, rec, panes, [], [{ terminal: "t-boss", agent: "pi", status: "idle" }]), false);
	assert.equal(spaceWorking(sp, rec, panes, [{ terminal: "t-worker", agent: "pi", status: "working" }], []), true);
	// State/activity/phase are the other words herdr's agent list uses for the same thing.
	assert.equal(spaceWorking(sp, rec, panes, [{ address: "t-boss", agent: "pi", state: "thinking" }], []), true);
	assert.equal(spaceWorking(sp, rec, panes, [], [{ terminal: "t-boss", agent: "pi", activity: "busy" }]), true);
	// A working terminal in another space does not light this row.
	assert.equal(spaceWorking(sp, rec, panes, [{ terminal: "t-other", agent: "pi", status: "working" }], []), false);
	// An agent that names its space directly also counts.
	assert.equal(spaceWorking(sp, rec, [], [{ id: "a1", agent: "pi", spaceName: "harness", status: "working" }], []), true);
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

	// The Boss terminal and its herdr-resume entry are the second source for the session.
	const rec2 = record("sp-3", "discord", { terminals: ["t2r5"], chat_terminal: "t2r5" });
	assert.equal(chatTerminal(rec2, [], space("sp-3", "discord")), "t2r5");
	assert.equal(chatTerminal({ ...rec2, terminals: [], chat_terminal: "t-fallback" }, [], null), "t-fallback");
	assert.equal(resumeEntryFile("/home/mark", "t2r5"), "/home/mark/.pi/agent/herdr-resume/t2r5.json");
	assert.equal(resumeEntryFile("/home/mark", ""), "");
	assert.equal(resumeSessionPath({ session_path: " /tmp/boss.jsonl " }), "/tmp/boss.jsonl");
	assert.equal(resumeSessionPath({}), "");
	assert.equal(resumeSessionPath(null), "");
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

test("unread survives a hidden chat tab: the sidebar's own seen count drives badge and Nieuw section", () => {
	const rows = [
		{ id: "sp-harness", label: "harness" },
		{ id: "sp-jury", label: "jurysysteem" },
	];
	// Both chats seen at their old counts; the sidebar's seen file is the only unread truth.
	let seen = parseChatSeen(JSON.stringify({ "t-harness": 3, "t-jury": 5 }));
	const counts = { "sp-harness": 3, "sp-jury": 5 };
	// A hidden chat tab in another space polls and advances lastReadCount at once.
	let reads = { "t-harness": { lastReadCount: 3, unreadFrom: null } };
	const unreadOf = (row) =>
		unreadCount(counts[row.id] ?? 0, seenCountOf(seen, row.id === "sp-harness" ? "t-harness" : "t-jury"));

	assert.deepEqual(unreadRows(rows, unreadOf), [], "nothing unread: the Nieuw section is gone");

	// A new message lands in the harness Boss chat while the window is on another space.
	counts["sp-harness"] = 4;
	reads = { "t-harness": { lastReadCount: 4, unreadFrom: 3 } };
	assert.equal(
		unreadOf(rows[0]),
		1,
		"the chat mod's lastReadCount=4 does not hide the new message: the sidebar's seen count still says 1",
	);
	assert.equal(unreadOf(rows[1]), 0);
	assert.deepEqual(
		unreadRows(rows, unreadOf).map((row) => row.id),
		["sp-harness"],
		"only the space with unread messages sits in the Nieuw section",
	);

	// Clicking that row opens it: seen moves to 4, lastReadCount to 4, unreadFrom to 3.
	const opened = openReadPlan(reads, seen, "t-harness", counts["sp-harness"]);
	seen = { ...seen, "t-harness": 4 };
	reads = opened.reads;
	assert.equal(opened.unreadFrom, 3, "the chat opens on the first unread message");
	assert.deepEqual(reads["t-harness"], { lastReadCount: 4, unreadFrom: 3 });
	assert.equal(unreadOf(rows[0]), 0, "the badge clears at once on click");
	assert.deepEqual(unreadRows(rows, unreadOf), [], "the Nieuw section disappears when nothing is unread");

	// Opening again with no new messages clears the marker; first sight starts caught up.
	assert.equal(openReadPlan(reads, seen, "t-harness", 4).unreadFrom, null);
	const first = syncSeen({}, "t-new", 7);
	assert.deepEqual(first, { seen: { "t-new": 7 }, changed: true });
	assert.equal(syncSeen(first.seen, "t-new", 9).changed, false, "a known chat keeps its old seen count");
	assert.deepEqual(parseChatSeen("junk"), {});
	assert.deepEqual(parseChatSeen({ " t-x ": 3, bad: -1, worse: "x" }), { "t-x": 3 });
});

test("the sidebar renders no Nieuw section or unread/error badges; rows and read state stay", () => {
	assert.match(MAIN, /chats-seen\.json/);
	assert.match(MAIN, /SEEN_FILE/);
	assert.match(MAIN, /syncSeen\(/);
	assert.match(MAIN, /persistSeen\(/);
	assert.match(MAIN, /openReadPlan\(/);
	assert.doesNotMatch(MAIN, /unreadRows\(/);
	assert.doesNotMatch(MAIN, /chats-new-section/);
	assert.doesNotMatch(MAIN, /child\("Nieuw"\)/);
	assert.doesNotMatch(MAIN, /-unread-|-error-/);
	assert.match(MAIN, /chats-activity-/, "the working activity count renders");
	const openStart = MAIN.indexOf("open(row, cx)");
	const openBody = MAIN.slice(openStart, MAIN.indexOf("run(command.name", openStart));
	assert.ok(openBody.includes("this.markRead(row, cx"), "opening still records read state");
});

test("silent: an errored worker is classified but no red error badge is rendered", () => {
	assert.equal(isErrored({ status: "error" }), true);
	assert.equal(isErrored({ status: "blocked" }), true);
	assert.equal(isErrored({ state: "failed" }), true);
	assert.equal(isErrored({ status: "working" }), false);
	assert.equal(isErrored({}), false);
	assert.equal(isErrored(null), false);
	assert.doesNotMatch(MAIN, /spaceErrored\(/);
	assert.doesNotMatch(MAIN, /-error-/);
	assert.doesNotMatch(MAIN, /child\("error"\)/);
});

test("incremental reads: byte offsets, folders and the mod's live follow hooks", () => {
	assert.equal(utf8Length("abc"), 3);
	assert.equal(utf8Length("é"), 2);
	assert.equal(utf8Length("😀"), 4);
	assert.equal(dirnameOf("/home/mark/.pi/agent/sessions/x/s.jsonl"), "/home/mark/.pi/agent/sessions/x");
	assert.equal(dirnameOf("file.jsonl"), "");
	assert.deepEqual(advanceMessageCount({ count: 2, pending: "" }, ""), { count: 2, pending: "" });
	assert.deepEqual(advanceMessageCount(undefined, "\n"), { count: 0, pending: "" });
	assert.deepEqual(parseBaselineOutput('{"count":3,"offset":40,"pending":"x"}'), { count: 3, offset: 40, pending: "x" });
	assert.equal(parseBaselineOutput("not json"), null);
	assert.equal(parseBaselineOutput('{"count":-1,"offset":1}'), null);
	assert.equal(parseBaselineOutput('{"count":1,"offset":0}'), null);
	const base = scanFromBaseline("/tmp/s.jsonl", { count: 7, offset: 101, pending: "" });
	assert.deepEqual(base, { file: "/tmp/s.jsonl", offset: 101, count: 7, pending: "", target: 100, baselineDone: true, baseline: 7 });
	const scanText = serializeScanFile({ "t-a": base, "bad": { file: "" } });
	assert.deepEqual(parseScanFile(scanText), { version: SCAN_VERSION, states: { "t-a": base } });
	assert.deepEqual(parseScanFile("junk"), { version: null, states: {} }, "an unreadable file restarts cleanly");
	assert.deepEqual(parseScanFile(JSON.stringify({ "t-a": base })), { version: null, states: {} }, "a versionless file is ignored");
});

test("the sidebar has a working-AI spinner and an animation timer that only repaints while active", () => {
	assert.match(MAIN, /const SPIN_MS = 120/);
	assert.match(MAIN, /this\.spinTick = 0/);
	assert.match(MAIN, /cx\.timer\.every\(SPIN_MS, \(cx\) => \{/);
	assert.match(MAIN, /if \(!this\.anyWorking\(\)\) return;/);
	assert.match(MAIN, /spinnerFrame\(this\.spinTick\)/);
	assert.match(MAIN, /chats-activity-/);
	assert.equal(spinnerFrame(0), SPINNER_FRAMES[0]);
	assert.equal(spinnerFrame(SPINNER_FRAMES.length), SPINNER_FRAMES[0]);
});

test("the mod: rows, activity and the separate Overleg route stay, without unwanted badges or Nieuw", () => {
	assert.match(MAIN, /\bagents\b/);
	assert.match(MAIN, /\bterminals\b/);
	assert.match(MAIN, /chatRows\(this\.spaces, this\.records\)/);
	assert.match(MAIN, /clickPlan\(/, "Todo keeps its own chat route");
	assert.match(MAIN, /overlegNavPlan\(/);
	assert.match(MAIN, /spaceActiveCount\(/);
	assert.match(MAIN, /chat-read\.json/);
	assert.match(MAIN, /writeTextFile\(READ_FILE/);
	assert.match(MAIN, /parseChatRead\(/);
	assert.match(MAIN, /withInitialRead\(/);
	assert.match(MAIN, /openReadPlan\(/);
	assert.match(MAIN, /bossTerminal\(row\.record/);
	assert.match(MAIN, /applyScanChunk\(/);
	assert.match(HELPER, /advanceMessageCount\(/);
	assert.match(MAIN, /watchFolder\(/);
	assert.match(MAIN, /refreshLater\(/);
	assert.match(MAIN, /dirnameOf\(/);
	assert.match(MAIN, /markRead\(row, cx\)/);
	assert.doesNotMatch(MAIN, /spaceErrored\(|unreadRows\(|-unread-|-error-|chats-new-section|child\("Nieuw"\)/);
	assert.doesNotMatch(MAIN, /"Agents"/, "the panel is Chats, never a second heading");
});



// ---------------------------------------------------------------------------
// Functional paths: the real mod module (`main.js`) loaded under plain node
// with the app's three bare imports stubbed, driven against simulated session
// files in a temp home. No regex pins: `refresh()`, `open()` and `render()`
// run as they do in the app, and the rendered tree is read back.

function treeElement(tag) {
	const self = { tag, props: {}, kids: [], parent: null };
	const add = (list) => {
		for (const kid of list) {
			if (typeof kid === "string" || typeof kid === "number") {
				self.kids.push(String(kid));
				continue;
			}
			if (kid && typeof kid === "object" && Array.isArray(kid.kids)) {
				kid.parent = self;
				self.kids.push(kid);
			}
		}
	};
	const proxy = new Proxy(self, {
		get(target, prop) {
			if (typeof prop === "symbol") return target[prop];
			if (prop === "then" || prop === "constructor" || prop === "toJSON") return undefined;
			if (prop === "kids" || prop === "props" || prop === "parent" || prop === "tag") return target[prop];
			return (...args) => {
				if (prop === "child" || prop === "children") {
					add(prop === "child" ? args.slice(0, 1) : args[0] || []);
					return proxy;
				}
				if (prop === "when") {
					if (args[0]) args[1](proxy);
					return proxy;
				}
				target.props[prop] = args.length === 1 ? args[0] : args;
				return proxy;
			};
		},
	});
	return proxy;
}

function walkTree(node, visit) {
	if (!node || typeof node !== "object") return;
	visit(node);
	for (const kid of node.kids) walkTree(kid, visit);
}

const treeIds = (root) => {
	const ids = [];
	walkTree(root, (node) => {
		if (node.props?.id) ids.push(String(node.props.id));
	});
	return ids;
};

const treeTexts = (root) => {
	const out = [];
	walkTree(root, (node) => {
		for (const kid of node.kids) if (typeof kid === "string") out.push(kid);
	});
	return out;
};

const byId = (root, id) => {
	let found = null;
	walkTree(root, (node) => {
		if (node.props?.id === id) found = node;
	});
	return found;
};

const TMP = mkdtempSync(path.join(os.tmpdir(), "chats-sidebar-"));
after(() => {
	try {
		rmSync(TMP, { recursive: true, force: true });
	} catch {
		// a temp dir already gone never fails the suite
	}
});

const stub = {
	home: TMP,
	runs: [],
	watched: [],
	element: treeElement,
	spaces: [],
	panes: [],
	agents: [],
	terminals: [],
	execCalls: [],
	chunks: [],
	bytesRead: 0,
	baselineCalls: 0,
	failBaseline: false,
	api: null,
};
globalThis.__chatsStub = stub;

function fakeExec() {
	return async (command, args = []) => {
		stub.execCalls.push({ command, args });
		if (command === "ls" && args[0] === "-1") {
			try {
				return { code: 0, stdout: `${readdirSync(args[1]).join("\n")}\n` };
			} catch {
				return { code: 1, stdout: "" };
			}
		}
		if (command === "wc" && args[0] === "-c") {
			try {
				return { code: 0, stdout: `${statSync(args[1]).size} ${args[1]}\n` };
			} catch {
				return { code: 1, stdout: "" };
			}
		}
		if (command === "sh" && args[2] === BASELINE_MARK) {
			// sh -c <baseline script> chats-baseline <file>: one host exec counting the whole file.
			stub.baselineCalls++;
			if (stub.failBaseline) return { code: 127, stdout: "" };
			const file = args[3];
			try {
				const text = readFileSync(file, "utf8");
				const cut = text.lastIndexOf("\n");
				const head = cut < 0 ? "" : text.slice(0, cut);
				const pending = cut < 0 ? text : text.slice(cut + 1);
				const bytesConsumed = cut < 0 ? 0 : Buffer.byteLength(head, "utf8") + 1;
				return {
					code: 0,
					stdout: JSON.stringify({
						count: extractSessionMessages(head).length,
						offset: bytesConsumed + 1,
						pending,
					}),
				};
			} catch {
				return { code: 1, stdout: "" };
			}
		}
		if (command === "sh") {
			// sh -c 'tail -c +"$1" "$2" | head -c "$3"' sh <offset> <file> <limit>
			const offset = Math.max(1, Number(args[3]));
			const file = args[4];
			const limit = Math.max(1, Number(args[5]));
			try {
				const buffer = readFileSync(file);
				const slice = buffer.subarray(offset - 1, offset - 1 + limit);
				stub.chunks.push({ offset, limit, got: slice.length });
				stub.bytesRead += slice.length;
				return { code: 0, stdout: slice.toString("utf8") };
			} catch {
				return { code: 1, stdout: "" };
			}
		}
		return { code: 1, stdout: "" };
	};
}

stub.api = {
	spaces: () => stub.spaces,
	panes: () => stub.panes,
	agents: () => stub.agents,
	terminals: () => stub.terminals,
	exec: fakeExec(),
	readTextFile: async (file) => readFileSync(file, "utf8"),
	writeTextFile: async (file, text, expected) => {
		if (expected !== null && expected !== undefined) {
			const current = existsSync(file) ? readFileSync(file, "utf8") : "";
			if (current !== expected) throw new Error("conflict");
		}
		writeFileSync(file, text);
		return true;
	},
	watchFolder: () => () => {},
};

const stubs = new Map([
	["gpui-kit", "data:text/javascript," + encodeURIComponent(`const s = globalThis.__chatsStub; export class View {} export const div = () => s.element("div");`)],
	[
		"gpui-base",
		"data:text/javascript," +
			encodeURIComponent(
				`const s = globalThis.__chatsStub; export const v_flex = () => s.element("v_flex"); export const h_flex = () => s.element("h_flex"); export class ScrollHandle {}`,
			),
	],
	[
		"herdr",
		"data:text/javascript," +
			encodeURIComponent(
				[
					"const s = globalThis.__chatsStub;",
					"export const theme = () => new Proxy({}, { get: (t, k) => String(k) });",
					"export const home = () => s.home;",
					"export const checking = () => false;",
					"export const spaces = () => s.api.spaces();",
					"export const panes = () => s.api.panes();",
					"export const agents = () => s.api.agents();",
					"export const terminals = () => s.api.terminals();",
					"export const exec = (c, a, o) => s.api.exec(c, a, o);",
					"export const run = (n, a) => s.runs.push({ name: n, args: a });",
					"export const readTextFile = (f) => s.api.readTextFile(f);",
					"export const writeTextFile = (f, t, e) => s.api.writeTextFile(f, t, e);",
					"export const watchFolder = (p, cb) => { s.watched.push(p); return () => {}; };",
					"export const nextCommand = () => new Promise(() => {});",
				].join("\n"),
			),
	],
]);
const loader =
	"const stubs = " +
	JSON.stringify(Object.fromEntries(stubs)) +
	";\nexport async function resolve(specifier, context, next) { const url = stubs[specifier]; if (url) return { url, format: \"module\", shortCircuit: true }; return next(specifier, context); }\n";
register("data:text/javascript," + encodeURIComponent(loader));

const { default: ChatsMod } = await import("../../herdr-mods/chats/main.js");

const STATE_DIR = `${TMP}/.pi/state`;
const READ_PATH = `${STATE_DIR}/chat-read.json`;
const SEEN_PATH = `${STATE_DIR}/chats-seen.json`;
const SCAN_PATH = `${STATE_DIR}/chats-scan.json`;
const SPACES_PATH = `${STATE_DIR}/spaces`;

const msg = (role, text) =>
	JSON.stringify({ type: "message", timestamp: "2026-12-21T10:00:00Z", message: { role, content: [{ type: "text", text }] } });
const toolNoise = () => JSON.stringify({ type: "message", message: { role: "toolResult", content: [{ type: "text", text: "x" }] } });

function resetEnv() {
	rmSync(STATE_DIR, { recursive: true, force: true });
	rmSync(`${TMP}/.pi/agent/herdr-resume`, { recursive: true, force: true });
	rmSync(`${TMP}/.pi/agent/sessions`, { recursive: true, force: true });
	mkdirSync(SPACES_PATH, { recursive: true });
	stub.runs = [];
	stub.watched = [];
	stub.execCalls = [];
	stub.chunks = [];
	stub.bytesRead = 0;
	stub.baselineCalls = 0;
	stub.failBaseline = false;
	stub.spaces = [];
	stub.panes = [];
	stub.agents = [];
	stub.terminals = [];
}

/** Two spaces (harness, jury) with their Boss sessions on disk, as the app has them. */
function twoSpaceEnv() {
	resetEnv();
	const sessionA = `${STATE_DIR}/session-a.jsonl`;
	const sessionB = `${STATE_DIR}/session-b.jsonl`;
	writeFileSync(sessionA, `${msg("user", "hoi")}\n${msg("assistant", "hallo")}\n`);
	writeFileSync(sessionB, `${msg("user", "eerste")}\n`);
	for (const [slug, id, name, terminal, tab, session] of [
		["harness", "sp-a", "harness", "t-a", "tb-a", sessionA],
		["jury", "sp-b", "jury", "t-b", "tb-b", sessionB],
	]) {
		mkdirSync(`${SPACES_PATH}/${slug}`, { recursive: true });
		writeFileSync(
			`${SPACES_PATH}/${slug}/space.json`,
			JSON.stringify({ id, name, boss: "Boss", uberboss_tab: tab, terminals: [terminal], boss_argv: ["pi", "--session", session] }),
		);
	}
	stub.spaces = [
		{ id: "sp-a", name: "harness", active: false, tabs: [{ id: "tb-a", name: "Boss" }] },
		{ id: "sp-b", name: "jury", active: false, tabs: [{ id: "tb-b", name: "Boss" }] },
	];
	stub.panes = [
		{ pane: "pa", terminal: "t-a", tab: "tb-a" },
		{ pane: "pb", terminal: "t-b", tab: "tb-b" },
	];
	return { sessionA, sessionB };
}

function makeContext() {
	const pending = [];
	const cx = {
		spawn(fn) {
			const result = fn(cx);
			if (result && typeof result.then === "function") pending.push(result);
			return result;
		},
		timer: { every() {} },
		notify() {},
	};
	cx.settle = async () => {
		for (let round = 0; round < 100; round++) {
			const batch = pending.splice(0);
			if (batch.length === 0) break;
			await Promise.allSettled(batch);
		}
	};
	return cx;
}

function makeView(cx) {
	const view = Object.create(ChatsMod.prototype);
	Object.assign(view, {
		handle: null,
		spaces: [],
		panes: [],
		agents: [],
		terminals: [],
		records: [],
		reads: {},
		readsRaw: null,
		readWrites: 0,
		seen: {},
		seenRaw: null,
		seenWrites: 0,
		spinTick: 0,
		navGeneration: 0,
		counts: {},
		sessionFiles: {},
		sessionStates: {},
		scanRaw: null,
		scanWrites: 0,
		scanPending: false,
		scanLoaded: false,
		scanDirty: false,
		watchedDirs: new Set(),
		unwatchers: [],
		activeSeen: new Set(),
		activeInit: false,
		refreshing: false,
		refreshQueued: false,
		migratedSeen: false,
		_cx: cx,
		_later: null,
		error: "",
	});
	return view;
}

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const rows = (view) => chatRows(view.spaces, view.records);
const rowOf = (view, id) => rows(view).find((row) => row.id === id);

test("functional: a new message raises no sidebar badge or Nieuw section; opening the row still works", async () => {
	const { sessionB } = twoSpaceEnv();
	const cx = makeContext();
	const view = makeView(cx);
	view.refresh(cx);
	await cx.settle();
	assert.ok(!treeIds(view.render(cx)).includes("chats-new-section"), "no unread messages: no Nieuw section");

	const full = readFileSync(sessionB, "utf8");
	assert.equal(view.counts["sp-b"], extractSessionMessages(full).length);

	appendFileSync(sessionB, `${msg("assistant", "nieuw bericht")}\n`);
	view.refresh(cx);
	await cx.settle();
	assert.equal(view.counts["sp-b"], extractSessionMessages(readFileSync(sessionB, "utf8")).length);

	const tree = view.render(cx);
	const ids = treeIds(tree);
	for (const prefix of ["chats-new-section", "chats-activity-", "chats-unread-", "chats-error-"]) {
		assert.equal(ids.some((id) => id === prefix || id.startsWith(prefix)), false, `${prefix} stays absent`);
	}
	assert.ok(ids.includes("chats-row-0") && ids.includes("chats-row-1"), "space rows stay visible");
	assert.ok(treeTexts(tree).includes("harness") && treeTexts(tree).includes("jury"));

	const rowB = rowOf(view, "sp-b");
	view.open(rowB, cx);
	await cx.settle();
	assert.ok(stub.runs.some((call) => call.name === "space.select" && call.args.id === "sp-b"), "the click selects the space");
	assert.ok(stub.watched.length > 0, "session folders are watched for live updates");
	assert.equal(readJson(SEEN_PATH).__version, SEEN_VERSION);
	assert.ok(readJson(READ_PATH), "clicking still records read state");
});

test("functional: lastReadCount is not rewritten while a chat is not opened, and an active space reads new messages at once", async () => {
	const { sessionA, sessionB } = twoSpaceEnv();
	const cx = makeContext();
	const view = makeView(cx);
	view.refresh(cx);
	await cx.settle();

	const beforeReads = readFileSync(READ_PATH, "utf8");
	const beforeSeen = readFileSync(SEEN_PATH, "utf8");

	// Three polls with no new messages: neither file may move.
	for (let i = 0; i < 3; i++) {
		view.refresh(cx);
		await cx.settle();
	}
	assert.equal(readFileSync(READ_PATH, "utf8"), beforeReads, "chat-read.json is not rewritten on idle polls");
	assert.equal(readFileSync(SEEN_PATH, "utf8"), beforeSeen, "chats-seen.json is not rewritten on idle polls");

	// harness becomes the active space; a new message arrives in harness while it is active.
	stub.spaces = stub.spaces.map((space) => ({ ...space, active: space.id === "sp-a" }));
	view.refresh(cx);
	await cx.settle();
	appendFileSync(sessionA, `${msg("assistant", "antwoord")}\n`);

	// A transient empty spaces() answer (the app restarting) must not reset the active set and
	// silently mark the active space read on the next poll.
	stub.spaces = [];
	view.refresh(cx);
	await cx.settle();
	stub.spaces = [
		{ id: "sp-a", name: "harness", active: true, tabs: [{ id: "tb-a", name: "Boss" }] },
		{ id: "sp-b", name: "jury", active: false, tabs: [{ id: "tb-b", name: "Boss" }] },
	];
	view.refresh(cx);
	await cx.settle();

	assert.equal(view.unreadFor(rowOf(view, "sp-a")), 0, "a new message in the active space is read at once, no badge");
	assert.ok(!treeIds(view.render(cx)).includes("chats-new-section"), "the active space never enters the Nieuw section while viewed");
	assert.equal(readJson(SEEN_PATH)["t-a"], 3, "the seen count advances to the total while the chat is active");
	assert.deepEqual(readJson(READ_PATH)["t-a"], { lastReadCount: 3, unreadFrom: 2 }, "only the genuinely new message is marked unread-from");

	// Switching away and back keeps it read with no new badge or rewrite of the marker.
	stub.spaces = stub.spaces.map((space) => ({ ...space, active: space.id === "sp-b" }));
	view.refresh(cx);
	await cx.settle();
	stub.spaces = stub.spaces.map((space) => ({ ...space, active: space.id === "sp-a" }));
	view.refresh(cx);
	await cx.settle();
	assert.equal(view.unreadFor(rowOf(view, "sp-a")), 0);
	assert.deepEqual(readJson(READ_PATH)["t-a"], { lastReadCount: 3, unreadFrom: 2 });

	// After an explicit open set unreadFrom, the next poll with the space active keeps it.
	appendFileSync(sessionB, `${msg("user", "vraag")}\n`);
	view.refresh(cx);
	await cx.settle();
	const rowB = rowOf(view, "sp-b");
	view.open(rowB, cx);
	await cx.settle();
	assert.deepEqual(readJson(READ_PATH)["t-b"], { lastReadCount: 2, unreadFrom: 1 });
	stub.spaces = stub.spaces.map((space) => ({ ...space, active: space.id === "sp-b" }));
	view.refresh(cx);
	await cx.settle();
	assert.deepEqual(readJson(READ_PATH)["t-b"], { lastReadCount: 2, unreadFrom: 1 }, "the open marker is not wiped by the active-space poll");
});

test("functional: a big session gets its baseline from one host exec on the first poll, then only the tail is read", async () => {
	resetEnv();
	const big = `${STATE_DIR}/session-big.jsonl`;
	const totalMessages = 14000;
	const lines = [];
	for (let i = 0; i < totalMessages; i++) {
		lines.push(msg(i % 2 ? "assistant" : "user", `bericht ${i} ${"x".repeat(120)}`));
		if (i % 5 === 0) lines.push(toolNoise());
	}
	writeFileSync(big, `${lines.join("\n")}\n`);
	const size = statSync(big).size;
	assert.ok(size > 3 * 1024 * 1024, "the fixture is far bigger than one tick's byte budget");

	mkdirSync(`${SPACES_PATH}/big`, { recursive: true });
	writeFileSync(
		`${SPACES_PATH}/big/space.json`,
		JSON.stringify({ id: "sp-big", name: "big", boss: "Boss", uberboss_terminals: [], terminals: ["t-big"], boss_argv: ["pi", "--session", big] }),
	);
	stub.spaces = [{ id: "sp-big", name: "big", active: false, tabs: [{ id: "tb-big", name: "Boss" }] }];
	stub.panes = [{ pane: "pbig", terminal: "t-big", tab: "tb-big" }];

	const cx = makeContext();
	const view = makeView(cx);
	view.refresh(cx);
	await cx.settle();

	// First poll: one baseline exec, no chunk scan, the count and its badge-ready state at once.
	assert.equal(stub.baselineCalls, 1, "one host exec computes the baseline");
	assert.equal(stub.bytesRead, 0, "no byte chunk is read for the baseline");
	assert.equal(view.counts["sp-big"], totalMessages, "the count is known on the first poll, not after minutes of ticks");
	assert.equal(view.unreadFor(rowOf(view, "sp-big")), 0, "history at discovery is seeded seen, no badge");
	assert.equal(readJson(SEEN_PATH)["t-big"], totalMessages, "seen is seeded at the real count, never zero");
	assert.equal(readJson(READ_PATH)["t-big"].lastReadCount, totalMessages);
	const scan = readJson(SCAN_PATH);
	assert.equal(scan.__version, SCAN_VERSION);
	assert.equal(scan["sp-big"].baselineDone, true, "the baseline is persisted as done");
	assert.equal(scan["sp-big"].offset - 1, size, "the persisted offset is the file size");
	assert.equal(scan["sp-big"].count, totalMessages);
	assert.equal(scan["sp-big"].file, big);

	// A new message appended after the baseline raises the badge, and one poll reads only the tail.
	stub.bytesRead = 0;
	stub.chunks = [];
	appendFileSync(big, `${msg("assistant", "na de scan")}\n`);
	view.refresh(cx);
	await cx.settle();
	assert.equal(view.counts["sp-big"], totalMessages + 1);
	assert.equal(view.unreadFor(rowOf(view, "sp-big")), 1, "the new message raises the badge");
	assert.ok(stub.bytesRead < 1024, "only the appended bytes are read after the baseline, not the whole file again");
	assert.equal(stub.baselineCalls, 1, "no second baseline exec for an unchanged history");

	const tree = view.render(cx);
	assert.ok(!treeIds(tree).includes("chats-new-section"), "silent: no Nieuw section renders");
});

test("functional: without a working host runtime the baseline falls back to bounded chunks in a bounded number of polls", async () => {
	resetEnv();
	stub.failBaseline = true;
	const big = `${STATE_DIR}/session-big.jsonl`;
	const totalMessages = 14000;
	const lines = [];
	for (let i = 0; i < totalMessages; i++) {
		lines.push(msg(i % 2 ? "assistant" : "user", `bericht ${i} ${"x".repeat(120)}`));
		if (i % 5 === 0) lines.push(toolNoise());
	}
	writeFileSync(big, `${lines.join("\n")}\n`);
	assert.ok(statSync(big).size > 3 * 1024 * 1024, "the fixture is bigger than one tick's byte budget");

	mkdirSync(`${SPACES_PATH}/big`, { recursive: true });
	writeFileSync(
		`${SPACES_PATH}/big/space.json`,
		JSON.stringify({ id: "sp-big", name: "big", boss: "Boss", uberboss_terminals: [], terminals: ["t-big"], boss_argv: ["pi", "--session", big] }),
	);
	stub.spaces = [{ id: "sp-big", name: "big", active: false, tabs: [{ id: "tb-big", name: "Boss" }] }];
	stub.panes = [{ pane: "pbig", terminal: "t-big", tab: "tb-big" }];

	const cx = makeContext();
	const view = makeView(cx);
	view.refresh(cx);
	await cx.settle();

	assert.equal(stub.baselineCalls, 1, "the baseline exec was tried once");
	assert.ok(stub.chunks.length > 1, "the fallback reads the file in several chunks");
	assert.ok(stub.chunks.every((chunk) => chunk.got <= 128 * 1024), "no chunk read is larger than the chunk cap");
	assert.ok(stub.bytesRead <= 2 * 1024 * 1024 + 128 * 1024, "one poll reads at most its byte budget");
	assert.equal(view.counts["sp-big"], undefined, "the count stays unknown while the fallback baseline runs");
	assert.equal(view.unreadFor(rowOf(view, "sp-big")), 0, "an unknown count shows no badge");
	assert.ok(!existsSync(SEEN_PATH) || !("t-big" in readJson(SEEN_PATH)), "an unknown count never seeds a zero seen entry");
	assert.ok(!existsSync(READ_PATH) || !("t-big" in readJson(READ_PATH)), "an unknown count never writes a zero read record");

	// Clicking while the count is unknown must not write a bogus zero read record either.
	view.open(rowOf(view, "sp-big"), cx);
	await cx.settle();
	assert.ok(!existsSync(READ_PATH) || !("t-big" in readJson(READ_PATH)), "no zero read record while the count is unknown");

	let polls = 0;
	while (view.counts["sp-big"] === undefined && polls < 40) {
		view.refresh(cx);
		await cx.settle();
		polls++;
	}
	assert.ok(polls < 40, "the fallback baseline scan completes in a bounded number of polls");
	assert.equal(view.counts["sp-big"], totalMessages, "the count matches the chat mod's visible messages");
	assert.equal(view.unreadFor(rowOf(view, "sp-big")), 0, "history at discovery is not unread");
	assert.equal(readJson(SCAN_PATH)["sp-big"].baselineDone, true, "the chunked baseline is persisted as done");
});

test("functional: persisted scan state survives a reload and is not rescanned from byte 1", async () => {
	resetEnv();
	const big = `${STATE_DIR}/session-big.jsonl`;
	const totalMessages = 14000;
	const lines = [];
	for (let i = 0; i < totalMessages; i++) {
		lines.push(msg(i % 2 ? "assistant" : "user", `bericht ${i} ${"x".repeat(120)}`));
	}
	writeFileSync(big, `${lines.join("\n")}\n`);
	assert.ok(statSync(big).size > 3 * 1024 * 1024, "the fixture is larger than one tick's byte budget");

	mkdirSync(`${SPACES_PATH}/big`, { recursive: true });
	writeFileSync(
		`${SPACES_PATH}/big/space.json`,
		JSON.stringify({ id: "sp-big", name: "big", boss: "Boss", uberboss_terminals: [], terminals: ["t-big"], boss_argv: ["pi", "--session", big] }),
	);
	stub.spaces = [{ id: "sp-big", name: "big", active: false, tabs: [{ id: "tb-big", name: "Boss" }] }];
	stub.panes = [{ pane: "pbig", terminal: "t-big", tab: "tb-big" }];

	const cx1 = makeContext();
	const first = makeView(cx1);
	first.refresh(cx1);
	await cx1.settle();
	assert.equal(first.counts["sp-big"], totalMessages);
	assert.equal(stub.baselineCalls, 1);

	// A mod reload or app restart: a brand-new view, empty in-memory state, the same home.
	stub.baselineCalls = 0;
	stub.chunks = [];
	stub.bytesRead = 0;
	appendFileSync(big, `${msg("assistant", "tijdens de herstart")}\n`);
	const cx2 = makeContext();
	const reloaded = makeView(cx2);
	reloaded.refresh(cx2);
	await cx2.settle();

	assert.equal(stub.baselineCalls, 0, "a reload resumes from the saved scan state, no new baseline exec");
	assert.ok(stub.chunks.length > 0, "only the appended tail is read");
	assert.ok(stub.bytesRead < 1024, "no chunk of the history is rescanned after a reload");
	assert.equal(reloaded.counts["sp-big"], totalMessages + 1, "the message that arrived during the restart is counted");
	assert.equal(reloaded.unreadFor(rowOf(reloaded, "sp-big")), 1, "it raises the badge after the reload");
});

test("functional: loading a persisted baselineDone:false partial state upgrades to one fast baseline on the first poll", async () => {
	resetEnv();
	const big = `${STATE_DIR}/session-big.jsonl`;
	const totalMessages = 14000;
	const lines = [];
	for (let i = 0; i < totalMessages; i++) {
		lines.push(msg(i % 2 ? "assistant" : "user", `bericht ${i} ${"x".repeat(120)}`));
		if (i % 5 === 0) lines.push(toolNoise());
	}
	writeFileSync(big, `${lines.join("\n")}\n`);
	const size = statSync(big).size;
	assert.ok(size > 3 * 1024 * 1024, "the fixture is far bigger than one tick's byte budget");

	mkdirSync(`${SPACES_PATH}/big`, { recursive: true });
	writeFileSync(
		`${SPACES_PATH}/big/space.json`,
		JSON.stringify({ id: "sp-big", name: "big", boss: "Boss", uberboss_terminals: [], terminals: ["t-big"], boss_argv: ["pi", "--session", big] }),
	);
	stub.spaces = [{ id: "sp-big", name: "big", active: false, tabs: [{ id: "tb-big", name: "Boss" }] }];
	stub.panes = [{ pane: "pbig", terminal: "t-big", tab: "tb-big" }];

	// What the interrupted chunk scan left behind: a pre-baseline partial state for this space.
	writeFileSync(
		SCAN_PATH,
		JSON.stringify({
			__version: SCAN_VERSION,
			"sp-big": { file: big, offset: 64 * 1024 + 1, count: 120, pending: "", target: size, baselineDone: false, baseline: 0 },
		}),
	);

	const cx = makeContext();
	const view = makeView(cx);
	view.refresh(cx);
	await cx.settle();

	assert.equal(stub.baselineCalls, 1, "the legacy partial state triggers one host baseline exec");
	assert.equal(stub.bytesRead, 0, "no 64KB chunks are read for the upgrade");
	assert.equal(view.counts["sp-big"], totalMessages, "the true count is reported on the first poll");
	assert.equal(view.unreadFor(rowOf(view, "sp-big")), 0, "history at discovery is seeded seen, no badge");
	const scan = readJson(SCAN_PATH);
	assert.equal(scan["sp-big"].baselineDone, true, "the upgraded baseline is persisted as done");
	assert.equal(scan["sp-big"].offset - 1, size, "the persisted offset is the file size");
	assert.equal(scan["sp-big"].count, totalMessages);
	assert.equal(scan["sp-big"].file, big);

	// A message appended afterwards is still counted from the tail, raising the badge.
	stub.bytesRead = 0;
	stub.chunks = [];
	appendFileSync(big, `${msg("assistant", "na de upgrade")}\n`);
	view.refresh(cx);
	await cx.settle();
	assert.equal(stub.baselineCalls, 1, "no second baseline exec for an unchanged history");
	assert.equal(view.counts["sp-big"], totalMessages + 1);
	assert.equal(view.unreadFor(rowOf(view, "sp-big")), 1, "the appended message raises the badge");
	assert.ok(stub.bytesRead < 1024, "only the appended tail is read after the upgrade");
});

test("functional: legacy partial scan states for several spaces all upgrade without a full rescan", async () => {
	resetEnv();
	const specs = [];
	for (const [slug, id, terminal, tab] of [
		["big-a", "sp-big-a", "t-big-a", "tb-big-a"],
		["big-b", "sp-big-b", "t-big-b", "tb-big-b"],
	]) {
		const file = `${STATE_DIR}/session-${slug}.jsonl`;
		const lines = [];
		for (let i = 0; i < 200; i++) lines.push(msg(i % 2 ? "assistant" : "user", `bericht ${i}`));
		writeFileSync(file, `${lines.join("\n")}\n`);
		const size = statSync(file).size;
		mkdirSync(`${SPACES_PATH}/${slug}`, { recursive: true });
		writeFileSync(
			`${SPACES_PATH}/${slug}/space.json`,
			JSON.stringify({ id, name: slug, boss: "Boss", uberboss_terminals: [], terminals: [terminal], boss_argv: ["pi", "--session", file] }),
		);
		specs.push({ id, terminal, tab, file, size });
	}
	stub.spaces = specs.map((spec) => ({ id: spec.id, name: spec.id, active: false, tabs: [{ id: spec.tab, name: "Boss" }] }));
	stub.panes = specs.map((spec) => ({ pane: `p-${spec.id}`, terminal: spec.terminal, tab: spec.tab }));
	const states = { __version: SCAN_VERSION };
	for (const spec of specs) {
		states[spec.id] = { file: spec.file, offset: 1, count: 0, pending: "", target: spec.size, baselineDone: false, baseline: 0 };
	}
	writeFileSync(SCAN_PATH, JSON.stringify(states));

	const cx = makeContext();
	const view = makeView(cx);
	view.refresh(cx);
	await cx.settle();

	assert.equal(stub.baselineCalls, 2, "one baseline exec per partial space, within the per-tick cap");
	assert.equal(stub.bytesRead, 0, "neither space is rescanned from byte 1");
	for (const spec of specs) assert.equal(view.counts[spec.id], 200, `${spec.id} reports its true count at once`);
	const scan = readJson(SCAN_PATH);
	for (const spec of specs) assert.equal(scan[spec.id].baselineDone, true, `${spec.id} is persisted as done`);
});

test("functional: a truncated session file resets the count instead of keeping a stale high count", async () => {
	resetEnv();
	const file = `${STATE_DIR}/session-trunc.jsonl`;
	writeFileSync(file, `${msg("user", "een")}\n${msg("assistant", "twee")}\n${msg("user", "drie")}\n${msg("assistant", "vier")}\n`);
	mkdirSync(`${SPACES_PATH}/trunc`, { recursive: true });
	writeFileSync(
		`${SPACES_PATH}/trunc/space.json`,
		JSON.stringify({ id: "sp-trunc", name: "trunc", boss: "Boss", uberboss_terminals: [], terminals: ["t-trunc"], boss_argv: ["pi", "--session", file] }),
	);
	stub.spaces = [{ id: "sp-trunc", name: "trunc", active: false, tabs: [{ id: "tb-trunc", name: "Boss" }] }];
	stub.panes = [{ pane: "ptrunc", terminal: "t-trunc", tab: "tb-trunc" }];

	const cx = makeContext();
	const view = makeView(cx);
	view.refresh(cx);
	await cx.settle();
	assert.equal(view.counts["sp-trunc"], 4, "the full file is counted");
	assert.equal(view.unreadFor(rowOf(view, "sp-trunc")), 0);

	// The session file is truncated and replaced by a shorter history.
	writeFileSync(file, `${msg("user", "opnieuw")}\n`);
	stub.baselineCalls = 0;
	view.refresh(cx);
	await cx.settle();
	assert.equal(stub.baselineCalls, 1, "the truncated file is baselined again");
	assert.equal(view.counts["sp-trunc"], 1, "the count resets to the new shorter file");
	assert.equal(view.unreadFor(rowOf(view, "sp-trunc")), 0, "a truncated history never turns into a bogus badge");
	assert.equal(readJson(SCAN_PATH)["sp-trunc"].count, 1, "the reset state is persisted");
	assert.equal(readJson(SEEN_PATH)["t-trunc"], 1, "seen is repaired to the new count, not stuck above it");

	// A new message in the truncated file still raises the badge.
	appendFileSync(file, `${msg("assistant", "nieuw")}\n`);
	view.refresh(cx);
	await cx.settle();
	assert.equal(view.counts["sp-trunc"], 2);
	assert.equal(view.unreadFor(rowOf(view, "sp-trunc")), 1);
});

test("functional: a v1 seen file with bogus zeros is migrated, and stale zero read records no longer open on an unread divider", async () => {
	const { sessionA, sessionB } = twoSpaceEnv();
	// What the interrupted whole-file build left behind: zero seen counts keyed by space and
	// terminal, and read records with lastReadCount 0 and no marker.
	writeFileSync(SEEN_PATH, JSON.stringify({ "sp-a": 0, "sp-b": 0, "t-a": 0, "t-b": 0 }, null, 2));
	writeFileSync(
		READ_PATH,
		JSON.stringify({ "t-a": { lastReadCount: 0, unreadFrom: null }, "t-b": { lastReadCount: 0, unreadFrom: null } }, null, 2),
	);

	const cx = makeContext();
	const view = makeView(cx);
	view.refresh(cx);
	await cx.settle();

	assert.equal(view.unreadFor(rowOf(view, "sp-a")), 0, "a migrated zero is not a whole history of unread messages");
	assert.equal(view.unreadFor(rowOf(view, "sp-b")), 0);
	const seen = readJson(SEEN_PATH);
	assert.equal(seen.__version, SEEN_VERSION);
	assert.equal(seen["t-a"], 2, "the real current count seeds the seen entry");
	assert.equal(seen["t-b"], 1);
	const reads = readJson(READ_PATH);
	assert.deepEqual(reads["t-a"], { lastReadCount: 2, unreadFrom: null }, "no divider at message 0 for a fully seen chat");
	assert.deepEqual(reads["t-b"], { lastReadCount: 1, unreadFrom: null });
	assert.ok(!treeIds(view.render(cx)).includes("chats-new-section"), "no unread section for fully seen chats");

	// A message arriving after the migration still raises the badge normally.
	appendFileSync(sessionA, `${msg("assistant", "nieuw")}\n`);
	view.refresh(cx);
	await cx.settle();
	assert.equal(view.unreadFor(rowOf(view, "sp-a")), 1);
});

test("helpers: versioned seen file, stale reads, chunk math and baseline boundary", () => {
	assert.deepEqual(parseSeenFile('{"__version":"v2","t-a":4}'), { version: SEEN_VERSION, seen: { "t-a": 4 } });
	assert.equal(parseSeenFile('{"t-a":4}').version, "v1");
	assert.equal(parseSeenFile("junk").version, "v1");
	const text = serializeSeenFile({ "t-a": 4 });
	assert.deepEqual(parseChatSeen(text), { "t-a": 4 }, "the version marker is not a count");
	assert.deepEqual(migrateSeenFile({ "t-a": 0, "t-b": 3 }, "v1"), { seen: { "t-b": 3 }, changed: true });
	assert.deepEqual(migrateSeenFile({ "t-a": 0, "t-b": 3 }, SEEN_VERSION), { seen: { "t-a": 0, "t-b": 3 }, changed: false });
	assert.deepEqual(dropStaleReads({ "t-a": { lastReadCount: 0, unreadFrom: null }, "t-b": { lastReadCount: 5, unreadFrom: 2 } }), {
		reads: { "t-b": { lastReadCount: 5, unreadFrom: 2 } },
		changed: true,
	});
	assert.equal(dropStaleReads({ "t-b": { lastReadCount: 5, unreadFrom: null } }).changed, false);

	// Chunk boundaries never split a line; the baseline is taken at the discovery size.
	assert.equal(boundedChunk("a\nb\npartial", false), "a\nb\n");
	assert.equal(boundedChunk("a\nb\npartial", true), "a\nb\npartial");
	assert.equal(boundedChunk("no newline", false), "no newline");
	const scan = newScan("/tmp/s.jsonl", 10);
	assert.deepEqual(scan, { file: "/tmp/s.jsonl", offset: 1, count: 0, pending: "", target: 10, baselineDone: false, baseline: 0 });
	const empty = newScan("/tmp/e.jsonl", 0);
	assert.equal(empty.baselineDone, true, "an empty file has its baseline at discovery");
	assert.equal(nextScanLimit(scan, 100, 8, 4), 4, "a chunk is capped by its chunk size");
	assert.equal(nextScanLimit(scan, 100, 8, 100), 8, "and by the tick's byte budget");
	assert.equal(nextScanLimit(scan, 6, 8, 100), 6, "and stops at the discovery boundary");
	const first = applyScanChunk(scan, "1234");
	assert.equal(first.bytes, 4);
	assert.equal(first.state.offset, 5);
	assert.equal(first.state.baselineDone, false, "the baseline is not done before the target byte");
	const second = applyScanChunk(first.state, "567890");
	assert.equal(second.state.baselineDone, true, "the baseline completes at the target byte");
	assert.equal(second.state.baseline, first.state.count);
	assert.equal(nextScanLimit(second.state, 12, 8, 4), 2, "after the baseline the appended bytes are read");
	// A line split across chunks counts once, when it completes.
	const splitScan = newScan("/tmp/x.jsonl", 0);
	const half = applyScanChunk(splitScan, `${msg("user", "in twee delen").slice(0, 20)}`);
	const rest = applyScanChunk(half.state, `${msg("user", "in twee delen").slice(20)}\n`);
	assert.equal(rest.state.count, 1);
	assert.equal(rest.state.pending, "");
});


test("functional: the real mod renders the spinner around the working AI count and hides it at zero and after working→idle", async () => {
	twoSpaceEnv();
	const cx = makeContext();
	const view = makeView(cx);
	view.refresh(cx);
	await cx.settle();

	let tree = view.render(cx);
	assert.equal(byId(tree, "chats-activity-0"), null, "zero working agents renders nothing");
	assert.equal(byId(tree, "chats-activity-1"), null, "zero working agents renders nothing on the other row");

	stub.panes = [
		{ pane: "pa", terminal: "t-a", tab: "tb-a" },
		{ pane: "pa2", terminal: "t-extra", tab: "tb-a" },
		{ pane: "pshell", terminal: "t-shell", tab: "tb-a" },
		{ pane: "pwait", terminal: "t-wait", tab: "tb-a" },
		{ pane: "pb", terminal: "t-b", tab: "tb-b" },
	];
	stub.agents = [
		{ terminal: "t-a", agent: "pi", status: "working" },
		{ terminal: "t-extra", agent: "claude", state: "busy" },
		{ terminal: "t-b", agent: "codex", status: "idle" },
	];
	stub.terminals = [
		{ terminal: "t-a", agent: "pi", status: "working" },
		{ terminal: "t-shell", agent: "pi", status: "working", kind: "shell" },
		{ terminal: "t-wait", agent: "pi", status: "working", waiting: true },
	];
	view.refresh(cx);
	await cx.settle();

	tree = view.render(cx);
	const activity = byId(tree, "chats-activity-0");
	assert.ok(activity, "a working row renders its activity count");
	const activityText = treeTexts(activity).join("");
	assert.ok(activityText.includes("2"), `overlap deduped and shells/waiting excluded: ${activityText}`);
	assert.ok(SPINNER_FRAMES.some((frame) => activityText.includes(frame)), "the count is wrapped in the spinner");
	assert.equal(byId(tree, "chats-activity-1"), null, "an idle row renders no activity");
	assert.equal(view.anyWorking(), true, "anyWorking sees the active row");

	// working -> idle: both working agents go idle; the old terminal working status for t-a must not linger.
	stub.agents = [
		{ terminal: "t-a", agent: "pi", status: "idle" },
		{ terminal: "t-extra", agent: "claude", status: "idle" },
		{ terminal: "t-b", agent: "codex", status: "idle" },
	];
	view.refresh(cx);
	await cx.settle();
	tree = view.render(cx);
	assert.equal(byId(tree, "chats-activity-0"), null, "working→idle hides the spinner");
	assert.equal(view.anyWorking(), false, "anyWorking is false after working→idle");

	// Spinner animation frames change only while there is activity.
	stub.agents = [{ terminal: "t-a", agent: "pi", status: "working" }];
	view.refresh(cx);
	await cx.settle();
	view.spinTick = 0;
	const frame0 = treeTexts(byId(view.render(cx), "chats-activity-0")).join("");
	view.spinTick = 1;
	const frame1 = treeTexts(byId(view.render(cx), "chats-activity-0")).join("");
	assert.notEqual(frame0, frame1, "an active count animates its spinner frames");
});

test("identity: rows stay in Herdr order and bind records by stable id only, never by name", () => {
	const spaces = [
		space("sp-miss", "zonder-record", []),
		space("sp-ren", "nieuwe-naam", [tab("tb-ov-ren", "Overleg")]),
		space("sp-1", "dubbel", [tab("tb-ov-1", "Overleg")]),
		space("sp-2", "dubbel", [tab("tb-ov-2", "Overleg")]),
		space("sp-stale", "stale", [tab("tb-boss-stale", "Boss")]),
	];
	const records = [
		{ id: "sp-oud", name: "zonder-record", overleg_tab: "tb-wrong" },
		record("sp-ren", "oude-naam", { overleg: "Overleg", overleg_tab: "tb-ov-ren" }),
		record("sp-1", "dubbel", { overleg_tab: "tb-ov-1" }),
		record("sp-2", "dubbel", { overleg_tab: "tb-ov-2" }),
		{ id: "sp-stale", name: "stale", overleg: "Overleg" },
	];
	const rows = chatRows(spaces, records);
	assert.deepEqual(
		rows.map((row) => row.id),
		["sp-miss", "sp-ren", "sp-1", "sp-2", "sp-stale"],
		"all live spaces stay in fixed spaces() order, also without a record",
	);
	assert.equal(rows[0].record, null, "a record with another id and the same name is never guessed");
	assert.equal(rows[0].label, "zonder-record");
	assert.equal(rows[1].label, "nieuwe-naam", "a rename is display; identity stays the stable record id");
	assert.equal(rows[1].record.id, "sp-ren");
	assert.equal(rows[2].record.id, "sp-1");
	assert.equal(rows[3].record.id, "sp-2");
	assert.deepEqual(overlegNavPlan({ space: rows[2].space, spaces, records, panes: [] }), [
		{ name: "space.select", args: { id: "sp-1" } },
		{ name: "tab.select", args: { id: "tb-ov-1" } },
	]);
	assert.equal(overlegNavPlan({ space: rows[3].space, spaces, records, panes: [] })[1].args.id, "tb-ov-2");
	assert.deepEqual(
		overlegNavPlan({ space: rows[4].space, spaces, records, panes: [] }),
		[{ name: "space.select", args: { id: "sp-stale" } }],
		"a name-only Overleg role is not identity and falls back to native space focus",
	);
	const dupSpace = space("sp-dup", "dubbel-record", [tab("tb-ov-1", "Overleg"), tab("tb-ov-2", "Overleg")]);
	const dupRecords = [
		record("sp-dup", "dubbel-record", { overleg_tab: "tb-ov-1" }),
		record("sp-dup", "dubbel-record", { overleg_tab: "tb-ov-2" }),
	];
	assert.equal(recordForSpace(dupRecords, dupSpace), null, "duplicate stable record ids fail closed");
	assert.equal(chatRows([dupSpace], dupRecords)[0].record, null);
	assert.deepEqual(
		overlegNavPlan({ space: dupSpace, spaces: [dupSpace], records: dupRecords, panes: [] }),
		[{ name: "space.select", args: { id: "sp-dup" } }],
		"ambiguous records never pick an arbitrary Overleg tab",
	);
});

test("navigation: live Overleg tab wins, active is a no-op, missing/stale Overleg uses native space focus for old and new Pi", () => {
	const liveSpaces = [
		space("sp-old", "oud", [tab("tb-boss-old", "Boss")]),
		space("sp-new", "nieuw", [tab("tb-boss-new", "Boss"), tab("tb-ov-new", "Overleg")]),
		space("sp-stale", "stale", [tab("tb-boss-stale", "Boss")]),
		space("sp-active", "actief", [tab("tb-boss-act", "Boss"), tab("tb-ov-act", "Overleg", { active: true })], {
			active: true,
			activeTab: "tb-ov-act",
		}),
	];
	const records = [
		record("sp-old", "oud"),
		record("sp-new", "nieuw", { overleg_tab: "tb-ov-new" }),
		record("sp-stale", "stale", { overleg_tab: "tb-gone" }),
		record("sp-active", "actief", { overleg_tab: "tb-ov-act" }),
	];
	const plan = (id) =>
		overlegNavPlan({ space: liveSpaces.find((sp) => sp.id === id), spaces: liveSpaces, records, panes: [] });
	assert.deepEqual(plan("sp-old"), [{ name: "space.select", args: { id: "sp-old" } }], "old Pi: native space focus, no invented tab");
	assert.deepEqual(plan("sp-new"), [
		{ name: "space.select", args: { id: "sp-new" } },
		{ name: "tab.select", args: { id: "tb-ov-new" } },
	], "new Pi: existing Overleg tab");
	assert.deepEqual(plan("sp-stale"), [{ name: "space.select", args: { id: "sp-stale" } }], "stale tab id never selected");
	assert.deepEqual(plan("sp-active"), [], "already active Overleg tab is a no-op");
	assert.equal(plan("sp-new").some((c) => c.name === "tab.new"), false, "sidebar route never opens a chat tab");
	const gone = space("sp-gone", "weg", [tab("tb-ov-gone", "Overleg")]);
	assert.deepEqual(
		overlegNavPlan({ space: gone, spaces: liveSpaces, records: records.concat(record("sp-gone", "weg", { overleg_tab: "tb-ov-gone" })), panes: [] }),
		[],
		"a stale row target is revalidated at click time",
	);
	const todoPlan = clickPlan({
		space: liveSpaces[0],
		record: records[0],
		panes: [{ pane: "p", terminal: "t-old", tab: "tb-boss-old" }],
	});
	assert.ok(todoPlan.some((command) => command.name === "tab.new"), "Todo keeps its own chat-open navigation route");
});

test("activity: only live working AI agents count, deduped, never shells, waiting, name guesses or stale snapshots", () => {
	const spaces = [
		space("sp-a", "alpha", [tab("tb-a", "Boss")]),
		space("sp-b", "dubbel", [tab("tb-b", "Boss")]),
		space("sp-c", "dubbel", [tab("tb-c", "Boss")]),
	];
	const panes = [
		{ pane: "pa1", terminal: "t-a1", tab: "tb-a" },
		{ pane: "pa2", terminal: "t-a2", tab: "tb-a" },
		{ pane: "pa3", terminal: "t-a3", tab: "tb-a" },
		{ pane: "pb1", terminal: "t-b1", tab: "tb-b" },
		{ pane: "pc1", terminal: "t-c1", tab: "tb-c" },
	];
	const countA = (agents, terminals = []) => spaceActiveCount(spaces[0], spaces, panes, agents, terminals);
	assert.equal(countA([]), 0, "zero active agents is empty");
	assert.equal(countA([{ terminal: "t-a1", agent: "pi", status: "working" }]), 1);
	assert.equal(
		countA([
			{ terminal: "t-a1", agent: "pi", agent_status: "working" },
			{ terminal: "t-a2", agent: "claude", state: "busy" },
			{ terminal: "t-a3", agent: "codex", activity: "thinking" },
		]),
		3,
		"multiple active agents count",
	);
	assert.equal(
		countA(
			[{ terminal: "t-a1", agent: "pi", status: "working" }],
			[{ terminal: "t-a1", agent: "pi", status: "working" }],
		),
		1,
		"overlap between agents() and terminals() counts once",
	);
	assert.equal(
		countA(
			[{ terminal: "t-a1", agent: "pi", status: "idle" }],
			[{ terminal: "t-a1", agent: "pi", status: "working" }],
		),
		0,
		"fresh agent idle beats an old terminal working snapshot",
	);
	assert.equal(
		countA(
			[
				{ terminal: "t-a1", agent: "pi", status: "working", kind: "shell" },
				{ terminal: "t-a2", agent: null, status: "working" },
			],
			[{ terminal: "t-a3", agent: "pi", status: "working", app: "/bin/bash" }],
		),
		0,
		"shells never count",
	);
	assert.equal(
		countA([
			{ terminal: "t-a1", agent: "pi", status: "working", waiting: true },
			{ terminal: "t-a2", agent: "pi", status: "waiting" },
			{ terminal: "t-a3", agent: "pi", status: "working", agent_status: "blocked" },
		]),
		0,
		"waiting agents never count",
	);
	const staleRecord = record("sp-a", "alpha", { terminals: ["t-old"] });
	assert.equal(
		spaceActiveCount(spaces[0], spaces, panes, [{ terminal: "t-old", agent: "pi", status: "working" }], []),
		0,
		"a stored record terminal snapshot is not live",
	);
	assert.equal(
		spaceWorking(spaces[0], staleRecord, panes, [{ terminal: "t-old", agent: "pi", status: "working" }], []),
		false,
	);
	assert.equal(
		spaceActiveCount(spaces[1], spaces, panes, [{ id: "a1", agent: "pi", spaceName: "dubbel", status: "working" }], []),
		0,
		"colliding names make a name match ambiguous: no guess",
	);
	assert.equal(
		spaceActiveCount(spaces[2], spaces, panes, [{ id: "a1", agent: "pi", spaceName: "dubbel", status: "working" }], []),
		0,
	);
	assert.equal(
		spaceActiveCount(
			spaces[2],
			spaces,
			panes,
			[{ id: "a1", agent: "pi", spaceId: "sp-c", spaceName: "alpha", status: "working" }],
			[],
		),
		1,
		"an explicit space id beats the display name",
	);
	assert.equal(
		spaceActiveCount(
			spaces[0],
			spaces,
			panes,
			[{ id: "a1", agent: "pi", spaceId: "sp-c", spaceName: "alpha", status: "working" }],
			[],
		),
		0,
		"a conflicting display name never moves activity to the wrong space",
	);
	assert.equal(
		spaceActiveCount(spaces[0], spaces, panes, [{ id: "a1", agent: "pi", spaceName: "alpha", status: "working" }], []),
		1,
		"a unique live space name stays the last fallback when no id conflicts",
	);
	// Positive AI identification and stable-id ownership: unclassified terminals and id-less
	// items never count, and stable terminal/space ids beat names or conflict fail-closed.
	assert.equal(
		countA([{ terminal: "t-a1", status: "running" }]),
		0,
		"an unclassified running terminal is not a known AI agent",
	);
	assert.equal(
		countA([{ terminal: "t-a1", agent: "pi", kind: "agent", agent_status: "working" }]),
		1,
		"a positive agent marker with a stable terminal id counts",
	);
	assert.equal(
		spaceActiveCount(spaces[0], spaces, panes, [{ agent: "pi", spaceId: "sp-a", status: "working" }], []),
		0,
		"an item without a terminal or agent id never counts",
	);
	assert.equal(isAiAgent({ agent: "pi" }), true);
	assert.equal(isAiAgent({ kind: "agent" }), true);
	assert.equal(isAiAgent({ terminal: "t-a1", status: "running" }), false);
	assert.equal(isAiAgent({ agent: null }), false);
	assert.equal(isAiAgent({ agent: "bash" }), false);
	const gamma = space("sp-d", "gamma", [tab("tb-d", "Boss")]);
	const liveSpaces = [...spaces, gamma];
	const workingInA = { terminal: "t-a1", agent: "pi", agent_status: "working" };
	assert.equal(
		spaceActiveCount(spaces[0], liveSpaces, panes, [{ ...workingInA, spaceName: "gamma" }], []),
		1,
		"a live terminal owner in A wins over a conflicting display name",
	);
	assert.equal(
		spaceActiveCount(gamma, liveSpaces, panes, [{ ...workingInA, spaceName: "gamma" }], []),
		0,
		"a conflicting display name never counts the same terminal in B too",
	);
	assert.equal(
		spaceActiveCount(spaces[0], liveSpaces, panes, [{ ...workingInA, spaceId: "sp-d" }], []),
		0,
		"an explicit space id conflicting with live terminal ownership counts nowhere",
	);
	assert.equal(spaceActiveCount(gamma, liveSpaces, panes, [{ ...workingInA, spaceId: "sp-d" }], []), 0);
	assert.equal(
		spaceActiveCount(spaces[0], liveSpaces, panes, [{ ...workingInA, spaceId: "sp-a", spaceName: "gamma" }], []),
		1,
		"matching stable ids stay authoritative despite a different display name",
	);
	assert.equal(
		spaceActiveCount(
			space("sp-e", "live", [tab("tb-e", "Boss")]),
			[space("sp-e", "live", [tab("tb-e", "Boss")])],
			[{ pane: "pe1", terminal_id: "t-e1", tab_id: "tb-e", workspace_id: "sp-e" }],
			[{ terminal_id: "t-e1", workspace_id: "sp-e", tab_id: "tb-e", agent: "pi", agent_status: "working" }],
			[],
		),
		1,
		"the live Herdr AgentInfo/PaneInfo shape counts by stable ids",
	);
	// Cross-source conflicts: one stable terminal can never count in two spaces, and
	// terminals() id-only snapshots normalize to the same terminal key as agents() snapshots.
	const crossAgents = [{ terminal: "t1", agent: "pi", status: "working", spaceId: "sp-a" }];
	const crossTerminals = [{ id: "t1", agent: "pi", status: "working", spaceId: "sp-b" }];
	const crossA = spaceActiveCount(spaces[0], spaces, panes, crossAgents, crossTerminals);
	const crossB = spaceActiveCount(spaces[1], spaces, panes, crossAgents, crossTerminals);
	assert.equal(crossA, 1, "agents() wins for the same stable terminal across spaces");
	assert.equal(crossB, 0, "the conflicting terminals() snapshot counts nowhere else");
	assert.ok(crossA + crossB <= 1, "the combined count for one stable terminal never exceeds one");
	assert.equal(
		spaceActiveCount(spaces[0], spaces, panes, [], [{ id: "t1", agent: "pi", status: "working", spaceId: "sp-a" }]),
		1,
		"an id-only terminal still resolves its stable terminal id and space",
	);
	const terminalConflict = [
		{ id: "t2", agent: "pi", status: "working", spaceId: "sp-a" },
		{ id: "t2", agent: "pi", status: "working", spaceId: "sp-b" },
	];
	assert.equal(
		spaceActiveCount(spaces[0], spaces, panes, [], terminalConflict) +
			spaceActiveCount(spaces[1], spaces, panes, [], terminalConflict),
		0,
		"two conflicting terminal snapshots for one id fail closed everywhere",
	);
	const mixedSpace = space("sp-m", "mixed", [tab("tb-m", "Boss")]);
	const mixedPanes = [{ pane: "pm1", terminal: "t1", tab: "tb-m" }];
	const mixedAgents = [{ terminal: "t1", agent: "pi", status: "working" }];
	const mixedTerminals = [{ id: "t1", spaceId: "sp-m", agent: "pi", status: "working" }];
	assert.equal(
		spaceActiveCount(mixedSpace, [mixedSpace], mixedPanes, mixedAgents, mixedTerminals),
		1,
		"mixed agent/terminal representations dedupe to one terminal",
	);
	assert.equal(
		spaceActiveCount(mixedSpace, [mixedSpace], mixedPanes, [], [{ id: "t1", agent: "pi", status: "working" }]),
		1,
		"an id-only terminal keeps live pane ownership",
	);
	assert.equal(isShell({ kind: "shell" }), true);
	assert.equal(isShell({ agent: null }), true);
	assert.equal(isShell({ agent: "pi" }), false);
	assert.equal(isWaiting({ status: "waiting" }), true);
	assert.equal(isWaiting({ status: "working", waiting: true }), true);
	assert.equal(isWorking({ status: "working", agent: "pi" }), true);
	assert.equal(isWorking({ status: "working", kind: "shell" }), false);
});

test("functional: clicking a row fetches the live target at click time, opens the Overleg tab or native space focus, and never opens a chat", async () => {
	resetEnv();
	const sessionA = `${STATE_DIR}/session-a.jsonl`;
	writeFileSync(sessionA, `${msg("user", "hoi")}\n${msg("assistant", "hallo")}\n`);
	const recordA = {
		id: "sp-a",
		name: "harness",
		boss: "Boss",
		overleg: "Overleg",
		overleg_tab: "tb-ov",
		uberboss_tab: "tb-a",
		terminals: ["t-a"],
		boss_argv: ["pi", "--session", sessionA],
	};
	for (const [slug, data] of [
		["harness", recordA],
		["jury", { id: "sp-b", name: "jury", boss: "Boss", uberboss_tab: "tb-b", terminals: ["t-b"] }],
	]) {
		mkdirSync(`${SPACES_PATH}/${slug}`, { recursive: true });
		writeFileSync(`${SPACES_PATH}/${slug}/space.json`, JSON.stringify(data));
	}
	stub.spaces = [
		{ id: "sp-a", name: "harness", active: false, tabs: [{ id: "tb-a", name: "Boss" }, { id: "tb-ov", name: "Overleg" }] },
		{ id: "sp-b", name: "jury", active: false, tabs: [{ id: "tb-b", name: "Boss" }] },
	];
	stub.panes = [
		{ pane: "pa", terminal: "t-a", tab: "tb-a" },
		{ pane: "pb", terminal: "t-b", tab: "tb-b" },
	];
	const cx = makeContext();
	const view = makeView(cx);
	view.refresh(cx);
	await cx.settle();
	view.render(cx);
	const rowA = rowOf(view, "sp-a");
	const rowB = rowOf(view, "sp-b");

	stub.runs = [];
	view.open(rowA, cx);
	await cx.settle();
	assert.deepEqual(stub.runs, [
		{ name: "space.select", args: { id: "sp-a" } },
		{ name: "tab.select", args: { id: "tb-ov" } },
	], "new Pi: the existing Overleg tab is selected from the live lists");

	stub.runs = [];
	view.open(rowB, cx);
	await cx.settle();
	assert.deepEqual(stub.runs, [{ name: "space.select", args: { id: "sp-b" } }], "old Pi without Overleg: native space focus, no invented tab or chat");

	// Mutate the underlying record after render, without a refresh: the click fetches it live.
	const { overleg_tab: _removed, ...recordWithoutRole } = recordA;
	writeFileSync(`${SPACES_PATH}/harness/space.json`, JSON.stringify(recordWithoutRole));
	stub.runs = [];
	view.open(rowA, cx);
	await cx.settle();
	assert.deepEqual(stub.runs, [{ name: "space.select", args: { id: "sp-a" } }], "a stale Overleg role from the render snapshot is not used");
	writeFileSync(`${SPACES_PATH}/harness/space.json`, JSON.stringify(recordA));

	// Mutate live active state after render, without a refresh.
	stub.spaces = stub.spaces.map((sp) =>
		sp.id === "sp-a"
			? { ...sp, active: true, activeTab: "tb-ov", tabs: sp.tabs.map((one) => (one.id === "tb-ov" ? { ...one, active: true } : one)) }
			: sp,
	);
	stub.runs = [];
	view.open(rowA, cx);
	await cx.settle();
	assert.deepEqual(stub.runs, [], "an already active Overleg tab is a live click-time no-op");

	// Remove the Overleg tab from the underlying live state after render, without a refresh.
	stub.spaces = stub.spaces.map((sp) =>
		sp.id === "sp-a"
			? { ...sp, active: false, activeTab: "tb-a", tabs: sp.tabs.filter((one) => one.id !== "tb-ov") }
			: sp,
	);
	stub.runs = [];
	view.open(rowA, cx);
	await cx.settle();
	assert.deepEqual(stub.runs, [{ name: "space.select", args: { id: "sp-a" } }], "a tab removed after render is never selected");

	// Remove the space itself from the underlying live state after render, without a refresh.
	stub.spaces = stub.spaces.filter((sp) => sp.id !== "sp-a");
	stub.runs = [];
	view.open(rowA, cx);
	await cx.settle();
	assert.deepEqual(stub.runs, [], "a space removed after render gets no selection command at click time");
});

test("functional: a working Overleg agent counts in the sidebar spinner and idle hides it", async () => {
	twoSpaceEnv();
	stub.spaces[0].tabs.push({ id: "tb-ov", name: "Overleg" });
	stub.panes.push({ pane: "pov", terminal: "t-ov", tab: "tb-ov" });
	stub.agents = [
		{ terminal_id: "t-ov", workspace_id: "sp-a", tab_id: "tb-ov", agent: "pi", agent_status: "working" },
	];
	const cx = makeContext();
	const view = makeView(cx);
	view.refresh(cx);
	await cx.settle();
	const active = byId(view.render(cx), "chats-activity-0");
	assert.ok(active, "the working Overleg agent renders the activity count");
	assert.match(treeTexts(active).join(""), /\b1\b/, "the Overleg agent counts once");
	stub.agents = [{ ...stub.agents[0], agent_status: "idle" }];
	view.refresh(cx);
	await cx.settle();
	assert.equal(byId(view.render(cx), "chats-activity-0"), null, "zero active hides the count");
});

test("functional: a slower older click never overwrites or navigates after a newer click", async () => {
	twoSpaceEnv();
	for (const [slug, id, name, tab, ovTab, terminal, session] of [
		["harness", "sp-a", "harness", "tb-a", "tb-ov-a", "t-a", `${STATE_DIR}/session-a.jsonl`],
		["jury", "sp-b", "jury", "tb-b", "tb-ov-b", "t-b", `${STATE_DIR}/session-b.jsonl`],
	]) {
		writeFileSync(
			`${SPACES_PATH}/${slug}/space.json`,
			JSON.stringify({
				id,
				name,
				boss: "Boss",
				overleg_tab: ovTab,
				uberboss_tab: tab,
				terminals: [terminal],
				boss_argv: ["pi", "--session", session],
			}),
		);
	}
	stub.spaces = [
		{ id: "sp-a", name: "harness", active: false, tabs: [{ id: "tb-a", name: "Boss" }, { id: "tb-ov-a", name: "Overleg" }] },
		{ id: "sp-b", name: "jury", active: false, tabs: [{ id: "tb-b", name: "Boss" }, { id: "tb-ov-b", name: "Overleg" }] },
	];
	const cx = makeContext();
	const view = makeView(cx);
	view.refresh(cx);
	await cx.settle();
	const rowA = rowOf(view, "sp-a");
	const rowB = rowOf(view, "sp-b");
	const originalSpaces = stub.api.spaces;
	const calls = [];
	const liveA = [
		{ id: "sp-a", name: "A-from-A", active: false, tabs: [{ id: "tb-a", name: "Boss" }, { id: "tb-ov-a", name: "Overleg" }] },
		{ id: "sp-b", name: "B-stale-A", active: false, tabs: [{ id: "tb-b", name: "Boss" }, { id: "tb-ov-b", name: "Overleg" }] },
	];
	const liveB = [
		{ id: "sp-a", name: "A-from-B", active: false, tabs: [{ id: "tb-a", name: "Boss" }, { id: "tb-ov-a", name: "Overleg" }] },
		{ id: "sp-b", name: "B-from-B", active: false, tabs: [{ id: "tb-b", name: "Boss" }, { id: "tb-ov-b", name: "Overleg" }] },
	];
	try {
		stub.api.spaces = () => new Promise((resolve) => calls.push(resolve));
		stub.runs = [];
		view.open(rowA, cx);
		view.open(rowB, cx);
		assert.equal(calls.length, 2, "both clicks started a live fetch");
		calls[1](liveB);
		for (let i = 0; i < 50 && stub.runs.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));
		const runsAfterB = [...stub.runs];
		const namesAfterB = view.spaces.map((sp) => sp.name);
		calls[0](liveA);
		await cx.settle();
		assert.deepEqual(runsAfterB, [
			{ name: "space.select", args: { id: "sp-b" } },
			{ name: "tab.select", args: { id: "tb-ov-b" } },
		], "click B navigates first");
		assert.deepEqual(stub.runs, runsAfterB, "the older click A executes no command after B");
		assert.deepEqual(view.spaces.map((sp) => sp.name), namesAfterB, "the older click A does not overwrite B's cache");
		assert.deepEqual(namesAfterB, ["A-from-B", "B-from-B"], "the winning cache is B's live fetch");
	} finally {
		for (const resolve of calls) resolve([]);
		stub.api.spaces = originalSpaces;
	}
});

test("the Chats root stays transparent so the layout gradient runs through the sidebar", async () => {
	const { sessionB } = twoSpaceEnv();
	const cx = makeContext();
	const view = makeView(cx);
	view.refresh(cx);
	await cx.settle();
	appendFileSync(sessionB, `${msg("assistant", "nieuw bericht")}\n`);
	view.refresh(cx);
	await cx.settle();

	const tree = view.render(cx);
	const root = byId(tree, "chats-root");
	assert.ok(root, "the Chats root renders");
	assert.equal(root.props.bg, undefined, "the root paints no own background over the layout gradient");
	assert.equal(root.props.text_color, "foreground", "text contrast stays readable against the gradient");
	assert.equal(byId(tree, "chats-new-section"), null, "silent: no Nieuw section renders");
	const section = byId(tree, "chats-list");
	assert.ok(section, "chats-list renders");
	assert.equal(section.props.bg, undefined, "chats-list does not cover the gradient with its own background");
	// Source pin: the root builder in render() never sets a bg, and no source line re-adds one.
	assert.doesNotMatch(MAIN, /\.id\("chats-root"\)[\s\S]{0,300}?\.bg\(/, "render() sets no bg on #chats-root");
});

test("functional: only the active space's chat is viewed; background spaces keep their own active tab without raising seen", async () => {
	resetEnv();
	const specs = [];
	for (const [slug, id, terminal, tab] of [
		["active", "sp-active", "t-active", "tb-active"],
		["bg-a", "sp-bg-a", "t-bg-a", "tb-bg-a"],
		["bg-b", "sp-bg-b", "t-bg-b", "tb-bg-b"],
	]) {
		const file = `${STATE_DIR}/session-${slug}.jsonl`;
		writeFileSync(file, `${msg("user", `start ${slug}`)}\n`);
		mkdirSync(`${SPACES_PATH}/${slug}`, { recursive: true });
		writeFileSync(
			`${SPACES_PATH}/${slug}/space.json`,
			JSON.stringify({ id, name: slug, boss: "Boss", uberboss_terminals: [], terminals: [terminal], boss_argv: ["pi", "--session", file] }),
		);
		specs.push({ slug, id, terminal, tab, file });
	}
	// Every space has its own tab.active true, as herdr reports it: only sp-active is the active space.
	stub.spaces = specs.map((spec) => ({
		id: spec.id,
		name: spec.slug,
		active: spec.slug === "active",
		tabs: [{ id: spec.tab, name: "Boss", active: true }],
	}));
	stub.panes = specs.flatMap((spec) => [
		{ pane: `p-${spec.slug}`, terminal: spec.terminal, tab: spec.tab },
		{ pane: `p-chat-${spec.slug}`, terminal: null, mod: "chat", tab: spec.tab, props: { terminal: spec.terminal } },
	]);

	const cx = makeContext();
	const view = makeView(cx);
	view.refresh(cx);
	await cx.settle();
	for (const spec of specs) assert.equal(view.counts[spec.id], 1);

	// New messages arrive in all three spaces while only sp-active is the active space.
	for (const spec of specs) appendFileSync(spec.file, `${msg("assistant", `nieuw in ${spec.slug}`)}\n`);
	view.refresh(cx);
	await cx.settle();

	assert.equal(chatViewed(stub.spaces[0], stub.panes), true, "the active space with a visible chat pane is viewed");
	assert.equal(chatViewed(stub.spaces[1], stub.panes), false, "a background space's own tab.active never counts as viewed");
	assert.equal(chatViewed(stub.spaces[2], stub.panes), false, "nor does the other background space's tab.active");
	assert.equal(view.unreadFor(rowOf(view, "sp-active")), 0, "the active space stays read while new messages arrive");
	assert.equal(view.unreadFor(rowOf(view, "sp-bg-a")), 1, "a background space raises its badge");
	assert.equal(view.unreadFor(rowOf(view, "sp-bg-b")), 1, "a second background space raises its badge too");
	assert.equal(readJson(SEEN_PATH)["t-bg-a"], 1, "seen of a background space does not advance on refresh");
	assert.equal(readJson(SEEN_PATH)["t-bg-b"], 1, "seen of the other background space does not advance on refresh");
	assert.equal(readJson(SEEN_PATH)["t-active"], 2, "seen follows the total only for the active viewed chat");
	const ids = treeIds(view.render(cx));
	assert.ok(!ids.includes("chats-new-section"), "silent: no Nieuw section renders");
	assert.equal(ids.filter((id) => id.startsWith("chats-new-row-") || id.startsWith("chats-unread-")).length, 0, "no unread rows or badges render");
	assert.ok(treeTexts(view.render(cx)).includes("bg-a") && treeTexts(view.render(cx)).includes("bg-b"), "the background spaces stay listed");

	// A hidden chat tab inside the active space is not viewed either.
	assert.equal(chatViewed({ ...stub.spaces[0], tabs: [{ id: "tb-active", name: "Boss", active: false }] }, stub.panes), false, "a hidden chat tab is not viewed");
	assert.equal(chatViewed({ ...stub.spaces[0], active: true, tabs: [] }, []), true, "an active space with no chat pane yet still counts as viewed");
});

test("functional: one tick scans at most four spaces with a bounded byte budget and keeps prior counts", async () => {
	resetEnv();
	const N = 6;
	for (let i = 0; i < N; i++) {
		const id = `sp-${i}`;
		const file = `${STATE_DIR}/session-${i}.jsonl`;
		// Each session is 200 KiB: bigger than one 64 KiB chunk, small enough to finish a space.
		const line = `${msg("user", "x".repeat(180))}\n`;
		writeFileSync(file, line.repeat(Math.ceil((200 * 1024) / line.length)));
		mkdirSync(`${SPACES_PATH}/s${i}`, { recursive: true });
		writeFileSync(
			`${SPACES_PATH}/s${i}/space.json`,
			JSON.stringify({ id, name: `s${i}`, boss: "Boss", uberboss_tab: `tb-${i}`, terminals: [`t-${i}`], boss_argv: ["pi", "--session", file] }),
		);
	}
	stub.spaces = Array.from({ length: N }, (_, i) => ({
		id: `sp-${i}`,
		name: `s${i}`,
		active: false,
		tabs: [{ id: `tb-${i}`, name: "Boss" }],
	}));
	stub.panes = Array.from({ length: N }, (_, i) => ({ pane: `p${i}`, terminal: `t-${i}`, tab: `tb-${i}` }));

	const cx = makeContext();
	const view = makeView(cx);
	view.refresh(cx);
	await cx.settle();

	const wcCalls = () => stub.execCalls.filter((call) => call.command === "wc").length;
	assert.ok(wcCalls() >= 1 && wcCalls() <= 4, "at most four spaces are probed with host tasks per tick");
	assert.ok(stub.bytesRead <= 256 * 1024, "one tick reads at most the 256 KiB budget");
	assert.ok(Object.keys(view.counts).length > 0, "the scanned spaces have counts");
	const first = view.counts;
	const wcFirst = wcCalls();
	view.refresh(cx);
	await cx.settle();
	assert.ok(wcCalls() > wcFirst && wcCalls() - wcFirst <= 4, "the next tick probes further spaces, still at most four");
	assert.ok(
		Object.entries(first).every(([id, count]) => view.counts[id] === count),
		"a count from the previous tick is never dropped while its space waits its turn",
	);
});

test("functional: without --session the Boss terminal's herdr-resume session wins over a newer session file", async () => {
	resetEnv();
	const folder = "/home/mark/projects/discord";
	const dir = sessionsDirFor(TMP, folder);
	mkdirSync(dir, { recursive: true });
	const bossFile = `${dir}/2026-12-21T20-37-54-467Z_boss.jsonl`;
	const learnerFile = `${dir}/2026-12-22T08-00-37-877Z_learner.jsonl`;
	writeFileSync(bossFile, `${msg("user", "een")}\n${msg("assistant", "twee")}\n${msg("user", "drie")}\n`);
	writeFileSync(learnerFile, `${msg("user", "leer")}\n`);
	const resumeDir = `${TMP}/.pi/agent/herdr-resume`;
	mkdirSync(resumeDir, { recursive: true });
	writeFileSync(
		`${resumeDir}/t2r5.json`,
		JSON.stringify({ version: 1, terminal: "t2r5", session_path: bossFile, cwd: folder }),
	);
	mkdirSync(`${SPACES_PATH}/discord`, { recursive: true });
	writeFileSync(
		`${SPACES_PATH}/discord/space.json`,
		JSON.stringify({
			id: "sp-discord",
			name: "discord",
			project: folder,
			boss: "Boss",
			uberboss_tab: "tb-discord",
			terminals: ["t2r5"],
			chat_terminal: "t2r5",
			boss_argv: ["/home/mark/.pi/bin/pi-bare"],
			tabs: [{ name: "Boss", folder, argv: [] }],
		}),
	);
	stub.spaces = [{ id: "sp-discord", name: "discord", active: false, tabs: [{ id: "tb-discord", name: "Boss" }] }];
	stub.panes = [{ pane: "pd", terminal: "t2r5", tab: "tb-discord" }];

	const cx = makeContext();
	const view = makeView(cx);
	view.refresh(cx);
	await cx.settle();

	assert.equal(view.sessionFiles["sp-discord"], bossFile, "the resume entry names the Boss session, not the newest file");
	assert.equal(view.counts["sp-discord"], 3, "the count comes from the resumed Boss session");
	assert.equal(view.unreadFor(rowOf(view, "sp-discord")), 0, "history at discovery is caught up in that session");
	assert.equal(readJson(SEEN_PATH)["t2r5"], 3, "seen is seeded from the same Boss session the chat mod shows");

	// No resume entry: the newest session in the project folder is still the fallback.
	rmSync(`${resumeDir}/t2r5.json`, { force: true });
	appendFileSync(learnerFile, `${msg("assistant", "nieuwer")}\n`);
	view.refresh(cx);
	await cx.settle();
	assert.equal(view.sessionFiles["sp-discord"], learnerFile, "the newest file is used only when no resume entry names one");
	assert.equal(view.counts["sp-discord"], 2, "the fallback count matches that newest file");
});
