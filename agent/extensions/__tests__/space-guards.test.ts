/**
 * space-guards: a space's own guards, read from `state/spaces/<slug>/guards.json`.
 *
 * The subject is `agent/extensions/space-guards.ts`. The space resolution, the guard file
 * reader, the workflow trigger parser and the decision are pure enough to be fed directly; the
 * handler is exercised through the fake pi so the once-a-session warning on a broken file and
 * the block on a landing command are covered without a running pi.
 */
import "./helpers/hooks.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";

const mod = await import("../space-guards.ts");
const spaceGuards = mod.default;
const { readGuards, repoGuardReason, resolveSpace, spaceGuardReason, workflowReason, workflowTriggers } = mod;

const dirs: string[] = [];
function tmp(name: string): string {
	const dir = mkdtempSync(join(tmpdir(), `pi-space-guards-${name}-`));
	dirs.push(dir);
	return dir;
}
const env = { ...process.env };
after(() => {
	for (const key of ["PI_BOSS_ROOT", "PI_MASTER_ROOT", "PI_HOME", "PI_SPACE_SLUG"]) {
		const value = env[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A folder for a project to live in. */
function project(name: string): string {
	const dir = join(tmp(name), "proj");
	mkdirSync(dir, { recursive: true });
	return dir;
}

/** A `state/spaces/<slug>/space.json` per entry, plus `guards.json` when given. */
function spacesFixture(
	name: string,
	entries: { slug: string; project: string; guards?: string }[],
): string {
	const root = tmp(name);
	const dir = join(root, "state", "spaces");
	for (const entry of entries) {
		const space = join(dir, entry.slug);
		mkdirSync(space, { recursive: true });
		writeFileSync(join(space, "space.json"), JSON.stringify({ name: entry.slug, project: entry.project }));
		if (entry.guards !== undefined) writeFileSync(join(space, "guards.json"), entry.guards);
	}
	return root;
}

/** A repository folder with the given relative files written into it. */
function repo(name: string, files: Record<string, string>): string {
	const root = join(tmp(name), "repo");
	mkdirSync(root, { recursive: true });
	for (const [rel, text] of Object.entries(files)) {
		mkdirSync(join(root, rel, ".."), { recursive: true });
		writeFileSync(join(root, rel), text);
	}
	return root;
}

const MANUAL_ONLY = { workflows_manual_only: true, dependabot_off: true };
const PUSH_WORKFLOW = ["name: ci", "on:", "  push:", "    branches: [main]", "jobs: {}"].join("\n");
const MANUAL_WORKFLOW = ["name: ci", "on:", "  workflow_dispatch:", "jobs: {}"].join("\n");

describe("resolveSpace", () => {
	const proj = project("resolve-proj");
	const deep = project("resolve-deep");
	const elsewhere = tmp("resolve-out");
	mkdirSync(join(proj, "sub", "dir"), { recursive: true });
	const root = spacesFixture("resolve", [
		{ slug: "outer", project: proj },
		{ slug: "inner", project: join(proj, "sub") },
		{ slug: "deep", project: deep },
	]);
	const spaces = join(root, "state", "spaces");

	test("PI_SPACE_SLUG wins over the folder the session is in", () => {
		assert.equal(resolveSpace(deep, spaces, "deep"), "deep");
		assert.equal(resolveSpace(deep, spaces, "  named  "), "named");
	});

	test("with no slug, the longest project containing cwd wins", () => {
		assert.equal(resolveSpace(join(proj, "sub", "dir"), spaces, ""), "inner");
		assert.equal(resolveSpace(proj, spaces, ""), "outer");
		// A folder just outside the project is no space at all.
		assert.equal(resolveSpace(join(proj, "..", "proj-other"), spaces, ""), null);
		assert.equal(resolveSpace(elsewhere, spaces, ""), null);
	});

	test("a session with no cwd is judged in this process's own folder", () => {
		const saved = process.cwd();
		process.chdir(proj);
		try {
			assert.equal(resolveSpace(undefined as unknown as string, spaces, ""), "outer");
		} finally {
			process.chdir(saved);
		}
	});

	test("with no slug in the environment either, the folder decides", () => {
		const before = process.env.PI_SPACE_SLUG;
		delete process.env.PI_SPACE_SLUG;
		try {
			assert.equal(resolveSpace(join(proj, "sub", "dir"), spaces), "inner");
		} finally {
			if (before !== undefined) process.env.PI_SPACE_SLUG = before;
		}
	});
});

describe("readGuards", () => {
	test("a space with all three keys reads them back", () => {
		const proj = project("read");
		const root = spacesFixture("read", [
			{ slug: "demo", project: proj, guards: JSON.stringify({ ...MANUAL_ONLY, merge_guard: false }) },
		]);
		const read = readGuards(join(root, "state", "spaces"), "demo");
		assert.deepEqual(read.guards, { merge_guard: false, workflows_manual_only: true, dependabot_off: true });
		assert.equal(read.broken, null);
	});

	test("unknown keys and non-boolean values are ignored", () => {
		const proj = project("unknown");
		const root = spacesFixture("unknown", [
			{
				slug: "demo",
				project: proj,
				guards: JSON.stringify({
					extra: true,
					merge_guard: 0,
					workflows_manual_only: "yes",
					dependabot_off: "yes",
				}),
			},
		]);
		const read = readGuards(join(root, "state", "spaces"), "demo");
		assert.deepEqual(read.guards, {});
		assert.equal(read.broken, null);
	});

	test("no file, no space and a non-record all mean no override and no warning", () => {
		const proj = project("nofile");
		const root = spacesFixture("nofile", [
			{ slug: "demo", project: proj },
			{ slug: "array", project: proj, guards: "[1,2]" },
			{ slug: "null", project: proj, guards: "null" },
			{ slug: "number", project: proj, guards: "5" },
			{ slug: "text", project: proj, guards: '"guards"' },
		]);
		const spaces = join(root, "state", "spaces");
		// A stray guards.json in the spaces folder itself is no space's record.
		writeFileSync(join(spaces, "guards.json"), JSON.stringify({ merge_guard: false }));
		assert.deepEqual(readGuards(spaces, "demo"), { guards: {}, broken: null });
		assert.deepEqual(readGuards(spaces, ""), { guards: {}, broken: null });
		assert.deepEqual(readGuards(spaces, "missing"), { guards: {}, broken: null });
		for (const slug of ["array", "null", "number", "text"]) {
			const read = readGuards(spaces, slug);
			assert.deepEqual(read.guards, {}, slug);
			assert.match(String(read.broken), /not a JSON object/, slug);
		}
	});

	test("a broken file names itself in the warning", () => {
		const proj = project("broken");
		const root = spacesFixture("broken", [{ slug: "demo", project: proj, guards: "{not json" }]);
		const read = readGuards(join(root, "state", "spaces"), "demo");
		assert.deepEqual(read.guards, {});
		assert.match(String(read.broken), /guards\.json is not JSON/);
	});
});

describe("workflow triggers", () => {
	test("the block form lists every key it names", () => {
		assert.deepEqual(workflowTriggers(PUSH_WORKFLOW), ["push"]);
		assert.deepEqual(workflowTriggers(MANUAL_WORKFLOW), ["workflow_dispatch"]);
		assert.deepEqual(
			workflowTriggers(["on:", "  push:", "    branches: [main]", "  pull_request:", "jobs: {}"].join("\n")),
			["push", "pull_request"],
		);
	});

	test("comments, blank lines and indented values are not triggers", () => {
		const text = ["on:", "  # a comment", "", "  workflow_dispatch:", "    inputs: {}", "jobs: {}"].join("\n");
		assert.deepEqual(workflowTriggers(text), ["workflow_dispatch"]);
	});

	test("the inline and list forms are read", () => {
		assert.deepEqual(workflowTriggers("on: push\njobs: {}"), ["push"]);
		assert.deepEqual(workflowTriggers('on: "workflow_dispatch"\njobs: {}'), ["workflow_dispatch"]);
		assert.deepEqual(workflowTriggers("on: 'workflow_dispatch'\njobs: {}"), ["workflow_dispatch"]);
		assert.deepEqual(workflowTriggers("on: [push, workflow_dispatch]\njobs: {}"), ["push", "workflow_dispatch"]);
		assert.deepEqual(workflowTriggers("on: [push,]\njobs: {}"), ["push"]);
		assert.deepEqual(workflowTriggers("on: push  # on every push\njobs: {}"), ["push"]);
	});

	test("the block form also reads a list of triggers", () => {
		assert.deepEqual(workflowTriggers("on:\n  - push\n  - schedule\njobs: {}"), ["push", "schedule"]);
		assert.deepEqual(workflowTriggers("on:\n  -  push\n"), ["push"]);
		assert.deepEqual(workflowTriggers("on:\n  - push}\n"), []);
		assert.deepEqual(workflowTriggers("on:\n  - name: x\n"), []);
	});

	test("only a top-level `on:` names triggers", () => {
		assert.deepEqual(workflowTriggers("name: ci\njobs: {}"), []);
		// `onx:` is another key, and an indented `on:` belongs to a job.
		assert.deepEqual(workflowTriggers("onx: push\n"), []);
		assert.deepEqual(workflowTriggers("jobs:\n  on: push\n"), []);
	});

	test("a workflow that starts with `on:` is read like any other", () => {
		assert.deepEqual(workflowTriggers("on: push\njobs: {}"), ["push"]);
		assert.deepEqual(workflowTriggers("on:\n  workflow_dispatch:\njobs: {}"), ["workflow_dispatch"]);
	});

	test("the block ends at the next top-level key, and comments do not end it", () => {
		assert.deepEqual(
			workflowTriggers("on:\n  workflow_dispatch:\njobs:\n  push:\n"),
			["workflow_dispatch"],
		);
		assert.deepEqual(
			workflowTriggers("on:\n  workflow_dispatch:\njobs:{}\n  push:\n"),
			["workflow_dispatch"],
		);
		assert.deepEqual(workflowTriggers("on:\n# a comment\n  push:\n"), ["push"]);
		assert.deepEqual(workflowTriggers("on:\n  push: # every push\n"), ["push"]);
		assert.deepEqual(
			workflowTriggers("on:\n  workflow_dispatch:\njobs:{}#x\n  push:\n"),
			["workflow_dispatch"],
		);
	});

	test("a trigger key may not be followed by junk, and a colon may have space before it", () => {
		assert.deepEqual(workflowTriggers("on:\n  workflow_dispatch :\n"), ["workflow_dispatch"]);
		assert.deepEqual(workflowTriggers("on:\n  workflow_dispatch:\n  not a key\n"), ["workflow_dispatch"]);
		assert.deepEqual(workflowTriggers("on:\n  x - push\n"), []);
		assert.deepEqual(workflowTriggers("on: [push\n"), ["[push"]);
		assert.deepEqual(workflowTriggers("on: push]\n"), ["push]"]);
	});

	test("indentation is read from the first real line, whatever it is made of", () => {
		// A blank line of spaces after `on:` is still blank, not the block's indent.
		assert.deepEqual(workflowTriggers("on:\n    \n  workflow_dispatch:\n"), ["workflow_dispatch"]);
		// A comment at another indent does not set it either.
		assert.deepEqual(
			workflowTriggers("on:\n  # a comment\n    workflow_dispatch:\n"),
			["workflow_dispatch"],
		);
		// A tab is indentation as much as a space is.
		assert.deepEqual(workflowTriggers("on:\n\tworkflow_dispatch:\n"), ["workflow_dispatch"]);
	});

	test("a file with any other trigger is refused, naming the file and the trigger", () => {
		const reason = workflowReason(".github/workflows/ci.yml", PUSH_WORKFLOW);
		assert.match(String(reason), /\.github\/workflows\/ci\.yml/);
		assert.match(String(reason), /trigger push/);
		const both = workflowReason(".github/workflows/ci.yaml", "on: [pull_request, workflow_dispatch]\n");
		assert.match(String(both), /trigger pull_request/);
		const two = workflowReason(".github/workflows/ci.yaml", "on: [push, pull_request]\n");
		assert.match(String(two), /trigger push, pull_request/);
	});

	test("a file with only workflow_dispatch passes, and one with no on: says so", () => {
		assert.equal(workflowReason(".github/workflows/ci.yml", MANUAL_WORKFLOW), null);
		assert.match(String(workflowReason(".github/workflows/ci.yml", "name: ci\njobs: {}")), /no workflow_dispatch/);
	});
});

describe("the repository's guards", () => {
	test("every workflow file is checked, .yml and .yaml alike", () => {
		const good = repo("good", { ".github/workflows/ci.yml": MANUAL_WORKFLOW, ".github/workflows/rel.yaml": MANUAL_WORKFLOW });
		assert.equal(repoGuardReason(MANUAL_ONLY, good), null);
		const bad = repo("bad", { ".github/workflows/ci.yaml": PUSH_WORKFLOW });
		assert.match(String(repoGuardReason(MANUAL_ONLY, bad)), /ci\.yaml has trigger push/);
		// One good file before the bad one does not hide it.
		const mixed = repo("mixed", { ".github/workflows/a.yml": MANUAL_WORKFLOW, ".github/workflows/b.yml": PUSH_WORKFLOW });
		assert.match(String(repoGuardReason(MANUAL_ONLY, mixed)), /b\.yml has trigger push/);
		// A file that is not YAML at all is not a workflow.
		const other = repo("other", { ".github/workflows/README.md": "hi" });
		assert.equal(repoGuardReason(MANUAL_ONLY, other), null);
		const backup = repo("backup", { ".github/workflows/ci.yml.bak": PUSH_WORKFLOW });
		assert.equal(repoGuardReason(MANUAL_ONLY, backup), null);
	});

	test("a workflow file that cannot be read blocks instead of passing", () => {
		const unreadable = repo("unreadable", { ".github/workflows/ok.yml": MANUAL_WORKFLOW });
		mkdirSync(join(unreadable, ".github", "workflows", "broken.yml"), { recursive: true });
		assert.match(String(repoGuardReason(MANUAL_ONLY, unreadable)), /broken\.yml could not be read/);
	});

	test("a repository with no .github is fine", () => {
		assert.equal(repoGuardReason(MANUAL_ONLY, repo("bare", { "README.md": "hi" })), null);
	});

	test("dependabot present blocks naming the file, and both spellings count", () => {
		const yml = repo("dep-yml", { ".github/dependabot.yml": "version: 2\n" });
		assert.match(String(repoGuardReason(MANUAL_ONLY, yml)), /\.github\/dependabot\.yml exists/);
		const yaml = repo("dep-yaml", { ".github/dependabot.yaml": "version: 2\n" });
		assert.match(String(repoGuardReason(MANUAL_ONLY, yaml)), /\.github\/dependabot\.yaml exists/);
		const none = repo("dep-none", { ".github/workflows/ci.yml": MANUAL_WORKFLOW });
		assert.equal(repoGuardReason(MANUAL_ONLY, none), null);
	});

	test("a space without the keys is never blocked", () => {
		const bad = repo("unkeyed", { ".github/workflows/ci.yml": PUSH_WORKFLOW, ".github/dependabot.yml": "v: 2\n" });
		assert.equal(repoGuardReason({}, bad), null);
		assert.equal(repoGuardReason({ merge_guard: false }, bad), null);
		assert.equal(repoGuardReason({ workflows_manual_only: false, dependabot_off: false }, bad), null);
	});
});

describe("the command decision", () => {
	const bad = repo("cmds", { ".github/workflows/ci.yml": PUSH_WORKFLOW });
	const good = repo("cmds-good", { ".github/workflows/ci.yml": MANUAL_WORKFLOW });

	test("commit, push, PR create and PR merge are refused when the repo breaks the guards", () => {
		for (const command of [
			"git commit -m x",
			"git push origin main",
			"gh pr create --fill",
			"gh pr merge 4",
			"gh pr  create",
			"gh  pr create",
		]) {
			const reason = spaceGuardReason(command, MANUAL_ONLY, bad);
			assert.match(String(reason), /^space-guards: \.github\/workflows\/ci\.yml has trigger push/, command);
		}
	});

	test("git -C and a chained segment are judged in the repository they name", () => {
		assert.match(String(spaceGuardReason(`git -C ${bad} commit -m x`, MANUAL_ONLY, good)), /has trigger push/);
		assert.equal(spaceGuardReason(`cd ${good} && git commit -m x`, MANUAL_ONLY, bad), null);
		assert.equal(spaceGuardReason(`git -C ${good} commit -m x && git -C ${bad} log`, MANUAL_ONLY, good), null);
	});

	test("everything that is not a landing is left alone", () => {
		for (const command of ["git log", "git status", "gh pr view 4", "ls .github", "git commit --help"]) {
			assert.equal(spaceGuardReason(command, MANUAL_ONLY, bad), null, command);
		}
	});

	test("dependabot alone blocks a landing in that repo", () => {
		const dep = repo("cmds-dep", { ".github/dependabot.yml": "version: 2\n" });
		assert.match(String(spaceGuardReason("git push", { dependabot_off: true }, dep)), /dependabot\.yml exists/);
		assert.equal(spaceGuardReason("git push", MANUAL_ONLY, good), null);
	});
});

describe("the handler", () => {
	/** A fake pi with the fixture root as the checkout's state, and one project to stand in. */
	function setup(guards: string | undefined, name: string) {
		const proj = project(name);
		const root = spacesFixture(name, [{ slug: "demo", project: proj, guards }]);
		process.env.PI_BOSS_ROOT = root;
		process.env.PI_MASTER_ROOT = "";
		process.env.PI_HOME = "";
		delete process.env.PI_SPACE_SLUG;
		const { pi, emit } = createFakePi();
		spaceGuards(pi);
		const { ctx, notices } = createFakeCtx({ cwd: proj });
		return { emit, ctx, notices };
	}

	test("a push workflow blocks a commit with a reason naming the file", async () => {
		const { emit, ctx, notices } = setup(JSON.stringify(MANUAL_ONLY), "handler-block");
		mkdirSync(join(ctx.cwd, ".github", "workflows"), { recursive: true });
		writeFileSync(join(ctx.cwd, ".github", "workflows", "ci.yml"), PUSH_WORKFLOW);
		const [result] = await emit("tool_call", { toolName: "bash", input: { command: "git commit -m x" } }, ctx);
		assert.equal(result?.block, true);
		assert.match(String(result?.reason), /ci\.yml has trigger push/);
		assert.equal(notices.at(-1)?.message, "space-guards: blocked — this space's guards do not allow it");
		assert.equal(notices.at(-1)?.level, "warning");
	});

	test("a space with no guards file does nothing at all", async () => {
		const { emit, ctx, notices } = setup(undefined, "handler-none");
		const [result] = await emit("tool_call", { toolName: "bash", input: { command: "git commit -m x" } }, ctx);
		assert.equal(result, undefined);
		assert.deepEqual(notices, []);
	});

	test("a broken guards.json warns once a session, not once a command", async () => {
		const { emit, ctx, notices } = setup("{not json", "handler-broken");
		await emit("tool_call", { toolName: "bash", input: { command: "git status" } }, ctx);
		await emit("tool_call", { toolName: "bash", input: { command: "git commit -m x" } }, ctx);
		assert.equal(notices.length, 1);
		assert.equal(notices[0]?.level, "warning");
		assert.match(String(notices[0]?.message), /guards\.json is not JSON/);
		// A new session forgets the warning and says it again.
		await emit("session_start", {}, ctx);
		await emit("tool_call", { toolName: "bash", input: { command: "git status" } }, ctx);
		assert.equal(notices.length, 2);
	});

	test("a non-bash tool call is not judged", async () => {
		const { emit, ctx, notices } = setup("{not json", "handler-tool");
		const [result] = await emit("tool_call", { toolName: "read", input: { path: "x" } }, ctx);
		assert.equal(result, undefined);
		assert.deepEqual(notices, []);
	});
});
