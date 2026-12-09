/**
 * clock-times: the stamp, the three time sources, the zone, the memo and the off switch.
 *
 * The extension is loaded once through the shared fake pi, so the tests fire real
 * `message_start` events and call through the transformer that pi would call —
 * never a copy of it. `PI_HOME` points at a temp directory holding a pinned
 * `state/timezone`, and `TZ` stays UTC: the expected strings are what proves the
 * stamp reads the file's zone rather than the machine's.
 */
import "./helpers/hooks.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { createFakePi } from "./helpers/fake-pi.ts";
import clockTimes, { DEFAULT_TIMEZONE, MESSAGE_TYPES, resetClockTimesState, stamp, timezone } from "../clock-times.ts";

process.env.TZ = "UTC";

const ZONE = "Europe/Amsterdam";
const home = mkdtempSync(join(tmpdir(), "clock-times-"));
process.env.PI_HOME = home;

/** Write the zone file the extension reads (or remove it, for the fallback case). */
function pinZone(name: string | null): void {
	const dir = join(home, "state");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "timezone");
	if (name === null) rmSync(file, { force: true });
	else writeFileSync(file, `${name}\n`);
}

const registrations: { transform: (markdown: string, ctx: any) => string; options: any }[] = [];
const fake = createFakePi({
	registerMarkdownTransformer(transform: (markdown: string, ctx: any) => string, options: any) {
		registrations.push({ transform, options });
	},
});
clockTimes(fake.pi);

/** The transformer pi would call. */
const transform = registrations[0].transform;

/** The reader's zone's wall clock, from Intl directly: the test's own oracle. */
function wallClock(ms: number, zone = ZONE): string {
	return new Intl.DateTimeFormat("sv-SE", {
		timeZone: zone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
	}).format(new Date(ms));
}

/** A pinned winter noon: 12:00Z is 13:00 in Amsterdam (CET, UTC+1). */
const WINTER = Date.parse("2024-12-09T12:00:00.000Z");
/** A pinned summer noon: 12:00Z is 14:00 in Amsterdam (CEST, UTC+2). */
const SUMMER = Date.parse("2024-07-09T12:00:00.000Z");

beforeEach(() => {
	resetClockTimesState();
	delete process.env.PI_CLOCK_TIMES;
	process.env.PI_HOME = home;
	pinZone(ZONE);
});

after(() => {
	rmSync(home, { recursive: true, force: true });
});

describe("clock-times", () => {
	test("a restored entry from today gets HH:MM in the reader's zone, not UTC", () => {
		assert.equal(stamp("hello", { messageType: "assistant", timestamp: "2024-12-09T12:00:00.000Z" }, WINTER), "13:00 hello");
		// The machine's own TZ is UTC; the stamp is still Amsterdam.
		assert.equal(process.env.TZ, "UTC");
		assert.equal(stamp("hello", { messageType: "assistant", timestamp: "2024-07-09T12:00:00.000Z" }, SUMMER), "14:00 hello");
	});

	test("a restored entry from another day gets MM-DD HH:MM, still in the zone", () => {
		assert.equal(stamp("older news", { messageType: "user", timestamp: "2024-12-07T11:07:00.000Z" }, WINTER), "12-07 12:07 older news");
		// 23:30Z on the 8th is 00:30 on the 9th in Amsterdam: the local day decides.
		assert.equal(stamp("just after midnight", { messageType: "user", timestamp: "2024-12-08T23:30:00.000Z" }, WINTER), "00:30 just after midnight");
		// 23:00Z on the 6th is 00:00 on the 7th, and the reader is on the 9th.
		assert.equal(stamp("yesterday", { messageType: "user", timestamp: "2024-12-07T11:07:00.000Z" }, WINTER), "12-07 12:07 yesterday");
	});

	test("a live message uses its message_start time, not Date.now()", async () => {
		const arrival = Date.parse("2024-12-09T08:05:00.000Z"); // 09:05 Amsterdam
		await fake.emit("message_start", { message: { role: "user", timestamp: arrival } });

		assert.equal(stamp("what changed?", { messageType: "user" }, WINTER), "09:05 what changed?");
		assert.equal(stamp("and later?", { messageType: "user" }, WINTER + 3_600_000), "09:05 and later?");
		// The same live message through the transformer pi calls: the render
		// clock is today, so the fixed arrival carries its date.
		assert.equal(transform("what changed?", { messageType: "user", isStreaming: false }), "12-09 09:05 what changed?");
	});

	test("a restored entry rendered through the transformer keeps the zone's clock", () => {
		const now = Date.now();
		const out = transform("hello", { messageType: "assistant", isStreaming: false, timestamp: new Date(now).toISOString() });
		assert.equal(out, `${wallClock(now).slice(11, 16)} hello`);
	});

	test("a streaming update is left alone", () => {
		assert.equal(transform("half a sent", { messageType: "assistant", isStreaming: true, messageId: "e3" }), "half a sent");
		assert.equal(
			stamp("half a sent", { messageType: "assistant", isStreaming: true, timestamp: "2024-12-09T12:00:00.000Z" }, WINTER),
			"half a sent",
		);
	});

	test("markdown that already starts with a stamp is not stamped twice", () => {
		assert.equal(transform("09:15 already stamped", { messageType: "user", isStreaming: false }), "09:15 already stamped");
		assert.equal(
			transform("12-06 12:07 typed by hand", { messageType: "user", isStreaming: false, timestamp: "2024-12-09T12:00:00.000Z" }),
			"12-06 12:07 typed by hand",
		);
	});

	test("a time inside a sentence is not a stamp: the anchor is what stops a double stamp", () => {
		// `STAMPED` is anchored: only a *prefix* counts. Without the `^` a message
		// that merely mentions a time is read as already stamped and left bare.
		const ctx = { messageType: "user", timestamp: "2024-12-09T12:00:00.000Z" };
		assert.match(
			stamp("we deployed at 10:21 and nothing broke", ctx, WINTER),
			/^13:00 we deployed at 10:21 and nothing broke$/,
		);
		assert.match(stamp("on 12-09 10:21 we shipped", ctx, WINTER), /^13:00 on 12-09 10:21 we shipped$/);
		// Both halves of the guard, one test: a real prefix stamp is left alone.
		assert.equal(stamp("10:21 already stamped", ctx, WINTER), "10:21 already stamped");
		assert.equal(stamp("12-09 10:21 already stamped", ctx, WINTER), "12-09 10:21 already stamped");
	});

	test("PI_CLOCK_TIMES=0 turns every surface off", () => {
		process.env.PI_CLOCK_TIMES = "0";
		const surfaces = [
			{ messageType: "user", timestamp: "2024-12-09T12:00:00Z", messageId: "a" },
			{ messageType: "assistant", timestamp: "2024-12-07T11:07:00Z", messageId: "b" },
			{ messageType: "custom", messageId: "c" },
		];
		for (const ctx of surfaces) assert.equal(transform("plain", { ...ctx, isStreaming: false }), "plain");
	});

	test("the three-second memo holds a re-render and releases a later one", () => {
		// 10:00:58 in the zone: a second later is the same minute, four is not.
		const t0 = Date.parse("2024-12-09T09:00:58.000Z");
		assert.equal(stamp("same text", { messageType: "user" }, t0), "10:00 same text");
		assert.equal(stamp("same text", { messageType: "user" }, t0 + 1000), "10:00 same text");
		assert.equal(stamp("same text", { messageType: "user" }, t0 + 4000), "10:01 same text");
		// Exactly three seconds is no longer memoised; 2999 ms still is.
		resetClockTimesState();
		assert.equal(stamp("edge", { messageType: "user" }, t0), "10:00 edge");
		assert.equal(stamp("edge", { messageType: "user" }, t0 + 2999), "10:00 edge");
		assert.equal(stamp("edge", { messageType: "user" }, t0 + 3000), "10:01 edge");
	});

	test("a stamp without a trailing space, or a bad timestamp, never throws", () => {
		assert.equal(stamp("10:21x no space", { messageType: "user", timestamp: "2024-12-07T11:07:00Z" }, WINTER), "12-07 12:07 10:21x no space");
		// An unparseable context timestamp falls through to the render clock.
		assert.equal(stamp("bad", { messageType: "user", timestamp: "not a date" }, WINTER), "13:00 bad");
		assert.equal(stamp("", { messageType: "user" }, WINTER), "");
		assert.equal(stamp(undefined as any, { messageType: "user" }, WINTER), undefined);
		assert.match(stamp("no ctx", undefined as any), /^\d\d:\d\d no ctx$/);
	});

	test("junk on message_start is ignored, not recorded", async () => {
		await fake.emit("message_start", { message: { role: undefined, timestamp: 1234 } });
		await fake.emit("message_start", { message: { role: "", timestamp: 1234 } });
		await fake.emit("message_start", { message: { role: "user", timestamp: "1234" } });
		await fake.emit("message_start", { message: { role: "user", timestamp: Number.NaN } });
		await fake.emit("message_start", {});
		await fake.emit("message_start", undefined);
		assert.equal(stamp("nothing recorded", { messageType: "user" }, WINTER), "13:00 nothing recorded");
	});

	test("the newest message_start of the role wins, and another role is another source", async () => {
		await fake.emit("message_start", { message: { role: "user", timestamp: Date.parse("2024-12-09T07:00:00Z") } });
		await fake.emit("message_start", { message: { role: "assistant", timestamp: Date.parse("2024-12-09T07:30:00Z") } });
		await fake.emit("message_start", { message: { role: "user", timestamp: Date.parse("2024-12-09T08:45:00Z") } });
		assert.equal(stamp("second ask", { messageType: "user" }, WINTER), "09:45 second ask");
		assert.equal(stamp("the reply", { messageType: "assistant" }, WINTER), "08:30 the reply");
		assert.equal(stamp("a note", { messageType: "custom" }, WINTER), "13:00 a note");
	});

	test("the memo is per message, not per transcript", () => {
		assert.equal(stamp("first", { messageType: "user", messageId: "m1" }, WINTER), "13:00 first");
		assert.equal(stamp("first", { messageType: "user", messageId: "m2" }, WINTER + 2000), "13:00 first");
		// Without a message ID the key is the role and the first 64 characters.
		resetClockTimesState();
		const long = "x".repeat(64);
		const t0 = Date.parse("2024-12-09T09:00:59.000Z");
		assert.equal(stamp(`${long}a`, { messageType: "user" }, t0), `10:00 ${long}a`);
		assert.equal(stamp(`${long}b`, { messageType: "user" }, t0 + 2000), `10:00 ${long}b`);
		// Different roles with the same text are different keys.
		resetClockTimesState();
		assert.equal(stamp("echo", { messageType: "user" }, t0), "10:00 echo");
		assert.equal(stamp("echo", { messageType: "assistant" }, t0 + 2000), "10:01 echo");
	});

	test("reset drops the memo and the recorded arrivals", async () => {
		const t0 = Date.parse("2024-12-09T09:00:58.000Z");
		assert.equal(stamp("kept", { messageType: "user" }, t0), "10:00 kept");
		resetClockTimesState();
		assert.equal(stamp("kept", { messageType: "user" }, t0 + 4000), "10:01 kept");
		await fake.emit("message_start", { message: { role: "user", timestamp: t0 } });
		resetClockTimesState();
		assert.equal(stamp("forgotten", { messageType: "user" }, WINTER), "13:00 forgotten");
	});

	test("the zone comes from state/timezone, and a missing or unknown one falls back", () => {
		pinZone("UTC");
		resetClockTimesState();
		assert.equal(stamp("utc", { messageType: "user", timestamp: "2024-12-09T12:00:00Z" }, WINTER), "12:00 utc");

		pinZone("Europe/Amsterdam");
		resetClockTimesState();
		assert.equal(timezone(), "Europe/Amsterdam");
		assert.equal(stamp("amsterdam", { messageType: "user", timestamp: "2024-12-09T12:00:00Z" }, WINTER), "13:00 amsterdam");

		pinZone(null);
		resetClockTimesState();
		assert.equal(timezone(), DEFAULT_TIMEZONE);
		assert.equal(stamp("default", { messageType: "user", timestamp: "2024-12-09T12:00:00Z" }, WINTER), "13:00 default");

		pinZone("Not/AZone");
		resetClockTimesState();
		assert.equal(timezone(), DEFAULT_TIMEZONE);
		assert.equal(stamp("typo", { messageType: "user", timestamp: "2024-12-09T12:00:00Z" }, WINTER), "13:00 typo");
	});

	test("only user, assistant and custom are registered", () => {
		assert.equal(registrations.length, 1);
		assert.deepEqual([...MESSAGE_TYPES], ["user", "assistant", "custom"]);
		assert.deepEqual(registrations[0].options.messageTypes, ["user", "assistant", "custom"]);
	});
});
