/**
 * chat-backlog: the last rounds stay readable after a compaction.
 *
 * Covers agent/extensions/chat-backlog.ts: the pure buildBacklog helper
 * (recent user/assistant text only, clipped, speakers, timestamps), the
 * collapsed/expanded renderer and the session_compact registration. The
 * calm-view hide-list must leave `chat.backlog` visible.
 */
import "./helpers/hooks.ts";
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createFakePi } from "./helpers/fake-pi.ts";

// Loaded after the hooks, so `@earendil-works/pi-tui` resolves to the stub.
const {
	default: chatBacklog,
	BACKLOG_ENTRY_TYPE,
	BACKLOG_SHOWN,
	BACKLOG_SIZE,
	BACKLOG_TEXT_LIMIT,
	backlogLines,
	buildBacklog,
	clipText,
	formatClock,
	messageText,
	renderBacklog,
	speakerFor,
	toMillis,
} = await import("../chat-backlog.ts");
const { createEntryRenderer, isHiddenEntryType } = await import("../calm-view.ts");

const EMPTY_THEME = { fg: (_color: string, text: string) => text };

function userEntry(text: string, timestamp = "2026-12-20T09:05:00.000Z") {
	return { type: "message", timestamp, message: { role: "user", content: [{ type: "text", text }] } };
}

function assistantEntry(text: string, timestamp = "2026-12-20T09:06:00.000Z") {
	return { type: "message", timestamp, message: { role: "assistant", content: [{ type: "text", text }] } };
}

function clock(hours: number, minutes: number): number {
	return new Date(2026, 0, 1, hours, minutes, 0, 0).getTime();
}

const plain = (line: string) => line.replace(/\u001b\[[0-9;]*m/g, "");
const stripTerminalSequences = plain;

describe("pure helpers", () => {
	test("clipText flattens whitespace and clips at the limit with an ellipsis", () => {
		assert.equal(clipText("  a  b\n c\t "), "a b c");
		assert.equal(clipText("x".repeat(BACKLOG_TEXT_LIMIT)), "x".repeat(BACKLOG_TEXT_LIMIT));
		const clipped = clipText("y".repeat(BACKLOG_TEXT_LIMIT + 10));
		assert.equal(clipped.length, BACKLOG_TEXT_LIMIT);
		assert.equal(clipped, `${"y".repeat(BACKLOG_TEXT_LIMIT - 1)}…`);
		assert.equal(clipText("abcdef", 4), "abc…");
	});

	test("messageText reads string and text blocks only", () => {
		assert.equal(messageText("hello"), "hello");
		assert.equal(messageText(null), "");
		assert.equal(messageText(42), "");
		assert.equal(
			messageText([
				null,
				{ type: "thinking", text: "hidden" },
				{ type: "toolCall", text: "hidden" },
				{ type: "image", data: "x" },
				{ type: "text", text: "one " },
				{ type: "text", text: 7 },
				{ type: "text" },
				{ type: "text", text: "two" },
			]),
			"one two",
		);
	});

	test("speakerFor names the assistant, delegate slugs, herdr relays and the person", () => {
		assert.equal(speakerFor("assistant", "anything"), "assistant");
		assert.equal(speakerFor("user", "delegate: chat-wide is reported — /home/mark/.pi"), "delegate: chat-wide");
		assert.equal(speakerFor("user", "delegate:chat-wide is reported"), "delegate: chat-wide");
		assert.equal(speakerFor("user", "not a delegate: chat-wide"), "jij");
		assert.equal(speakerFor("user", 'hc from="t2dj" a message'), "hc from=t2dj");
		assert.equal(speakerFor("user", 'hc  from="t2dj" a message'), "hc from=t2dj");
		assert.equal(speakerFor("user", 'quote hc from="t2dj" later'), "jij");
		assert.equal(speakerFor("user", "plain text"), "jij");
		assert.equal(speakerFor("user", "hc - run programs"), "jij");
	});

	test("toMillis keeps epoch numbers and ISO strings, drops the rest", () => {
		const iso = "2026-12-20T09:05:00.000Z";
		assert.equal(toMillis(1234), 1234);
		assert.equal(toMillis(iso), Date.parse(iso));
		assert.equal(toMillis(Number.NaN), undefined);
		assert.equal(toMillis(Number.POSITIVE_INFINITY), undefined);
		assert.equal(toMillis("not a date"), undefined);
		assert.equal(toMillis(undefined), undefined);
		assert.equal(toMillis({}), undefined);
	});

	test("formatClock prints HH:MM in local time", () => {
		assert.equal(formatClock(clock(9, 5)), "09:05");
		assert.equal(formatClock(clock(14, 30)), "14:30");
	});
});

describe("buildBacklog", () => {
	test("returns nothing for a non-array input", () => {
		assert.deepEqual(buildBacklog(undefined), []);
		assert.deepEqual(buildBacklog("not entries"), []);
		assert.deepEqual(buildBacklog({}), []);
	});

	test("keeps only user and assistant text, oldest first, with speakers and timestamps", () => {
		const entries = [
			null,
			"junk",
			{ type: "custom", customType: "om.cost", data: { n: 1 }, timestamp: "2026-12-20T09:00:00.000Z" },
			{ type: "custom", customType: "other", message: { role: "user", content: "x" }, timestamp: "2026-12-20T09:00:00.000Z" },
			{ type: "message", timestamp: "2026-12-20T09:00:00.000Z" },
			{ type: "message", timestamp: "2026-12-20T09:00:00.000Z", message: { role: "system", content: "rules" } },
			{ type: "message", timestamp: "2026-12-20T09:00:00.000Z", message: { role: "toolResult", content: [{ type: "text", text: "tool" }] } },
			{ type: "message", timestamp: "2026-12-20T09:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "   " }] } },
			userEntry("hoi"),
			{
				type: "message",
				timestamp: "2026-12-20T09:05:02.000Z",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", text: "secret thinking" },
						{ type: "text", text: "antwoord " },
						{ type: "toolCall", id: "t1", name: "bash", arguments: {} },
						{ type: "text", text: "klaar" },
					],
				},
			},
			{ type: "message", timestamp: "2026-12-20T09:06:00.000Z", message: { role: "user", content: "delegate: chat-wide is reported — done" } },
			{ type: "message", timestamp: "2026-12-20T09:07:00.000Z", message: { role: "user", content: 'hc from="t1" ping' } },
		];
		const messages = buildBacklog(entries);
		assert.equal(messages.length, 4);
		assert.deepEqual(messages[0], {
			role: "user",
			speaker: "jij",
			timestamp: Date.parse("2026-12-20T09:05:00.000Z"),
			text: "hoi",
		});
		assert.equal(messages[1].speaker, "assistant");
		assert.equal(messages[1].text, "antwoord klaar");
		assert.equal(messages[2].speaker, "delegate: chat-wide");
		assert.equal(messages[3].speaker, "hc from=t1");
	});

	test("takes the timestamp from the message when the entry has none, and skips undated messages", () => {
		const messages = buildBacklog([
			{ type: "message", message: { role: "user", content: "hi", timestamp: "2026-12-20T09:05:00.000Z" } },
			{ type: "message", timestamp: "nonsense", message: { role: "user", content: "lost" } },
			{ type: "message", message: { role: "assistant", content: "undated" } },
		]);
		assert.equal(messages.length, 1);
		assert.equal(messages[0].text, "hi");
		assert.equal(messages[0].timestamp, Date.parse("2026-12-20T09:05:00.000Z"));
	});

	test("clips long messages to the text limit", () => {
		const messages = buildBacklog([userEntry("z".repeat(BACKLOG_TEXT_LIMIT + 50))]);
		assert.equal(messages.length, 1);
		assert.equal(messages[0].text.length, BACKLOG_TEXT_LIMIT);
		assert.ok(messages[0].text.endsWith("…"));
	});

	test("keeps the last twelve by default, or the last n", () => {
		const entries = Array.from({ length: 20 }, (_, i) => userEntry(`m${i}`));
		const all = buildBacklog(entries);
		assert.equal(all.length, BACKLOG_SIZE);
		assert.equal(all.length, 12);
		assert.equal(all[0].text, "m8");
		assert.equal(all[11].text, "m19");
		assert.deepEqual(
			buildBacklog(entries, 2).map((m) => m.text),
			["m18", "m19"],
		);
	});
});

describe("rendering", () => {
	const messages = Array.from({ length: 12 }, (_, i) => ({
		role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
		speaker: i % 2 === 0 ? "jij" : "assistant",
		timestamp: clock(9, i),
		text: `bericht ${i}`,
	}));

	test("collapsed lines show the newest 8 with a count hint; expanded shows all 12", () => {
		const collapsed = backlogLines(messages, false);
		assert.equal(collapsed[0], "Teruglezen (laatste rondes)");
		assert.equal(collapsed.length, 1 + BACKLOG_SHOWN + 1);
		assert.equal(collapsed[1], "09:04 jij: bericht 4");
		assert.equal(collapsed[8], "09:11 assistant: bericht 11");
		assert.equal(collapsed[9], "… +4 meer");

		const hinted = backlogLines(messages, false, (key, description) => `${key} ${description}`);
		assert.equal(hinted[9], "… +4 meer (app.tools.expand to expand)");

		const expanded = backlogLines(messages, true);
		assert.equal(expanded.length, 1 + 12);
		assert.equal(expanded[1], "09:00 jij: bericht 0");
		assert.equal(expanded[12], "09:11 assistant: bericht 11");
		assert.ok(!expanded.some((line) => line.includes("meer")));
	});

	test("collapsed lines default to newest 8, and exactly 8 needs no hint", () => {
		assert.equal(backlogLines(messages).length, 1 + BACKLOG_SHOWN + 1);
		const eight = backlogLines(messages.slice(4));
		assert.equal(eight.length, 1 + 8);
		assert.equal(eight.at(-1), "09:11 assistant: bericht 11");
	});

	test("renderBacklog is undefined without stored messages", () => {
		assert.equal(renderBacklog({ data: {} }), undefined);
		assert.equal(renderBacklog({ data: { messages: "nope" } }), undefined);
		assert.equal(renderBacklog(undefined), undefined);
		assert.equal(renderBacklog({ data: { messages: [] } }), undefined);
	});

	test("renderBacklog dims the lines, respects expanded and clips to width", () => {
		const entry = { customType: BACKLOG_ENTRY_TYPE, data: { messages } };
		const seen: [string, string][] = [];
		const theme = { fg: (color: string, text: string) => (seen.push([color, text]), `<${color}>${text}</${color}>`) };

		const collapsed = renderBacklog(entry, {}, theme)!;
		const lines = collapsed.render(200);
		assert.equal(lines.length, 1 + BACKLOG_SHOWN + 1);
		assert.equal(lines[0], "<dim>Teruglezen (laatste rondes)</dim>");
		assert.ok(seen.every(([color]) => color === "dim"));
		collapsed.invalidate();

		const expanded = renderBacklog(entry, { expanded: true })!;
		assert.equal(expanded.render(200).length, 1 + 12);
		assert.equal(renderBacklog(entry, { expanded: false }, EMPTY_THEME)!.render(200).length, 1 + BACKLOG_SHOWN + 1);
		assert.equal(renderBacklog(entry, null, EMPTY_THEME)!.render(200).length, 1 + BACKLOG_SHOWN + 1);

		const narrow = renderBacklog(entry, {}, EMPTY_THEME)!.render(16);
		assert.equal(plain(narrow[0]), "Teruglezen (laa…");
		assert.ok(narrow.every((line) => stripTerminalSequences(line).length <= 16));
	});
});

describe("registration and compaction timing", () => {
	test("registers the entry renderer for chat.backlog and the calm hide-list leaves it alone", () => {
		const entryRenderers = new Map<string, any>();
		const fake = createFakePi({ registerEntryRenderer: (type: string, renderer: any) => entryRenderers.set(type, renderer) });
		chatBacklog(fake.pi);
		assert.equal(entryRenderers.has(BACKLOG_ENTRY_TYPE), true);
		assert.equal(entryRenderers.has("chat.backlog"), true);
		assert.equal(isHiddenEntryType(BACKLOG_ENTRY_TYPE), false);
		assert.equal(createEntryRenderer(() => true)({ customType: BACKLOG_ENTRY_TYPE }), undefined);
	});

	test("session_compact appends the backlog entry with the last 12 messages", async () => {
		const appended: { customType: string; data: any }[] = [];
		const fake = createFakePi({
			registerEntryRenderer: () => {},
			appendEntry: (customType: string, data: any) => appended.push({ customType, data }),
		});
		chatBacklog(fake.pi);
		const entries = Array.from({ length: 14 }, (_, i) => userEntry(`m${i}`));
		await fake.emit("session_compact", { compactionEntry: { type: "compaction" } }, { sessionManager: { getEntries: () => entries } });
		assert.equal(appended.length, 1);
		assert.equal(appended[0].customType, "chat.backlog");
		assert.equal(appended[0].data.messages.length, 12);
		assert.equal(appended[0].data.messages[0].text, "m2");
		assert.equal(appended[0].data.messages[11].text, "m13");
	});

	test("session_compact appends nothing without readable entries", async () => {
		const appended: any[] = [];
		const fake = createFakePi({
			registerEntryRenderer: () => {},
			appendEntry: (...args: any[]) => appended.push(args),
		});
		chatBacklog(fake.pi);
		await fake.emit("session_compact", {}, undefined);
		await fake.emit("session_compact", {}, {});
		await fake.emit("session_compact", {}, { sessionManager: {} });
		await fake.emit("session_compact", {}, { sessionManager: { getEntries: () => [{ type: "compaction" }] } });
		await fake.emit("session_compact", {}, { sessionManager: { getEntries: () => "nope" } });
		assert.deepEqual(appended, []);
	});
});
