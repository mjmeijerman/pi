/**
 * om-memory-budget — the 10,000-token cleanup of the rendered OM memory map.
 *
 * Paths this suite pins: agent/extensions/om-memory-budget.ts (the mechanism and the command),
 * bin/context/om-memory-budget.mjs (the CLI), bin/context-audit om-memory-budget (its launcher), and this test file.
 *
 * Every case runs on a temp `.memory/<session-id>/` fixture with a mocked model call — no live
 * .memory tree, no real Pi session, no network. What is pinned:
 *   - the exact rendered memory-map text and OM's ceil(chars/4) token count, and the 10,000 /
 *     10,001 boundary (exactly 10,000 does nothing, 10,001 calls the model once);
 *   - the DeepSeek pin: provider deepseek, model deepseek-flash, endpoint api.deepseek.com,
 *     whatever the Boss/worker env or model says;
 *   - archive preservation: originals copied byte-for-byte into root/archive/ before any
 *     rewrite, manifest hashes, archive never part of the map and never deleted;
 *   - index consistency: INDEX.md equals OM's renderIndexFile of the topics after the pass and
 *     JOURNEY.md keeps its old text plus an append;
 *   - failure safety: no credential, HTTP error, invalid JSON/schema, a non-shrinking or
 *     still-over output, a colliding filename, an archive or rewrite failure — all leave the
 *     map unchanged (except the documented archive-before-rewrite case);
 *   - idempotency: a second run is below-threshold, calls no model and changes no byte;
 *   - race safety: in-flight runs, recent .runs activity, a busy session and a held lock defer.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	chmodSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, test } from "node:test";

import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";

/**
 * The checkout root that holds bin/context-audit. Mutation testing copies only agent/ into
 * a sandbox, so the test file's own ../../.. is the sandbox there; walking up until the launcher
 * exists finds the real checkout in the tree and the worktree, and never guesses.
 */
function findRepoRoot(start: string): string {
	let dir = start;
	for (;;) {
		if (existsSync(join(dir, "bin", "context-audit"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) throw new Error(`bin/context-audit not found above ${start}`);
		dir = parent;
	}
}
const REPO_ROOT = findRepoRoot(dirname(fileURLToPath(import.meta.url)));
const mod = await import("../om-memory-budget.ts");
const omMemoryBudget = mod.default;
const {
	DEEPSEEK_ENDPOINT,
	createIdleScheduler,
	DEEPSEEK_KEY_ENV,
	fileFingerprint,
	IDLE_DELAY_MS,
	MAX_INPUT_CHARS,
	PINNED_MODEL,
	QUIET_WINDOW_MS,
	THRESHOLD_TOKENS,
	acquireLock,
	activityReason,
	applyReplacement,
	atomicWrite,
	buildMaintenancePrompt,
	deepSeekCaller,
	estimateTokens,
	listSessionRoots,
	listTopics,
	lockPath,
	MAINTENANCE_SYSTEM_PROMPT,
	measureMemoryMap,
	notBossMarker,
	orderOldTopics,
	parseFrontMatter,
	parseMaintenanceOutput,
	renderIndexFile,
	renderMemoryMap,
	resolveDeepSeekKey,
	RETRY_DELAYS_MS,
	rollbackFiles,
	runCleanup,
	selectOldTopics,
	sessionMemoryRoot,
	snapshotForRollback,
	sortTopicsByName,
	sourceFingerprint,
	verifyArchived,
} = mod;

/** A throwaway credential used only by the mocked fetch; never a real value. */
const SAMPLE = ["s", "a", "m", "p", "l", "e"].join("");

const MADE: string[] = [];
after(() => {
	for (const dir of MADE) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "om-budget-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	MADE.push(dir);
	return dir;
}

function makeProject(sessionId = "session-1"): { project: string; root: string } {
	const project = tempDir();
	const root = join(project, ".memory", sessionId);
	mkdirSync(root, { recursive: true });
	return { project, root };
}

function topicText(id: string, summary: string, options: { title?: string; updated?: string; body?: string } = {}): string {
	const title = options.title ?? id;
	const updated = options.updated ?? "2026-11-01";
	const body = options.body ?? "a durable fact";
	return `---\nid: ${id}\ntitle: ${title}\nsummary: ${summary}\nupdated: ${updated}\n---\n\n${body}\n`;
}

function writeTopic(
	root: string,
	id: string,
	summary: string,
	options: { title?: string; updated?: string; body?: string } = {},
): void {
	writeFileSync(join(root, `${id}.md`), topicText(id, summary, options));
}

/** Pad one topic's summary so the rendered map is exactly `length` characters long. */
function fixtureWithMapLength(root: string, length: number, id = "bulk"): void {
	writeTopic(root, id, "base", { title: "Bulk topic", updated: "2026-11-01", body: "original fact" });
	const current = renderMemoryMap(listTopics(root)) ?? "";
	assert.ok(current.length < length, `fixture base (${current.length}) must be shorter than ${length}`);
	writeTopic(root, id, `base${"x".repeat(length - current.length)}`, {
		title: "Bulk topic",
		updated: "2026-11-01",
		body: "original fact",
	});
	assert.equal((renderMemoryMap(listTopics(root)) ?? "").length, length);
}

/** Snapshot of every regular file under root (relative path -> content), for no-change proofs. */
function snapshot(root: string): Record<string, string> {
	const files: Record<string, string> = {};
	const walk = (dir: string, prefix: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
			const full = join(dir, entry.name);
			const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) walk(full, rel);
			else files[rel] = readFileSync(full, "utf8");
		}
	};
	walk(root, "");
	return files;
}

type ModelTopic = { filename: string; title: string; summary: string; updated: string; body: string };

function modelOutput(topics: ModelTopic[]): string {
	return JSON.stringify({ topics });
}

const COMPRESSED: ModelTopic = {
	filename: "merged-history.md",
	title: "Merged history",
	summary: "all original facts, merged",
	updated: "2026-12-01",
	body: "original fact",
};

function cleanJson(overrides: Partial<ModelTopic> = {}): string {
	return modelOutput([{ ...COMPRESSED, ...overrides }]);
}

/** Run a cleanup over a 10,001-token fixture with a mocked model, returning the outcome. */
async function runWithModel(output: string, options: Record<string, unknown> = {}) {
	const { root, project } = makeProject();
	fixtureWithMapLength(root, 40_001);
	const calls: unknown[] = [];
	const outcome = await runCleanup(root, {
		callModel: async (input) => {
			calls.push(input);
			return output;
		},
		lockRoot: tempDir("om-lock-"),
		...options,
	});
	return { root, project, outcome, calls };
}

describe("rendered memory map and threshold boundary", () => {
	test("renderMemoryMap is OM's format byte-for-byte and undefined with no topics", () => {
		const topics = [
			{ id: "a", title: "A", summary: "first", updated: "2026-11-01", path: ".memory/s/a.md", filename: "a.md" },
			{ id: "b", path: ".memory/s/b.md", filename: "b.md" },
		];
		assert.equal(
			renderMemoryMap(topics),
			[
				"## Memory map",
				"Durable long-term notes live in `.memory/`. Read a file when a topic below looks relevant; these summaries are intentionally terse.",
				"- `.memory/s/a.md` — first (updated 2026-11-01)",
				"- `.memory/s/b.md` — (no summary)",
			].join("\n"),
		);
		assert.equal(renderMemoryMap([]), undefined);
		assert.equal(estimateTokens("abcde"), 2);
		// A summary is trimmed in the map; surrounding spaces never reach the rendered line.
		const padded = [{ id: "p", path: ".memory/s/p.md", filename: "p.md", summary: "  padded  " }];
		assert.equal(renderMemoryMap(padded)?.split("\n").pop(), "- `.memory/s/p.md` — padded");
	});

	test("renderIndexFile matches OM's master index shape", () => {
		const topics = [
			{ id: "a", title: "A", summary: "first", updated: "2026-11-01", path: ".memory/s/a.md", filename: "a.md" },
			{ id: "b", path: ".memory/s/b.md", filename: "b.md" },
		];
		assert.equal(
			renderIndexFile(topics),
			"# Memory index\n\nDurable memory topics for this project. Read a file for its full current state.\n\n" +
				"## A\n- `.memory/s/a.md` · updated 2026-11-01\n- first\n\n" +
				"## b.md\n- `.memory/s/b.md`\n- (no summary)\n",
		);
		assert.equal(renderIndexFile([]), "# Memory index\n\n_No topics yet._\n");
	});

	test("parseFrontMatter reads quoted and bare fields, body after", () => {
		const parsed = parseFrontMatter("---\nid: a\ntitle: \"A title\"\nsummary: 's'\nother: x\n---\nbody\n");
		assert.deepEqual(parsed.front, { id: "a", title: "A title", summary: "s" });
		assert.equal(parsed.body, "body\n");
		assert.deepEqual(parseFrontMatter("no front matter").front, {});
		// Both quote characters must match on both ends: half-quoted text stays untouched.
		const half = parseFrontMatter(
			"---\nid: a\ntitle: \"open\nsummary: close\"\nupdated: 'open\n---",
		);
		assert.deepEqual(half.front, { id: "a", title: '"open', summary: 'close"', updated: "'open" });
		// The closing --- needs no trailing newline.
		assert.deepEqual(parseFrontMatter("---\nid: z\n---").front, { id: "z" });
		// A lone trailing quote is not a quoted value either.
		assert.deepEqual(parseFrontMatter("---\nid: a\nupdated: close'\n---\n").front, {
			id: "a",
			updated: "close'",
		});
		// Spaces around the key and value are trimmed; colons in a value survive; a colon-less
		// line such as idX is ignored (OM splits on the first colon only); front matter must
		// start at the beginning of the content.
		assert.deepEqual(
			parseFrontMatter("---\nid: a\nidX\n  title :  T  \nsummary: a:b\n---\n").front,
			{ id: "a", title: "T", summary: "a:b" },
		);
		assert.deepEqual(parseFrontMatter("---\nid\n---").front, {});
		assert.deepEqual(parseFrontMatter("prefix\n---\nid: a\n---\n").front, {});
	});

	test("sortTopicsByName and orderOldTopics sort deterministically from unsorted input", () => {
		const topic = (filename: string, updated?: string) => ({ id: "x", path: `p/${filename}`, filename, updated });
		const unsorted = [topic("c.md", "2026-03-01"), topic("a.md", "2026-03-01"), topic("b.md", undefined), topic("d.md", "2026-01-01")];
		assert.deepEqual(
			sortTopicsByName(unsorted).map((t: { filename: string }) => t.filename),
			["a.md", "b.md", "c.md", "d.md"],
		);
		assert.deepEqual(
			orderOldTopics(unsorted).map((t: { filename: string }) => t.filename),
			["b.md", "d.md", "a.md", "c.md"],
		);
	});

	test("measureMemoryMap on a missing root is zero tokens and no topics", () => {
		const missing = join(tempDir(), ".memory", "none");
		assert.deepEqual(measureMemoryMap(missing), { root: missing, topics: [], text: "", tokens: 0 });
		assert.deepEqual(listTopics(missing), []);
	});

	test("exactly 10,000 tokens is below threshold: no model call, no change", async () => {
		const { root } = makeProject();
		fixtureWithMapLength(root, 40_000);
		const before = snapshot(root);
		let called = 0;
		const outcome = await runCleanup(root, {
			callModel: async () => {
				called++;
				return cleanJson();
			},
			lockRoot: tempDir("om-lock-"),
		});
		assert.deepEqual(outcome, { status: "below-threshold", tokens: THRESHOLD_TOKENS });
		assert.equal(called, 0);
		assert.deepEqual(snapshot(root), before);
	});

	test("10,001 tokens crosses the boundary: the model is called once with the full topic", async () => {
		const { outcome, calls } = await runWithModel(cleanJson());
		assert.equal(outcome.status, "cleaned");
		assert.equal(calls.length, 1);
		const input = calls[0] as { mapTokens: number; thresholdTokens: number; topics: { filename: string; content: string }[] };
		assert.equal(input.mapTokens, THRESHOLD_TOKENS + 1);
		assert.equal(input.thresholdTokens, THRESHOLD_TOKENS);
		assert.equal(input.topics.length, 1);
		assert.equal(input.topics[0].filename, "bulk.md");
		assert.match(input.topics[0].content, /^---\nid: bulk\n/);
	});
});

describe("explicit DeepSeek pinning", () => {
	test("PINNED_MODEL and endpoint name provider deepseek and model deepseek-flash", () => {
		assert.deepEqual(PINNED_MODEL, { provider: "deepseek", id: "deepseek-flash" });
		assert.equal(DEEPSEEK_ENDPOINT, "https://api.deepseek.com/chat/completions");
	});

	test("deepSeekCaller sends model deepseek-flash to api.deepseek.com even when env names another model", async () => {
		const requests: { url: string; init: any }[] = [];
		const fetchImpl = async (url: any, init: any) => {
			requests.push({ url: String(url), init });
			return new Response(JSON.stringify({ choices: [{ message: { content: cleanJson() } }] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		};
		const env = { DEEPSEEK_MODEL: "boss-model", PI_MODEL: "gpt-9", OPENAI_MODEL: "x" } as NodeJS.ProcessEnv;
		const caller = deepSeekCaller({ env, apiKey: SAMPLE, fetchImpl: fetchImpl as typeof fetch });
		const content = await caller({
			mapTokens: 10_001,
			thresholdTokens: THRESHOLD_TOKENS,
			topics: [{ filename: "bulk.md", content: "x" }],
		});
		assert.equal(content, cleanJson());
		assert.equal(requests.length, 1);
		assert.equal(requests[0].url, DEEPSEEK_ENDPOINT);
		const body = JSON.parse(requests[0].init.body);
		assert.equal(body.model, "deepseek-flash");
		assert.equal(body.stream, false);
		assert.equal(requests[0].init.headers.Authorization, `Bearer ${SAMPLE}`);
		assert.equal(requests[0].init.method, "POST");
		assert.equal(body.messages.length, 2);
		assert.equal(body.messages[0].role, "system");
		assert.equal(body.messages[0].content, MAINTENANCE_SYSTEM_PROMPT);
		assert.ok(MAINTENANCE_SYSTEM_PROMPT.includes("Preserve EVERY fact"));
		const promptLines = MAINTENANCE_SYSTEM_PROMPT.split("\n");
		assert.equal(promptLines.length, 7);
		assert.ok(promptLines.every((line) => line.length > 20));
		assert.equal(body.messages[1].role, "user");
		assert.match(body.messages[1].content, /^The rendered memory map is 10001 tokens; the budget is 10000 tokens\./);
		assert.ok(body.messages[1].content.includes("bulk.md"));
	});

	test("non-2xx and empty responses throw, and the pass fails closed", async () => {
		const notOk = deepSeekCaller({
			apiKey: SAMPLE,
			fetchImpl: (async () => new Response("nope", { status: 503 })) as typeof fetch,
		});
		await assert.rejects(
			() => notOk({ mapTokens: 10_001, thresholdTokens: 10_000, topics: [] }),
			/DeepSeek HTTP 503/,
		);
		const empty = deepSeekCaller({
			apiKey: SAMPLE,
			fetchImpl: (async () =>
				new Response(JSON.stringify({ choices: [{ message: { content: "   " } }] }), { status: 200 })) as typeof fetch,
		});
		await assert.rejects(() => empty({ mapTokens: 10_001, thresholdTokens: 10_000, topics: [] }), /no content/);
		for (const body of ["null", "{}", JSON.stringify({ choices: [] })]) {
			const malformed = deepSeekCaller({
				apiKey: SAMPLE,
				fetchImpl: (async () => new Response(body, { status: 200 })) as typeof fetch,
			});
			await assert.rejects(
				() => malformed({ mapTokens: 10_001, thresholdTokens: 10_000, topics: [] }),
				/no content/,
			);
		}

		const { root } = makeProject();
		fixtureWithMapLength(root, 40_001);
		const before = snapshot(root);
		const outcome = await runCleanup(root, {
			callModel: notOk,
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(outcome.status, "failed");
		assert.match((outcome as { reason: string }).reason, /DeepSeek unavailable: DeepSeek HTTP 503/);
		assert.deepEqual(snapshot(root), before);
	});

	test("resolveDeepSeekKey prefers the env var, else the agent dir key file, and never echoes a value", () => {
		assert.deepEqual(
			resolveDeepSeekKey({ [DEEPSEEK_KEY_ENV]: ` ${SAMPLE} ` } as NodeJS.ProcessEnv),
			{ key: SAMPLE },
		);
		const agentDir = tempDir("om-agent-");
		writeFileSync(join(agentDir, "deepseek.key"), `${SAMPLE}\n`);
		assert.deepEqual(resolveDeepSeekKey({ PI_CODING_AGENT_DIR: agentDir } as NodeJS.ProcessEnv), { key: SAMPLE });
		const home = tempDir("om-home-");
		mkdirSync(join(home, ".pi", "agent"), { recursive: true });
		writeFileSync(join(home, ".pi", "agent", "deepseek.key"), SAMPLE);
		assert.deepEqual(resolveDeepSeekKey({ HOME: home } as NodeJS.ProcessEnv), { key: SAMPLE });
		const emptyDir = tempDir("om-empty-");
		writeFileSync(join(emptyDir, "deepseek.key"), "   \n");
		const blank = resolveDeepSeekKey({ PI_CODING_AGENT_DIR: emptyDir } as NodeJS.ProcessEnv);
		assert.match((blank as { error: string }).error, /is empty/);
		const missingDir = tempDir("om-missing-");
		const missing = resolveDeepSeekKey({ PI_CODING_AGENT_DIR: missingDir } as NodeJS.ProcessEnv);
		assert.match((missing as { error: string }).error, /is unreadable \(ENOENT\)/);
	});

	test("a key file alone lets deepSeekCaller call the pinned model", async () => {
		const agentDir = tempDir("om-agent-ok-");
		writeFileSync(join(agentDir, "deepseek.key"), `${SAMPLE}\n`);
		const requests: string[] = [];
		const fetchImpl = async (url: any) => {
			requests.push(String(url));
			return new Response(JSON.stringify({ choices: [{ message: { content: cleanJson() } }] }), { status: 200 });
		};
		const caller = deepSeekCaller({
			env: { PI_CODING_AGENT_DIR: agentDir } as NodeJS.ProcessEnv,
			fetchImpl: fetchImpl as typeof fetch,
		});
		const content = await caller({ mapTokens: 10_001, thresholdTokens: THRESHOLD_TOKENS, topics: [] });
		assert.equal(content, cleanJson());
		assert.deepEqual(requests, [DEEPSEEK_ENDPOINT]);
	});

	test("no key means DeepSeek unavailable: failed with no changes", async () => {
		const emptyAgent = tempDir("om-nokey-");
		const caller = deepSeekCaller({ env: { PI_CODING_AGENT_DIR: emptyAgent } as NodeJS.ProcessEnv });
		const { root } = makeProject();
		fixtureWithMapLength(root, 40_001);
		const before = snapshot(root);
		const outcome = await runCleanup(root, { callModel: caller, lockRoot: tempDir("om-lock-") });
		assert.equal(outcome.status, "failed");
		assert.match((outcome as { reason: string }).reason, /no DeepSeek API key/);
		assert.deepEqual(snapshot(root), before);
	});
});

describe("archive preservation, index consistency and journey", () => {
	test("cleanup archives originals byte-for-byte with a manifest before rewriting", async () => {
		const { root } = makeProject();
		fixtureWithMapLength(root, 40_001);
		writeFileSync(join(root, "INDEX.md"), "# Memory index\n\nold index\n");
		writeFileSync(join(root, "JOURNEY.md"), "Old journey text.\n");
		const originals = {
			"bulk.md": readFileSync(join(root, "bulk.md"), "utf8"),
			"INDEX.md": readFileSync(join(root, "INDEX.md"), "utf8"),
			"JOURNEY.md": readFileSync(join(root, "JOURNEY.md"), "utf8"),
		};
		const outcome = await runCleanup(root, {
			callModel: async () => cleanJson(),
			now: Date.UTC(2026, 11, 1, 12, 0, 0),
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(outcome.status, "cleaned");
		const archiveDir = (outcome as { archiveDir: string }).archiveDir;
		assert.ok(archiveDir.startsWith(join(root, "archive")), archiveDir);
		for (const [name, content] of Object.entries(originals)) {
			assert.equal(readFileSync(join(archiveDir, name), "utf8"), content, `archived ${name}`);
		}
		const manifestText = readFileSync(join(archiveDir, "manifest.json"), "utf8");
		assert.ok(manifestText.endsWith("\n"));
		const manifest = JSON.parse(manifestText);
		assert.equal(manifest.tokensBefore, 10_001);
		assert.equal(manifest.files.length, 3);
		assert.ok(manifest.files.some((f: { name: string; sha256: string }) => f.name === "bulk.md" && /^[a-f0-9]{64}$/.test(f.sha256)));
		assert.equal(statSync(join(archiveDir, "bulk.md")).mode & 0o777, 0o600);
		assert.match(archiveDir.split("/").pop()!, /^2026-12-01T12-00-00-000Z-[0-9a-f]{8}$/);
		verifyArchived("bulk.md", "same", "same");
		assert.throws(() => verifyArchived("bulk.md", "one", "two"), /archive verification failed for bulk\.md/);
		// The archive is not a topic and never re-enters the rendered map.
		assert.ok(!listTopics(root).some((t: { filename: string }) => t.filename === "manifest.json"));
		assert.equal(existsSync(join(root, "bulk.md")), false);
		assert.equal(existsSync(join(root, "merged-history.md")), true);
	});

	test("INDEX.md after cleanup equals renderIndexFile of the new topics", async () => {
		const { root, outcome } = await runWithModel(cleanJson());
		assert.equal(outcome.status, "cleaned");
		const topics = listTopics(root);
		assert.deepEqual(topics.map((t: { filename: string }) => t.filename), ["merged-history.md"]);
		assert.equal(readFileSync(join(root, "INDEX.md"), "utf8"), renderIndexFile(topics));
		assert.match(readFileSync(join(root, "INDEX.md"), "utf8"), /all original facts, merged/);
	});

	test("JOURNEY.md keeps its old text and appends the maintenance note labelled OM estimate", async () => {
		const { root } = makeProject();
		fixtureWithMapLength(root, 40_001);
		writeFileSync(join(root, "JOURNEY.md"), "Original journey.\n");
		const outcome = await runCleanup(root, {
			callModel: async () => cleanJson(),
			now: Date.UTC(2026, 11, 1, 12, 0, 0),
			lockRoot: tempDir("om-lock-"),
		});
		const journey = readFileSync(join(root, "JOURNEY.md"), "utf8");
		assert.ok(journey.startsWith("Original journey.\n\nMaintenance 2026-12-01T12:00:00.000Z: compressed the memory map from 10001 to "));
		assert.match(journey, /originals archived in archive\//);
		assert.match(journey, /tokens \(OM estimate\); originals archived/);
		assert.ok(existsSync((outcome as { archiveDir: string }).archiveDir));
	});

	test("a missing or empty JOURNEY.md gets only the maintenance note", async () => {
		const missing = makeProject();
		fixtureWithMapLength(missing.root, 40_001);
		const missingOutcome = await runCleanup(missing.root, {
			callModel: async () => cleanJson(),
			now: Date.UTC(2026, 11, 1, 12, 0, 0),
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(missingOutcome.status, "cleaned");
		const missingJourney = readFileSync(join(missing.root, "JOURNEY.md"), "utf8");
		assert.ok(missingJourney.startsWith("Maintenance 2026-12-01T12:00:00.000Z: compressed the memory map from 10001 to "));
		assert.match(missingJourney, /originals archived in archive\/[^\s]+\.\n$/);
		assert.equal(missingJourney.trimEnd().split("\n").length, 1);

		const empty = makeProject();
		fixtureWithMapLength(empty.root, 40_001);
		writeFileSync(join(empty.root, "JOURNEY.md"), "");
		const emptyOutcome = await runCleanup(empty.root, {
			callModel: async () => cleanJson(),
			now: Date.UTC(2026, 11, 1, 12, 0, 0),
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(emptyOutcome.status, "cleaned");
		const emptyJourney = readFileSync(join(empty.root, "JOURNEY.md"), "utf8");
		assert.ok(emptyJourney.startsWith("Maintenance 2026-12-01T12:00:00.000Z: compressed the memory map from 10001 to "));
	});

	test("the archive directory is created under a fresh name each pass and never deleted", async () => {
		const { root } = makeProject();
		fixtureWithMapLength(root, 40_001);
		const first = await runCleanup(root, { callModel: async () => cleanJson(), lockRoot: tempDir("om-lock-") });
		assert.equal(first.status, "cleaned");
		const archiveDir = (first as { archiveDir: string }).archiveDir;
		const filesAfterFirst = snapshot(archiveDir);
		const second = await runCleanup(root, { callModel: async () => cleanJson(), lockRoot: tempDir("om-lock-") });
		assert.equal(second.status, "below-threshold");
		assert.deepEqual(snapshot(archiveDir), filesAfterFirst);
	});
});

describe("failure safety and idempotency", () => {
	test("model exception fails closed with no changes", async () => {
		const { root } = makeProject();
		fixtureWithMapLength(root, 40_001);
		const before = snapshot(root);
		const outcome = await runCleanup(root, {
			callModel: async () => {
				throw new Error("boom");
			},
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(outcome.status, "failed");
		assert.match((outcome as { reason: string }).reason, /DeepSeek unavailable: boom/);
		assert.deepEqual(snapshot(root), before);
	});

	const invalidOutputs: [string, string, RegExp][] = [
		["not json", "not json", /not valid JSON/],
		["no topics", JSON.stringify({ topics: [] }), /nonempty topics array/],
		["null body", "null", /nonempty topics array/],
		["non-object topic", JSON.stringify({ topics: ["x"] }), /must be an object/],
		["bad filename", modelOutput([{ ...COMPRESSED, filename: "Merged.md" }]), /kebab-case/],
		["duplicate filename", modelOutput([COMPRESSED, COMPRESSED]), /duplicate topic filename/],
		["empty title", modelOutput([{ ...COMPRESSED, title: " " }]), /single-line title/],
		["non-string title", modelOutput([{ ...COMPRESSED, title: 7 as unknown as string }]), /single-line title/],
		["non-string filename", modelOutput([{ ...COMPRESSED, filename: ["ok.md"] as unknown as string }]), /kebab-case/],
		["newline summary", modelOutput([{ ...COMPRESSED, summary: "a\nb" }]), /single-line summary/],
		["empty updated", modelOutput([{ ...COMPRESSED, updated: "" }]), /single-line updated/],
		["empty body", modelOutput([{ ...COMPRESSED, body: "  " }]), /nonempty body/],
		["non-string body", modelOutput([{ ...COMPRESSED, body: 7 as unknown as string }]), /nonempty body/],
	];
	for (const [name, output, expected] of invalidOutputs) {
		test(`invalid output (${name}) fails closed with no changes`, async () => {
			const { root } = makeProject();
			fixtureWithMapLength(root, 40_001);
			const before = snapshot(root);
			const outcome = await runCleanup(root, { callModel: async () => output, lockRoot: tempDir("om-lock-") });
			assert.equal(outcome.status, "failed");
			assert.match((outcome as { reason: string }).reason, expected);
			assert.deepEqual(snapshot(root), before);
		});
	}

	test("parseMaintenanceOutput trims padded fields and tolerates surrounding whitespace", () => {
		const parsed = parseMaintenanceOutput(
			`\n\n${modelOutput([{ ...COMPRESSED, title: "  Padded  ", summary: "  brief  " }])}\n\n`,
			"/tmp/root",
		);
		assert.equal(parsed[0].topic.title, "Padded");
		assert.equal(parsed[0].topic.summary, "brief");
	});

	test("parseMaintenanceOutput rejects reserved names and filename suffixes", () => {
		assert.throws(
			() => parseMaintenanceOutput(modelOutput([{ ...COMPRESSED, filename: "INDEX.md" }]), "/tmp/root"),
			/kebab-case/,
		);
		assert.throws(
			() => parseMaintenanceOutput(modelOutput([{ ...COMPRESSED, filename: "ok.md.bak" }]), "/tmp/root"),
			/kebab-case/,
		);
		assert.throws(
			() => parseMaintenanceOutput(modelOutput([{ ...COMPRESSED, filename: "ok.md.md" }]), "/tmp/root"),
			/kebab-case/,
		);
	});

	test("an output that does not shrink the map fails closed", async () => {
		const { root } = makeProject();
		fixtureWithMapLength(root, 40_001);
		const originalSummary = listTopics(root)[0].summary;
		const before = snapshot(root);
		const outcome = await runCleanup(root, {
			callModel: async () =>
				modelOutput([{ ...COMPRESSED, filename: "bulk.md", summary: originalSummary, updated: "2026-11-01" }]),
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(outcome.status, "failed");
		assert.match((outcome as { reason: string }).reason, /does not shrink/);
		assert.deepEqual(snapshot(root), before);
	});

	test("an output that shrinks but stays over 10,000 tokens fails closed", async () => {
		const { root } = makeProject();
		fixtureWithMapLength(root, 48_000); // 12,000 tokens
		const before = snapshot(root);
		const probe = { ...COMPRESSED, filename: "bulk.md", path: ".memory/session-1/bulk.md", summary: "s" };
		const baseLength = (renderMemoryMap([probe]) ?? "").length;
		const summary = "s".repeat(40_004 - baseLength + 1);
		assert.equal(estimateTokens(renderMemoryMap([{ ...probe, summary }]) ?? ""), 10_001);
		const outcome = await runCleanup(root, {
			callModel: async () => modelOutput([{ ...COMPRESSED, filename: "bulk.md", summary }]),
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(outcome.status, "failed");
		assert.match((outcome as { reason: string }).reason, /over 10000 tokens/);
		assert.deepEqual(snapshot(root), before);
	});

	test("an output at exactly 10,000 tokens is accepted: the budget is inclusive", async () => {
		const { root } = makeProject();
		fixtureWithMapLength(root, 48_000); // 12,000 tokens
		const probe = { ...COMPRESSED, filename: "bulk.md", path: ".memory/session-1/bulk.md", summary: "s" };
		const baseLength = (renderMemoryMap([probe]) ?? "").length;
		const summary = "s".repeat(40_000 - baseLength + 1);
		assert.equal(estimateTokens(renderMemoryMap([{ ...probe, summary }]) ?? ""), THRESHOLD_TOKENS);
		const outcome = await runCleanup(root, {
			callModel: async () => modelOutput([{ ...COMPRESSED, filename: "bulk.md", summary }]),
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(outcome.status, "cleaned");
		assert.equal((outcome as { tokensAfter: number }).tokensAfter, THRESHOLD_TOKENS);
	});

	test("a replacement filename colliding with an unselected topic fails closed", async () => {
		const { root } = makeProject();
		writeTopic(root, "a-old", "a".repeat(20_000), { updated: "2026-01-01", body: "x" });
		writeTopic(root, "z-new", "z".repeat(20_000), { updated: "2026-12-01", body: "y".repeat(500) });
		const before = snapshot(root);
		const oldSize = readFileSync(join(root, "a-old.md"), "utf8").length;
		const outcome = await runCleanup(root, {
			callModel: async () => modelOutput([{ ...COMPRESSED, filename: "z-new.md", summary: "tiny" }]),
			maxInputChars: oldSize,
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(outcome.status, "failed");
		assert.match((outcome as { reason: string }).reason, /collides with a topic that was not compressed/);
		assert.deepEqual(snapshot(root), before);
	});

	test("an archive failure writes no rewrite", async () => {
		const { root } = makeProject();
		fixtureWithMapLength(root, 40_001);
		writeFileSync(join(root, "archive"), "not a directory");
		const before = snapshot(root);
		const outcome = await runCleanup(root, {
			callModel: async () => cleanJson(),
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(outcome.status, "failed");
		assert.match((outcome as { reason: string }).reason, /archive failed/);
		assert.deepEqual(snapshot(root), before);
	});

	test("a rewrite failure leaves the original map in place after the verified archive", async () => {
		const { root } = makeProject();
		fixtureWithMapLength(root, 40_001);
		mkdirSync(join(root, "merged-history.md"));
		writeFileSync(join(root, "merged-history.md", "blocker"), "x");
		const original = readFileSync(join(root, "bulk.md"), "utf8");
		const outcome = await runCleanup(root, {
			callModel: async () => cleanJson(),
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(outcome.status, "failed");
		assert.match((outcome as { reason: string }).reason, /rewrite failed/);
		assert.equal(readFileSync(join(root, "bulk.md"), "utf8"), original);
	});

	test("a rewritten topic body is trimmed, and an unchanged topic is not rewritten", async () => {
		const { root } = makeProject();
		fixtureWithMapLength(root, 40_001);
		writeTopic(root, "keep-old", "small", { updated: "2026-01-01", body: "keep this fact" });
		chmodSync(join(root, "keep-old.md"), 0o644);
		const keepBefore = readFileSync(join(root, "keep-old.md"), "utf8");
		const outcome = await runCleanup(root, {
			callModel: async () =>
				modelOutput([
					{ ...COMPRESSED, body: "\n\n  merged fact  \n\n" },
					{
						filename: "keep-old.md",
						title: "keep-old",
						summary: "small",
						updated: "2026-01-01",
						body: "keep this fact",
					},
				]),
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(outcome.status, "cleaned");
		assert.equal(readFileSync(join(root, "keep-old.md"), "utf8"), keepBefore);
		assert.equal(statSync(join(root, "keep-old.md")).mode & 0o777, 0o644);
		assert.equal(readFileSync(join(root, "merged-history.md"), "utf8").endsWith("\n\nmerged fact\n"), true);
	});

	test("a partial selection keeps the newer topic and sorts INDEX after the merge", async () => {
		const { root } = makeProject();
		writeTopic(root, "a-old", "a".repeat(20_000), { updated: "2026-01-01", body: "old fact" });
		writeTopic(root, "z-new", "z".repeat(20_000), { updated: "2026-12-01", body: "new fact" });
		const oldSize = readFileSync(join(root, "a-old.md"), "utf8").length;
		const newestBefore = readFileSync(join(root, "z-new.md"), "utf8");
		const outcome = await runCleanup(root, {
			callModel: async () => modelOutput([{ ...COMPRESSED, filename: "m-merged.md", summary: "merged" }]),
			maxInputChars: oldSize,
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(outcome.status, "cleaned");
		assert.equal(readFileSync(join(root, "z-new.md"), "utf8"), newestBefore);
		const topics = listTopics(root);
		assert.deepEqual(topics.map((t: { filename: string }) => t.filename), ["m-merged.md", "z-new.md"]);
		assert.equal(readFileSync(join(root, "INDEX.md"), "utf8"), renderIndexFile(topics));
	});

	test("an unreadable or vanished .runs entry is skipped, not fatal", async () => {
		const { root } = makeProject();
		fixtureWithMapLength(root, 40_001);
		mkdirSync(join(root, ".runs"));
		symlinkSync(join(root, ".runs", "missing-target"), join(root, ".runs", "dangling.json"));
		const outcome = await runCleanup(root, {
			callModel: async () => cleanJson(),
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(outcome.status, "cleaned");
	});

	test("input selection refuses an oldest topic above the char cap", async () => {
		const { root } = makeProject();
		fixtureWithMapLength(root, 40_001);
		const before = snapshot(root);
		const outcome = await runCleanup(root, {
			callModel: async () => cleanJson(),
			maxInputChars: 10,
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(outcome.status, "failed");
		assert.match((outcome as { reason: string }).reason, /above the 10 char input cap/);
		assert.deepEqual(snapshot(root), before);
	});

	test("idempotent: a second pass is below threshold, calls no model and changes no byte", async () => {
		const { root } = makeProject();
		fixtureWithMapLength(root, 40_001);
		let calls = 0;
		const lockRoot = tempDir("om-lock-");
		const first = await runCleanup(root, {
			callModel: async () => {
				calls++;
				return cleanJson();
			},
			lockRoot,
		});
		assert.equal(first.status, "cleaned");
		const afterFirst = snapshot(root);
		const second = await runCleanup(root, {
			callModel: async () => {
				calls++;
				return cleanJson();
			},
			lockRoot,
		});
		assert.equal(second.status, "below-threshold");
		assert.equal(calls, 1);
		assert.deepEqual(snapshot(root), afterFirst);
	});
});

describe("race safety and the lock", () => {
	test("an in-flight worker request (no result) defers cleanup", async () => {
		const { root } = makeProject();
		fixtureWithMapLength(root, 40_001);
		mkdirSync(join(root, ".runs"));
		writeFileSync(join(root, ".runs", "obs-1.request.json"), "{}");
		const before = snapshot(root);
		const outcome = await runCleanup(root, {
			callModel: async () => {
				throw new Error("must not be called");
			},
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(outcome.status, "skipped");
		assert.match((outcome as { reason: string }).reason, /in flight/);
		assert.deepEqual(snapshot(root), before);
	});

	test("recent .runs activity defers cleanup; quiet activity lets it proceed", async () => {
		const { root } = makeProject();
		fixtureWithMapLength(root, 40_001);
		mkdirSync(join(root, ".runs"));
		writeFileSync(join(root, ".runs", "obs-1.request.json"), "{}");
		writeFileSync(join(root, ".runs", "obs-1.result.json"), "{}");
		writeFileSync(join(root, ".runs", "obs-1.activity.json"), "{}");
		const now = Date.now();
		const recent = await runCleanup(root, {
			callModel: async () => {
				throw new Error("must not be called");
			},
			now,
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(recent.status, "skipped");
		assert.match((recent as { reason: string }).reason, /inside the 120s quiet window/);

		const old = new Date(now - 10 * QUIET_WINDOW_MS);
		for (const name of ["obs-1.request.json", "obs-1.result.json", "obs-1.activity.json"]) {
			utimesSync(join(root, ".runs", name), old, old);
		}
		assert.equal(activityReason(root, now), undefined);
		const quiet = await runCleanup(root, {
			callModel: async () => cleanJson(),
			now,
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(quiet.status, "cleaned");
	});

	test("the quiet window edge is exact: age 0, inside and future mtimes defer, exactly 120s proceeds", async () => {
		const runsFixture = () => {
			const { root } = makeProject();
			fixtureWithMapLength(root, 40_001);
			mkdirSync(join(root, ".runs"));
			const stamp = new Date(Date.UTC(2026, 0, 1, 0, 0, 0));
			for (const name of ["obs-1.request.json", "obs-1.result.json", "obs-1.activity.json"]) {
				const file = join(root, ".runs", name);
				writeFileSync(file, "{}");
				utimesSync(file, stamp, stamp);
			}
			const mtimeMs = statSync(join(root, ".runs", "obs-1.activity.json")).mtimeMs;
			return { root, mtimeMs };
		};
		const locked = tempDir("om-lock-");
		const zero = runsFixture();
		const atZero = await runCleanup(zero.root, { callModel: async () => cleanJson(), now: zero.mtimeMs, lockRoot: locked });
		assert.equal(atZero.status, "skipped");
		assert.match((atZero as { reason: string }).reason, /is 0s old/);
		const some = runsFixture();
		const atFiveSeconds = await runCleanup(some.root, {
			callModel: async () => cleanJson(),
			now: some.mtimeMs + 5_000,
			lockRoot: locked,
		});
		assert.equal(atFiveSeconds.status, "skipped");
		assert.match((atFiveSeconds as { reason: string }).reason, /is 5s old/);
		const edge = runsFixture();
		const atEdge = await runCleanup(edge.root, {
			callModel: async () => cleanJson(),
			now: edge.mtimeMs + QUIET_WINDOW_MS,
			lockRoot: locked,
		});
		assert.equal(atEdge.status, "cleaned");
		const future = runsFixture();
		const beforeNow = await runCleanup(future.root, {
			callModel: async () => cleanJson(),
			now: future.mtimeMs - 1_000,
			lockRoot: locked,
		});
		assert.equal(beforeNow.status, "skipped");
		assert.match((beforeNow as { reason: string }).reason, /future mtime/);
	});

	test("real-filesystem future mtime regression: a .runs file ahead of the clock defers cleanup", async () => {
		const { root } = makeProject();
		fixtureWithMapLength(root, 40_001);
		mkdirSync(join(root, ".runs"));
		for (const name of ["obs-1.request.json", "obs-1.result.json", "obs-1.activity.json"]) {
			writeFileSync(join(root, ".runs", name), "{}");
		}
		const future = new Date(Date.now() + 60_000);
		utimesSync(join(root, ".runs", "obs-1.activity.json"), future, future);
		const before = snapshot(root);
		const outcome = await runCleanup(root, {
			callModel: async () => {
				throw new Error("must not be called");
			},
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(outcome.status, "skipped");
		assert.match((outcome as { reason: string }).reason, /future mtime/);
		assert.deepEqual(snapshot(root), before);
	});

	test("a busy session defers cleanup", async () => {
		const { root } = makeProject();
		fixtureWithMapLength(root, 40_001);
		const before = snapshot(root);
		const outcome = await runCleanup(root, {
			idle: false,
			callModel: async () => {
				throw new Error("must not be called");
			},
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(outcome.status, "skipped");
		assert.match((outcome as { reason: string }).reason, /session is busy/);
		assert.deepEqual(snapshot(root), before);
	});

	test("a held lock defers cleanup and is released afterwards", async () => {
		const { root } = makeProject();
		fixtureWithMapLength(root, 40_001);
		const lockRoot = tempDir("om-lock-");
		const release = acquireLock(root, lockRoot);
		assert.ok(release);
		assert.ok(existsSync(lockPath(root, lockRoot)));
		assert.equal(readFileSync(lockPath(root, lockRoot), "utf8"), `${process.pid}\n`);
		assert.equal(statSync(lockPath(root, lockRoot)).mode & 0o777, 0o600);
		const skipped = await runCleanup(root, { callModel: async () => cleanJson(), lockRoot });
		assert.equal(skipped.status, "skipped");
		assert.match((skipped as { reason: string }).reason, /holds the lock/);
		release!();
		assert.equal(existsSync(lockPath(root, lockRoot)), false);
		const cleaned = await runCleanup(root, { callModel: async () => cleanJson(), lockRoot });
		assert.equal(cleaned.status, "cleaned");
		assert.equal(existsSync(lockPath(root, lockRoot)), false);
	});

	test("an unwritable lock location fails the pass closed", async () => {
		const { root } = makeProject();
		fixtureWithMapLength(root, 40_001);
		const blocker = join(tempDir("om-lockfile-"), "file");
		writeFileSync(blocker, "x");
		const before = snapshot(root);
		const outcome = await runCleanup(root, {
			callModel: async () => cleanJson(),
			lockRoot: join(blocker, "nested"),
		});
		assert.equal(outcome.status, "failed");
		assert.match((outcome as { reason: string }).reason, /lock unavailable/);
		assert.deepEqual(snapshot(root), before);
	});
});

describe("helpers: selection, roots and files", () => {
	test("selectOldTopics takes the oldest updated topics within the char cap", () => {
		const { root } = makeProject();
		writeTopic(root, "c", "s", { updated: "2026-03-01", body: "c" });
		writeTopic(root, "a", "s", { updated: "2026-01-01", body: "a" });
		writeTopic(root, "b", "s", { updated: "2026-02-01", body: "b" });
		const topics = listTopics(root).reverse();
		assert.deepEqual(
			selectOldTopics(root, topics).map((t: { filename: string }) => t.filename),
			["a.md", "b.md", "c.md"],
		);
		const aSize = readFileSync(join(root, "a.md"), "utf8").length;
		assert.deepEqual(
			selectOldTopics(root, topics, aSize).map((t: { filename: string }) => t.filename),
			["a.md"],
		);
		assert.deepEqual(
			selectOldTopics(root, topics, aSize + 5).map((t: { filename: string }) => t.filename),
			["a.md"],
		);
		writeTopic(root, "d", "s", { updated: "2026-01-01", body: "d" });
		const tied = [
			{ id: "c", updated: "2026-01-01", path: "p/c.md", filename: "c.md" },
			{ id: "a", updated: "2026-01-01", path: "p/a.md", filename: "a.md" },
			{ id: "b", updated: "2026-01-01", path: "p/b.md", filename: "b.md" },
		];
		assert.deepEqual(
			selectOldTopics(root, tied).map((t: { filename: string }) => t.filename),
			["a.md", "b.md", "c.md"],
		);
	});

	test("listTopics reads only top-level kebab-case .md topics, sorted, skipping junk and unreadable files", () => {
		const { root } = makeProject();
		writeTopic(root, "c-topic", "c");
		writeTopic(root, "a-topic", "a");
		writeTopic(root, "b-topic", "b");
		writeFileSync(join(root, "INDEX.md"), "index");
		writeFileSync(join(root, "JOURNEY.md"), "journey");
		writeFileSync(join(root, "notes.txt"), "text");
		writeFileSync(join(root, "Bad.md"), "uppercase");
		writeFileSync(join(root, "a-topic.md.bak"), "suffix");
		writeFileSync(join(root, "extra.md.md"), "double extension");
		mkdirSync(join(root, "folder.md"));
		writeFileSync(join(root, "locked.md"), "secret");
		chmodSync(join(root, "locked.md"), 0o000);
		symlinkSync(join(root, "a-topic.md"), join(root, "linked.md"));
		assert.deepEqual(
			listTopics(root).map((t: { filename: string }) => t.filename),
			["a-topic.md", "b-topic.md", "c-topic.md"],
		);
		chmodSync(join(root, "locked.md"), 0o600);
	});

	test("listSessionRoots finds session dirs, skips files, symlinks and bad names, and tolerates no .memory", () => {
		const project = tempDir();
		assert.deepEqual(listSessionRoots(project), []);
		mkdirSync(join(project, ".memory", "sess-c"), { recursive: true });
		mkdirSync(join(project, ".memory", "sess-b"), { recursive: true });
		mkdirSync(join(project, ".memory", "sess-a"), { recursive: true });
		mkdirSync(join(project, ".memory", ".hidden"), { recursive: true });
		writeFileSync(join(project, ".memory", "not-a-dir"), "x");
		symlinkSync(join(project, ".memory", "sess-a"), join(project, ".memory", "sess-link"));
		assert.deepEqual(
			listSessionRoots(project).map((p: string) => p.split("/").pop()).sort(),
			["sess-a", "sess-b", "sess-c"],
		);
		const notADirectory = tempDir();
		writeFileSync(join(notADirectory, ".memory"), "file");
		assert.deepEqual(listSessionRoots(notADirectory), []);
	});

	test("atomicWrite writes owner-only content and leaves no temp file, even when rename fails", () => {
		const dir = tempDir();
		const path = join(dir, "nested", "file.md");
		atomicWrite(path, "hello");
		assert.equal(readFileSync(path, "utf8"), "hello");
		assert.equal(statSync(path).mode & 0o777, 0o600);
		assert.deepEqual(readdirSync(join(dir, "nested")), ["file.md"]);
		const blocked = join(dir, "blocked.md");
		mkdirSync(blocked);
		assert.throws(() => atomicWrite(blocked, "hello"));
		assert.deepEqual(readdirSync(dir).filter((name) => name.includes(".tmp-")), []);
	});

	test("sessionMemoryRoot rejects an invalid session id, including trailing junk", () => {
		assert.equal(sessionMemoryRoot("/p", "abc-1"), "/p/.memory/abc-1");
		assert.throws(() => sessionMemoryRoot("/p", "../x"), /invalid session id/);
		assert.throws(() => sessionMemoryRoot("/p", "abc/def"), /invalid session id/);
		assert.throws(() => sessionMemoryRoot("/p", "abc def"), /invalid session id/);
	});

	test("buildMaintenancePrompt carries the budget and the topics, newline separated", () => {
		const prompt = buildMaintenancePrompt({
			mapTokens: 12_000,
			thresholdTokens: THRESHOLD_TOKENS,
			topics: [{ filename: "a.md", content: "hello" }],
		});
		assert.match(prompt, /12000 tokens/);
		assert.match(prompt, /10000 tokens/);
		assert.match(prompt, /a\.md/);
		assert.ok(prompt.includes("\nInput topics (JSON):\n"));
		assert.ok(MAX_INPUT_CHARS >= 1_000_000);
	});
});

describe("extension command", () => {
	function setup(options: Record<string, unknown> = {}) {
		const fake = createFakePi();
		omMemoryBudget(fake.pi, options);
		const command = fake.commands.get("om-memory-budget");
		assert.ok(command, "command registered");
		assert.equal(
			command.description,
			"Measure the rendered OM memory map (OM's ceil(chars/4) estimate) and compress it explicitly with DeepSeek Flash at thinking low above 10,000 estimated tokens",
		);
		return { fake, command };
	}

	test("registers /om-memory-budget and reports a below-threshold map", async () => {
		const { root, project } = makeProject("session-1");
		fixtureWithMapLength(root, 40_000);
		const { command } = setup();
		const { ctx, notices } = createFakeCtx({
			cwd: project,
			sessionManager: { getSessionId: () => "session-1" },
			isIdle: () => true,
		});
		const outcome = await command.handler("", ctx);
		assert.equal(outcome.status, "below-threshold");
		assert.match(notices[0].message, /nothing to do/);
		assert.equal(notices[0].level, "info");
	});

	test("runs a mocked DeepSeek pass through the command and reports the archive", async () => {
		const { root, project } = makeProject("session-2");
		fixtureWithMapLength(root, 40_001);
		const { command } = setup({ callModel: async () => cleanJson(), lockRoot: tempDir("om-lock-") });
		const { ctx, notices } = createFakeCtx({
			cwd: project,
			sessionManager: { getSessionId: () => "session-2" },
			isIdle: () => true,
		});
		const outcome = await command.handler("", ctx);
		assert.equal(outcome.status, "cleaned");
		assert.match(notices[0].message, /compressed 10001 → /);
		assert.equal(notices[0].level, "info");
		assert.equal(listTopics(root).length, 1);
	});

	test("a busy session is skipped and an invalid session id is reported, never thrown", async () => {
		const { root, project } = makeProject("session-3");
		fixtureWithMapLength(root, 40_001);
		const { command } = setup({ callModel: async () => cleanJson(), lockRoot: tempDir("om-lock-") });
		const busy = createFakeCtx({
			cwd: project,
			sessionManager: { getSessionId: () => "session-3" },
			isIdle: () => false,
		});
		const skipped = await command.handler("", busy.ctx);
		assert.equal(skipped.status, "skipped");
		assert.match(busy.notices[0].message, /skipped: session is busy/);
		assert.equal(busy.notices[0].level, "warning");

		const bad = createFakeCtx({
			cwd: project,
			sessionManager: { getSessionId: () => "../escape" },
			isIdle: () => true,
		});
		assert.equal(await command.handler("", bad.ctx), undefined);
		assert.match(bad.notices[0].message, /invalid session id/);
		assert.equal(bad.notices[0].level, "error");
	});

	test("a context without isIdle counts as idle and still cleans", async () => {
		const { root, project } = makeProject("session-5");
		fixtureWithMapLength(root, 40_001);
		const { command } = setup({ callModel: async () => cleanJson(), lockRoot: tempDir("om-lock-") });
		const { ctx } = createFakeCtx({
			cwd: project,
			sessionManager: { getSessionId: () => "session-5" },
		});
		delete ctx.isIdle;
		const outcome = await command.handler("", ctx);
		assert.equal(outcome.status, "cleaned");
	});

	test("the command registers an error notice when the pass fails", async () => {
		const { root, project } = makeProject("session-4");
		fixtureWithMapLength(root, 40_001);
		const { command } = setup({ callModel: async () => "nope", lockRoot: tempDir("om-lock-") });
		const { ctx, notices } = createFakeCtx({
			cwd: project,
			sessionManager: { getSessionId: () => "session-4" },
			isIdle: () => true,
		});
		const outcome = await command.handler("", ctx);
		assert.equal(outcome.status, "failed");
		assert.equal(notices[0].level, "error");
		assert.match(notices[0].message, /failed \(no changes\)/);
	});
});

describe("revalidation after the model returns", () => {
	function staleFixture(): string {
		const { root } = makeProject();
		fixtureWithMapLength(root, 40_001);
		return root;
	}
	function liveOnly(files: Record<string, string>): Record<string, string> {
		return Object.fromEntries(Object.entries(files).filter(([name]) => !name.startsWith("archive/")));
	}

	test("stillLive false before the model call skips with no call and no changes", async () => {
		const root = staleFixture();
		const before = snapshot(root);
		let called = 0;
		const outcome = await runCleanup(root, {
			stillLive: () => false,
			callModel: async () => {
				called++;
				return cleanJson();
			},
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(outcome.status, "skipped");
		assert.match((outcome as { reason: string }).reason, /^session ended or switched$/);
		assert.equal(called, 0);
		assert.deepEqual(snapshot(root), before);
	});

	test("stillLive turning false during the model call skips the stale result", async () => {
		const root = staleFixture();
		const before = snapshot(root);
		let live = true;
		const outcome = await runCleanup(root, {
			stillLive: () => live,
			callModel: async () => {
				live = false;
				return cleanJson();
			},
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(outcome.status, "skipped");
		assert.match((outcome as { reason: string }).reason, /stale result: session ended or switched/);
		assert.deepEqual(snapshot(root), before);
		assert.equal(existsSync(join(root, "archive")), false);
	});

	test("a session going busy during the model call skips the stale result", async () => {
		const root = staleFixture();
		const before = snapshot(root);
		let busy = false;
		const outcome = await runCleanup(root, {
			idle: () => !busy,
			callModel: async () => {
				busy = true;
				return cleanJson();
			},
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(outcome.status, "skipped");
		assert.match((outcome as { reason: string }).reason, /stale result: session is busy/);
		assert.deepEqual(snapshot(root), before);
		assert.equal(existsSync(join(root, "archive")), false);
	});

	test(".runs activity appearing during the model call skips the stale result", async () => {
		const root = staleFixture();
		let afterMutation: Record<string, string> = {};
		const outcome = await runCleanup(root, {
			callModel: async () => {
				mkdirSync(join(root, ".runs"));
				writeFileSync(join(root, ".runs", "obs-9.request.json"), "{}");
				afterMutation = snapshot(root);
				return cleanJson();
			},
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(outcome.status, "skipped");
		assert.match((outcome as { reason: string }).reason, /stale result: OM worker run obs-9 is in flight/);
		assert.deepEqual(snapshot(root), afterMutation);
		assert.equal(existsSync(join(root, "archive")), false);
	});

	const changedSources: [string, (root: string) => void][] = [
		["INDEX.md changed", (root) => writeFileSync(join(root, "INDEX.md"), "changed index\n")],
		["JOURNEY.md changed", (root) => writeFileSync(join(root, "JOURNEY.md"), "changed journey\n")],
		[
			"topic content changed",
			(root) => writeFileSync(join(root, "bulk.md"), readFileSync(join(root, "bulk.md"), "utf8") + "\nextra\n"),
		],
		["topic added", (root) => writeTopic(root, "extra-topic", "small", { updated: "2026-12-01" })],
	];
	for (const [name, mutate] of changedSources) {
		test(`a changed source (${name}) during the model call skips the stale result`, async () => {
			const root = staleFixture();
			let afterMutation: Record<string, string> = {};
			const outcome = await runCleanup(root, {
				callModel: async () => {
					mutate(root);
					afterMutation = snapshot(root);
					return cleanJson();
				},
				lockRoot: tempDir("om-lock-"),
			});
			assert.equal(outcome.status, "skipped");
			assert.match((outcome as { reason: string }).reason, /stale result: memory source changed while the model ran/);
			assert.deepEqual(snapshot(root), afterMutation);
			assert.equal(existsSync(join(root, "archive")), false);
		});
	}

	test("a live collision added during the model call skips the stale result", async () => {
		const root = staleFixture();
		let afterMutation: Record<string, string> = {};
		const outcome = await runCleanup(root, {
			callModel: async () => {
				writeTopic(root, "z-new", "small", { updated: "2026-12-01" });
				afterMutation = snapshot(root);
				return modelOutput([{ ...COMPRESSED, filename: "z-new.md", summary: "tiny" }]);
			},
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(outcome.status, "skipped");
		assert.match((outcome as { reason: string }).reason, /stale result: z-new\.md collides with a topic that was not compressed/);
		assert.deepEqual(snapshot(root), afterMutation);
		assert.equal(existsSync(join(root, "archive")), false);
	});

	test("a non-topic file created during the model call does not stale the pass", async () => {
		const root = staleFixture();
		const outcome = await runCleanup(root, {
			callModel: async () => {
				writeFileSync(join(root, "notes.txt"), "junk");
				return cleanJson();
			},
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(outcome.status, "cleaned");
		assert.equal(existsSync(join(root, "notes.txt")), true);
	});
});

describe("source fingerprint and transactional rollback", () => {
	test("fileFingerprint and sourceFingerprint track topics, INDEX and JOURNEY but not junk", () => {
		const { root } = makeProject();
		writeTopic(root, "a-topic", "s");
		assert.equal(fileFingerprint(join(root, "missing.md")), undefined);
		const f1 = sourceFingerprint(root);
		assert.equal(sourceFingerprint(root), f1);
		writeFileSync(join(root, "INDEX.md"), "idx");
		const f2 = sourceFingerprint(root);
		assert.notEqual(f2, f1);
		writeFileSync(join(root, "JOURNEY.md"), "jour");
		const f3 = sourceFingerprint(root);
		assert.notEqual(f3, f2);
		writeTopic(root, "b-topic", "s");
		const f4 = sourceFingerprint(root);
		assert.notEqual(f4, f3);
		writeFileSync(join(root, "notes.txt"), "junk");
		assert.equal(sourceFingerprint(root), f4);
	});

	test("snapshotForRollback dedupes paths and rollback restores bytes, mode and removes new files", () => {
		const dir = tempDir();
		const file = join(dir, "file.md");
		writeFileSync(file, "original");
		chmodSync(file, 0o640);
		mkdirSync(join(dir, "sub"));
		const saved = snapshotForRollback([file, file, join(dir, "missing.md"), join(dir, "sub")]);
		assert.equal(saved.length, 3);
		assert.deepEqual(
			saved.map((entry: { kind: string }) => entry.kind),
			["file", "missing", "other"],
		);
		writeFileSync(file, "changed");
		chmodSync(file, 0o600);
		writeFileSync(join(dir, "missing.md"), "created");
		rollbackFiles(saved);
		assert.equal(readFileSync(file, "utf8"), "original");
		assert.equal(statSync(file).mode & 0o777, 0o640);
		assert.equal(existsSync(join(dir, "missing.md")), false);

		// A rollback entry that throws is swallowed and later entries still restore.
		const second = join(dir, "second.md");
		writeFileSync(second, "changed2");
		const blocked = join(dir, "blocked.md");
		mkdirSync(blocked);
		rollbackFiles([
			{ path: blocked, kind: "file", content: "x", mode: 0o600 },
			{ path: second, kind: "file", content: "restored2", mode: 0o600 },
		]);
		assert.equal(readFileSync(second, "utf8"), "restored2");
		rollbackFiles([{ path: join(dir, "ghost.md"), kind: "missing" }]);
	});

	test("applyReplacement rolls removed topics and INDEX back when a later write fails", () => {
		const { root } = makeProject();
		writeTopic(root, "a-old", "old a", { updated: "2026-01-01", body: "fact a" });
		writeTopic(root, "b-old", "old b", { updated: "2026-01-02", body: "fact b" });
		writeFileSync(join(root, "INDEX.md"), "old index\n");
		mkdirSync(join(root, "JOURNEY.md"));
		const oldA = readFileSync(join(root, "a-old.md"), "utf8");
		const oldB = readFileSync(join(root, "b-old.md"), "utf8");
		const modeA = statSync(join(root, "a-old.md")).mode & 0o777;
		const selected = listTopics(root);
		const fresh = {
			id: "c-new",
			title: "New",
			summary: "new",
			updated: "2026-12-01",
			path: ".memory/session-1/c-new.md",
			filename: "c-new.md",
		};
		assert.throws(() =>
			applyReplacement(
				root,
				selected,
				[{ topic: fresh, body: "new body" }],
				sortTopicsByName([fresh]),
				join(root, "archive", "fake"),
				10_001,
				10,
				Date.UTC(2026, 0, 1),
			),
		);
		assert.equal(existsSync(join(root, "c-new.md")), false);
		assert.equal(readFileSync(join(root, "a-old.md"), "utf8"), oldA);
		assert.equal(readFileSync(join(root, "b-old.md"), "utf8"), oldB);
		assert.equal(statSync(join(root, "a-old.md")).mode & 0o777, modeA);
		assert.equal(readFileSync(join(root, "INDEX.md"), "utf8"), "old index\n");
	});

	test("a mid-write failure rolls back the first successful new topic and keeps the archive", async () => {
		const { root } = makeProject();
		fixtureWithMapLength(root, 40_001);
		writeFileSync(join(root, "INDEX.md"), "old index\n");
		mkdirSync(join(root, "blocked.md"));
		writeFileSync(join(root, "blocked.md", "keep"), "x");
		const before = snapshot(root);
		const outcome = await runCleanup(root, {
			callModel: async () =>
				modelOutput([{ ...COMPRESSED }, { ...COMPRESSED, filename: "blocked.md", summary: "blocked" }]),
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(outcome.status, "failed");
		assert.match((outcome as { reason: string }).reason, /rewrite failed \(rolled back\)/);
		const liveOnly = (files: Record<string, string>) =>
			Object.fromEntries(Object.entries(files).filter(([name]) => !name.startsWith("archive/")));
		assert.deepEqual(liveOnly(snapshot(root)), liveOnly(before));
		const archives = readdirSync(join(root, "archive"));
		assert.equal(archives.length, 1);
		assert.equal(readFileSync(join(root, "archive", archives[0], "bulk.md"), "utf8"), before["bulk.md"]);
		assert.equal(readFileSync(join(root, "archive", archives[0], "INDEX.md"), "utf8"), "old index\n");
	});

	test("a mid-write failure after overwriting a selected topic restores its bytes and mode", async () => {
		const { root } = makeProject();
		fixtureWithMapLength(root, 40_001);
		chmodSync(join(root, "bulk.md"), 0o644);
		mkdirSync(join(root, "blocked.md"));
		const before = snapshot(root);
		const beforeMode = statSync(join(root, "bulk.md")).mode & 0o777;
		const outcome = await runCleanup(root, {
			callModel: async () =>
				modelOutput([
					{ ...COMPRESSED, filename: "bulk.md", summary: "short new", body: "new body" },
					{ ...COMPRESSED, filename: "blocked.md", summary: "blocked" },
				]),
			lockRoot: tempDir("om-lock-"),
		});
		assert.equal(outcome.status, "failed");
		assert.match((outcome as { reason: string }).reason, /rewrite failed \(rolled back\)/);
		const liveOnly = (files: Record<string, string>) =>
			Object.fromEntries(Object.entries(files).filter(([name]) => !name.startsWith("archive/")));
		assert.deepEqual(liveOnly(snapshot(root)), liveOnly(before));
		assert.equal(statSync(join(root, "bulk.md")).mode & 0o777, beforeMode);
	});
});

describe("automatic Boss-only idle scheduler", () => {
	function fakeTimers() {
		const calls: { fn: () => void | Promise<void>; ms: number; handle: number; cleared: boolean; fired: boolean }[] = [];
		const api = {
			setTimer(fn: () => void | Promise<void>, ms: number) {
				const call = { fn, ms, handle: calls.length + 1, cleared: false, fired: false };
				calls.push(call);
				return call.handle;
			},
			clearTimer(handle: unknown) {
				const call = calls.find((entry) => entry.handle === handle);
				if (call) call.cleared = true;
			},
		};
		const armed = () => calls.filter((call) => !call.cleared && !call.fired);
		return { api, calls, armed };
	}
	async function fire(call: { fn: () => void | Promise<void>; fired: boolean }) {
		call.fired = true;
		await call.fn();
	}
	async function fireNext(armed: () => { fn: () => void | Promise<void>; fired: boolean }[]) {
		const call = armed()[0];
		if (!call) throw new Error("no armed timer");
		await fire(call);
	}
	function schedulerCtx(
		project: string,
		sessionId: string,
		options: { idle?: () => boolean; notices?: { message: string; level: string }[] } = {},
	) {
		const notices = options.notices ?? [];
		const ctx: any = {
			cwd: project,
			sessionManager: { getSessionId: () => sessionId },
			isIdle: options.idle ?? (() => true),
			ui: {
				notify(message: string, level?: string) {
					notices.push({ message, level: level ?? "info" });
				},
			},
		};
		return { ctx, notices };
	}

	test("notBossMarker names workers and learners, empty for a Boss", () => {
		assert.equal(notBossMarker({ PI_WORKER: "1" } as NodeJS.ProcessEnv), "PI_WORKER");
		assert.equal(notBossMarker({ AGENT_SLUG: "x" } as NodeJS.ProcessEnv), "AGENT_SLUG");
		assert.equal(notBossMarker({} as NodeJS.ProcessEnv), "");
		assert.equal(IDLE_DELAY_MS, 5_000);
		assert.ok(RETRY_DELAYS_MS.length >= 1);
	});

	test("session_start arms the idle timer and cleans an idle Boss over threshold", async () => {
		const { root, project } = makeProject("sched-1");
		fixtureWithMapLength(root, 40_001);
		const { api, calls, armed } = fakeTimers();
		const notices: { message: string; level: string }[] = [];
		let modelCalls = 0;
		const scheduler = createIdleScheduler({
			env: {} as NodeJS.ProcessEnv,
			timers: api,
			idleDelayMs: 777,
			retryDelaysMs: [11, 22],
			callModel: async () => {
				modelCalls++;
				return cleanJson();
			},
			lockRoot: tempDir("om-lock-"),
		});
		scheduler.onSessionStart(schedulerCtx(project, "sched-1", { notices }).ctx);
		assert.equal(calls.length, 1);
		assert.equal(calls[0].ms, 777);
		await fireNext(armed);
		assert.equal(modelCalls, 1);
		assert.equal(listTopics(root).length, 1);
		assert.equal(notices.length, 1);
		assert.match(notices[0].message, /compressed 10001 → .* \(OM estimate\)/);
		assert.equal(notices[0].level, "info");
		assert.equal(calls.length, 1);
	});

	test("automatic idle pass uses options.env credential, not process.env", async () => {
		const { root, project } = makeProject("sched-env");
		fixtureWithMapLength(root, 40_001);
		const { api, armed } = fakeTimers();
		const keyName = DEEPSEEK_KEY_ENV;
		const savedKey = process.env[keyName];
		const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		const realFetch = globalThis.fetch;
		const requests: { url: string; init: any }[] = [];
		delete process.env[keyName];
		process.env.PI_CODING_AGENT_DIR = tempDir("om-empty-agent-");
		globalThis.fetch = (async (url: any, init: any) => {
			requests.push({ url: String(url), init });
			return new Response(JSON.stringify({ choices: [{ message: { content: cleanJson() } }] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}) as typeof fetch;
		try {
			const scheduler = createIdleScheduler({
				env: {
					[keyName]: SAMPLE,
					PI_LOCAL_QUEUE: join(tempDir("om-queue-"), "queue.jsonl"),
				} as NodeJS.ProcessEnv,
				timers: api,
				idleDelayMs: 5,
				retryDelaysMs: [11],
				lockRoot: tempDir("om-lock-"),
			});
			scheduler.onSessionStart(schedulerCtx(project, "sched-env").ctx);
			await fireNext(armed);
			assert.equal(requests.length, 1);
			assert.equal(requests[0].url, DEEPSEEK_ENDPOINT);
			assert.equal(requests[0].init.headers.Authorization, `Bearer ${SAMPLE}`);
			assert.equal(requests[0].init.method, "POST");
		} finally {
			globalThis.fetch = realFetch;
			if (savedKey === undefined) delete process.env[keyName];
			else process.env[keyName] = savedKey;
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		}
	});

	test("below threshold schedules no model call and no retry", async () => {
		const { root, project } = makeProject("sched-below");
		fixtureWithMapLength(root, 40_000);
		const { api, calls, armed } = fakeTimers();
		const notices: { message: string; level: string }[] = [];
		let modelCalls = 0;
		const scheduler = createIdleScheduler({
			env: {} as NodeJS.ProcessEnv,
			timers: api,
			idleDelayMs: 5,
			retryDelaysMs: [11, 22],
			callModel: async () => {
				modelCalls++;
				return cleanJson();
			},
		});
		scheduler.onSessionStart(schedulerCtx(project, "sched-below", { notices }).ctx);
		await fireNext(armed);
		assert.equal(modelCalls, 0);
		assert.equal(calls.length, 1);
		assert.equal(notices.length, 0);
	});

	test("workers and learners arm nothing and never call the model", () => {
		const { root, project } = makeProject("sched-worker");
		fixtureWithMapLength(root, 40_001);
		for (const env of [{ PI_WORKER: "1" }, { AGENT_SLUG: "w" }, { PI_SELF_LEARN: "1" }]) {
			const { api, calls } = fakeTimers();
			const scheduler = createIdleScheduler({
				env: env as NodeJS.ProcessEnv,
				timers: api,
				callModel: async () => {
					throw new Error("worker must never call the model");
				},
			});
			const { ctx } = schedulerCtx(project, "sched-worker");
			scheduler.onSessionStart(ctx);
			scheduler.onSettled(ctx);
			assert.equal(calls.length, 0);
		}
	});

	test("busy session defers with bounded backoff and stops after the retry budget", async () => {
		const { root, project } = makeProject("sched-busy");
		fixtureWithMapLength(root, 40_001);
		const { api, calls, armed } = fakeTimers();
		let modelCalls = 0;
		const scheduler = createIdleScheduler({
			env: {} as NodeJS.ProcessEnv,
			timers: api,
			idleDelayMs: 5,
			retryDelaysMs: [11, 22],
			callModel: async () => {
				modelCalls++;
				return cleanJson();
			},
		});
		scheduler.onSessionStart(schedulerCtx(project, "sched-busy", { idle: () => false }).ctx);
		assert.equal(armed()[0].ms, 5);
		await fireNext(armed);
		assert.equal(armed()[0].ms, 11);
		await fireNext(armed);
		assert.equal(armed()[0].ms, 22);
		await fireNext(armed);
		assert.equal(armed().length, 0);
		assert.equal(calls.length, 3);
		assert.equal(modelCalls, 0);
	});

	test("a new schedule resets the retry budget", async () => {
		const { root, project } = makeProject("sched-reset");
		fixtureWithMapLength(root, 40_001);
		const { api, calls, armed } = fakeTimers();
		let idle = false;
		const scheduler = createIdleScheduler({
			env: {} as NodeJS.ProcessEnv,
			timers: api,
			idleDelayMs: 5,
			retryDelaysMs: [11],
			callModel: async () => cleanJson(),
		});
		const { ctx } = schedulerCtx(project, "sched-reset", { idle: () => idle });
		scheduler.onSessionStart(ctx);
		await fireNext(armed); // retry armed once
		await fireNext(armed); // budget exhausted, nothing armed
		assert.equal(armed().length, 0);
		scheduler.onSettled(ctx);
		assert.equal(armed()[0].ms, 5);
		await fireNext(armed);
		assert.equal(armed()[0].ms, 11);
		assert.equal(calls.length, 4);
	});

	test("quiet-window deferral retries with backoff, then cleans once .runs is quiet", async () => {
		const { root, project } = makeProject("sched-quiet");
		fixtureWithMapLength(root, 40_001);
		mkdirSync(join(root, ".runs"));
		const stamp = new Date(Date.UTC(2026, 0, 1, 0, 0, 0));
		for (const name of ["obs-1.request.json", "obs-1.result.json", "obs-1.activity.json"]) {
			writeFileSync(join(root, ".runs", name), "{}");
			utimesSync(join(root, ".runs", name), stamp, stamp);
		}
		const now = Date.UTC(2026, 0, 1, 0, 0, 30); // inside the 120s quiet window
		const { api, calls, armed } = fakeTimers();
		const notices: { message: string; level: string }[] = [];
		let modelCalls = 0;
		const scheduler = createIdleScheduler({
			env: {} as NodeJS.ProcessEnv,
			timers: api,
			idleDelayMs: 5,
			retryDelaysMs: [11, 22],
			now,
			callModel: async () => {
				modelCalls++;
				return cleanJson();
			},
			lockRoot: tempDir("om-lock-"),
		});
		scheduler.onSessionStart(schedulerCtx(project, "sched-quiet", { notices }).ctx);
		await fireNext(armed);
		assert.equal(modelCalls, 0);
		assert.equal(armed()[0].ms, 11);
		for (const name of ["obs-1.request.json", "obs-1.result.json", "obs-1.activity.json"]) {
			const old = new Date(now - 10 * QUIET_WINDOW_MS);
			utimesSync(join(root, ".runs", name), old, old);
		}
		await fireNext(armed);
		assert.equal(modelCalls, 1);
		assert.equal(calls.length, 2);
		assert.match(notices[0].message, /compressed 10001 → /);
	});

	test("a scheduler failure reports an error notice and does not retry", async () => {
		const { root, project } = makeProject("sched-fail");
		fixtureWithMapLength(root, 40_001);
		const { api, calls, armed } = fakeTimers();
		const notices: { message: string; level: string }[] = [];
		const scheduler = createIdleScheduler({
			env: {} as NodeJS.ProcessEnv,
			timers: api,
			idleDelayMs: 5,
			retryDelaysMs: [11],
			callModel: async () => {
				throw new Error("boom");
			},
			lockRoot: tempDir("om-lock-"),
		});
		scheduler.onSessionStart(schedulerCtx(project, "sched-fail", { notices }).ctx);
		await fireNext(armed);
		assert.equal(calls.length, 1);
		assert.equal(notices[0].level, "error");
		assert.match(notices[0].message, /failed \(no changes\): DeepSeek unavailable: boom/);
		assert.equal(armed().length, 0);
	});

	test("session switch clears the old timer and its stale callback does nothing", async () => {
		const { root: rootA, project: projectA } = makeProject("sched-a");
		fixtureWithMapLength(rootA, 40_001);
		const { root: rootB, project: projectB } = makeProject("sched-b");
		fixtureWithMapLength(rootB, 40_001);
		const { api, calls, armed } = fakeTimers();
		const noticesA: { message: string; level: string }[] = [];
		const noticesB: { message: string; level: string }[] = [];
		let modelCalls = 0;
		const scheduler = createIdleScheduler({
			env: {} as NodeJS.ProcessEnv,
			timers: api,
			idleDelayMs: 5,
			callModel: async () => {
				modelCalls++;
				return cleanJson();
			},
			lockRoot: tempDir("om-lock-"),
		});
		scheduler.onSessionStart(schedulerCtx(projectA, "sched-a", { notices: noticesA }).ctx);
		const oldCall = calls[0];
		scheduler.onSessionStart(schedulerCtx(projectB, "sched-b", { notices: noticesB }).ctx);
		assert.equal(oldCall.cleared, true);
		assert.equal(calls.length, 2);
		await fire(oldCall);
		assert.equal(modelCalls, 0);
		assert.equal(listTopics(rootA).length, 1);
		assert.equal(noticesA.length, 0);
		await fireNext(armed);
		assert.equal(modelCalls, 1);
		assert.equal(listTopics(rootB).length, 1);
		assert.equal(noticesB.length, 1);
	});

	test("cancelling during the model call skips the stale result, writes nothing and does not retry", async () => {
		const { root, project } = makeProject("sched-cancel");
		fixtureWithMapLength(root, 40_001);
		const before = snapshot(root);
		const { api, calls, armed } = fakeTimers();
		const notices: { message: string; level: string }[] = [];
		let releaseModel: ((value: string) => void) | undefined;
		let started: (() => void) | undefined;
		const modelStarted = new Promise<void>((resolve) => {
			started = resolve;
		});
		const scheduler = createIdleScheduler({
			env: {} as NodeJS.ProcessEnv,
			timers: api,
			idleDelayMs: 5,
			retryDelaysMs: [11],
			callModel: () =>
				new Promise<string>((resolve) => {
					releaseModel = resolve;
					started!();
				}),
			lockRoot: tempDir("om-lock-"),
		});
		scheduler.onSessionStart(schedulerCtx(project, "sched-cancel", { notices }).ctx);
		const pending = fire(armed()[0]);
		await modelStarted;
		scheduler.cancel();
		releaseModel!(cleanJson());
		await pending;
		assert.equal(armed().length, 0);
		assert.equal(notices.length, 0);
		assert.deepEqual(snapshot(root), before);
		assert.equal(existsSync(join(root, "archive")), false);
		assert.equal(calls.length, 1);
	});

	test("a session id change during the model call stops the retry loop", async () => {
		const { root, project } = makeProject("sched-switch-late");
		fixtureWithMapLength(root, 40_001);
		const before = snapshot(root);
		const { api, calls, armed } = fakeTimers();
		const notices: { message: string; level: string }[] = [];
		let sessionId = "sched-switch-late";
		const { ctx } = schedulerCtx(project, "sched-switch-late", { notices });
		ctx.sessionManager.getSessionId = () => sessionId;
		const scheduler = createIdleScheduler({
			env: {} as NodeJS.ProcessEnv,
			timers: api,
			idleDelayMs: 5,
			retryDelaysMs: [11],
			callModel: async () => {
				sessionId = "other-session";
				return cleanJson();
			},
			lockRoot: tempDir("om-lock-"),
		});
		scheduler.onSessionStart(ctx);
		await fireNext(armed);
		assert.equal(armed().length, 0);
		assert.equal(calls.length, 1);
		assert.equal(notices.length, 0);
		assert.deepEqual(snapshot(root), before);
	});

	test("the extension wires session events: start/settled arm, shutdown cancels, workers arm nothing", async () => {
		const { root, project } = makeProject("sched-ext");
		fixtureWithMapLength(root, 40_001);
		const { api, calls, armed } = fakeTimers();
		let modelCalls = 0;
		const fake = createFakePi();
		omMemoryBudget(fake.pi, {
			env: {} as NodeJS.ProcessEnv,
			timers: api,
			idleDelayMs: 9,
			callModel: async () => {
				modelCalls++;
				return cleanJson();
			},
			lockRoot: tempDir("om-lock-"),
		});
		const { ctx } = schedulerCtx(project, "sched-ext");
		await fake.emit("session_start", {}, ctx);
		assert.equal(calls.length, 1);
		assert.equal(armsDelay(calls), 9);
		await fireNext(armed);
		assert.equal(modelCalls, 1);
		assert.equal(listTopics(root).length, 1);
		await fake.emit("session_shutdown", {}, ctx);
		await fake.emit("agent_settled", {}, ctx);
		const armedAfterSettled = armed();
		assert.equal(armedAfterSettled.length, 1);
		await fake.emit("session_shutdown", {}, ctx);
		assert.equal(armed().length, 0);

		const worker = createFakePi();
		const workerTimers = fakeTimers();
		let workerCalls = 0;
		omMemoryBudget(worker.pi, {
			env: { PI_WORKER: "1" } as NodeJS.ProcessEnv,
			timers: workerTimers.api,
			callModel: async () => {
				workerCalls++;
				return cleanJson();
			},
		});
		await worker.emit("session_start", {}, ctx);
		await worker.emit("agent_settled", {}, ctx);
		assert.equal(workerTimers.calls.length, 0);
		assert.equal(workerCalls, 0);
	});

	test("invalid session ids and missing ui are tolerated by the scheduler", async () => {
		const { api, calls } = fakeTimers();
		const scheduler = createIdleScheduler({
			env: {} as NodeJS.ProcessEnv,
			timers: api,
			callModel: async () => cleanJson(),
		});
		const badCtx = { cwd: tempDir(), sessionManager: { getSessionId: () => "../bad" } } as any;
		scheduler.onSessionStart(badCtx);
		assert.equal(calls.length, 0);
		const throwingCtx = {
			cwd: tempDir(),
			sessionManager: {
				getSessionId: () => {
					throw new Error("no id");
				},
			},
		} as any;
		scheduler.onSessionStart(throwingCtx);
		assert.equal(calls.length, 0);
	});

	test("the default timer api fires and cancels without injected timers", async () => {
		const { root, project } = makeProject("sched-default");
		fixtureWithMapLength(root, 40_001);
		const notices: { message: string; level: string }[] = [];
		let modelCalls = 0;
		const scheduler = createIdleScheduler({
			env: {} as NodeJS.ProcessEnv,
			idleDelayMs: 1,
			callModel: async () => {
				modelCalls++;
				return cleanJson();
			},
			lockRoot: tempDir("om-lock-"),
		});
		scheduler.onSessionStart(schedulerCtx(project, "sched-default", { notices }).ctx);
		const deadline = Date.now() + 3_000;
		while (modelCalls === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(modelCalls, 1);
		assert.equal(listTopics(root).length, 1);
		assert.equal(notices.length, 1);

		const { root: root2, project: project2 } = makeProject("sched-default-cancel");
		fixtureWithMapLength(root2, 40_001);
		let calls2 = 0;
		const scheduler2 = createIdleScheduler({
			env: {} as NodeJS.ProcessEnv,
			idleDelayMs: 1,
			callModel: async () => {
				calls2++;
				return cleanJson();
			},
			lockRoot: tempDir("om-lock-"),
		});
		scheduler2.onSessionStart(schedulerCtx(project2, "sched-default-cancel").ctx);
		scheduler2.cancel();
		await new Promise((resolve) => setTimeout(resolve, 40));
		assert.equal(calls2, 0);
		assert.equal(listTopics(root2).length, 1);
	});
});

function armsDelay(calls: { ms: number; cleared: boolean; fired: boolean }[]): number {
	return calls.filter((call) => !call.cleared && !call.fired)[0]?.ms ?? -1;
}

describe("bin/context-audit om-memory-budget CLI", () => {
	const launcher = join(REPO_ROOT, "bin", "context-audit");
	const script = join(REPO_ROOT, "bin", "context", "om-memory-budget.mjs");

	function run(argv: string[], env: NodeJS.ProcessEnv = process.env) {
		return spawnSync(launcher, ["om-memory-budget", ...argv], { encoding: "utf8", env, timeout: 30_000 });
	}

	test("the launcher's --dry-run reports below-threshold and would-clean without writing", () => {
		const { project, root } = makeProject("cli-1");
		fixtureWithMapLength(root, 40_001);
		const before = snapshot(root);
		const dry = spawnSync(script, ["--dry-run", "--cwd", project], { encoding: "utf8" });
		assert.equal(dry.status, 0, dry.stderr);
		assert.match(dry.stdout, /would-clean 10001 tokens \(OM estimate, > 10000\)/);
		assert.deepEqual(snapshot(root), before);
		const viaLauncher = run(["--dry-run", "--cwd", project]);
		assert.equal(viaLauncher.status, 0, viaLauncher.stderr);
		assert.match(viaLauncher.stdout, /would-clean 10001 tokens \(OM estimate, > 10000\)/);

		const json = run(["--dry-run", "--cwd", project, "--json"]);
		assert.equal(json.status, 0, json.stderr);
		const parsed = JSON.parse(json.stdout);
		assert.equal(parsed[0].status, "would-clean");
		assert.equal(parsed[0].tokens, 10_001);
	});

	test("a below-threshold root prints below-threshold", () => {
		const { project, root } = makeProject("cli-below");
		fixtureWithMapLength(root, 40_000);
		const result = run(["--dry-run", "--cwd", project]);
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /below-threshold 10000 tokens \(OM estimate, <= 10000\)/);
	});

	test("over threshold with no DeepSeek credential fails closed: exit 1 and no changes", () => {
		const { root } = makeProject("cli-2");
		fixtureWithMapLength(root, 40_001);
		const before = snapshot(root);
		const agentDir = tempDir("om-cli-agent-");
		const env: NodeJS.ProcessEnv = { ...process.env };
		delete env[DEEPSEEK_KEY_ENV];
		env.PI_CODING_AGENT_DIR = agentDir;
		env.HOME = tempDir("om-cli-home-");
		const result = run(["--root", root], env);
		assert.equal(result.status, 1, result.stdout + result.stderr);
		assert.match(result.stdout, /failed 10001 tokens \(OM estimate\): DeepSeek unavailable: no DeepSeek API key/);
		assert.deepEqual(snapshot(root), before);
	});

	test("no roots, --help and bad usage exit 0/0/2", () => {
		const empty = tempDir("om-cli-empty-");
		const none = run(["--cwd", empty]);
		assert.equal(none.status, 0, none.stderr);
		assert.match(none.stdout, /no \.memory session roots/);
		assert.equal(run(["--help"]).status, 0);
		assert.equal(run(["--bogus"]).status, 2);
	});
});
