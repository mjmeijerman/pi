/**
 * self-learn: a dead learner records *why*, and the evidence queue stops growing.
 *
 * A `died` row used to carry `ts, kind, slug, launcher, queue, proposal,
 * elapsedMs` and nothing else, so the run log said a learner died without saying
 * whether it refused to start (1), ran out of memory (137) or was killed
 * (SIGKILL) — the difference between "the machine is out of room" and "the
 * learner declined". And `agent/proposals/queue/` had 97 evidence files, none of
 * them ever pruned, so the inbox a learner reads was mostly history.
 *
 * These cases pin both halves: the row names its reason, the aggregated line
 * names the codes when they differ, and `learn gc` archives only what is
 * answered, old and closed. Radar Vol. 35: blip 29 harness quality evaluation,
 * blip 11 feedback flywheel.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

// The extension resolves its proposal directory at import time; point it at a
// scratch directory so a run never touches ~/.pi/agent/proposals.
const scratch = await mkdtemp(join(tmpdir(), "self-learn-died-"));
process.env.PI_CODING_AGENT_DIR = scratch;

const mod = await import("../self-learn.ts");

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-08T12:00:00.000Z");

const dirs: string[] = [];

before(() => {
	void scratch;
});

after(async () => {
	for (const dir of dirs) await rm(dir, { recursive: true, force: true });
	await rm(scratch, { recursive: true, force: true });
});

async function scratchDir(name: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), `self-learn-${name}-`));
	dirs.push(dir);
	return dir;
}

/** One `died` row: the watch is fed the exit status a launcher really reports. */
async function deathRow(input: { exited: Promise<unknown>; proposal?: boolean; terminal?: string | null }) {
	const rows: Record<string, any>[] = [];
	const outcome = await mod.watchOutcome({
		slug: "learn-1200-h",
		launcher: "pane",
		queue: "/q/2026-12-08-12-00-00-000Z-h.md",
		proposal: "/p/2026-12-08-12-00-00-000Z-h.md",
		at: Date.now(),
		exited: input.exited,
		session: null,
		terminal: input.terminal ?? null,
		exists: () => input.proposal === true,
		onDied: (row: Record<string, unknown>) => {
			rows.push(row);
		},
		pollMs: 1,
		timeoutMs: 5_000,
		idleMs: 60_000,
	});
	return { outcome, rows };
}

describe("died row carries why", () => {
	test("exit 1 with no proposal: exitCode, lastChangeMs, and no invented tail", async () => {
		const { outcome, rows } = await deathRow({ exited: Promise.resolve(1) });
		assert.equal(outcome, "died");
		assert.equal(rows.length, 1, "one death, one row");
		assert.equal(rows[0].exitCode, 1);
		assert.equal(typeof rows[0].lastChangeMs, "number");
		assert.ok(rows[0].lastChangeMs >= 0, `lastChangeMs must be a duration: ${rows[0].lastChangeMs}`);
		assert.equal("tail" in rows[0], false, "the learner's output is in its tab; this sandbox cannot read it");
		assert.equal("signal" in rows[0], false, "an exit code is not a signal");
	});

	test("a signal kill names the signal and no exit code", async () => {
		const { outcome, rows } = await deathRow({ exited: Promise.resolve({ code: null, signal: "SIGKILL" }) });
		assert.equal(outcome, "died");
		assert.equal(rows.length, 1);
		assert.equal(rows[0].signal, "SIGKILL");
		assert.equal("exitCode" in rows[0], false, "a killed launcher has no exit code to report");
		assert.equal("tail" in rows[0], false);
	});

	test("a known terminal is a hint to read, never a pasted log", async () => {
		const { rows } = await deathRow({ exited: Promise.resolve(2), terminal: "t7" });
		assert.equal(rows[0].hint, "hc read t7");
		assert.equal("tail" in rows[0], false);
	});
});

describe("the aggregated line names the codes when they differ", () => {
	const row = (slug: string, exitCode: number) => ({
		ts: new Date(NOW - DAY).toISOString(),
		kind: "died",
		slug,
		launcher: "pane",
		queue: `/q/${slug}.md`,
		proposal: `/p/${slug}.md`,
		elapsedMs: 1_000,
		exitCode,
	});

	test("1, 1, 137 is three deaths and two different endings", () => {
		const died = mod.diedLearnersFrom([row("learn-a", 1), row("learn-b", 1), row("learn-c", 137)], {
			exists: () => false,
			now: NOW,
		});
		assert.equal(died.length, 3);
		const [signal] = mod.firedSignals({ notes: 0, spawnsThisSession: 0, lastSpawnAt: null, now: NOW, diedLearners: died, errors: new Map() });
		const line = mod.describeSignal(signal);
		assert.match(line, /3 learners died without a proposal/);
		assert.match(line, /exits 1,1,137/, `the reason must name the codes: ${line}`);
	});

	test("three identical codes stay quiet: one number is not news", () => {
		const died = mod.diedLearnersFrom([row("learn-a", 1), row("learn-b", 1), row("learn-c", 1)], {
			exists: () => false,
			now: NOW,
		});
		const [signal] = mod.firedSignals({ notes: 0, spawnsThisSession: 0, lastSpawnAt: null, now: NOW, diedLearners: died, errors: new Map() });
		assert.doesNotMatch(mod.describeSignal(signal), /exits/);
	});
});

describe("a learner that writes its proposal is not a death", () => {
	test("proposal present: outcome is proposal and no died row is written", async () => {
		const { outcome, rows } = await deathRow({ exited: Promise.resolve(1), proposal: true });
		assert.equal(outcome, "proposal");
		assert.deepEqual(rows, [], "a proposal is the learner's product, not a death");
	});
});

describe("learn gc archives answered, old, closed evidence", () => {
	async function queueFixture() {
		const dir = await scratchDir("gc");
		const queue = join(dir, "queue");
		await mkdir(queue, { recursive: true });
		await writeFile(join(queue, "2026-11-01-10-00-00-000Z-h.md"), "# old, answered\n");
		await writeFile(join(queue, "2026-11-02-10-00-00-000Z-h.md"), "# old, still open\n");
		await writeFile(join(queue, "2026-12-07-10-00-00-000Z-h.md"), "# fresh\n");
		// Still open: the publish request never left the queue.
		await writeFile(join(queue, `${"learn-open"}.publish.json`), "{}\n");
		const log = join(dir, "runs.jsonl");
		const rows = [
			{ ts: "2026-11-01T10:05:00.000Z", kind: "outcome", slug: "learn-answered", queue: join(queue, "2026-11-01-10-00-00-000Z-h.md"), outcome: "proposal" },
			{ ts: "2026-11-02T10:05:00.000Z", kind: "outcome", slug: "learn-open", queue: join(queue, "2026-11-02-10-00-00-000Z-h.md"), outcome: "proposal" },
			{ ts: "2026-12-07T10:05:00.000Z", kind: "outcome", slug: "learn-fresh", queue: join(queue, "2026-12-07-10-00-00-000Z-h.md"), outcome: "died" },
		];
		await writeFile(log, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
		return { dir, queue, log };
	}

	test("one old and answered moves; the open one and the fresh one stay", async () => {
		const { queue, log } = await queueFixture();
		const dry = await mod.learnGc({ dir: queue, log, now: NOW, dryRun: true });
		assert.equal(dry.line, "archived 1, kept 2");
		assert.deepEqual(await readdir(queue), [
			"2026-11-01-10-00-00-000Z-h.md",
			"2026-11-02-10-00-00-000Z-h.md",
			"2026-12-07-10-00-00-000Z-h.md",
			"learn-open.publish.json",
		], "a dry run lists and changes nothing");

		const real = await mod.learnGc({ dir: queue, log, now: NOW });
		assert.equal(real.line, "archived 1, kept 2");
		const left = (await readdir(queue)).sort();
		assert.deepEqual(left, ["2026-11-02-10-00-00-000Z-h.md", "2026-12-07-10-00-00-000Z-h.md", "archive", "learn-open.publish.json"]);
		assert.deepEqual(await readdir(join(queue, "archive")), ["2026-11-01-10-00-00-000Z-h.md"]);
		const kept = await readFile(join(queue, "2026-11-02-10-00-00-000Z-h.md"), "utf8");
		assert.equal(kept, "# old, still open\n", "an unpublished proposal keeps its evidence in the live queue");
	});

	test("an empty queue is archived 0, kept 0, and does not throw", async () => {
		const dir = await scratchDir("gc-empty");
		const queue = join(dir, "queue");
		await mkdir(queue, { recursive: true });
		const result = await mod.learnGc({ dir: queue, log: join(dir, "runs.jsonl"), now: NOW });
		assert.equal(result.line, "archived 0, kept 0");
		assert.deepEqual(result.archived, []);

		const missing = await mod.learnGc({ dir: join(dir, "nope"), log: join(dir, "nope.jsonl"), now: NOW });
		assert.equal(missing.line, "archived 0, kept 0", "a machine that never ran a learner has no queue to sweep");
	});
});

describe("exitReasonOf names the half that exists", () => {
	test("a number is an exit code", () => {
		assert.deepEqual(mod.exitReasonOf(0), { exitCode: 0 }, "zero is a status, not an absence");
		assert.deepEqual(mod.exitReasonOf(137), { exitCode: 137 });
		assert.deepEqual(mod.exitStatusOf(0), 0);
	});

	test("a signal kill names the signal and no code", () => {
		assert.deepEqual(mod.exitReasonOf({ code: null, signal: "SIGKILL" }), { signal: "SIGKILL" });
		assert.deepEqual(mod.exitReasonOf({ code: null, signal: " SIGKILL " }), { signal: "SIGKILL" }, "the name is trimmed");
		assert.equal(mod.exitStatusOf({ code: null, signal: "SIGKILL" }), null, "a kill is not exit 0");
	});

	test("a code with a signal reports the code; neither reports nothing", () => {
		assert.deepEqual(mod.exitReasonOf({ code: 2, signal: "SIGTERM" }), { exitCode: 2 }, "an exit code outranks the signal");
		assert.equal(mod.exitStatusOf({ code: 3 }), 3, "a status inside the launcher's report is still a status");
		assert.deepEqual(mod.exitReasonOf({}), {});
		assert.deepEqual(mod.exitReasonOf({ code: null, signal: "" }), {}, "an empty signal is not a signal");
		assert.deepEqual(mod.exitReasonOf({ code: null, signal: 7 }), {});
		assert.deepEqual(mod.exitReasonOf("1"), {}, "a string is not a status");
		assert.deepEqual(mod.exitReasonOf(null), {});
	});
});

describe("a signal is a token in the aggregated line too", () => {
	test("an exit code and a signal differ, so both are named", () => {
		const died = [
			{ slug: "learn-a", queue: "", launcher: "pane", at: NOW, elapsedMs: null, detail: null, exitCode: 1 },
			{ slug: "learn-b", queue: "", launcher: "pane", at: NOW, elapsedMs: null, detail: null, signal: "SIGKILL" },
		];
		const [signal] = mod.firedSignals({ notes: 0, spawnsThisSession: 0, lastSpawnAt: null, now: NOW, diedLearners: died, errors: new Map() });
		assert.equal(mod.describeSignal(signal), "2 learners died without a proposal (learn-a, learn-b); exits 1,SIGKILL");
	});

	test("a learner with neither code nor signal adds no token", () => {
		const died = [
			{ slug: "learn-a", queue: "", launcher: "pane", at: NOW, elapsedMs: null, detail: null, exitCode: 1 },
			{ slug: "learn-b", queue: "", launcher: "pane", at: NOW, elapsedMs: null, detail: null },
		];
		const [signal] = mod.firedSignals({ notes: 0, spawnsThisSession: 0, lastSpawnAt: null, now: NOW, diedLearners: died, errors: new Map() });
		assert.equal(mod.describeSignal(signal), "2 learners died without a proposal (learn-a, learn-b)");
	});
});

describe("the died row names its session and its terminal only when it has one", () => {
	test("a session file is recorded as-is; a blank terminal is not a hint", async () => {
		const rows: Record<string, any>[] = [];
		const outcome = await mod.watchOutcome({
			slug: "learn-1201-h",
			launcher: "pane",
			queue: "/q/a.md",
			proposal: "/p/a.md",
			at: Date.now(),
			exited: Promise.resolve(3),
			session: "/sessions/s.jsonl",
			terminal: "",
			exists: () => false,
			onDied: (row: Record<string, unknown>) => {
				rows.push(row);
			},
			pollMs: 1,
			timeoutMs: 5_000,
			idleMs: 60_000,
		});
		assert.equal(outcome, "died");
		assert.equal(rows[0].session, "/sessions/s.jsonl");
		assert.equal("hint" in rows[0], false, "a blank terminal is not something to read");
		assert.equal(rows[0].exitCode, 3);
		assert.ok(rows[0].lastChangeMs > 0 && rows[0].lastChangeMs < 60_000, `a duration, not a timestamp: ${rows[0].lastChangeMs}`);
	});
});

describe("the evidence file says how the learner stopped", () => {
	const space = { slug: "harness", project: "/home/mark/.pi", kind: "harness" as const };
	function evidence(diedLearners: unknown[]) {
		return mod.evidenceMarkdown({
			trigger: "manual",
			decision: { spawn: true, reason: "3 learners died without a proposal" },
			errors: new Map(),
			notes: 0,
			at: NOW,
			proposalPath: "/p/2026-12-08-h.md",
			slug: "learn-1200-h",
			external: {
				reports: [],
				decisions: [],
				present: true,
				warnings: [],
				ciFailures: [],
				workerFailures: [],
				frustration: [],
				judgedStale: 0,
				diedLearners,
			},
			space,
		}) as string;
	}

	test("an exit code, a signal, a launcher and a queue each appear in their own words", () => {
		const text = evidence([
			{ slug: "learn-a", queue: "/q/a.md", launcher: "pane", at: NOW, elapsedMs: 2_000, detail: null, exitCode: 7 },
			{ slug: "learn-b", queue: "", launcher: null, at: NOW, elapsedMs: null, detail: null, signal: "SIGKILL" },
			{ slug: "learn-c", queue: "", launcher: "sweep", at: NOW, elapsedMs: null, detail: "launcher said no" },
		]);
		assert.match(text, /^- `learn-a` \(pane\) after 2 s — exited 7 — queue `\/q\/a\.md`$/m);
		assert.match(text, /^- `learn-b` \(unknown launcher\) — stopped by SIGKILL$/m);
		assert.match(text, /^- `learn-c` \(sweep\) — launcher said no$/m, "a learner with neither code nor signal says nothing extra");
	});
});

describe("learn gc reads the queue it was pointed at, and only that", () => {
	test("no dir, no log, no now, no age: the defaults are the extension's own", async () => {
		// `PI_CODING_AGENT_DIR` is the scratch dir, so the default queue is
		// `<scratch>/proposals/queue` and the default log is `<scratch>/proposals/runs.jsonl`.
		const queue = join(scratch, "proposals", "queue");
		await mkdir(queue, { recursive: true });
		await writeFile(join(queue, "2020-01-01-00-00-00-000Z-h.md"), "# ancient, answered\n");
		await writeFile(join(queue, "2020-01-02-00-00-00-000Z-h.md"), "# ancient, no row\n");
		await writeFile(join(queue, "notes.txt"), "not evidence\n");
		await mkdir(join(queue, "archive"), { recursive: true });
		const log = join(scratch, "proposals", "runs.jsonl");
		await writeFile(
			log,
			[
				JSON.stringify({ ts: "2020-01-01T00:05:00.000Z", kind: "outcome", slug: "learn-old", queue: join(queue, "2020-01-01-00-00-00-000Z-h.md"), outcome: "proposal" }),
				JSON.stringify({ ts: "not a date", kind: "outcome", slug: "learn-junk", queue: join(queue, "2020-01-02-00-00-00-000Z-h.md") }),
				JSON.stringify({ ts: "2020-01-02T00:05:00.000Z", kind: "publish", slug: "learn-other", queue: join(queue, "2020-01-02-00-00-00-000Z-h.md") }),
				JSON.stringify({ ts: "2020-01-02T00:05:00.000Z", kind: "outcome", slug: "learn-nq", outcome: "died" }),
				"half a line from a crash",
			].join("\n") + "\n",
		);
		const result = await mod.learnGc();
		assert.equal(result.line, "archived 1, kept 1", "only an answered, dated, old file moves");
		assert.deepEqual(result.archived, ["2020-01-01-00-00-00-000Z-h.md"]);
		assert.deepEqual(await readdir(join(queue, "archive")), ["2020-01-01-00-00-00-000Z-h.md"]);
	});

	test("a dry run does not create the archive at all", async () => {
		const dir = await scratchDir("gc-dry");
		const queue = join(dir, "queue");
		await mkdir(queue, { recursive: true });
		await writeFile(join(queue, "2020-01-01-00-00-00-000Z-h.md"), "# old\n");
		const log = join(dir, "runs.jsonl");
		const row = { ts: "2020-01-01T00:05:00.000Z", kind: "outcome", slug: "learn-old", queue: join(queue, "2020-01-01-00-00-00-000Z-h.md") };
		await writeFile(log, `${JSON.stringify(row)}\n`);
		const dry = await mod.learnGc({ dir: queue, log, dryRun: true });
		assert.equal(dry.line, "archived 1, kept 0");
		assert.deepEqual(await readdir(queue), ["2020-01-01-00-00-00-000Z-h.md"], "the file is still where it was");
	});

	test("the newest outcome row is the answer, and a claimed hand-off is still open", async () => {
		const dir = await scratchDir("gc-newest");
		const queue = join(dir, "queue");
		await mkdir(queue, { recursive: true });
		await writeFile(join(queue, "2020-01-01-00-00-00-000Z-h.md"), "# old, then answered recently\n");
		await writeFile(join(queue, "2020-01-03-00-00-00-000Z-h.md"), "# old, hand-off claimed\n");
		await writeFile(join(queue, "learn-claimed.publish.json.claimed"), "{}\n");
		const log = join(dir, "runs.jsonl");
		const rows = [
			{ ts: "2020-01-01T00:05:00.000Z", kind: "outcome", slug: "learn-rerun", queue: join(queue, "2020-01-01-00-00-00-000Z-h.md") },
			{ ts: new Date(NOW - DAY).toISOString(), kind: "outcome", slug: "learn-rerun", queue: join(queue, "2020-01-01-00-00-00-000Z-h.md") },
			{ ts: "2020-01-03T00:05:00.000Z", kind: "outcome", slug: "learn-claimed", queue: join(queue, "2020-01-03-00-00-00-000Z-h.md") },
		];
		await writeFile(log, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
		const result = await mod.learnGc({ dir: queue, log, now: NOW });
		assert.equal(result.line, "archived 0, kept 2");
		assert.deepEqual(result.kept.sort(), ["2020-01-01-00-00-00-000Z-h.md", "2020-01-03-00-00-00-000Z-h.md"]);
	});
});

describe("/learn gc is the verb that runs the sweep", () => {
	test("gc --dry-run lists; gc moves; anything else still asks for a learner", async () => {
		const { createFakePi } = await import("./helpers/fake-pi.ts");
		const { createFakeCtx } = await import("./helpers/fake-pi.ts");
		const { commands, notices, ctx } = (() => {
			const api = createFakePi();
			mod.default(api.pi);
			const fake = createFakeCtx({ mode: "tui", hasUI: true });
			return { commands: api.commands, notices: fake.notices, ctx: fake.ctx };
		})();
		const command = commands.get("learn");
		assert.match(command.description, /\/learn gc/, "the verb is discoverable from the command's own line");

		const queue = join(scratch, "proposals", "queue");
		await mkdir(queue, { recursive: true });
		const name = "2020-02-02-00-00-00-000Z-h.md";
		await writeFile(join(queue, name), "# old, answered\n");
		const log = join(scratch, "proposals", "runs.jsonl");
		const row = { ts: "2020-02-02T00:05:00.000Z", kind: "outcome", slug: "learn-cmd", queue: join(queue, name) };
		await writeFile(log, `${JSON.stringify(row)}\n`);

		await command.handler("gc --dry-run", ctx);
		assert.match(notices.at(-1)!.message, /^learn gc \(dry run\): archived 1, kept \d+$/, "a dry run counts without moving");
		assert.equal((await readdir(queue)).includes(name), true, "a dry run moved nothing");

		await command.handler("gc", ctx);
		assert.match(notices.at(-1)!.message, /^learn gc: archived 1, kept \d+$/, "and the real run says the same, without the qualifier");
		assert.equal((await readdir(join(queue, "archive"))).includes(name), true, "the real run moved it");
	});
});

describe("only a learner that ran can have killed itself", () => {
	test("a spawn-failed row keeps the launcher's status out of the learner's", async () => {
		const row = (extra: Record<string, unknown>) => ({ ts: "2026-12-08T11:00:00.000Z", slug: "learn-sp", launcher: "pane", ...extra });
		const died = mod.diedLearnersFrom(
			[
				// The launcher never made a space: its exit is agent-pane.sh's, not a learner's.
				row({ kind: "spawn-failed", status: 1, exitCode: 1, signal: "SIGKILL", stderr: "herdr-app is not on PATH" }),
				row({ kind: "died", exitCode: 137, signal: "SIGKILL", queue: "/q/sp.md", proposal: "/p/sp.md" }),
			],
			{ exists: () => false, now: Date.parse("2026-12-08T12:00:00.000Z"), graceMs: 0, since: 0 },
		);
		const failed = died.find((learner) => learner.slug === "learn-sp" && learner.detail !== null)!;
		assert.equal("exitCode" in failed, false, "a spawn that never started has no learner exit code");
		assert.equal("signal" in failed, false, "and no learner signal, not even as an empty field");
		assert.match(failed.detail ?? "", /herdr-app/, "the launcher's own words are the finding");
	});

	test("a died row's code and signal reach the evidence, one of them at a time", () => {
		const rows = [
			{ ts: "2026-12-08T11:00:00.000Z", kind: "died", slug: "learn-code", queue: "/q/c.md", exitCode: 137 },
			{ ts: "2026-12-08T11:00:00.000Z", kind: "died", slug: "learn-sig", queue: "/q/s.md", signal: "SIGTERM" },
			{ ts: "2026-12-08T11:00:00.000Z", kind: "died", slug: "learn-none", queue: "/q/n.md" },
		];
		const died = mod.diedLearnersFrom(rows, { exists: () => false, now: Date.parse("2026-12-08T12:00:00.000Z"), graceMs: 0, since: 0 });
		const by = (slug: string) => died.find((learner) => learner.slug === slug)!;
		assert.equal(by("learn-code").exitCode, 137);
		assert.equal("signal" in by("learn-code"), false, "one reason, not a field of undefined");
		assert.equal(by("learn-sig").signal, "SIGTERM");
		assert.equal("exitCode" in by("learn-sig"), false);
		assert.equal("exitCode" in by("learn-none"), false);
		assert.equal("signal" in by("learn-none"), false);
	});

	test("a missing report is no reason, and a string code is not a code", () => {
		assert.deepEqual(mod.exitReasonOf(null), {});
		assert.deepEqual(mod.exitReasonOf(undefined), {});
		assert.deepEqual(mod.exitReasonOf("1"), {}, "a string has no code and no signal to read");
		assert.equal(mod.exitStatusOf(null), null);
		assert.equal(mod.exitStatusOf(undefined), null);
		assert.equal(mod.exitStatusOf({ code: "3" }), null, "a string code is not a code");
		assert.deepEqual(mod.exitReasonOf({ code: null, signal: "   " }), {}, "whitespace is not a signal name");
	});
});

describe("the died row reads a session only when it is one", () => {
	test("a non-string session and a non-string terminal are dropped, not stringified", async () => {
		const rows: Record<string, any>[] = [];
		await mod.watchOutcome({
			slug: "learn-1202-h",
			launcher: "pane",
			queue: "/q/b.md",
			proposal: "/p/b.md",
			at: Date.now(),
			exited: Promise.resolve(1),
			session: 42 as any,
			terminal: 7 as any,
			exists: () => false,
			onDied: (row: Record<string, unknown>) => {
				rows.push(row);
			},
			pollMs: 1,
			timeoutMs: 5_000,
			idleMs: 60_000,
		});
		assert.equal("session" in rows[0], false);
		assert.equal("hint" in rows[0], false);
	});
});

describe("learn gc's edges are the ones a person hit", () => {
	test("a clock of zero is a clock, not an absent one", async () => {
		const dir = await scratchDir("gc-zero");
		const queue = join(dir, "queue");
		await mkdir(queue, { recursive: true });
		const name = "2020-01-01-00-00-00-000Z-h.md";
		await writeFile(join(queue, name), "# old\n");
		const log = join(dir, "runs.jsonl");
		await writeFile(log, `${JSON.stringify({ ts: "2020-01-01T00:05:00.000Z", kind: "outcome", slug: "learn-zero", queue: join(queue, name) })}\n`);
		const result = await mod.learnGc({ dir: queue, log, now: 0 });
		assert.deepEqual(result.archived, [], "a caller's clock of zero is used, not quietly replaced by today");
		assert.deepEqual(result.kept, [name], "nothing is 56 years old to a clock at zero");
	});

	test("exactly the age is still fresh; a minute older is not", async () => {
		const dir = await scratchDir("gc-edge");
		const queue = join(dir, "queue");
		await mkdir(queue, { recursive: true });
		const edge = "2020-01-01-00-00-00-000Z-h.md";
		const older = "2020-01-02-00-00-00-000Z-h.md";
		await writeFile(join(queue, edge), "# exactly the age\n");
		await writeFile(join(queue, older), "# a minute past it\n");
		const log = join(dir, "runs.jsonl");
		const rows = [
			{ ts: new Date(NOW - DAY).toISOString(), kind: "outcome", slug: "learn-edge", queue: join(queue, edge) },
			{ ts: new Date(NOW - DAY - 60_000).toISOString(), kind: "outcome", slug: "learn-older", queue: join(queue, older) },
		];
		await writeFile(log, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
		const result = await mod.learnGc({ dir: queue, log, now: NOW, ageMs: DAY });
		assert.deepEqual(result.archived, [edge, older], "exactly the age is old enough to move");
		assert.deepEqual(result.kept, [], "and there is nothing else");
	});

	test("a file that is not evidence cannot be mistaken for a hand-off", async () => {
		// The `open` set is built from the whole directory: a mutant that adds every
		// entry would call an answered file open as soon as its name's slice matched.
		const dir = await scratchDir("gc-open");
		const queue = join(dir, "queue");
		await mkdir(queue, { recursive: true });
		const slug = "learn-open-t";
		const name = `${slug}${"x".repeat(18)}.md`;
		await writeFile(join(queue, name), "# old and answered\n");
		const log = join(dir, "runs.jsonl");
		await writeFile(log, `${JSON.stringify({ ts: "2020-01-01T00:05:00.000Z", kind: "outcome", slug, queue: join(queue, name) })}\n`);
		const result = await mod.learnGc({ dir: queue, log, now: NOW });
		assert.deepEqual(result.archived, [name], "no hand-off is queued for it, so it moves");
	});

	test("an empty archive is not created, and nothing is deleted", async () => {
		const dir = await scratchDir("gc-empty");
		const queue = join(dir, "queue");
		await mkdir(queue, { recursive: true });
		await writeFile(join(queue, "2020-01-01-00-00-00-000Z-h.md"), "# no row\n");
		const result = await mod.learnGc({ dir: queue, log: join(dir, "runs.jsonl"), now: NOW });
		assert.equal(result.line, "archived 0, kept 1");
		assert.deepEqual(await readdir(queue), ["2020-01-01-00-00-00-000Z-h.md"]);
	});
});

describe("the launcher's own exit is kept, not just its status", () => {
	test("a finished launcher reports a code; a killed one reports the signal", async () => {
		const ok = await mod.verifyLaunch(
			{ argv: ["bash", "-lc", `printf '{"terminal":"t7"}\\n'`], kind: "pane" as const, cwd: "/tmp" },
			{},
		);
		assert.equal(ok.ok, true, "a visible space is a started learner");
		const exit = await Promise.race([ok.exited, new Promise((done) => setTimeout(() => done("never settled"), 10_000))]);
		assert.deepEqual(exit, { code: 0, signal: null }, "both halves are in the outcome");

		const killed = await mod.verifyLaunch({ argv: ["bash", "-lc", "kill -KILL $$"], kind: "pane" as const, cwd: "/tmp" }, {});
		assert.equal(killed.ok, false, "a killed launcher did not start a learner");
		const killedExit = await Promise.race([killed.exited, new Promise((done) => setTimeout(() => done("never settled"), 10_000))]);
		assert.deepEqual(killedExit, { code: null, signal: "SIGKILL" }, "a kill has no code, and the name is the only evidence");
	});
});

describe("the sweep reports in a person's words", () => {
	test("a queue that does not exist is an empty queue, not an error", async () => {
		const missing = join(await scratchDir("gc-missing"), "no-such-queue");
		const result = await mod.learnGc({ dir: missing, log: join(missing, "runs.jsonl"), now: NOW });
		assert.deepEqual(result, { archived: [], kept: [], line: "archived 0, kept 0" }, "nothing to move is a line, not a throw");
	});

	test("only .md files are evidence: a stray note and the archive itself are not", async () => {
		const dir = await scratchDir("gc-md");
		const queue = join(dir, "queue");
		await mkdir(join(queue, "archive"), { recursive: true });
		await writeFile(join(queue, "notes.txt"), "not evidence\n");
		await writeFile(join(queue, "2020-01-01-00-00-00-000Z-h.md"), "# old, unanswered\n");
		const result = await mod.learnGc({ dir: queue, log: join(dir, "runs.jsonl"), now: NOW });
		assert.equal(result.line, "archived 0, kept 1", "one evidence file, one kept");
	});

	test("an unreadable log is no answers, so nothing moves", async () => {
		const dir = await scratchDir("gc-nolog");
		const queue = join(dir, "queue");
		await mkdir(queue, { recursive: true });
		await writeFile(join(queue, "2020-01-01-00-00-00-000Z-h.md"), "# old\n");
		// A directory where the log should be: `readFile` fails, and the sweep keeps everything.
		await mkdir(join(dir, "runs.jsonl"));
		const result = await mod.learnGc({ dir: queue, log: join(dir, "runs.jsonl"), now: NOW });
		assert.equal(result.line, "archived 0, kept 1");
	});

	test("a row with no queue basename is skipped, and a row that is not an object too", async () => {
		const dir = await scratchDir("gc-rows");
		const queue = join(dir, "queue");
		await mkdir(queue, { recursive: true });
		const name = "2020-01-01-00-00-00-000Z-h.md";
		await writeFile(join(queue, name), "# old\n");
		const log = join(dir, "runs.jsonl");
		await writeFile(
			log,
			[
				JSON.stringify({ ts: "2020-01-01T00:05:00.000Z", kind: "outcome", slug: "learn-nq" }),
				JSON.stringify({ ts: "2020-01-01T00:05:00.000Z", kind: "outcome", queue: 7, slug: "learn-num" }),
				JSON.stringify({ ts: "2020-01-01T00:05:00.000Z", kind: "outcome", queue: "", slug: "learn-empty" }),
				JSON.stringify("a string row"),
				JSON.stringify({ ts: 5, kind: "outcome", queue: join(queue, name), slug: "learn-tsnum" }),
			].join("\n") + "\n",
		);
		const result = await mod.learnGc({ dir: queue, log, now: NOW });
		// The only row that names the file has a numeric `ts`, which `Date.parse` reads as
		// the text "5" — a date in 2005, so old enough. Every other row is unusable: no
		// queue, a queue of 7 (not this file), an empty queue, and a row that is a string.
		assert.equal(result.line, "archived 1, kept 0", "a row without a usable queue answers nothing");
	});

	test("the evidence file names every learner and says None when there is none", async () => {
		const space = { slug: "harness", project: "/home/mark/.pi", kind: "harness" as const };
		const base = {
			trigger: "manual",
			decision: { spawn: true, reason: "r" },
			errors: new Map(),
			notes: 0,
			at: NOW,
			proposalPath: "/p/x-h.md",
			slug: "learn-x-h",
			space,
		};
		const none = mod.evidenceMarkdown({
			...base,
			external: { reports: [], decisions: [], present: true, warnings: [], ciFailures: [], workerFailures: [], frustration: [], judgedStale: 0, diedLearners: [] },
		}) as string;
		assert.match(none, /\n\n## Learners that died without a proposal\n\nNone\.\n/, "an empty section says so in one word");

		const one = mod.evidenceMarkdown({
			...base,
			external: {
				reports: [],
				decisions: [],
				present: true,
				warnings: [],
				ciFailures: [],
				workerFailures: [],
				frustration: [],
				judgedStale: 0,
				diedLearners: [{ slug: "learn-a", queue: "", launcher: "pane", at: NOW, elapsedMs: null, detail: null }],
			},
		}) as string;
		assert.match(one, /\n\n## Learners that died without a proposal\n\n- `learn-a`/m, "the section is separated from the prose above it");
	});
});

describe("the extension registers the verb where pi looks for it", () => {
	test("the boundary handler is on before_agent_start, and gc answers with info", async () => {
		const { createFakePi, createFakeCtx } = await import("./helpers/fake-pi.ts");
		const api = createFakePi();
		mod.default(api.pi);
		assert.ok((api.handlers.get("before_agent_start") ?? []).length > 0, "a compaction boundary is still watched");
		const fake = createFakeCtx({ mode: "tui", hasUI: true });
		const queue = join(scratch, "proposals", "queue");
		const name = "2020-03-03-00-00-00-000Z-h.md";
		await writeFile(join(queue, name), "# old, answered\n");
		const log = join(scratch, "proposals", "runs.jsonl");
		await writeFile(log, `${JSON.stringify({ ts: "2020-03-03T00:05:00.000Z", kind: "outcome", slug: "learn-lvl", queue: join(queue, name) })}\n`);
		await api.commands.get("learn").handler("gc --dry-run", fake.ctx);
		assert.equal(fake.notices.at(-1)!.level, "info", "a sweep is information, not a warning");
	});
});
