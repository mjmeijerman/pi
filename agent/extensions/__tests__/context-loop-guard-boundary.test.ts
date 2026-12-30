/**
 * Covers agent/extensions/context-loop-guard.ts (worker boundary compaction) and
 * agent/extensions/lib/compaction-boundary.ts against the REAL installed Pi runtime
 * (@earendil-works/pi-coding-agent 1.12.0) with a faux/stub model provider:
 *
 *  - the boundary-draft contract: a `turn_end` handler returning a `compaction` draft gets it
 *    committed atomically after all handlers, without abort, without an extra turn/continuation
 *    and without `session_compact`;
 *  - the cut-point/estimation/serialization helpers are pinned against the real runtime module
 *    (`dist/core/compaction/compaction.js`: estimateTokens, prepareCompaction, findCutPoint);
 *  - the real guard extension, loaded through Pi's own resource loader, compacts an active
 *    worker session at its effective threshold mid-run, keeps queued/steering messages exactly
 *    once, and takes no boundary path for a Boss session.
 *
 * Everything runs offline: a native faux provider registered on the real ModelRuntime, no
 * network, no credentials, no ~/.pi state (temp dirs only).
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
// Load the real Pi packages BEFORE the test stubs map the pi-* specifiers, so their own
// internal imports resolve to the real runtime rather than the minimal stubs. The version is
// pinned numerically to 1.12.0: the shared stub loader sorts version strings and could pick an
// older "1.8.0", which would make this mandatory offline proof run against the wrong runtime.
const PINNED_PI_VERSION = "1.12.0";
function pinnedPackageDir(name: string): string {
	const links = join(
		process.env.PI_PNPM_LINKS ?? join(homedir(), ".local", "share", "pnpm", "store", "v11", "links"),
		"@earendil-works",
		name,
	);
	const candidates: string[] = [];
	const envDir = process.env.PI_REAL_PACKAGES_DIR;
	if (envDir) candidates.push(join(envDir, name));
	const versionDir = join(links, PINNED_PI_VERSION);
	let hashes: string[] = [];
	try {
		hashes = readdirSync(versionDir);
	} catch {
		hashes = [];
	}
	for (const hash of hashes) candidates.push(join(versionDir, hash, "node_modules", "@earendil-works", name));
	for (const dir of candidates) {
		try {
			const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
			if (pkg.version === PINNED_PI_VERSION) return dir;
		} catch {
			/* try next */
		}
	}
	throw new Error(`required installed Pi runtime @earendil-works/${name} ${PINNED_PI_VERSION} not found (looked in ${links})`);
}
async function loadPinnedPackage(name: string): Promise<any> {
	const dir = pinnedPackageDir(name);
	const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
	const exported = pkg.exports?.["."];
	const rel = (typeof exported === "string" ? exported : exported?.import) ?? pkg.main;
	return import(pathToFileURL(join(dir, rel)).href);
}
async function loadPinnedModule(name: string, subpath: string): Promise<any> {
	return import(pathToFileURL(join(pinnedPackageDir(name), subpath)).href);
}
const realPi: any = await loadPinnedPackage("pi-coding-agent");
const realAi: any = await loadPinnedPackage("pi-ai");
const realCompaction: any = await loadPinnedModule("pi-coding-agent", "dist/core/compaction/compaction.js");
const realUtils: any = await loadPinnedModule("pi-coding-agent", "dist/core/compaction/utils.js");
assert.equal(realPi.VERSION, PINNED_PI_VERSION, "the boundary proof is pinned to the installed Pi 1.12.0 runtime");

await import("./helpers/hooks.ts");
const helper = await import("../lib/compaction-boundary.ts");

const guardPath = join(dirname(fileURLToPath(import.meta.url)), "..", "context-loop-guard.ts");
const tempRoots: string[] = [];

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempRoots.push(dir);
	return dir;
}

after(() => {
	for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
});

function messagesFixture() {
	const big = "x".repeat(9000);
	return [
		{ role: "user", content: [{ type: "text", text: "TASK: finish the job" }], timestamp: 1 },
		{
			role: "assistant",
			content: [
				{ type: "text", text: "reading files" },
				{ type: "thinking", thinking: "consider" },
				{ type: "toolCall", id: "t1", name: "read", arguments: { path: "a.txt" } },
			],
			timestamp: 2,
		},
		{ role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: big }], timestamp: 3 },
		{ role: "toolResult", toolCallId: "t2", content: [{ type: "text", text: "short" }], timestamp: 4 },
		{ role: "custom", content: "custom note", timestamp: 5 },
		{ role: "branchSummary", summary: "branch summary text", timestamp: 6 },
		{ role: "compactionSummary", summary: "compaction summary text", timestamp: 7 },
		{ role: "bashExecution", command: "ls", output: "a.txt\n", timestamp: 8 },
		{ role: "bashExecution", command: "ls", output: "hidden\n", excludeFromContext: true, timestamp: 9 },
	];
}

function entry(id: string, type: string, extra: Record<string, unknown> = {}) {
	return { id, type, parentId: null, timestamp: "2026-12-30T00:00:00.000Z", ...extra };
}

/** Chain parentId like a real session branch so the real projection finds the leaf path. */
function chainEntries(entries: any[]) {
	return entries.map((e, i) => ({ ...e, parentId: i === 0 ? null : entries[i - 1].id }));
}

/** A synthetic branch whose tool result exceeds the 20k keep budget, with a kept recent turn. */
function syntheticBranch() {
	const build = () => [
		entry("u1", "message", { message: { role: "user", content: [{ type: "text", text: "TASK: do the work" }] } }),
		entry("a0", "message", {
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "t0", name: "read", arguments: { path: "old.txt" } }],
			},
		}),
		entry("r0", "message", {
			message: { role: "toolResult", toolCallId: "t0", content: [{ type: "text", text: "z".repeat(90000) }] },
		}),
		entry("u2", "message", { message: { role: "user", content: [{ type: "text", text: "continue" }] } }),
		entry("a1", "message", {
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "next" },
					{ type: "toolCall", id: "t1", name: "read", arguments: { path: "new.txt" } },
				],
			},
		}),
		entry("r1", "message", {
			message: { role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "recent result" }] },
		}),
	];
	return chainEntries(build());
}

describe("compaction-boundary helper: pinned to the real installed Pi runtime", () => {
	test("default keepRecentTokens and estimation match the real runtime", () => {
		assert.equal(helper.DEFAULT_KEEP_RECENT_TOKENS, realPi.DEFAULT_COMPACTION_SETTINGS.keepRecentTokens);
		assert.equal(helper.DEFAULT_KEEP_RECENT_TOKENS, 20000);
		for (const message of messagesFixture()) {
			assert.equal(
				helper.estimateMessageTokens(message),
				realPi.estimateTokens(message),
				`estimateTokens mismatch for role ${message.role}`,
			);
		}
		assert.equal(helper.estimateMessageTokens(null), 0);
		assert.equal(helper.estimateMessageTokens({ role: "unknown" }), 0);
		assert.equal(helper.estimateMessageTokens({ role: "system", content: "abc", sections: { a: "dddd" } }), 2);
	});

	test("serialization matches the real runtime for every role, including Bash and summaries", () => {
		const full = [
			...messagesFixture(),
			{ role: "bashExecution", command: "ls -la", output: "a.txt\nb.txt", exitCode: 0, timestamp: 10 },
			{
				role: "bashExecution",
				command: "rm -rf /tmp/x",
				output: "hidden",
				excludeFromContext: true,
				timestamp: 11,
			},
			{
				role: "bashExecution",
				command: "false",
				output: "",
				exitCode: 2,
				cancelled: true,
				truncated: true,
				fullOutputPath: "/tmp/full.log",
				timestamp: 12,
			},
			{
				role: "bashExecution",
				command: "big",
				output: "oops",
				truncated: true,
				fullOutputError: "disk full",
				timestamp: 13,
			},
			{
				role: "bashExecution",
				command: "plain",
				output: "",
				truncated: true,
				timestamp: 14,
			},
			{ role: "custom", content: "custom note", timestamp: 15 },
			{ role: "branchSummary", summary: "branch summary text", timestamp: 16 },
			{ role: "compactionSummary", summary: "compaction summary text", timestamp: 17 },
		];
		const real = realUtils.serializeConversation(realPi.convertToLlm(full));
		const ours = helper.serializeConversationForSummary(full);
		assert.equal(ours, real, "full convertToLlm + serializeConversation equivalence");
		// Visible Bash output is kept with its command, output and status; excluded output disappears.
		assert.match(ours, /Ran `ls -la`/);
		assert.match(ours, /a\.txt\nb\.txt/);
		assert.match(ours, /command cancelled/);
		assert.match(ours, /Output truncated\. Full output: \/tmp\/full\.log/);
		assert.match(ours, /Output truncated\. Could not save the full output: disk full/);
		assert.doesNotMatch(ours, /hidden/);
		assert.doesNotMatch(ours, /rm -rf/);
		// Custom and summary messages are user-side in Pi's LLM conversion and stay readable here.
		assert.match(ours, /\[User\]: custom note/);
		assert.match(ours, /\[User\]: The following is a summary of a branch/);
		assert.match(ours, /\[User\]: The conversation history before this point was compacted/);
		// The tool result is truncated like Pi's serializer.
		assert.match(ours, /more characters truncated/);
		assert.equal(helper.serializeConversationForSummary([]), "");
	});

	test("planBoundaryCompaction picks the same cut point and summarized messages as prepareCompaction", () => {
		const settings = { ...realPi.DEFAULT_COMPACTION_SETTINGS };
		const branch = syntheticBranch();
		const real = realCompaction.prepareCompaction(branch, settings);
		const projection = helper.projectBranchEntries(branch);
		const plan = helper.planBoundaryCompaction(projection, helper.DEFAULT_KEEP_RECENT_TOKENS);
		assert.ok(real, "the real prepareCompaction accepts the branch");
		assert.ok(plan);
		assert.equal(plan.firstKeptEntryId, real.firstKeptEntryId);
		assert.equal(plan.firstKeptEntryId, "u2", "the cut lands at the user turn start, keeping the recent tool result");
		assert.deepEqual(plan.messagesToSummarize, real.messagesToSummarize);
		assert.equal(plan.previousSummary, real.previousSummary);
		assert.ok(
			branch.slice(branch.findIndex((e: any) => e.id === plan.firstKeptEntryId)).some((e: any) => e.message?.role === "toolResult"),
			"the recent tool result stays in the kept tail",
		);

		// With a prior compaction the projection and previous summary are the same as Pi's.
		const withCompaction = chainEntries([
			entry("u1", "message", { message: { role: "user", content: [{ type: "text", text: "one" }] } }),
			entry("a0", "message", { message: { role: "assistant", content: [{ type: "text", text: "two" }] } }),
			entry("r0", "message", { message: { role: "toolResult", toolCallId: "t0", content: [{ type: "text", text: "z".repeat(90000) }] } }),
			entry("u2", "message", { message: { role: "user", content: [{ type: "text", text: "first kept" }] } }),
			entry("c1", "compaction", { summary: "earlier summary", firstKeptEntryId: "u2", tokensBefore: 190000 }),
			entry("u3", "message", { message: { role: "user", content: [{ type: "text", text: "third task" }] } }),
			entry("a3", "message", { message: { role: "assistant", content: [{ type: "text", text: "working" }] } }),
			entry("r3", "message", { message: { role: "toolResult", toolCallId: "t3", content: [{ type: "text", text: "z".repeat(90000) }] } }),
			entry("u4", "message", { message: { role: "user", content: [{ type: "text", text: "continue" }] } }),
			entry("a4", "message", { message: { role: "assistant", content: [{ type: "toolCall", id: "t4", name: "read", arguments: { path: "new.txt" } }] } }),
			entry("r4", "message", { message: { role: "toolResult", toolCallId: "t4", content: [{ type: "text", text: "recent result" }] } }),
		]);
		const realAfter = realCompaction.prepareCompaction(withCompaction, settings);
		const planAfter = helper.planBoundaryCompaction(helper.projectBranchEntries(withCompaction));
		if (realAfter) {
			assert.ok(planAfter);
			assert.equal(planAfter.firstKeptEntryId, realAfter.firstKeptEntryId);
			assert.equal(planAfter.previousSummary, realAfter.previousSummary);
			assert.deepEqual(planAfter.messagesToSummarize, realAfter.messagesToSummarize);
		} else {
			assert.equal(planAfter, null);
		}
	});

	test("planBoundaryCompaction returns null when there is nothing to compact", () => {
		assert.equal(helper.planBoundaryCompaction([]), null);
		// Branch already ends in a compaction entry: Pi's prepareCompaction precondition (the guard
		// itself refuses this raw-branch case before planning).
		const ended = chainEntries([...syntheticBranch(), entry("c1", "compaction", { summary: "done", firstKeptEntryId: "u1" })]);
		assert.equal(realCompaction.prepareCompaction(ended, realPi.DEFAULT_COMPACTION_SETTINGS), undefined);
		// A short session keeps everything (all cut points at the first message): nothing before cut.
		const short = syntheticBranch().slice(0, 2);
		assert.equal(helper.planBoundaryCompaction(helper.projectBranchEntries(short)), null);
		// Entries without ids cannot name a firstKeptEntryId.
		const noIds = syntheticBranch().map((e) => ({ ...e, id: undefined }));
		assert.equal(helper.planBoundaryCompaction(helper.projectBranchEntries(noIds)), null);
	});

	test("parseBoundarySummary accepts only a completed plain-text answer", () => {
		assert.equal(helper.parseBoundarySummary(null), null);
		assert.equal(helper.parseBoundarySummary({ stopReason: "error", content: [{ type: "text", text: "x" }] }), null);
		assert.equal(helper.parseBoundarySummary({ stopReason: "aborted", content: [{ type: "text", text: "x" }] }), null);
		assert.equal(helper.parseBoundarySummary({ stopReason: "length", content: [{ type: "text", text: "x" }] }), null);
		assert.equal(
			helper.parseBoundarySummary({ stopReason: "stop", content: [{ type: "text", text: "x" }, { type: "toolCall" }] }),
			null,
		);
		assert.equal(helper.parseBoundarySummary({ stopReason: "stop", content: [{ type: "text", text: "   " }] }), null);
		assert.equal(
			helper.parseBoundarySummary({ stopReason: "stop", content: [{ type: "text", text: " a " }, { type: "text", text: "b " }] }),
			"a b",
		);
	});

	test("planBoundaryCompaction matches prepareCompaction for split turns, recovery omissions, edits, system messages and prior compactions", () => {
		const compare = (name: string, branch: any[], keepRecentTokens: number) => {
			const settings = { ...realPi.DEFAULT_COMPACTION_SETTINGS, keepRecentTokens };
			const realProjection = realPi.buildSessionProjection(branch);
			const real = realCompaction.prepareCompaction(branch, settings);
			const rawProjection = helper.projectBranchEntries(branch);
			assert.deepEqual(rawProjection, realProjection.entries, `${name}: raw projection matches buildSessionProjection`);
			const plan = helper.planBoundaryCompaction(rawProjection, keepRecentTokens);
			const planViaReal = helper.planBoundaryCompaction(realProjection.entries, keepRecentTokens);
			assert.deepEqual(planViaReal, plan, `${name}: same plan from both projections`);
			if (!real) {
				assert.equal(plan, null, `${name}: prepareCompaction refuses, helper refuses`);
				return null;
			}
			assert.ok(plan, `${name}: helper plans what prepareCompaction plans`);
			assert.equal(plan.firstKeptEntryId, real.firstKeptEntryId, `${name}: firstKeptEntryId`);
			assert.deepEqual(plan.messagesToSummarize, real.messagesToSummarize, `${name}: messagesToSummarize`);
			assert.deepEqual(plan.turnPrefixMessages, real.turnPrefixMessages, `${name}: turnPrefixMessages`);
			assert.equal(plan.isSplitTurn, real.isSplitTurn, `${name}: isSplitTurn`);
			assert.equal(plan.previousSummary, real.previousSummary, `${name}: previousSummary`);
			return plan;
		};

		// Split turn: the cut lands on the assistant tool call; the user's ongoing request and
		// its early tool work are the turn prefix, and the recent tool result stays kept.
		const splitBranch = chainEntries([
			entry("u0", "message", { message: { role: "user", content: [{ type: "text", text: "OLD TASK" }] } }),
			entry("a0", "message", { message: { role: "assistant", content: [{ type: "text", text: "old work" }] } }),
			entry("u1", "message", { message: { role: "user", content: [{ type: "text", text: "CURRENT TASK: keep going" }] } }),
			entry("a1", "message", {
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "reading now" },
						{ type: "toolCall", id: "t1", name: "read", arguments: { path: "current.txt" } },
					],
				},
			}),
			entry("r1", "message", {
				message: { role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "x".repeat(40000) }] },
			}),
		]);
		const splitPlan = compare("split turn", splitBranch, 5000);
		assert.ok(splitPlan, "split fixture plans");
		assert.equal(splitPlan.isSplitTurn, true);
		assert.equal(splitPlan.firstKeptEntryId, "a1");
		assert.match(helper.serializeConversationForSummary(splitPlan.messagesToSummarize), /OLD TASK/);
		assert.match(helper.serializeConversationForSummary(splitPlan.turnPrefixMessages), /CURRENT TASK/);
		assert.ok(
			splitBranch.slice(splitBranch.findIndex((e: any) => e.id === splitPlan.firstKeptEntryId)).some((e: any) =>
				JSON.stringify(e).includes("current.txt"),
			),
			"the ongoing turn's kept tool call stays in the kept tail",
		);

		// Recovery omission suffix: a failed assistant attempt replaced with null via context_edit
		// is omitted from the projection; the closed suffix advances the cut past it.
		const recoveryBranch = chainEntries([
			entry("u0", "message", { message: { role: "user", content: [{ type: "text", text: "old" }] } }),
			entry("u1", "message", { message: { role: "user", content: [{ type: "text", text: "y".repeat(40000) }] } }),
			entry("aBad", "message", {
				message: { role: "assistant", content: [{ type: "text", text: "failed attempt" }] },
			}),
			entry("editBad", "context_edit", { targetId: "aBad", replacement: null }),
		]);
		const recoveryPlan = compare("recovery omission", recoveryBranch, 5000);
		assert.ok(recoveryPlan, "recovery fixture plans");
		assert.equal(recoveryPlan.firstKeptEntryId, realCompaction.prepareCompaction(recoveryBranch, {
			...realPi.DEFAULT_COMPACTION_SETTINGS,
			keepRecentTokens: 5000,
		}).firstKeptEntryId);
		assert.ok(
			!JSON.stringify(recoveryPlan.messagesToSummarize.concat(recoveryPlan.turnPrefixMessages)).includes("failed attempt"),
			"the omitted attempt is not summarized",
		);

		// Recovery omission suffix whose budget crossing is exactly at startIndex: the crossing
		// entry is still examined (i >= startIndex), so the cut advances past the omitted attempt.
		const recoveryAtStart = chainEntries([
			entry("u0", "message", {
				message: { role: "user", content: [{ type: "text", text: "q".repeat(40000) }] },
			}),
			entry("aBad", "message", {
				message: { role: "assistant", content: [{ type: "text", text: "bad attempt" }] },
			}),
			entry("editBad", "context_edit", { targetId: "aBad", replacement: null }),
		]);
		const recoveryStartPlan = compare("recovery at start", recoveryAtStart, 5000);
		assert.ok(recoveryStartPlan);
		assert.equal(recoveryStartPlan.firstKeptEntryId, "aBad");
		assert.equal(recoveryStartPlan.isSplitTurn, true);
		assert.ok(!JSON.stringify(recoveryStartPlan.turnPrefixMessages).includes("bad attempt"));

		// Context edit replacement reaches the summarized history exactly like Pi's projection.
		const editedBranch = chainEntries([
			entry("u0", "message", { message: { role: "user", content: [{ type: "text", text: "original" }] } }),
			entry("a0", "message", { message: { role: "assistant", content: [{ type: "text", text: "answer" }] } }),
			entry("edit0", "context_edit", {
				targetId: "u0",
				replacement: { content: [{ type: "text", text: "EDITED USER INPUT" }] },
			}),
			entry("u1", "message", { message: { role: "user", content: [{ type: "text", text: "z".repeat(40000) }] } }),
			entry("a1", "message", { message: { role: "assistant", content: [{ type: "text", text: "latest" }] } }),
		]);
		const editedPlan = compare("context edit", editedBranch, 5000);
		assert.ok(editedPlan);
		const editedText = JSON.stringify(editedPlan.messagesToSummarize.concat(editedPlan.turnPrefixMessages));
		assert.equal(editedText.includes("EDITED USER INPUT"), true);
		assert.equal(editedText.includes("original"), false);

		// System messages are prompt state, filtered out of the summarized messages like Pi.
		const systemBranch = chainEntries([
			entry("sys0", "message", { message: { role: "system", content: "prompt state" } }),
			entry("u0", "message", { message: { role: "user", content: [{ type: "text", text: "question" }] } }),
			entry("a0", "message", { message: { role: "assistant", content: [{ type: "text", text: "answer" }] } }),
			entry("u1", "message", { message: { role: "user", content: [{ type: "text", text: "w".repeat(40000) }] } }),
			entry("a1", "message", { message: { role: "assistant", content: [{ type: "text", text: "after" }] } }),
		]);
		const systemPlan = compare("system messages", systemBranch, 5000);
		assert.ok(systemPlan);
		assert.equal(JSON.stringify(systemPlan.messagesToSummarize).includes("prompt state"), false);

		// A prior compaction entry contributes its previous summary and retained tail exactly.
		const priorBranch = chainEntries([
			entry("u0", "message", { message: { role: "user", content: [{ type: "text", text: "very old" }] } }),
			entry("a0", "message", { message: { role: "assistant", content: [{ type: "text", text: "very old answer" }] } }),
			entry("u1", "message", { message: { role: "user", content: [{ type: "text", text: "kept old" }] } }),
			entry("a1", "message", { message: { role: "assistant", content: [{ type: "text", text: "kept answer" }] } }),
			entry("c1", "compaction", {
				summary: "PRIOR SUMMARY",
				firstKeptEntryId: "u1",
				tokensBefore: 1000,
			}),
			entry("u2", "message", { message: { role: "user", content: [{ type: "text", text: "v".repeat(40000) }] } }),
			entry("a2", "message", { message: { role: "assistant", content: [{ type: "text", text: "recent" }] } }),
		]);
		const priorPlan = compare("prior compaction", priorBranch, 5000);
		assert.ok(priorPlan);
		assert.equal(priorPlan.previousSummary, "PRIOR SUMMARY");
		assert.equal(priorPlan.firstKeptEntryId, "u2");
	});

	test("keepRecentTokens is an explicit policy: another budget moves the cut like the runtime", () => {
		const branch = chainEntries([
			entry("u0", "message", { message: { role: "user", content: [{ type: "text", text: "a".repeat(4000) }] } }),
			entry("a0", "message", { message: { role: "assistant", content: [{ type: "text", text: "b".repeat(4000) }] } }),
			entry("u1", "message", { message: { role: "user", content: [{ type: "text", text: "c".repeat(4000) }] } }),
			entry("a1", "message", { message: { role: "assistant", content: [{ type: "text", text: "d".repeat(4000) }] } }),
			entry("u2", "message", { message: { role: "user", content: [{ type: "text", text: "e".repeat(4000) }] } }),
			entry("a2", "message", { message: { role: "assistant", content: [{ type: "text", text: "f".repeat(4000) }] } }),
		]);
		const projection = helper.projectBranchEntries(branch);
		const small = helper.planBoundaryCompaction(projection, 1000);
		const large = helper.planBoundaryCompaction(projection, 3800);
		assert.ok(small && large);
		assert.notEqual(small.firstKeptEntryId, large.firstKeptEntryId, "different budgets cut at different entries");
		for (const keepRecentTokens of [1000, 3800]) {
			const real = realCompaction.prepareCompaction(branch, { ...realPi.DEFAULT_COMPACTION_SETTINGS, keepRecentTokens });
			const plan = helper.planBoundaryCompaction(projection, keepRecentTokens);
			assert.equal(plan?.firstKeptEntryId, real.firstKeptEntryId, `budget ${keepRecentTokens}`);
			assert.deepEqual(plan?.messagesToSummarize, real.messagesToSummarize);
		}
	});

	test("boundaryProjection uses the session manager's real projection when present", () => {
		const branch = syntheticBranch();
		const projection = realPi.buildSessionProjection(branch);
		const viaManager = helper.boundaryProjection({
			sessionManager: { buildSessionProjection: () => projection, getBranch: () => branch },
		});
		assert.equal(viaManager, projection.entries);
		const viaBranch = helper.boundaryProjection({ sessionManager: { getBranch: () => branch } });
		assert.deepEqual(
			viaBranch.map((e: any) => e.sourceEntry.id),
			helper.projectBranchEntries(branch).map((e: any) => e.sourceEntry.id),
		);
		assert.deepEqual(helper.boundaryProjection({}), []);
	});
});


describe("compaction-boundary helper: unit rules (offline, no real runtime needed)", () => {
	const entry = (id: string, type: string, extra: Record<string, unknown> = {}) => ({ id, type, ...extra });

	test("the prompt constants carry the exact format text", () => {
		assert.equal(
			helper.SUMMARIZATION_SYSTEM_PROMPT,
			"You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.\n\n" +
				"Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.",
		);
		assert.equal(
			helper.BOUNDARY_SUMMARY_PROMPT,
			"Create a checkpoint of the conversation above. Do not continue it. Answer with plain text only, " +
				"using exactly these headings:\n\n" +
				"## Goal\n## Constraints & Preferences\n## Progress\n### Done\n### In Progress\n### Blocked\n" +
				"## Key Decisions\n## Next Steps\n## Critical Context\n\n" +
				"Keep the user's task and agreements, what is done and what is still open, and any file paths, " +
				"commands, identifiers or numbers needed to continue. Do not invent facts.",
		);
	});

	test("isCutPointMessage knows the cut roles, never a tool result", () => {
		for (const role of ["user", "assistant", "bashExecution", "custom", "branchSummary", "compactionSummary"]) {
			assert.equal(helper.isCutPointMessage({ role }), true, role);
		}
		for (const role of ["toolResult", "system", "other", ""]) {
			assert.equal(helper.isCutPointMessage({ role }), false, role);
		}
		assert.equal(helper.isCutPointMessage(null), false);
		assert.equal(helper.isCutPointMessage(undefined), false);
	});

	test("estimateMessageTokens estimates every message shape like Pi (chars/4, ceil)", () => {
		assert.equal(helper.estimateMessageTokens(null), 0);
		assert.equal(helper.estimateMessageTokens(undefined), 0);
		// user/custom/toolResult content: string or text/image blocks; anything else is zero.
		assert.equal(helper.estimateMessageTokens({ role: "user", content: "abcdefg" }), 2);
		assert.equal(helper.estimateMessageTokens({ role: "user", content: "abc" }), 1);
		assert.equal(helper.estimateMessageTokens({ role: "custom", content: 42 }), 0);
		assert.equal(
			helper.estimateMessageTokens({
				role: "user",
				content: [{ type: "text", text: "abc" }, { type: "image" }, { type: "other" }, null],
			}),
			1201,
		);
		// system: content chars + string section lengths + toolsAdded JSON.
		assert.equal(
			helper.estimateMessageTokens({
				role: "system",
				content: "abcde",
				sections: { a: "dd", b: undefined, c: 5 },
				toolsAdded: { x: 1 },
			}),
			4,
		);
		assert.equal(helper.estimateMessageTokens({ role: "system", content: "abcd" }), 1);
		// assistant: text + thinking + tool call name/arguments; other blocks ignored.
		assert.equal(
			helper.estimateMessageTokens({
				role: "assistant",
				content: [
					{ type: "text", text: "aaaa" },
					{ type: "thinking", thinking: "bb" },
					{ type: "toolCall", name: "read", arguments: { path: "a" } },
					{ type: "image" },
				],
			}),
			6,
		);
		assert.equal(helper.estimateMessageTokens({ role: "assistant", content: [{ type: "text", text: "abcd" }] }), 1);
		// bashExecution: excluded from context counts zero; otherwise command + output.
		assert.equal(helper.estimateMessageTokens({ role: "bashExecution", command: "ls", output: "hidden", excludeFromContext: true }), 0);
		assert.equal(helper.estimateMessageTokens({ role: "bashExecution", command: "ls", output: "abc" }), 2);
		// branch/compaction summaries count their summary text.
		assert.equal(helper.estimateMessageTokens({ role: "branchSummary", summary: "12345678" }), 2);
		assert.equal(helper.estimateMessageTokens({ role: "compactionSummary", summary: "abcd" }), 1);
		assert.equal(helper.estimateMessageTokens({ role: "unknown", content: "abcdefgh" }), 0);
	});

	test("projectBranchEntries maps every entry type and drops summarized history", () => {
		assert.deepEqual(helper.projectBranchEntries(null), []);
		assert.deepEqual(helper.projectBranchEntries("not a branch"), []);
		const message = { role: "user", content: [{ type: "text", text: "hi" }] };
		const plain = [
			entry("m1", "message", { message }),
			entry("cm1", "custom_message", { content: "note" }),
			entry("bs1", "branch_summary", { summary: "branch text" }),
			entry("meta", "model_change"),
		];
		const projected = helper.projectBranchEntries(plain);
		assert.deepEqual(
			projected.map((e: any) => [e.sourceEntry.id, e.messages]),
			[
				["m1", [message]],
				[
					"cm1",
					[
						{
							role: "custom",
							customType: undefined,
							content: "note",
							display: undefined,
							details: undefined,
							timestamp: NaN,
						},
					],
				],
				["bs1", [{ role: "branchSummary", summary: "branch text", fromId: undefined, timestamp: NaN }]],
				["meta", []],
			],
		);
		// A compaction entry without a summary projects an empty summary.
		assert.deepEqual(
			helper.projectBranchEntries([entry("c2", "compaction")]).map((e: any) => e.messages),
			[[{ role: "compactionSummary", summary: undefined, tokensBefore: undefined, timestamp: NaN }]],
		);

		// With a compaction the projection is [compaction, kept tail from firstKeptEntryId, later entries];
		// a system message in the kept tail is skipped and earlier history is dropped.
		const branch = [
			entry("u0", "message", { message: { role: "user", content: "old" } }),
			entry("a0", "message", { message: { role: "assistant", content: [] } }),
			entry("u1", "message", { message: { role: "user", content: "kept" } }),
			entry("sys", "message", { message: { role: "system", content: "s" } }),
			entry("cm", "custom_message", { content: "kept note" }),
			entry("c1", "compaction", { summary: "prev", firstKeptEntryId: "u1" }),
			entry("u2", "message", { message: { role: "user", content: "after" } }),
			entry("c2", "compaction", { summary: "newest", firstKeptEntryId: "u2" }),
			entry("u3", "message", { message: { role: "user", content: "last" } }),
		];
		assert.deepEqual(
			helper.projectBranchEntries(branch).map((e: any) => e.sourceEntry.id),
			["c2", "u2", "u3"],
		);
		// One compaction: its kept tail starts at firstKeptEntryId, skips a system message, keeps a
		// custom message and drops everything before the kept boundary.
		const single = [
			entry("u0", "message", { message: { role: "user", content: "old" } }),
			entry("a0", "message", { message: { role: "assistant", content: [] } }),
			entry("u1", "message", { message: { role: "user", content: "kept" } }),
			entry("sys", "message", { message: { role: "system", content: "s" } }),
			entry("cm", "custom_message", { content: "kept note" }),
			entry("c1", "compaction", { summary: "prev", firstKeptEntryId: "u1" }),
			entry("u2", "message", { message: { role: "user", content: "after" } }),
		];
		assert.deepEqual(
			helper.projectBranchEntries(single).map((e: any) => [e.sourceEntry.id, e.messages]),
			[
				["c1", [{ role: "compactionSummary", summary: "prev", tokensBefore: undefined, timestamp: NaN }]],
				["u1", [{ role: "user", content: "kept" }]],
				[
					"cm",
					[
						{
							role: "custom",
							customType: undefined,
							content: "kept note",
							display: undefined,
							details: undefined,
							timestamp: NaN,
						},
					],
				],
				["u2", [{ role: "user", content: "after" }]],
			],
		);
	});

	test("boundaryProjection prefers the session manager's projection and falls back safely", () => {
		const entryRow = { id: "u1", type: "message", message: { role: "user", content: "x" } };
		assert.deepEqual(helper.boundaryProjection(undefined), []);
		assert.deepEqual(helper.boundaryProjection({}), []);
		const projectedEntries = [{ sourceEntry: entryRow, messages: [entryRow.message] }];
		assert.equal(
			helper.boundaryProjection({
				sessionManager: {
					buildSessionProjection: () => ({ entries: projectedEntries }),
					getBranch: () => [entryRow],
				},
			}),
			projectedEntries,
		);
		// Non-array entries or a missing result fall back to the branch projection.
		for (const result of [{ entries: "bad" }, undefined, {}]) {
			assert.deepEqual(
				helper
					.boundaryProjection({
						sessionManager: { buildSessionProjection: () => result, getBranch: () => [entryRow] },
					})
					.map((e: any) => e.sourceEntry.id),
				["u1"],
			);
		}
		assert.deepEqual(
			helper
				.boundaryProjection({ sessionManager: { getBranch: () => [entryRow] } })
				.map((e: any) => e.sourceEntry.id),
			["u1"],
		);
		assert.deepEqual(helper.boundaryProjection({ sessionManager: {} }), []);
	});

	test("findCutIndex follows Pi's cut rule exactly", () => {
		const user = (id: string, chars: number, tokens = chars) => ({
			sourceEntry: { id, type: "message" },
			messages: [{ role: "user", content: [{ type: "text", text: "x".repeat(chars) }] }],
		});
		const assistant = (id: string, chars: number) => ({
			sourceEntry: { id, type: "message" },
			messages: [{ role: "assistant", content: [{ type: "text", text: "x".repeat(chars) }] }],
		});
		const tool = (id: string, chars: number) => ({
			sourceEntry: { id, type: "message" },
			messages: [{ role: "toolResult", toolCallId: "t", content: [{ type: "text", text: "x".repeat(chars) }] }],
		});
		const meta = (id: string) => ({ sourceEntry: { id, type: "label" }, messages: [] });

		// No valid cut point at all.
		assert.equal(helper.findCutIndex([tool("r0", 400), meta("m0")], 0, 10), -1);
		// Budget never reached: keep from the first valid cut point.
		assert.equal(helper.findCutIndex([user("u0", 4), assistant("a0", 4)], 0, 20000), 0);
		// Exact budget triggers (>=): crossing at the second cut point cuts there, not at the first.
		assert.equal(helper.findCutIndex([user("u0", 4), user("u1", 40), meta("m1")], 0, 10), 1);
		// find() picks the closest cut point at or after the crossing index.
		assert.equal(helper.findCutIndex([assistant("a0", 4), user("u1", 40), assistant("a2", 4), assistant("a3", 4)], 0, 11), 1);
		// No cut point at or after the crossing entry (trailing tool result): the last cut point wins.
		assert.equal(helper.findCutIndex([user("u0", 4), assistant("a1", 4), tool("r2", 200)], 0, 5), 1);
		// Adjacent zero-message metadata before the cut is skipped.
		assert.equal(helper.findCutIndex([user("u0", 4), meta("m1"), meta("m2"), user("u1", 40)], 0, 10), 1);
		// A compaction entry before the cut stops the metadata skip — both with and without
		// projected messages of its own.
		const compactionEntry = {
			sourceEntry: { id: "c1", type: "compaction", summary: "s" },
			messages: [{ role: "compactionSummary", summary: "s" }],
		};
		assert.equal(helper.findCutIndex([compactionEntry, meta("m1"), user("u1", 40)], 0, 10), 1);
		const emptyCompactionEntry = { sourceEntry: { id: "c0", type: "compaction" }, messages: [] };
		assert.equal(helper.findCutIndex([emptyCompactionEntry, meta("m1"), user("u1", 40)], 0, 10), 1);
		// Cutting at startIndex never walks backwards past it.
		assert.equal(helper.findCutIndex([user("u0", 40)], 0, 5), 0);
		// A compaction entry's own summary is never a cut point, even when it carries the tokens
		// that cross the budget; the cut lands on the later valid cut point.
		const bigCompaction = {
			sourceEntry: { id: "c1", type: "compaction", summary: "s" },
			messages: [{ role: "compactionSummary", summary: "s".repeat(40) }],
		};
		assert.equal(helper.findCutIndex([bigCompaction, user("u1", 4)], 0, 5), 1);
		// Empty-message entries add zero tokens while walking back.
		assert.equal(
			helper.findCutIndex([compactionEntry, { sourceEntry: { id: "e0", type: "message" }, messages: [{ role: "user", content: "" }] }, user("u1", 40)], 0, 10),
			2,
		);
	});

	test("planBoundaryCompaction handles compaction boundaries and prior summaries", () => {
		const user = (id: string, chars: number) => ({
			sourceEntry: { id, type: "message" },
			messages: [{ role: "user", content: [{ type: "text", text: "x".repeat(chars) }] }],
		});
		const assistant = (id: string, chars: number) => ({
			sourceEntry: { id, type: "message" },
			messages: [{ role: "assistant", content: [{ type: "text", text: "x".repeat(chars) }] }],
		});
		const tool = (id: string, chars: number) => ({
			sourceEntry: { id, type: "message" },
			messages: [{ role: "toolResult", toolCallId: "t", content: [{ type: "text", text: "x".repeat(chars) }] }],
		});
		const compaction = (summary: string, withMessage: boolean) => ({
			sourceEntry: { id: "c1", type: "compaction", summary },
			messages: withMessage ? [{ role: "compactionSummary", summary }] : [],
		});

		assert.equal(helper.planBoundaryCompaction([]), null);
		// Branch/projection already ending in a compaction entry.
		assert.equal(helper.planBoundaryCompaction([compaction("done", true)]), null);
		// A trailing compaction entry with empty projected messages must still refuse: without the
		// guard a usable cut exists earlier in the projection.
		assert.equal(
			helper.planBoundaryCompaction([
				user("u0", 4),
				assistant("a0", 4),
				tool("r0", 200),
				user("u1", 4),
				{ sourceEntry: { id: "c2", type: "compaction", summary: "done" }, messages: [] },
			], 10),
			null,
		);
		// No valid cut point (only tool results).
		assert.equal(helper.planBoundaryCompaction([tool("r0", 400)]), null);
		// Nothing before the first kept cut point (short session).
		assert.equal(helper.planBoundaryCompaction([user("u0", 4), assistant("a1", 4)]), null);
		// A cut point without an entry id cannot name firstKeptEntryId.
		assert.equal(
			helper.planBoundaryCompaction([
				{ sourceEntry: { type: "message" }, messages: [{ role: "user", content: "x".repeat(40) }] },
				{ sourceEntry: { type: "message" }, messages: [{ role: "assistant", content: [{ type: "text", text: "y" }] }] },
			], 1),
			null,
		);

		// Normal cut: older span summarized, the recent turn kept.
		const plan = helper.planBoundaryCompaction([user("u0", 4), assistant("a0", 4), tool("r0", 200), user("u1", 4), assistant("a1", 4)], 5);
		assert.deepEqual(plan, {
			firstKeptEntryId: "u1",
			messagesToSummarize: [
				{ role: "user", content: [{ type: "text", text: "xxxx" }] },
				{ role: "assistant", content: [{ type: "text", text: "xxxx" }] },
				{ role: "toolResult", toolCallId: "t", content: [{ type: "text", text: "x".repeat(200) }] },
			],
			turnPrefixMessages: [],
			isSplitTurn: false,
		});
		assert.equal("previousSummary" in (plan as any), false, "no previousSummary key without a prior compaction");

		// A prior compaction with a projected summary contributes previousSummary and its own boundaryStart.
		const withPrev = [
			compaction("earlier summary", true),
			user("u0", 4),
			assistant("a0", 4),
			tool("r0", 200),
			user("u1", 4),
			assistant("a1", 4),
		];
		const planPrev = helper.planBoundaryCompaction(withPrev, 5);
		assert.equal(planPrev?.firstKeptEntryId, "u1");
		assert.equal(planPrev?.previousSummary, "earlier summary");
		assert.deepEqual(planPrev?.messagesToSummarize, withPrev.slice(1, 4).flatMap((e: any) => e.messages));

		// A compaction source inside the summarized span contributes no messages, and system messages
		// are filtered while malformed entries/messages stay safe.
		const manual = [
			{ sourceEntry: { id: "cp", type: "compaction", summary: "prev" }, messages: [{ role: "compactionSummary", summary: "prev" }] },
			user("u0", 4),
			{
				sourceEntry: { id: "mid", type: "compaction", summary: "mid" },
				messages: [{ role: "compactionSummary", summary: "mid" }],
			},
			{
				sourceEntry: { id: "sysAndUser", type: "message" },
				messages: [
					{ role: "system", content: "drop" },
					{ role: "user", content: "keep" },
				],
			},
			{ messages: [{ role: "user", content: "no source" }, null] },
			user("u1", 40),
		];
		const manualPlan = helper.planBoundaryCompaction(manual as any, 5);
		assert.ok(manualPlan);
		assert.equal(manualPlan.firstKeptEntryId, "u1");
		const flat = manualPlan.messagesToSummarize;
		assert.equal(flat.some((m: any) => m?.role === "compactionSummary"), false, "compaction sources contribute no messages");
		assert.equal(flat.some((m: any) => m?.role === "system"), false, "system messages are filtered");
		assert.equal(flat.some((m: any) => m?.content === "keep"), true);
		assert.equal(flat.some((m: any) => m === null), true, "null messages survive the system filter");
		assert.equal(flat.some((m: any) => m?.content === "no source"), true);
		// A projected entry without sourceEntry cannot name firstKeptEntryId.
		assert.equal(helper.planBoundaryCompaction([{ messages: [{ role: "user", content: "x".repeat(40) }] } as any], 5), null);

		// A compaction entry whose projected messages are empty does not count as the previous compaction.
		const emptyPrev = [compaction("not projected", false), tool("r0", 200), user("u1", 4), assistant("a1", 4)];
		const planEmptyPrev = helper.planBoundaryCompaction(emptyPrev, 5);
		assert.equal(planEmptyPrev?.firstKeptEntryId, "u1");
		assert.equal("previousSummary" in (planEmptyPrev as any), false);
		assert.deepEqual(planEmptyPrev?.messagesToSummarize, emptyPrev[1].messages);
	});

	test("serializeConversationForSummary matches Pi's shape and truncates tool results", () => {
		assert.equal(helper.serializeConversationForSummary([]), "");
		assert.equal(
			helper.serializeConversationForSummary([
				{ role: "user", content: "plain question" },
				{ role: "user", content: [null, { type: "text", text: "a" }, { type: "text", text: "b" }] },
				{ role: "user", content: 42 },
				{ role: "user", content: "" },
				{ role: "custom", content: "custom note" },
				{ role: "custom" },
				{ role: "branchSummary", summary: "branch text" },
				{ role: "compactionSummary" },
			]),
			"[User]: plain question\n\n[User]: ab\n\n[User]: custom note\n\n" +
				"[User]: The following is a summary of a branch that this conversation came back from:\n\n<summary>\nbranch text</summary>\n\n" +
				"[User]: The conversation history before this point was compacted into the following summary:\n\n<summary>\nundefined\n</summary>",
		);
		assert.equal(
			helper.serializeConversationForSummary([
				{
					role: "assistant",
					content: [
						{ type: "text", text: "looking" },
						{ type: "toolCall", name: "read", arguments: { path: "a.txt", limit: 5 } },
						{ type: "toolCall", name: "grep", arguments: { pattern: "x" } },
					],
				},
				{ role: "assistant", content: [{ type: "thinking", thinking: "hmm" }] },
				{ role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: undefined }] },
				{ role: "assistant", content: [{ type: "text", text: "only text" }] },
			]),
			'[Assistant]: looking\n\n[Assistant tool calls]: read(path="a.txt", limit=5); grep(pattern="x")\n\n' +
				"[Assistant tool calls]: bash()\n\n[Assistant]: only text",
		);
		const exact = "z".repeat(2000);
		assert.equal(
			helper.serializeConversationForSummary([{ role: "toolResult", content: [{ type: "text", text: exact }] }]),
			`[Tool result]: ${exact}`,
		);
		const over = "z".repeat(2001);
		assert.equal(
			helper.serializeConversationForSummary([{ role: "toolResult", content: [{ type: "text", text: over }] }]),
			`[Tool result]: ${"z".repeat(2000)}\n\n[... 1 more characters truncated]`,
		);
		assert.equal(helper.serializeConversationForSummary([{ role: "toolResult", content: "" }]), "");
	});

	test("summarizeBoundary sends split-turn prefix and visible Bash output in one request", async () => {
		const requests: any[] = [];
		const ctx = {
			model: { id: "m", contextWindow: 100000 },
			modelRegistry: {
				streamSimple(model: any, request: any, options: any) {
					requests.push({ model, request, options });
					return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "S" }] }) };
				},
			},
		};
		const plan = {
			firstKeptEntryId: "a1",
			messagesToSummarize: [
				{ role: "user", content: [{ type: "text", text: "OLD HISTORY" }] },
				{ role: "bashExecution", command: "ls", output: "visible-bash-output", timestamp: 1 },
			],
			turnPrefixMessages: [{ role: "user", content: [{ type: "text", text: "CURRENT ONGOING TASK" }] }],
			isSplitTurn: true,
		};
		assert.deepEqual(await helper.summarizeBoundary(ctx, plan), { ok: true, summary: "S" });
		const prompt = requests[0].request.messages[0].content[0].text;
		assert.match(prompt, /\[User\]: OLD HISTORY/);
		assert.match(prompt, /Ran `ls`/);
		assert.match(prompt, /visible-bash-output/);
		assert.match(prompt, /\[User\]: CURRENT ONGOING TASK/);
		assert.ok(
			prompt.includes(`visible-bash-output\n${"```"}\n\n${helper.BOUNDARY_SPLIT_TURN_MARKER}[User]: CURRENT ONGOING TASK`),
			"history and the split-turn prefix are separated by the unambiguous marker",
		);
		assert.ok(prompt.includes(helper.BOUNDARY_SPLIT_TURN_INSTRUCTION), "a separate instruction names the ongoing request");
		assert.match(
			prompt,
			/The section after \*\*Turn Context \(split turn — ongoing request\):\*\* is the beginning of the still ongoing request, not earlier history\./,
		);
		assert.match(prompt, /Preserve the current request, agreements and progress shown there separately in the summary so the work continues\./);
		assert.doesNotMatch(
			prompt,
			/visible-bash-output\n```\n\n\[User\]: CURRENT ONGOING TASK\n\n/,
			"the prefix is not indistinguishable from regular history",
		);
		assert.equal(requests[0].options.maxTokens, helper.SUMMARY_OUTPUT_RESERVE_TOKENS);
		assert.equal(requests.length, 1, "one request carries history, Bash output and the split-turn prefix");
	});

	test("a split-turn request differs semantically from a normal history request with the same messages", async () => {
		const requests: string[] = [];
		const ctx = {
			model: { id: "m", contextWindow: 100000 },
			modelRegistry: {
				streamSimple(_model: any, request: any) {
					requests.push(request.messages[0].content[0].text);
					return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "S" }] }) };
				},
			},
		};
		const message = { role: "user", content: [{ type: "text", text: "SAME MESSAGE" }] };
		const normalPlan = { firstKeptEntryId: "u1", messagesToSummarize: [message], turnPrefixMessages: [], isSplitTurn: false };
		const splitPlan = { firstKeptEntryId: "u1", messagesToSummarize: [], turnPrefixMessages: [message], isSplitTurn: true };
		assert.deepEqual(await helper.summarizeBoundary(ctx, normalPlan), { ok: true, summary: "S" });
		assert.deepEqual(await helper.summarizeBoundary(ctx, splitPlan), { ok: true, summary: "S" });
		const [normal, split] = requests;
		assert.equal(normal.includes("[User]: SAME MESSAGE"), true);
		assert.equal(split.includes("[User]: SAME MESSAGE"), true);
		assert.equal(split.includes(helper.BOUNDARY_SPLIT_TURN_MARKER), true, "split request marks the ongoing prefix");
		assert.equal(split.includes(helper.BOUNDARY_SPLIT_TURN_INSTRUCTION), true, "split request instructs ongoing preservation");
		assert.equal(normal.includes(helper.BOUNDARY_SPLIT_TURN_MARKER), false);
		assert.equal(normal.includes(helper.BOUNDARY_SPLIT_TURN_INSTRUCTION), false);
		assert.notEqual(normal, split, "same messages still yield a semantically different request");
		// The request builder itself differs for the same transcript text when told it is a split turn.
		const sameNormal = helper.buildBoundarySummaryRequest("SAME TRANSCRIPT");
		const sameSplit = helper.buildBoundarySummaryRequest("SAME TRANSCRIPT", undefined, true);
		assert.equal(sameSplit.messages[0].content[0].text.includes("SAME TRANSCRIPT"), true);
		assert.equal(sameSplit.messages[0].content[0].text.includes(helper.BOUNDARY_SPLIT_TURN_INSTRUCTION), true);
		assert.equal(sameNormal.messages[0].content[0].text.includes(helper.BOUNDARY_SPLIT_TURN_INSTRUCTION), false);

		// isSplitTurn=false keeps ordinary history+prefix formatting even when prefix messages exist.
		await helper.summarizeBoundary(ctx, {
			firstKeptEntryId: "u1",
			messagesToSummarize: [message],
			turnPrefixMessages: [{ role: "user", content: [{ type: "text", text: "PREFIX ONLY" }] }],
			isSplitTurn: false,
		});
		const normalPrefix = requests.at(-1)!;
		assert.equal(normalPrefix.includes(helper.BOUNDARY_SPLIT_TURN_MARKER), false);
		assert.equal(normalPrefix.includes(helper.BOUNDARY_SPLIT_TURN_INSTRUCTION), false);
		assert.match(normalPrefix, /\[User\]: SAME MESSAGE\n\n\[User\]: PREFIX ONLY/, "normal chunks keep the blank-line separator");

		// isSplitTurn=true without a non-empty prefix is not treated as a split-turn request.
		await helper.summarizeBoundary(ctx, {
			firstKeptEntryId: "u1",
			messagesToSummarize: [message],
			turnPrefixMessages: [],
			isSplitTurn: true,
		});
		const emptyPrefix = requests.at(-1)!;
		assert.equal(emptyPrefix.includes(helper.BOUNDARY_SPLIT_TURN_MARKER), false);
		assert.equal(emptyPrefix.includes(helper.BOUNDARY_SPLIT_TURN_INSTRUCTION), false);

		// Split turn with empty history starts directly with the marker (no leading empty part).
		await helper.summarizeBoundary(ctx, {
			firstKeptEntryId: "u1",
			messagesToSummarize: [],
			turnPrefixMessages: [message],
			isSplitTurn: true,
		});
		const prefixOnly = requests.at(-1)!;
		assert.equal(
			prefixOnly.startsWith(`<conversation>\n${helper.BOUNDARY_SPLIT_TURN_MARKER}[User]: SAME MESSAGE`),
			true,
			"empty history is filtered out before joining the split prefix",
		);
	});

	test("buildBoundarySummaryRequest carries the transcript, previous summary and format prompt", () => {
		const request = helper.buildBoundarySummaryRequest("TRANSCRIPT");
		assert.equal(request.systemPrompt, helper.SUMMARIZATION_SYSTEM_PROMPT);
		assert.equal(request.messages.length, 1);
		assert.equal(request.messages[0].role, "user");
		assert.equal(request.messages[0].content.length, 1);
		assert.equal(request.messages[0].content[0].type, "text");
		assert.equal(typeof request.messages[0].timestamp, "number");
		assert.equal(
			request.messages[0].content[0].text,
			`<conversation>\nTRANSCRIPT\n</conversation>\n\n${helper.BOUNDARY_SUMMARY_PROMPT}`,
		);
		const withPrev = helper.buildBoundarySummaryRequest("T", "PREV");
		assert.equal(
			withPrev.messages[0].content[0].text,
			`<conversation>\nT\n</conversation>\n\n<previous-summary>\nPREV\n</previous-summary>\n\n${helper.BOUNDARY_SUMMARY_PROMPT}`,
		);
		const emptyPrev = helper.buildBoundarySummaryRequest("T", "");
		assert.equal(emptyPrev.messages[0].content[0].text, helper.buildBoundarySummaryRequest("T").messages[0].content[0].text);
		const split = helper.buildBoundarySummaryRequest("T", "P", true);
		assert.equal(
			split.messages[0].content[0].text,
			`<conversation>\nT\n</conversation>\n\n<previous-summary>\nP\n</previous-summary>\n\n${helper.BOUNDARY_SUMMARY_PROMPT}\n\n${helper.BOUNDARY_SPLIT_TURN_INSTRUCTION}`,
			"split request appends the separate ongoing-turn instruction",
		);
	});

	test("convertToLlmForSummary and estimate edges match Pi for every role shape", () => {
		assert.deepEqual(helper.convertToLlmForSummary([null, { role: "unknown" }]), []);
		const user = { role: "user", content: "u", timestamp: 1 };
		const system = { role: "system", content: "s", timestamp: 2 };
		const assistant = { role: "assistant", content: [{ type: "text", text: "a" }], timestamp: 3 };
		const tool = { role: "toolResult", toolCallId: "t", content: [{ type: "text", text: "r" }], timestamp: 4 };
		assert.deepEqual(helper.convertToLlmForSummary([user, system, assistant, tool]), [user, system, assistant, tool]);
		assert.deepEqual(
			helper.convertToLlmForSummary([{ role: "custom", content: "plain", timestamp: 5 }])[0],
			{ role: "user", content: [{ type: "text", text: "plain" }], timestamp: 5 },
		);
		assert.deepEqual(
			helper.convertToLlmForSummary([{ role: "custom", content: [{ type: "text", text: "arr" }], timestamp: 6 }])[0],
			{ role: "user", content: [{ type: "text", text: "arr" }], timestamp: 6 },
		);
		const bash = { role: "bashExecution", command: "false", output: "", exitCode: 3, timestamp: 7 };
		const convertedBash = helper.convertToLlmForSummary([bash])[0];
		assert.equal(convertedBash.role, "user");
		assert.match(convertedBash.content[0].text, /Command exited with code 3/);
		assert.equal(
			helper.serializeConversationForSummary([bash]),
			realUtils.serializeConversation(realPi.convertToLlm([bash])),
		);
		const bashNullExit = { role: "bashExecution", command: "true", output: "ok", exitCode: null, timestamp: 8 };
		assert.doesNotMatch(helper.serializeConversationForSummary([bashNullExit]), /exited with code/);
		assert.equal(
			helper.serializeConversationForSummary([bashNullExit]),
			realUtils.serializeConversation(realPi.convertToLlm([bashNullExit])),
		);

		// estimate edges
		assert.equal(helper.estimateMessageTokens({ role: "bashExecution", command: "ls" }), 1);
		assert.equal(helper.estimateMessageTokens({ role: "bashExecution", output: "abc" }), 1);
		assert.equal(helper.estimateMessageTokens({ role: "bashExecution", command: "ls", output: "abc", excludeFromContext: true }), 0);
		assert.equal(helper.estimateMessageTokens({ role: "branchSummary" }), 0);
		assert.equal(helper.estimateMessageTokens({ role: "compactionSummary" }), 0);
		assert.equal(helper.estimateMessageTokens({ role: "assistant" }), 0);
		assert.equal(helper.isTurnStartMessage(null), false);
		for (const role of ["user", "bashExecution", "custom", "branchSummary", "compactionSummary"]) {
			assert.equal(helper.isTurnStartMessage({ role }), true, role);
		}
		for (const role of ["assistant", "toolResult", "system"]) {
			assert.equal(helper.isTurnStartMessage({ role }), false, role);
		}
		// Assistant text blocks join with a newline by default.
		assert.equal(
			helper.serializeConversationForSummary([
				{ role: "assistant", content: [{ type: "text", text: "one" }, { type: "text", text: "two" }] },
			]),
			"[Assistant]: one\ntwo",
		);
		assert.equal(helper.serializeConversationForSummary([{ role: "assistant" }, { role: "system", content: "s" }]), "");
		assert.equal(helper.serializeConversationForSummary([{ role: "toolResult" }]), "");
	});

	test("tool-result truncation never splits a surrogate pair like the real serializer", () => {
		const units = [0x0000, 0xd7ff, 0xd800, 0xd83d, 0xdbff, 0xdc00, 0xde00, 0xdfff, 0xe000];
		for (const high of units) {
			for (const low of units) {
				const text = "x".repeat(1999) + String.fromCharCode(high) + String.fromCharCode(low) + "tail";
				const messages = [{ role: "toolResult", toolCallId: "t", content: [{ type: "text", text }] }];
				assert.equal(
					helper.serializeConversationForSummary(messages),
					realUtils.serializeConversation(realPi.convertToLlm(messages)),
					`truncation at 2000 units matches for high=0x${high.toString(16)} low=0x${low.toString(16)}`,
				);
			}
		}
		// A two-text-block tool result joins without a separator.
		assert.equal(
			helper.serializeConversationForSummary([
				{ role: "toolResult", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] },
			]),
			"[Tool result]: ab",
		);
	});

	test("projectBranchEntries handles missing content, every role edit, system replay and defensive entries", () => {
		const branch = [
			undefined,
			entry("sysNull", "message", { message: { role: "system", content: null } }),
			entry("uNull", "message", { message: { role: "user", content: null } }),
			entry("aNull", "message", { message: { role: "assistant", content: null } }),
			entry("tNull", "message", { message: { role: "toolResult", content: null } }),
			entry("cmEmpty", "custom_message", { customType: "c" }),
			entry("bsEmpty", "branch_summary", { fromId: "uNull" }),
			entry("u0", "message", { message: { role: "user", content: "zero" } }),
			entry("a0", "message", { message: { role: "assistant", content: "one" } }),
			entry("t0", "message", { message: { role: "toolResult", toolCallId: "x", content: [{ type: "text", text: "tr" }] } }),
			entry("custom0", "custom_message", { customType: "c", content: "cu", display: false, timestamp: 2 }),
			entry("bs0", "branch_summary", { summary: "bs", fromId: "a0", timestamp: 3 }),
			entry("sys0", "message", { message: { role: "system", content: "plain sys" } }),
			entry("editUser", "context_edit", { targetId: "u0", replacement: { content: [{ type: "text", text: "ED-U" }] } }),
			entry("editAssistant", "context_edit", { targetId: "a0", replacement: { content: "ED-A" } }),
			entry("editTool", "context_edit", { targetId: "t0", replacement: { content: "ED-T" } }),
			entry("editCustom", "context_edit", { targetId: "custom0", replacement: { content: [{ type: "text", text: "ED-C" }] } }),
			entry("editBs", "context_edit", { targetId: "bs0", replacement: { content: "ignored" } }),
			entry("editSys", "context_edit", { targetId: "sys0", replacement: { content: "ignored" } }),
		];
		const projected = helper.projectBranchEntries(branch);
		const byId = new Map(projected.map((e: any) => [e.sourceEntry?.id, e.messages]));
		assert.deepEqual(byId.get(undefined), []);
		assert.deepEqual(byId.get("sysNull"), [{ role: "system", content: "" }]);
		assert.deepEqual(byId.get("uNull"), [{ role: "user", content: [] }]);
		assert.deepEqual(byId.get("aNull"), [{ role: "assistant", content: [] }]);
		assert.deepEqual(byId.get("tNull"), [{ role: "toolResult", content: [] }]);
		assert.equal(byId.get("cmEmpty")[0].content.length, 0);
		assert.deepEqual(byId.get("bsEmpty"), []);
		const emptyMessage = helper.projectBranchEntries([entry("noMsg", "message", {})]);
		assert.deepEqual(emptyMessage[0].messages, []);
		const customNull = helper.projectBranchEntries([entry("cmNull", "custom_message", { customType: "c", content: null })]);
		assert.deepEqual(customNull[0].messages[0].content, []);
		const customUserNull = helper.projectBranchEntries([entry("uNullRole", "message", { message: { role: "custom", content: null } })]);
		assert.deepEqual(customUserNull[0].messages, [{ role: "custom", content: null }]);
		const compactionWithSystem = helper.projectBranchEntries([
			entry("cSys", "compaction", { summary: "sum", systemMessage: { role: "system", content: "replay" }, timestamp: 1 }),
		]);
		assert.deepEqual(compactionWithSystem[0].messages, [
			{ role: "system", content: "replay" },
			{ role: "compactionSummary", summary: "sum", tokensBefore: undefined, timestamp: 1 },
		]);
		assert.deepEqual(byId.get("u0")[0].content, [{ type: "text", text: "ED-U" }]);
		assert.deepEqual(byId.get("a0")[0].content, [{ type: "text", text: "ED-A" }]);
		assert.deepEqual(byId.get("t0")[0].content, [{ type: "text", text: "ED-T" }]);
		assert.deepEqual(byId.get("custom0")[0].content, [{ type: "text", text: "ED-C" }]);
		assert.equal(byId.get("bs0")[0].role, "branchSummary");
		// Non-string replacements for assistant/toolResult and string replacements for user/custom
		// are preserved verbatim like Pi's projectContextEntry.
		const arrayRepl = [{ type: "text", text: "ARR" }];
		const editCases = helper.projectBranchEntries([
			entry("aR", "message", { message: { role: "assistant", content: [{ type: "text", text: "a" }] } }),
			entry("tR", "message", { message: { role: "toolResult", content: [{ type: "text", text: "t" }] } }),
			entry("uS", "message", { message: { role: "user", content: [{ type: "text", text: "u" }] } }),
			entry("customS", "custom_message", { customType: "c", content: "c" }),
			entry("e1", "context_edit", { targetId: "aR", replacement: { content: arrayRepl } }),
			entry("e2", "context_edit", { targetId: "tR", replacement: { content: arrayRepl } }),
			entry("e3", "context_edit", { targetId: "uS", replacement: { content: "STR" } }),
			entry("e4", "context_edit", { targetId: "customS", replacement: { content: "CSTR" } }),
		]);
		const editedById = new Map(editCases.map((e: any) => [e.sourceEntry?.id, e.messages]));
		assert.deepEqual(editedById.get("aR")[0].content, arrayRepl);
		assert.deepEqual(editedById.get("tR")[0].content, arrayRepl);
		assert.equal(editedById.get("uS")[0].content, "STR");
		assert.equal(editedById.get("custom0"), undefined);
		assert.equal(editedById.get("customS")[0].content, "CSTR");
		assert.equal(byId.get("sys0")[0].content, "plain sys");
		// Replacement null removes only the target; other roles and summaries are untouched.
		const replaced = helper.projectBranchEntries([entry("u1", "message", { message: { role: "user", content: "x" } })]);
		assert.deepEqual(replaced[0].messages, [{ role: "user", content: "x" }]);
		const nullEdited = helper.projectBranchEntries([
			entry("u1", "message", { message: { role: "user", content: "x" } }),
			entry("e1", "context_edit", { targetId: "u1", replacement: null }),
		]);
		assert.deepEqual(nullEdited[0].messages, []);
		// Latest edit wins; edit entries themselves project to nothing.
		const latest = helper.projectBranchEntries([
			entry("u1", "message", { message: { role: "user", content: "x" } }),
			entry("e1", "context_edit", { targetId: "u1", replacement: { content: "first" } }),
			entry("e2", "context_edit", { targetId: "u1", replacement: { content: "second" } }),
		]);
		assert.deepEqual(latest[0].messages[0].content, "second");
		assert.deepEqual(latest[1].messages, []);
		// Older compaction inside the retained tail contributes no messages.
		const retained = helper.projectBranchEntries([
			undefined,
			entry("cOld", "compaction", { summary: "old", firstKeptEntryId: "u1" }),
			undefined,
			entry("sysKept", "message", { message: { role: "system", content: "drop me" } }),
			entry("u1", "message", { message: { role: "user", content: "kept" } }),
			entry("cNew", "compaction", { summary: "new", firstKeptEntryId: "cOld" }),
		]);
		assert.equal(retained[0].sourceEntry.id, "cNew");
		assert.equal(retained[0].messages[0].role, "compactionSummary");
		const retainedIds = retained.map((e: any) => e.sourceEntry?.id);
		assert.equal(retainedIds.includes("sysKept"), false, "system message in kept tail is dropped");
		assert.equal(retainedIds.includes("cOld"), true);
		assert.deepEqual(retained.find((e: any) => e.sourceEntry?.id === "cOld").messages, []);
		assert.equal(retainedIds.includes("u1"), true);
		assert.equal(retainedIds.includes(undefined), true, "undefined kept entry projects as an empty entry");
	});

	test("findProjectedCutPoint covers no-cut, turn starts, recovery suffix variants and metadata skips", () => {
		const mk = (id: string, type: string, role: string, chars = 4) => ({
			sourceEntry: { id, type, message: { role, content: [{ type: "text", text: "x".repeat(chars) }] } },
			messages: [{ role, content: [{ type: "text", text: "x".repeat(chars) }] }],
		});
		const noCut = helper.findProjectedCutPoint([{ sourceEntry: { id: "r", type: "message" }, messages: [{ role: "toolResult", content: "x" }] }], 0, 1, 5);
		assert.deepEqual(noCut, { firstKeptEntryIndex: 0, turnStartIndex: -1, isSplitTurn: false });
		// Turn starts for every start role; assistant cut finds the preceding start role.
		for (const role of ["user", "bashExecution", "custom", "branchSummary", "compactionSummary"]) {
			const entries = [mk("start", role === "user" ? "message" : role === "compactionSummary" ? "compaction" : "message", role, 4), mk("a1", "message", "assistant", 40)];
			if (role === "compactionSummary") entries[0].sourceEntry.type = "message";
			const cp = helper.findProjectedCutPoint(entries as any, 0, 2, 5);
			assert.equal(cp.isSplitTurn, true, role);
			assert.equal(cp.turnStartIndex, 0, role);
			// If the cut starts the turn itself (crossing at the start entry) it is not split.
			const starts = helper.findProjectedCutPoint([entries[0], entries[1]], 0, 2, 1000);
			assert.equal(starts.isSplitTurn, false, role);
			assert.equal(starts.turnStartIndex, -1, role);
		}
		// A compaction entry is never a projected turn start.
		const compactionStart = helper.findProjectedCutPoint(
			[
				{ sourceEntry: { id: "c", type: "compaction", summary: "s" }, messages: [{ role: "compactionSummary", summary: "s" }] },
				mk("a1", "message", "assistant", 40),
			],
			0,
			2,
			5,
		);
		assert.equal(compactionStart.isSplitTurn, false);
		assert.equal(compactionStart.turnStartIndex, -1);

		// Recovery suffix variants: base entries [u0 big, aBad omitted, edit].
		const bigU0 = { sourceEntry: { id: "u0", type: "message", message: { role: "user", content: "x" } }, messages: [{ role: "user", content: [{ type: "text", text: "x".repeat(40000) }] }] };
		const aBad = { sourceEntry: { id: "aBad", type: "message", message: { role: "assistant", content: [{ type: "text", text: "bad" }] } }, messages: [] };
		const editNull = { sourceEntry: { id: "e", type: "context_edit", targetId: "aBad", replacement: null }, messages: [] };
		assert.equal(helper.findProjectedCutPoint([bigU0, aBad, editNull], 0, 3, 5000).firstKeptEntryIndex, 1);
		// Visible suffix entry blocks recovery advance.
		const visibleU = { sourceEntry: { id: "u2", type: "message", message: { role: "user", content: "visible" } }, messages: [{ role: "user", content: "visible" }] };
		assert.equal(helper.findProjectedCutPoint([bigU0, aBad, editNull, visibleU], 0, 4, 5000).firstKeptEntryIndex, 0);
		// External replacement (target is not an omitted suffix id) blocks advance.
		const externalEdit = { sourceEntry: { id: "e2", type: "context_edit", targetId: "other", replacement: { content: "x" } }, messages: [] };
		assert.equal(helper.findProjectedCutPoint([bigU0, aBad, editNull, externalEdit], 0, 4, 5000).firstKeptEntryIndex, 0);
		// Non-null replacement targeting the omitted suffix id does not count as external.
		const localEdit = { sourceEntry: { id: "e3", type: "context_edit", targetId: "aBad", replacement: { content: "x" } }, messages: [] };
		assert.equal(helper.findProjectedCutPoint([bigU0, aBad, localEdit], 0, 3, 5000).firstKeptEntryIndex, 1);
		// A suffix containing a compaction entry blocks advance.
		const suffixCompaction = { sourceEntry: { id: "c9", type: "compaction", summary: "s" }, messages: [] };
		assert.equal(helper.findProjectedCutPoint([bigU0, aBad, editNull, suffixCompaction], 0, 4, 5000).firstKeptEntryIndex, 0);
		// Omitted non-assistant or non-message sources do not trigger the recovery rule.
		const aBadUser = { sourceEntry: { id: "aBad", type: "message", message: { role: "user", content: "x" } }, messages: [] };
		assert.equal(helper.findProjectedCutPoint([bigU0, aBadUser, editNull], 0, 3, 5000).firstKeptEntryIndex, 0);
		const aBadCustom = { sourceEntry: { id: "aBad", type: "custom_message", customType: "c", content: "x" }, messages: [] };
		const editCustom = { sourceEntry: { id: "e", type: "context_edit", targetId: "aBad", replacement: null }, messages: [] };
		assert.equal(helper.findProjectedCutPoint([bigU0, aBadCustom, editCustom], 0, 3, 5000).firstKeptEntryIndex, 0);
		// A zero-token crossing never sets exceededBudget, so no recovery advance.
		const tinyU0 = { sourceEntry: bigU0.sourceEntry, messages: [{ role: "user", content: "small" }] };
		assert.equal(helper.findProjectedCutPoint([tinyU0, aBad, editNull], 0, 3, 5000).firstKeptEntryIndex, 0);
		// Metadata skip stops at compaction boundaries and visible previous entries.
		const meta = { sourceEntry: { id: "m", type: "label" }, messages: [] };
		const smallU = { sourceEntry: { id: "u", type: "message", message: { role: "user", content: "u" } }, messages: [{ role: "user", content: "u" }] };
		const cpMeta = helper.findProjectedCutPoint([bigU0, meta, meta, smallU], 0, 4, 5);
		assert.equal(cpMeta.firstKeptEntryIndex, 0, "metadata after crossing skips back to the first visible entry");
		// Zero-message entry is skipped while walking back.
		const zeroMeta = { sourceEntry: { id: "z", type: "label" }, messages: [] };
		const cpZero = helper.findProjectedCutPoint([bigU0, zeroMeta, smallU], 0, 3, 12);
		assert.ok(Number.isInteger(cpZero.firstKeptEntryIndex));
		// findCutIndex returns -1 with no cut point.
		assert.equal(helper.findCutIndex([{ sourceEntry: { id: "t", type: "message" }, messages: [{ role: "toolResult", content: "x" }] }], 0, 5), -1);
	});

	test("findProjectedCutPoint handles malformed entries and all recovery suffix shapes", () => {
		const bigU0 = {
			sourceEntry: { id: "u0", type: "message", message: { role: "user", content: "x" } },
			messages: [{ role: "user", content: [{ type: "text", text: "x".repeat(40000) }] }],
		};
		const aBad = {
			sourceEntry: { id: "aBad", type: "message", message: { role: "assistant", content: [{ type: "text", text: "bad" }] } },
			messages: [],
		};
		const editNull = { sourceEntry: { id: "e", type: "context_edit", targetId: "aBad", replacement: null }, messages: [] };
		// Missing sourceEntry is treated as non-compaction; mixed messages still count as cut point.
		const malformed = { messages: [{ role: "assistant", content: "a" }, { role: "toolResult", content: "t" }] };
		const withMalformed = helper.findProjectedCutPoint([malformed as any, bigU0], 0, 2, 20000);
		assert.equal(withMalformed.firstKeptEntryIndex, 0, "a mixed-message entry is still a cut point");
		assert.equal(withMalformed.isSplitTurn, false);
		// Same shape with a single message proves some() vs every() on cut points.
		const mixedMessages = {
			sourceEntry: { id: "mix", type: "message" },
			messages: [{ role: "assistant", content: "a" }, { role: "toolResult", content: "t" }],
		};
		const mixedCut = helper.findProjectedCutPoint([mixedMessages, bigU0], 0, 2, 20000);
		assert.equal(mixedCut.firstKeptEntryIndex, 0);
		// A context_edit suffix entry with messages is never intrinsically visible.
		const editWithMessages = {
			sourceEntry: { id: "eVisible", type: "context_edit", targetId: "other", replacement: null },
			messages: [{ role: "user", content: "x" }],
		};
		assert.equal(
			helper.findProjectedCutPoint([bigU0, aBad, editNull, editWithMessages], 0, 4, 5000).firstKeptEntryIndex,
			1,
			"context_edit is context-invisible even with projected messages",
		);
		// A null replacement targeting another id is not an external replacement.
		const editOtherNull = { sourceEntry: { id: "eOtherNull", type: "context_edit", targetId: "other", replacement: null }, messages: [] };
		assert.equal(helper.findProjectedCutPoint([bigU0, aBad, editOtherNull], 0, 3, 5000).firstKeptEntryIndex, 1);
		// A malformed suffix entry without sourceEntry is context-invisible and safe.
		const malformedSuffix = { messages: [] };
		assert.equal(helper.findProjectedCutPoint([bigU0, aBad, editNull, malformedSuffix as any], 0, 4, 5000).firstKeptEntryIndex, 1);
		// Metadata skip walks past a previous entry without sourceEntry.
		const malformedPrevious = { messages: [] };
		const smallUser = {
			sourceEntry: { id: "su", type: "message", message: { role: "user", content: "s" } },
			messages: [{ role: "user", content: "s" }],
		};
		const skipResult = helper.findProjectedCutPoint([smallUser, malformedPrevious as any, bigU0], 0, 3, 5);
		assert.equal(skipResult.firstKeptEntryIndex, 1, "malformed metadata before the cut is skipped");
		// findCutIndex ignores a compaction source that carries a cut-point summary message.
		const compactionOnly = {
			sourceEntry: { id: "co", type: "compaction", summary: "s" },
			messages: [{ role: "compactionSummary", summary: "s" }],
		};
		assert.equal(helper.findCutIndex([compactionOnly], 0, 5), -1);
		assert.equal(
			helper.findCutIndex([smallUser, { sourceEntry: { id: "t", type: "message" }, messages: [{ role: "toolResult", content: "t" }] }], 1, 5),
			-1,
			"startIndex bounds the cut-point search",
		);
		const noSourceCut = { messages: [{ role: "user", content: "u" }] };
		assert.equal(helper.findCutIndex([noSourceCut as any], 0, 5), 0, "malformed entry is still checked without throwing");
		// A suffix label plus a replacement edit targeting that label: label is not in the omitted
		// set, so the replacement is external and blocks advance.
		const label = { sourceEntry: { id: "label", type: "label" }, messages: [] };
		const editLabel = {
			sourceEntry: { id: "eLabel", type: "context_edit", targetId: "label", replacement: { content: "x" } },
			messages: [],
		};
		assert.equal(helper.findProjectedCutPoint([bigU0, aBad, editNull, label as any, editLabel], 0, 5, 5000).firstKeptEntryIndex, 0);
		// Omitted assistant entry that is not intrinsically visible does not trigger recovery.
		const invisibleAssistant = { sourceEntry: { id: "noSource" }, messages: [] };
		const editNoSource = { sourceEntry: { id: "eNoSource", type: "context_edit", targetId: "noSource", replacement: null }, messages: [] };
		assert.equal(
			helper.findProjectedCutPoint([bigU0, invisibleAssistant as any, editNoSource], 0, 3, 5000).firstKeptEntryIndex,
			0,
			"an omitted entry without a visible assistant source does not trigger recovery",
		);
	});

	test("parseBoundarySummary refuses non-object blocks and unknown block types", () => {
		for (const content of [
			[null],
			[{}],
			["x"],
			[{ type: "image" }],
			[{ type: "image", text: "ok" }],
			[{ type: "unknown" }],
			[{ type: "text", text: "ok" }, null],
			[Object.assign(function () {}, { type: "text", text: "ok" })],
		]) {
			assert.equal(helper.parseBoundarySummary({ stopReason: "stop", content }), null, JSON.stringify(content));
		}
	});

	test("summaryRequestFitsModel bounds the request against the window and reserve", () => {
		const request = helper.buildBoundarySummaryRequest("a".repeat(4));
		assert.equal(
			helper.estimateSummaryRequestTokens(request),
			Math.ceil(helper.SUMMARIZATION_SYSTEM_PROMPT.length / 4) + helper.estimateMessageTokens(request.messages[0]),
		);
		const baseRequest = (chars: number) => ({ systemPrompt: "a".repeat(4), messages: [{ role: "user", content: [{ type: "text", text: "b".repeat(chars) }], timestamp: 1 }] });
		// Window 100 -> reserve min(4096, floor(100/4)) = 25 -> limit 75 tokens.
		assert.equal(helper.summaryRequestFitsModel({ contextWindow: 100 }, baseRequest(296)), true, "75 tokens + 25 reserve = 100 fits");
		assert.equal(helper.summaryRequestFitsModel({ contextWindow: 100 }, baseRequest(300)), false, "76 tokens + 25 reserve exceeds");
		assert.equal(helper.summaryRequestFitsModel({ contextWindow: "100" }, baseRequest(4)), false);
		assert.equal(helper.summaryRequestFitsModel({ contextWindow: Number.NaN }, baseRequest(4)), false);
		assert.equal(helper.summaryOutputReserveTokens({ contextWindow: 100 }), 25);
		assert.equal(helper.summaryOutputReserveTokens({ contextWindow: 1_000_000 }), helper.SUMMARY_OUTPUT_RESERVE_TOKENS);
		assert.equal(helper.summaryOutputReserveTokens({ contextWindow: 0 }), 0);
		assert.equal(helper.summaryOutputReserveTokens({ contextWindow: 3 }), 0);
		assert.equal(helper.summaryOutputReserveTokens({ contextWindow: 4 }), 1);
		assert.equal(helper.summaryOutputReserveTokens({ contextWindow: -1 }), 0);
		assert.equal(helper.summaryOutputReserveTokens({ contextWindow: Number.NaN }), 0);
		assert.equal(helper.summaryOutputReserveTokens(undefined), 0);
		assert.equal(helper.summaryRequestFitsModel({ contextWindow: Number.POSITIVE_INFINITY }, baseRequest(4)), false);
		assert.equal(helper.summaryRequestFitsModel(undefined, baseRequest(4)), false);
		assert.equal(helper.summaryRequestFitsModel({ contextWindow: 0 }, baseRequest(4)), false);
		assert.equal(helper.summaryRequestFitsModel({ contextWindow: 0 }, { systemPrompt: "", messages: [] }), false);
		assert.equal(helper.summaryRequestFitsModel({ contextWindow: -1 }, baseRequest(4)), false);
		assert.equal(helper.summaryRequestFitsModel({}, baseRequest(4)), false);
		// Window 40000 -> reserve 4096 (not floor(40000/4)=10000) -> limit 35904.
		assert.equal(helper.summaryRequestFitsModel({ contextWindow: 40000 }, baseRequest(128000 - 4)), true);
		assert.equal(helper.summaryRequestFitsModel({ contextWindow: 40000 }, baseRequest(143616)), false);
	});

	test("parseBoundarySummary accepts only a completed plain-text answer", () => {
		for (const response of [undefined, null, {}, { stopReason: "error" }, { stopReason: "length" }]) {
			assert.equal(helper.parseBoundarySummary(response), null);
		}
		assert.equal(helper.parseBoundarySummary({ stopReason: "stop", content: "text" }), null);
		assert.equal(helper.parseBoundarySummary({ stopReason: "stop" }), null);
		assert.equal(helper.parseBoundarySummary({ stopReason: "stop", content: [] }), null);
		assert.equal(helper.parseBoundarySummary({ stopReason: "stop", content: [{ type: "toolCall" }] }), null);
		assert.equal(
			helper.parseBoundarySummary({ stopReason: "stop", content: [{ type: "text", text: "  " }, { type: "text", text: "" }] }),
			null,
		);
		assert.equal(
			helper.parseBoundarySummary({ stopReason: "stop", content: [{ type: "image" }] }),
			null,
			"non-text blocks are refused",
		);
		assert.equal(
			helper.parseBoundarySummary({ stopReason: "stop", content: [{ type: "text" }, { type: "text", text: "ok" }] }),
			null,
			"a text block without a string text is refused",
		);
		assert.equal(
			helper.parseBoundarySummary({ stopReason: "stop", content: [{ type: "text", text: null }] }),
			null,
			"null text is refused",
		);
		assert.equal(
			helper.parseBoundarySummary({ stopReason: "stop", content: [{ type: "text", text: 42 }] }),
			null,
			"numeric text is refused",
		);
		assert.equal(
			helper.parseBoundarySummary({ stopReason: "stop", content: [{ type: "text", text: { a: 1 } }] }),
			null,
			"object text is refused",
		);
		assert.equal(
			helper.parseBoundarySummary({ stopReason: "stop", content: [{ type: "text", text: " a " }, { type: "text", text: "b " }] }),
			"a b",
		);
	});

	test("summarizeBoundary calls the session model registry once and maps every outcome", async () => {
		const plan = { firstKeptEntryId: "u1", messagesToSummarize: [{ role: "user", content: "hello" }], turnPrefixMessages: [] };
		for (const ctx of [undefined, {}, { model: { id: "m" } }, { model: { id: "m" }, modelRegistry: {} }, { model: {}, modelRegistry: { streamSimple: "x" } }]) {
			assert.deepEqual(await helper.summarizeBoundary(ctx, plan), { ok: false, reason: "no-model" });
		}
		let calls: any[] = [];
		const makeCtx = (response: any, options: { signal?: any; throws?: any; syncThrow?: any; onStream?: () => void; contextWindow?: number } = {}) => ({
			model: { id: "m", contextWindow: options.contextWindow ?? 100000 },
			signal: options.signal,
			modelRegistry: {
				streamSimple(model: any, request: any, streamOptions: any) {
					calls.push({ model, request, streamOptions });
					options.onStream?.();
					if (options.syncThrow !== undefined) throw options.syncThrow;
					if (options.throws !== undefined) return { result: async () => Promise.reject(options.throws) };
					return { result: async () => response };
				},
			},
		});

		// Aborted before the call: nothing is requested.
		calls = [];
		assert.deepEqual(await helper.summarizeBoundary(makeCtx({}, { signal: { aborted: true } }), plan), {
			ok: false,
			reason: "aborted",
		});
		assert.equal(calls.length, 0);

		// Empty transcripts are refused before the model call.
		for (const emptyPlan of [
			{ firstKeptEntryId: "u1", messagesToSummarize: [], turnPrefixMessages: [] },
			{ firstKeptEntryId: "u1", messagesToSummarize: [{ role: "toolResult", content: "" }], turnPrefixMessages: [] },
		]) {
			calls = [];
			assert.deepEqual(await helper.summarizeBoundary(makeCtx({}), emptyPlan), { ok: false, reason: "empty" });
			assert.equal(calls.length, 0);
		}

		// A valid response: one call with the model, request and ctx.signal, returning the summary.
		calls = [];
		const controller = new AbortController();
		const success = await helper.summarizeBoundary(
			makeCtx({ stopReason: "stop", content: [{ type: "text", text: "THE SUMMARY" }] }, { signal: controller.signal }),
			{ ...plan, previousSummary: "PREV" },
		);
		assert.deepEqual(success, { ok: true, summary: "THE SUMMARY" });
		assert.equal(calls.length, 1);
		assert.deepEqual(calls[0].model, { id: "m", contextWindow: 100000 });
		assert.equal(calls[0].streamOptions.signal, controller.signal);
		assert.equal(calls[0].streamOptions.maxTokens, helper.SUMMARY_OUTPUT_RESERVE_TOKENS);
		assert.equal(
			calls[0].request.messages[0].content[0].text,
			`<conversation>\n[User]: hello\n</conversation>\n\n<previous-summary>\nPREV\n</previous-summary>\n\n${helper.BOUNDARY_SUMMARY_PROMPT}`,
		);
		// No signal in ctx: options still carries { signal: undefined }.
		calls = [];
		assert.equal((await helper.summarizeBoundary(makeCtx({ stopReason: "stop", content: [{ type: "text", text: "S" }] }), plan)).ok, true);
		assert.deepEqual(calls[0].streamOptions, { signal: undefined, maxTokens: helper.SUMMARY_OUTPUT_RESERVE_TOKENS });
		// Output reserve tracks the window and is passed to the provider as maxTokens; the input
		// check remains a chars/4 estimate, not exact model tokenization.
		calls = [];
		assert.equal(
			(await helper.summarizeBoundary(makeCtx({ stopReason: "stop", content: [{ type: "text", text: "S" }] }, { contextWindow: 1000 }), plan)).ok,
			true,
		);
		assert.equal(calls[0].streamOptions.maxTokens, 250);
		assert.equal(helper.summaryOutputReserveTokens({ contextWindow: 1000 }), 250);

		// Invalid/aborted response.
		assert.deepEqual(await helper.summarizeBoundary(makeCtx({ stopReason: "error" }), plan), { ok: false, reason: "invalid" });
		assert.deepEqual(await helper.summarizeBoundary(makeCtx({ stopReason: "aborted" }), plan), { ok: false, reason: "invalid" });
		// The run was aborted while the summary was awaited.
		const lateAbort = new AbortController();
		assert.deepEqual(
			await helper.summarizeBoundary(
				makeCtx({ stopReason: "stop", content: [{ type: "text", text: "late" }] }, { signal: lateAbort.signal, onStream: () => lateAbort.abort() }),
				plan,
			),
			{ ok: false, reason: "aborted" },
		);

		// Errors: an Error carries its message, a thrown string stays a string; an abort wins over error.
		assert.deepEqual(await helper.summarizeBoundary(makeCtx({}, { throws: new Error("boom") }), plan), {
			ok: false,
			reason: "error",
			detail: "boom",
		});
		assert.deepEqual(await helper.summarizeBoundary(makeCtx({}, { syncThrow: new Error("sync boom") }), plan), {
			ok: false,
			reason: "error",
			detail: "sync boom",
		});
		assert.deepEqual(await helper.summarizeBoundary(makeCtx({}, { throws: "plain failure" }), plan), {
			ok: false,
			reason: "error",
			detail: "plain failure",
		});
		const errorAbort = new AbortController();
		const errorCtx = makeCtx({}, { throws: new Error("aborted by user"), signal: errorAbort.signal, onStream: () => errorAbort.abort() });
		assert.deepEqual(await helper.summarizeBoundary(errorCtx, plan), { ok: false, reason: "aborted" });

		// Request budget against the model window: oversized or missing window is refused before
		// any model call, leaving the session untouched.
		calls = [];
		const tooLarge = makeCtx({ stopReason: "stop", content: [{ type: "text", text: "never" }] }, { contextWindow: 20 });
		assert.deepEqual(await helper.summarizeBoundary(tooLarge, plan), { ok: false, reason: "too-large" });
		assert.equal(calls.length, 0, "an oversized summary request never reaches the provider");
		for (const window of [undefined, 0, -1, Number.NaN]) {
			const noWindowCtx: any = {
				model: { id: "m", ...(window === undefined ? {} : { contextWindow: window }) },
				modelRegistry: {
					streamSimple() {
						calls.push(window);
						return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "x" }] }) };
					},
				},
			};
			assert.deepEqual(await helper.summarizeBoundary(noWindowCtx, plan), { ok: false, reason: "too-large" });
		}
		assert.equal(calls.length, 0);
	});
});

// ---------------------------------------------------------------------------
// Real runtime + faux model: the boundary-draft contract itself
// ---------------------------------------------------------------------------

const ENV_KEYS = [
	"AGENT_SLUG",
	"PI_SPACE_ROLE",
	"PI_CONTEXT_ROLE",
	"PI_WORKER",
	"PI_WORKER_PORT",
	"PI_WORKER_PORTS",
	"PI_CONTEXT_MAX_TOKENS",
	"PI_SPACE_ROOT",
	"PI_CONTEXT_LOOP_GUARD",
];

async function withEnv<T>(values: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
	const saved: Record<string, string | undefined> = {};
	for (const key of new Set([...ENV_KEYS, ...Object.keys(values)])) saved[key] = process.env[key];
	for (const key of ENV_KEYS) delete process.env[key];
	for (const [key, value] of Object.entries(values)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return await fn();
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

interface RuntimeOptions {
	responses: (session: any, faux: any, seen: any) => any[];
	guard?: boolean;
	probe?: boolean;
	earlierExtensionPath?: string;
	cwd: string;
	agentDir: string;
	sessionDir?: string;
	resumeFile?: string;
}

async function makeRuntimeSession({ responses, guard, probe, earlierExtensionPath, cwd, agentDir, sessionDir, resumeFile }: RuntimeOptions) {
	const modelRuntime = await realPi.ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(agentDir, "models-store.json"),
		refreshOnCreate: false,
		allowModelNetwork: false,
	});
	const faux = realAi.fauxProvider({
		provider: "faux",
		api: "faux",
		models: [{ id: "faux-1", name: "Faux", contextWindow: 1_000_000, maxTokens: 16384, input: ["text"] }],
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const model = faux.getModel();
	const seen: any = { turnEnds: [], summaryCalls: [], settled: [], errors: [] };
	const probeFactory = (extensionPi: any) => {
		extensionPi.on("turn_end", async (event: any, ctx: any) => {
			seen.turnEnds.push({
				outcome: event.outcome,
				toolResults: (event.toolResults ?? []).length,
				toolResultEntryIds: [...(event.toolResultEntryIds ?? [])],
				messageEntryId: event.messageEntryId,
				hasSignal: !!ctx.signal,
				hasRegistry: typeof ctx.modelRegistry?.streamSimple === "function",
				hasApiKeyAndHeaders: typeof ctx.modelRegistry?.getApiKeyAndHeaders === "function",
				usage: ctx.getContextUsage?.()?.tokens ?? null,
				entries: (event.entries ?? []).map((e: any) => e.type),
				continueFlag: event.continue,
			});
			if (event.outcome !== "completed") return undefined;
			if (seen.committed) return undefined;
			const stream = ctx.modelRegistry.streamSimple(
				ctx.model,
				{
					systemPrompt: "You summarize conversations.",
					messages: [{ role: "user", content: [{ type: "text", text: "summarize" }], timestamp: Date.now() }],
				},
				{ signal: ctx.signal, maxTokens: 512 },
			);
			const response = await stream.result();
			const text = response.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
			const hasToolCall = response.content.some((b: any) => b.type === "toolCall");
			seen.summaryCalls.push({
				stopReason: response.stopReason,
				text,
				hasToolCall,
				abortedAfter: ctx.signal?.aborted ?? false,
			});
			if (response.stopReason !== "stop" || hasToolCall || !text.trim()) return undefined;
			if (ctx.signal?.aborted) return undefined;
			seen.committed = true;
			return {
				entries: [...(event.entries ?? []), { type: "compaction", summary: text, firstKeptEntryId: event.messageEntryId }],
			};
		});
		extensionPi.on("agent_settled", async (event: any, ctx: any) => {
			seen.settled.push({
				aborted: event.aborted,
				branch: ctx.sessionManager.getBranch().map((e: any) => e.type),
				usage: ctx.getContextUsage?.()?.tokens ?? null,
			});
			return undefined;
		});
		extensionPi.on("session_compact", async (event: any) => {
			seen.errors.push("session_compact:" + event.reason);
		});
	};
	const extensionFactories: any[] = [];
	const observerFactory = (extensionPi: any) => {
		extensionPi.on("turn_end", async (event: any, ctx: any) => {
			seen.turnEnds.push({
				outcome: event.outcome,
				toolResults: (event.toolResults ?? []).length,
				messageEntryId: event.messageEntryId,
				usage: ctx.getContextUsage?.()?.tokens ?? null,
				entries: (event.entries ?? []).map((e: any) => e.type),
				continueFlag: event.continue,
			});
			return undefined;
		});
		extensionPi.on("agent_settled", async (event: any, ctx: any) => {
			seen.settled.push({
				aborted: event.aborted,
				branch: ctx.sessionManager.getBranch().map((e: any) => e.type),
				usage: ctx.getContextUsage?.()?.tokens ?? null,
			});
			return undefined;
		});
		extensionPi.on("session_compact", async (event: any) => {
			seen.errors.push("session_compact:" + event.reason);
		});
	};
	if (probe) extensionFactories.push({ name: "boundary-probe", factory: probeFactory });
	else extensionFactories.push({ name: "boundary-observer", factory: observerFactory });
	const services = await realPi.createAgentSessionServices({
		cwd,
		agentDir,
		modelRuntime,
		resourceLoaderOptions: {
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			...((guard || earlierExtensionPath)
				? { additionalExtensionPaths: [...(earlierExtensionPath ? [earlierExtensionPath] : []), ...(guard ? [guardPath] : [])] }
				: {}),
			extensionFactories,
		},
	});
	seen.diagnostics = services.diagnostics;
	seen.extErrors = services.resourceLoader.getExtensions().errors;
	const sessionManager = resumeFile
		? realPi.SessionManager.open(resumeFile, undefined, cwd)
		: sessionDir
			? realPi.SessionManager.create(cwd, sessionDir)
			: realPi.SessionManager.inMemory(cwd);
	const { session } = await realPi.createAgentSessionFromServices({
		services,
		sessionManager,
		model,
		thinkingLevel: "off",
		tools: ["read"],
	});
	await session.setAutoCompactionEnabled(false);
	await session.setAutoRetryEnabled(false);
	faux.setResponses(responses(session, faux, seen));
	return { session, sessionManager, faux, seen, sessionFile: sessionManager.getSessionFile() };
}

function runtimeDir() {
	const work = tempDir("p0-boundary-runtime-");
	const cwd = join(work, "cwd");
	const agentDir = join(work, "agent");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(agentDir, "auth.json"), "{}");
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({}));
	const sample = join(cwd, "sample.txt");
	writeFileSync(sample, "hello from a real read tool\n");
	const bigFile = join(cwd, "big.txt");
	writeFileSync(bigFile, "line of text in the big file\n".repeat(3000)); // 90k chars (read caps at 50KB)
	const bigFile2 = join(cwd, "big2.txt");
	writeFileSync(bigFile2, "second big file line of text\n".repeat(3000));
	return { work, cwd, agentDir, sample, bigFile, bigFile2 };
}

describe("real Pi runtime + faux model: boundary-draft contract", () => {
	test("a completed turn with its tool result commits one draft; queued steering arrives once after it", async () => {
		const { cwd, agentDir, sample } = runtimeDir();
		const requests: string[][] = [];
		const { session, sessionManager, faux, seen } = await makeRuntimeSession({
			cwd,
			agentDir,
			probe: true,
			responses: (s) => [
				async () => {
					await s.steer("STEER-1: keep me");
					return realAi.fauxAssistantMessage(realAi.fauxToolCall("read", { path: sample }), { stopReason: "toolUse" });
				},
				realAi.fauxAssistantMessage("S1: read one file"),
				async (context: any) => {
					requests.push(
						context.messages.map((m: any) =>
							m.role === "user" ? "user:" + String(m.content?.[0]?.text ?? m.content ?? "") : m.role,
						),
					);
					return realAi.fauxAssistantMessage("done after compaction");
				},
			],
		});
		await session.prompt("complete the task");
		await session.waitForIdle();
		const branch = sessionManager.getBranch();
		const compactions = branch.filter((e: any) => e.type === "compaction");
		assert.equal(compactions.length, 1, "exactly one committed boundary compaction");
		assert.equal(compactions[0].summary, "S1: read one file");
		assert.equal(seen.turnEnds[0].toolResults, 1, "turn_end fires after the turn's tool result");
		assert.equal(seen.turnEnds[0].hasSignal, true, "ctx.signal is available during turn_end");
		assert.equal(seen.turnEnds[0].hasRegistry, true, "ctx.modelRegistry.streamSimple is available");
		assert.equal(seen.turnEnds[0].hasApiKeyAndHeaders, true);
		assert.equal(seen.summaryCalls[0].stopReason, "stop");
		assert.equal(faux.state.callCount, 3, "tool turn + summary + final answer; no extra model call");
		assert.equal(branch.filter((e: any) => e.type === "message" && e.message?.role === "user").length, 2, "task + steering, no synthetic continuation");
		assert.equal(seen.settled.length, 1, "the run settled once");
		assert.equal(seen.errors.length, 0, "session_compact never fires for boundary drafts");
		const next = requests[0].join("\n");
		assert.ok(next.includes("S1: read one file"), "the next request carries the compaction summary");
		assert.ok(next.includes("STEER-1"), "the next request carries the queued steering message");
		const compIndex = branch.findIndex((e: any) => e.type === "compaction");
		const steerIndex = branch.findIndex(
			(e: any) => e.type === "message" && JSON.stringify(e.message ?? "").includes("STEER-1"),
		);
		assert.ok(steerIndex > compIndex, "the steering message lands after the compaction entry");
		assert.equal(JSON.stringify(branch).split("STEER-1").length - 1, 1, "the steering message appears exactly once");
		// The kept entry is the assistant tool call, so the recent tool result is retained.
		assert.equal(branch[compIndex].firstKeptEntryId, seen.turnEnds[0].messageEntryId);
		const kept = branch.slice(branch.findIndex((e: any) => e.id === branch[compIndex].firstKeptEntryId));
		assert.ok(kept.some((e: any) => e.type === "message" && e.message?.role === "toolResult"), "the recent tool result is kept");
	});

	test("a failed summary commits no draft; the task continues and gets no continuation message", async () => {
		const { cwd, agentDir, sample } = runtimeDir();
		const { session, sessionManager, seen } = await makeRuntimeSession({
			cwd,
			agentDir,
			probe: true,
			responses: () => [
				realAi.fauxAssistantMessage(realAi.fauxToolCall("read", { path: sample }), { stopReason: "toolUse" }),
				realAi.fauxAssistantMessage("", { stopReason: "error", errorMessage: "summary provider error" }),
				realAi.fauxAssistantMessage("done after failed summary"),
			],
		});
		await session.prompt("complete the task B");
		await session.waitForIdle();
		const branch = sessionManager.getBranch();
		assert.equal(branch.filter((e: any) => e.type === "compaction").length, 0);
		assert.equal(branch.filter((e: any) => e.type === "message" && e.message?.role === "user").length, 1);
		assert.ok(JSON.stringify(branch.at(-1)).includes("done after failed summary"), "the run continued and finished");
		assert.equal(seen.summaryCalls[0].stopReason, "error");
	});

	test("an invalid summary (tool call, no text) commits no draft", async () => {
		const { cwd, agentDir, sample } = runtimeDir();
		const { session, sessionManager, seen } = await makeRuntimeSession({
			cwd,
			agentDir,
			probe: true,
			responses: () => [
				realAi.fauxAssistantMessage(realAi.fauxToolCall("read", { path: sample }), { stopReason: "toolUse" }),
				realAi.fauxAssistantMessage([realAi.fauxToolCall("read", { path: sample })], { stopReason: "stop" }),
				realAi.fauxAssistantMessage("done after invalid summary"),
			],
		});
		await session.prompt("complete the task C");
		await session.waitForIdle();
		const branch = sessionManager.getBranch();
		assert.equal(branch.filter((e: any) => e.type === "compaction").length, 0);
		assert.equal(seen.summaryCalls[0].hasToolCall, true);
	});

	test("abort during the async summary: ctx.signal reports it, no draft commits, no continuation", async () => {
		const { cwd, agentDir, sample } = runtimeDir();
		const { session, sessionManager, seen } = await makeRuntimeSession({
			cwd,
			agentDir,
			probe: true,
			responses: (s) => [
				realAi.fauxAssistantMessage(realAi.fauxToolCall("read", { path: sample }), { stopReason: "toolUse" }),
				async () => {
					void s.abort();
					return realAi.fauxAssistantMessage("S-aborted");
				},
				realAi.fauxAssistantMessage("must not run"),
			],
		});
		await session.prompt("complete the task D");
		await session.waitForIdle();
		const branch = sessionManager.getBranch();
		assert.equal(branch.filter((e: any) => e.type === "compaction").length, 0, "no draft after abort during summary");
		assert.equal(seen.summaryCalls[0].abortedAfter, true, "ctx.signal is aborted after the await");
		assert.equal(branch.filter((e: any) => e.type === "message" && e.message?.role === "user").length, 1, "no continuation turn");
		assert.equal(seen.settled[0].aborted, true);
	});
});

describe("real guard extension loaded by Pi: worker boundary compaction mid-run", () => {
	test("worker crosses its effective threshold in an active run: draft commits, run continues, no extra turn or compaction", async () => {
		const { work, cwd, agentDir, bigFile, bigFile2 } = runtimeDir();
		const stateRoot = join(work, "root");
		mkdirSync(join(stateRoot, "state"), { recursive: true });
		writeFileSync(join(stateRoot, "state", "context-settings.json"), JSON.stringify({ max_context_tokens: 3000 }));
		const requests: string[][] = [];
		const result = await withEnv(
			{ PI_SPACE_ROOT: stateRoot, AGENT_SLUG: "boundary-real-worker", PI_CONTEXT_LOOP_GUARD: "1" },
			async () => {
				const made = await makeRuntimeSession({
					cwd,
					agentDir,
					guard: true,
					responses: () => [
						realAi.fauxAssistantMessage(realAi.fauxToolCall("read", { path: bigFile }), { stopReason: "toolUse" }),
						realAi.fauxAssistantMessage(realAi.fauxToolCall("read", { path: bigFile2 }), { stopReason: "toolUse" }),
						realAi.fauxAssistantMessage("Goal: finish reading. Recent tool result kept."),
						async (context: any) => {
							requests.push(
								context.messages.map((m: any) =>
									m.role === "user" ? "user:" + String(m.content?.[0]?.text ?? m.content ?? "").slice(0, 140) : m.role,
								),
							);
							return realAi.fauxAssistantMessage("all done");
						},
					],
				});
				await made.session.prompt("please read the big files and report");
				await made.session.waitForIdle();
				return made;
			},
		);
		const branch = result.sessionManager.getBranch();
		const compactions = branch.filter((e: any) => e.type === "compaction");
		assert.equal(compactions.length, 1, "the guard returned exactly one boundary compaction draft");
		assert.equal(compactions[0].summary, "Goal: finish reading. Recent tool result kept.");
		// The recent tool call and its (big) tool result are kept by Pi's cut-point rules.
		const keptIndex = branch.findIndex((e: any) => e.id === compactions[0].firstKeptEntryId);
		assert.ok(keptIndex >= 0, "firstKeptEntryId names a real branch entry");
		assert.ok(branch.slice(keptIndex).some((e: any) => e.type === "message" && e.message?.role === "toolResult"));
		// No abort, no extra user/continuation turn, same run continued to the answer.
		assert.equal(branch.filter((e: any) => e.type === "message" && e.message?.role === "user").length, 1);
		assert.ok(JSON.stringify(branch.at(-1)).includes("all done"), "the active run continued in the same run");
		assert.equal(result.faux.state.callCount, 4, "two tool turns + boundary summary + answer; no extra summary call");
		assert.equal(result.seen.settled.length, 1);
		assert.equal(result.seen.settled[0].aborted, false, "the run was never aborted");
		const next = requests[0].join("\n");
		assert.ok(next.includes("Goal: finish reading"), "the next request saw the committed summary");
	});

	test("real guard + faux: an earlier handler's context_edit proposal removes text before the boundary summary", async () => {
		const { work, cwd, agentDir, bigFile, bigFile2, env } = workerRuntime();
		await withEnv(env, async () => {
			const proposalPath = join(work, "earlier-context-edit.mjs");
			writeFileSync(
				proposalPath,
				`export default function(pi) {
  pi.on("turn_end", async (event, ctx) => {
    if (event?.outcome !== "completed") return undefined;
    const branch = ctx.sessionManager.getBranch();
    const old = branch.find((e) => e.type === "message" && e.message?.role === "user" && JSON.stringify(e.message).includes("SECRET OLD TASK"));
    if (!old) return undefined;
    const toolResults = branch.filter((e) => e.type === "message" && e.message?.role === "toolResult").length;
    if (toolResults !== 2) return undefined;
    if (branch.some((e) => e.type === "context_edit" && e.targetId === old.id)) return undefined;
    return { entries: [...(event.entries ?? []), { type: "context_edit", targetId: old.id, replacement: null }] };
  });
}
`,
			);
			const summaryContexts: any[] = [];
			const summaryBranchStates: { types: string[]; hasOldTask: boolean }[] = [];
			let liveSession: any;
			const made = await makeRuntimeSession({
				cwd,
				agentDir,
				guard: true,
				earlierExtensionPath: proposalPath,
				responses: () => [
					realAi.fauxAssistantMessage(realAi.fauxToolCall("read", { path: bigFile }), { stopReason: "toolUse" }),
					realAi.fauxAssistantMessage(realAi.fauxToolCall("read", { path: bigFile2 }), { stopReason: "toolUse" }),
					async (context: any) => {
						summaryContexts.push(context);
						const live = liveSession.sessionManager.getBranch();
						summaryBranchStates.push({
							types: live.map((e: any) => e.type),
							hasOldTask: live.some((e: any) => e.type === "message" && JSON.stringify(e.message).includes("SECRET OLD TASK")),
						});
						return realAi.fauxAssistantMessage("Goal: ongoing work without the removed task");
					},
					realAi.fauxAssistantMessage("all done after proposed edit"),
				],
			});
			liveSession = made.session;
			await made.session.prompt("SECRET OLD TASK: read the big files");
			await made.session.waitForIdle();
			const branch = made.sessionManager.getBranch();
			assert.equal(summaryContexts.length, 1, "one boundary summary request");
			assert.equal(summaryBranchStates.length, 1, "one live branch snapshot during that summary call");
			assert.equal(summaryBranchStates[0].hasOldTask, true, "the old task is still committed while summarizing");
			assert.equal(
				summaryBranchStates[0].types.includes("context_edit"),
				false,
				"the context_edit proposal is not committed yet during the summary call",
			);
			const summaryPrompt = summaryContexts[0].messages[1].content.map((b: any) => b.text).join("");
			// With the proposal only on this second tool turn, boundaryProjection(ctx) alone would still
			// contain the old text here; the negative assertion fails unless the canonical preview is planned.
			assert.doesNotMatch(summaryPrompt, /SECRET OLD TASK/, "the replaced message is not sent to the summarizer");
			assert.match(summaryPrompt, /\[Tool result\]/, "the rest of the history is still summarized");
			const oldTask = branch.find(
				(e: any) => e.type === "message" && e.message?.role === "user" && JSON.stringify(e.message).includes("SECRET OLD TASK"),
			);
			assert.ok(oldTask, "the original message stays in the stored branch");
			const editIndex = branch.findIndex((e: any) => e.type === "context_edit" && e.targetId === oldTask.id);
			const edit = branch[editIndex];
			assert.ok(edit, "the earlier proposal committed as a context_edit");
			assert.equal(edit.replacement, null);
			const compactions = branch.filter((e: any) => e.type === "compaction");
			assert.equal(compactions.length, 1, "the boundary compaction committed after the proposal");
			const compactionIndex = branch.findIndex((e: any) => e.type === "compaction");
			assert.ok(compactionIndex > editIndex, "the stored branch keeps the context_edit before the boundary compaction");
			assert.equal(compactions[0].summary, "Goal: ongoing work without the removed task");
			assert.equal(made.faux.state.callCount, 4, "two tool turns + summary + answer");
			assert.equal(made.seen.settled.length, 1);
			assert.equal(made.seen.errors.length, 0);
			assert.equal(made.seen.extErrors.length, 0);
		});
	});

	test("real guard + faux: summary request, queued steering, branch order, counts, settle and reload are inspected end to end", async () => {
		const { work, cwd, agentDir, bigFile, bigFile2 } = runtimeDir();
		const stateRoot = join(work, "root");
		mkdirSync(join(stateRoot, "state"), { recursive: true });
		const settingsFile = join(stateRoot, "state", "context-settings.json");
		writeFileSync(settingsFile, JSON.stringify({ max_context_tokens: 3000 }));
		const sessionDir = join(work, "sessions");
		mkdirSync(sessionDir, { recursive: true });
		await withEnv(
			{ PI_SPACE_ROOT: stateRoot, AGENT_SLUG: "boundary-real-worker", PI_CONTEXT_LOOP_GUARD: "1" },
			async () => {
				const summaryContexts: any[] = [];
				const modelContexts: any[] = [];
				const made = await makeRuntimeSession({
					cwd,
					agentDir,
					guard: true,
					sessionDir,
					responses: (s) => [
						realAi.fauxAssistantMessage(realAi.fauxToolCall("read", { path: bigFile }), { stopReason: "toolUse" }),
						async () => {
							await s.steer("STEER-1: keep me");
							return realAi.fauxAssistantMessage(realAi.fauxToolCall("read", { path: bigFile2 }), {
								stopReason: "toolUse",
							});
						},
						async (context: any) => {
							summaryContexts.push(context);
							return realAi.fauxAssistantMessage("Goal: finish reading. Recent tool result kept.");
						},
						async (context: any) => {
							modelContexts.push(context);
							return realAi.fauxAssistantMessage("all done after boundary");
						},
					],
				});
				await made.session.prompt("please read the big files and report");
				await made.session.waitForIdle();
				const branch = made.sessionManager.getBranch();

				// Summary request carries the real transcript (task + tool work), not the steer.
				assert.equal(summaryContexts.length, 1, "one summary request");
				assert.equal(summaryContexts[0].messages[0].role, "system");
				assert.equal(summaryContexts[0].messages[0].content, helper.SUMMARIZATION_SYSTEM_PROMPT);
				const summaryPrompt = summaryContexts[0].messages[1].content.map((b: any) => b.text).join("");
				assert.match(summaryPrompt, /please read the big files and report/, "original task is in the summary request");
				assert.match(summaryPrompt, /big\.txt/, "tool call path is in the summary transcript");
				assert.match(summaryPrompt, /\[Tool result\]/, "tool output is serialized in the summary transcript");
				assert.doesNotMatch(summaryPrompt, /STEER-1: keep me/, "the queued steering message is not summarized");

				// The next model request sees the committed checkpoint and the steer exactly once.
				assert.equal(modelContexts.length, 1, "one following model request");
				const nextMessages = modelContexts[0].messages;
				const nextText = JSON.stringify(nextMessages);
				assert.match(nextText, /Goal: finish reading\. Recent tool result kept\./, "next request carries the summary");
				assert.equal((nextText.match(/STEER-1: keep me/g) ?? []).length, 1, "steer arrives exactly once");
				const summaryIndex = nextMessages.findIndex((m: any) => JSON.stringify(m).includes("Goal: finish reading"));
				const steerIndexInRequest = nextMessages.findIndex((m: any) => JSON.stringify(m).includes("STEER-1: keep me"));
				assert.ok(summaryIndex >= 0 && summaryIndex < steerIndexInRequest, "compaction summary precedes the steer in the next request");

				// Branch order: guard row, then committed compaction, then steer, then final answer.
				const compactions = branch.filter((e: any) => e.type === "compaction");
				assert.equal(compactions.length, 1, "exactly one boundary compaction");
				assert.equal(compactions[0].summary, "Goal: finish reading. Recent tool result kept.");
				const compIndex = branch.findIndex((e: any) => e.type === "compaction");
				const rowIndex = branch.findIndex(
					(e: any) => e.type === "custom" && e.customType === "context-loop-guard" && e.data?.origin === "turn_end-boundary",
				);
				assert.ok(rowIndex >= 0 && rowIndex < compIndex, "persisted guard row precedes the committed compaction");
				assert.equal(branch[rowIndex].data.decision, "allow");
				assert.equal(typeof branch[rowIndex].data.turnEntryId, "string");
				const steerEntryIndex = branch.findIndex(
					(e: any) => e.type === "message" && e.message?.role === "user" && JSON.stringify(e.message).includes("STEER-1"),
				);
				assert.ok(steerEntryIndex > compIndex, "steering message arrives after the compaction entry");
				assert.equal(
					branch.filter((e: any) => e.type === "message" && JSON.stringify(e.message).includes("STEER-1")).length,
					1,
					"steering message appears once in the branch",
				);
				assert.equal(branch.filter((e: any) => e.type === "message" && e.message?.role === "user").length, 2);
				assert.equal(branch.filter((e: any) => e.type === "message" && e.message?.role === "toolResult").length, 2);
				const keptIndex = branch.findIndex((e: any) => e.id === compactions[0].firstKeptEntryId);
				assert.ok(keptIndex >= 0, "firstKeptEntryId names a real branch entry");
				assert.ok(
					branch.slice(keptIndex).some((e: any) => e.type === "message" && e.message?.role === "toolResult"),
					"the kept tail retains a recent tool result",
				);
				assert.ok(
					branch.slice(compIndex + 1).some((e: any) => e.type === "message" && JSON.stringify(e.message).includes("all done after boundary")),
					"the same run continued to its final answer",
				);
				assert.equal(made.faux.state.callCount, 4, "two tool turns + boundary summary + final answer; no extra model call");
				assert.equal(made.seen.settled.length, 1, "the run settled once");
				assert.equal(made.seen.settled[0].aborted, false, "the run was never aborted");
				assert.equal(made.seen.errors.length, 0, "no compaction event fired outside the boundary path");
				assert.equal(made.seen.extErrors.length, 0, "the real guard extension loaded without errors");

				// Reopen the persisted session: compaction survives, projection carries the summary.
				assert.ok(made.sessionFile, "file-backed session wrote a session file");
				const reloaded = realPi.SessionManager.open(made.sessionFile, undefined, cwd);
				assert.equal(reloaded.getBranch().filter((e: any) => e.type === "compaction").length, 1);
				assert.ok(
					reloaded.buildSessionProjection().messages.some((m: any) => JSON.stringify(m).includes("Goal: finish reading")),
					"the reopened projection carries the committed summary",
				);

				// Resume with the real guard loaded again at the SAME effective threshold (3000):
				// no second summary, draft, compaction or settle fallback, and exact call counts.
				assert.match(readFileSync(settingsFile, "utf8"), /3000/, "resume keeps the original effective threshold");
				const resumeContexts: any[] = [];
				const resumed = await makeRuntimeSession({
					cwd,
					agentDir,
					guard: true,
					resumeFile: made.sessionFile,
					responses: () => [
						async (context: any) => {
							resumeContexts.push(context);
							return realAi.fauxAssistantMessage("resumed answer");
						},
					],
				});
				await resumed.session.prompt("follow up after reload");
				await resumed.session.waitForIdle();
				assert.equal(resumeContexts.length, 1);
				assert.match(JSON.stringify(resumeContexts[0].messages), /Goal: finish reading/, "resumed request sees the summary");
				assert.equal(
					resumed.sessionManager.getBranch().filter((e: any) => e.type === "compaction").length,
					1,
					"no second compaction after resume at the original threshold",
				);
				assert.equal(resumed.seen.turnEnds.length, 1, "the resumed turn emitted turn_end");
				assert.ok(
					resumed.seen.turnEnds[0].usage >= 3000,
					`the resumed turn is at or above the original threshold, got ${resumed.seen.turnEnds[0].usage}`,
				);
				assert.equal(resumed.faux.state.callCount, 1, "exactly one provider call for the resumed turn; no second summary");
				assert.equal(resumed.seen.settled.length, 1, "the resumed run settled exactly once");
				assert.equal(resumed.seen.settled[0].aborted, false);
				assert.equal(resumed.seen.errors.length, 0, "no session_compact event after resume");
			},
		);
	});

	function workerRuntime(maxContext = 3000) {
		const dirs = runtimeDir();
		const stateRoot = join(dirs.work, "root");
		mkdirSync(join(stateRoot, "state"), { recursive: true });
		const settingsFile = join(stateRoot, "state", "context-settings.json");
		writeFileSync(settingsFile, JSON.stringify({ max_context_tokens: maxContext }));
		const env = { PI_SPACE_ROOT: stateRoot, AGENT_SLUG: "boundary-real-worker", PI_CONTEXT_LOOP_GUARD: "1" };
		return { ...dirs, stateRoot, settingsFile, env };
	}

	test("real guard + faux: a failed summary commits nothing, gets no idle compaction and no continuation", async () => {
		const { cwd, agentDir, bigFile, bigFile2, env } = workerRuntime();
		await withEnv(env, async () => {
			let summaryCalls = 0;
			const modelContexts: any[] = [];
			const summaryContexts: any[] = [];
			const summaryFailure = async (context: any) => {
				summaryCalls++;
				summaryContexts.push(context);
				return realAi.fauxAssistantMessage("", { stopReason: "error", errorMessage: "summary provider error" });
			};
			const made = await makeRuntimeSession({
				cwd,
				agentDir,
				guard: true,
				responses: (s: any) => [
					realAi.fauxAssistantMessage(realAi.fauxToolCall("read", { path: bigFile }), { stopReason: "toolUse" }),
					async () => {
						await s.steer("STEER-FAIL: keep me");
						return realAi.fauxAssistantMessage(realAi.fauxToolCall("read", { path: bigFile2 }), { stopReason: "toolUse" });
					},
					summaryFailure,
					async (context: any) => {
						modelContexts.push(context);
						return realAi.fauxAssistantMessage("done after failed summary");
					},
					summaryFailure,
				],
			});
			await made.session.prompt("complete the task despite summary failure");
			await made.session.waitForIdle();
			const branch = made.sessionManager.getBranch();
			assert.equal(summaryCalls, 2, "one attempt on the tool turn and one retry on the next completed turn");
			assert.equal(branch.filter((e: any) => e.type === "compaction").length, 0, "no compaction drafted or committed");
			assert.equal(
				branch.filter((e: any) => e.type === "message" && e.message?.role === "user").length,
				2,
				"task + queued steering only; no continuation or recovery user turn was inserted",
			);
			assert.equal(
				branch.filter((e: any) => e.type === "message" && JSON.stringify(e.message ?? "").includes("STEER-FAIL")).length,
				1,
				"the queued steering message survives once on the failed summary path",
			);
			assert.equal(
				JSON.stringify(summaryContexts[0].messages).includes("STEER-FAIL"),
				false,
				"the queued steering message is not in the failed summary request",
			);
			assert.equal(
				(JSON.stringify(modelContexts[0].messages).match(/STEER-FAIL/g) ?? []).length,
				1,
				"the queued steering message is delivered once on the failed summary path",
			);
			assert.equal(
				branch.filter((e: any) => e.type === "custom_message" && e.customType === "context-loop-guard-continue").length,
				0,
				"no custom_message continuation was sent",
			);
			assert.equal(
				branch.filter((e: any) => e.type === "custom" && e.data?.origin === "turn_end-boundary").length,
				0,
				"no allow/defer history row for a failed summary",
			);
			assert.equal(
				branch.filter((e: any) => e.type === "message" && e.message?.role === "toolResult").length,
				2,
				"both tool results stay in the branch",
			);
			assert.equal(modelContexts.length, 1, "the active run continued to its final answer");
			assert.match(JSON.stringify(modelContexts[0].messages), /complete the task despite summary failure/);
			assert.doesNotMatch(JSON.stringify(modelContexts[0].messages), /compacted into the following summary/);
			assert.equal(made.faux.state.callCount, 5, "two tool turns + final answer + two failed summaries; settle adds no extra call");
			assert.equal(made.seen.settled.length, 1);
			assert.equal(made.seen.settled[0].aborted, false);
			assert.equal(made.seen.errors.length, 0, "no session_compact event on the failed boundary path");
			assert.equal(made.seen.extErrors.length, 0);
		});
	});

	test("real guard + faux: a malformed summary response (null text) commits nothing and never retries at settle", async () => {
		const { cwd, agentDir, bigFile, bigFile2, env } = workerRuntime();
		await withEnv(env, async () => {
			let summaryCalls = 0;
			const summaryContexts: any[] = [];
			const modelContexts: any[] = [];
			const summaryInvalid = async (context: any) => {
				summaryCalls++;
				summaryContexts.push(context);
				return realAi.fauxAssistantMessage([{ type: "text", text: null } as any], { stopReason: "stop" });
			};
			const made = await makeRuntimeSession({
				cwd,
				agentDir,
				guard: true,
				responses: (s: any) => [
					realAi.fauxAssistantMessage(realAi.fauxToolCall("read", { path: bigFile }), { stopReason: "toolUse" }),
					async () => {
						await s.steer("STEER-INVALID: keep me");
						return realAi.fauxAssistantMessage(realAi.fauxToolCall("read", { path: bigFile2 }), { stopReason: "toolUse" });
					},
					summaryInvalid,
					async (context: any) => {
						modelContexts.push(context);
						return realAi.fauxAssistantMessage("done after invalid summary");
					},
					summaryInvalid,
				],
			});
			await made.session.prompt("complete the task despite invalid summary");
			await made.session.waitForIdle();
			const branch = made.sessionManager.getBranch();
			assert.equal(summaryCalls, 2, "one attempt on the tool turn and one retry on the next completed turn");
			assert.equal(branch.filter((e: any) => e.type === "compaction").length, 0);
			assert.equal(branch.filter((e: any) => e.type === "message" && e.message?.role === "user").length, 2);
			assert.equal(
				branch.filter((e: any) => e.type === "message" && JSON.stringify(e.message ?? "").includes("STEER-INVALID")).length,
				1,
				"queued steering survives once on the invalid summary path",
			);
			assert.equal(
				summaryContexts.some((context: any) => JSON.stringify(context.messages).includes("STEER-INVALID")),
				false,
				"queued steering is absent from the invalid summary requests",
			);
			assert.equal(
				(JSON.stringify(modelContexts[0].messages).match(/STEER-INVALID/g) ?? []).length,
				1,
				"queued steering is delivered once after the invalid summary",
			);
			assert.equal(branch.filter((e: any) => e.type === "custom_message" && e.customType === "context-loop-guard-continue").length, 0);
			assert.equal(branch.filter((e: any) => e.type === "custom" && e.data?.origin === "turn_end-boundary").length, 0);
			assert.equal(branch.filter((e: any) => e.type === "message" && e.message?.role === "toolResult").length, 2);
			assert.equal(made.faux.state.callCount, 5, "two tool turns + final answer + two invalid summaries; settle adds no fallback call");
			assert.equal(made.seen.settled.length, 1);
			assert.equal(made.seen.settled[0].aborted, false);
			assert.equal(made.seen.errors.length, 0);
			assert.equal(made.seen.extErrors.length, 0);
		});
	});

	test("real guard + faux: abort during the awaited summary returns no draft and starts no continuation", async () => {
		const { cwd, agentDir, bigFile, bigFile2, env } = workerRuntime();
		await withEnv(env, async () => {
			let summaryCalls = 0;
			let sessionRef: any;
			const summaryContexts: any[] = [];
			const made = await makeRuntimeSession({
				cwd,
				agentDir,
				guard: true,
				responses: (s: any) => [
					realAi.fauxAssistantMessage(realAi.fauxToolCall("read", { path: bigFile }), { stopReason: "toolUse" }),
					async () => {
						await s.steer("STEER-ABORT: keep me");
						return realAi.fauxAssistantMessage(realAi.fauxToolCall("read", { path: bigFile2 }), { stopReason: "toolUse" });
					},
					async (context: any) => {
						summaryCalls++;
						summaryContexts.push(context);
						// abort() waits for this stream to finish, so signal it and let the stream
						// resolve; the guard then observes ctx.signal.aborted after its await.
						void sessionRef.session.abort();
						return realAi.fauxAssistantMessage("", { stopReason: "aborted" });
					},
				],
			});
			sessionRef = made;
			await made.session.prompt("complete the task then get stopped");
			await made.session.waitForIdle();
			const branch = made.sessionManager.getBranch();
			assert.equal(summaryCalls, 1, "one summary attempt before the abort");
			assert.equal(branch.filter((e: any) => e.type === "compaction").length, 0, "no draft committed after the abort");
			assert.equal(branch.filter((e: any) => e.type === "message" && e.message?.role === "user").length, 2, "task + preserved steering, no continuation user turn");
			assert.equal(
				branch.filter((e: any) => e.type === "message" && JSON.stringify(e.message ?? "").includes("STEER-ABORT")).length,
				1,
				"the queued steering message is preserved once in the branch after abort",
			);
			assert.equal(
				JSON.stringify(summaryContexts[0].messages).includes("STEER-ABORT"),
				false,
				"the queued steering message is not in the aborted summary request",
			);
			assert.equal(
				branch.filter((e: any) => e.type === "message" && e.message?.role === "toolResult").length,
				2,
				"both recent tool results stay in the branch after the abort",
			);
			assert.equal(
				branch.filter((e: any) => e.type === "custom_message" && e.customType === "context-loop-guard-continue").length,
				0,
			);
			assert.equal(branch.filter((e: any) => e.type === "custom" && e.data?.origin === "turn_end-boundary").length, 0);
			assert.equal(made.faux.state.callCount, 3, "two tool turns + aborted summary; no automatic resume call");
			assert.equal(made.seen.settled.length, 1);
			assert.equal(made.seen.settled[0].aborted, true, "the run was aborted, never resumed");
			assert.equal(made.seen.errors.length, 0);
			assert.equal(made.seen.extErrors.length, 0);
		});
	});

	test("a Boss session takes no boundary path: no compaction during the active run, its own settle path stays", async () => {
		const { work, cwd, agentDir, bigFile, bigFile2 } = runtimeDir();
		const stateRoot = join(work, "root");
		mkdirSync(join(stateRoot, "state"), { recursive: true });
		writeFileSync(join(stateRoot, "state", "context-settings.json"), JSON.stringify({ max_context_tokens: 3000 }));
		let seenDuringRun = "";
		const result = await withEnv(
			{ PI_SPACE_ROOT: stateRoot, PI_CONTEXT_ROLE: "boss", PI_CONTEXT_LOOP_GUARD: "1" },
			async () => {
				const made = await makeRuntimeSession({
					cwd,
					agentDir,
					guard: true,
					responses: () => [
						realAi.fauxAssistantMessage(realAi.fauxToolCall("read", { path: bigFile }), { stopReason: "toolUse" }),
						realAi.fauxAssistantMessage(realAi.fauxToolCall("read", { path: bigFile2 }), { stopReason: "toolUse" }),
						async (context: any) => {
							seenDuringRun = JSON.stringify(context.messages ?? []).slice(0, 20000);
							return realAi.fauxAssistantMessage("boss answer");
						},
						realAi.fauxAssistantMessage("boss settle summary"),
					],
				});
				await made.session.prompt("read the big files");
				await made.session.waitForIdle();
				return made;
			},
		);
		assert.ok(seenDuringRun.length > 0);
		assert.ok(!seenDuringRun.includes("boss settle summary"), "no boundary compaction happened inside the active run");
		assert.equal(seenDuringRun.includes("compacted into the following summary"), false, "Boss context was not compacted mid-run");
		// The existing settle-time path still exists for Boss: it compacts after the run settles.
		const branch = result.sessionManager.getBranch();
		const compactions = branch.filter((e: any) => e.type === "compaction");
		assert.equal(compactions.length, 1, "Boss keeps its own settle-time compaction");
		assert.match(compactions[0].summary, /boss settle summary/, "the compaction came from Pi's own settle-time path");
	});
});
