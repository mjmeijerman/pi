/**
 * audit-due: a harness that has not been audited for a month says so in every session.
 *
 * The decision is pure (`decideAuditDue`), so the arithmetic is tested without a clock or a file.
 * The wiring is tested against a throwaway `$PI_HOME` and a fake pi that records what it was asked
 * to send — and, for the one case that matters most, what it was *not* asked: `sendUserMessage`
 * turns a notice into a prompt, and a prompt is what derailed three workers on 2026-12-08.
 */
import "./helpers/hooks.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";

const mod = await import("../audit-due.ts");
const auditDue = mod.default;
const {
	harnessRoot,
	auditStatePath,
	decideAuditDue,
	readAuditState,
	auditAgeDays,
	isoDay,
	windowDays,
	alreadyQueued,
	AUDIT_CUSTOM_TYPE,
	DEFAULT_AUDIT_DAYS,
} = mod;

const DAY_MS = 86_400_000;
/** Fixed "now": every case below reads the same clock. */
const NOW = Date.parse("2026-12-09T09:00:00.000Z");

interface Setup {
	sendMessageCalls: { message: any; options: any }[];
	sentMessages: { text: string; opts: any }[];
	emit: (name: string, event?: any, ctx?: any) => Promise<any[]>;
	pi: any;
}

/** A fake pi whose `sendMessage` is recorded: the fake in helpers/ only records user messages. */
function setup(options: { sessionId?: string | null; entries?: unknown[] } = {}): Setup {
	const sendMessageCalls: { message: any; options: any }[] = [];
	const fake = createFakePi({
		sendMessage(message: any, opts: any) {
			sendMessageCalls.push({ message, options: opts });
		},
	});
	auditDue(fake.pi);
	const { ctx } = createFakeCtx({
		sessionManager: {
			getSessionId: () => (options.sessionId === null ? undefined : (options.sessionId ?? "sess-1")),
			getEntries: () => options.entries ?? [],
		},
	});
	return {
		sendMessageCalls,
		sentMessages: fake.sentMessages,
		emit: (name, event, extraCtx) => fake.emit(name, event, extraCtx ?? ctx),
		pi: fake.pi,
	};
}

describe("the paths it reads", () => {
	test("the harness root is $PI_HOME, and ~/.pi when that is not set", () => {
		assert.equal(harnessRoot({ PI_HOME: "/tmp/somewhere" } as any), "/tmp/somewhere");
		const fallback = harnessRoot({} as any);
		assert.ok(fallback.endsWith("/.pi"), `expected a ~/.pi fallback, got ${fallback}`);
		assert.ok(fallback.length > 4, "the fallback is a path, not an empty string");
	});

	test("the record is state/audit/last.json under that root", () => {
		assert.equal(auditStatePath("/tmp/h"), "/tmp/h/state/audit/last.json");
		assert.ok(auditStatePath().endsWith("/state/audit/last.json"));
	});
});

describe("decideAuditDue", () => {
	test("a record 31 days old is overdue, and the line carries the date and the count", () => {
		const ts = new Date(NOW - 31 * DAY_MS).toISOString();
		const message = decideAuditDue({ state: { ts }, now: NOW });
		assert.ok(message, "31 days is past a 30-day window");
		assert.match(message, /^AUDIT DUE — no harness audit since 2026-11-08 \(31 days\)\. Run bin\/harness-audit\.$/);
	});

	test("a record 3 days old says nothing at all", () => {
		const ts = new Date(NOW - 3 * DAY_MS).toISOString();
		assert.equal(decideAuditDue({ state: { ts }, now: NOW }), null);
	});

	test("exactly the window is not overdue: the line appears on the day after", () => {
		const onWindow = new Date(NOW - 30 * DAY_MS).toISOString();
		const pastWindow = new Date(NOW - 31 * DAY_MS).toISOString();
		assert.equal(decideAuditDue({ state: { ts: onWindow }, now: NOW }), null);
		assert.ok(decideAuditDue({ state: { ts: pastWindow }, now: NOW }));
	});

	test("a missing record is 'never', and says so", () => {
		const message = decideAuditDue({ state: null, now: NOW });
		assert.equal(message, "AUDIT DUE — no harness audit has ever run (never). Run bin/harness-audit.");
	});

	test("the window is a parameter, so PI_AUDIT_DUE_DAYS can move it", () => {
		const ts = new Date(NOW - 3 * DAY_MS).toISOString();
		assert.equal(decideAuditDue({ state: { ts }, now: NOW, windowDays: 30 }), null);
		assert.ok(decideAuditDue({ state: { ts }, now: NOW, windowDays: 2 }));
	});

	test("a window of zero or less is not a window: the default applies", () => {
		const ts = new Date(NOW - 3 * DAY_MS).toISOString();
		assert.equal(decideAuditDue({ state: { ts }, now: NOW, windowDays: 0 }), null, "0 means 30, and 3 < 30");
		assert.equal(decideAuditDue({ state: { ts }, now: NOW, windowDays: -5 }), null, "-5 means 30, and 3 < 30");
		assert.equal(
			decideAuditDue({ state: { ts: new Date(NOW - 31 * DAY_MS).toISOString() }, now: NOW, windowDays: 0 }),
			decideAuditDue({ state: { ts: new Date(NOW - 31 * DAY_MS).toISOString() }, now: NOW }),
			"the default window and a window of 0 decide the same",
		);
	});

	test("a clock that moved backwards is age 0, not a negative day count", () => {
		const ts = new Date(NOW + 5 * DAY_MS).toISOString();
		assert.equal(auditAgeDays(ts, NOW), 0);
		assert.equal(decideAuditDue({ state: { ts }, now: NOW }), null);
	});
});

describe("auditAgeDays", () => {
	test("whole days, floored", () => {
		const ts = new Date(NOW - 1.9 * DAY_MS).toISOString();
		assert.equal(auditAgeDays(ts, NOW), 1);
		assert.equal(auditAgeDays(new Date(NOW).toISOString(), NOW), 0);
	});

	test("a date that does not parse is infinite, so nothing looks fresh", () => {
		assert.equal(auditAgeDays("yesterday", NOW), Number.POSITIVE_INFINITY);
	});
});

describe("isoDay", () => {
	test("an ISO timestamp is the day in it", () => {
		assert.equal(isoDay("2026-11-08T23:59:59.000Z"), "2026-11-08");
	});

	test("something that is not a date is passed through, not turned into NaN", () => {
		assert.equal(isoDay("yesterday"), "yesterday");
	});
});

describe("readAuditState", () => {
	let home = "";
	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "audit-due-state-"));
	});
	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
	});

	function write(contents: string): string {
		const file = join(home, "last.json");
		writeFileSync(file, contents);
		return file;
	}

	test("a record with a date is read", () => {
		const file = write(JSON.stringify({ ts: "2026-12-01T00:00:00.000Z", findings: 3 }));
		assert.deepEqual(readAuditState(file), { ts: "2026-12-01T00:00:00.000Z" });
	});

	test("a missing file, invalid JSON and a nonsense ts are all 'no audit'", () => {
		assert.equal(readAuditState(join(home, "absent.json")), null);
		assert.equal(readAuditState(write("{not json")), null);
		assert.equal(readAuditState(write(JSON.stringify({ ts: "yesterday" }))), null);
		assert.equal(readAuditState(write(JSON.stringify({ findings: 3 }))), null);
	});

	test("a record that is not an object, or whose ts is not a string, is 'no audit'", () => {
		assert.equal(readAuditState(write("42")), null);
		assert.equal(readAuditState(write("null")), null);
		assert.equal(readAuditState(write(JSON.stringify({ ts: 1765000000000 }))), null);
		assert.equal(readAuditState(write(JSON.stringify({ ts: ["2026-12-01"] }))), null);
	});
});

describe("windowDays", () => {
	test("defaults to 30, takes a positive number, and refuses a zero or a word", () => {
		assert.equal(windowDays({}), 30);
		assert.equal(windowDays({ PI_AUDIT_DUE_DAYS: "7" }), 7);
		assert.equal(windowDays({ PI_AUDIT_DUE_DAYS: "0" }), 30);
		assert.equal(windowDays({ PI_AUDIT_DUE_DAYS: "-3" }), 30);
		assert.equal(windowDays({ PI_AUDIT_DUE_DAYS: "soon" }), 30);
		assert.equal(DEFAULT_AUDIT_DAYS, 30);
	});
});

describe("alreadyQueued", () => {
	test("an entry of this type is a line the transcript already carries", () => {
		assert.equal(alreadyQueued([{ type: "custom_message", customType: "audit-due" }]), true);
		assert.equal(AUDIT_CUSTOM_TYPE, "audit-due", "the type is a fixed spelling: a transcript outlives the code");
	});

	test("anything else is not: another type, no type, a non-entry, no transcript", () => {
		assert.equal(alreadyQueued([{ customType: "other" }]), false);
		assert.equal(alreadyQueued([{}]), false);
		assert.equal(alreadyQueued([null]), false);
		assert.equal(alreadyQueued([]), false);
		assert.equal(alreadyQueued(null), false);
		assert.equal(alreadyQueued("nope"), false);
		assert.equal(alreadyQueued({ customType: "audit-due" }), false);
	});
});

describe("the session_start wiring", () => {
	let home = "";
	let savedHome: string | undefined;
	let savedDays: string | undefined;
	let savedOff: string | undefined;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "audit-due-home-"));
		mkdirSync(join(home, "state", "audit"), { recursive: true });
		savedHome = process.env.PI_HOME;
		savedDays = process.env.PI_AUDIT_DUE_DAYS;
		savedOff = process.env.PI_AUDIT_DUE;
		process.env.PI_HOME = home;
		delete process.env.PI_AUDIT_DUE_DAYS;
		delete process.env.PI_AUDIT_DUE;
	});
	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
		for (const [key, value] of [
			["PI_HOME", savedHome],
			["PI_AUDIT_DUE_DAYS", savedDays],
			["PI_AUDIT_DUE", savedOff],
		] as const) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	function record(daysAgo: number): void {
		writeFileSync(
			join(home, "state", "audit", "last.json"),
			JSON.stringify({ ts: new Date(Date.now() - daysAgo * DAY_MS).toISOString(), findings: 3 }),
		);
	}

	/** Every queued line, as text — the shape differs from entry to entry only by wrapper. */
	function texts(calls: { message: any }[]): string[] {
		return calls.map((call) => String(call.message?.content ?? ""));
	}

	test("a record 31 days old queues one message naming the day count", async () => {
		record(31);
		const fake = setup();
		await fake.emit("session_start", { reason: "startup" });
		assert.equal(fake.sendMessageCalls.length, 1);
		const [text] = texts(fake.sendMessageCalls);
		assert.match(text, /^AUDIT DUE — no harness audit since /);
		assert.match(text, /\(31 days\)/);
	});

	test("a record 3 days old queues nothing, and logs nothing", async () => {
		record(3);
		const fake = setup();
		await fake.emit("session_start", { reason: "startup" });
		assert.equal(fake.sendMessageCalls.length, 0, "a fresh audit is silence");
		assert.equal(fake.sentMessages.length, 0);
	});

	test("a missing record queues one message saying it never ran", async () => {
		const fake = setup();
		await fake.emit("session_start", { reason: "startup" });
		assert.equal(fake.sendMessageCalls.length, 1);
		assert.match(texts(fake.sendMessageCalls)[0], /never/);
	});

	test("a second session_start in the same session queues nothing more", async () => {
		const fake = setup();
		await fake.emit("session_start", { reason: "startup" });
		await fake.emit("session_start", { reason: "resume" });
		await fake.emit("session_start", { reason: "reload" });
		assert.equal(fake.sendMessageCalls.length, 1);
	});

	test("two sessions in one process are each told once", async () => {
		const fake = setup();
		const other = createFakeCtx({
			sessionManager: { getSessionId: () => "sess-2", getEntries: () => [] },
		}).ctx;
		await fake.emit("session_start", { reason: "startup" });
		await fake.emit("session_start", { reason: "startup" }, other);
		await fake.emit("session_start", { reason: "startup" }, other);
		assert.equal(fake.sendMessageCalls.length, 2, "a new session is a new reminder; the same session is not");
	});

	test("a reload of a transcript that already carries the line queues nothing", async () => {
		const entries = [{ type: "custom_message", customType: "audit-due", content: "AUDIT DUE" }];
		const fake = setup({ entries });
		await fake.emit("session_start", { reason: "reload" });
		assert.equal(fake.sendMessageCalls.length, 0);
		assert.equal(alreadyQueued(entries), true);
	});

	test("PI_AUDIT_DUE=0 queues nothing even when the audit is overdue", async () => {
		process.env.PI_AUDIT_DUE = "0";
		const fake = setup();
		await fake.emit("session_start", { reason: "startup" });
		assert.equal(fake.sendMessageCalls.length, 0);
	});

	test("PI_AUDIT_DUE_DAYS moves the window", async () => {
		record(3);
		process.env.PI_AUDIT_DUE_DAYS = "2";
		const fake = setup();
		await fake.emit("session_start", { reason: "startup" });
		assert.equal(fake.sendMessageCalls.length, 1, "3 days is overdue in a 2-day window");
	});

	test("the queued entry is a displayed custom message, and never a user message", async () => {
		const fake = setup();
		await fake.emit("session_start", { reason: "startup" });
		assert.equal(fake.sendMessageCalls.length, 1);
		const [call] = fake.sendMessageCalls;
		assert.equal(call.message.display, true, "the entry has to be visible in the transcript");
		assert.equal(call.message.customType, "audit-due");
		assert.equal(typeof call.message.content, "string");
		assert.notEqual(call.options?.triggerTurn, true, "a notice must not start a turn");
		assert.equal(call.options?.deliverAs, "nextTurn");
		assert.equal(fake.sentMessages.length, 0, "sendUserMessage would make it a prompt, and a worker would answer it");
	});

	test("a pi without sendMessage says nothing, and does not throw", async () => {
		const fake = createFakePi();
		auditDue(fake.pi);
		const { ctx } = createFakeCtx({ sessionManager: { getSessionId: () => "s", getEntries: () => [] } });
		await assert.doesNotReject(() => fake.emit("session_start", { reason: "startup" }, ctx));
		assert.equal(fake.sentMessages.length, 0);
	});

	test("a context without a sessionManager does not throw", async () => {
		const fake = setup();
		await assert.doesNotReject(() => fake.emit("session_start", { reason: "startup" }, { hasUI: false }));
	});

	test("a sendMessage that throws does not end the session", async () => {
		const fake = createFakePi({
			sendMessage() {
				throw new Error("no such entry type");
			},
		});
		auditDue(fake.pi);
		const { ctx } = createFakeCtx({ sessionManager: { getSessionId: () => "s", getEntries: () => [] } });
		await assert.doesNotReject(() => fake.emit("session_start", { reason: "startup" }, ctx));
	});
});
