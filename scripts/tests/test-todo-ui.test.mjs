// The todo UI in both herdr Chat mods: a compact "Jouw taken (N)" panel in the Overleg chat
// and the global "Mijn taken" overview in the Chats sidebar.
//
// Plain node: no herdr-app, no real app. The pure helpers run directly; the mods are imported
// with the app's bare imports mapped to an inert recording stub so render(), doneTodo() and
// the jump run as they do in the app; and the JSON contract is checked against the real bin/todo.

import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

import * as chatPure from "../../herdr-mods/chat/chat.mjs";
import * as chatsPure from "../../herdr-mods/chats/chats.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const CHAT_MAIN = readFileSync(`${HERE}../../herdr-mods/chat/main.js`, "utf8");
const CHAT_PURE = readFileSync(`${HERE}../../herdr-mods/chat/chat.mjs`, "utf8");
const CHATS_MAIN = readFileSync(`${HERE}../../herdr-mods/chats/main.js`, "utf8");
const CHATS_PURE = readFileSync(`${HERE}../../herdr-mods/chats/chats.mjs`, "utf8");
const TODO_BIN = fileURLToPath(new URL("../../bin/todo", import.meta.url));

const todo = (extra = {}) => ({
	id: "t-1",
	space: "harness",
	text: "Keur de spec goed",
	why: "worker wacht",
	source: "spec:w1",
	status: "open",
	priority: "normal",
	created_at: "2026-12-24T10:00:00.000Z",
	...extra,
});

// --- the binary's JSON contract and the pure reading -------------------------------------------

test("bin/todo --json matches what both mods parse, and done closes one through the CLI", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "todo-ui-cli-"));
	try {
		const env = { ...process.env, PI_SPACE_ROOT: root, PI_HOME: path.dirname(path.dirname(HERE)) };
		const run = (...args) => spawnSync(TODO_BIN, args, { env, encoding: "utf8" });
		const addedA = run("add", "harness", "Keur de spec goed", "--why", "worker wacht", "--source", "spec:w1", "--priority", "high", "--json");
		assert.equal(addedA.status, 0, addedA.stderr);
		const addedB = run("add", "jury", "Mergen?", "--why", "PR groen", "--source", "pr:42", "--priority", "normal", "--json");
		assert.equal(addedB.status, 0, addedB.stderr);
		assert.ok(existsSync(`${root}/state/spaces/harness/todos.jsonl`), "bin/todo is still the one writer of todos.jsonl");

		const listed = run("list", "--all", "--json");
		assert.equal(listed.status, 0, listed.stderr);
		const rows = chatsPure.todoRowsFromJson(listed.stdout);
		assert.equal(rows.length, 2);
		assert.deepEqual(rows.map((r) => [r.space, r.text, r.why, r.source, r.priority, r.status]), [
			["harness", "Keur de spec goed", "worker wacht", "spec:w1", "high", "open"],
			["jury", "Mergen?", "PR groen", "pr:42", "normal", "open"],
		]);
		assert.deepEqual(chatPure.todoRowsFromJson(listed.stdout), rows);
		const groups = chatsPure.todoGroups(rows);
		assert.deepEqual(groups.map((g) => [g.space, g.count]), [
			["harness", 1],
			["jury", 1],
		]);
		assert.equal(chatsPure.todoOpenCount(rows), 2);
		assert.equal(chatPure.todosForSpace(rows, "harness")[0].source, "spec:w1");

		const id = rows.find((r) => r.space === "harness").id;
		const done = run("done", "harness", id, "--json");
		assert.equal(done.status, 0, done.stderr);
		const marked = chatPure.todoRowsFromJson(done.stdout)[0];
		assert.equal(marked.status, "done");
		const afterDone = chatsPure.todoRowsFromJson(run("list", "--all", "--json").stdout);
		assert.equal(chatsPure.todoGroups(afterDone).length, 1, "a done todo leaves the open view");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("todo JSON reading drops junk, normalizes priorities and keeps fields tidy", () => {
	const rows = chatsPure.todoRowsFromJson(
		JSON.stringify([
			todo({ priority: "high", text: "  vet  " }),
			todo({ id: "t-2", status: "done", priority: "nonsense" }),
			{ id: "", text: "no id" },
			{ id: "t-3", text: "" },
			null,
			"junk",
		]),
	);
	assert.deepEqual(rows.map((r) => [r.id, r.text, r.priority, r.status]), [
		["t-1", "vet", "high", "open"],
		["t-2", "Keur de spec goed", "normal", "done"],
	]);
	assert.deepEqual(chatPure.todoRowsFromJson(JSON.stringify(todo())), chatsPure.todoRowsFromJson(JSON.stringify(todo())));
	assert.deepEqual(chatsPure.todoRowsFromJson("not json"), []);
	assert.deepEqual(chatsPure.todoRowsFromJson(""), []);
	assert.deepEqual(chatPure.todoRowsFromJson(" [] "), []);
});

test("open todos sort high first and group by space with counts", () => {
	const rows = [
		todo({ id: "t-1", space: "jury", priority: "low", text: "low" }),
		todo({ id: "t-2", space: "harness", priority: "normal", text: "normal" }),
		todo({ id: "t-3", space: "harness", priority: "high", text: "high" }),
		todo({ id: "t-4", space: "harness", priority: "high", status: "done", text: "done" }),
		todo({ id: "t-5", space: "jury", priority: "high", text: "jury high" }),
	];
	assert.deepEqual(chatPure.todosForSpace(rows, "harness").map((r) => r.text), ["high", "normal"]);
	assert.deepEqual(chatPure.todosForSpace(rows, "harness").map((r) => r.text), chatsPure.todosForSpace(rows, "harness").map((r) => r.text));
	assert.deepEqual(chatsPure.todoGroups(rows).map((g) => [g.space, g.count, g.todos.map((t) => t.text)]), [
		["harness", 2, ["high", "normal"]],
		["jury", 2, ["jury high", "low"]],
	]);
	assert.equal(chatsPure.todoOpenCount(rows), 4);
	assert.equal(chatPure.todoOpenCount(rows), 4);
	assert.deepEqual(chatPure.todosForSpace(rows, ""), []);
});

test("source targets: URL, file path, home expansion and opaque key", () => {
	for (const mod of [chatPure, chatsPure]) {
		assert.deepEqual(mod.todoSourceTarget("https://example.com/spec/1"), { kind: "url", target: "https://example.com/spec/1" });
		assert.deepEqual(mod.todoSourceTarget("file:///tmp/my%20spec.md"), { kind: "path", target: "/tmp/my spec.md" });
		assert.deepEqual(mod.todoSourceTarget("file:///tmp/bad%ZZ"), { kind: "path", target: "/tmp/bad%ZZ" });
		assert.deepEqual(mod.todoSourceTarget("~/spec.md", "/home/mark"), { kind: "path", target: "/home/mark/spec.md" });
		assert.deepEqual(mod.todoSourceTarget("~/spec.md", ""), { kind: "key", target: "~/spec.md" });
		assert.deepEqual(mod.todoSourceTarget("./spec.md"), { kind: "path", target: "./spec.md" });
		assert.deepEqual(mod.todoSourceTarget("/abs/spec.md"), { kind: "path", target: "/abs/spec.md" });
		assert.deepEqual(mod.todoSourceTarget("spec:w1"), { kind: "key", target: "spec:w1" });
		assert.equal(mod.todoSourceTarget("  "), null);
		assert.equal(mod.todoSourceTarget(null), null);
	}
});

test("chat binding: only the Overleg terminal/session matches, never the Boss chat", () => {
	const records = [
		{ slug: "harness", id: "sp-a", name: "harness", boss: "Boss", overleg: "Overleg", overleg_tab: "tb-ov", overleg_terminals: ["t-ov"], overleg_session: "/s/overleg.jsonl", boss_argv: ["pi", "--session", "/s/boss.jsonl"], terminals: ["t-boss"] },
		{ slug: "jury", id: "sp-b", name: "jury", overleg_tab: "tb-j", overleg_terminals: ["t-j"], overleg_session: "/s/jury-overleg.jsonl" },
	];
	const spaces = [
		{ id: "sp-a", name: "harness", tabs: [{ id: "tb-ov", name: "Overleg" }, { id: "tb-boss", name: "Boss" }] },
		{ id: "sp-b", name: "jury", tabs: [{ id: "tb-j", name: "Overleg" }] },
	];
	const panes = [
		{ pane: "p-ov", terminal: "t-ov", tab: "tb-ov" },
		{ pane: "p-boss", terminal: "t-boss", tab: "tb-boss" },
		{ pane: "p-j", terminal: "t-j", tab: "tb-j" },
	];
	const base = { panes, spaces, records, resumes: {} };
	assert.equal(chatPure.todoSpaceSlug(chatPure.todoSpaceForChat({ ...base, terminal: "t-ov" })), "harness");
	assert.equal(chatPure.todoSpaceSlug(chatPure.todoSpaceForChat({ ...base, terminal: "t-boss" })), "", "a Boss terminal is not the Overleg chat");
	assert.equal(chatPure.todoSpaceSlug(chatPure.todoSpaceForChat({ ...base, terminal: "t-x", session: "/s/overleg.jsonl" })), "harness");
	assert.equal(chatPure.todoSpaceSlug(chatPure.todoSpaceForChat({ ...base, terminal: "", session: "/s/jury-overleg.jsonl" })), "jury");
	// Live tab named Overleg matches even when the record has no overleg_terminals recorded.
	const liveOnly = [{ slug: "kaal", id: "sp-c", name: "kaal" }];
	const liveSpaces = [{ id: "sp-c", name: "kaal", tabs: [{ id: "tb-c", name: "Overleg" }] }];
	const livePanes = [{ pane: "p-c", terminal: "t-c", tab: "tb-c" }];
	assert.equal(
		chatPure.todoSpaceSlug(chatPure.todoSpaceForChat({ records: liveOnly, spaces: liveSpaces, panes: livePanes, terminal: "t-c" })),
		"kaal",
	);
	// A --session argv on the Overleg role binds too.
	const argvOnly = [{ slug: "argv", id: "sp-d", name: "argv", overleg_argv: ["pi", "--session", "/s/ov-argv.jsonl"] }];
	assert.equal(chatPure.todoSpaceSlug(chatPure.todoSpaceForChat({ records: argvOnly, spaces: [], panes: [], session: "/s/ov-argv.jsonl" })), "argv");
	assert.equal(chatPure.todoSpaceForChat({ ...base, terminal: "t-unknown", session: "/s/unknown.jsonl" }), null);
	assert.equal(chatPure.todoSpaceSlug(null), "");
});

test("sidebar owner row: a todo space slug resolves to its Chats row", () => {
	const rows = [
		{ id: "sp-a", label: "harness", record: { slug: "harness", name: "harness" } },
		{ id: "sp-b", label: "jury", record: { slug: "jury", name: "jury" } },
	];
	assert.equal(chatsPure.todoOwnerRow(rows, "jury")?.id, "sp-b");
	assert.equal(chatsPure.todoOwnerRow(rows, "harness")?.id, "sp-a");
	assert.equal(chatsPure.todoOwnerRow(rows, "sp-a")?.id, "sp-a");
	assert.equal(chatsPure.todoOwnerRow(rows, "onbekend"), null);
});

// --- source pins: the UI pieces stay wired to bin/todo and the existing chat chrome -----------

test("chat mod source: Jouw taken panel, Klaar, source link, bin/todo JSON, footer intact", () => {
	assert.match(CHAT_MAIN, /Jouw taken \(\$\{rows\.length\}\)/);
	assert.match(CHAT_MAIN, /id\("chat-todo-panel"\)/);
	assert.match(CHAT_MAIN, /id\(`chat-todo-\$\{index\}`\)/);
	assert.match(CHAT_MAIN, /id\(`chat-todo-priority-\$\{index\}`\)/);
	assert.match(CHAT_MAIN, /id\(`chat-todo-done-\$\{index\}`\)/);
	assert.match(CHAT_MAIN, /id\(`chat-todo-source-\$\{index\}`\)/);
	assert.match(CHAT_MAIN, /child\(`bron: \$\{todo\.source\}`\)/);
	assert.match(CHAT_MAIN, /\.child\(todo\.why\)/);
	assert.match(CHAT_MAIN, /todoExec\(\["done", String\(todo\?\.space \?\? ""\), String\(todo\?\.id \?\? ""\), "--json"\]\)/);
	assert.match(CHAT_MAIN, /todoExec\(\["list", "--all", "--json"\]\)/);
	assert.match(CHAT_MAIN, /todoSpaceForChat\(/);
	assert.match(CHAT_MAIN, /\.when\(todoRows\.length > 0, \(el\) => el\.child\(this\.todoPanel\(t, cx, todoRows\)\)\)/);
	// The existing composer and footer stay as they were.
	assert.match(CHAT_MAIN, /id\("chat-composer"\)[\s\S]{0,300}\.border_color\(t\.input\)\s*\.bg\("#1c1c1c"\)/);
	assert.match(CHAT_MAIN, /\.border_t_1\(\)[\s\S]{0,120}\.bg\("#101010"\)/);
	assert.match(CHAT_MAIN, /footerLine\(/);
	assert.match(CHAT_MAIN, /usageLine\(/);
	assert.match(CHAT_MAIN, /limitsLine\(/);
	assert.match(CHAT_MAIN, /tokenLimitFor\(/);
	assert.match(CHAT_MAIN, /id\("chat-composer"\)/);
	assert.doesNotMatch(CHAT_PURE, /^\s*import\s/m, "the pure module stays app-free");
	assert.doesNotMatch(CHAT_PURE, /readTextFile|from "herdr"|from "gpui-/);
});

test("chats mod source: global Mijn taken view, counts, jump and bin/todo JSON", () => {
	assert.match(CHATS_MAIN, /"Mijn taken"/);
	assert.match(CHATS_MAIN, /id\("chats-todos-view"\)/);
	assert.match(CHATS_MAIN, /id\("chats-todos-title"\)[\s\S]{0,140}Mijn taken \(\$\{total\}\)/);
	assert.match(CHATS_MAIN, /id\(`chats-todo-\$\{index\}`\)/);
	assert.match(CHATS_MAIN, /id\(`chats-todo-priority-\$\{index\}`\)/);
	assert.match(CHATS_MAIN, /id\(`chats-todo-done-\$\{index\}`\)/);
	assert.match(CHATS_MAIN, /id\(`chats-todo-source-\$\{index\}`\)/);
	assert.match(CHATS_MAIN, /todoExec\(\["list", "--all", "--json"\]\)/);
	assert.match(CHATS_MAIN, /todoExec\(\["done", String\(todo\?\.space \?\? ""\), String\(todo\?\.id \?\? ""\), "--json"\]\)/);
	assert.match(CHATS_MAIN, /clickPlan\(\{ space: row\.space, record: row\.record, panes: this\.panes \}\)/);
	assert.match(CHATS_MAIN, /todoOwnerRow\(/);
	assert.doesNotMatch(CHATS_PURE, /^\s*import\s/m, "the pure module stays app-free");
	assert.doesNotMatch(CHATS_PURE, /readTextFile|from "herdr"|from "gpui-/);
});

// --- functional: both mods run against a recording element tree --------------------------------

function treeElement(tag) {
	const self = { tag, props: {}, kids: [] };
	const add = (list) => {
		for (const kid of list) {
			if (typeof kid === "string" || typeof kid === "number") self.kids.push(String(kid));
			else if (kid && typeof kid === "object" && Array.isArray(kid.kids)) self.kids.push(kid);
		}
	};
	const proxy = new Proxy(self, {
		get(target, prop) {
			if (typeof prop === "symbol") return target[prop];
			if (prop === "then" || prop === "constructor" || prop === "toJSON") return undefined;
			if (prop === "kids" || prop === "props" || prop === "tag") return target[prop];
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
	for (const kid of node.kids || []) walkTree(kid, visit);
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
		for (const kid of node.kids || []) if (typeof kid === "string") out.push(kid);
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

const TMP = mkdtempSync(path.join(os.tmpdir(), "todo-ui-"));
after(() => {
	try {
		rmSync(TMP, { recursive: true, force: true });
	} catch {
		// already gone
	}
});

const stub = {
	home: TMP,
	runs: [],
	execImpl: async () => ({ code: 1, stdout: "" }),
	spaces: [],
	panes: [],
	agents: [],
	terminals: [],
	element: treeElement,
};
globalThis.__todoUiStub = stub;

const stubs = new Map([
	[
		"gpui-kit",
		"data:text/javascript," + encodeURIComponent(`const s = globalThis.__todoUiStub; export class View {} export const div = () => s.element("div");`),
	],
	[
		"gpui-base",
		"data:text/javascript," +
			encodeURIComponent(
				[
					"const s = globalThis.__todoUiStub;",
					"export const v_flex = () => s.element(\"v_flex\");",
					"export const h_flex = () => s.element(\"h_flex\");",
					"export class ScrollHandle { static new() { return null; } }",
					"export class TextareaState { static new() { return {}; } }",
					"export const Textarea = { new: () => s.element(\"textarea\") };",
					"export class TextView { static markdown() { return s.element(\"text\"); } }",
				].join("\n"),
			),
	],
	[
		"herdr",
		"data:text/javascript," +
			encodeURIComponent(
				[
					"const s = globalThis.__todoUiStub;",
					"export const theme = () => new Proxy({}, { get: (t, k) => String(k) });",
					"export const home = () => s.home;",
					"export const checking = () => false;",
					"export const spaces = () => s.spaces;",
					"export const panes = () => s.panes;",
					"export const agents = () => s.agents;",
					"export const terminals = () => s.terminals;",
					"export const exec = (c, a, o) => s.execImpl(c, a, o);",
					"export const run = (n, a) => s.runs.push({ name: n, args: a });",
					"export const props = () => s.props || {};",
					"export const readTextFile = async () => \"\";",
					"export const writeTextFile = async () => true;",
					"export const watchFolder = () => () => {};",
					"export const nextCommand = () => new Promise(() => {});",
					"export const hc = async () => ({ code: 0 });",
				].join("\n"),
			),
	],
]);
const loader =
	"const stubs = " +
	JSON.stringify(Object.fromEntries(stubs)) +
	";\nexport async function resolve(specifier, context, next) { const url = stubs[specifier]; if (url) return { url, format: \"module\", shortCircuit: true }; return next(specifier, context); }\n";
register("data:text/javascript," + encodeURIComponent(loader));

const { default: ChatMod } = await import("../../herdr-mods/chat/main.js");
const { default: ChatsMod } = await import("../../herdr-mods/chats/main.js");

function makeContext() {
	const pending = [];
	const cx = {
		spawn(fn) {
			const result = fn(cx);
			if (result && typeof result.then === "function") pending.push(result);
			return result;
		},
		timer: { every() {}, after() {} },
		notify() {},
	};
	cx.settle = async () => {
		for (let round = 0; round < 50; round++) {
			const batch = pending.splice(0);
			if (batch.length === 0) break;
			await Promise.allSettled(batch);
		}
	};
	return cx;
}

function chatView() {
	const view = Object.create(ChatMod.prototype);
	Object.assign(view, {
		handle: null,
		terminal: "t-ov",
		session: "/tmp/overleg.jsonl",
		paneId: "p-ov",
		todos: [],
		todoError: "",
		error: "",
		notice: "",
		messages: [],
		items: [],
		loading: false,
		reply: null,
		typingShown: false,
		typing: false,
		lastText: null,
		selRange: null,
		selection: "",
		composer: {},
		scroll: null,
		sentAt: 0,
		meta: { cwd: "", model: "", thinking: "" },
		settings: { model: "", thinking: "" },
		ctx: {
			resumes: {},
			delegations: {},
			spaces: [{ id: "sp-a", name: "harness", tabs: [{ id: "tb-ov", name: "Overleg" }] }],
			agents: [],
			terminals: [],
			panes: [{ pane: "p-ov", terminal: "t-ov", tab: "tb-ov" }],
			records: [{ slug: "harness", id: "sp-a", name: "harness", overleg: "Overleg", overleg_tab: "tb-ov", overleg_terminals: ["t-ov"] }],
			settings: { model: "", thinking: "" },
		},
	});
	return view;
}

test("functional: the Overleg chat renders Jouw taken (N) with why/priority/source and Klaar closes one", async () => {
	const rows = [
		todo({ id: "t-1", text: "Keur de spec goed", why: "worker wacht", source: "https://example.com/spec/1", priority: "high" }),
		todo({ id: "t-2", text: "Mergen?", why: "PR groen", source: "pr:42", priority: "low" }),
		todo({ id: "t-3", space: "jury", text: "Andere space", source: "spec:j" }),
	];
	const calls = [];
	let openRows = rows.map((r) => ({ ...r }));
	stub.execImpl = async (command, args = []) => {
		calls.push([command, ...args]);
		if (command.endsWith("/bin/todo") && args[0] === "list") return { code: 0, stdout: JSON.stringify(openRows) };
		if (command.endsWith("/bin/todo") && args[0] === "done") {
			const found = openRows.find((r) => r.id === args[2]);
			openRows = openRows.filter((r) => r.id !== args[2]);
			return { code: 0, stdout: JSON.stringify({ ...found, status: "done", resolved_by: "manual" }) };
		}
		if (command === "xdg-open") return { code: 0, stdout: "" };
		return { code: 1, stdout: "" };
	};
	const view = chatView();
	const cx = makeContext();
	await view.loadTodos();
	let tree = view.render(cx);
	assert.ok(treeIds(tree).includes("chat-todo-panel"), "the panel is in the rendered chat");
	assert.ok(treeTexts(tree).includes("Jouw taken (2)"), "only this Overleg space's open todos are counted");
	assert.deepEqual(treeTexts(byId(tree, "chat-todo-0")).filter(Boolean).slice(0, 3), ["Keur de spec goed", "high", "Klaar"]);
	const row0 = byId(tree, "chat-todo-0");
	assert.ok(treeTexts(row0).includes("worker wacht"), "why is shown");
	assert.ok(treeTexts(row0).includes("bron: https://example.com/spec/1"), "source is shown as a link");
	assert.ok(!treeIds(tree).some((id) => id.includes("jury")), "another space's todo is not in this chat");
	// Jump to a URL source opens it; a key source names it in the notice.
	view.openTodoSource(rows[0], cx);
	await cx.settle();
	assert.ok(calls.some((c) => c[0] === "xdg-open" && c[1] === "https://example.com/spec/1"));
	view.openTodoSource(rows[1], cx);
	await cx.settle();
	assert.equal(view.notice, "bron: pr:42");

	view.doneTodo(rows[0], cx);
	await cx.settle();
	assert.ok(calls.some((c) => c[0].endsWith("/bin/todo") && c[1] === "done" && c[2] === "harness" && c[3] === "t-1" && c[4] === "--json"));
	tree = view.render(cx);
	assert.ok(treeTexts(tree).includes("Jouw taken (1)"), "the done todo leaves the panel at once");
	assert.ok(!treeTexts(tree).some((t) => t === "Keur de spec goed"));
	// The chat chrome survives: composer and footer still render, with Overleg usage and limits.
	assert.ok(treeIds(tree).includes("chat-composer"));
	assert.ok(treeIds(tree).includes("chat-root"));
	assert.ok(treeTexts(tree).some((t) => t.includes("tokens 0 / 40k")), "Overleg uses overleg_max_context_tokens");
	assert.ok(treeTexts(tree).some((t) => t.includes("limiet 120k · Overleg 40k")), "both configured limits stay visible");
});

test("functional: a Boss chat shows no Jouw taken panel even with todos loaded", async () => {
	stub.execImpl = async (command, args = []) =>
		command.endsWith("/bin/todo") && args[0] === "list"
			? { code: 0, stdout: JSON.stringify([todo()]) }
			: { code: 1, stdout: "" };
	const view = chatView();
	view.terminal = "t-boss";
	view.session = "/tmp/boss.jsonl";
	view.paneId = "p-boss";
	view.ctx.panes = [...view.ctx.panes, { pane: "p-boss", terminal: "t-boss", tab: "tb-boss" }];
	view.ctx.spaces[0].tabs.push({ id: "tb-boss", name: "Boss" });
	await view.loadTodos();
	const tree = view.render(makeContext());
	assert.ok(!treeIds(tree).includes("chat-todo-panel"), "a Boss chat is not the space Overleg chat");
	const bossTree = view.render(makeContext());
	assert.ok(treeTexts(bossTree).some((t) => t.includes("tokens 0 / 120k")), "a Boss chat uses max_context_tokens");
});

function chatsView() {
	const view = Object.create(ChatsMod.prototype);
	Object.assign(view, {
		handle: null,
		spaces: [
			{ id: "sp-a", name: "harness", active: false, tabs: [{ id: "tb-a", name: "Overleg" }] },
			{ id: "sp-b", name: "jury", active: false, tabs: [{ id: "tb-b", name: "Overleg" }] },
		],
		panes: [{ pane: "pa", terminal: "t-a", tab: "tb-a" }],
		agents: [],
		terminals: [],
		records: [
			{ id: "sp-a", slug: "harness", name: "harness", boss: "Boss", terminals: [], overleg_tab: "tb-a", overleg_terminals: ["t-a"] },
			{ id: "sp-b", slug: "jury", name: "jury", boss: "Boss", terminals: [], overleg_tab: "tb-b", overleg_terminals: ["t-b"] },
		],
		reads: {},
		readsRaw: null,
		readWrites: 0,
		seen: {},
		seenRaw: null,
		seenWrites: 0,
		spinTick: 0,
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
		_cx: null,
		_later: null,
		error: "",
		view: "todos",
		todos: [],
		todoLoaded: false,
		todoError: "",
	});
	return view;
}

test("functional: global Mijn taken view shows per-space counts, jumps to the owner and closes one", async () => {
	const rows = [
		todo({ id: "t-1", space: "harness", text: "Keur de spec goed", why: "worker wacht", source: "https://example.com/spec/1", priority: "high" }),
		todo({ id: "t-2", space: "harness", text: "Tweede taak", source: "spec:2", priority: "normal" }),
		todo({ id: "t-3", space: "jury", text: "Mergen?", why: "PR groen", source: "pr:42", priority: "low" }),
	];
	const calls = [];
	stub.runs = [];
	let openRows = rows.map((r) => ({ ...r }));
	stub.execImpl = async (command, args = []) => {
		calls.push([command, ...args]);
		if (command.endsWith("/bin/todo") && args[0] === "list") return { code: 0, stdout: JSON.stringify(openRows) };
		if (command.endsWith("/bin/todo") && args[0] === "done") {
			const found = openRows.find((r) => r.id === args[2]);
			openRows = openRows.filter((r) => r.id !== args[2]);
			return { code: 0, stdout: JSON.stringify({ ...found, status: "done", resolved_by: "manual" }) };
		}
		if (command === "xdg-open") return { code: 0, stdout: "" };
		return { code: 1, stdout: "" };
	};
	const view = chatsView();
	const cx = makeContext();
	view.showView("todos", cx);
	await cx.settle();
	let tree = view.render(cx);
	assert.ok(treeIds(tree).includes("chats-todos-view"));
	assert.ok(treeTexts(tree).includes("Mijn taken (3)"), "the global title carries the total count");
	assert.ok(treeTexts(byId(tree, "chats-todo-space-harness")).includes("2"), "the owning space's count is shown");
	assert.ok(treeTexts(byId(tree, "chats-todo-space-jury")).includes("1"));
	assert.ok(treeTexts(byId(tree, "chats-todo-0")).includes("Keur de spec goed"));
	assert.ok(treeTexts(byId(tree, "chats-todo-0")).includes("worker wacht"));
	assert.ok(treeTexts(byId(tree, "chats-todo-0")).includes("high"));
	assert.ok(treeTexts(byId(tree, "chats-todo-0")).includes("bron: https://example.com/spec/1"));

	// Jump to the owning space selects it and opens its chat tab.
	view.jumpTodo(rows[2], cx);
	assert.ok(stub.runs.some((call) => call.name === "space.select" && call.args.id === "sp-b"), "the owning space is selected");
	assert.ok(stub.runs.some((call) => call.name === "tab.select" || call.name === "tab.new"), "its chat tab is opened");

	view.openTodoSource(rows[0], cx);
	await cx.settle();
	assert.ok(calls.some((c) => c[0] === "xdg-open" && c[1] === "https://example.com/spec/1"));
	assert.ok(stub.runs.some((call) => call.name === "space.select" && call.args.id === "sp-a"));

	view.doneTodo(rows[1], cx);
	await cx.settle();
	assert.ok(calls.some((c) => c[0].endsWith("/bin/todo") && c[1] === "done" && c[2] === "harness" && c[3] === "t-2" && c[4] === "--json"));
	tree = view.render(cx);
	assert.ok(treeTexts(tree).includes("Mijn taken (2)"), "the closed todo leaves the global count");
	assert.ok(!treeTexts(tree).some((t) => t === "Tweede taak"));
});
