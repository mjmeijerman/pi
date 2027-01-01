// context-limits.test.ts — behavioral pins for the pure retention policy in
// agent/extensions/lib/context-limits.ts (role signals, ladders, per-kind tool caps,
// post-compaction budgets, state extraction/verification, clipping, payload accounting
// and the retainTail transform). Every case calls the real function and asserts the real
// output: no stubs, no disk, no model, no clock.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
	parseContextSettings,
	parseContextSettingsKeys,
	tokenLimitFor,
	DEFAULT_WORKER_MAX_CONTEXT_TOKENS,
	effectiveThreshold,
	isOverlegRole,
	isWorkerRole,
	sessionRole,
	roleForSession,
	roleSignal,
	retentionRole,
	toolRole,
	retentionEnabled,
	RETENTION_ENV,
	RETENTION_LADDERS,
	RETENTION_LADDER,
	ladderFor,
	retentionLevelFor,
	retentionLevel,
	TOOL_CHAR_TARGETS,
	classifyToolOutput,
	toolCharTarget,
	effectiveToolCharCap,
	AFTER_COMPACTION_BUDGETS,
	afterCompactionBudget,
	ROLE_LIMITS,
	toolResultChars,
	RETENTION_CATEGORIES,
	extractPaths,
	extractCommands,
	extractBranch,
	extractChangedFiles,
	findRetentionState,
	verifyRetention,
	RETENTION_MARKER_PREFIX,
	retentionTokens,
	readRetentionOptions,
	messageText,
	clipText,
	isRetentionMessage,
	payloadChars,
	payloadTokens,
	payloadComponents,
	toolStubText,
	retainTail,
	stateHead,
	currentTurnText,
	safeJson,
	safeCut,
	clipToolText,
	isRetentionStateMessage,
	parseStateMessage,
	hasToolCalls,
	lineCharsOf,
	buildUnits,
	boundToolMessage,
	clipMessage,
} from "../lib/context-limits.ts";

const ON = { [RETENTION_ENV]: "1" } as NodeJS.ProcessEnv;

describe("role signals and activation", () => {
	test("roleSignal: AGENT_SLUG is a worker and wins over an inherited role", () => {
		assert.equal(roleSignal({ AGENT_SLUG: "w1" }), "worker");
		assert.equal(roleSignal({ AGENT_SLUG: " w1 ", PI_CONTEXT_ROLE: "overleg" }), "worker");
		assert.equal(roleSignal({ AGENT_SLUG: "", PI_CONTEXT_ROLE: "overleg" }), "overleg");
		assert.equal(roleSignal({ AGENT_SLUG: "   ", PI_CONTEXT_ROLE: "overleg" }), "overleg");
		assert.equal(roleSignal({ AGENT_SLUG: 123 as any, PI_CONTEXT_ROLE: "boss" }), "boss");
	});

	test("roleSignal: PI_CONTEXT_ROLE, then PI_SPACE_ROLE, trimmed and lowercased", () => {
		assert.equal(roleSignal({ PI_CONTEXT_ROLE: "overleg" }), "overleg");
		assert.equal(roleSignal({ PI_CONTEXT_ROLE: "boss" }), "boss");
		assert.equal(roleSignal({ PI_CONTEXT_ROLE: "worker" }), "worker");
		assert.equal(roleSignal({ PI_CONTEXT_ROLE: "  OVERLEG " }), "overleg");
		assert.equal(roleSignal({ PI_SPACE_ROLE: "overleg" }), "overleg");
		assert.equal(roleSignal({ PI_SPACE_ROLE: "boss" }), "boss");
		assert.equal(roleSignal({ PI_CONTEXT_ROLE: "overleg", PI_SPACE_ROLE: "boss" }), "overleg");
		assert.equal(roleSignal({ PI_CONTEXT_ROLE: undefined, PI_SPACE_ROLE: "boss" }), "boss");
		assert.equal(roleSignal({ PI_CONTEXT_ROLE: "" }), undefined, "an empty string is a value, not a fall-through");
	});

	test("roleSignal: nothing named, or an unknown name, is undefined", () => {
		assert.equal(roleSignal({}), undefined);
		assert.equal(roleSignal({ PI_CONTEXT_ROLE: "ops" }), undefined);
		assert.equal(roleSignal({ PI_SPACE_ROLE: "overlegs" }), undefined);
		assert.equal(roleSignal({ PI_CONTEXT_ROLE: "bossy" }), undefined);
		assert.equal(retentionRole({}), "boss");
		assert.equal(retentionRole({ PI_SPACE_ROLE: "worker" }), "worker");
		assert.equal(retentionRole({ AGENT_SLUG: "w" }), "worker");
	});

	test("toolRole: env role first (space role before context role), then overleg.jsonl, then AGENT_SLUG", () => {
		assert.equal(toolRole({ PI_SPACE_ROLE: "boss" }), "boss");
		assert.equal(toolRole({ PI_SPACE_ROLE: "BOSS " }), "boss");
		assert.equal(toolRole({ PI_CONTEXT_ROLE: "worker" }), "worker");
		assert.equal(toolRole({ PI_SPACE_ROLE: "overleg", PI_CONTEXT_ROLE: "boss" }), "overleg");
		assert.equal(toolRole({ PI_CONTEXT_ROLE: "boss", PI_SPACE_ROLE: "worker" }), "worker");
		assert.equal(toolRole({ PI_SPACE_ROLE: undefined, PI_CONTEXT_ROLE: "overleg" }), "overleg");
		assert.equal(toolRole({ PI_SPACE_ROLE: "" }), undefined, "an empty space role does not fall through");
		assert.equal(toolRole({ PI_CONTEXT_ROLE: "ops" }, { sessionManager: { getSessionFile: () => "/s/overleg.jsonl" } }), "overleg");
		assert.equal(toolRole({}, { sessionManager: { getSessionFile: () => "/s/boss.jsonl" } }), undefined);
		assert.equal(toolRole({}, { sessionManager: { getSessionFile: () => "" } }), undefined);
		assert.equal(toolRole({}, { sessionManager: { getSessionFile: () => null } }), undefined);
		assert.equal(toolRole({}, { sessionManager: { getSessionFile: () => 42 } }), undefined);
		assert.equal(toolRole({ AGENT_SLUG: "w" }, { sessionManager: { getSessionFile: () => "/s/overleg.jsonl" } }), "overleg");
		assert.equal(toolRole({ AGENT_SLUG: "w" }), "worker");
		assert.equal(toolRole({ AGENT_SLUG: "   " }), undefined);
		assert.equal(toolRole({}), undefined);
		assert.equal(toolRole({}, {}), undefined);
		assert.equal(toolRole({}, null), undefined);
		assert.equal(toolRole({}, { sessionManager: null }), undefined);
		assert.equal(toolRole({}, { sessionManager: {} }), undefined);
		assert.equal(toolRole({}, { sessionManager: { getSessionFile: "not-a-function" } }), undefined);
		assert.equal(toolRole({}, { sessionManager: { getSessionFile: () => undefined } }), undefined);
		assert.equal(
			toolRole({}, { sessionManager: { sfx: "/s/overleg.jsonl", getSessionFile() { return this.sfx; } } }),
			"overleg",
			"getSessionFile is called with its session manager as this",
		);
		assert.equal(toolRole({ AGENT_SLUG: "w" }, { sessionManager: { getSessionFile: () => 42 } }), "worker");
		assert.equal(toolRole({ AGENT_SLUG: "w" }, { sessionManager: { getSessionFile: () => "/s/a/overleg.jsonl.bak" } }), "worker");
	});

	test("retentionEnabled: 0/false off, 1/true/any on, otherwise on only with a role signal", () => {
		assert.equal(retentionEnabled({ [RETENTION_ENV]: "0", AGENT_SLUG: "w" }), false);
		assert.equal(retentionEnabled({ [RETENTION_ENV]: "false", PI_CONTEXT_ROLE: "overleg" }), false);
		assert.equal(retentionEnabled({ [RETENTION_ENV]: "1" }), true);
		assert.equal(retentionEnabled({ [RETENTION_ENV]: "true" }), true);
		assert.equal(retentionEnabled({ [RETENTION_ENV]: "yes" }), false);
		assert.equal(retentionEnabled({ [RETENTION_ENV]: "yes", PI_CONTEXT_ROLE: "overleg" }), true);
		assert.equal(retentionEnabled({}), false);
		assert.equal(retentionEnabled({ PI_SPACE_ROLE: "overleg" }), true);
		assert.equal(retentionEnabled({ PI_CONTEXT_ROLE: "boss" }), true);
		assert.equal(retentionEnabled({ AGENT_SLUG: "w" }), true);
	});

	test("role and retention from the overleg.jsonl session file when env names none", () => {
		assert.equal(retentionRole({}, "/sessions/--proj--/overleg.jsonl"), "overleg");
		assert.equal(retentionRole({}, "/sessions/--proj--/boss.jsonl"), "boss");
		assert.equal(retentionRole({}, 42 as any), "boss");
		assert.equal(retentionRole({ PI_CONTEXT_ROLE: "boss" }, "/sessions/--proj--/overleg.jsonl"), "boss", "the env signal wins");
		assert.equal(retentionEnabled({}, "/sessions/--proj--/overleg.jsonl"), true);
		assert.equal(retentionEnabled({}, "/sessions/--proj--/boss.jsonl"), false);
		assert.equal(retentionEnabled({ [RETENTION_ENV]: "0" }, "/sessions/--proj--/overleg.jsonl"), false, "an explicit opt-out still wins");
		assert.deepEqual(readRetentionOptions({}, "/sessions/--proj--/overleg.jsonl"), {
			enabled: true,
			role: "overleg",
			budget: AFTER_COMPACTION_BUDGETS.overleg,
			toolChars: toolResultChars("overleg"),
		});
	});
});

describe("ladders, levels and budgets", () => {
	test("the three ladders are exactly the approved numbers, and an unknown role uses boss", () => {
		assert.deepEqual(RETENTION_LADDERS.overleg, {
			normalMaxTokens: 8000,
			replaceToolsMaxTokens: 12000,
			pauseStartsAtTokens: 16001,
			blockMaxTokens: 16001,
		});
		assert.deepEqual(RETENTION_LADDERS.boss, {
			normalMaxTokens: 32000,
			replaceToolsMaxTokens: 48000,
			pauseStartsAtTokens: 64000,
			blockMaxTokens: 80000,
		});
		assert.deepEqual(RETENTION_LADDERS.worker, RETENTION_LADDERS.boss);
		assert.deepEqual(RETENTION_LADDER, RETENTION_LADDERS.overleg);
		assert.deepEqual(ladderFor("worker"), RETENTION_LADDERS.worker);
		assert.deepEqual(ladderFor("boss"), RETENTION_LADDERS.boss);
		assert.deepEqual(ladderFor("overleg"), RETENTION_LADDERS.overleg);
		assert.deepEqual(ladderFor("nope" as any), RETENTION_LADDERS.boss);
	});

	test("levels at every boundary, per role, and non-finite tokens are normal", () => {
		const levels = (role: "overleg" | "boss" | "worker", counts: number[]) =>
			counts.map((n) => retentionLevelFor(role, n));
		assert.deepEqual(levels("overleg", [0, -5, 8000, 8001, 12000, 12001, 16000, 16001, 99000]), [
			"normal",
			"normal",
			"normal",
			"replace-tools",
			"replace-tools",
			"compact",
			"compact",
			"block",
			"block",
		]);
		assert.deepEqual(levels("worker", [32000, 32001, 48000, 48001, 63999, 64000, 79999, 80000]), [
			"normal",
			"replace-tools",
			"replace-tools",
			"compact",
			"compact",
			"pause",
			"pause",
			"block",
		]);
		assert.deepEqual(levels("boss", [32000, 32001, 48000, 48001, 63999, 64000, 79999, 80000]), [
			"normal",
			"replace-tools",
			"replace-tools",
			"compact",
			"compact",
			"pause",
			"pause",
			"block",
		]);
		for (const v of [NaN, Infinity, -Infinity]) assert.equal(retentionLevelFor("overleg", v), "normal");
		assert.equal(retentionLevel(8000), "normal");
		assert.equal(retentionLevel(8001), "replace-tools");
		assert.equal(retentionLevel(12001), "compact");
		assert.equal(retentionLevel(16001), "block");
	});

	test("per-kind targets, role caps and the effective minimum", () => {
		assert.deepEqual({ ...TOOL_CHAR_TARGETS }, {
			gitStatus: 500,
			fileList: 1000,
			passingTest: 500,
			failedTest: 3000,
			search: 2000,
			sourceCode: 6000,
			terminal: 3000,
		});
		assert.equal(TOOL_CHAR_TARGETS.gitStatus, 500);
		assert.equal(TOOL_CHAR_TARGETS.fileList, 1000);
		assert.equal(TOOL_CHAR_TARGETS.passingTest, 500);
		assert.equal(TOOL_CHAR_TARGETS.failedTest, 3000);
		assert.equal(TOOL_CHAR_TARGETS.search, 2000);
		assert.equal(TOOL_CHAR_TARGETS.sourceCode, 6000);
		assert.equal(TOOL_CHAR_TARGETS.terminal, 3000);
		assert.equal(toolCharTarget("read", "x"), 6000);
		assert.equal(toolCharTarget("bash", "On branch main"), 500);
		assert.equal(toolCharTarget("bash", "plain terminal output"), 3000);
		assert.equal(effectiveToolCharCap(undefined, "read", "x"), 6000);
		assert.equal(effectiveToolCharCap(undefined, "bash", "On branch main"), 500);
		assert.equal(effectiveToolCharCap("overleg", "read", "x"), 1500);
		assert.equal(effectiveToolCharCap("overleg", "bash", "On branch main"), 500);
		assert.equal(effectiveToolCharCap("overleg", "bash", "plain"), 1500);
		assert.equal(effectiveToolCharCap("boss", "read", "x"), 3000);
		assert.equal(effectiveToolCharCap("boss", "bash", "On branch main"), 500);
		assert.equal(effectiveToolCharCap("worker", "read", "x"), 6000);
		assert.equal(effectiveToolCharCap("worker", "bash", "plain"), 3000);
		assert.equal(effectiveToolCharCap("worker", "bash", "On branch main"), 500);
	});

	test("post-compaction budgets per role and an unknown role falls back to boss", () => {
		assert.deepEqual({ ...AFTER_COMPACTION_BUDGETS.overleg }, { lines: 1500, tools: 1500, om: 1500, recent: 2000, status: 1000, total: 7500 });
		assert.deepEqual({ ...AFTER_COMPACTION_BUDGETS.boss }, { lines: 1500, tools: 2500, om: 2500, recent: 3500, status: 1500, total: 11500 });
		assert.deepEqual({ ...AFTER_COMPACTION_BUDGETS.worker }, { lines: 1000, tools: 2500, om: 2500, recent: 3500, status: 1500, total: 11000 });
		assert.deepEqual({ ...afterCompactionBudget("worker") }, { ...AFTER_COMPACTION_BUDGETS.worker });
		assert.deepEqual({ ...afterCompactionBudget("nope" as any) }, { ...AFTER_COMPACTION_BUDGETS.boss });
		assert.equal(toolResultChars("overleg"), 1500);
		assert.equal(toolResultChars("boss"), 3000);
		assert.equal(toolResultChars("worker"), 6000);
		assert.equal(toolResultChars("nope" as any), 3000);
		assert.equal(ROLE_LIMITS.overleg.trialMaxTokens, 32000);
		assert.equal(ROLE_LIMITS.boss.trialMaxTokens, 48000);
		assert.equal(ROLE_LIMITS.worker.trialMaxTokens, 64000);
		assert.equal(ROLE_LIMITS.overleg.afterCompactionMinTokens, 6000);
		assert.equal(ROLE_LIMITS.overleg.afterCompactionMaxTokens, 8000);
		assert.equal(ROLE_LIMITS.boss.afterCompactionMinTokens, 10000);
		assert.equal(ROLE_LIMITS.boss.afterCompactionMaxTokens, 15000);
		assert.equal(ROLE_LIMITS.worker.afterCompactionMinTokens, 10000);
		assert.equal(ROLE_LIMITS.worker.afterCompactionMaxTokens, 15000);
		assert.deepEqual([...RETENTION_CATEGORIES], ["intent", "agreements", "constraints", "open-work", "paths", "commands", "follow-up"]);
	});

	test("readRetentionOptions reads role, budget, toolChars and enabled from the env", () => {
		assert.deepEqual({ ...readRetentionOptions({ AGENT_SLUG: "w" }) }, {
			enabled: true,
			role: "worker",
			budget: { ...AFTER_COMPACTION_BUDGETS.worker },
			toolChars: 6000,
		});
		const o = readRetentionOptions({ PI_CONTEXT_ROLE: "overleg" });
		assert.equal(o.role, "overleg");
		assert.equal(o.enabled, true);
		assert.equal(o.toolChars, 1500);
		assert.equal(o.budget.total, 7500);
		const b = readRetentionOptions({});
		assert.equal(b.enabled, false);
		assert.equal(b.role, "boss");
		assert.equal(b.toolChars, 3000);
		assert.equal(b.budget.total, 11500);
		assert.equal(retentionTokens(0), 0);
		assert.equal(retentionTokens(1), 1);
		assert.equal(retentionTokens(4), 1);
		assert.equal(retentionTokens(5), 2);
		assert.equal(retentionTokens(4000), 1000);
		assert.equal(readRetentionOptions({ [RETENTION_ENV]: "0", AGENT_SLUG: "w" }).enabled, false);
	});
});

describe("classifyToolOutput and toolCharTarget", () => {
	const kind = (name: any, body: any) => classifyToolOutput(name, body);

	test("tool names map to their kind, case and whitespace folded, and only exact names count", () => {
		for (const n of ["ls", "list", "list_dir", "list_files", "dir", " LS ", "Dir", "ls\n"]) assert.equal(kind(n, "a\nb"), "fileList", n);
		for (const n of ["grep", "rg", "search", "glob", "find", "context_retrieval", "GREP"]) assert.equal(kind(n, "a\nb"), "search", n);
		for (const n of ["read", "view", "cat", "open_file", " READ "]) assert.equal(kind(n, "a\nb"), "sourceCode", n);
		for (const n of ["listing", "ls extra", "x ls", "reader", "x read", "grepish", "my grep", "directory", "x dir", "ls  extra"]) {
			assert.equal(kind(n, "a\nb"), "terminal", n);
		}
		assert.equal(kind(undefined, "plain"), "terminal");
		assert.equal(kind(null, "plain"), "terminal");
		assert.equal(kind(42, "plain"), "terminal");
		assert.equal(kind("bash", ""), "terminal");
		assert.equal(kind("bash", null), "terminal");
		assert.equal(kind("bash", undefined), "terminal");
		assert.equal(kind("bash", 42), "terminal");
		assert.equal(kind("bash", "no match here"), "terminal");
	});

	test("git status bodies: each header, leading whitespace, and near misses", () => {
		for (const body of [
			"On branch main\n",
			" On branch main\n",
			"  On branch main\n",
			"\tOn branch main\n",
			"HEAD detached at abc123",
			" HEAD detached at abc",
			"Changes not staged for commit:\n",
			"Changes to be committed:\n",
			"Untracked files:\n",
			"nothing to commit, working tree clean",
			" modified: agent/x.ts\n",
			"\tmodified: agent/x.ts",
			"deleted: agent/y.ts",
			"new file: agent/z.ts",
			"renamed: a -> b",
			"line one\n  new file: b",
		]) {
			assert.equal(kind("bash", body), "gitStatus", body);
		}
		for (const body of [
			"note: On branch main",
			"x HEAD detached at abc",
			"x Changes not staged for commit",
			"x Changes to be committed",
			"x Untracked files:",
			"x nothing to commit",
			"On branchless code",
			"HEAD detachedX",
			"Changes not stagedX",
			"Changes to be committedX",
			"Untracked filesX",
			"nothing to commitX",
			"modified:agent/x.ts",
			"deleted-no-colon: x",
			"unmodified: agent/x.ts",
			"new filex: a",
		]) {
			assert.equal(kind("bash", body), "terminal", body);
		}
	});

	test("failing and passing test output, with near misses", () => {
		for (const body of [
			"not ok 1 - a test",
			"not ok 12 - a test",
			"x\nnot ok 3 - b",
			"# fail 1",
			"# fail 9",
			"# fail 12",
			"FAIL some test",
			" FAIL some test",
			"x FAIL y",
			"FAIL",
			"AssertionError [ERR_ASSERTION]: boom",
			"x AssertionError y",
			"# tests 5\n# pass 4\n# fail 1\n",
		]) {
			assert.equal(kind("bash", body), "failedTest", body);
		}
		for (const body of [
			"x not ok 1 - a",
			"not ok 1 -a",
			"not ok 1- a",
			"not ok one - a",
			"# fail x",
			"FAILED to parse",
			"FAILS",
			"AssertionErrors are fine",
			"assertionerror lower",
		]) {
			assert.equal(kind("bash", body), "terminal", body, "not failed, not passing");
		}
		for (const body of ["ok 1 - a test", "ok 12 - a test", "x\nok 2 - b", "# pass 3", "# pass 9", "# fail 0", "PASS", "# pass 0\n# fail 0 wait", "5 passing", "12 passing", "5 passingx?", "0 passing"]) {
			assert.equal(kind("bash", body), "passingTest", body);
		}
		for (const body of ["x ok 1 - a", "ok 1 -a", "ok 1- a", "ok one - a", "# pass 0", "# pass x", "PASSING", "passing", "a12 passing"]) {
			assert.equal(kind("bash", body), "terminal", body, "not passing");
		}
		assert.equal(kind("bash", "# fail 1\n5 passing"), "failedTest", "failure wins over a pass count");
	});

	test("file listings by content: at least five file-like lines, no prose", () => {
		const listing = ["agent/a.ts", "bin/delegate", "docs/", "lib/x.sh", "README.md"].join("\n");
		assert.equal(kind("bash", listing), "fileList");
		assert.equal(kind("bash", "  " + listing.replace("bin/delegate", "  bin/delegate  ") + "\n\n   \n"), "fileList", "lines are trimmed");
		assert.equal(kind("bash", ["a", "b", "c", "d"].join("\n")), "terminal", "four lines is not a listing");
		assert.equal(kind("bash", ["a", "b", "c", "d", "two words"].join("\n")), "terminal");
		assert.equal(kind("bash", ["a", "b", "c", "d", "bad:name"].join("\n")), "terminal");
		assert.equal(kind("bash", ["a", "b", "c", "d", "e"].join("\r\n")), "fileList", "CRLF is trimmed before the line test");
		assert.equal(kind("bash", "a@b+c/d\n1\n2\n3\n4"), "fileList");
		assert.equal(kind("bash", "a/b\nc/d\ne/f\ng/h\ni/j"), "fileList");
	});

	test("search hits are path:line:col or path:line text", () => {
		for (const body of [
			"agent/x.ts:12:5: const a = 1",
			"agent/x.ts:12:5 const a = 1",
			"agent/x.ts:12:34: const a = 1",
			"agent/x.ts:12 const a = 1",
			"agent/x.ts:1 x",
			"a.ts:1\tvalue",
			"src/a-b_c@d.ts:1:1 x",
			"head\nagent/x.ts:7:1 hit",
			"agent/x.ts:12 ",
		]) {
			assert.equal(kind("bash", body), "search", body);
		}
		for (const body of ["note: no line number", ":12:5 x", "agent/x.ts:12x", "agent/x.ts:x:5 y", "x agent/x.ts:12:5: y"]) {
			assert.equal(kind("bash", body), "terminal", body);
		}
	});

	test("toolCharTarget follows the classification", () => {
		assert.equal(toolCharTarget("bash", "not ok 1 - x"), 3000);
		assert.equal(toolCharTarget("bash", "ok 1 - x"), 500);
		assert.equal(toolCharTarget("bash", "On branch main"), 500);
		assert.equal(toolCharTarget("ls", "whatever"), 1000);
		assert.equal(toolCharTarget("grep", "line=1"), 2000);
		assert.equal(toolCharTarget("read", "x"), 6000);
		assert.equal(toolCharTarget("bash", "a\nb\nc\nd\ne"), 1000);
		assert.equal(toolCharTarget("bash", "plain"), 3000);
		assert.equal(toolCharTarget("bash", "x/y.ts:1:2: hi"), 2000);
	});
});

describe("extractPaths and extractCommands", () => {
	test("paths: tokens with a slash, length >= 4, no URL, trailing punctuation stripped", () => {
		assert.deepEqual(extractPaths("see agent/extensions/lib/context-limits.ts, and /home/mark/.pi/state."), [
			"agent/extensions/lib/context-limits.ts",
			"/home/mark/.pi/state",
		]);
		assert.deepEqual(extractPaths("`bin/delegate` (x/y) [scripts/a.mjs] {docs/g.md} <lib/z.sh>"), [
			"bin/delegate",
			"scripts/a.mjs",
			"docs/g.md",
			"lib/z.sh",
		]);
		assert.deepEqual(extractPaths("a/b"), [], "length 3 is not a path");
		assert.deepEqual(extractPaths("ab/c"), ["ab/c"], "length 4 is a path");
		assert.deepEqual(extractPaths("https://example.com/x"), [], "URLs are not paths");
		assert.deepEqual(extractPaths("//double/slash"), []);
		assert.deepEqual(extractPaths("agent/x.ts: agent/x.ts; agent/x.ts,"), ["agent/x.ts"], "deduplicated");
		assert.deepEqual(extractPaths("pkg/@scope/x"), ["pkg/@scope/x"]);
		assert.deepEqual(extractPaths("see agent/x.ts... and agent/y.ts;;;"), ["agent/x.ts", "agent/y.ts"], "runs of trailing punctuation are stripped");
		assert.deepEqual(extractPaths("pkg/a.b/c.d and agent/x.ts"), ["pkg/a.b/c.d", "agent/x.ts"], "dots inside a token are kept");
		assert.deepEqual(extractCommands("`bin/x` and `bin/x`"), ["bin/x"]);
		assert.deepEqual(extractPaths("trailing/slash/"), [], "a trailing slash is not a file path token");
		assert.deepEqual(extractPaths(""), []);
		assert.deepEqual(extractPaths("plain words only"), []);
		assert.deepEqual(extractPaths("x/yy\u00a0z/ww"), ["x/yy", "z/ww"], "non-breaking space splits tokens");
		assert.deepEqual(extractPaths("ports 3000/8080 and 127.0.0.1/8080"), [], "numeric ratios and host/port pairs are not paths");
		assert.deepEqual(extractPaths("2026-12-28/agent.ts and 123/x.ts"), ["2026-12-28/agent.ts", "123/x.ts"], "paths may start with digits");
	});

	test("commands: only backticked spans with a real command head at the start, 3-200 chars", () => {
		const heads = [
			"./bin/local-run --help",
			"bin/delegate spawn x",
			"node --test x",
			"make preflight",
			"git status",
			"bash scripts/mutate-changed.sh",
			"sh -c x",
			"gw status",
			"gh pr view 1",
			"npm test",
			"pnpm i",
			"npx stryker run",
			"python foo.py",
			"python3 foo.py",
			"cargo test",
			"go vet",
			"delegate finish x",
			"space policy x",
			"preflight --ci",
			"test-changed --base main",
			"merge-guard status",
			"jev run",
		];
		assert.deepEqual(extractCommands(heads.map((h) => `\`${h}\``).join(" ")), heads);
		assert.deepEqual(extractCommands("`bin/a`"), ["bin/a"], "a bin command at the end of the span");
		assert.deepEqual(extractCommands("`bin/`"), [], "bin/ alone is not a command");
		assert.deepEqual(extractCommands("`run bin/preflight --slug x`"), []);
		assert.deepEqual(extractCommands("`ls`"), [], "under 3 chars");
		assert.deepEqual(extractCommands("`bin/x`"), ["bin/x"], "3 chars is enough");
		assert.deepEqual(extractCommands("`" + "bin/" + "a".repeat(196) + "`"), ["bin/" + "a".repeat(196)], "200 chars is enough");
		assert.deepEqual(extractCommands("`bin/" + "a".repeat(197) + "`"), [], "201 chars is over the 200 span limit");
		assert.deepEqual(extractCommands("`bin/x\ny`"), [], "a newline ends the span");
		assert.deepEqual(extractCommands("`  bin/x  `"), ["bin/x"], "trimmed before the head test");
		assert.deepEqual(extractCommands("`the delegate did it`"), []);
		assert.deepEqual(extractCommands("`bin/x` and `bin/x`"), ["bin/x"], "deduplicated");
		assert.deepEqual(extractCommands(""), []);
	});
});

describe("findRetentionState and verifyRetention", () => {
	test("every category, in English and Dutch, with the same line in several categories", () => {
		const text = [
			"Mission: keep the same session",
			"**Mission:** bold intent",
			"Goal: green tests",
			"Decision needed: merge?",
			"Beslissing nodig: dit",
			"Tasks: not intent",
			"agreement: x",
			"Decision: keep the same session",
			"Beslissing: singular",
			"Afspraak: dit",
			"Besluit: dat",
			"We decided to go",
			"We chose option b",
			"Besloten: ja",
			"Goedgekeurd: ja",
			"Approved by Mark",
			"Hard rule: never merge without a yes",
			"Hard-rule: this",
			"Hard rules: those",
			"must never drop the task",
			"must not lose state",
			"mustn't lose",
			"shall not lose",
			"do not merge",
			"don't merge",
			"never stop early",
			"always keep the session",
			"nooit droppen",
			"altijd bewaren",
			"mag niet mergen",
			"verboden",
			"forbidden op",
			"prohibited x",
			"required x",
			"non-negotiable x",
			"non negotiable y",
			"Open work: two items",
			"Open  work: two spaces",
			"Active  tasks: x",
			"Remaining point: singular",
			"Open tasks: x",
			"Active task: y",
			"Remaining points: z",
			"**Open work** here",
			"Task: one",
			"Todos: two",
			"Next steps: three",
			"Next step - four",
			"Actiepunten: vijf",
			"Vervolgstappen: zes",
			"Actiepunt: singular",
			"Vervolgstap: singular",
			"Todo: singular",
			"-[ ] no-space box",
			"-  [ ] two-space box",
			"- [ ] an open box",
			"* [ ] another box",
			"Do: run the tests",
			"**Do:** bold next",
			"Next action: ship it",
			"Next action - ship",
			"Volgende stap: x",
			"Volgende: y",
			"Vervolg: z",
			"Next step: q",
			"paths agent/x.ts and /home/mark/.pi/state",
			"run `bin/delegate spawn x`",
		].join("\n");
		const state = findRetentionState(text);
		const expect = (name: keyof typeof state, line: string) => assert.ok((state[name] as string[]).includes(line), `${name} must include: ${line}`);
		expect("intent", "Mission: keep the same session");
		expect("intent", "**Mission:** bold intent");
		expect("intent", "Goal: green tests");
		expect("intent", "Decision needed: merge?");
		expect("intent", "Beslissing nodig: dit");
		assert.equal(state.intent.includes("Tasks: not intent"), false);
		for (const line of [
			"agreement: x",
			"Decision: keep the same session",
			"Beslissing: singular",
			"Afspraak: dit",
			"Besluit: dat",
			"We decided to go",
			"We chose option b",
			"Besloten: ja",
			"Goedgekeurd: ja",
			"Approved by Mark",
		]) {
			expect("agreements", line);
		}
		for (const line of [
			"Hard rule: never merge without a yes",
			"Hard-rule: this",
			"Hard rules: those",
			"must never drop the task",
			"must not lose state",
			"mustn't lose",
			"shall not lose",
			"do not merge",
			"don't merge",
			"never stop early",
			"always keep the session",
			"nooit droppen",
			"altijd bewaren",
			"mag niet mergen",
			"verboden",
			"forbidden op",
			"prohibited x",
			"required x",
			"non-negotiable x",
			"non negotiable y",
		]) {
			expect("constraints", line);
		}
		for (const line of [
			"Open work: two items",
			"Open  work: two spaces",
			"Active  tasks: x",
			"Remaining point: singular",
			"Open tasks: x",
			"Active task: y",
			"Remaining points: z",
			"**Open work** here",
			"Task: one",
			"Todos: two",
			"Next steps: three",
			"Next step - four",
			"Actiepunten: vijf",
			"Vervolgstappen: zes",
			"Actiepunt: singular",
			"Vervolgstap: singular",
			"Todo: singular",
			"-[ ] no-space box",
			"-  [ ] two-space box",
			"- [ ] an open box",
			"* [ ] another box",
		]) {
			expect("open-work", line);
		}
		for (const line of ["Do: run the tests", "**Do:** bold next", "Next action: ship it", "Next action - ship", "Volgende stap: x", "Volgende: y", "Vervolg: z", "Next step: q"]) {
			expect("follow-up", line);
		}
		assert.deepEqual(state.paths, ["agent/x.ts", "/home/mark/.pi/state", "bin/delegate"]);
		assert.deepEqual(state.commands, ["bin/delegate spawn x"]);
	});

	test("non-matches stay out: word boundaries and missing separators", () => {
		const text = [
			"disagreement is fine",
			"nevertheless it works",
			"Tasks without a separator",
			"Todo no colon",
			"Done: this is not a follow-up",
			"Document: not follow-up",
			" - [x] a closed box",
			"open the door",
			"Openwork is not open work",
			"note: Open work here",
			"x Tasks: y",
			"note Do: x",
			"text - [ ] more",
			"x - [ ] not at line start",
			"missionary work",
			"",
			"   ",
			"plain line",
		].join("\n");
		const state = findRetentionState(text);
		assert.equal(state.agreements.includes("disagreement is fine"), false);
		assert.equal(state.constraints.includes("nevertheless it works"), false);
		assert.equal(state["open-work"].includes("Tasks without a separator"), false);
		assert.equal(state["open-work"].includes("Todo no colon"), false);
		assert.equal(state["follow-up"].includes("Done: this is not a follow-up"), false);
		assert.equal(state["follow-up"].includes("Document: not follow-up"), false);
		assert.equal(state.intent.length + state.agreements.length + state.constraints.length + state["open-work"].length + state["follow-up"].length, 0);
		assert.deepEqual(state.paths, []);
		assert.deepEqual(state.commands, []);
		assert.deepEqual(findRetentionState(""), { intent: [], agreements: [], constraints: [], "open-work": [], "follow-up": [], paths: [], commands: [] });
		assert.deepEqual(findRetentionState("   Mission: spaced   ").intent, ["Mission: spaced"], "lines are trimmed");
		assert.deepEqual(findRetentionState("leading spaces /home/x/y").paths, ["/home/x/y"]);
	});

	test("assistant prose and thinking that mention agreement/approved/never/always/do not are not retained state", () => {
		const prose = [
			// The live worker om-stall t3mz shape: thinking lines that mention the words in running prose.
			'Wait, the injected instruction says "never wait for it" (t35q) ... so the agreement still holds',
			"Let me gather the key evidence before I decide whether the approved plan is still valid ...",
			"I need to reconstruct the final deliverable and check whether never pushing to main is required ...",
			"Never mind, let me look at the code first.",
			"Don't worry, the tests will tell us whether always keeping the session is needed.",
			"Do not worry about it, the plan approved earlier was fine.",
			"The decision to always keep the session was made in prose and is not explicit state.",
			"you never delete it and must not skip the check",
		].join("\n");
		const state = findRetentionState(prose);
		assert.deepEqual(state.agreements, [], "prose never becomes an agreement");
		assert.deepEqual(state.constraints, [], "prose never becomes a constraint");
		assert.equal(state.intent.length + state["open-work"].length + state["follow-up"].length, 0);
		assert.equal(verifyRetention(prose, "nothing kept").ok, true, "prose alone never blocks compaction");
	});

	test("explicit agreements, decisions, constraints and acceptance lines still match, with bullet/bold/timestamp prefixes", () => {
		const lines = [
			"Agreement: keep the same session after compaction",
			"Afspraak: nooit zonder yes mergen",
			"- **Decision:** keep the 8k Overleg ladder",
			"1. Hard rule: never merge without a yes",
			"2026-12-25T18:00:00  Beslissing: bewaar de staat",
			"Decision needed: may this test change?",
			"Beslissing nodig: kies een budget",
			"Never merge without a yes",
			"must not drop the retained state",
			"We decided to keep the worker",
			"Spec: /home/mark/.pi/state/spaces/harness/specs/x.spawn.md",
			"Acceptance criteria: bin/test-changed exits 0",
			"Meet: bash scripts/mutate-changed.sh prints 100%",
		];
		const state = findRetentionState(lines.join("\n"));
		for (const line of [
			"Agreement: keep the same session after compaction",
			"Afspraak: nooit zonder yes mergen",
			"- **Decision:** keep the 8k Overleg ladder",
			"2026-12-25T18:00:00  Beslissing: bewaar de staat",
			"We decided to keep the worker",
		]) {
			assert.ok(state.agreements.includes(line), `agreements must include: ${line}`);
		}
		for (const line of ["1. Hard rule: never merge without a yes", "Never merge without a yes", "must not drop the retained state"]) {
			assert.ok(state.constraints.includes(line), `constraints must include: ${line}`);
		}
		for (const line of [
			"Spec: /home/mark/.pi/state/spaces/harness/specs/x.spawn.md",
			"Acceptance criteria: bin/test-changed exits 0",
			"Meet: bash scripts/mutate-changed.sh prints 100%",
		]) {
			assert.ok(state["open-work"].includes(line), `open work must include: ${line}`);
		}
		// A labeled agreement is one category: the Dutch "nooit" inside it is not also a constraint.
		assert.equal(state.constraints.includes("Afspraak: nooit zonder yes mergen"), false);
		// Decision needed / Beslissing nodig are escalations (intent), never agreements.
		assert.ok(state.intent.includes("Decision needed: may this test change?"));
		assert.ok(state.intent.includes("Beslissing nodig: kies een budget"));
		assert.equal(state.agreements.includes("Decision needed: may this test change?"), false);
		assert.equal(state.agreements.includes("Beslissing nodig: kies een budget"), false);
		// No explicit state line is lost: every explicit agreement/constraint is still verified.
		const before = lines.join("\n");
		const missing = verifyRetention(before, "nothing kept").missing.map((m: any) => `${m.category}:${m.value}`);
		assert.ok(missing.includes("agreements:Agreement: keep the same session after compaction"));
		assert.ok(missing.includes("constraints:1. Hard rule: never merge without a yes"));
		assert.ok(missing.includes("open-work:Acceptance criteria: bin/test-changed exits 0"));
	});

	test("explicit state anchors, prefixes and near-exclusions are exact", () => {
		const lines = [
			"10. Decision: keep the ten-item numbering",
			"2026-12-25T18:00:00.123  Decision: keep the fraction",
			"-  Decision: double space marker",
			"Plan - Decision: not a declaration",
			"Decision  needed: pick two",
			"Beslissing  nodig: kies",
			"Conclusie: kern",
			"Hard constraints: never force push",
			"Hard constraint: never force push",
			"Constraint: never force push",
			"Beperking: nooit force push",
			"Regel: nooit force push",
			"Must  not force push",
			"Must not force push",
			"Do not  worry about formatting",
			"Don't  worry about it",
			"Never  mind, continue",
			"Acceptance  criteria: bins",
			"Acceptation: not English",
			"Acceptatie  criteria: bins",
			"Acceptatie criteria: bins",
			"Acceptance: bins",
			"Acceptatie: bins",
		];
		const state = findRetentionState(lines.join("\n"));
		for (const line of [
			"10. Decision: keep the ten-item numbering",
			"2026-12-25T18:00:00.123  Decision: keep the fraction",
			"-  Decision: double space marker",
			"Conclusie: kern",
		]) {
			assert.ok(state.agreements.includes(line), `agreement expected: ${line}`);
		}
		assert.equal(state.agreements.includes("Plan - Decision: not a declaration"), false, "a prefix later in the line is not a declaration");
		assert.equal(state.agreements.includes("Decision  needed: pick two"), false, "Decision  needed is an escalation, not an agreement");
		assert.equal(state.agreements.includes("Beslissing  nodig: kies"), false, "Beslissing  nodig is an escalation, not an agreement");
		for (const line of [
			"Hard constraints: never force push",
			"Hard constraint: never force push",
			"Constraint: never force push",
			"Beperking: nooit force push",
			"Regel: nooit force push",
			"Must  not force push",
			"Must not force push",
		]) {
			assert.ok(state.constraints.includes(line), `constraint expected: ${line}`);
		}
		for (const line of ["Do not  worry about formatting", "Don't  worry about it", "Never  mind, continue"]) {
			assert.equal(state.constraints.includes(line), false, `conversational, not a constraint: ${line}`);
		}
		for (const line of [
			"Acceptance  criteria: bins",
			"Acceptatie  criteria: bins",
			"Acceptatie criteria: bins",
			"Acceptance: bins",
			"Acceptatie: bins",
		]) {
			assert.ok(state["open-work"].includes(line), `open work expected: ${line}`);
		}
		assert.equal(state["open-work"].includes("Acceptation: not English"), false);
	});

	test("verifyRetention compares the first 80 chars, dedupes, slices at 40 paths/commands, reports each miss", () => {
		const long = "Decision: " + "x".repeat(100);
		const ok = verifyRetention(long, long.slice(0, 80));
		assert.equal(ok.ok, true);
		assert.deepEqual(ok.missing, []);
		const miss = verifyRetention("Decision: keep it\nDo: run it\nsee agent/x.ts\nrun `bin/delegate spawn x`", "nothing kept");
		assert.equal(miss.ok, false);
		assert.deepEqual(miss.missing, [
			{ category: "agreements", value: "Decision: keep it" },
			{ category: "follow-up", value: "Do: run it" },
			{ category: "paths", value: "agent/x.ts" },
			{ category: "paths", value: "bin/delegate" },
			{ category: "commands", value: "bin/delegate spawn x" },
		]);
		const twice = verifyRetention("Decision: keep it\nDecision: keep it", "");
		assert.equal(twice.missing.length, 1, "a repeated value is reported once");
		// A line can still sit in two categories ("Task:" is intent and open work), and each is a miss.
		const both = verifyRetention("Task: run the checks", "no");
		assert.deepEqual(both.missing.map((m: any) => m.category).sort(), ["intent", "open-work"], "the same line in two categories is two misses");
		// "We decided to always go" is one explicit agreement; the "always" inside it is prose.
		const decided = verifyRetention("We decided to always go", "no");
		assert.deepEqual(decided.missing.map((m: any) => m.category), ["agreements"], "a decision is not also a constraint");
		const paths = Array.from({ length: 45 }, (_, i) => `agent/p${i}.ts`);
		const manyPaths = verifyRetention(paths.join("\n"), paths.slice(0, 40).join("\n"));
		assert.equal(manyPaths.ok, true, "only the first 40 paths are checked");
		const missingOne = verifyRetention(paths.join("\n"), paths.filter((_, i) => i !== 3).join("\n"));
		assert.deepEqual(missingOne.missing, [{ category: "paths", value: "agent/p3.ts" }]);
		const cmds = Array.from({ length: 45 }, (_, i) => `\`node run${String(i).padStart(2, "0")}\``);
		assert.equal(verifyRetention(cmds.join("\n"), cmds.slice(0, 40).join("\n")).ok, true);
		assert.deepEqual(verifyRetention(cmds.join("\n"), cmds.filter((_, i) => i !== 2).join("\n")).missing, [{ category: "commands", value: "node run02" }]);

	});
});

describe("messageText, isRetentionMessage and toolStubText", () => {
	test("messageText reads summary, content, blocks and toolCalls; garbage is empty", () => {
		assert.equal(messageText(null), "");
		assert.equal(messageText(undefined), "");
		assert.equal(messageText("str"), "");
		assert.equal(messageText(42), "");
		assert.equal(messageText({}), "");
		assert.equal(messageText({ content: 42 }), "");
		assert.equal(messageText({ summary: "S", content: "C" }), "S");
		assert.equal(messageText({ summary: 123, content: "C" }), "C");
		assert.equal(messageText({ content: "C" }), "C");
		assert.equal(
			messageText({ content: [{ type: "text", text: "T" }, { type: "thinking", thinking: "TH" }, { type: "toolCall", name: "n", arguments: { a: 1 } }] }),
			'T\nTH\nn\n{"a":1}',
		);
		assert.equal(messageText({ content: [{ type: "toolCall", arguments: {} }] }), "{}");
		assert.equal(messageText({ content: [{ type: "toolCall", name: "n" }] }), "n");
		assert.equal(messageText({ content: [{ type: "toolCall", name: 5, arguments: [1] }] }), "[1]");
		assert.equal(messageText({ content: [{ type: "text", text: 5 }, { type: "thinking", thinking: 5 }, null, "x", 7, { type: "image" }] }), "");
		assert.equal(messageText({ content: [{ type: "image", text: "not a text block" }] }), "");
		assert.equal(messageText({ content: [{ type: "other", thinking: "not a thinking block" }] }), "");
		assert.equal(messageText({ content: [{ type: "usage", name: "not a tool call" }] }), "");
		assert.equal(messageText({ content: "C", toolCalls: [{ id: "1" }] }), 'C\n[{"id":"1"}]');
		assert.equal(messageText({ content: [] }), "");
		const circular: any = {};
		circular.self = circular;
		assert.equal(messageText({ content: [{ type: "toolCall", name: "n", arguments: circular }] }), "n\n[unserializable]");
		assert.equal(messageText({ content: [{ type: "toolCall", name: "n", arguments: () => {} }] }), "n\n[unserializable]");
		assert.equal(messageText({ content: "C", toolCalls: circular }), "C", "a non-array toolCalls is ignored");
		assert.equal(messageText({ content: "C", toolCalls: [] }), "C\n[]");
	});

	test("isRetentionMessage is true for a retained state or status message only", () => {
		assert.equal(isRetentionMessage({ content: `${RETENTION_MARKER_PREFIX} retained state: x` }), true);
		assert.equal(isRetentionMessage({ content: `${RETENTION_MARKER_PREFIX} status: x` }), true);
		assert.equal(isRetentionMessage({ content: `${RETENTION_MARKER_PREFIX} retained statex` }), true);
		assert.equal(isRetentionMessage({ content: `${RETENTION_MARKER_PREFIX} other` }), false);
		assert.equal(isRetentionMessage({ content: [{ type: "text", text: `${RETENTION_MARKER_PREFIX} status: x` }] }), false);
		assert.equal(isRetentionMessage(null), false);
		assert.equal(isRetentionMessage(undefined), false);
		assert.equal(isRetentionMessage({}), false);
	});

	test("toolStubText names tool, call, path and original size, omitting what is absent", () => {
		const msg = { toolName: "read", toolCallId: "c1", content: `agent/x.ts:1: hi` };
		assert.equal(
			toolStubText(msg, 123),
			`${RETENTION_MARKER_PREFIX} old tool result replaced: tool=read call=c1 path=agent/x.ts original=123 chars. ` +
				"Full original in session history (same session); re-read with offset/limit or context_retrieval.",
		);
		assert.equal(
			toolStubText({ content: "plain output" }, 5),
			`${RETENTION_MARKER_PREFIX} old tool result replaced: original=5 chars. ` +
				"Full original in session history (same session); re-read with offset/limit or context_retrieval.",
		);
		assert.equal(
			toolStubText({ toolName: 5, toolCallId: 6, content: "see lib/a.sh" }, 7),
			`${RETENTION_MARKER_PREFIX} old tool result replaced: path=lib/a.sh original=7 chars. ` +
				"Full original in session history (same session); re-read with offset/limit or context_retrieval.",
		);
		assert.ok(toolStubText(undefined, 1).includes(" replaced: original=1 chars."));
	});
});

describe("clipText and surrogate safety", () => {
	const markerFor = (n: number) => ` …[clipped by context-retention: original=${n} chars]`;

	test("short text is returned as-is; long text keeps its head and the exact marker", () => {
		assert.equal(clipText("abc", 3), "abc");
		assert.equal(clipText("abc", 10), "abc");
		const text = "a".repeat(100);
		const marker = markerFor(100);
		const out = clipText(text, 60);
		assert.equal(out, "a".repeat(60 - marker.length) + marker);
		assert.equal(out.length, 60);
		assert.equal(clipText(text, 10), marker, "when maxChars cannot hold the marker, the marker itself is returned");
		const exact = "a".repeat(60);
		assert.equal(clipText(exact, 60), exact);
	});

	test("clipText never splits a surrogate pair at the cut", () => {
		const cutAfter = (head: string, maxCharsOffset: number) => {
			const text = head + "a".repeat(120);
			const maxChars = markerFor(text.length).length + maxCharsOffset;
			return { text, maxChars, out: clipText(text, maxChars) };
		};
		// High surrogate 0xD800 + low surrogate 0xDC00 at index 0..1, cut between them (room 1).
		let c = cutAfter("\uD800\uDC00", 1);
		assert.equal(c.out, markerFor(c.text.length), "a cut between halves backs up to index 0");
		c = cutAfter("\uD800\uDC00", 2);
		assert.equal(c.out, "\uD800\uDC00" + markerFor(c.text.length), "a cut after the pair keeps it whole");
		// Pair boundaries: 0xDBFF + 0xDFFF is a valid pair; cut at 1 backs up.
		c = cutAfter("\uDBFF\uDFFF", 1);
		assert.equal(c.out, markerFor(c.text.length));
		// A high surrogate followed by a non-low char is not a pair: the cut stays at index 1.
		c = cutAfter("\uD800b", 1);
		assert.equal(c.out, "\uD800" + markerFor(c.text.length));
		// A high surrogate followed by 0xDBFF (still high) is not a pair either.
		c = cutAfter("\uD800\uDBFF", 1);
		assert.equal(c.out, "\uD800" + markerFor(c.text.length));
		// A char just below the high range (0xD7FF) followed by 0xDC00 is not a pair.
		c = cutAfter("\uD7FF\uDC00", 1);
		assert.equal(c.out, "\uD7FF" + markerFor(c.text.length));
		// A high surrogate followed by 0xE000 (above the low range) is not a pair.
		c = cutAfter("\uD800\uE000", 1);
		assert.equal(c.out, "\uD800" + markerFor(c.text.length));
		// A low surrogate follow-up at the very boundary 0xDC00 pairs with a high surrogate.
		c = cutAfter("\uD800\uDC00", 1);
		assert.equal(c.out, markerFor(c.text.length));
		// A low surrogate (0xDC00) at index-1 is not a high surrogate, so the cut stays at 1.
		c = cutAfter("\uDC00\uDC00", 1);
		assert.equal(c.out, "\uDC00" + markerFor(c.text.length));
		// A second pair later in the string: cut inside it also backs up.
		const later = "ab\uD83D\uDE00" + "a".repeat(120);
		const marker = markerFor(later.length);
		const out = clipText(later, marker.length + 3); // room 3 cuts between the two surrogate halves
		assert.equal(out, "ab" + marker);
	});
});

describe("payload accounting", () => {
	test("payloadChars and payloadTokens count messageText exactly", () => {
		assert.equal(payloadChars([]), 0);
		const msgs = [{ content: "abcd" }, { content: "efghi" }, { summary: "zz" }];
		assert.equal(payloadChars(msgs), 11);
		assert.equal(payloadTokens(msgs), 3);
	});

	test("payloadComponents buckets every role into summary, tools, lines, status, recent, other", () => {
		const state = { content: `${RETENTION_MARKER_PREFIX} retained state: x` };
		const status = { content: `${RETENTION_MARKER_PREFIX} status: y` };
		const msgs = [
			{ role: "system", content: "sys" },
			{ role: "compactionSummary", summary: "sum1" },
			{ role: "branchSummary", summary: "sum2" },
			{ role: "toolResult", content: "tool" },
			{ ...state, role: "user" },
			{ ...status, role: "user" },
			{ role: "user", content: "usr" },
			{ role: "assistant", content: "asst" },
			{ role: "bashExecution", content: "bash" },
			{ role: "custom", content: "cust" },
			{ role: "otherRole", content: "oth" },
		];
		const c = payloadComponents(msgs);
		assert.deepEqual(c.chars, {
			summary: 8,
			tools: 4,
			recent: 3 + 4 + 4 + 4,
			lines: state.content.length,
			status: status.content.length,
			other: 3 + 3,
			total: payloadChars(msgs),
		});
		const t = (n: number) => Math.ceil(n / 4);
		assert.deepEqual(
			{ summary: c.summary, tools: c.tools, recent: c.recent, lines: c.lines, status: c.status, other: c.other, total: c.total },
			{
				summary: t(8),
				tools: t(4),
				recent: t(15),
				lines: t(state.content.length),
				status: t(status.content.length),
				other: t(6),
				total: t(payloadChars(msgs)),
			},
		);
		const empty = payloadComponents([]);
		assert.equal(empty.total, 0);
		assert.equal(empty.other, 0);
		const nonMsg = payloadComponents([null, undefined, { content: [] }] as any);
		assert.equal(nonMsg.other, 0);
	});
});

describe("stateHead and currentTurnText", () => {
	test("stateHead strips one leading ISO timestamp, trims, then takes the first max chars", () => {
		assert.equal(stateHead("2026-01-01T00:00:00 hello"), "hello");
		assert.equal(stateHead("2026-12-25T23:59:59.123 hello"), "hello");
		assert.equal(stateHead("2026-12-25T23:59:59.1 hello"), "hello");
		assert.equal(stateHead("2026-12-25T23:59:59.123456 \t hello"), "hello");
		assert.equal(stateHead("  2026-12-25T23:59:59  hello"), "hello");
		for (const unchanged of [
			"2026-12-25T23:59:59",
			"2026-12-25T23:59:59xhello",
			"2026-12-25T23:59:59.x hello",
			"2026-1-05T00:00:00 hello",
			"2026-12-5T00:00:00 hello",
			"2026-12-25T0:00:00 hello",
			"2026-12-25T00:0:00 hello",
			"2026-12-25T00:00:0 hello",
			"2026-12-25 00:00:00 hello",
			"2026-12-25t00:00:00 hello",
			"x 2026-12-25T00:00:00 hello",
			"2026-12-25T00:00:00hello",
		]) {
			assert.equal(stateHead(unchanged), unchanged, unchanged);
		}
		assert.equal(stateHead("  abc  "), "abc");
		assert.equal(stateHead("a".repeat(100)).length, 60);
		assert.equal(stateHead("a".repeat(100), 5), "aaaaa");
		assert.equal(stateHead("a".repeat(100), 80), "a".repeat(80));
		assert.equal(stateHead(null as any), "");
		assert.equal(stateHead(undefined as any), "");
		assert.equal(stateHead(123 as any), "123");
	});

	test("currentTurnText starts at the last summary, then the newest user message after it", () => {
		const msgs = [
			{ role: "user", content: "old task" },
			{ role: "compactionSummary", summary: "S" },
			{ role: "assistant", content: "after summary" },
			{ role: "user", content: "newer task" },
			{ role: "toolResult", content: "tool output" },
			{ role: "assistant", content: "newer reply" },
		];
		assert.equal(currentTurnText(msgs), "newer task\nnewer reply");
		assert.equal(currentTurnText([{ role: "user", content: "old" }, { role: "compactionSummary", summary: "S" }, { role: "assistant", content: "a" }]), "a");
		assert.equal(currentTurnText([{ role: "system", content: "sys" }, { role: "user", content: "u1" }]), "u1");
		assert.equal(currentTurnText([{ role: "user", content: "first" }, { role: "user", content: "second" }, { role: "assistant", content: "x" }]), "second\nx");
		assert.equal(currentTurnText([]), "");
		assert.equal(currentTurnText([{ role: "compactionSummary", summary: "S" }]), "");
		assert.equal(currentTurnText([{ role: "assistant", content: "a" }, { role: "user", content: "u" }, { role: "assistant", content: "b" }]), "u\nb");
	});
});

describe("extractBranch and extractChangedFiles: worker operational state", () => {
	test("extractBranch reads git status 'On branch X' and an explicit Branch: line, and nothing else", () => {
		assert.equal(extractBranch("On branch context-retention-fix\nnothing to commit, working tree clean"), "context-retention-fix");
		assert.equal(extractBranch("Branch: fix/ctx-ret"), "fix/ctx-ret");
		assert.equal(extractBranch("current branch = main"), "main");
		assert.equal(extractBranch("we talked about branching off"), undefined);
		assert.equal(extractBranch(""), undefined);
		assert.equal(extractBranch("Plan On branch topic"), undefined, "On branch only starts a line");
		assert.equal(extractBranch("  branch: topic"), "topic", "indented explicit branch line");
		assert.equal(extractBranch("current  branch: topic"), "topic", "current branch with extra spacing");
		assert.equal(extractBranch("Branch:  topic"), "topic", "branch with extra spacing after the colon");
		assert.equal(extractBranch("Branch:topic"), "topic", "branch with no space after the colon");
		assert.equal(extractBranch("On branch  topic"), "topic", "On branch with extra spacing");
	});

	test("extractChangedFiles reads git status long form, porcelain, diff headers and a Changed files: label", () => {
		const status = [
			"\tmodified:   agent/extensions/lib/context-limits.ts",
			"\tnew file:   agent/extensions/__tests__/x.test.ts",
			"\tdeleted:    agent/old.ts",
			"\trenamed:    agent/a.ts -> agent/b.ts",
			"\tcopied:     agent/c.ts",
		].join("\n");
		assert.deepEqual(extractChangedFiles(status), [
			"agent/extensions/lib/context-limits.ts",
			"agent/extensions/__tests__/x.test.ts",
			"agent/old.ts",
			"agent/a.ts",
			"agent/b.ts",
			"agent/c.ts",
		]);
		assert.deepEqual(extractChangedFiles(" M agent/x.ts\n?? scripts/y.sh\nA  docs/z.md"), ["agent/x.ts", "scripts/y.sh", "docs/z.md"]);
		assert.deepEqual(extractChangedFiles("+++ b/agent/x.ts\n--- a/agent/del.ts\n+++ /dev/null"), ["agent/x.ts", "agent/del.ts"]);
		assert.deepEqual(
			extractChangedFiles("Changed files: `agent/x.ts`, agent/y.ts and /home/mark/.pi/state"),
			["agent/x.ts", "agent/y.ts", "/home/mark/.pi/state"],
		);
		assert.deepEqual(extractChangedFiles("modified:   `agent/x.ts`\nmodified:   `agent/x.ts`"), ["agent/x.ts"], "dedupe and strip backticks");
		assert.deepEqual(extractChangedFiles("modified: `"), [], "an empty value after stripping quotes is skipped");
		assert.deepEqual(extractChangedFiles("M  /dev/null"), [], "/dev/null is not a file");
		assert.deepEqual(extractChangedFiles("plain prose with no file here"), []);
		// Exact line-shape edges: anchors, spacing and quoting.
		assert.deepEqual(extractChangedFiles("note modified: agent/fake.ts"), [], "modified: only starts a status line");
		assert.deepEqual(extractChangedFiles("modified:   agent/x.ts   "), ["agent/x.ts"], "status value is trimmed");
		assert.deepEqual(extractChangedFiles(" M agent/x.ts extra"), [], "porcelain path runs to end of line");
		assert.deepEqual(extractChangedFiles("x M agent/x.ts"), [], "porcelain status starts the line");
		assert.deepEqual(extractChangedFiles(" M agent/x.ts   "), ["agent/x.ts"], "trailing spaces after porcelain path");
		assert.deepEqual(extractChangedFiles(" M  agent/x.ts"), ["agent/x.ts"], "extra spaces after porcelain status");
		assert.deepEqual(extractChangedFiles("+++ b/agent/x.ts extra"), [], "diff header is the whole line");
		assert.deepEqual(extractChangedFiles("note +++ b/agent/x.ts"), [], "diff header starts the line");
		assert.deepEqual(extractChangedFiles("+++ b/agent/x.ts   "), ["agent/x.ts"], "trailing spaces after diff header");
		assert.deepEqual(extractChangedFiles("note changed files: agent/fake.ts"), [], "Changed files: starts the line");
		assert.deepEqual(extractChangedFiles("  Changed files: agent/pad.ts"), ["agent/pad.ts"], "label line is trimmed");
		assert.deepEqual(extractChangedFiles("Changed files: agent/y.ts"), ["agent/y.ts"], "label with single space");
		assert.deepEqual(extractChangedFiles("Changed files:agent/z.ts"), ["agent/z.ts"], "label with no space");
		assert.deepEqual(extractChangedFiles("Changed files : agent/sp.ts"), ["agent/sp.ts"], "label with space before the colon");
		assert.deepEqual(extractChangedFiles("Changed file: agent/one.ts"), ["agent/one.ts"], "singular Changed file:");
		assert.deepEqual(extractChangedFiles("modified: \"\"agent/q.ts\"\""), ["agent/q.ts"], "two pairs of quotes are stripped");
		assert.deepEqual(extractChangedFiles("modified: ''agent/r.ts''"), ["agent/r.ts"], "two single quotes are stripped");
		assert.deepEqual(extractChangedFiles("modified: agent/mid\"q.ts"), ["agent/mid\"q.ts"], "an interior quote is kept");
	});
});

const ROPTS = async (role: "overleg" | "boss" | "worker", overrides: Record<string, unknown> = {}) => ({
	...readRetentionOptions({ [RETENTION_ENV]: "1", PI_SPACE_ROLE: role }),
	...overrides,
});
const sum = (summary: string) => ({ role: "compactionSummary", summary });
const usr = (content: string) => ({ role: "user", content });
const asst = (content: string) => ({ role: "assistant", content });
const sysM = (content: string) => ({ role: "system", content });
const toolCall = (id: string, name = "read") => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: {} }] });
const toolResult = (id: string, text: string, extra: Record<string, unknown> = {}) => ({
	role: "toolResult",
	toolCallId: id,
	toolName: "read",
	isError: false,
	content: [{ type: "text", text }],
	...extra,
});
const statusOf = (r: { messages: any[] }) => messageText(r.messages[r.messages.length - 1]);
const stateOf = (r: { messages: any[] }) => {
	const m = r.messages.find((x: any) => typeof x?.content === "string" && x.content.startsWith(`${RETENTION_MARKER_PREFIX} retained state`));
	return m ? String(m.content) : "";
};
const provTokens = (msgs: any[]) => retentionTokens(payloadChars(msgs));

describe("retainTail: gating, prefix stability and status", () => {
	test("disabled: the payload is returned by reference, with no reason key and the level computed", async () => {
		const messages = [sysM("prompt"), usr("hello")];
		const r = retainTail(messages, await ROPTS("overleg", { enabled: false }));
		assert.equal(r.messages, messages);
		assert.equal(r.changed, false);
		assert.equal(r.level, "normal");
		assert.equal(r.role, "overleg");
		assert.equal(r.tokensBefore, provTokens(messages));
		assert.equal(r.tokensAfter, r.tokensBefore);
		assert.equal(r.keptUnits, 0);
		assert.equal(r.droppedUnits, 0);
		assert.equal(r.stubbedToolResults, 0);
		assert.deepEqual(r.verification, { ok: true, missing: [] });
		assert.equal(r.blocked, false);
		assert.equal("reason" in r, false);
		assert.equal(r.after.total, provTokens(messages));
	});

	test("disabled over the ceiling is blocked, not changed", async () => {
		const big = [sysM("p"), sum("S".repeat(80000))];
		const r = retainTail(big, await ROPTS("overleg", { enabled: false }));
		assert.equal(r.blocked, true);
		assert.equal(r.changed, false);
		assert.equal(r.level, "block");
	});

	test("enabled but normal with no summary leaves the payload untouched", async () => {
		const messages = [sysM("p"), usr("hello")];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.messages, messages);
		assert.equal(r.changed, false);
	});

	test("a small summary is kept byte-identical, nothing dropped, state omitted and the exact status appended", async () => {
		const system = sysM("sys");
		const summary = sum("S");
		const task = usr("Mission: do x");
		const reply = asst("ack");
		const messages = [system, summary, task, reply];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.changed, true);
		assert.equal(r.level, "normal");
		assert.equal(r.role, "overleg");
		assert.equal(r.keptUnits, 2);
		assert.equal(r.droppedUnits, 0);
		assert.equal(r.stubbedToolResults, 0);
		assert.equal(r.verification.ok, true);
		assert.equal(r.blocked, false);
		assert.equal("reason" in r, false);
		assert.equal(r.messages.length, 5);
		assert.equal(r.messages[0], system, "prefix objects keep their reference");
		assert.equal(r.messages[1], summary);
		assert.equal(messageText(r.messages[2]), "Mission: do x");
		assert.equal(r.messages[3], reply);
		const p = provTokens([system, summary, task, reply]);
		const status = statusOf(r);
		assert.equal(
			status,
			`${RETENTION_MARKER_PREFIX} status: level=normal role=overleg session=same est.tokens=${r.tokensBefore}->${p} target<=7500 after compaction (ladder 8000/12000/16000)\n` +
				"kept units=2 messages=2 dropped=0 tool results stubbed=0 verification=ok",
		);
		assert.equal(r.tokensAfter, provTokens(r.messages));
	});

	test("worker pause at 64k compacts to below the ceiling and says PAUSED/COMPACTED with resume", async () => {
		const summary = sum("S".repeat(120000));
		const task = usr("Mission: keep the same session");
		const call = toolCall("c1");
		const result = toolResult("c1", "t".repeat(160000));
		const messages = [sysM("sys"), summary, task, call, result];
		const r = retainTail(messages, await ROPTS("worker"));
		assert.equal(r.level, "pause");
		assert.equal(r.role, "worker");
		assert.equal(r.blocked, false);
		assert.equal(r.verification.ok, true);
		assert.equal(r.tokensAfter < 80000, true);
		const provisional = r.messages.slice(0, -1);
		const clipped = messageText(r.messages.find((m: any) => m.toolCallId === "c1"));
		assert.equal(
			clipped,
			"t".repeat(6000 - ` …[clipped by context-retention: original=160000 chars; full original in session history, re-read with offset/limit or context_retrieval]`.length) +
				" …[clipped by context-retention: original=160000 chars; full original in session history, re-read with offset/limit or context_retrieval]",
		);
		const status = statusOf(r);
		assert.ok(
			status.includes(
				`PAUSED/COMPACTED: the payload was ${r.tokensBefore} est. tokens (at or above 64000); compacted to ${provTokens(provisional)} ` +
					"and resumes automatically in this same session — no abort, no work lost, no cloud fallback; originals stay in the session history.",
			),
			status,
		);
		assert.ok(status.includes("(ladder 32000/48000/64000)"), status);
		assert.equal(status.includes("BLOCKED/DEFERRED"), false);
	});

	test("worker still above 80k after retention is blocked with the measured reason and no PAUSED line", async () => {
		const summary = sum("S".repeat(360000));
		const task = usr("Mission: keep x");
		const messages = [sysM("sys"), summary, task];
		const r = retainTail(messages, await ROPTS("worker"));
		assert.equal(r.level, "block");
		assert.equal(r.blocked, true);
		assert.equal(r.verification.ok, true);
		assert.match(String(r.reason), /^payload is still \d+ est\. tokens >= 80000 after retention$/);
		const status = statusOf(r);
		assert.ok(status.includes(`BLOCKED/DEFERRED: ${r.reason} — same session and worker; no new model call before reduction; continue after compaction or a smaller step; originals stay in the session history.`), status);
		assert.equal(r.messages[r.messages.length - 1].role, "user", "the status message always has role user, blocked or not");
		assert.equal(status.includes("PAUSED/COMPACTED"), false, "a payload still over the ceiling is not a successful pause");
	});

	test("overleg block has the 16000 ladder and no PAUSED line (its pause and block are the same ceiling)", async () => {
		const messages = [sysM("sys"), sum("S".repeat(80000)), usr("Mission: keep x")];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.level, "block");
		assert.equal(r.blocked, true);
		assert.ok(statusOf(r).includes("(ladder 8000/12000/16000)"), statusOf(r));
		assert.equal(statusOf(r).includes("PAUSED/COMPACTED"), false);
		assert.equal(statusOf(r).includes("BLOCKED/DEFERRED: payload is still"), true);
	});
});

describe("retainTail: replace-tools, stubs and clipping", () => {
	test("replace-tools keeps units, clips kept tool results to the role cap, keeps the newest by reference and stubs the oldest over the tool budget", async () => {
		const messages = [
			usr("Mission: keep the same session"),
			toolCall("c1"),
			toolResult("c1", "agent/x.ts:1: " + "a".repeat(3000)),
			toolCall("c2"),
			toolResult("c2", "b".repeat(5000)),
			toolCall("c3"),
			toolResult("c3", "c".repeat(6000)),
			toolCall("c4"),
			toolResult("c4", "d".repeat(9000)),
			toolCall("c5"),
			toolResult("c5", "agent/z.ts:1: " + "e".repeat(14000)),
			toolCall("c6"),
			toolResult("c6", "ok"),
		];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.level, "replace-tools");
		assert.equal(r.droppedUnits, 0);
		const out = r.messages;
		const find = (id: string) => out.find((m: any) => m.toolCallId === id);
		assert.equal(find("c6"), messages[12], "the newest tool result within the cap keeps its reference");
		const c5text = "agent/z.ts:1: " + "e".repeat(14000);
		const marker = ` …[clipped by context-retention: original=${c5text.length} chars path=agent/z.ts; full original in session history, re-read with offset/limit or context_retrieval]`;
		assert.equal(messageText(find("c5")), c5text.slice(0, 1500 - marker.length) + marker);
		assert.equal(messageText(find("c4")).length, 1500);
		assert.equal(messageText(find("c3")).length, 1500);
		const c1 = messageText(find("c1"));
		assert.equal(
			c1,
			`${RETENTION_MARKER_PREFIX} old tool result replaced: tool=read call=c1 path=agent/x.ts original=${("agent/x.ts:1: " + "a".repeat(3000)).length} chars. Full original in session history (same session); re-read with offset/limit or context_retrieval.`,
		);
		const c2 = messageText(find("c2"));
		assert.equal(
			c2,
			`${RETENTION_MARKER_PREFIX} old tool result replaced: tool=read call=c2 original=5000 chars. Full original in session history (same session); re-read with offset/limit or context_retrieval.`,
		);
		assert.equal(r.stubbedToolResults, 2);
		const status = statusOf(r);
		assert.equal(
			status.split("\n")[1],
			`kept units=7 messages=13 dropped=0 tool results stubbed=2 verification=ok`,
		);
		assert.ok(status.split("\n")[0].includes("level=replace-tools role=overleg"), status);
	});

	test("error tool results are never clipped or stubbed, and keep the tool budget for the others", async () => {
		const err = toolResult("e1", "agent/e.ts:1: " + "E".repeat(9000), { isError: true });
		const messages: any[] = [usr("Mission: keep the same session"), toolCall("e1"), err];
		for (const id of ["c2", "c3", "c4", "c5", "c6", "c7"]) {
			messages.push(toolCall(id), toolResult(id, id.repeat(2500)));
		}
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.level, "replace-tools");
		assert.equal(r.messages.find((m: any) => m.toolCallId === "e1"), err);
		const c7 = messageText(r.messages.find((m: any) => m.toolCallId === "c7"));
		assert.equal(c7.length, 1500);
		const c2 = messageText(r.messages.find((m: any) => m.toolCallId === "c2"));
		assert.ok(c2.includes("old tool result replaced: tool=read call=c2 original=5000 chars."), c2);
		const c3 = messageText(r.messages.find((m: any) => m.toolCallId === "c3"));
		assert.ok(c3.includes("old tool result replaced"), c3);
		assert.equal(r.stubbedToolResults, 2);
	});

	test("the newest tool result is kept clipped even when it alone would fill the tool budget, and the next four follow", async () => {
		const messages: any[] = [usr("Mission: x")];
		for (const id of ["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8"]) messages.push(toolCall(id), toolResult(id, "a".repeat(5000)));
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.level, "replace-tools");
		for (const id of ["c8", "c7", "c6", "c5"]) assert.equal(messageText(r.messages.find((m: any) => m.toolCallId === id)).length, 1500, id);
		for (const id of ["c4", "c3", "c2", "c1"]) assert.ok(messageText(r.messages.find((m: any) => m.toolCallId === id)).includes("old tool result replaced"), id);
		assert.equal(r.stubbedToolResults, 4);
	});

	test("the recent budget clips newest-first, keeps untouched message objects, and clamps the remainder to 200", async () => {
		const task = usr("a".repeat(505));
		const reply = asst("b".repeat(9000));
		const messages = [sum("S"), task, reply];
		const r = retainTail(messages, await ROPTS("overleg"));
		const marker9000 = " …[clipped by context-retention: original=9000 chars]";
		assert.equal(messageText(r.messages[2]), "b".repeat(8000 - marker9000.length) + marker9000);
		const marker505 = " …[clipped by context-retention: original=505 chars]";
		assert.equal(messageText(r.messages[1]), "a".repeat(200 - marker505.length) + marker505);
		const small = [sum("S"), usr("hi"), asst("ok")];
		const rs = retainTail(small, await ROPTS("overleg"));
		assert.equal(rs.messages[2], small[2], "a message within budget keeps its reference");
	});

	test("array content is clipped block by block, leaving non-text blocks alone and untouched messages by reference", async () => {
		const block0 = { type: "text", text: "x".repeat(60) };
		const block1 = { type: "text", text: "y".repeat(100) };
		const think = { type: "thinking", thinking: "keep me" };
		const big = { type: "text", text: "z".repeat(300) };
		const arrMsg = { role: "assistant", content: [block0, block1, think, big] };
		const r = retainTail([sum("S"), usr("task"), arrMsg], await ROPTS("overleg"));
		assert.equal(r.messages[2], arrMsg, "content that fits the recent budget is not touched");
		const b0 = { type: "text", text: "a".repeat(7900) };
		const b1 = { type: "text", text: "b".repeat(50) };
		const b2 = { type: "text", text: "c".repeat(100) };
		const b3 = { type: "text", text: "d".repeat(400) };
		const many = { role: "assistant", content: [b0, b1, b2, think, b3] };
		const r2 = retainTail([sum("S"), usr("task"), many], await ROPTS("overleg"));
		const outContent = (r2.messages[2] as any).content;
		assert.equal(outContent[0], b0, "first block fits in 8000");
		assert.equal(outContent[1], b1, "second block fits in the remaining 100");
		assert.equal(outContent[2] === b2, false, "a text block over the remainder is replaced");
		assert.equal(outContent[2].text, b2.text, "clipText(text, 200) leaves a 100-char block unchanged");
		assert.equal(outContent[3], think, "thinking block is preserved by reference");
		assert.equal(outContent[4] === b3, false, "the remainder is spent, so the next block clips to 200");
		assert.equal(outContent[4].text, clipText(b3.text, 200));
	});

	test("a message with non-array, non-string content is left untouched", async () => {
		const weird = { role: "assistant", content: { type: "text", text: "x".repeat(9000) } };
		const r = retainTail([sum("S"), usr("task"), weird as any], await ROPTS("overleg"));
		assert.equal(r.messages[2], weird);
	});
});

describe("retainTail: compaction, distillation, dedupe and verification", () => {
	test("old units over the budgets are dropped and distilled: header, clipped 400-char lines, paths and commands footer", async () => {
		const longDecision = "Decision: " + "D".repeat(500);
		const fillers = Array.from({ length: 12 }, (_, i) => asst(`filler ${String(i).padStart(2, "0")} ` + "f".repeat(987)));
		const messages = [
			sum("S"),
			usr("Mission: keep the same session and worker; Hard rule: never merge without a yes; Decision: agreement A"),
			usr("Open work: two items remain"),
			toolCall("c1"),
			toolResult("c1", "t".repeat(6000)),
			asst(longDecision),
			asst("Do: run `bin/preflight --slug x` on /home/mark/.pi/state/a.md"),
			...fillers,
			usr("Do: end"),
			asst("ack"),
		];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.level, "normal");
		assert.equal(r.droppedUnits, 8);
		assert.equal(r.stubbedToolResults, 0);
		assert.equal(r.verification.ok, true, JSON.stringify(r.verification.missing));
		const state = stateOf(r);
		assert.equal(
			state.split("\n")[0],
			`${RETENTION_MARKER_PREFIX} retained state: distilled from 8 dropped message(s) of this same session; full text stays in the session history (fetch on demand with read offset/limit or context_retrieval).`,
		);
		assert.ok(state.includes(`- ${clipText(longDecision, 400)}`), "the 510-char dropped line is clipped to 400");
		assert.ok(state.includes("- Open work: two items remain"), "a short dropped line is verbatim");
		assert.ok(state.includes("- Mission: keep the same session and worker; Hard rule: never merge without a yes; Decision: agreement A"), state);
		assert.ok(state.includes("- Do: run `bin/preflight --slug x` on /home/mark/.pi/state/a.md"), state);
		assert.ok(state.includes("Paths: bin/preflight, /home/mark/.pi/state/a.md\nCommands: `bin/preflight --slug x`"), state);
		// The distilled state sits right before the status at the bottom.
		const roles = r.messages.map((m: any) => m.role);
		assert.equal(roles[roles.length - 1], "user");
		assert.equal(messageText(r.messages[r.messages.length - 2]).startsWith(`${RETENTION_MARKER_PREFIX} retained state`), true);
		assert.equal(roles.includes("toolResult"), true, "the tool unit fits the 6000-char tool budget and stays");
	});

	test("a state line the OM summary already carries is not repeated, while a new dropped line is kept once", async () => {
		const carriedLine = "Decision: already in the summary";
		const summary = sum(`S ${carriedLine}`);
		const fillers = Array.from({ length: 12 }, (_, i) => asst(`filler ${String(i).padStart(2, "0")} ` + "f".repeat(987)));
		const messages = [
			summary,
			usr("Mission: keep x"),
			asst(`${carriedLine}\nDecision: new one`),
			...fillers,
			usr("Do: end"),
			asst("ack"),
		];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.ok(r.droppedUnits >= 3);
		const state = stateOf(r);
		assert.equal(state.includes(carriedLine), false, "the summary already carries it");
		assert.ok(state.includes("- Decision: new one"), state);
		const count = r.messages.map(messageText).join("\n").split(carriedLine).length - 1;
		assert.equal(count, 1, "exactly once in the payload (in the summary prefix)");
	});

	test("carried state lines, paths and commands survive a second pass without duplication, clipped=false, 400-char line intact", async () => {
		const longCarried = "x".repeat(500);
		const prevState = usr(
			`${RETENTION_MARKER_PREFIX} retained state: distilled from 2 dropped message(s) of this same session; full text stays in the session history (fetch on demand with read offset/limit or context_retrieval).\n` +
				`- Decision: carried A\n- ${longCarried}\n- extra- \nPaths: agent/a.ts, , agent/b.ts\nCommands: \`bin/x\`, \`node y\`\nnot a state line\nfoo- `,
		);
		const prevStatus = usr(`${RETENTION_MARKER_PREFIX} status: old`);
		const task = usr("Mission: keep x");
		const reply = asst("ack");
		const messages = [sum("S"), prevState, prevStatus, task, reply];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.changed, true);
		const state = stateOf(r);
		assert.ok(state.includes(`- Decision: carried A\n- ${longCarried}\n- extra-\n`), state.slice(0, 400));
		assert.equal(state.includes("not a state line"), false);
		assert.equal(state.includes("foo- "), false);
		assert.equal(state.includes("oo- "), false);
		assert.ok(state.includes("Paths: agent/a.ts, agent/b.ts"), state);
		assert.ok(state.includes("Commands: `bin/x`, `node y`"), state);
		const statuses = r.messages.filter((m: any) => messageText(m).startsWith(`${RETENTION_MARKER_PREFIX} status`));
		assert.equal(statuses.length, 1, "the old status is replaced by the new one at the bottom");
		assert.equal(r.messages.filter((m: any) => messageText(m).includes("retained state")).length, 1);
	});

	test("state budget overflow falls back to the unchanged tail (fail open) with a named reason and sample", async () => {
		const carriedLine = "Z".repeat(5780);
		const prevState = usr(`${RETENTION_MARKER_PREFIX} retained state: distilled from 1 dropped message(s) of this same session.\n- ${carriedLine}`);
		const filler = Array.from({ length: 12 }, (_, i) => asst(`filler ${String(i).padStart(2, "0")} ` + "f".repeat(987)));
		const mission = asst("Mission: keep the required thing");
		const rule = asst("Hard rule: never drop the state");
		const tail = [usr("start"), mission, rule, ...filler, usr("Do: end"), asst("ack")];
		const messages = [sum("S"), prevState, ...tail];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.droppedUnits, 0, "fail-open returns plain counts");
		assert.equal(r.verification.ok, false);
		assert.deepEqual(r.verification.missing, [
			{ category: "intent", value: "Mission: keep the required thing" },
			{ category: "constraints", value: "Hard rule: never drop the state" },
		]);
		assert.equal(
			r.reason,
			"context-retention would drop 2 retained state item(s): intent: Mission: keep the required thing; constraints: Hard rule: never drop the state",
		);
		assert.equal(stateOf(r), "");
		assert.equal(r.messages.some((m: any) => m === prevState), false, "the old synthetic state is still stripped");
		assert.equal(r.changed, true);
	});

	test("the sample lists at most three missing items separated by semicolons", async () => {
		const carriedLines = Array.from({ length: 13 }, (_, i) => `- Decision: ${String(i).padStart(2, "0")} ` + "Q".repeat(464)).join("\n");
		const prevState = usr(`${RETENTION_MARKER_PREFIX} retained state: distilled from 13 dropped message(s) of this same session.\n${carriedLines}`);
		const filler = Array.from({ length: 12 }, (_, i) => asst(`filler ${String(i).padStart(2, "0")} ` + "f".repeat(987)));
		const tail = [
			usr("start"),
			asst("Mission: m-one with more words here"),
			asst("Decision: d-two"),
			asst("Hard rule: c-three"),
			asst("Do: follow the four remaining steps"),
			...filler,
			usr("Do: end"),
			asst("ack"),
		];
		const r = retainTail([sum("S"), prevState, ...tail], await ROPTS("overleg"));
		assert.equal(r.verification.ok, false, JSON.stringify(r.verification.missing));
		assert.deepEqual(r.verification.missing, [
			{ category: "intent", value: "Mission: m-one with more words here" },
			{ category: "agreements", value: "Decision: d-two" },
			{ category: "constraints", value: "Hard rule: c-three" },
			{ category: "follow-up", value: "Do: follow the four remaining steps" },
		]);
		assert.equal(
			r.reason,
			"context-retention would drop 4 retained state item(s): intent: Mission: m-one with more words here; agreements: Decision: d-two; constraints: Hard rule: c-three",
		);
	});

	test("state lines over the lines budget are omitted loud, and a long footer is clipped to the remaining room", async () => {
		const carriedLines = Array.from({ length: 15 }, (_, i) => `- Decision: line ${String(i).padStart(2, "0")} ` + "q".repeat(400)).join("\n");
		const carried = usr(`${RETENTION_MARKER_PREFIX} retained state: distilled from 1 dropped message(s) of this same session; full text stays in the session history (fetch on demand with read offset/limit or context_retrieval).\n${carriedLines}`);
		const paths = Array.from({ length: 200 }, (_, i) => `agent/very/long/directory/name/number${i}/file${i}.ts`).join(", ");
		const old = asst(`Paths: ${paths}`);
		const filler = Array.from({ length: 12 }, (_, i) => asst(`filler ${String(i).padStart(2, "0")} ` + "f".repeat(987)));
		const r = retainTail([sum("S"), carried, usr("start"), ...filler, old, usr("Do: end"), asst("ack")], await ROPTS("overleg"));
		assert.equal(r.verification.ok, true);
		assert.equal(r.droppedUnits, 5);
		const state = stateOf(r);
		assert.ok(state.length <= 6000, `state length ${state.length}`);
		assert.ok(state.includes("state line(s) omitted by context-retention; the session history keeps them]"), state.slice(-400));
		assert.ok(state.includes("Paths: agent/very/long/directory/name/number0/file0.ts"), state.slice(-500));
		assert.ok(state.includes(" …[clipped by context-retention: original="), "the footer is clipped with the marker");
		assert.ok(state.length <= 6000);
	});

	test("level compact without a summary still compacts, and normal without a summary returns plain", async () => {
		const big = Array.from({ length: 10 }, (_, i) => asst(`line ${i} ` + "z".repeat(6000)));
		const messages = [usr("Mission: keep x"), ...big];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.level, "compact");
		assert.ok(r.droppedUnits > 0);
		assert.equal(r.verification.ok, true);
		const small = [usr("Mission: keep x"), asst("ok")];
		const rs = retainTail(small, await ROPTS("overleg"));
		assert.equal(rs.messages, small);
	});

	test("replace-tools with a summary counts as full: old tools are dropped, not stubbed", async () => {
		const messages = [sum("S"), usr("Mission: keep"), toolCall("c1"), toolResult("c1", "a".repeat(11000)), asst("mid"), toolCall("c2"), toolResult("c2", "b".repeat(11000)), toolCall("c3"), toolResult("c3", "c".repeat(11000))];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.level, "replace-tools");
		assert.ok(r.droppedUnits > 0, "the summary makes the run full even at replace-tools");
		assert.equal(r.stubbedToolResults, 0, "dropped tools are gone, not stubbed");
	});

	test("a system-kind message in the tail is forced kept and never counted as a dropped narrative unit", async () => {
		const custom = { role: "custom", content: "custom directive" };
		const messages = [sum("S"), usr("Mission: keep x"), ...Array.from({ length: 8 }, (_, i) => asst(`line ${i} ` + "z".repeat(4000))), custom, asst("ack")];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.messages.some((m: any) => m === custom), true, "system-kind message kept by reference");
		assert.ok(r.droppedUnits > 0);
	});

	test("input is not mutated, the run is deterministic, and kept messages keep their references", async () => {
		const messages = [sysM("sys"), sum("S"), usr("Mission: keep x"), asst("Open work: two"), toolCall("c1"), toolResult("c1", "t".repeat(9000)), asst("ack")];
		const snapshot = JSON.stringify(messages);
		const opts = await ROPTS("overleg");
		const a = retainTail(messages, opts);
		const b = retainTail(messages, opts);
		assert.equal(JSON.stringify(messages), snapshot);
		assert.deepEqual(a.messages, b.messages);
		assert.equal(a.messages[0], messages[0]);
		assert.equal(a.messages[1], messages[1]);
		assert.equal(a.messages[a.messages.length - 1].role, "user");
	});
});

describe("toolStubText, payload and clipping edge cases via retainTail", () => {
	test("a dropped-then-kept message with array content keeps its thinking and tool-call size for the budget", async () => {
		const bigBlock = { type: "thinking", thinking: "h".repeat(7900) };
		const lastAsst = { role: "assistant", content: [bigBlock] };
		const older = asst("x".repeat(400));
		const messages = [sum("S"), older, lastAsst, usr("u"), { role: "custom", content: "c" }];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.droppedUnits >= 1, true);
	});

	test("an assistant with msg.toolCalls pairs with its results as one unit", async () => {
		const assistant = { role: "assistant", content: "calling", toolCalls: [{ id: "c1", name: "read", arguments: {} }] };
		const res1 = toolResult("c1", "a".repeat(1000));
		const res2 = toolResult("c2", "b".repeat(1000));
		const messages = [sum("S"), usr("Mission: keep x"), assistant, res1, res2, asst("ack")];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.verification.ok, true);
		assert.equal(r.droppedUnits, 0);
		assert.equal(r.keptUnits, 3);
		assert.equal(r.messages.some((m: any) => m === assistant), true);
		assert.equal(r.messages.some((m: any) => m === res1), true);
		assert.equal(r.messages.some((m: any) => m === res2), true);
	});

	test("orphan tool results are their own tool unit, and non-standard roles are system units", async () => {
		const messages = [sum("S"), usr("Mission: keep x"), toolResult("c9", "orphan " + "o".repeat(3000)), { role: "bashExecution", content: "done" }, asst("ack")];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.verification.ok, true);
		assert.equal(r.messages.some((m: any) => m.role === "bashExecution"), true);
	});

	test("a message whose content is an object (not array or string) counts its messageText length", async () => {
		const weird = { role: "user", content: { type: "text", text: "q".repeat(300) } };
		const messages = [sum("S"), weird, asst("ack")];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.verification.ok, true);
		assert.ok(r.keptUnits >= 1);
	});

	test("clipText keeps the marker and surrogate safety inside a kept tool result too", async () => {
		const emoji = "😀".repeat(4000);
		const messages = [sum("S"), usr("Mission: keep x"), toolCall("c1"), toolResult("c1", emoji)];
		const r = retainTail(messages, await ROPTS("overleg"));
		const clipped = messageText(r.messages.find((m: any) => m.toolCallId === "c1"));
		assert.ok(clipped.length <= 1500, `${clipped.length}`);
		assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(clipped), false, "no lone surrogate at the cut");
	});
});

describe("internals: text args, state parsing, units and clipping", () => {
	test("safeJson stringifies and marks what JSON cannot serialize", () => {
		assert.equal(safeJson({ a: 1 }), '{"a":1}');
		assert.equal(safeJson([1, 2]), "[1,2]");
		assert.equal(safeJson(undefined), "[unserializable]");
		assert.equal(safeJson(() => {}), "[unserializable]");
		const circular: any = {};
		circular.self = circular;
		assert.equal(safeJson(circular), "[unserializable]");
	});

	test("safeCut backs up one index only inside a surrogate pair and leaves every other index alone", () => {
		assert.equal(safeCut("abcdef", 0), 0);
		assert.equal(safeCut("abcdef", 3), 3);
		assert.equal(safeCut("abcdef", 6), 6);
		assert.equal(safeCut("\uD83D\uDE00", 1), 0);
		assert.equal(safeCut("\uD83D\uDE00", 2), 2);
		assert.equal(safeCut("\uD800\uDC00", 1), 0);
		assert.equal(safeCut("\uDBFF\uDFFF", 1), 0);
		assert.equal(safeCut("\uD7FF\uDC00", 1), 1);
		assert.equal(safeCut("\uD800\uDBFF", 1), 1);
		assert.equal(safeCut("\uD800\uE000", 1), 1);
		assert.equal(safeCut("\uDC00\uDC00", 1), 1);
		assert.equal(safeCut("\uD800b", 1), 1);
		assert.equal(safeCut("\uD800\uDC00", 5), 5);
	});

	test("clipToolText carries the path when given, and returns the bare marker when no room is left", () => {
		const text = "p".repeat(500);
		const marker = (len: number, at: string) => ` …[clipped by context-retention: original=${len} chars${at}; full original in session history, re-read with offset/limit or context_retrieval]`;
		assert.equal(clipToolText(text, 1000), text + marker(500, ""), "only called over the cap, so it still marks the text");
		const withPath = marker(500, " path=agent/x.ts");
		assert.equal(clipToolText(text, withPath.length + 10, "agent/x.ts"), "p".repeat(10) + withPath);
		const withoutPath = marker(500, "");
		assert.equal(clipToolText(text, withoutPath.length + 10), "p".repeat(10) + withoutPath);
		assert.equal(clipToolText(text, 50, "agent/x.ts"), withPath.slice(0, 50), "no room: the marker itself is clipped to maxChars");
		assert.equal(clipToolText(text, withPath.length, "agent/x.ts"), withPath, "exactly the marker: room 0 returns the marker unchanged");
		const split = "\uD83D\uDE00" + "p".repeat(500);
		const m = marker(split.length, "");
		assert.equal(clipToolText(split, m.length + 1), m, "a cut inside the pair backs up: marker only");
		assert.equal(clipToolText(split, m.length + 2), "\uD83D\uDE00" + m, "a cut after the pair keeps it whole");
	});

	test("parseStateMessage reads state lines, Paths and Commands, exact slices and no stray backticks", () => {
		const text = [
			`${RETENTION_MARKER_PREFIX} retained state: distilled from 1 dropped message(s) of this same session.`,
			"- Decision: first",
			"-  two leading spaces are trimmed to one",
			"Paths: agent/a.ts, , agent/b.ts",
			"Commands: `bin/x`, `node y`",
			"prose with `bin/zz` in it",
			"not a state line",
			"foo- ",
			"  - indented state line  ",
			"",
		].join("\n");
		assert.deepEqual(parseStateMessage(text), {
			lines: ["Decision: first", " two leading spaces are trimmed to one", "indented state line"],
			paths: ["agent/a.ts", "agent/b.ts"],
			commands: ["bin/x", "node y"],
		});
		assert.deepEqual(parseStateMessage(`${RETENTION_MARKER_PREFIX} retained state: header only`), { lines: [], paths: [], commands: [] });
		assert.deepEqual(parseStateMessage(""), { lines: [], paths: [], commands: [] });
		assert.equal(isRetentionStateMessage({ content: `${RETENTION_MARKER_PREFIX} retained state: x` }), true);
		assert.equal(isRetentionStateMessage({ content: `${RETENTION_MARKER_PREFIX} status: x` }), false);
		assert.equal(isRetentionStateMessage({ content: 5 }), false);
	});

	test("hasToolCalls reads content blocks and the toolCalls array, and ignores non-calls", () => {
		assert.equal(hasToolCalls({ content: [{ type: "toolCall" }] }), true);
		assert.equal(hasToolCalls({ content: [null, { type: "toolCall", id: "c" }] }), true);
		assert.equal(hasToolCalls({ content: [{ type: "text", text: "hi" }] }), false);
		assert.equal(hasToolCalls({ content: "string" }), false);
		assert.equal(hasToolCalls({ content: [], toolCalls: [{ id: "c" }] }), true);
		assert.equal(hasToolCalls({ content: [], toolCalls: [] }), false);
		assert.equal(hasToolCalls({ toolCalls: "nope" }), false);
		assert.equal(hasToolCalls({}), false);
	});

	test("lineCharsOf counts every model-facing part of a message and skips tool results and empty", () => {
		assert.equal(lineCharsOf(null), 0);
		assert.equal(lineCharsOf(undefined), 0);
		assert.equal(lineCharsOf({ role: "toolResult", content: "x".repeat(99) }), 0);
		assert.equal(lineCharsOf({ role: "user", content: "abcd" }), 4);
		assert.equal(lineCharsOf({ role: "assistant", content: [{ type: "text", text: "12345" }] }), 5);
		assert.equal(lineCharsOf({ role: "assistant", content: [{ type: "thinking", thinking: "123" }] }), 3);
		assert.equal(lineCharsOf({ role: "assistant", content: [{ type: "toolCall", name: "read", arguments: {} }] }), 6, "name 4 + json 2");
		assert.equal(lineCharsOf({ role: "assistant", content: [{ type: "toolCall", name: 5, arguments: [1] }] }), 3, "no name + [1]");
		assert.equal(lineCharsOf({ role: "assistant", content: [{ type: "toolCall", name: "read" }] }), 4, "no arguments");
		assert.equal(lineCharsOf({ role: "assistant", content: [{ type: "toolCall", name: "read", arguments: () => {} }] }), 4 + "[unserializable]".length);
		assert.equal(lineCharsOf({ role: "assistant", content: [{ type: "text", text: 5 }, { type: "thinking", thinking: 5 }, null] }), 0, "non-string fields add nothing");
		assert.equal(lineCharsOf({ role: "assistant", content: [], toolCalls: [{ id: "1" }] }), '[{"id":"1"}]'.length);
		assert.equal(lineCharsOf({ role: "user", content: [], toolCalls: [{ id: "1" }] }), '[{"id":"1"}]'.length, "toolCalls is added for any content array");
		assert.equal(lineCharsOf({ role: "user", content: 42 }), messageText({ role: "user", content: 42 }).length, "non-string, non-array content matches messageText");
		assert.equal(lineCharsOf({ role: "user", summary: "sum" }), 3, "non-string non-array content falls back to messageText");
		assert.equal(lineCharsOf({ role: "user", summary: "sum", content: "abcd" }), 4, "a string content wins over the summary");
	});

	test("buildUnits pairs assistant tool calls with their following tool results, one unit each", () => {
		const units = buildUnits([
			{ role: "system", content: "sys" },
			{ role: "user", content: "hi" },
			{ role: "assistant", content: [{ type: "toolCall", id: "c1" }] },
			{ role: "toolResult", role: "toolResult", content: "out1" },
			{ role: "toolResult", content: "out2" },
			{ role: "assistant", content: "plain" },
			{ role: "toolResult", content: "orphan" },
			{ role: "custom", content: "x" },
		]);
		assert.deepEqual(units, [
			{ kind: "system", start: 0, end: 1, lineChars: 0, toolChars: 0 },
			{ kind: "lines", start: 1, end: 2, lineChars: 2, toolChars: 0 },
			{ kind: "tool", start: 2, end: 5, lineChars: 0, toolChars: 8 },
			{ kind: "lines", start: 5, end: 6, lineChars: 5, toolChars: 0 },
			{ kind: "tool", start: 6, end: 7, lineChars: 0, toolChars: 6 },
			{ kind: "system", start: 7, end: 8, lineChars: 0, toolChars: 0 },
		]);
		assert.deepEqual(buildUnits([]), []);
	});

	test("boundToolMessage clips long text blocks to the cap, keeps short and non-text blocks, and returns the original when nothing changes", () => {
		const msg = { role: "toolResult", content: [{ type: "text", text: "a".repeat(100) }, { type: "image", data: "x" }] };
		assert.equal(boundToolMessage(msg, 200), msg, "short text: same reference");
		assert.equal(boundToolMessage({ role: "toolResult", content: "plain string" }, 5).content, "plain string", "non-array content is untouched");
		const long = "agent/x.ts:1: " + "b".repeat(500);
		const clipped = boundToolMessage({ role: "toolResult", content: [{ type: "text", text: long }, { type: "thinking", thinking: "keep" }] }, 200);
		assert.equal(clipped === msg, false);
		assert.equal(clipped.content[1].thinking, "keep");
		const marker = ` …[clipped by context-retention: original=${long.length} chars path=agent/x.ts; full original in session history, re-read with offset/limit or context_retrieval]`;
		assert.equal(clipped.content[0].text, long.slice(0, 200 - marker.length) + marker);
	});

	test("clipMessage handles strings, arrays, non-text blocks, and too-small budgets", () => {
		assert.equal(clipMessage(null, 10), null);
		assert.equal(clipMessage(undefined, 10), undefined);
		const plain = { role: "user", content: "abcdef" };
		const same = clipMessage(plain, 6);
		assert.equal(same.content, "abcdef", "a fitting string keeps its text");
		assert.equal(same === plain, false, "clipMessage always returns a copy when it is called");
		const cut = clipMessage(plain, 3);
		assert.equal(cut.content, clipText("abcdef", 3));
		const weird = { role: "user", content: { not: "array" } };
		assert.equal(clipMessage(weird, 3), weird);
		const single = { role: "user", content: [{ type: "text", text: "x".repeat(100) }] };
		const sameSingle = clipMessage(single, 500);
		assert.equal(sameSingle.content[0], single.content[0], "fitting blocks keep their reference");
		assert.equal(sameSingle === single, false, "the message object is a copy");
		const multi = { role: "user", content: [{ type: "text", text: "a".repeat(50) }, { type: "text", text: "b".repeat(300) }] };
		const m = clipMessage(multi, 30);
		assert.equal(m.content[0].text, "a".repeat(50), "remaining 30 is clamped up to 200, so the 50-char block is unchanged");
		assert.equal(m.content[0] === (multi.content[0] as any), false, "but it is a new block object (touched)");
		assert.equal(m.content[1].text, clipText("b".repeat(300), 200), "remaining is 0, clamped to 200");
	});
});

describe("retainTail: edge boundaries and guards", () => {
	test("a non-array payload is an empty payload", async () => {
		const r = retainTail(undefined as any, await ROPTS("overleg"));
		assert.deepEqual(r.messages, []);
		assert.equal(r.changed, false);
		assert.equal(r.tokensBefore, 0);
	});

	test("two carried state messages are joined as separate lines", async () => {
		const a = usr(`${RETENTION_MARKER_PREFIX} retained state: header\n- Decision: first carried`);
		const b = usr(`${RETENTION_MARKER_PREFIX} retained state: header\n- Decision: second carried`);
		const r = retainTail([sum("S"), a, b, usr("Mission: keep x"), asst("ack")], await ROPTS("overleg"));
		const state = stateOf(r);
		assert.ok(state.includes("- Decision: first carried\n- Decision: second carried"), state);
	});

	test("pause level without a summary still compacts and says PAUSED", async () => {
		const fillers = Array.from({ length: 40 }, () => asst("p".repeat(6500)));
		const r = retainTail([usr("Mission: keep x"), ...fillers, asst("ack")], await ROPTS("worker"));
		assert.equal(r.level, "pause");
		assert.equal(r.changed, true);
		assert.ok(r.droppedUnits > 0);
		assert.ok(statusOf(r).includes("PAUSED/COMPACTED:"), statusOf(r));
	});

	test("disabled payload exactly at 16001 est. tokens is blocked", async () => {
		const messages = [usr("x".repeat(64004))];
		assert.equal(payloadTokens(messages), 16001);
		const r = retainTail(messages, await ROPTS("overleg", { enabled: false }));
		assert.equal(r.blocked, true);
		assert.equal(r.changed, false);
	});

	test("a tail with no user message keeps only the newest unit; the oldest three are dropped", async () => {
		const messages = [sum("S"), asst("a".repeat(5000)), asst("b".repeat(5000)), asst("c".repeat(5000)), asst("d".repeat(5000))];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.droppedUnits, 3);
		assert.equal(r.keptUnits, 1);
		assert.equal(messageText(r.messages[1]), "d".repeat(5000));
	});

	test("a trailing system-kind message in the tail does not displace the newest real turn", async () => {
		const custom = { role: "custom", content: "directive" };
		const messages = [sum("S"), usr("Mission: x"), asst("a".repeat(5000)), asst("b".repeat(9000)), custom];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.droppedUnits, 1);
		assert.equal(r.messages.includes(custom), true, "the system-kind unit is kept");
		assert.ok(r.messages.some((m: any) => m.role === "assistant" && messageText(m).startsWith("bbbb") && messageText(m).length === 8000), "the newest assistant message is forced and clipped to the recent budget");
		assert.equal(r.keptUnits, 2, "keptUnits excludes the system-kind unit");
	});

	test("a unit that exactly fills the recent budget is kept, one char more is dropped", async () => {
		// 8000 chars = ack "ack" (3) + final user (5) + older assistant (7992).
		const fits = [sum("S"), asst("x".repeat(7992)), usr("Do: x"), asst("ack")];
		const rf = retainTail(fits, await ROPTS("overleg"));
		assert.equal(rf.droppedUnits, 0);
		assert.equal(rf.messages.some((m: any) => m.role === "assistant" && messageText(m) === "x".repeat(7992)), true);
		const over = [sum("S"), asst("x".repeat(7993)), usr("Do: x"), asst("ack")];
		const ro = retainTail(over, await ROPTS("overleg"));
		assert.equal(ro.droppedUnits, 1);
	});

	test("dropping a tool unit neither pulls in the next older unit's agreement line nor leaks the next message", async () => {
		const messages = [
			sum("S"),
			usr("Mission: keep x"),
			asst("Decision: boundary older line"),
			toolCall("c1"),
			toolResult("c1", "t".repeat(20000)),
			asst("Decision: leak boundary line"),
			...Array.from({ length: 7 }, (_, i) => asst(`filler ${String(i).padStart(2, "0")} ` + "f".repeat(987))),
			usr("Do: end"),
			asst("ack"),
		];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.droppedUnits, 1, "only the tool unit is dropped");
		assert.equal(r.verification.ok, true);
		const state = stateOf(r);
		assert.equal(state.includes("boundary older line"), false, "a kept unit's agreement stays out of the state");
		assert.equal(state.includes("leak boundary line"), false, "the message after the dropped unit is not part of it");
		assert.equal(r.messages.some((m: any) => messageText(m) === "Decision: boundary older line"), true);
		assert.equal(r.messages.some((m: any) => messageText(m) === "Decision: leak boundary line"), true);
	});

	test("an orphan tool result next to paired tool units counts once in the tool budget", async () => {
		const messages: any[] = [usr("Mission: keep x")];
		for (const id of ["c1", "c2", "c3", "c4", "c5"]) messages.push(toolCall(id), toolResult(id, "z".repeat(5000)));
		messages.push(toolResult("orphan", "o".repeat(5000)), toolCall("c6"), toolResult("c6", "z".repeat(5000)));
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.verification.ok, true);
		const orphan = messageText(r.messages.find((m: any) => m.toolCallId === "orphan"));
		assert.equal(orphan.length, 1500, "the orphan is one kept, clipped result");
		assert.equal(r.stubbedToolResults, 3, "c1..c3 are stubbed; c4, c5, orphan and c6 are kept");
		assert.equal(messageText(r.messages.find((m: any) => m.toolCallId === "c4")).length, 1500);
	});

	test("a tail system message is not clipped by the recent budget while user and assistant are", async () => {
		const sysTail = { role: "system", content: "s".repeat(9000) };
		const messages = [sum("S"), sysTail, usr("a".repeat(505)), asst("b".repeat(9000))];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.messages.find((m: any) => m === sysTail), sysTail, "system message kept by reference, unclipped");
		assert.ok(messageText(r.messages.find((m: any) => m.role === "assistant")).length <= 8000);
	});

	test("a decision inside a tool result does not enter narrativeBefore or the state", async () => {
		const messages = [
			sum("S"),
			usr("Mission: keep x"),
			toolCall("c1"),
			toolResult("c1", "Decision: tool-only line " + "t".repeat(9000)),
			...Array.from({ length: 12 }, (_, i) => asst(`filler ${String(i).padStart(2, "0")} ` + "f".repeat(987))),
			usr("Do: end"),
			asst("ack"),
		];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.verification.ok, true);
		assert.equal(r.verification.missing.length, 0);
		const state = stateOf(r);
		assert.equal(state.includes("tool-only line"), false);
	});

	test("overleg compacts below its ceiling without a PAUSED line (pause and block share 16001)", async () => {
		const fillers = Array.from({ length: 12 }, (_, i) => asst(`filler ${String(i).padStart(2, "0")} ` + "q".repeat(6000)));
		const r = retainTail([usr("Mission: keep x"), ...fillers, asst("ack")], await ROPTS("overleg"));
		assert.equal(r.level, "block");
		assert.equal(r.tokensBefore >= 16001, true);
		assert.equal(r.tokensAfter < 16001, true);
		assert.equal(statusOf(r).includes("PAUSED/COMPACTED"), false);
		assert.equal(r.blocked, false);
	});

	test("worker compacting between 48k and 64k does not claim a pause (tokensBefore below 64000)", async () => {
		const messages = [usr("Mission: keep x"), ...Array.from({ length: 49 }, () => asst("m".repeat(4000))), asst("ack")];
		const r = retainTail(messages, await ROPTS("worker"));
		assert.equal(r.level, "compact");
		assert.equal(r.tokensBefore >= 48001 && r.tokensBefore < 64000, true, `before ${r.tokensBefore}`);
		assert.equal(r.tokensAfter < 64000, true);
		assert.equal(statusOf(r).includes("PAUSED/COMPACTED"), false, statusOf(r));
	});

	test("worker at exactly 64000 est. tokens pauses; PAUSED requires tokensBefore >= 64000", async () => {
		const taskText = "Mission: pause boundary";
		const summaryLength = 256000 - taskText.length - 1;
		const messages = [sum("S".repeat(summaryLength)), usr(taskText)];
		assert.equal(payloadTokens(messages), 64000);
		const r = retainTail(messages, await ROPTS("worker"));
		assert.equal(r.level, "pause");
		assert.ok(statusOf(r).includes("(at or above 64000)"), statusOf(r));
	});

	test("worker at exactly 80000 est. tokens after retention is blocked and not marked PAUSED", async () => {
		const taskText = "Mission: block boundary";
		let summaryLength = 320000 - taskText.length;
		let r = retainTail([sum("S".repeat(summaryLength)), usr(taskText)], await ROPTS("worker"));
		for (let i = 0; i < 6 && r.tokensAfter !== 80000; i += 1) {
			summaryLength += (80000 - r.tokensAfter) * 4;
			r = retainTail([sum("S".repeat(summaryLength)), usr(taskText)], await ROPTS("worker"));
		}
		assert.equal(r.tokensAfter, 80000);
		assert.equal(r.blocked, true);
		const status = statusOf(r);
		assert.ok(status.includes("BLOCKED/DEFERRED:"), status);
		assert.equal(status.includes("PAUSED/COMPACTED"), false);
	});

	test("retained state and status messages have role user", async () => {
		const r = retainTail([sum("S"), usr("Mission: keep x"), asst("a".repeat(9000)), usr("Do: end"), asst("ack")], await ROPTS("overleg"));
		const roles = r.messages.map((m: any) => m.role);
		assert.equal(roles.filter((x: string) => x === "user").length >= 2, true);
		const state = r.messages.find((m: any) => messageText(m).startsWith(`${RETENTION_MARKER_PREFIX} retained state`));
		const status = r.messages[r.messages.length - 1];
		assert.equal(state.role, "user");
		assert.equal(status.role, "user");
	});
});

describe("boundToolMessage and clipMessage boundary guards", () => {
	test("boundToolMessage ignores null and non-text blocks, even when they carry a text field", () => {
		const msg = { role: "toolResult", content: [null, { type: "thinking", text: "x".repeat(300) }, { type: "text", text: 5 }, { type: "text", text: "y".repeat(300) }, "not a block"] };
		const out = boundToolMessage(msg, 200);
		assert.equal(out.content[0], null);
		assert.equal(out.content[1], msg.content[1], "a thinking block with long text is not clipped");
		assert.equal(out.content[2], msg.content[2], "a text block with non-string text is returned as-is");
		assert.equal(out.content[4], "not a block");
		assert.ok(out.content[3].text.length <= 200);
		const exact = { role: "toolResult", content: [{ type: "text", text: "z".repeat(200) }] };
		assert.equal(boundToolMessage(exact, 200), exact, "a block exactly at the cap is unchanged");
	});

	test("clipMessage ignores null and non-text blocks, even when they carry a text field", () => {
		const msg = { role: "user", content: [null, { type: "thinking", text: "x".repeat(300) }, { type: "text", text: 5 }, { type: "text", text: "y".repeat(300) }] };
		const out = clipMessage(msg, 100);
		assert.equal(out.content[0], null);
		assert.equal(out.content[1], msg.content[1]);
		assert.equal(out.content[2], msg.content[2]);
		assert.ok(out.content[3].text.length <= 200);
		assert.equal(clipMessage({ role: "user", content: "short" }, 100).content, "short");
		const exact = { role: "user", content: [{ type: "text", text: "a".repeat(100) }, { type: "text", text: "b".repeat(300) }] };
		const e = clipMessage(exact, 100);
		assert.equal(e.content[0], exact.content[0], "a block exactly at the remaining budget is not touched");
		assert.equal(e.content[1] === exact.content[1], false);
		assert.equal(e.content[1].text, clipText("b".repeat(300), 200));
		const strExact = { role: "user", content: "z".repeat(100) };
		const se = clipMessage(strExact, 100);
		assert.equal(se.content, strExact.content, "a string exactly at maxChars is unchanged in text");
		assert.equal(se === strExact, false, "but clipped through clipMessage it is a new message object");
	});
});

describe("retainTail: remaining guards, budgets and footer accounting", () => {
	test("a bin command with trailing punctuation is not a command", () => {
		assert.deepEqual(extractCommands("`bin/foo:bar`"), []);
		assert.deepEqual(extractCommands("`bin/foo bar`"), ["bin/foo bar"]);
	});

	test("buildUnits treats a user message carrying a toolCall block as a lines unit, not a tool unit", () => {
		const units = buildUnits([
			{ role: "user", content: [{ type: "toolCall", id: "c1" }] },
			{ role: "toolResult", content: "r" },
		]);
		assert.deepEqual(units, [
			{ kind: "lines", start: 0, end: 1, lineChars: 0, toolChars: 0 },
			{ kind: "tool", start: 1, end: 2, lineChars: 0, toolChars: 1 },
		]);
	});

	test("a kept tool unit's toolChars count against the tool budget for older units", async () => {
		const messages = [
			sum("S"),
			usr("Mission: keep x"),
			toolCall("c1"),
			toolResult("c1", "a".repeat(6000)),
			toolCall("c2"),
			toolResult("c2", "b".repeat(4000)),
			asst("ack"),
		];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.droppedUnits, 1, "c2 (4000) fits in the 6000-char tool budget, c1 (6000) then does not");
		assert.equal(r.messages.some((m: any) => m.toolCallId === "c1"), false);
		assert.equal(r.messages.some((m: any) => m.toolCallId === "c2"), true);
	});

	test("an error tool result counts its full size, so an older result is stubbed", async () => {
		const err = toolResult("e1", "E".repeat(5000), { isError: true });
		const messages = [
			usr("Mission: keep x"),
			...Array.from({ length: 5 }, () => asst("n".repeat(5000))),
			toolCall("c1"),
			toolResult("c1", "a".repeat(6000)),
			toolCall("c2"),
			err,
		];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.level, "replace-tools");
		assert.equal(r.messages.find((m: any) => m.toolCallId === "e1"), err);
		const c1 = messageText(r.messages.find((m: any) => m.toolCallId === "c1"));
		assert.ok(c1.includes("old tool result replaced: tool=read call=c1 original=6000 chars."), c1);
		assert.equal(r.stubbedToolResults, 1);
	});

	test("a tool result that does not fit the tool budget does not count against older ones", async () => {
		const tools = [
			["c6", "s".repeat(400)],
			["c1", "a".repeat(1500)],
			["c2", "b".repeat(1500)],
			["c3", "c".repeat(1500)],
			["c4", "d".repeat(3000)],
			["c5", "e".repeat(1000)],
		] as const;
		const messages: any[] = [usr("Mission: keep x"), ...Array.from({ length: 5 }, () => asst("n".repeat(5000)))];
		for (const [id, text] of tools) messages.push(toolCall(id), toolResult(id, text));
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.level, "replace-tools");
		// newest-first: c5 (1000) fits, c4 (1500) fits, c3 (1500) fits, c2 (1500) fills? 1000+1500*3=5500;
		// c1 (1500) does not fit (7000 > 6000) and must not be counted, so c6 (400) still fits (5900 <= 6000).
		const c6 = messageText(r.messages.find((m: any) => m.toolCallId === "c6"));
		assert.equal(c6, "s".repeat(400), "c6 is kept untouched");
		const c1 = messageText(r.messages.find((m: any) => m.toolCallId === "c1"));
		assert.ok(c1.includes("old tool result replaced: tool=read call=c1"), c1.slice(0, 80));
		assert.equal(r.stubbedToolResults, 1);
	});

	test("a message exactly filling the remaining recent budget is unclipped; one more char clips it", async () => {
		const exactReply = asst("b".repeat(3000));
		const exactUser = usr("a".repeat(5000));
		const r = retainTail([sum("S"), exactUser, exactReply], await ROPTS("overleg"));
		assert.equal(r.messages.find((m: any) => m === exactUser), exactUser, "exactly 8000 chars in total: untouched");
		const overUser = usr("a".repeat(5001));
		const r2 = retainTail([sum("S"), overUser, exactReply], await ROPTS("overleg"));
		assert.equal(r2.messages.find((m: any) => m === overUser), undefined);
		assert.equal(messageText(r2.messages.find((m: any) => m.role === "user" && messageText(m).startsWith("aaa"))), clipText("a".repeat(5001), 5000));
	});

	test("the recent budget shrinks as fitting messages are kept", async () => {
		const user = usr("a".repeat(6000));
		const r = retainTail([sum("S"), user, asst("b".repeat(3000))], await ROPTS("overleg"));
		assert.equal(messageText(r.messages.find((m: any) => m.role === "user" && messageText(m).startsWith("aaa"))), clipText("a".repeat(6000), 5000));
	});

	test("carried state header only emits a header-only state, with no lines", async () => {
		const header = `${RETENTION_MARKER_PREFIX} retained state: distilled from 0 dropped message(s) of this same session; full text stays in the session history (fetch on demand with read offset/limit or context_retrieval).`;
		const prev = usr(header);
		const r = retainTail([sum("S"), prev, usr("Mission: keep x"), asst("ack")], await ROPTS("overleg"));
		assert.equal(stateOf(r), header);
	});

	test("state is emitted from carried lines even without a summary, with no summary dedupe", async () => {
		const carried = "Decision: carried without summary";
		const prev = usr(`${RETENTION_MARKER_PREFIX} retained state: header\n- ${carried}`);
		const messages = [prev, usr("Mission: keep x"), ...Array.from({ length: 8 }, () => asst("k".repeat(6500))), asst("ack")];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.level, "compact");
		assert.equal(r.verification.ok, true);
		assert.equal(stateOf(r).includes(`- ${carried}`), true, stateOf(r).slice(0, 300));
	});

	test("paths and commands are deduplicated and dropped when the summary already names them", async () => {
		const summary = sum("S paths agent/summary-only.ts and `node y`");
		const messages = [
			summary,
			usr("Mission: keep x"),
			asst("Paths: agent/both.ts agent/summary-only.ts Commands: `bin/x`, `node y`"),
			...Array.from({ length: 8 }, (_, i) => asst(`filler ${String(i).padStart(2, "0")} ` + "f".repeat(987))),
			usr("Do: end"),
			asst("ack"),
		];
		const carried = usr(`${RETENTION_MARKER_PREFIX} retained state: header\nPaths: agent/both.ts\nCommands: \`bin/x\``);
		const r = retainTail([messages[0], carried, ...messages.slice(1)], await ROPTS("overleg"));
		const state = stateOf(r);
		assert.ok(state.includes("Paths: agent/both.ts\n") || state.includes("- Paths") || state.includes("Paths: agent/both.ts"), state);
		assert.equal((state.match(/agent\/both\.ts/g) || []).length, 1, "a path in both carried and dropped state appears once");
		assert.equal(state.includes("agent/summary-only.ts"), false, "the summary already names it");
		assert.equal(state.includes("`node y`"), false, "the summary already names the command");
		assert.ok(state.includes("`bin/x`"), state);
		assert.equal((state.match(/`bin\/x`/g) || []).length, 1, "a command carried and dropped appears once");
	});

	test("duplicate state lines collapse on their first 80 characters", async () => {
		const prefix = "Decision: " + "w".repeat(80);
		const lineA = prefix + " A-tail";
		const lineB = prefix + " B-tail";
		const messages = [
			sum("S"),
			usr("Mission: keep x"),
			asst(`${lineA}\n${lineB}`),
			...Array.from({ length: 8 }, (_, i) => asst(`filler ${String(i).padStart(2, "0")} ` + "f".repeat(987))),
			usr("Do: end"),
			asst("ack"),
		];
		const r = retainTail(messages, await ROPTS("overleg"));
		const state = stateOf(r);
		assert.equal(state.split(prefix).length - 1, 1, "two lines sharing the first 80 chars count once");
	});

	test("dropped narrative lines are trimmed before matching and storing", async () => {
		const messages = [
			sum("S"),
			usr("Mission: keep x"),
			asst("   Decision: spaced dropped line   "),
			...Array.from({ length: 8 }, (_, i) => asst(`filler ${String(i).padStart(2, "0")} ` + "f".repeat(987))),
			usr("Do: end"),
			asst("ack"),
		];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.verification.ok, true, JSON.stringify(r.verification.missing));
		assert.ok(stateOf(r).includes("- Decision: spaced dropped line"), stateOf(r));
	});

	test("state line budget: exact fit keeps the line; one extra char omits it loud", async () => {
		const headerOf = (dropped: number) =>
			`${RETENTION_MARKER_PREFIX} retained state: distilled from ${dropped} dropped message(s) of this same session; full text stays in the session history (fetch on demand with read offset/limit or context_retrieval).`;
		const header = headerOf(0);
		// used = header.length + 1; cost = 2 + line.length + 1; exact fit: used + cost === 6000.
		const lineLen = 6000 - (header.length + 1) - 3;
		const make = async (n: number) => {
			const content = `${RETENTION_MARKER_PREFIX} retained state: header\n- Decision: ${"y".repeat(n - 10)}`;
			return retainTail([sum("S"), usr(content), usr("Mission: keep x"), asst("ack")], await ROPTS("overleg"));
		};
		const exact = await make(lineLen);
		assert.ok(stateOf(exact).includes(`- Decision: ${"y".repeat(lineLen - 10)}`), "exact fit is included");
		assert.equal(stateOf(exact).includes("omitted by context-retention"), false);
		assert.equal(stateOf(exact).length, 5999, "the state uses the budget down to the last counted newline");
		const over = await make(lineLen + 1);
		assert.equal(stateOf(over).includes("omitted by context-retention"), true);
		assert.ok(stateOf(over).includes("1 state line(s) omitted"));
		const two = await (async () => {
			const content = `${RETENTION_MARKER_PREFIX} retained state: header\n- Decision: ${"a".repeat(3990)}\n- Decision: ${"b".repeat(3990)}`;
			return retainTail([sum("S"), usr(content), usr("Mission: keep x"), asst("ack")], await ROPTS("overleg"));
		})();
		const twoState = stateOf(two);
		assert.ok(twoState.includes(`- Decision: ${"a".repeat(3990)}`), "the first line fits");
		assert.equal(twoState.includes("bbbb"), false, "the second line is omitted");
		assert.ok(twoState.includes("[... 1 state line(s) omitted by context-retention; the session history keeps them]"), twoState.slice(-200));
	});

	test("the footer reserve decides the last state line: without it the line would fit", async () => {
		const headerOf = (dropped: number) =>
			`${RETENTION_MARKER_PREFIX} retained state: distilled from ${dropped} dropped message(s) of this same session; full text stays in the session history (fetch on demand with read offset/limit or context_retrieval).`;
		const header = headerOf(0);
		const footerText = "Paths: agent/p.ts";
		const reserve = footerText.length + 1;
		// used = header+1, cost = len+3, reserve = footer+1. Pick len so used+cost+reserve = 6002:
		// the original omits the line; a reserve without the +1 would include it.
		const len = 6002 - reserve - (header.length + 1) - 3;
		const build = async (lineLen: number) => {
			const content = `${RETENTION_MARKER_PREFIX} retained state: header\n- Decision: ${"p".repeat(lineLen - 10)}\n${footerText}`;
			return retainTail([sum("S"), usr(content), usr("Mission: keep x"), asst("ack")], await ROPTS("overleg"));
		};
		const omitted = await build(len);
		assert.equal(stateOf(omitted).includes(`- Decision: ${"p".repeat(len - 10)}`), false, "reserve+2 is over budget");
		assert.ok(stateOf(omitted).includes("1 state line(s) omitted"));
		const fits = await build(len - 2);
		assert.equal(stateOf(fits).includes(`- Decision: ${"p".repeat(len - 12)}`), true, "exactly at budget the line is included");
		assert.equal(stateOf(fits).includes("omitted by context-retention"), false);
	});

	test("footer reserve and clipping keep the state within linesMax", async () => {
		const carriedLines = Array.from({ length: 15 }, (_, i) => `- Decision: line ${String(i).padStart(2, "0")} ` + "q".repeat(400)).join("\n");
		const carried = usr(`${RETENTION_MARKER_PREFIX} retained state: header\n${carriedLines}`);
		const paths = Array.from({ length: 200 }, (_, i) => `agent/very/long/directory/name/number${i}/file${i}.ts`).join(", ");
		const old = asst(`Paths: ${paths}`);
		const filler = Array.from({ length: 12 }, (_, i) => asst(`filler ${String(i).padStart(2, "0")} ` + "f".repeat(987)));
		const r = retainTail([sum("S"), carried, usr("start"), ...filler, old, usr("Do: end"), asst("ack")], await ROPTS("overleg"));
		const state = stateOf(r);
		const present = (state.match(/^- Decision: line /gm) || []).length;
		assert.equal(state.includes(`[... ${15 - present} state line(s) omitted by context-retention; the session history keeps them]`), true, state.slice(-300));
		assert.equal(state.length, 6000, "the clipped footer fills the budget exactly");
		// The state is: header, omitted-line notice, then the clipped footer; the whole thing is
		// clipped once at linesMax, and that final marker names the pre-clip length exactly.
		const header = `${RETENTION_MARKER_PREFIX} retained state: distilled from 5 dropped message(s) of this same session; full text stays in the session history (fetch on demand with read offset/limit or context_retrieval).`;
		const omitted = "[... 15 state line(s) omitted by context-retention; the session history keeps them]";
		const room = 6000 - (header.length + 1) - 1;
		const joinLen = header.length + 1 + omitted.length + 1 + room;
		assert.equal(state.endsWith(` …[clipped by context-retention: original=${joinLen} chars]`), true, state.slice(-120));
		assert.equal((state.match(/clipped by context-retention/g) || []).length, 1, "one clip marker only");
		assert.ok(state.includes("number0/file0.ts"), "the footer starts with the first path");
		assert.equal(state.includes("number199/file199.ts"), false, "the footer is clipped");
	});

	test("a clipped footer is not a false retention drop, and numeric ratios are ignored", async () => {
		const longPaths = Array.from({ length: 40 }, (_, i) => `agent/${"segment/".repeat(30)}p${String(i).padStart(2, "0")}.ts`).join(", ");
		const old = asst(`ports 3000/8080 and 127.0.0.1/8080; see ${longPaths}; run \`bin/delegate spawn ${"x".repeat(140)}\``);
		const filler = Array.from({ length: 12 }, (_, i) => asst(`filler ${i} ` + "f".repeat(900)));
		const r = retainTail([sum("S"), usr("start"), ...filler, old, usr("Do: end"), asst("ack")], await ROPTS("overleg"));
		const state = stateOf(r);
		assert.equal(r.verification.ok, true, JSON.stringify(r.verification.missing));
		assert.equal(r.changed, true);
		assert.equal(r.reason, undefined);
		assert.ok(state.includes("clipped by context-retention"), state.slice(-200));
		assert.equal(r.verification.missing.some((m: any) => m.value.includes("3000/8080")), false);
		const clipped = "Paths: agent/a.ts, agent/b.ts …[clipped by context-retention: original=200 chars]";
		assert.equal(verifyRetention("see agent/a.ts and run `bin/preflight --ci`", ["unrelated", clipped]).ok, true);
		assert.equal(verifyRetention("see agent/missing.ts", "Paths: agent/other.ts").ok, false, "unclipped footers keep pointer protection");
		assert.equal(
			verifyRetention("see agent/missing.ts", "[clipped by context-retention: original=5 chars]\nPaths: agent/other.ts").ok,
			false,
			"a clip marker before Paths is not a clipped footer",
		);
	});

	test("a payload over the budget with a non-full level still compacts only when full", async () => {
		// normal level with a summary is full; without a summary it is plain even at replace-tools sizes.
		const tools = Array.from({ length: 5 }, (_, i) => [toolCall(`c${i}`), toolResult(`c${i}`, "t".repeat(7000))]).flat();
		const messages = [usr("Mission: keep x"), ...tools];
		const r = retainTail(messages, await ROPTS("overleg"));
		assert.equal(r.level, "replace-tools");
		assert.equal(r.droppedUnits, 0);
		assert.ok(r.stubbedToolResults > 0);
	});

	test("currentTurnText starts after the last summary, at the newest user message when later, and skips tool results", () => {
		assert.equal(currentTurnText([usr("u"), sum("S"), asst("a")]), "a");
		assert.equal(currentTurnText([asst("a"), usr("u"), asst("b"), usr("u2"), asst("c")]), "u2\nc");
		assert.equal(currentTurnText([usr("only")]), "only");
		assert.equal(currentTurnText([usr("u"), { role: "toolResult", content: "out" }, asst("a")]), "u\na");
		assert.equal(currentTurnText([usr("u"), asst("a"), sum("S2")]), "");
	});
});

describe("retention content regression: stale Do lines and prose pseudopaths", () => {
	test("credible path filtering keeps real/relative paths and rejects prose and numeric noise", () => {
		assert.deepEqual(extractPaths("./agent/x.ts ../agent/y.ts"), ["./agent/x.ts", "../agent/y.ts"]);
		assert.deepEqual(extractPaths("misc/a.b"), ["misc/a.b"]);
		assert.deepEqual(extractPaths("head/rg offset/limit user/assistant"), []);
		assert.deepEqual(extractPaths("xbin/delegate binx/delegate"), [], "roots are anchored");
		assert.deepEqual(extractPaths("script/run scripts/run doc/guide docs/guide"), [
			"script/run",
			"scripts/run",
			"doc/guide",
			"docs/guide",
		]);
		assert.deepEqual(
			extractChangedFiles("modified: 663\nmodified: 663abc\nmodified: abc663\nmodified: 6"),
			["663abc", "abc663"],
			"all-digit status values are prose/line numbers, not files",
		);
	});

	test("carried Do lines are replaced only by a fresh narrative follow-up; tilde paths survive", async () => {
		const carried = usr(`${RETENTION_MARKER_PREFIX} retained state: header\n-  Do: carried old instruction\nPaths: ~/agent/z`);
		const noFresh = await retainTail([sum("S"), carried, usr("Mission: keep x"), asst("ack")], await ROPTS("overleg"));
		assert.equal(noFresh.verification.ok, true, noFresh.reason);
		assert.ok(stateOf(noFresh).includes("carried old instruction"), stateOf(noFresh));
		assert.ok(stateOf(noFresh).includes("~/agent/z"), stateOf(noFresh));

		const withTool = [
			sum("S"),
			carried,
			toolResult("c1", "Do: tool output is not a follow-up"),
			usr("Mission: keep x"),
			asst("ack"),
		];
		const toolFresh = await retainTail(withTool, await ROPTS("overleg"));
		assert.ok(stateOf(toolFresh).includes("carried old instruction"), stateOf(toolFresh));

		const assistantFresh = await retainTail(
			[sum("S"), carried, usr("Mission: keep x"), asst("Do: run `bin/preflight --ci`"), asst("ack")],
			await ROPTS("overleg"),
		);
		assert.equal(stateOf(assistantFresh).includes("carried old instruction"), false, stateOf(assistantFresh));
		assert.ok(assistantFresh.messages.some((m: any) => messageText(m).includes("Do: run `bin/preflight --ci`")));

		const droppedFresh = await retainTail(
			[
				sum("S"),
				carried,
				usr("Mission: keep x"),
				asst("Do: run `bin/preflight --ci`"),
				asst("f".repeat(4000)),
				asst("g".repeat(3980)),
				asst("ack"),
			],
			await ROPTS("overleg"),
		);
		assert.equal(stateOf(droppedFresh).includes("carried old instruction"), false, stateOf(droppedFresh));
		assert.ok(stateOf(droppedFresh).includes("Do: run `bin/preflight --ci`"), stateOf(droppedFresh));

		const spaced = await retainTail(
			[
				sum("S"),
				usr(`${RETENTION_MARKER_PREFIX} retained state: header\n-  Do: spaced old instruction`),
				usr("Mission: keep x\n  Do: run `bin/preflight --base main`"),
				asst("ack"),
			],
			await ROPTS("overleg"),
		);
		assert.equal(stateOf(spaced).includes("spaced old instruction"), false, stateOf(spaced));
	});

	test("66773 est. tokens compacts under each role budget, verification=ok, with clean retained content", async () => {
		const real = "agent/extensions/lib/context-limits.ts";
		const mission = "Mission: keep the retention regression\nDo: run `bin/test-changed --base main`";
		const ack = "Working on it.";
		const padChars = 66773 * 4 - mission.length - ack.length;
		for (const role of ["overleg", "boss", "worker"] as const) {
			const oldState = [
				"[pi context-retention] retained state: distilled earlier",
				"- Do: old finished instruction from before the refactor",
				`Paths: ${real}, head/rg, offset/limit, user/assistant`,
				"Commands: `git diff HEAD`",
				`[pi context-retention] status: level=block role=${role} est.tokens=66773->5734 verification=ok`,
			].join("\n");
			const messages = [usr(oldState), asst("x".repeat(padChars)), usr(mission), asst(ack)];
			const r = await retainTail(messages as any, await ROPTS(role));
			assert.equal(r.tokensBefore, 66773, role);
			assert.equal(r.verification.ok, true, `${role}: ${r.reason ?? ""}`);
			const budget = afterCompactionBudget(role).total;
			assert.ok(r.tokensAfter <= budget, `${role}: ${r.tokensAfter} <= ${budget}`);
			const out = r.messages.map((m: any) => String(m.content)).join("\n");
			assert.doesNotMatch(out, /head\/rg|user\/assistant/, role);
			assert.doesNotMatch(out, /old finished instruction/, role);
			assert.match(out, /Do: run `bin\/test-changed --base main`/, role);
			const state = r.messages.find((m: any) => String(m.content).includes("[pi context-retention] retained state"));
			assert.ok(state, `${role}: compaction distilled a state message`);
			const parsed = parseStateMessage(String(state.content));
			assert.deepEqual(parsed.paths, [real], `${role}: only the real path survives`);
			assert.equal(parsed.lines.some((l) => /old finished instruction/.test(l)), false, role);
		}
	});
});

describe("role-specific retention: Overleg/Boss state vs worker operational state", () => {
	const toolUnit = (id: string, textLen: number) => [
		{ role: "assistant", content: [{ type: "text", text: `run ${id}` }, { type: "toolCall", id, name: "read", arguments: { path: "agent/x.ts" } }] },
		{ role: "toolResult", toolCallId: id, toolName: "read", isError: false, content: [{ type: "text", text: `${"r".repeat(textLen)}` }] },
	];
	const gitStatus = [
		"On branch context-retention-fix",
		"Changes not staged for commit:",
		...Array.from({ length: 30 }, (_, i) => `\tmodified:   agent/extensions/lib/file-${i}.ts`),
	].join("\n");

	/** One fixture sized to the role's real recent/tool budgets so every pre-tail message is dropped. */
	function roleFixture(role: "overleg" | "boss" | "worker") {
		const recentChars = AFTER_COMPACTION_BUDGETS[role].recent * 4;
		const specUser = usr(
			"Spec: /home/mark/.pi/state/spaces/harness/specs/context-retention-fix.spawn.md\n" +
				"Acceptance criteria: bin/test-changed --base main exits 0, bash scripts/mutate-changed.sh prints 100% and bin/preflight --slug x exits 0\n" +
				"Mission: fix the retention classification",
		);
		const prose = (i: number) =>
			asst(
				`thought ${i}: Wait, the injected instruction says "never wait for it" (t35q) ... ` +
					"the plan and old research detail ".repeat(20) +
					" and the agreement was approved earlier ...",
			);
		const decision = asst("Decision: keep the same session after compaction " + "and never spawn a duplicate worker ".repeat(8));
		const nextAction = asst("Do: run `bin/preflight --slug context-retention-fix` then continue with the remaining work on the retention state budget and the report evidence");
		const gitUnit = [
			{ role: "assistant", content: [{ type: "text", text: "checking the branch" }, { type: "toolCall", id: "g1", name: "bash", arguments: { command: "git status" } }] },
			{ role: "toolResult", toolCallId: "g1", toolName: "bash", isError: false, content: [{ type: "text", text: gitStatus }] },
		];
		const t1 = toolUnit("t1", 5000);
		const t2 = toolUnit("t2", 3000);
		const t3 = toolUnit("t3", 2000);
		const ack = asst("ack");
		const lastUser = usr("Do: run `bin/test-changed --base main`");
		const keptTools = role === "worker" ? [t1, t2, t3] : [t2, t3];
		const keptLineChars =
			lineCharsOf(ack) + lineCharsOf(lastUser) + keptTools.reduce((n, unit) => n + lineCharsOf(unit[0]), 0);
		// Leaves 20 chars of recent budget, so no older state message fits in the kept tail.
		const filler = asst("x".repeat(recentChars - keptLineChars - 20));
		return [
			sum("S"),
			specUser,
			prose(0),
			prose(1),
			decision,
			nextAction,
			...gitUnit,
			...t1,
			...t2,
			...t3,
			filler,
			lastUser,
			ack,
		];
	}
	const allText = (r: { messages: any[] }) => r.messages.map(messageText).join("\n");

	test("Overleg/Boss keep explicit state only; a worker also keeps branch and changed files", async () => {
		const worker = retainTail(roleFixture("worker"), await ROPTS("worker"));
		const overleg = retainTail(roleFixture("overleg"), await ROPTS("overleg"));
		const boss = retainTail(roleFixture("boss"), await ROPTS("boss"));
		for (const [name, r] of [["worker", worker], ["overleg", overleg], ["boss", boss]] as const) {
			assert.equal(r.verification.ok, true, `${name}: ${JSON.stringify(r.verification.missing)}`);
			assert.equal(r.droppedUnits > 0, true, `${name} dropped older units`);
			const text = allText(r);
			// Real explicit state survives: decision, acceptance/spec lines and the next action.
			assert.ok(text.includes("Decision: keep the same session after compaction"), `${name}: real decision kept`);
			assert.ok(text.includes("Spec: /home/mark/.pi/state/spaces/harness/specs/context-retention-fix.spawn.md"), `${name}: spec line kept`);
			assert.ok(text.includes("Acceptance criteria: bin/test-changed --base main exits 0"), `${name}: acceptance criterion kept`);
			assert.ok(text.includes("Do: run `bin/preflight --slug context-retention-fix`"), `${name}: next action kept`);
			// Planning prose and thinking are dropped, and never block compaction.
			const state = stateOf(r);
			assert.equal(state.includes("injected instruction"), false, `${name}: prose is not distilled`);
			assert.equal(state.includes("thought 0"), false, `${name}: thinking is not distilled`);
			assert.equal(
				r.messages.some((m: any) => messageText(m).includes("thought 0:")),
				false,
				`${name}: dropped prose leaves the payload`,
			);
		}
		// A worker keeps its operational state: branch and changed files from the dropped git status.
		const workerState = stateOf(worker);
		assert.ok(workerState.includes("- Branch: context-retention-fix"), workerState);
		assert.ok(workerState.includes("- Changed files: agent/extensions/lib/file-0.ts, agent/extensions/lib/file-1.ts"), workerState);
		assert.ok(workerState.includes("file-2.ts"), workerState);
		assert.ok(workerState.includes("clipped by context-retention"), "long Changed files line is clipped");
		assert.equal(workerState.includes("file-29.ts"), false, "clipping drops the tail of the changed-files list");
		// Overleg and Boss keep only task state: no branch/changed-files lines, and a 1-2k state budget.
		for (const r of [overleg, boss]) {
			const state = stateOf(r);
			assert.equal(state.includes("Branch:"), false, "Overleg/Boss do not distill a branch line");
			assert.equal(state.includes("Changed files:"), false, "Overleg/Boss do not distill changed files");
			assert.ok(r.after.lines <= 1500, `Overleg/Boss state budget <= 1.5k tokens, got ${r.after.lines}`);
		}
		assert.ok(worker.after.lines <= 1000, `worker state budget <= 1k tokens, got ${worker.after.lines}`);
	});

	test("worker replace-tools keeps the failed result content and stubs older results", async () => {
		const failed = { role: "toolResult", toolCallId: "f1", toolName: "bash", isError: false, content: [{ type: "text", text: `not ok 1 - old failure\n${"e".repeat(5000)}` }] };
		const neighbor = { role: "toolResult", toolCallId: "n1", toolName: "bash", isError: false, content: [{ type: "text", text: `old neighbour\n${"n".repeat(5000)}` }] };
		const newest = { role: "toolResult", toolCallId: "z1", toolName: "bash", isError: false, content: [{ type: "text", text: `newest output\n${"z".repeat(10000)}` }] };
		const messages = [usr("Mission: fix the retention"), failed, neighbor, newest, asst("filler " + "f".repeat(120000)), usr("Do: run `bin/test-changed --base main`"), asst("ack")];
		const r = retainTail(messages, await ROPTS("worker"));
		assert.equal(r.level, "replace-tools");
		assert.equal(r.changed, true);
		assert.equal(r.verification.ok, true, JSON.stringify(r.verification.missing));
		const keptFailed = r.messages.find((m: any) => m.toolCallId === "f1");
		assert.ok(messageText(keptFailed).includes("not ok 1 - old failure"), "failed result stays content");
		const keptNeighbor = r.messages.find((m: any) => m.toolCallId === "n1");
		assert.ok(messageText(keptNeighbor).startsWith(`${RETENTION_MARKER_PREFIX} old tool result replaced`), "the older neighbour beyond the tool budget is stubbed");
	});

	test("a worker keeps Branch without Changed files, Changed files without Branch, and clipped state", async () => {
		const workerRecent = AFTER_COMPACTION_BUDGETS.worker.recent * 4;
		const make = async (gitText: string) => {
			const unit = [
				{ role: "assistant", content: [{ type: "text", text: "git" }, { type: "toolCall", id: "g1", name: "bash", arguments: {} }] },
				{ role: "toolResult", toolCallId: "g1", toolName: "bash", isError: false, content: [{ type: "text", text: gitText }] },
			];
			const ack = asst("ack");
			const lastUser = usr("Do: run `bin/test-changed --base main`");
			const filler = asst("x".repeat(workerRecent - 5 - lineCharsOf(ack) - lineCharsOf(lastUser)));
			return [sum("S"), ...unit, filler, lastUser, ack];
		};
		const branchOnly = retainTail(await make("On branch feature-x\nnothing to commit, working tree clean"), await ROPTS("worker"));
		assert.equal(branchOnly.verification.ok, true, JSON.stringify(branchOnly.verification.missing));
		const branchState = stateOf(branchOnly);
		assert.ok(branchState.includes("- Branch: feature-x"), branchState);
		assert.equal(branchState.includes("Changed files:"), false, "no Changed files line when none were reported");
		const longBranch = "b".repeat(450);
		const clippedBranch = retainTail(await make(`On branch ${longBranch}\nnothing to commit`), await ROPTS("worker"));
		const clippedState = stateOf(clippedBranch);
		assert.ok(clippedState.includes("clipped by context-retention"), clippedState);
		assert.equal(clippedState.includes(longBranch), false, "the long Branch line is clipped");
		const filesOnly = retainTail(await make("modified: agent/only.ts\nmodified: agent/second.ts"), await ROPTS("worker"));
		assert.equal(filesOnly.verification.ok, true, JSON.stringify(filesOnly.verification.missing));
		const filesState = stateOf(filesOnly);
		assert.ok(filesState.includes("- Changed files: agent/only.ts, agent/second.ts"), filesState);
		assert.equal(filesState.includes("Branch:"), false, "no Branch line when none was reported");
	});

	test("a worker without changed-file lines keeps Branch, and dropped tool outputs stay newline-separated", async () => {
		const workerRecent = AFTER_COMPACTION_BUDGETS.worker.recent * 4;
		const ack = asst("ack");
		const lastUser = usr("Do: run `bin/preflight --slug x`");
		const filler = asst("x".repeat(workerRecent - 5 - lineCharsOf(ack) - lineCharsOf(lastUser)));
		const oldA = [
			{ role: "assistant", content: [{ type: "text", text: "git a" }, { type: "toolCall", id: "a1", name: "bash", arguments: {} }] },
			{ role: "toolResult", toolCallId: "a1", toolName: "bash", isError: false, content: [{ type: "text", text: "modified: agent/a.ts" }] },
		];
		const oldB = [
			{ role: "assistant", content: [{ type: "text", text: "git b" }, { type: "toolCall", id: "a2", name: "bash", arguments: {} }] },
			{ role: "toolResult", toolCallId: "a2", toolName: "bash", isError: false, content: [{ type: "text", text: "modified: agent/b.ts" }] },
		];
		const r = retainTail([sum("S"), ...oldA, ...oldB, filler, lastUser, ack], await ROPTS("worker"));
		assert.equal(r.verification.ok, true, JSON.stringify(r.verification.missing));
		const state = stateOf(r);
		assert.ok(state.includes("- Changed files: agent/a.ts, agent/b.ts"), state);
	});

	test("a stale assistant report that says 'not ok' is not a failed tool result", async () => {
		const workerRecent = AFTER_COMPACTION_BUDGETS.worker.recent * 4;
		const ack = asst("ack");
		const lastUser = usr("Do: run `bin/test-changed --base main`");
		const stale = asst("not ok 1 - old stale report that was already fixed");
		const filler = asst("x".repeat(workerRecent - 10 - lineCharsOf(ack) - lineCharsOf(lastUser)));
		const r = retainTail([sum("S"), stale, filler, lastUser, ack], await ROPTS("worker"));
		assert.equal(r.verification.ok, true, JSON.stringify(r.verification.missing));
		assert.equal(allText(r).includes("stale report"), false, "the stale assistant message is dropped");
		assert.ok(r.droppedUnits > 0);
	});

	test("dropped messages are joined with newlines so a later state line is not swallowed", async () => {
		const workerRecent = AFTER_COMPACTION_BUDGETS.worker.recent * 4;
		const ack = asst("ack");
		const lastUser = usr("Do: run `bin/preflight --slug x`");
		const filler = asst("x".repeat(workerRecent - 20 - lineCharsOf(ack) - lineCharsOf(lastUser)));
		const oldEnd = asst("older work ends without a period");
		const oldAgreement = asst("Agreement: keep the same session after compaction");
		const r = retainTail([sum("S"), oldEnd, oldAgreement, filler, lastUser, ack], await ROPTS("worker"));
		assert.equal(r.verification.ok, true, JSON.stringify(r.verification.missing));
		const state = stateOf(r);
		assert.ok(state.includes("- Agreement: keep the same session after compaction"), state);
	});

	test("a worker keeps the newest failed-test and error tool results from a long tool chain; Overleg drops them", async () => {
		const chain = (failed: "failedTest" | "isError") => {
			const failedResult =
				failed === "failedTest"
					? { role: "toolResult", toolCallId: "c1", toolName: "bash", isError: false, content: [{ type: "text", text: `not ok 1 - retention\n# fail 1\nAssertionError: expected 2\n${"e".repeat(2400)}` }] }
					: { role: "toolResult", toolCallId: "c1", toolName: "bash", isError: true, content: [{ type: "text", text: `boom: the gate refused\n${"e".repeat(2400)}` }] };
			const messages: any[] = [
				sum("S"),
				{ role: "assistant", content: [{ type: "text", text: "run the suite" }, { type: "toolCall", id: "c1", name: "bash", arguments: {} }] },
				failedResult,
			];
			for (let i = 0; i < 12; i += 1) {
				messages.push({
					role: "assistant",
					content: [{ type: "text", text: `step ${i}` }, { type: "toolCall", id: `c${i + 2}`, name: "read", arguments: {} }],
				});
				messages.push({
					role: "toolResult",
					toolCallId: `c${i + 2}`,
					toolName: "read",
					isError: false,
					content: [{ type: "text", text: `agent/x.ts:${i}: ` + "x".repeat(i === 11 ? 5000 : 3000) }],
				});
			}
			messages.push(usr("Do: run `bin/preflight --slug context-retention-fix`"), asst("ack"));
			return messages;
		};

		for (const failed of ["failedTest", "isError"] as const) {
			const messages = chain(failed);
			const worker = retainTail(messages, await ROPTS("worker"));
			assert.equal(worker.verification.ok, true, JSON.stringify(worker.verification.missing));
			const keptWorker = worker.messages.filter((m: any) => m.role === "toolResult").map((m: any) => ({ id: m.toolCallId, text: messageText(m) }));
			const failedMsg = keptWorker.find((m: any) => m.id === "c1");
			assert.ok(failedMsg, `${failed}: the failed tool result stays in the worker tail`);
			assert.equal(failedMsg.text.startsWith("[pi context-retention] old tool result replaced"), false, `${failed}: kept as content, not stubbed`);
			assert.ok(worker.messages.some((m: any) => m.toolCallId === "c1"), "its assistant tool call stays paired with it");
			// The newest tool result is kept as well: the chain's tail is the current state.
			assert.ok(keptWorker.some((m: any) => m.id === "c13"), "the newest tool result stays");
			for (const msg of worker.messages) {
				if (msg?.role !== "toolResult") continue;
				assert.ok(messageText(msg).length <= 6000, `worker tool result ${messageText(msg).length} chars`);
			}
			// Overleg does not force-keep an old failure: it keeps explicit state only.
			const overleg = retainTail(messages, await ROPTS("overleg"));
			assert.equal(overleg.verification.ok, true, JSON.stringify(overleg.verification.missing));
			const overlegIds = overleg.messages.filter((m: any) => m.role === "toolResult").map((m: any) => m.toolCallId);
			assert.equal(overlegIds.includes("c1"), false, `${failed}: Overleg drops the older failed unit`);
			assert.ok(overlegIds.includes("c13"), "Overleg keeps the newest tool result");
		}
	});
});

describe("context limit role/default parity with the guard", () => {
	test("roleForSession follows the guard's sessionRole for every role signal and conflict", () => {
		const cases: { env: NodeJS.ProcessEnv; sessionFile?: string; role: "overleg" | "boss" | "worker" }[] = [
			// Real Overleg: PI_CONTEXT_ROLE or the saved overleg.jsonl file.
			{ env: { PI_CONTEXT_ROLE: "overleg" }, sessionFile: "/x/boss.jsonl", role: "overleg" },
			{ env: { PI_CONTEXT_ROLE: " OVERLEG " }, sessionFile: "/x/boss.jsonl", role: "overleg" },
			{ env: {}, sessionFile: "/x/overleg.jsonl", role: "overleg" },
			{ env: { PI_SPACE_ROLE: "boss" }, sessionFile: "/x/overleg.jsonl", role: "overleg" },
			// PI_SPACE_ROLE is worker's fallback, not a promotion to PI_CONTEXT_ROLE.
			{ env: { PI_SPACE_ROLE: "overleg" }, sessionFile: "/x/boss.jsonl", role: "boss" },
			{ env: { PI_SPACE_ROLE: "boss" }, sessionFile: "/x/boss.jsonl", role: "boss" },
			{ env: {}, sessionFile: "/x/boss.jsonl", role: "boss" },
			{ env: {}, role: "boss" },
			// Worker signals, including worker markers beating an inherited Overleg role.
			{ env: { PI_SPACE_ROLE: "worker" }, sessionFile: "/x/boss.jsonl", role: "worker" },
			{ env: { PI_CONTEXT_ROLE: "worker" }, sessionFile: "/x/boss.jsonl", role: "worker" },
			{ env: { PI_CONTEXT_ROLE: " WORKER " }, sessionFile: "/x/boss.jsonl", role: "worker" },
			{ env: { PI_WORKER: "1" }, sessionFile: "/x/overleg.jsonl", role: "worker" },
			{ env: { PI_WORKER_PORT: "3440" }, sessionFile: "/x/boss.jsonl", role: "worker" },
			{ env: { PI_WORKER_PORTS: "3449" }, sessionFile: "/x/boss.jsonl", role: "worker" },
			{ env: { AGENT_SLUG: "w1", PI_CONTEXT_ROLE: "overleg" }, sessionFile: "/x/overleg.jsonl", role: "worker" },
			{ env: { PI_SPACE_ROLE: "overleg", PI_WORKER_PORTS: "3449" }, sessionFile: "/x/boss.jsonl", role: "worker" },
			// Conflicting signals: PI_CONTEXT_ROLE wins Overleg detection; worker markers still win.
			{ env: { PI_CONTEXT_ROLE: "boss", PI_SPACE_ROLE: "overleg" }, sessionFile: "/x/boss.jsonl", role: "boss" },
			{ env: { PI_CONTEXT_ROLE: "boss" }, sessionFile: "/x/overleg.jsonl", role: "boss" },
			{ env: { PI_CONTEXT_ROLE: "overleg", PI_SPACE_ROLE: "worker" }, sessionFile: "/x/boss.jsonl", role: "overleg" },
			{ env: { PI_CONTEXT_ROLE: "boss", PI_SPACE_ROLE: "worker" }, sessionFile: "/x/boss.jsonl", role: "boss" },
		];
		for (const c of cases) {
			assert.equal(sessionRole(c.env, c.sessionFile), c.role, JSON.stringify(c));
			assert.equal(roleForSession(c.sessionFile, c.env), c.role, JSON.stringify(c));
		}
		assert.equal(isOverlegRole({ PI_SPACE_ROLE: "overleg" }), false);
		assert.equal(isOverlegRole({ PI_CONTEXT_ROLE: "boss" }, "/x/overleg.jsonl"), false);
		assert.equal(isOverlegRole({}, "/x/overleg.jsonl"), true);
		assert.equal(isWorkerRole({ AGENT_SLUG: "w1", PI_CONTEXT_ROLE: "overleg" }), true);
		assert.equal(isWorkerRole({ PI_WORKER: "1" }), true);
		assert.equal(isWorkerRole({ PI_WORKER_PORT: "3440" }), true);
		assert.equal(isWorkerRole({ PI_WORKER_PORTS: "3449" }), true);
		assert.equal(isWorkerRole({ PI_CONTEXT_ROLE: "WORKER" }), true);
		assert.equal(isWorkerRole({ PI_SPACE_ROLE: "worker" }), true);
		assert.equal(isWorkerRole({ PI_CONTEXT_ROLE: "boss", PI_SPACE_ROLE: "worker" }), false);
		assert.equal(isWorkerRole({ PI_SPACE_ROLE: "boss" }), false);
		assert.equal(isWorkerRole({}), false);
	});

	test("real Overleg and Boss/worker defaults agree with effectiveThreshold; PI_SPACE_ROLE-only is Boss", () => {
		assert.equal(DEFAULT_WORKER_MAX_CONTEXT_TOKENS, 180000);
		assert.deepEqual(effectiveThreshold("worker", {}, {}), { tokens: 180000, source: "default" });
		assert.deepEqual(effectiveThreshold("boss", {}, {}), { tokens: 120000, source: "default" });
		assert.deepEqual(effectiveThreshold("overleg", {}, {}), { tokens: 16000, source: "default" });
		// Real Overleg threshold via PI_CONTEXT_ROLE or overleg.jsonl is 16000; PI_SPACE_ROLE-only is Boss 120000.
		const overlegContextRole = sessionRole({ PI_CONTEXT_ROLE: "overleg" }, "/x/boss.jsonl");
		const overlegFile = sessionRole({}, "/x/overleg.jsonl");
		const spaceRoleOnly = sessionRole({ PI_SPACE_ROLE: "overleg" }, "/x/boss.jsonl");
		assert.equal(effectiveThreshold(overlegContextRole, {}, {}).tokens, 16000);
		assert.equal(effectiveThreshold(overlegFile, {}, {}).tokens, 16000);
		assert.equal(effectiveThreshold(spaceRoleOnly, {}, {}).tokens, 120000);
		assert.equal(tokenLimitFor(parseContextSettings(undefined, undefined, overlegContextRole), overlegContextRole), 16000);
		assert.equal(tokenLimitFor(parseContextSettings(undefined, undefined, spaceRoleOnly), spaceRoleOnly), 120000);
		assert.equal(tokenLimitFor(parseContextSettings(undefined, undefined, "worker"), "worker"), 180000);
		assert.equal(tokenLimitFor(null as any, "worker"), 180000);
		assert.equal(tokenLimitFor(null as any, "boss"), 120000);
		assert.equal(tokenLimitFor(null as any, "overleg"), 16000);
		// Invalid values fall back through the same role selector.
		assert.equal(tokenLimitFor({ max_context_tokens: 0 as any, overleg_max_context_tokens: 0 as any }, "worker"), 180000);
		assert.equal(tokenLimitFor({ max_context_tokens: 1.5 as any, overleg_max_context_tokens: 1.5 as any }, "boss"), 120000);
		assert.equal(tokenLimitFor({ max_context_tokens: "9000" as any, overleg_max_context_tokens: "9000" as any }, "overleg"), 16000);
		assert.equal(tokenLimitFor({ max_context_tokens: 120000, overleg_max_context_tokens: 16000 }, "worker"), 120000);
	});

	test("explicit 120000 stays 120000 while missing settings take the role default", () => {
		assert.deepEqual(effectiveThreshold("worker", { max_context_tokens: 120000 }, {}), {
			tokens: 120000,
			source: "global",
		});
		assert.deepEqual(effectiveThreshold("boss", { max_context_tokens: 120000 }, {}), {
			tokens: 120000,
			source: "global",
		});
		assert.deepEqual(
			effectiveThreshold("worker", { max_context_tokens: 120000 }, { max_context_tokens: 100000 }),
			{ tokens: 100000, source: "space" },
		);
		assert.deepEqual(effectiveThreshold("overleg", { overleg_max_context_tokens: 120000 }, {}), {
			tokens: 120000,
			source: "global",
		});
		assert.deepEqual(effectiveThreshold("overleg", { overleg_max_context_tokens: 120000 }, { overleg_max_context_tokens: 100000 }), {
			tokens: 100000,
			source: "space",
		});
		assert.deepEqual(effectiveThreshold("worker", { overleg_max_context_tokens: 20000 }, {}), {
			tokens: 180000,
			source: "default",
		});
		assert.deepEqual(effectiveThreshold("boss", { overleg_max_context_tokens: 20000 }, {}), {
			tokens: 120000,
			source: "default",
		});
		assert.deepEqual(parseContextSettings(undefined, undefined, "worker"), {
			max_context_tokens: 180000,
			overleg_max_context_tokens: 16000,
		});
		assert.deepEqual(parseContextSettings({ max_context_tokens: 120000 }, undefined, "worker"), {
			max_context_tokens: 120000,
			overleg_max_context_tokens: 16000,
		});
		assert.deepEqual(parseContextSettings(undefined, undefined), {
			max_context_tokens: 120000,
			overleg_max_context_tokens: 16000,
		});
		assert.deepEqual(parseContextSettings({ max_context_tokens: 120000 }, undefined, "overleg"), {
			max_context_tokens: 120000,
			overleg_max_context_tokens: 16000,
		});
		assert.deepEqual(parseContextSettingsKeys({ max_context_tokens: 0, overleg_max_context_tokens: 1.5 }), {});
		assert.deepEqual(parseContextSettingsKeys("not json"), {});
		assert.deepEqual(
			parseContextSettings({ max_context_tokens: 200000, overleg_max_context_tokens: 40000 }, { max_context_tokens: 100000, overleg_max_context_tokens: 20000 }, "worker"),
			{ max_context_tokens: 100000, overleg_max_context_tokens: 20000 },
		);
		assert.deepEqual(parseContextSettings({ max_context_tokens: 200000 }, { max_context_tokens: 100000 }, "boss"), {
			max_context_tokens: 100000,
			overleg_max_context_tokens: 16000,
		});
	});
});
