// The chat mod's pure reading of a pi session: Signal-style speakers, grouping and footer.
//
// Plain node: no herdr-app, no gpui-*, no home folder. `env -i node --test
// scripts/tests/test-chat-signal.test.mjs` runs it on a machine that never opened the app.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
	buildChatItems,
	bubbleInset,
	classifyMessage,
	classifyUserMessage,
	collectCandidates,
	containmentLabel,
	extractSessionMessages,
	footerLine,
	formatDate,
	formatTime,
	groupMessages,
	matchSessionFile,
	messageText,
	newestSessionName,
	parseProps,
	parseSessionMeta,
	resolveLabel,
	resolveWorkerLabel,
	sessionDirName,
	settingsDefaults,
	spaceForFolder,
} from "../../herdr-mods/chat/chat.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const MAIN = readFileSync(`${HERE}../../herdr-mods/chat/main.js`, "utf8");
const MOD = JSON.parse(readFileSync(`${HERE}../../herdr-mods/chat/mod.json`, "utf8"));

test("props: terminal and session are read, whitespace trimmed, junk ignored", () => {
	assert.deepEqual(parseProps({ terminal: " t2bx ", session: " /tmp/s.jsonl " }), { terminal: "t2bx", session: "/tmp/s.jsonl" });
	assert.deepEqual(parseProps(null), { terminal: "", session: "" });
	assert.deepEqual(parseProps({ terminal: 7, session: {} }), { terminal: "", session: "" });
});

test("message text: a string or only the text blocks, never thinking or toolCall", () => {
	assert.equal(messageText("hello"), "hello");
	assert.equal(
		messageText([
			{ type: "thinking", thinking: "secret" },
			{ type: "text", text: "a" },
			{ type: "toolCall", name: "bash" },
			{ type: "text", text: "b" },
		]),
		"ab",
	);
	assert.equal(messageText(undefined), "");
});

test("speaker classification: own right, assistant and relays left", () => {
	const own = classifyUserMessage("just a question");
	assert.equal(own.kind, "own");
	assert.equal(own.side, "right");
	assert.equal(own.text, "just a question");

	const hc = classifyUserMessage('  <hc from="t1z5">You ARE the worker chat-signal.\nReport.</hc>  ');
	assert.equal(hc.kind, "worker");
	assert.equal(hc.via, "hc");
	assert.equal(hc.id, "t1z5");
	assert.equal(hc.side, "left");
	assert.equal(hc.text, "You ARE the worker chat-signal.\nReport.");

	const delegate = classifyUserMessage("delegate: review-m1-e02-05 Pushed the fix as e8d8358.");
	assert.equal(delegate.kind, "worker");
	assert.equal(delegate.via, "delegate");
	assert.equal(delegate.slug, "review-m1-e02-05");
	assert.equal(delegate.side, "left");

	assert.equal(classifyMessage({ role: "assistant", text: "hi" }).kind, "assistant");
	assert.equal(classifyMessage({ role: "assistant", text: "hi" }).side, "left");
});

test("JSONL extraction skips thinking, tools, system, custom and compaction", () => {
	const lines = [
		JSON.stringify({ type: "session", cwd: "/home/someone/project" }),
		JSON.stringify({ type: "custom_message", customType: "om.memory-intro", content: "ignore me" }),
		JSON.stringify({ type: "compaction", data: "ignore" }),
		JSON.stringify({ type: "message", timestamp: "2026-12-20T10:00:00", message: { role: "system", content: "no" } }),
		JSON.stringify({ type: "message", timestamp: "2026-12-20T10:01:00", message: { role: "user", content: [{ type: "text", text: "hoi" }] } }),
		JSON.stringify({
			type: "message",
			timestamp: "2026-12-20T10:02:00",
			message: { role: "assistant", content: [{ type: "thinking", thinking: "x" }, { type: "toolCall", name: "bash" }] },
		}),
		JSON.stringify({ type: "message", timestamp: "2026-12-20T10:03:00", message: { role: "toolResult", content: "no" } }),
		JSON.stringify({
			type: "message",
			timestamp: "2026-12-20T10:04:00",
			message: { role: "assistant", content: [{ type: "text", text: "gedaan" }] },
		}),
	].join("\n");
	const messages = extractSessionMessages(lines);
	assert.deepEqual(
		messages.map((m) => [m.role, m.text, m.timestamp]),
		[
			["user", "hoi", "2026-12-20T10:01:00"],
			["assistant", "gedaan", "2026-12-20T10:04:00"],
		],
	);
});

test("session meta reads cwd, model and thinking from the change entries", () => {
	const lines = [
		JSON.stringify({ type: "session", cwd: "/home/someone/project" }),
		JSON.stringify({ type: "model_change", provider: "deepseek", modelId: "deepseek-flash" }),
		JSON.stringify({ type: "thinking_level_change", thinkingLevel: "low" }),
	].join("\n");
	assert.deepEqual(parseSessionMeta(lines), { cwd: "/home/someone/project", model: "deepseek/deepseek-flash", thinking: "low" });
	assert.deepEqual(settingsDefaults({ defaultModel: " deepseek-flash ", thinking: "medium" }), { model: "deepseek-flash", thinking: "medium" });
	assert.deepEqual(settingsDefaults({}), { model: "", thinking: "" });
});

test("speaker labels: own Jij, boss, delegate via its space, hc via resume or live space, raw fallback", () => {
	const ctx = {
		boss: "harness / harness-boss",
		delegations: { "review-m1-e02-05": { spaceName: "jurysysteem" } },
		resumes: { t1z5: { labels: { where: "harness / harness-boss" }, session_path: "/x.jsonl" } },
		spaces: [{ name: "jurysysteem", tabs: [{ name: "review-m1-e02-05", terminals: [{ terminal: "t9x", app: "pi", name: "review-m1-e02-05" }] }] }],
	};
	assert.equal(resolveLabel({ kind: "own" }, ctx), "Jij");
	assert.equal(resolveLabel({ kind: "assistant" }, ctx), "harness / harness-boss");
	assert.equal(resolveLabel({ kind: "worker", via: "delegate", slug: "review-m1-e02-05" }, ctx), "jurysysteem / review-m1-e02-05");
	assert.equal(resolveLabel({ kind: "worker", via: "hc", id: "t1z5" }, ctx), "harness / harness-boss");
	assert.equal(resolveWorkerLabel({ via: "hc", id: "t9x" }, ctx), "jurysysteem / review-m1-e02-05");
	// Unknown ids and slugs stay themselves, never an invented space.
	assert.equal(resolveWorkerLabel({ via: "hc", id: "t404" }, ctx), "t404");
	assert.equal(resolveWorkerLabel({ via: "delegate", slug: "nobody" }, ctx), "nobody");
});

test("bubbles are nearly panel-wide with a clear left/right inset", () => {
	// Own messages: small right inset, larger left inset so they read right-aligned.
	const own = bubbleInset("right");
	assert.ok(own.right <= 8);
	assert.ok(own.left >= 24 && own.left > own.right);
	// Others: mirror image, small left inset and larger right inset.
	const other = bubbleInset("left");
	assert.ok(other.left <= 8);
	assert.ok(other.right >= 24 && other.right > other.left);
	// No fixed narrow max-width; the bubble flexes to the panel and is inset by side.
	assert.doesNotMatch(MAIN, /\.max_w\(560\)/);
	assert.match(MAIN, /\.flex_1\(\)\s*\.min_w\(0\)/);
	assert.match(MAIN, /pl\(inset\.left\)\.pr\(inset\.right\)/);
	assert.match(MAIN, /bubbleInset\(/);
});

test("grouping: same speaker continues the group, a change starts a new label", () => {
	const messages = [
		{ role: "user", text: "hoi", timestamp: "2026-12-20T09:01:00" },
		{ role: "user", text: "nog eens", timestamp: "2026-12-20T09:02:00" },
		{ role: "assistant", text: "antwoord", timestamp: "2026-12-20T09:03:00" },
		{ role: "user", text: "delegate: worker-a klaar", timestamp: "2026-12-20T09:04:00" },
		{ role: "user", text: "delegate: worker-a nog iets", timestamp: "2026-12-20T09:05:00" },
		{ role: "assistant", text: "weer", timestamp: "2026-12-20T09:06:00" },
	];
	const groups = groupMessages(messages, { boss: "harness / harness-boss", delegations: { "worker-a": { spaceName: "jurysysteem" } } });
	assert.equal(groups.length, 4);
	assert.deepEqual(groups.map((g) => g.label), ["Jij", "harness / harness-boss", "jurysysteem / worker-a", "harness / harness-boss"]);
	assert.equal(groups[0].messages.length, 2);
	assert.equal(groups[2].messages.length, 2);
	assert.equal(groups[0].side, "right");
	assert.equal(groups[1].side, "left");
});

test("timestamps are visible on every group and a new day gets a date divider", () => {
	assert.equal(formatTime("2026-12-20T09:05:00"), "09:05");
	assert.equal(formatTime("nonsense"), "");
	assert.equal(formatDate("2026-12-20T09:05:00"), "zondag 20 december 2026");
	const items = buildChatItems(
		[
			{ role: "user", text: "a", timestamp: "2026-12-20T23:59:00" },
			{ role: "assistant", text: "b", timestamp: "2026-12-21T00:01:00" },
		],
		{ boss: "harness / harness-boss" },
	);
	assert.deepEqual(items.map((item) => item.type), ["date", "group", "date", "group"]);
	assert.equal(items[1].time, "23:59");
	assert.equal(items[3].time, "00:01");
	assert.equal(items[2].label, "maandag 21 december 2026");
});

test("footer: model · thinking · sandboxed|bare, sandboxed unless bare", () => {
	assert.equal(footerLine({ model: "deepseek-flash", thinking: "low", containment: "sandboxed" }), "deepseek-flash · low · sandboxed");
	assert.equal(footerLine({ model: "deepseek-flash", thinking: "low", containment: "bare" }), "deepseek-flash · low · bare");
	assert.equal(containmentLabel({ mode: "bare" }), "bare");
	assert.equal(containmentLabel({ mode: "sandboxed" }), "sandboxed");
	assert.equal(containmentLabel({ record: { boss_argv: ["/home/someone/.pi/bin/pi-bare"] } }), "bare");
	assert.equal(containmentLabel({ record: { boss_argv: ["/bin/bash", "/home/someone/.pi/sandbox/pi-sandbox.sh", "--", "pi"] } }), "sandboxed");
	assert.equal(containmentLabel({}), "sandboxed");
});

test("session file resolution: newest wins and a one-character path typo is corrected", () => {
	assert.equal(
		newestSessionName([
			"2026-12-08T13-15-50-702Z_01a255cb-d22c-7036-857b-11d544fe582b.jsonl",
			"2026-12-08T15-59-38-792Z_01a25661-c928-7432-add5-4e83dcfa8743.jsonl",
			"notes.txt",
		]),
		"2026-12-08T15-59-38-792Z_01a25661-c928-7432-add5-4e83dcfa8743.jsonl",
	);
	assert.equal(newestSessionName([]), "");

	const dir = "/home/mark/.pi/agent/sessions/--home-mark-projects-graive-robbers--";
	const real = "2026-12-08T13-15-50-702Z_01a255cb-d22c-7036-857b-11d544fe582b.jsonl";
	assert.equal(matchSessionFile(`${dir}/${real}`, [real]), `${dir}/${real}`);
	// Screenshot-style typo `1fd` for `11d`: the existing file is found.
	const typo = "2026-12-08T13-15-50-702Z_01a255cb-d22c-7036-857b-1fd544fe582b.jsonl";
	assert.equal(matchSessionFile(`${dir}/${typo}`, [real]), `${dir}/${real}`);
	// Two equally near files is ambiguous: never guess another session.
	assert.equal(matchSessionFile(`${dir}/${typo}`, [real, typo.replace("1fd", "1ed")]), "");
	assert.equal(matchSessionFile(`${dir}/${real}`, ["totally-other.jsonl"]), "");
});

test("the chat reads big sessions through the tail fallback and resolves before loading them", () => {
	assert.match(MAIN, /newestSessionName\(/);
	assert.match(MAIN, /matchSessionFile\(/);
	assert.match(MAIN, /resolveSession\(/);
	assert.match(MAIN, /readSession\(file\)/);
	assert.match(MAIN, /exec\("tail", \["-n", "400", file\]/);
});

test("choosing a space by folder and the session folder slug", () => {
	const records = [{ name: "harness", project: "/home/mark/.pi" }];
	assert.equal(spaceForFolder(records, "/home/mark/.pi/sub")?.name, "harness");
	assert.equal(spaceForFolder(records, "/home/mark/other"), null);
	assert.equal(sessionDirName("/home/mark/.pi"), "--home-mark-.pi--");
	assert.equal(sessionDirName("/home/mark/projects/jurysysteem"), "--home-mark-projects-jurysysteem--");
});

test("empty state candidates come from resumes and live terminals without duplicates", () => {
	const rows = collectCandidates({
		resumes: { t1z5: { terminal: "t1z5", session_path: "/s/one.jsonl", cwd: "/home/mark/.pi", labels: { where: "harness / harness-boss" } } },
		agents: [{ terminal: "t1z5", app: "pi" }, { terminal: "t9x", app: "pi", name: "worker", cwd: "/home/mark/x" }],
		terminals: [],
		spaces: [],
		records: [],
	});
	assert.equal(rows.length, 2);
	assert.equal(rows[0].terminal, "t1z5");
	assert.equal(rows[0].session, "/s/one.jsonl");
	assert.equal(rows[0].label, "harness / harness-boss");
	assert.equal(rows[1].terminal, "t9x");
});

test("the mod uses the app's pieces: watchFolder, hc send, the Dutch placeholder and footer", () => {
	assert.deepEqual(MOD, { place: "none", focusable: true });
	assert.match(MAIN, /watchFolder\(/);
	assert.match(MAIN, /hc\(\["send", terminal, text/);
	assert.match(MAIN, /Schrijf een bericht…/);
	assert.match(MAIN, /footerLine\(/);
	assert.match(MAIN, /collectCandidates\(/);
	assert.match(MAIN, /spaceForFolder\(/);
	// Pure module stays free of the app and filesystem.
	const SOURCE = readFileSync(`${HERE}../../herdr-mods/chat/chat.mjs`, "utf8");
	assert.doesNotMatch(SOURCE, /^\s*import\s/m);
	assert.doesNotMatch(SOURCE, /readTextFile|from "herdr"|from "gpui-/);
});
