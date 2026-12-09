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
		// Exactly three seconds is no longer memoised; 2999 ms still is.
		resetClockTimesState();
		assert.equal(stamp("edge", { messageType: "user" }, t0), "10:00 edge");
		assert.equal(stamp("edge", { messageType: "user" }, t0 + 2999), "10:00 edge");
		assert.equal(stamp("edge", { messageType: "user" }, t0 + 3000), "10:01 edge");
	});

	test("a restored entry of another day gets the date, whatever fits", () => {
		// Same day of the month, another year: not today.
		assert.equal(stamp("old", { messageType: "user", timestamp: "2023-03-05T10:21:00.000Z" }, NOW), "03-05 10:21 old");
		// Same year and day, another month: also not today.
		assert.equal(stamp("old", { messageType: "user", timestamp: "2024-04-05T10:21:00.000Z" }, NOW), "04-05 10:21 old");
	});

	test("a stamp without a trailing space, or a bad timestamp, never throws", () => {
		// `10:21x` is not a stamped message: the prefix needs its space.
		assert.equal(stamp("10:21x no space", { messageType: "user", timestamp: "2024-03-03T12:07:00.000Z" }, NOW), "03-03 12:07 10:21x no space");
		// An unparseable context timestamp falls through to the render clock.
		assert.equal(stamp("bad", { messageType: "user", timestamp: "not a date" }, NOW), "18:00 bad");
	});

	test("junk on message_start is ignored, not recorded", async () => {
		await fake.emit("message_start", { message: { role: undefined, timestamp: 1234 } });
		await fake.emit("message_start", { message: { role: "", timestamp: 1234 } });
		await fake.emit("message_start", { message: { role: "user", timestamp: "1234" } });
		await fake.emit("message_start", { message: { role: "user", timestamp: Number.NaN } });
		await fake.emit("message_start", {});
		// Nothing was recorded, so the render clock is the only source left.
		assert.equal(stamp("nothing recorded", { messageType: "user" }, NOW), "18:00 nothing recorded");
	});

	test("the newest message_start of the role wins, and another role is another source", async () => {
		await fake.emit("message_start", { message: { role: "user", timestamp: todayAt("08:00:00") } });
		await fake.emit("message_start", { message: { role: "assistant", timestamp: todayAt("08:30:00") } });
		await fake.emit("message_start", { message: { role: "user", timestamp: todayAt("09:45:00") } });
		assert.equal(stamp("second ask", { messageType: "user" }, NOW), "09:45 second ask");
		assert.equal(stamp("the reply", { messageType: "assistant" }, NOW), "08:30 the reply");
		// A role that never started falls through to the render clock.
		assert.equal(stamp("a note", { messageType: "custom" }, NOW), "18:00 a note");
	});

	test("the memo is per message, not per transcript", () => {
		// Ten to the minute: 59 s and 01 s are 2 s apart, so both are memoised —
		// but they are different messages, so each gets its own render time.
		assert.equal(stamp("first", { messageType: "user", messageId: "m1" }, todayAt("10:00:59")), "10:00 first");
		assert.equal(stamp("first", { messageType: "user", messageId: "m2" }, todayAt("10:01:01")), "10:01 first");
		// Without a message ID the key is the role and the first 64 characters:
		// the tail of a longer message does not open a second key.
		resetClockTimesState();
		const long = "x".repeat(64);
		assert.equal(stamp(`${long}a`, { messageType: "user" }, todayAt("10:00:59")), `10:00 ${long}a`);
		assert.equal(stamp(`${long}b`, { messageType: "user" }, todayAt("10:01:01")), `10:00 ${long}b`);
		// Different roles with the same text are different keys.
		resetClockTimesState();
		assert.equal(stamp("echo", { messageType: "user" }, todayAt("10:00:59")), "10:00 echo");
		assert.equal(stamp("echo", { messageType: "assistant" }, todayAt("10:01:01")), "10:01 echo");
	});

	test("an empty markdown, a missing context and an empty event are all harmless", async () => {
		assert.equal(stamp("", { messageType: "user" }, NOW), "");
		assert.equal(stamp(undefined as any, { messageType: "user" }, NOW), undefined);
		// No context at all: the render clock, from Date.now().
		assert.match(stamp("no ctx", undefined as any), /^\d\d:\d\d no ctx$/);
		await fake.emit("message_start", undefined);
	});

	test("reset drops the memo and the recorded arrivals", async () => {
		const t0 = Date.parse("2024-03-05T10:00:58.000Z");
		assert.equal(stamp("kept", { messageType: "user" }, t0), "10:00 kept");
		resetClockTimesState();
		assert.equal(stamp("kept", { messageType: "user" }, t0 + 4000), "10:01 kept");
		await fake.emit("message_start", { message: { role: "user", timestamp: todayAt("08:00:00") } });
		resetClockTimesState();
		assert.equal(stamp("forgotten", { messageType: "user" }, NOW), "18:00 forgotten");
	});

	test("only user, assistant and custom are registered", () => {
		assert.equal(registrations.length, 1);
		assert.deepEqual([...MESSAGE_TYPES], ["user", "assistant", "custom"]);
		assert.deepEqual(registrations[0].options.messageTypes, ["user", "assistant", "custom"]);
	});
});
