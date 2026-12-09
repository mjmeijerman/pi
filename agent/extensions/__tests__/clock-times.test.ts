/**
 * clock-times: the stamp, the three time sources, the memo and the off switch.
 *
 * The extension is loaded once through the shared fake pi, so the tests fire real
 * `message_start` events and call through the transformer that pi would call —
 * never a copy of it. `TZ` is pinned to UTC before any Date is built, so the
 * expected strings are a time zone and a machine away from drift.
 */
import "./helpers/hooks.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { createFakePi } from "./helpers/fake-pi.ts";
import clockTimes, { MESSAGE_TYPES, resetClockTimesState, stamp } from "../clock-times.ts";

process.env.TZ = "UTC";

const registrations: { transform: (markdown: string, ctx: any) => string; options: any }[] = [];
const fake = createFakePi({
	registerMarkdownTransformer(transform: (markdown: string, ctx: any) => string, options: any) {
		registrations.push({ transform, options });
	},
});
clockTimes(fake.pi);

/** The transformer pi would call. */
const transform = registrations[0].transform;

const TODAY_DATE = new Date().toISOString().slice(0, 10);
const NOW = Date.parse(`${TODAY_DATE}T18:00:00.000Z`);
const todayAt = (clock: string): number => Date.parse(`${TODAY_DATE}T${clock}.000Z`);

beforeEach(() => {
	resetClockTimesState();
	delete process.env.PI_CLOCK_TIMES;
});

describe("clock-times", () => {
	test("a restored entry from today gets HH:MM", () => {
		const out = transform("hello", {
			messageType: "assistant",
			isStreaming: false,
			messageId: "e1",
			timestamp: `${TODAY_DATE}T10:21:33.000Z`,
		});
		assert.equal(out, "10:21 hello");
		assert.equal(stamp("hello", { messageType: "assistant", timestamp: `${TODAY_DATE}T10:21:33.000Z` }, NOW), "10:21 hello");
	});

	test("a restored entry from another day gets MM-DD HH:MM", () => {
		const out = transform("older news", {
			messageType: "user",
			isStreaming: false,
			messageId: "e2",
			timestamp: "2024-03-03T12:07:00.000Z",
		});
		assert.equal(out, "03-03 12:07 older news");
	});

	test("a live message uses its message_start time, not Date.now()", async () => {
		// 09:05 UTC, recorded when the user's message arrived.
		const arrival = todayAt("09:05:00");
		await fake.emit("message_start", { message: { role: "user", timestamp: arrival } });

		// Rendered at 10:00 and again at 23:59; the stamp is the arrival both times.
		assert.equal(stamp("what changed?", { messageType: "user" }, todayAt("10:00:00")), "09:05 what changed?");
		assert.equal(stamp("and later?", { messageType: "user" }, todayAt("23:59:00")), "09:05 and later?");

		// The registered transformer agrees.
		assert.equal(transform("what changed?", { messageType: "user", isStreaming: false }), "09:05 what changed?");
	});

	test("a streaming update is left alone", () => {
		const live = { messageType: "assistant" as const, isStreaming: true, messageId: "e3" };
		assert.equal(transform("half a sent", live), "half a sent");
		assert.equal(
			stamp("half a sent", { messageType: "assistant", isStreaming: true, timestamp: "2024-03-05T10:21:00Z" }, NOW),
			"half a sent",
		);
	});

	test("markdown that already starts with a stamp is not stamped twice", () => {
		assert.equal(transform("09:15 already stamped", { messageType: "user", isStreaming: false }), "09:15 already stamped");
		assert.equal(
			transform("12-06 12:07 typed by hand", { messageType: "user", isStreaming: false, timestamp: "2024-03-05T10:21:00Z" }),
			"12-06 12:07 typed by hand",
		);
	});

	test("PI_CLOCK_TIMES=0 turns every surface off", () => {
		process.env.PI_CLOCK_TIMES = "0";
		const surfaces = [
			{ messageType: "user", timestamp: "2024-03-05T10:21:00Z", messageId: "a" },
			{ messageType: "assistant", timestamp: "2024-03-03T12:07:00Z", messageId: "b" },
			{ messageType: "custom", messageId: "c" },
		];
		for (const ctx of surfaces) assert.equal(transform("plain", { ...ctx, isStreaming: false }), "plain");
	});

	test("the three-second memo holds a re-render and releases a later one", () => {
		// Ten to the minute: a second later is the same minute, four is not.
		const t0 = Date.parse("2024-03-05T10:00:58.000Z");
		assert.equal(stamp("same text", { messageType: "user" }, t0), "10:00 same text");
		assert.equal(stamp("same text", { messageType: "user" }, t0 + 1000), "10:00 same text");
		assert.equal(stamp("same text", { messageType: "user" }, t0 + 4000), "10:01 same text");
	});

	test("only user, assistant and custom are registered", () => {
		assert.equal(registrations.length, 1);
		assert.deepEqual([...MESSAGE_TYPES], ["user", "assistant", "custom"]);
		assert.deepEqual(registrations[0].options.messageTypes, ["user", "assistant", "custom"]);
	});
});
