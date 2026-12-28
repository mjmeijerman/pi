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
	deliveryMarker,
	extractSessionMessages,
	footerLine,
	formatDate,
	formatTokens,
	formatTime,
	groupMessages,
	limitsLine,
	matchSessionFile,
	messageText,
	newestSessionName,
	parseContextSettings,
	parseProps,
	parseSessionMeta,
	WORKER_COLORS,
	assignWorkerColors,
	scrollPlan,
	markOutboxSent,
	quoteReply,
	reconcileOutbox,
	replySnippet,
	resolveLabel,
	resolveWorkerLabel,
	workerColor,
	sessionDirName,
	settingsDefaults,
	spaceForFolder,
	tokenLimitFor,
	usageLine,
	typingIndicator,
	withOutbox,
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
	assert.deepEqual(parseSessionMeta(lines), { cwd: "/home/someone/project", model: "deepseek/deepseek-flash", thinking: "low", usage: 0 });
	assert.deepEqual(settingsDefaults({ defaultModel: " deepseek-flash ", thinking: "medium" }), { model: "deepseek-flash", thinking: "medium" });
	assert.deepEqual(settingsDefaults({}), { model: "", thinking: "" });
});

test("session meta takes the newer assistant message model over a stale model_change", () => {
	const lines = [
		JSON.stringify({ type: "session", cwd: "/home/someone/project" }),
		JSON.stringify({ type: "model_change", provider: "deepseek", modelId: "deepseek-flash" }),
		JSON.stringify({ type: "thinking_level_change", thinkingLevel: "low" }),
		JSON.stringify({
			type: "message",
			timestamp: "2026-12-24T13:00:00Z",
			message: { role: "assistant", content: [{ type: "text", text: "hoi" }] },
			provider: "openai",
			model: "gpt-6",
			thinkingLevel: "high",
		}),
	].join("\n");
	assert.deepEqual(parseSessionMeta(lines), { cwd: "/home/someone/project", model: "openai/gpt-6", thinking: "high", usage: 0 });
	// Nested message fields work too, and a later model_change still wins over the message.
	const later = [
		lines,
		JSON.stringify({ type: "message", message: { role: "assistant", provider: "anthropic", model: "claude-x", thinkingLevel: "medium" } }),
		JSON.stringify({ type: "model_change", provider: "deepseek", modelId: "deepseek-flash" }),
	].join("\n");
	assert.deepEqual(parseSessionMeta(later), { cwd: "/home/someone/project", model: "deepseek/deepseek-flash", thinking: "medium", usage: 0 });
});

test("session meta reads the latest assistant usage totalTokens, 0 when none", () => {
	const msg = (tokens) => JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "x" }], usage: { totalTokens: tokens } } });
	assert.equal(parseSessionMeta("").usage, 0);
	assert.equal(parseSessionMeta(JSON.stringify({ type: "message", message: { role: "user", usage: { totalTokens: 999 } } })).usage, 0);
	assert.equal(parseSessionMeta(msg(66500)).usage, 66500);
	assert.equal(parseSessionMeta([msg(1000), msg(66500)].join("\n")).usage, 66500);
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

test("each worker sender gets its own readable, non-purple color; the boss keeps the theme purple", () => {
	const palette = assignWorkerColors(["delegate:worker-b", "hc:t1z5", "delegate:worker-a"]);
	const keys = Object.keys(palette);
	assert.equal(keys.length, 3);
	const ids = keys.map((key) => palette[key].id);
	assert.equal(new Set(ids).size, 3);
	// Deterministic: the same names assign the same slots regardless of order or arrival.
	assert.deepEqual(assignWorkerColors(["hc:t1z5", "delegate:worker-a", "delegate:worker-b"]), palette);
	assert.equal(workerColor("delegate:worker-a").id, palette["delegate:worker-a"].id);
	// Every palette entry is dark-surface readable and avoids purple (boss keeps t.raised).
	const lum = (hex) => {
		const [r, g, b] = [1, 3, 5].map((at) => {
			const v = parseInt(hex.slice(at, at + 2), 16) / 255;
			return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
		});
		return 0.2126 * r + 0.7152 * g + 0.0722 * b;
	};
	const contrast = (a, b) => {
		const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
		return (hi + 0.05) / (lo + 0.05);
	};
	for (const entry of WORKER_COLORS) {
		assert.match(entry.bg, /^#[0-9a-f]{6}$/);
		assert.ok(contrast(entry.label, entry.bg) >= 4.5, `${entry.id} label contrast`);
		const [r, g, b] = [1, 3, 5].map((at) => parseInt(entry.bg.slice(at, at + 2), 16));
		assert.ok(!(r > b * 0.9 && b > g * 1.15 && b > 60), `${entry.id} is not purple`);
	}
	// The chat renders worker fill/border/dot from the group color, assistant keeps t.raised.
	const messages = [
		{ role: "assistant", text: "boss", timestamp: "2026-12-20T09:00:00" },
		{ role: "user", text: "delegate: worker-a klaar", timestamp: "2026-12-20T09:01:00" },
		{ role: "user", text: '<hc from="t7">worker-b klaar</hc>', timestamp: "2026-12-20T09:02:00" },
	];
	const groups = groupMessages(messages, { boss: "harness / Boss", delegations: { "worker-a": { spaceName: "harness" } } });
	assert.equal(groups[0].kind, "assistant");
	assert.equal(groups[0].color, null);
	assert.notEqual(groups[1].color.id, groups[2].color.id);
	assert.equal(groups[1].color.id, palette["delegate:worker-a"].id);
	assert.match(MAIN, /item\.kind === "worker" \? item\.color : null/);
	assert.match(MAIN, /worker\.bg/);
	assert.match(MAIN, /worker\.border/);
	assert.match(MAIN, /\.bg\(worker\.dot\)/);
});

test("own messages show sending -> queued -> read, and appear immediately while boss is busy", () => {
	let outbox = [{ id: "m1", text: "hoi", status: "sending", timestamp: "2026-12-20T10:00:00" }];
	// Optimistic bubble appears on the right before hc accepts it.
	const items = withOutbox([], outbox);
	assert.equal(items.length, 1);
	assert.equal(items[0].side, "right");
	assert.equal(items[0].status, "sending");
	assert.equal(deliveryMarker("sending"), "…");

	// hc send accepted it while the boss is still busy: queued (delivered, not yet answered).
	outbox = markOutboxSent(outbox, "m1");
	assert.equal(outbox[0].status, "queued");
	assert.equal(deliveryMarker("queued"), "✓");
	let messages = [{ role: "user", text: "hoi", timestamp: "2026-12-20T10:00:01" }];
	outbox = reconcileOutbox(outbox, messages);
	assert.equal(outbox[0].status, "queued");
	const queuedItems = withOutbox(buildChatItems(messages, { boss: "harness / Boss" }), outbox);
	assert.equal(queuedItems.filter((it) => it.type === "group").length, 1, "no duplicate bubble once the session has it");
	assert.equal(queuedItems.at(-1).status, "queued");

	// Boss picked it up and answered: read.
	messages = [...messages, { role: "assistant", text: "antwoord", timestamp: "2026-12-20T10:00:05" }];
	outbox = reconcileOutbox(outbox, messages);
	assert.equal(outbox[0].status, "read");
	assert.equal(deliveryMarker("read"), "✓✓");
	const readItems = withOutbox(buildChatItems(messages, { boss: "harness / Boss" }), outbox);
	assert.equal(readItems.at(-2).status, "read");
	// Sending never jumps ahead of the hc result.
	assert.equal(reconcileOutbox([{ id: "x", text: "hoi", status: "sending" }], messages)[0].status, "sending");
	assert.match(MAIN, /chat-reply-bar/);
});

test("reply/quote carries sender and snippet above the own message and can be cancelled", () => {
	assert.equal(replySnippet("  een   lange\nberichttekst  "), "een lange berichttekst");
	assert.equal(replySnippet("abcdefghij", 6), "abcde…");
	const reply = { label: "harness / Boss", text: "Het antwoord op je vraag is ja." };
	const quoted = quoteReply(reply, "Kun je dat uitleggen?");
	assert.equal(quoted, '> harness / Boss: Het antwoord op je vraag is ja.\n\nKun je dat uitleggen?');
	assert.equal(quoteReply(null, "gewoon"), "gewoon");
	// Outgoing bubble text keeps the quote above the new message.
	const items = withOutbox([], [{ id: "r1", text: quoted, status: "sending", timestamp: "2026-12-20T10:00:00" }]);
	assert.ok(items[0].messages[0].text.startsWith("> harness / Boss: "));
	assert.match(MAIN, /this\.reply = \{ label: item\.label, text: message\.text \}/);
	assert.match(MAIN, /this\.reply = null/);
	assert.match(MAIN, /Annuleren/);
	assert.match(MAIN, /replySnippet\(/);
	assert.match(MAIN, /quoteReply\(/);
});

test("scrolling follows new messages only at the bottom and keeps reading position otherwise", () => {
	// First render lands at the bottom.
	assert.equal(scrollPlan({ previous: 0, next: 12, atBottom: false, first: true }), true);
	// At the bottom with new items: follow.
	assert.equal(scrollPlan({ previous: 12, next: 14, atBottom: true }), true);
	// Same item count at the bottom: the tail window slides forward, so still follow —
	// otherwise GPUI resets the new list to offset 0 and the chat jumps to the top.
	assert.equal(scrollPlan({ previous: 14, next: 14, atBottom: true }), true);
	assert.equal(scrollPlan({ previous: 14, next: 12, atBottom: true }), true);
	// Reading back higher up: new replies must not jump the view away.
	assert.equal(scrollPlan({ previous: 14, next: 16, atBottom: false }), false);
	// Sending a message yourself always returns to the bottom.
	assert.equal(scrollPlan({ previous: 16, next: 17, atBottom: false, force: true }), true);
	// The scroll container is bounded (flex_1 + min_h(0)) so the scrollbar reaches old messages.
	assert.match(MAIN, /id\("chat-scroll"\)[\s\S]{0,160}flex_1\(\)[\s\S]{0,80}min_h\(0\)[\s\S]{0,120}overflow_y_scrollbar\(\)[\s\S]{0,80}track_scroll\(this\.scroll\)/);
	assert.match(MAIN, /scrollAtBottom\(\)/);
	assert.match(MAIN, /scrollPlan\(/);
	assert.match(MAIN, /wasAtBottom/);
});

test("typing indicator shows while a sent message awaits a reply and clears on the answer", () => {
	const sentAt = Date.parse("2026-12-20T10:00:00");
	const now = sentAt + 5000;
	// The person just sent; the old assistant message predates the send: still typing.
	const before = [{ role: "assistant", text: "old", timestamp: "2026-12-20T09:59:00" }];
	assert.equal(typingIndicator(before, { sentAt, now, working: false }), true);
	// Own message landed in the session, no reply yet: typing.
	const own = [...before, { role: "user", text: "hoi", timestamp: "2026-12-20T10:00:01" }];
	assert.equal(typingIndicator(own, { sentAt, now, working: false }), true);
	// Reply arrived after the send: indicator disappears.
	const answered = [...own, { role: "assistant", text: "antwoord", timestamp: "2026-12-20T10:00:04" }];
	assert.equal(typingIndicator(answered, { sentAt, now, working: false }), false);
	// A stale send times out.
	assert.equal(typingIndicator(answered, { sentAt, now: sentAt + 200000, working: false }), false);
	// A visible assistant answer always clears the indicator, even if the working status is stale.
	assert.equal(typingIndicator(before, { sentAt: 0, working: true }), false);
	assert.equal(typingIndicator(answered, { sentAt, now, working: true }), false);
	assert.equal(typingIndicator([{ role: "assistant", text: "klaar", timestamp: "2026-12-20T10:00:04" }], { sentAt: 0, working: false }), false);
	// A user or relayed-worker message left at the end does not mean the Boss is typing when idle.
	assert.equal(typingIndicator([{ role: "user", text: "hoi", timestamp: "2026-12-20T10:00:01" }], { sentAt: 0, working: false }), false);
	assert.equal(typingIndicator([{ role: "user", text: "delegate: worker klaar", timestamp: "2026-12-20T10:00:01" }], { sentAt: 1000, now: 500000, working: false }), false);
	// It still shows when Herdr reports the Boss working on an unanswered user message.
	assert.equal(typingIndicator([{ role: "user", text: "hoi", timestamp: "2026-12-20T10:00:01" }], { sentAt: 0, working: true }), true);
	assert.doesNotMatch(MAIN, /typingIndicator\(/);
	assert.doesNotMatch(MAIN, /aan het typen…/);
	assert.doesNotMatch(MAIN, /chat-typing/);
	assert.match(MAIN, /typingVisible\(\) \{[\s\S]{0,160}return false;/);
	// The working status is re-read every tick, not only once at boot.
	assert.match(MAIN, /async poll\(cx\)[\s\S]{0,500}this\.ctx\.agents = await callList\(agents\)/);
	assert.match(MAIN, /this\.ctx\.terminals = await callList\(terminals\)/);
	// An answer also clears the pending send timestamp so a stale sentAt cannot keep it on.
	assert.match(MAIN, /lastMessage\?\.role === "assistant"[\s\S]{0,220}this\.sentAt = 0/);
});

test("worker colors fill the palette without collisions and the 9th wraps deterministically", () => {
	// Eight distinct workers each get a different slot, regardless of order.
	const names = Array.from({ length: 8 }, (_, i) => `delegate:worker-${i}`);
	const palette = assignWorkerColors(names);
	assert.equal(new Set(Object.values(palette).map((c) => c.id)).size, 8);
	assert.deepEqual(assignWorkerColors([...names].reverse()), palette);
	// More workers than palette entries: still deterministic and never a crash.
	const nine = [...names, "delegate:worker-8"];
	const wide = assignWorkerColors(nine);
	assert.deepEqual(assignWorkerColors([...nine].reverse()), wide);
	assert.equal(Object.keys(wide).length, 9);
	assert.ok(wide["delegate:worker-8"]);
});

test("outbox transitions never move backwards and an answer before the send is not 'read'", () => {
	// Already queued or read stays put on a duplicate send ack.
	assert.equal(markOutboxSent([{ id: "m1", text: "x", status: "queued" }], "m1")[0].status, "queued");
	assert.equal(markOutboxSent([{ id: "m1", text: "x", status: "read" }], "m1")[0].status, "read");
	// Unknown ids and missing statuses are left untouched.
	assert.equal(markOutboxSent([{ id: "m2", text: "x", status: "sending" }], "m1")[0].status, "sending");
	assert.equal(deliveryMarker("other"), "");
	// An assistant reply that predates the user message does not mark it read.
	const queued = [{ id: "m1", text: "hoi", status: "queued", timestamp: "2026-12-20T10:00:00" }];
	const earlyReply = [
		{ role: "assistant", text: "eerder", timestamp: "2026-12-20T09:59:00" },
		{ role: "user", text: "hoi", timestamp: "2026-12-20T10:00:01" },
	];
	assert.equal(reconcileOutbox(queued, earlyReply)[0].status, "queued");
	assert.equal(withOutbox([], queued)[0].status, "queued");
});

test("typing indicator and scroll policy handle empty and stale states", () => {
	// Nothing sent, nothing working: no indicator.
	assert.equal(typingIndicator([], { sentAt: 0, now: 1000, working: false }), false);
	// A fresh send alone shows typing even with no session messages yet.
	assert.equal(typingIndicator([], { sentAt: 1000, now: 2000, working: false }), true);
	// An assistant message older than a fresh send still leaves the indicator on.
	const stale = [{ role: "assistant", text: "old", timestamp: "2026-12-20T09:59:00" }];
	assert.equal(typingIndicator(stale, { sentAt: Date.parse("2026-12-20T10:00:00"), now: Date.parse("2026-12-20T10:00:05") }), true);
	// An out-of-window send with no working state and an assistant last: no indicator.
	assert.equal(typingIndicator(stale, { sentAt: 1000, now: 500000, working: false }), false);
	// Scroll: first render of an empty chat does not scroll; force with nothing new does not either.
	assert.equal(scrollPlan({ previous: 0, next: 0, first: true }), false);
	assert.equal(scrollPlan({ previous: 0, next: 0, atBottom: false, force: true }), false);
	// Not at the bottom and nothing new: stay put.
	assert.equal(scrollPlan({ previous: 5, next: 5, atBottom: false }), false);
	// Reply snippet at exactly max is not truncated; a blank label falls back.
	assert.equal(replySnippet("abcde", 5), "abcde");
	assert.equal(quoteReply({ label: "   ", text: "ja" }, "oké"), "> bericht: ja\n\noké");
	assert.equal(quoteReply({ label: "Boss", text: "   " }, "oké"), "oké");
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
	assert.equal(formatTokens(0), "0");
	assert.equal(formatTokens(66500), "66,5k");
	assert.equal(formatTokens(120000), "120k");
	assert.equal(formatTokens(40000), "40k");
	assert.equal(usageLine({ usage: 66500, limit: 120000 }), "tokens 66,5k / 120k");
	assert.equal(limitsLine({ max_context_tokens: 120000, overleg_max_context_tokens: 40000 }), "limiet 120k · Overleg 40k");
	// Missing or invalid files fall back to bin/context-settings defaults.
	assert.deepEqual(parseContextSettings(null, null), { max_context_tokens: 120000, overleg_max_context_tokens: 40000 });
	assert.deepEqual(parseContextSettings("{bad", "[]"), { max_context_tokens: 120000, overleg_max_context_tokens: 40000 });
	assert.deepEqual(parseContextSettings({ max_context_tokens: -1, overleg_max_context_tokens: "x" }, null), { max_context_tokens: 120000, overleg_max_context_tokens: 40000 });
	// Global sets both keys; a per-space key wins over global, key by key.
	const global = { max_context_tokens: 200000, overleg_max_context_tokens: 50000 };
	const space = { max_context_tokens: 300000 };
	assert.deepEqual(parseContextSettings(global, null), { max_context_tokens: 200000, overleg_max_context_tokens: 50000 });
	assert.deepEqual(parseContextSettings(global, space), { max_context_tokens: 300000, overleg_max_context_tokens: 50000 });
	// The Overleg role uses overleg_max_context_tokens; Boss and workers use max_context_tokens.
	assert.equal(tokenLimitFor({ max_context_tokens: 300000, overleg_max_context_tokens: 50000 }, "overleg"), 50000);
	assert.equal(tokenLimitFor({ max_context_tokens: 300000, overleg_max_context_tokens: 50000 }, "boss"), 300000);
	assert.equal(tokenLimitFor(null, "overleg"), 40000);
	assert.equal(tokenLimitFor(null, "boss"), 120000);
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

test("the chat window is black and the composer bar stays distinct from it", () => {
	assert.match(MAIN, /id\("chat-root"\)[\s\S]{0,120}\.bg\("#000000"\)/);
	assert.match(MAIN, /id\("chat-composer"\)[\s\S]{0,300}\.border_color\(t\.input\)\s*\.bg\("#1c1c1c"\)/);
	assert.match(MAIN, /\.border_t_1\(\)[\s\S]{0,120}\.bg\("#101010"\)/);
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
	assert.match(MAIN, /usageLine\(/);
	assert.match(MAIN, /limitsLine\(/);
	assert.match(MAIN, /parseContextSettings\(/);
	assert.match(MAIN, /context-settings\.json/);
	assert.match(MAIN, /collectCandidates\(/);
	assert.match(MAIN, /spaceForFolder\(/);
	// Pure module stays free of the app and filesystem.
	const SOURCE = readFileSync(`${HERE}../../herdr-mods/chat/chat.mjs`, "utf8");
	assert.doesNotMatch(SOURCE, /^\s*import\s/m);
	assert.doesNotMatch(SOURCE, /readTextFile|from "herdr"|from "gpui-/);
});
