/**
 * The per-space learner: every compaction, 12 h per space, person evidence, and a
 * host-side merge into `state/spaces/<slug>/space-rules.md`.
 *
 * The prompt it reads is `agent/prompts/learn-space.md`; the extension is
 * `agent/extensions/self-learn.ts`.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { createFakeCtx, createFakePi, waitFor } from "./helpers/fake-pi.ts";

const scratch = await mkdtemp(join(tmpdir(), "self-learn-space-test-"));
process.env.PI_CODING_AGENT_DIR = scratch;
process.env.PI_SPACE_ROOT = scratch;
delete process.env.PI_SELF_LEARN;
// Automatic starts are off by default (selflearn-off); these cases pin the gates that run
// after a person opts in, and the opt-out cases delete this again.
process.env.PI_SELF_LEARN_AUTO = "1";
delete process.env.PI_SANDBOX_MODE;

const project = join(scratch, "proj");
const harnessProject = join(scratch, "harness");
await mkdir(join(scratch, "state", "spaces", "proj"), { recursive: true });
await mkdir(join(scratch, "state", "spaces", "harness"), { recursive: true });
await writeFile(
	join(scratch, "state", "spaces", "proj", "space.json"),
	JSON.stringify({ name: "proj", project, kind: "project" }),
	"utf8",
);
await writeFile(
	join(scratch, "state", "spaces", "harness", "space.json"),
	JSON.stringify({ name: "harness", project: harnessProject, kind: "harness" }),
	"utf8",
);

// `openPrTexts()` defaults to `$HOME/.pi`; make that default a scratch repo so the
// case is hermetic (CI's HOME has no `.pi`), then put HOME back for runtime cases.
const defaultRepo = join(scratch, "home", ".pi");
await mkdir(defaultRepo, { recursive: true });
const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = join(scratch, "home");
process.env.USERPROFILE = join(scratch, "home");
const mod = await import("../self-learn.ts");
if (savedHome.HOME === undefined) delete process.env.HOME;
else process.env.HOME = savedHome.HOME;
if (savedHome.USERPROFILE === undefined) delete process.env.USERPROFILE;
else process.env.USERPROFILE = savedHome.USERPROFILE;
const selfLearn = mod.default;
const {
	SPACE_LEARN_GAP_MS,
	parseSpaceProposal,
	mergeSpaceRules,
	applySpaceProposal,
	personTurns,
	spaceLearnerGate,
	spaceEvidenceMarkdown,
	spaceLearnStampPath,
	readSpaceLearnStamp,
	writeSpaceLearnStamp,
	newPersonTurns,
	parseSpawnRequest,
	learnerPaths,
	planLearners,
	sandboxRefusesProject,
	SANDBOX_BROAD_ROOTS,
	SANDBOX_BROAD_UNDER_HOME,
	HARNESS_PATHS,
	snippet,
	MAX_SNIPPET_CHARS,
	autoLearnEnabled,
	repeatedErrors,
	startProposal,
	proposalStampPath,
	readProposalStamp,
	writeProposalStamp,
	openPrTexts,
	readSpaceLessons,
	PROPOSAL_GAP_MS,
} = mod;

const NOW = 1_800_000_000_000;
const SEC = 1000;
const HOUR = 60 * 60 * 1000;

after(async () => {
	await rm(scratch, { recursive: true, force: true });
});

function line(role: string, text: string, at: number): string {
	return JSON.stringify({
		type: "message",
		timestamp: new Date(at).toISOString(),
		message: { role, content: [{ type: "text", text }] },
	});
}
function transcript(entries: { role: string; text: string; at: number }[]): string {
	return `${entries.map((entry) => line(entry.role, entry.text, entry.at)).join("\n")}\n`;
}

describe("sandboxRefusesProject mirrors sandbox/pi-sandbox.sh's too_broad rule", () => {
	test("refuses $HOME itself, broad roots, credential trees, and ancestors of $HOME", () => {
		const home = "/home/mark";
		assert.match(sandboxRefusesProject("/home/mark", home) ?? "", /refuses to bind '\/home\/mark' read-write/);
		assert.match(sandboxRefusesProject("/home", home) ?? "", /refuses to bind '\/home' read-write/);
		assert.match(sandboxRefusesProject("/", home) ?? "", /refuses to bind '\/' read-write/);
		for (const root of SANDBOX_BROAD_ROOTS) {
			assert.ok(sandboxRefusesProject(root, home), `${root} is refused`);
		}
		for (const rel of SANDBOX_BROAD_UNDER_HOME) {
			assert.ok(sandboxRefusesProject(`/home/mark/${rel}`, home), `${rel} is refused`);
			assert.ok(sandboxRefusesProject(`/home/mark/${rel}/sub`, home), `${rel}/sub is refused`);
			assert.equal(sandboxRefusesProject(`/home/mark/${rel}-ok`, home), null, `${rel}-ok is not inside ${rel}`);
		}
	});
	test("binds a project directory, including under /tmp and inside ~/.pi", () => {
		const home = "/home/mark";
		assert.equal(sandboxRefusesProject("/home/mark/projects/web", home), null);
		assert.equal(sandboxRefusesProject("/home/mark/.pi", home), null);
		assert.equal(sandboxRefusesProject("/tmp/scratch/proj", home), null);
		assert.equal(sandboxRefusesProject("/home/mark/projects/web/", home), null, "trailing slash is the same folder");
		assert.equal(sandboxRefusesProject("/home/mark", ""), null, "without a home there is no home refusal");
	});
});

describe("the space learner's helpers", () => {
	test("parseSpawnRequest reads the learner purpose, defaulting to harness", () => {
		const base = {
			slug: "learn-01-02",
			trigger: "compact",
			queue: join(scratch, "proposals", "queue", "x.md"),
			proposal: join(scratch, "proposals", "x.md"),
			reason: "r",
			evidence: "e",
			ts: new Date(NOW).toISOString(),
			judged: [],
			cwd: project,
		};
		const parse = (over: Record<string, unknown> = {}) =>
			parseSpawnRequest(JSON.stringify({ ...base, ...over }), { now: NOW });
		const space = parse({ purpose: "space" });
		assert.equal(space.ok, true);
		if (space.ok) assert.equal(space.request.purpose, "space");
		const absent = parse();
		assert.equal(absent.ok, true);
		if (absent.ok) assert.equal(absent.request.purpose, "harness");
		const harness = parse({ purpose: "harness" });
		if (harness.ok) assert.equal(harness.request.purpose, "harness");
		const odd = parse({ purpose: "other" });
		if (odd.ok) assert.equal(odd.request.purpose, "harness");
	});

	test("learnerPaths: a space learner writes no path in any space", () => {
		assert.deepEqual(learnerPaths("harness", "space"), []);
		assert.deepEqual(learnerPaths("project", "space"), []);
		assert.deepEqual(learnerPaths("project", "harness"), []);
		assert.deepEqual(learnerPaths("harness"), [...HARNESS_PATHS]);
		assert.deepEqual(learnerPaths("harness", "harness"), [...HARNESS_PATHS]);
		const records = [
			{ slug: "harness", project: "/home/m/.pi", kind: "harness" },
			{ slug: "web", project: "/home/m/web", kind: "project" },
		];
		for (const cwd of ["/home/m/.pi", "/home/m/web"]) {
			const plan = planLearners(records, cwd);
			const spacePlan = plan.learners.find((learner: any) => learner.purpose === "space");
			assert.deepEqual(spacePlan?.paths, [], `${cwd}: the space learner's paths are empty`);
		}
	});

	test("the stamp file reads and writes ISO time, and bad stamps are null", async () => {
		const dir = await mkdtemp(join(tmpdir(), "space-stamp-"));
		try {
			assert.equal(await readSpaceLearnStamp("s", dir), null, "no stamp is null");
			await writeSpaceLearnStamp("s", NOW, dir);
			assert.equal(await readSpaceLearnStamp("s", dir), NOW);
			assert.equal(await writeFile(spaceLearnStampPath("s", dir), "{not", "utf8"), undefined);
			assert.equal(await readSpaceLearnStamp("s", dir), null, "broken JSON is null");
			await writeFile(spaceLearnStampPath("s", dir), "null", "utf8");
			assert.equal(await readSpaceLearnStamp("s", dir), null, "JSON null is null");
			await writeFile(spaceLearnStampPath("s", dir), JSON.stringify({ lastRun: 123 }), "utf8");
			assert.equal(await readSpaceLearnStamp("s", dir), null, "a number is not an ISO string");
			await writeFile(
				spaceLearnStampPath("s", dir),
				JSON.stringify({ lastRun: ["2026-12-14T00:00:00.000Z"] }),
				"utf8",
			);
			assert.equal(await readSpaceLearnStamp("s", dir), null, "an array is not an ISO string");
			await writeFile(spaceLearnStampPath("s", dir), JSON.stringify({ lastRun: "not a date" }), "utf8");
			assert.equal(await readSpaceLearnStamp("s", dir), null, "an unparsable date is null");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("personTurns handles string and part content, empty messages, and replies", () => {
		const rawEntry = (value: unknown) => `${JSON.stringify(value)}\n`;
		const raw = [
			"null\n",
			rawEntry({ type: "message", message: { role: "assistant", content: "before anyone" } }),
			rawEntry({ type: "custom", message: { role: "user", content: "injected, not a message" } }),
			`  ${rawEntry({ type: "message", message: { role: "user", content: "  plain string  " } })}`,
			rawEntry({ type: "message", message: { role: "assistant", content: "   " } }),
			rawEntry({ type: "message", message: { role: "assistant", content: [{ text: "real reply" }] } }),
			rawEntry({ type: "message", message: { role: "assistant", content: "second reply" } }),
			rawEntry({ type: "message", message: { role: "user", content: [{ text: "first" }, { text: "second" }] } }),
			// An array with a non-text part, a numeric text field and a null part.
			rawEntry({
				type: "message",
				message: { role: "user", content: [{ text: "part one" }, { text: 123 }, { type: "image" }, null] },
			}),
			// No message object, no content, and empty content: skipped, never a crash.
			rawEntry({ type: "message" }),
			rawEntry({ type: "message", message: { role: "user" } }),
			rawEntry({ type: "message", message: { role: "user", content: "   " } }),
			// Timestamps: number, string, nested message timestamp, and an invalid type.
			rawEntry({ type: "message", timestamp: 111, message: { role: "user", content: "num" } }),
			rawEntry({ type: "message", timestamp: new Date(NOW).toISOString(), message: { role: "user", content: "str" } }),
			rawEntry({ type: "message", message: { role: "user", content: "nested", timestamp: 222 } }),
			rawEntry({ type: "message", timestamp: true, message: { role: "user", content: "bad" } }),
			rawEntry({ type: "message", timestamp: ["2026-12-14T00:00:00.000Z"], message: { role: "user", content: "arr" } }),
		].join("");
		const turns = personTurns(raw);
		assert.equal(turns.length, 8);
		assert.equal(turns[0].text, "plain string");
		assert.equal(turns[0].reply, "real reply", "whitespace assistant is skipped, the first real reply sticks, a later one does not overwrite");
		assert.equal(turns[1].text, "first second", "two text parts are joined with a space");
		assert.equal(turns[2].text, "part one", "non-text, numeric text and null parts are ignored");
		assert.equal(turns[3].at, 111);
		assert.equal(turns[4].at, NOW);
		assert.equal(turns[5].at, 222, "the nested message timestamp is the fallback");
		assert.equal(turns[6].at, null, "a boolean timestamp is no timestamp");
		assert.equal(turns[7].at, null, "an array timestamp is no timestamp");
		assert.deepEqual(personTurns(null), []);
		assert.deepEqual(personTurns("not json\n"), []);
		assert.deepEqual(personTurns(rawEntry({ type: "message", message: { role: "user", content: "   " } })), []);
		assert.deepEqual(personTurns(rawEntry({ type: "message", message: { role: "assistant", content: "only" } })), []);
	});

	test("newPersonTurns keeps null-dated turns and drops the stamp instant", () => {
		const turns = [
			{ at: null, text: "no timestamp", reply: "" },
			{ at: -5, text: "negative", reply: "" },
			{ at: 0, text: "zero", reply: "" },
			{ at: 100, text: "at stamp", reply: "" },
			{ at: 200, text: "after", reply: "" },
		];
		assert.deepEqual(
			newPersonTurns(turns, null).map((t) => t.text),
			["no timestamp", "negative", "zero", "at stamp", "after"],
		);
		assert.deepEqual(
			newPersonTurns(turns, 100).map((t) => t.text),
			["no timestamp", "after"],
			"a message at the stamp is not newer; a null-dated one is kept",
		);
		assert.deepEqual(newPersonTurns([turns[1]], null).length, 1, "a negative timestamp is still a turn");
		assert.deepEqual(newPersonTurns([turns[0]], 100).length, 1, "a null-dated turn is kept");
		assert.deepEqual(
			newPersonTurns(turns, null, 2).map((t) => t.text),
			["at stamp", "after"],
			"the cap keeps the most recent turns",
		);
	});

	test("snippet collapses whitespace, trims, and caps at max", () => {
		assert.equal(snippet("  a  b\tc\nd  "), "a b c d");
		assert.equal(snippet("a".repeat(205)).length, 200);
		assert.equal(snippet("abc", 3), "abc", "a string exactly max long is unchanged");
		assert.equal(snippet(undefined as any), "", "no text is the empty snippet");
		assert.equal(snippet("x".repeat(10), MAX_SNIPPET_CHARS).length, 10);
	});
});

const QUIET_GHOSTS = {
	tabs: async () => [],
	inspect: async () => null,
	exists: () => false,
	close: async () => {},
	record: async () => {},
	settled: async () => new Set<string>(),
	project: join(scratch, "no-space"),
	worktrees: async () => [],
	merged: async () => false,
	removeWorktree: async () => {},
};

async function readRuns(): Promise<any[]> {
	try {
		return (await readFile(join(scratch, "proposals", "runs.jsonl"), "utf8"))
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	} catch {
		return [];
	}
}

async function clearStamp(slug = "proj"): Promise<void> {
	await rm(spaceLearnStampPath(slug), { force: true });
}

/** Poll the audit trail from row `from` until a matching row appears. */
async function waitRow(predicate: (row: any) => boolean, from = 0, timeoutMs = 3000): Promise<any> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const row = (await readRuns()).slice(from).find(predicate);
		if (row) return row;
		if (Date.now() > deadline) throw new Error("waitRow: timed out");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

function setup(options: { proposal?: string; transcriptText?: string | null; now?: number; cwd?: string; deps?: Record<string, unknown> } = {}) {
	const started: { launcher: any; env: NodeJS.ProcessEnv }[] = [];
	const proposal = options.proposal ?? "nothing new\n";
	const fake = createFakePi();
	const api = selfLearn(fake.pi, {
		launch: async (launcher: any, env: NodeJS.ProcessEnv) => {
			started.push({ launcher, env });
			if (env.PI_SELF_LEARN_PROPOSAL) await writeFile(env.PI_SELF_LEARN_PROPOSAL, proposal, "utf8");
			return { ok: true, status: 0 };
		},
		confirm: async () => ({ ok: true, source: "session" }),
		has: () => true,
		exists: () => true,
		now: () => options.now ?? NOW,
		closeSpace: async () => {},
		ciRuns: async () => ({ runs: [], warning: null }),
		workspace: async () => ({ reports: [], decisions: [], present: false, warnings: [] }),
		// No `gh` and no real lessons file: a start proposal reads only what a case passes in.
		openPrs: async () => [],
		lessons: async () => [],
		transcriptPath: () => (options.transcriptText ? join(scratch, "session.jsonl") : null),
		transcript: async () => options.transcriptText ?? null,
		proposalExists: () => true,
		ghosts: QUIET_GHOSTS,
		outcomePollMs: 5,
		outcomeTimeoutMs: 50,
		sessionProofMs: 30,
		publishPollMs: 5,
		publishWindowMs: 0,
		...options.deps,
	});
	const { ctx, notices } = createFakeCtx({ mode: "tui", hasUI: true, cwd: options.cwd ?? project });
	return { ...fake, ctx, notices, started, api };
}

const boom = { isError: true, toolName: "bash", content: "command not found: zizmor" };

describe("personTurns", () => {
	test("caps the person turns at 40 and every line at 200 chars", () => {
		const entries = Array.from({ length: 45 }, (_, i) => ({ role: "user", text: `m${i} ${"y".repeat(300)}`, at: NOW - 1000 - i }));
		const turns = personTurns(transcript(entries));
		const gate = spaceLearnerGate({ slug: "proj", stampAt: null, now: NOW, turns });
		assert.equal(gate.people.length, 40, "at most 40 person messages");
		assert.ok(gate.people[0].text.startsWith("m5 "), "the most recent 40 are kept, oldest first");
		const md = spaceEvidenceMarkdown({
			at: NOW,
			slug: "learn-01-02-s",
			proposalPath: "/tmp/p.md",
			space: { slug: "proj", kind: "project", project: "/tmp/proj" },
			people: gate.people,
			errors: new Map(),
		});
		for (const line of md.split("\n").filter((l) => l.startsWith("Person: "))) {
			assert.ok(line.length <= "Person: ".length + 200, `line is ${line.length} chars`);
		}
		assert.match(md, /Space: proj \(`\/tmp\/proj`\), kind: project/);
	});

	test("pairs a person message with the Boss reply and skips tool results and injected rules", () => {
		const raw = [
			line("user", "fix the build", NOW - 5000),
			JSON.stringify({ type: "custom_message", customType: "i-have-adhd-rules", content: "ADHD MODE ACTIVE", timestamp: new Date(NOW - 4000).toISOString() }),
			line("toolResult", "some tool output", NOW - 3000),
			line("assistant", "done, build is green", NOW - 2000),
		].join("\n");
		const turns = personTurns(raw);
		assert.equal(turns.length, 1);
		assert.equal(turns[0].text, "fix the build");
		assert.equal(turns[0].reply, "done, build is green");
	});
});

describe("spaceLearnerGate", () => {
	test("a new person message starts it; a 12 h stamp skips with the named reason", () => {
		const turns = personTurns(transcript([{ role: "user", text: "do it", at: NOW - 1000 }]));
		const fresh = spaceLearnerGate({ slug: "proj", stampAt: null, now: NOW, turns });
		assert.equal(fresh.launch, true);
		const limited = spaceLearnerGate({ slug: "proj", stampAt: NOW - HOUR, now: NOW, turns });
		assert.equal(limited.launch, false);
		assert.match(limited.reason, /at most once per 12 h/);
		assert.deepEqual(limited.people, [], "a skip carries no people");
		const twoHours = spaceLearnerGate({ slug: "proj", stampAt: NOW - 2 * HOUR, now: NOW, turns });
		assert.equal(
			twoHours.reason,
			"space proj learned 120 min ago — at most once per 12 h",
			"the reason says how many minutes ago, from the stamp",
		);
		assert.ok(SPACE_LEARN_GAP_MS === 12 * HOUR);
		// A null stamp is never a rate limit, even on a young clock.
		assert.equal(spaceLearnerGate({ slug: "proj", stampAt: null, now: 1000, turns }).launch, true);
		// A stamp in the future is clock skew, not a learner that just ran.
		const newer = personTurns(transcript([{ role: "user", text: "newer", at: NOW + 2 * HOUR }]));
		assert.equal(spaceLearnerGate({ slug: "proj", stampAt: NOW + HOUR, now: NOW, turns: newer }).launch, true);
		// At the stamp instant the rate limit applies; exactly 12 h later it does not.
		const atStamp = spaceLearnerGate({ slug: "proj", stampAt: NOW, now: NOW, turns });
		assert.equal(atStamp.launch, false);
		assert.match(atStamp.reason, /learned 1 min ago/, "at the stamp instant it is the 12 h rate limit");
		assert.equal(
			spaceLearnerGate({ slug: "proj", stampAt: NOW - SPACE_LEARN_GAP_MS, now: NOW, turns }).launch,
			true,
		);
	});
});

describe("parseSpaceProposal and mergeSpaceRules", () => {
	const date = "2026-12-14";

	test("both sections merge under the headings and a second identical bullet is not added", () => {
		const existing = "# template\n\nsome template text\n";
		const first = mergeSpaceRules(
			existing,
			{ project: ["tests run with node --test"], person: ["cut the preamble (quote: \"no preamble\") → be terse"] },
			date,
		);
		assert.ok(first.changed);
		assert.equal(first.added, 2);
		assert.ok(first.content.startsWith(existing), "template bytes above headings are identical");
		assert.match(first.content, /## How this project works\n\n- tests run with node --test \(learned 2026-12-14\)/);
		assert.match(first.content, /## How this person reacts\n\n- cut the preamble .* \(learned 2026-12-14\)/);
		const again = mergeSpaceRules(
			first.content,
			{ project: ["tests run with node --test"], person: [] },
			date,
		);
		assert.equal(again.added, 0);
		assert.equal(again.content, first.content, "dedupe keeps the file byte-identical");
	});

	test("the ninth bullet drops the oldest one by date", () => {
		let content = "# template\n";
		for (let day = 1; day <= 8; day++) {
			const dateStr = `2026-12-0${day}`;
			const merged = mergeSpaceRules(content, { project: [`fact ${day}`], person: [] }, dateStr);
			content = merged.content;
		}
		const ninth = mergeSpaceRules(content, { project: ["fact 9"], person: [] }, "2026-12-09");
		assert.equal(ninth.added, 1);
		assert.equal(ninth.dropped, 1);
		assert.ok(!ninth.content.includes("fact 1"),
			"the oldest bullet is the one dropped");
		assert.ok(ninth.content.includes("fact 2"));
		assert.ok(ninth.content.includes("fact 9"));
		const count = ninth.content.split("\n").filter((line) => line.startsWith("- ")).length;
		assert.equal(count, 8, "each section stays capped at 8 bullets");
	});

	test("the two sections together stay within 1600 bytes, dropping the oldest bullets", () => {
		const long = (tag: string) => `${tag} ${"x".repeat(170)}`;
		let content = "# template\n";
		for (let day = 1; day <= 8; day++) {
			const merged = mergeSpaceRules(
				content,
				{ project: [long(`proj-old-${day}`)], person: [long(`person-old-${day}`)] },
				`2026-11-${String(day).padStart(2, "0")}`,
			);
			content = merged.content;
		}
		const added = mergeSpaceRules(
			content,
			{ project: [long("newest fact")], person: [long("newest reaction")] },
			"2026-12-01",
		);
		assert.ok(Buffer.byteLength(added.content.slice(content.length - 9)) > 0);
		assert.ok(added.dropped > 0, "the combined byte cap dropped old bullets");
		assert.ok(added.content.includes("newest fact"), "the newest bullet survives");
		assert.ok(added.content.includes("newest reaction"));
		assert.ok(!added.content.includes("proj-old-1"), "the oldest bullet is gone");
		const sections = added.content.slice(added.content.indexOf("## How this project works"));
		assert.ok(Buffer.byteLength(sections, "utf8") <= 1600, `sections are ${Buffer.byteLength(sections)} bytes`);
	});

	test("a third heading or a 300-char bullet is refused whole and the file is unchanged", async () => {
		const bad = "## How this project works\n\n- ok\n\n## Something else\n\n- nope\n";
		assert.equal(parseSpaceProposal(bad).ok, false);
		const long = `## How this project works\n\n- ${"x".repeat(300)}\n`;
		const parsed = parseSpaceProposal(long);
		assert.equal(parsed.ok, false);
		if (!parsed.ok) assert.match(parsed.why, /300 chars/);
		assert.equal(parseSpaceProposal("## How this project works\n\n- ok").ok, true);
		assert.ok(MAX_SNIPPET_CHARS === 200);
	});
});

describe("wiring the space learner", () => {
	test("1. a compaction with no failures and a new person message starts a space learner", async () => {
		await clearStamp();
		const started = setup({
			transcriptText: transcript([{ role: "user", text: "hello", at: NOW - 1000 }]),
		});
		const before = (await readRuns()).length;
		await started.emit("session_compact", { reason: "threshold" }, started.ctx);
		await waitFor(() => started.started.length === 1, 2000);
		const entry = started.started[0];
		assert.match(entry.env.PI_SELF_LEARN_SLUG ?? "", /^learn-\d{2}-\d{2}-s$/);
		assert.equal(entry.launcher.cwd, project);
		assert.ok(entry.launcher.argv.includes("--sandbox"), "the space learner is sandboxed");
		const row = await waitRow((r) => r.kind === "spawned" && r.learner === "space", before);
		assert.equal(row.space, "proj");
	});

	test("2. the same space within 12 h is skipped with the named reason and a row says so", async () => {
		await writeFile(
			spaceLearnStampPath("proj"),
			`${JSON.stringify({ lastRun: new Date(NOW - HOUR).toISOString() })}\n`,
			"utf8",
		);
		const started = setup({
			transcriptText: transcript([{ role: "user", text: "hello again", at: NOW - 1000 }]),
		});
		const before = (await readRuns()).length;
		await started.emit("session_compact", { reason: "threshold" }, started.ctx);
		assert.equal(started.started.length, 0);
		const row = await waitRow((r) => r.kind === "space-learner-skipped" && r.space === "proj", before);
		assert.match(row.reason, /at most once per 12 h/);
	});

	test("3. no new person message since the stamp is skipped and the reason names it", async () => {
		await writeFile(
			spaceLearnStampPath("proj"),
			`${JSON.stringify({ lastRun: new Date(NOW - 13 * HOUR).toISOString() })}\n`,
			"utf8",
		);
		const started = setup({
			transcriptText: transcript([{ role: "user", text: "old message", at: NOW - 14 * HOUR }]),
		});
		const before = (await readRuns()).length;
		await started.emit("session_compact", { reason: "threshold" }, started.ctx);
		assert.equal(started.started.length, 0);
		const row = await waitRow((r) => r.kind === "space-learner-skipped" && r.space === "proj", before);
		assert.match(row.reason, /no new person message/);
	});

	test("4. a valid proposal is merged on the host, template untouched, logged", async () => {
		await clearStamp();
		const rules = join(scratch, "state", "spaces", "proj", "space-rules.md");
		const template = "# This space is proj\n\n- template line\n";
		await writeFile(rules, template, "utf8");
		const started = setup({
			transcriptText: transcript([{ role: "user", text: "run the tests", at: NOW - 1000 }]),
			proposal: "## How this project works\n\n- tests are node --test\n\n## How this person reacts\n\n- no preamble (quote: \"no preamble\") → be terse\n",
			now: NOW,
		});
		const before = (await readRuns()).length;
		await started.emit("session_compact", { reason: "threshold" }, started.ctx);
		await waitFor(() => started.started.length === 1, 2000);
		const row = await waitRow((r) => r.kind === "space-learner-outcome" && r.space === "proj", before);
		assert.equal(row.outcome, "applied");
		const file = await readFile(rules, "utf8");
		assert.ok(file.startsWith(template), "template bytes above the headings are byte-identical");
		assert.match(file, /## How this project works\n\n- tests are node --test \(learned \d{4}-\d{2}-\d{2}\)/);
		assert.match(file, /## How this person reacts\n\n- no preamble/);
	});

	test("5. a third-heading proposal is refused whole, file unchanged, logged", async () => {
		await clearStamp();
		const rules = join(scratch, "state", "spaces", "proj", "space-rules.md");
		const template = "# This space is proj\n";
		await writeFile(rules, template, "utf8");
		const started = setup({
			transcriptText: transcript([{ role: "user", text: "hi", at: NOW - 1000 }]),
			proposal: "## How this project works\n\n- ok\n\n## How this person reacts\n\n- ok\n\n## Third\n\n- no\n",
		});
		const before = (await readRuns()).length;
		await started.emit("session_compact", { reason: "threshold" }, started.ctx);
		await waitFor(() => started.started.length === 1, 2000);
		const row = await waitRow((r) => r.kind === "space-learner-refused", before);
		assert.match(row.reason, /heading not allowed/);
		assert.equal(await readFile(rules, "utf8"), template);
	});

	test("6. nothing new leaves the file untouched and logs the outcome", async () => {
		await clearStamp();
		const rules = join(scratch, "state", "spaces", "proj", "space-rules.md");
		const template = "# This space is proj\n";
		await writeFile(rules, template, "utf8");
		const started = setup({
			transcriptText: transcript([{ role: "user", text: "hi", at: NOW - 1000 }]),
			proposal: "nothing new\n",
		});
		const before = (await readRuns()).length;
		await started.emit("session_compact", { reason: "threshold" }, started.ctx);
		await waitFor(() => started.started.length === 1, 2000);
		const row = await waitRow((r) => r.kind === "space-learner-outcome" && r.space === "proj", before);
		assert.equal(row.outcome, "nothing");
		assert.equal(await readFile(rules, "utf8"), template);
	});

	test("6b. a project space rooted at $HOME is skipped with the sandbox refusal, never spawned to die", async () => {
		const { homedir } = await import("node:os");
		const homeSlug = `home-${process.pid}`;
		await mkdir(join(scratch, "state", "spaces", homeSlug), { recursive: true });
		await writeFile(
			join(scratch, "state", "spaces", homeSlug, "space.json"),
			JSON.stringify({ name: homeSlug, project: homedir(), kind: "project" }),
			"utf8",
		);
		await clearStamp(homeSlug);
		const started = setup({
			cwd: homedir(),
			transcriptText: transcript([{ role: "user", text: "hello", at: NOW - 1000 }]),
		});
		const before = (await readRuns()).length;
		await started.emit("session_compact", { reason: "threshold" }, started.ctx);
		const row = await waitRow((r) => r.kind === "space-learner-skipped" && r.space === homeSlug, before);
		assert.match(row.reason, /refuses to bind .* read-write/);
		assert.equal(started.started.length, 0, "no spawn, so no spawn-failed row the gate reads as a death");
		const fatal = (await readRuns()).slice(before).filter((r) => r.kind === "spawn-failed");
		assert.deepEqual(fatal, []);
		await rm(join(scratch, "state", "spaces", homeSlug), { recursive: true, force: true });
	});

	test("7. the harness learner (-h) still starts on a failure signal as before", async () => {
		await clearStamp();
		const started = setup({ transcriptText: null, now: NOW + 20 * 60 * 1000 });
		await started.emit("tool_result", boom, started.ctx);
		await started.emit("tool_result", boom, started.ctx);
		await started.emit("session_compact", { reason: "threshold" }, started.ctx);
		await waitFor(() => started.started.length === 1, 2000);
		const entry = started.started[0];
		assert.match(entry.env.PI_SELF_LEARN_SLUG ?? "", /^learn-\d{2}-\d{2}-h$/);
		assert.ok(!entry.launcher.argv.includes("--sandbox"), "the harness learner stays bare");
	});

	test("applySpaceProposal returns nothing/refused/missing without touching the file", async () => {
		const dir = await mkdtemp(join(tmpdir(), "space-apply-"));
		const proposal = join(dir, "p.md");
		const missing = await applySpaceProposal({ proposal, slug: "s", now: NOW, root: dir });
		assert.equal(missing.outcome, "refused");
		await writeFile(proposal, "nothing new\n", "utf8");
		assert.equal((await applySpaceProposal({ proposal, slug: "s", now: NOW, root: dir })).outcome, "nothing");
		assert.equal(existsSync(join(dir, "s", "space-rules.md")), false);
		await rm(dir, { recursive: true, force: true });
	});
});

describe("automatic self-learn is off by default (selflearn-off)", () => {
	/** Run with the automatic opt-in removed: the state every real session starts in. */
	async function autoOff<T>(fn: () => Promise<T>): Promise<T> {
		const before = process.env.PI_SELF_LEARN_AUTO;
		delete process.env.PI_SELF_LEARN_AUTO;
		try {
			return await fn();
		} finally {
			if (before === undefined) delete process.env.PI_SELF_LEARN_AUTO;
			else process.env.PI_SELF_LEARN_AUTO = before;
		}
	}

	const queueDir = (): string => join(scratch, "proposals", "queue");
	const requestFile = (slug: string): string => join(queueDir(), `${slug}.spawn.json`);

	async function writeRequest(slug: string, trigger: "compact" | "manual"): Promise<void> {
		await mkdir(queueDir(), { recursive: true });
		await writeFile(
			requestFile(slug),
			JSON.stringify({
				slug,
				trigger,
				queue: join(queueDir(), `${slug}.md`),
				proposal: join(scratch, "proposals", `${slug}.md`),
				reason: "two identical failures",
				evidence: "# evidence\n\nnothing to read yet\n",
				ts: new Date(NOW).toISOString(),
				judged: [],
				cwd: project,
				purpose: "harness",
			}),
			"utf8",
		);
	}

	test("the switch is off unless the env says 1, and nothing a space records flips it", () => {
		assert.equal(autoLearnEnabled({}), false);
		assert.equal(autoLearnEnabled({ PI_SELF_LEARN_AUTO: "" }), false);
		assert.equal(autoLearnEnabled({ PI_SELF_LEARN_AUTO: "yes" }), false);
		assert.equal(autoLearnEnabled({ PI_SELF_LEARN_AUTO: "1" }), true);
	});

	test("a compaction starts zero learners and writes the reason to the run log", async () => {
		await clearStamp();
		await rm(proposalStampPath("proj"), { force: true });
		await autoOff(async () => {
			const started = setup({ transcriptText: transcript([{ role: "user", text: "hello", at: NOW - 1000 }]) });
			const before = (await readRuns()).length;
			await started.emit("session_compact", { reason: "threshold" }, started.ctx);
			const row = await waitRow((r) => r.kind === "spawn-skipped" && /automatic self-learn is off/.test(r.reason ?? ""), before);
			assert.equal(row.space, "proj");
			assert.equal(started.started.length, 0, "a compaction starts no learner of any kind");
		});
	});

	test("a compaction committed on a running session's branch starts zero learners", async () => {
		await autoOff(async () => {
			const started = setup({ transcriptText: transcript([{ role: "user", text: "hello", at: NOW - 1000 }]) });
			const branch: any[] = [{ type: "message", id: "m1", message: { role: "user", content: "hi" } }];
			started.ctx.sessionManager = { getBranch: () => branch };
			await started.emit("session_start", { reason: "startup" }, started.ctx);
			await started.emit("tool_result", boom, started.ctx);
			await started.emit("tool_result", boom, started.ctx);
			await started.emit("tool_result", boom, started.ctx);
			branch.push({ type: "compaction", id: "c-off-1", summary: "s", firstKeptEntryId: "m1", tokensBefore: 120_000 });
			await started.emit("turn_start", { type: "turn_start" }, started.ctx);
			await started.emit("before_agent_start", { type: "before_agent_start" }, started.ctx);
			await new Promise((resolve) => setTimeout(resolve, 80));
			assert.equal(started.started.length, 0, "a running session's boundary compaction starts nothing");
		});
	});

	test("a restart drops a queued automatic start, and still launches a manual one", async () => {
		await autoOff(async () => {
			await writeRequest("learn-09-01", "compact");
			const compact = setup({ transcriptText: null });
			const before = (await readRuns()).length;
			await compact.emit("session_start", { reason: "startup" }, compact.ctx);
			const row = await waitRow((r) => r.kind === "spawn-skipped" && r.slug === "learn-09-01", before);
			assert.match(row.reason, /automatic self-learn is off/);
			assert.equal(compact.started.length, 0, "a restart never resumes an automatic start");
			assert.equal(existsSync(requestFile("learn-09-01")), false, "the request is dropped, not left to retry");

			await writeRequest("learn-09-02", "manual");
			const manual = setup({ transcriptText: null });
			await manual.emit("session_start", { reason: "startup" }, manual.ctx);
			await waitFor(() => manual.started.length === 1, 2000);
			assert.equal(manual.started[0].env.PI_SELF_LEARN_SLUG, "learn-09-02", "a person's own /learn still launches");
			assert.equal(existsSync(requestFile("learn-09-02")), false);
		});
	});

	test("manual /learn still starts a learner with automatic starts off", async () => {
		await clearStamp();
		await autoOff(async () => {
			const started = setup({ transcriptText: transcript([{ role: "user", text: "hello", at: NOW - 1000 }]) });
			const decision = await started.api.learn("manual", started.ctx);
			assert.equal(decision.spawn, true, "the manual path is not gated by the automatic switch");
			await waitFor(() => started.started.length >= 1, 2000);
		});
	});

	test("three of the same error surface one local proposal a day and never start a learner", async () => {
		await clearStamp();
		await rm(proposalStampPath("proj"), { force: true });
		await autoOff(async () => {
			const started = setup({ transcriptText: null });
			const before = (await readRuns()).length;
			await started.emit("tool_result", boom, started.ctx);
			await started.emit("tool_result", boom, started.ctx);
			await started.emit("tool_result", boom, started.ctx);
			await started.emit("session_compact", { reason: "threshold" }, started.ctx);
			const row = await waitRow((r) => r.kind === "start-proposal", before);
			assert.match(row.reason, /failed 3× the same way/);
			assert.equal(started.started.length, 0, "a proposal is not a start");
			assert.ok(
				started.notices.some((notice: any) => /No learner was started/.test(notice.message) && /\/learn/.test(notice.message)),
				"the person sees the local proposal and the one command that starts a learner",
			);
			assert.equal(await readProposalStamp("proj"), NOW, "the day is stamped on the space");

			await started.emit("session_compact", { reason: "threshold" }, started.ctx);
			const later = await waitRow(
				(r) => r.kind === "spawn-skipped" && /no proposal: .*at most one per day/.test(r.reason ?? ""),
				before,
			);
			assert.match(later.reason, /at most one per day/);
			assert.equal((await readRuns()).slice(before).filter((r) => r.kind === "start-proposal").length, 1, "one proposal a day");
		});
	});

	test("startProposal needs three repeats, and skips a lesson or an open PR that already covers it", () => {
		const failure = (count: number) => ({ bash: { count, tool: "bash", sample: "command not found: zizmor" } });
		const base = { lastProposalAt: null, now: NOW, space: "proj", lessons: [] as string[], openPrs: [] as string[] };
		const repeated = repeatedErrors(new Map(Object.entries(failure(3))));
		assert.equal(repeated.length, 1);
		assert.equal(repeatedErrors(new Map(Object.entries(failure(2)))).length, 0, "two repeats is below the threshold");

		const signature = repeated[0][0];
		const shown = startProposal({ ...base, repeated });
		assert.equal(shown.surface, true, "three repeats surface a proposal");

		const lesson = startProposal({ ...base, repeated, lessons: [`- bash fails: ${signature}`] });
		assert.equal(lesson.surface, false, "a signature already learned is not proposed again");
		const pr = startProposal({ ...base, repeated, openPrs: [`Fix the gate ${signature}`] });
		assert.equal(pr.surface, false, "a signature an open PR covers is not proposed again");
		const today = startProposal({ ...base, repeated, lastProposalAt: NOW - HOUR });
		assert.equal(today.surface, false, "a second proposal inside a day is refused");
		const tomorrow = startProposal({ ...base, repeated, lastProposalAt: NOW - 25 * HOUR });
		assert.equal(tomorrow.surface, true, "the next day may propose again");
		assert.equal(startProposal({ ...base, repeated: [] }).surface, false, "nothing repeated, nothing to propose");
	});

	test("no candidate left after lessons and open PRs: the reason names all three rules", () => {
		const failure = { bash: { count: 5, tool: "bash", sample: "command not found: zizmor" } };
		const repeated = repeatedErrors(new Map(Object.entries(failure)));
		for (const excluded of [
			{ lessons: [`- bash: ${repeated[0][0]}`] },
			{ openPrs: [`closes ${repeated[0][0]}`] },
		]) {
			const result = startProposal({ repeated, lessons: [], openPrs: [], lastProposalAt: null, now: NOW, space: "proj", ...excluded });
			assert.equal(result.surface, false);
			assert.equal(
				result.reason,
				"no concrete error repeated 3× that is not already a lesson or an open PR",
				"the reason says the threshold and both exclusions",
			);
		}
	});

	test("openPrTexts joins each open pull's title and body, and reads a broken gh as none", async () => {
		const binDir = await mkdtemp(join(tmpdir(), "fake-gh-"));
		const shim = async (name: string, body: string): Promise<string> => {
			const path = join(binDir, name);
			await writeFile(path, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
			return path;
		};
		try {
			const ok = await shim("gh-ok", `printf '%s' '[{"number":7,"title":"fix the gate","body":"closes abc123"},{"number":8,"title":"docs","body":""}]'`);
			assert.deepEqual(await openPrTexts(scratch, ok), ["fix the gate\ncloses abc123", "docs\n"]);
			const broken = await shim("gh-broken", `printf '%s' 'not json'`);
			assert.deepEqual(await openPrTexts(scratch, broken), []);
			const red = await shim("gh-red", `exit 1`);
			assert.deepEqual(await openPrTexts(scratch, red), []);
		} finally {
			await rm(binDir, { recursive: true, force: true });
		}
	});

	test("learn(\"compact\") returns spawn false with the off reason, and records no space when none owns the cwd", async () => {
		await autoOff(async () => {
			const started = setup({ transcriptText: transcript([{ role: "user", text: "hello", at: NOW - 1000 }]) });
			const decision = await started.api.learn("compact", started.ctx);
			assert.equal(decision.spawn, false, "the compaction path never spawns");
			assert.match(decision.reason, /automatic self-learn is off — only \/learn starts a learner/);
			assert.equal(started.started.length, 0);

			const outside = setup({ transcriptText: null, cwd: join(scratch, "no-space") });
			const before = (await readRuns()).length;
			const none = await outside.api.learn("compact", outside.ctx);
			assert.equal(none.spawn, false, "no space owns the cwd and automatic is off: still no throw, still no start");
			const row = await waitRow((r) => r.kind === "spawn-skipped" && r.space === null, before);
			assert.match(row.reason, /automatic self-learn is off/);
			assert.equal(outside.started.length, 0);
		});
	});

	test("the proposal stamp file round-trips and reads a broken file as null", async () => {
		const dir = await mkdtemp(join(tmpdir(), "proposal-stamp-"));
		try {
			assert.equal(await readProposalStamp("s", dir), null, "no stamp is null");
			await writeProposalStamp("s", NOW, dir);
			assert.equal(await readProposalStamp("s", dir), NOW);
			await writeFile(proposalStampPath("s", dir), "not a number", "utf8");
			assert.equal(await readProposalStamp("s", dir), null);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("mutation killers on the default-off path", () => {
	const fail = (count: number, tool = "bash", sample = "command not found: zizmor") => ({ count, tool, sample });

	async function withPath<T>(dir: string, fn: () => Promise<T>): Promise<T> {
		const old = process.env.PATH;
		process.env.PATH = `${dir}:${old ?? ""}`;
		try {
			return await fn();
		} finally {
			if (old === undefined) delete process.env.PATH;
			else process.env.PATH = old;
		}
	}

	async function autoOffNow<T>(fn: () => Promise<T>): Promise<T> {
		const before = process.env.PI_SELF_LEARN_AUTO;
		delete process.env.PI_SELF_LEARN_AUTO;
		try {
			return await fn();
		} finally {
			if (before === undefined) delete process.env.PI_SELF_LEARN_AUTO;
			else process.env.PI_SELF_LEARN_AUTO = before;
		}
	}

	test("repeatedErrors keeps only 3+ and puts the worst first", () => {
		const map = new Map<string, any>([
			["aaa", fail(3)],
			["bbb", fail(5)],
			["ccc", fail(2)],
		]);
		assert.deepEqual(
			repeatedErrors(map).map(([sig, f]: [string, any]) => [sig, f.count]),
			[
				["bbb", 5],
				["aaa", 3],
			],
		);
	});

	test("startProposal: day window boundary, future stamp, low clock, exact text", () => {
		const repeated = [["sigA", fail(3)]] as [string, any][];
		const base = {
			repeated,
			lessons: [] as string[],
			openPrs: [] as string[],
			space: "proj",
			now: NOW,
			lastProposalAt: null as number | null,
		};
		assert.equal(startProposal({ ...base, lastProposalAt: NOW - PROPOSAL_GAP_MS }).surface, true, "exactly a day ago is free again");
		const inside = startProposal({ ...base, lastProposalAt: NOW - PROPOSAL_GAP_MS + 1 });
		assert.equal(inside.surface, false);
		assert.match(inside.reason, /^a start proposal for proj was already shown 24 h ago — at most one per day$/);
		const three = startProposal({ ...base, lastProposalAt: NOW - 3 * 3_600_000 });
		assert.equal(three.surface, false);
		assert.match(three.reason, /already shown 3 h ago/);
		assert.equal(startProposal({ ...base, lastProposalAt: NOW + 60_000 }).surface, true, "a stamp ahead of the clock does not block");
		assert.equal(startProposal({ ...base, now: 1000, lastProposalAt: null }).surface, true, "no stamp never blocks, whatever the clock");
		const shown = startProposal(base);
		assert.equal(shown.surface, true);
		if (shown.surface) {
			assert.equal(shown.signature, "sigA");
			assert.equal(shown.count, 3);
			assert.equal(shown.reason, "bash failed 3× the same way (sigA)");
			assert.equal(
				shown.text,
				"bash failed 3× the same way in space proj: command not found: zizmor. No learner was started. Run `/learn` to start one.",
			);
		}
	});

	test("proposal stamp writes plain digits and reads whitespace around the number", async () => {
		const dir = await mkdtemp(join(tmpdir(), "proposal-stamp2-"));
		try {
			assert.equal(proposalStampPath("s", dir), join(dir, "s", "learn-proposal.stamp"));
			await writeProposalStamp("s", NOW, dir);
			assert.equal(await readFile(proposalStampPath("s", dir), "utf8"), `${NOW}\n`);
			await writeFile(proposalStampPath("s", dir), `  ${NOW} \n`, "utf8");
			assert.equal(await readProposalStamp("s", dir), NOW, "whitespace around the number is fine");
			await writeFile(proposalStampPath("s", dir), "   \n", "utf8");
			assert.equal(await readProposalStamp("s", dir), null, "a blank stamp file is no stamp, not zero");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("openPrTexts hands gh the exact argv, joins title and body, and treats a red gh with JSON as none", async () => {
		const binDir = await mkdtemp(join(tmpdir(), "fake-gh2-"));
		const defaultBin = await mkdtemp(join(tmpdir(), "fake-gh-default-"));
		try {
			const ok = join(binDir, "gh");
			await writeFile(
				ok,
				`#!/usr/bin/env bash\n[ "$*" = "pr list --state open --limit 30 --json number,title,body" ] || exit 3\nprintf '%s' '[{"number":7,"title":"fix the gate","body":"closes abc123"},{"number":8}]'\n`,
				{ mode: 0o755 },
			);
			assert.deepEqual(await openPrTexts(scratch, ok), ["fix the gate\ncloses abc123", "\n"], "a missing title/body is empty, not invented");
			const defaultGh = join(defaultBin, "gh");
			await writeFile(
				defaultGh,
				`#!/usr/bin/env bash\n[ "$*" = "pr list --state open --limit 30 --json number,title,body" ] || exit 3\n[ "$PWD" = ${JSON.stringify(defaultRepo)} ] || exit 4\nprintf '%s' '[{"number":7,"title":"fix the gate","body":"closes abc123"},{"number":8}]'\n`,
				{ mode: 0o755 },
			);
			await withPath(defaultBin, async () => {
				assert.deepEqual(await openPrTexts(), ["fix the gate\ncloses abc123", "\n"], "the defaults are gh and the repo");
			});
			const red = join(binDir, "gh-red");
			await writeFile(red, `#!/usr/bin/env bash\nprintf '%s' '[{"title":"t","body":"b"}]'\nexit 1\n`, { mode: 0o755 });
			assert.deepEqual(await openPrTexts(scratch, red), [], "a non-zero exit is none, even with JSON on stdout");
		} finally {
			await rm(binDir, { recursive: true, force: true });
			await rm(defaultBin, { recursive: true, force: true });
		}
	});

	test("readSpaceLessons reads both files, trims, drops blanks, and a missing file adds nothing", async () => {
		const dir = await mkdtemp(join(tmpdir(), "lessons-"));
		const proj = join(dir, "proj");
		const root = join(dir, "spaces");
		try {
			await mkdir(join(root, "s"), { recursive: true });
			await mkdir(proj, { recursive: true });
			await writeFile(join(root, "s", "space-rules.md"), "  - rule one  \n\n- rule two\n", "utf8");
			await writeFile(join(proj, "AGENTS.md"), "- agent rule\n", "utf8");
			assert.deepEqual(await readSpaceLessons("s", proj, root), ["- rule one", "- rule two", "- agent rule"]);
			await rm(join(proj, "AGENTS.md"), { force: true });
			assert.deepEqual(await readSpaceLessons("s", proj, root), ["- rule one", "- rule two"], "a missing AGENTS.md adds nothing");
			await rm(join(root, "s", "space-rules.md"), { force: true });
			assert.deepEqual(await readSpaceLessons("s", proj, root), [], "neither file: no lesson");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("learn(compact) off: a surfaced proposal names itself exactly, with an info notice and its stamp", async () => {
		await clearStamp();
		await rm(proposalStampPath("proj"), { force: true });
		await autoOffNow(async () => {
			const started = setup({ transcriptText: null });
			for (let i = 0; i < 3; i++) await started.emit("tool_result", boom, started.ctx);
			const before = (await readRuns()).length;
			const decision = await started.api.learn("compact", started.ctx);
			assert.equal(decision.spawn, false);
			const rows = (await readRuns()).slice(before);
			const proposal = rows.find((r) => r.kind === "start-proposal");
			assert.ok(proposal, "a start-proposal row");
			assert.equal(proposal.space, "proj");
			assert.equal(proposal.stderr, "", "no stderr on a proposal that surfaced");
			assert.equal(proposal.reason, `bash failed 3× the same way (${proposal.signature})`);
			assert.equal(
				decision.reason,
				`automatic self-learn is off — only /learn starts a learner; local proposal shown: bash failed 3× the same way (${proposal.signature})`,
			);
			const notice = started.notices.find((n: any) => /No learner was started/.test(n.message));
			assert.ok(notice, "the person was told");
			assert.equal(notice.level, "info");
			const skipped = rows.find((r) => r.kind === "spawn-skipped");
			assert.equal(skipped.reason, decision.reason, "the run log and the decision say the same thing");
			assert.equal(await readProposalStamp("proj"), NOW, "the day is stamped");
		});
	});

	test("learn(compact) off: fewer than three repeats keeps the plain off reason", async () => {
		await rm(proposalStampPath("proj"), { force: true });
		await autoOffNow(async () => {
			const started = setup({ transcriptText: null });
			await started.emit("tool_result", boom, started.ctx);
			await started.emit("tool_result", boom, started.ctx);
			const decision = await started.api.learn("compact", started.ctx);
			assert.equal(decision.reason, "automatic self-learn is off — only /learn starts a learner");
		});
	});

	test("learn(compact) off: a blocked proposal names why, and a cwd no space owns writes no proposal", async () => {
		await autoOffNow(async () => {
			await writeProposalStamp("proj", NOW);
			const blocked = setup({ transcriptText: null });
			for (let i = 0; i < 3; i++) await blocked.emit("tool_result", boom, blocked.ctx);
			const decision = await blocked.api.learn("compact", blocked.ctx);
			assert.match(
				decision.reason,
				/^automatic self-learn is off — only \/learn starts a learner; no proposal: a start proposal for proj was already shown 0 h ago/,
			);
			await rm(proposalStampPath("proj"), { force: true });

			const outside = setup({ transcriptText: null, cwd: join(scratch, "no-space") });
			for (let i = 0; i < 3; i++) await outside.emit("tool_result", boom, outside.ctx);
			const none = await outside.api.learn("compact", outside.ctx);
			assert.equal(none.reason, "automatic self-learn is off — only /learn starts a learner", "no space learner: no proposal");
			const row = (await readRuns()).filter((r) => r.kind === "spawn-skipped").at(-1);
			assert.equal(row?.space, null);
		});
	});

	test("learn(compact) off: padded cwd trims, a whitespace cwd falls back to process.cwd(), a non-string or absent ctx does not throw", async () => {
		await autoOffNow(async () => {
			const spaceDir = join(scratch, "state", "spaces", "cwdspace");
			await mkdir(spaceDir, { recursive: true });
			await writeFile(
				join(spaceDir, "space.json"),
				JSON.stringify({ name: "cwdspace", project: process.cwd(), kind: "project" }),
				"utf8",
			);
			try {
				const padded = setup({ transcriptText: null, cwd: `  ${project}  ` });
				const beforePadded = (await readRuns()).length;
				await padded.api.learn("compact", padded.ctx);
				const rowPadded = await waitRow((r) => r.kind === "spawn-skipped" && r.space === "proj", beforePadded);
				assert.equal(rowPadded.space, "proj", "a padded cwd still resolves its space");

				const blank = setup({ transcriptText: null, cwd: "   " });
				const beforeBlank = (await readRuns()).length;
				await blank.api.learn("compact", blank.ctx);
				const rowBlank = await waitRow((r) => r.kind === "spawn-skipped" && r.space === "cwdspace", beforeBlank);
				assert.equal(rowBlank.space, "cwdspace", "a whitespace-only cwd falls back to process.cwd()");

				const odd = setup({ transcriptText: null, cwd: 123 as any });
				const decisionOdd = await odd.api.learn("compact", odd.ctx);
				assert.equal(decisionOdd.spawn, false, "a non-string cwd is not an error");

				const noCtx = setup({ transcriptText: null });
				const decisionNoCtx = await noCtx.api.learn("compact", undefined);
				assert.equal(decisionNoCtx.spawn, false, "no ctx at all is not an error");
			} finally {
				await rm(spaceDir, { recursive: true, force: true });
			}
		});
	});

	test("a lessons or openPrs dep that throws is no exclusion: the proposal still surfaces", async () => {
		await clearStamp();
		await rm(proposalStampPath("proj"), { force: true });
		await autoOffNow(async () => {
			const started = setup({
				transcriptText: null,
				deps: {
					lessons: async () => {
						throw new Error("rules unreadable");
					},
					openPrs: async () => {
						throw new Error("gh down");
					},
				},
			});
			for (let i = 0; i < 3; i++) await started.emit("tool_result", boom, started.ctx);
			const decision = await started.api.learn("compact", started.ctx);
			assert.match(decision.reason, /local proposal shown: bash failed 3× the same way/);
			assert.equal(started.started.length, 0, "a failed read is no reason to start anything");
		});
	});

	test("the default lessons and openPrs deps are used when a case does not inject them", async () => {
		await clearStamp();
		await rm(proposalStampPath("proj"), { force: true });
		await autoOffNow(async () => {
			const rulesPath = join(scratch, "state", "spaces", "proj", "space-rules.md");
			const started = setup({ transcriptText: null, deps: { lessons: undefined, openPrs: async () => [] } });
			for (let i = 0; i < 3; i++) await started.emit("tool_result", boom, started.ctx);
			const before = (await readRuns()).length;
			const trial = await started.api.learn("compact", started.ctx);
			assert.match(trial.reason, /local proposal shown/);
			const signature = (await readRuns()).slice(before).find((r) => r.kind === "start-proposal")?.signature;
			assert.match(signature ?? "", /^[0-9a-f]+$/);
			await writeFile(rulesPath, `- bash: ${signature}\n`, "utf8");
			await rm(proposalStampPath("proj"), { force: true });
			const learned = await started.api.learn("compact", started.ctx);
			assert.match(learned.reason, /no proposal: no concrete error repeated 3× that is not already a lesson or an open PR/);
			await rm(rulesPath, { force: true });

			const binDir = await mkdtemp(join(tmpdir(), "fake-gh3-"));
			const shim = join(binDir, "gh");
			await writeFile(shim, `#!/usr/bin/env bash\nprintf '%s' '[{"title":"fix ${signature}","body":""}]'\n`, {
				mode: 0o755,
			});
			try {
				await rm(proposalStampPath("proj"), { force: true });
				const withPr = setup({ transcriptText: null, deps: { lessons: async () => [], openPrs: undefined } });
				for (let i = 0; i < 3; i++) await withPr.emit("tool_result", boom, withPr.ctx);
				await withPath(binDir, async () => {
					const decision = await withPr.api.learn("compact", withPr.ctx);
					assert.match(decision.reason, /no proposal: no concrete error repeated 3× that is not already a lesson or an open PR/);
				});
			} finally {
				await rm(binDir, { recursive: true, force: true });
			}
		});
	});
});
