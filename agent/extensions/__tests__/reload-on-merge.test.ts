/**
 * reload-on-merge: one line per merged build, and no line when there is no news.
 *
 * `git` is injected (`exec`) for everything the watcher decides, so those cases spawn nothing; the
 * three at the bottom («the checkout and the real git») drive the real `gitExec` against a throwaway
 * repo, because an injected `exec` never sees the argv or the timeout the shipped one passes. The
 * notice/reload/log are recorded rather than shown. The six cases the spec names are below, in its
 * order.
 */
import "./helpers/hooks.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import reloadOnMerge, {
	GIT_TIMEOUT_MS,
	RELOAD_COMMAND,
	appendLog,
	buildLine,
	createBuildWatch,
	gitExec,
	reloadLogPath,
	repoRoot,
	settleHook,
	stateRoot,
	touchesBuild,
} from "../reload-on-merge.ts";
import type { Exec } from "../reload-on-merge.ts";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";

const ROOT = "/fake/repo";

/** A fake git: `rev-parse` answers from a moving list, `diff` from a per-pair table. */
function fakeGit(plan: {
	heads: (string | null)[];
	diffs?: Record<string, string | null>;
}) {
	const calls: string[][] = [];
	const heads = [...plan.heads];
	const exec: Exec = async (args) => {
		calls.push(args);
		if (args[0] === "rev-parse") {
			const next = heads.length > 1 ? heads.shift() : heads[0];
			if (next === null || next === undefined) throw new Error("not a git repository");
			return `${next}\n`;
		}
		if (args[0] === "diff") {
			const key = args[2] ?? "";
			const answer = plan.diffs?.[key];
			if (answer === null || answer === undefined) throw new Error("bad revision");
			return answer;
		}
		throw new Error(`unexpected git ${args.join(" ")}`);
	};
	return { exec, calls };
}

/** The hook with every side effect recorded, and nothing left to inject per test. */
function run(watch: ReturnType<typeof createBuildWatch>) {
	const notes: { line: string; level: string }[] = [];
	const logs: any[] = [];
	const reloads: number[] = [];
	const hook = settleHook({
		watch,
		notify: (line, level) => notes.push({ line, level }),
		reload: () => reloads.push(1),
		log: (record) => logs.push(record),
		now: () => 1_700_000_000_000,
	});
	return { hook, notes, logs, reloads };
}

describe("the line, one per build", () => {
	test("HEAD moved and an extension changed: one line, then silence", async () => {
		const { exec, calls } = fakeGit({
			heads: ["aaaa111", "bbbb222"],
			diffs: { "aaaa111..bbbb222": "agent/extensions/x.ts\nREADME.md\n" },
		});
		const watch = createBuildWatch({ root: ROOT, exec });
		await watch.prepare();
		const run1 = run(watch);

		await run1.hook({ aborted: false });

		assert.equal(run1.notes.length, 1);
		assert.deepEqual(run1.notes[0], {
			line: "π: new build aaaa111→bbbb222 — extension code changed, reloading extensions",
			level: "info",
		});
		assert.equal(run1.reloads.length, 1);
		assert.deepEqual(run1.logs, [
			{
				ts: 1_700_000_000_000,
				old: "aaaa111",
				next: "bbbb222",
				files: ["agent/extensions/x.ts", "README.md"],
			},
		]);

		// The same build again is the same news, and the diff is asked exactly once.
		await run1.hook({ aborted: false });
		assert.equal(run1.notes.length, 1);
		assert.equal(run1.reloads.length, 1);
		assert.deepEqual(
			calls.filter((args) => args[0] === "diff"),
			[["diff", "--name-only", "aaaa111..bbbb222"]],
		);
	});

	test("HEAD moved, only docs changed: silent, and no reload", async () => {
		const { exec } = fakeGit({
			heads: ["aaaa111", "bbbb222"],
			diffs: { "aaaa111..bbbb222": "docs/install.md\ndocs/radar-blips.tsv\n" },
		});
		const watch = createBuildWatch({ root: ROOT, exec });
		await watch.prepare();
		const run1 = run(watch);

		await run1.hook({ aborted: false });

		assert.deepEqual(run1.notes, []);
		assert.deepEqual(run1.logs, []);
		assert.deepEqual(run1.reloads, []);
	});

	test("HEAD unchanged: silent, and git is never asked for a diff", async () => {
		const { exec, calls } = fakeGit({ heads: ["aaaa111"] });
		const watch = createBuildWatch({ root: ROOT, exec });
		await watch.prepare();
		const run1 = run(watch);

		await run1.hook({ aborted: false });
		await run1.hook({ aborted: false });

		assert.deepEqual(run1.notes, []);
		assert.deepEqual(
			calls.filter((args) => args[0] === "diff"),
			[],
		);
		assert.deepEqual(calls.map((args) => args[0]), ["rev-parse", "rev-parse", "rev-parse"]);
	});

	test("not a git repo (exec rejects): silent, never throws, and git is not retried", async () => {
		const { exec, calls } = fakeGit({ heads: [null] });
		const watch = createBuildWatch({ root: ROOT, exec });
		await watch.prepare();
		const run1 = run(watch);

		await run1.hook({ aborted: false });
		await run1.hook({ aborted: false });

		assert.deepEqual(run1.notes, []);
		assert.equal(calls.length, 1, "one rev-parse at prepare, then silence for the life of the process");
	});

	test("two settles after one change: exactly one line, one log record, one reload", async () => {
		const { exec } = fakeGit({
			heads: ["aaaa111", "bbbb222"],
			diffs: { "aaaa111..bbbb222": "bin/notify\n" },
		});
		const watch = createBuildWatch({ root: ROOT, exec });
		await watch.prepare();
		const run1 = run(watch);

		await run1.hook({ aborted: false });
		await run1.hook({ aborted: false });

		assert.equal(run1.notes.length, 1);
		assert.equal(run1.logs.length, 1);
		assert.equal(run1.reloads.length, 1);
	});

	test("agent_settled with aborted: no line, and the build is still there for the next settle", async () => {
		const { exec } = fakeGit({
			heads: ["aaaa111", "bbbb222"],
			diffs: { "aaaa111..bbbb222": "agent/extensions/x.ts\n" },
		});
		const watch = createBuildWatch({ root: ROOT, exec });
		await watch.prepare();
		const run1 = run(watch);

		await run1.hook({ aborted: true });
		assert.deepEqual(run1.notes, []);

		await run1.hook({ aborted: false });
		assert.equal(run1.notes.length, 1, "the interrupted settle did not spend the news");
	});

	test("a settle with no event at all is silence, not a throw", async () => {
		// `event?.aborted`, not `event.aborted`: the hook is called by a runtime that may hand over
		// nothing, and a TypeError there would end the turn instead of ending quietly.
		const { exec } = fakeGit({ heads: ["aaaa111"] });
		const run1 = run(createBuildWatch({ root: ROOT, exec }));
		assert.equal(await run1.hook(undefined), null);
		assert.deepEqual(run1.notes, []);
	});

	test("with no notify injected the line goes to the context\'s notice, whatever the context is", async () => {
		// `deps.notify ?? ctx?.ui?.notify?.(...)`: every link is optional, because the settled hook
		// also runs where there is no TUI. A missing `?` here is a TypeError, not a notice — so each
		// context shape gets a build of its own to report.
		const plan = () => {
			const { exec } = fakeGit({ heads: ["aaaa111", "bbbb222"], diffs: { "aaaa111..bbbb222": "bin/notify\n" } });
			return settleHook({ watch: createBuildWatch({ root: ROOT, exec }), log: () => {} });
		};
		const { ctx, notices } = createFakeCtx();

		assert.equal(
			await plan()({ aborted: false }, ctx),
			"π: new build aaaa111→bbbb222 — extension code changed, /reload to load it",
		);
		assert.deepEqual(
			notices.map((notice) => notice.message),
			["π: new build aaaa111→bbbb222 — extension code changed, /reload to load it"],
		);

		// No `ui` on the context, a `ui` with no `notify` on it, then no context at all: the notice
		// is skipped and the line stands. Each shape is a link of `ctx?.ui?.notify?.(…)`.
		assert.match((await plan()({ aborted: false }, {})) ?? "", /new build/);
		assert.match((await plan()({ aborted: false }, { ui: {} })) ?? "", /new build/);
		assert.match((await plan()({ aborted: false }, undefined)) ?? "", /new build/);
	});

	test("no reload function: the line is returned and nothing is called", async () => {
		// `deps.reload?.()`: the extension without the programmatic API passes null, and the hook
		// must end on the line rather than on a TypeError.
		const { exec } = fakeGit({ heads: ["aaaa111", "bbbb222"], diffs: { "aaaa111..bbbb222": "bin/notify\n" } });
		const hook = settleHook({
			watch: createBuildWatch({ root: ROOT, exec }),
			notify: () => {},
			reload: null,
			log: () => {},
		});
		assert.match((await hook({ aborted: false })) ?? "", /\/reload to load it/);
	});

	test("the build is read as git rev-parse --short HEAD, in the watched root", async () => {
		// The argv is the contract with git, and an injected exec that only looks at `args[0]` would
		// let "--short" and "HEAD" rot. Both are asserted whole, root included.
		const seen: { args: string[]; root: string }[] = [];
		const exec: Exec = async (args, root) => {
			seen.push({ args, root });
			return "aaaa111\n";
		};
		await createBuildWatch({ root: ROOT, exec }).prepare();
		assert.deepEqual(seen, [{ args: ["rev-parse", "--short", "HEAD"], root: ROOT }]);
	});

	test("a HEAD git cannot answer mid-session is silence, and no diff is asked for", async () => {
		// The branch a moved baseline does not need: `next === null` must not reach the diff with a
		// literal `null` in the range.
		const calls: string[][] = [];
		let reads = 0;
		const exec: Exec = async (args) => {
			calls.push(args);
			if (args[0] !== "rev-parse") return "agent/extensions/x.ts\n";
			reads += 1;
			if (reads === 1) return "aaaa111\n";
			throw new Error("git vanished mid-session");
		};
		const watch = createBuildWatch({ root: ROOT, exec });
		await watch.prepare();
		const run1 = run(watch);

		await run1.hook({ aborted: false });

		assert.deepEqual(run1.notes, []);
		assert.deepEqual(
			calls.filter((args) => args[0] === "diff"),
			[],
		);
	});

	test("an empty diff is no build change, and the baseline still moves", async () => {
		// A revert-by-merge and a merge commit with no files both answer `diff --name-only` with "".
		// Reading that as one blank filename would be a line about a build that did not change.
		const { exec } = fakeGit({
			heads: ["aaaa111", "bbbb222", "cccc333"],
			diffs: { "aaaa111..bbbb222": "", "bbbb222..cccc333": "agent/extensions/x.ts\n" },
		});
		const watch = createBuildWatch({ root: ROOT, exec });
		await watch.prepare();
		const run1 = run(watch);

		await run1.hook({ aborted: false });
		assert.deepEqual(run1.notes, []);

		await run1.hook({ aborted: false });
		assert.deepEqual(
			run1.notes.map((note) => note.line),
			["π: new build bbbb222→cccc333 — extension code changed, reloading extensions"],
		);
	});

	test("a path git prints with a CR still counts: a settings-only merge is a new build", async () => {
		// `git diff --name-only` on a checkout with `core.autocrlf` hands over \r\n, and
		// `agent/settings.json\r` is not `agent/settings.json` until the line is trimmed.
		const { exec } = fakeGit({
			heads: ["aaaa111", "bbbb222"],
			diffs: { "aaaa111..bbbb222": "agent/settings.json\r\n" },
		});
		const watch = createBuildWatch({ root: ROOT, exec });
		await watch.prepare();
		const run1 = run(watch);

		await run1.hook({ aborted: false });

		assert.deepEqual(
			run1.logs.map((record) => record.files),
			[["agent/settings.json"]],
		);
	});
});

describe("the checkout and the real git", () => {
	test("repoRoot is two levels up from agent/extensions, not one", () => {
		// Two `..` from `agent/extensions/`; a leftover "" there lands on `agent/`, which is not the
		// checkout. Compared as a resolved path, so this holds inside stryker's sandbox too, where
		// the file has been copied under `.stryker-tmp/sandbox-*/extensions/` and no `bin/` exists.
		const root = resolve(repoRoot());
		const moduleDir = dirname(fileURLToPath(import.meta.resolve("../reload-on-merge.ts")));
		assert.equal(root, resolve(moduleDir, "..", ".."));
		assert.notEqual(root, resolve(moduleDir, ".."));
		assert.notEqual(root, resolve(moduleDir));
	});

	test("gitExec runs git in the root it is given, and hands back the trimmed answer", async () => {
		// The real `git` binary against a throwaway repo: the only way to see the `["-C", root]`
		// argv, and the only way to know stdout arrives without its newline.
		const repo = mkdtempSync(join(tmpdir(), `reload-on-merge-git-${process.pid}-`));
		try {
			execFileSync("git", ["init", "-q", repo]);
			assert.equal(await gitExec(["rev-parse", "--is-inside-work-tree"], repo), "true");
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});

	test("gitExec rejects when git refuses the root, instead of waiting forever", { timeout: 5000 }, async () => {
		const missing = join(tmpdir(), `reload-on-merge-absent-${process.pid}-${Date.now()}`, "nope");
		await assert.rejects(gitExec(["rev-parse", "HEAD"], missing));
	});

	test("gitExec kills a git that outlives the deadline it was given", { timeout: 5000 }, async () => {
		// A `git` that sleeps past a 50 ms deadline: with `{ timeout }` gone the child runs to the
		// end and resolves, so the test fails instead of hanging on a promise nothing settles.
		assert.equal(GIT_TIMEOUT_MS, 5000, "the shipped deadline is the documented five seconds");
		const bin = mkdtempSync(join(tmpdir(), `reload-on-merge-slow-git-${process.pid}-`));
		writeFileSync(join(bin, "git"), "#!/bin/sh\nsleep 0.3\nexit 0\n", { mode: 0o755 });
		const path = process.env.PATH;
		process.env.PATH = `${bin}:${path}`;
		try {
			await assert.rejects(gitExec(["--version"], ROOT, 50));
		} finally {
			process.env.PATH = path;
			rmSync(bin, { recursive: true, force: true });
		}
	});
});

describe("the baseline", () => {
	test("a docs commit is adopted, so the extension commit after it is still one line", async () => {
		const { exec } = fakeGit({
			heads: ["aaaa111", "bbbb222", "cccc333"],
			diffs: {
				"aaaa111..bbbb222": "docs/install.md\n",
				"cccc333..bbbb222": "agent/extensions/x.ts\n",
				"bbbb222..cccc333": "agent/extensions/x.ts\n",
			},
		});
		const watch = createBuildWatch({ root: ROOT, exec });
		await watch.prepare();
		const run1 = run(watch);

		await run1.hook({ aborted: false });
		await run1.hook({ aborted: false });

		assert.deepEqual(
			run1.notes.map((note) => note.line),
			["π: new build bbbb222→cccc333 — extension code changed, reloading extensions"],
		);
	});

	test("two builds in one session are two lines", async () => {
		const { exec } = fakeGit({
			heads: ["aaaa111", "bbbb222", "cccc333"],
			diffs: { "aaaa111..bbbb222": "agent/extensions/x.ts\n", "bbbb222..cccc333": "agent/settings.json\n" },
		});
		const watch = createBuildWatch({ root: ROOT, exec });
		await watch.prepare();
		const run1 = run(watch);

		await run1.hook({ aborted: false });
		await run1.hook({ aborted: false });

		assert.equal(run1.notes.length, 2);
	});

	test("a diff git cannot answer is silence, and the next settle asks again", async () => {
		const { exec } = fakeGit({ heads: ["aaaa111", "bbbb222"], diffs: {} });
		const watch = createBuildWatch({ root: ROOT, exec });
		await watch.prepare();
		const run1 = run(watch);

		await run1.hook({ aborted: false });
		assert.deepEqual(run1.notes, []);

		const again = fakeGit({
			heads: ["aaaa111", "bbbb222"],
			diffs: { "aaaa111..bbbb222": "agent/extensions/x.ts\n" },
		});
		const second = run(createBuildWatch({ root: ROOT, exec: again.exec }));
		await second.hook({ aborted: false });
		assert.equal(second.notes.length, 1);
	});

	test("prepare reads HEAD once, so a settle before it is not a second read", async () => {
		const { exec, calls } = fakeGit({ heads: ["aaaa111"] });
		const watch = createBuildWatch({ root: ROOT, exec });
		await watch.prepare();
		await watch.prepare();
		assert.equal(calls.length, 1);
	});

	test("a check with no prepare still remembers the build, and does not report it", async () => {
		const { exec } = fakeGit({ heads: ["aaaa111"] });
		const watch = createBuildWatch({ root: ROOT, exec });
		assert.equal(await watch.check(), null);
		assert.equal(await watch.check(), null);
	});
});

describe("what counts as the build", () => {
	test("extensions, settings and bin are the build; docs, skills and prose are not", () => {
		assert.equal(touchesBuild(["agent/extensions/x.ts"]), true);
		assert.equal(touchesBuild(["agent/settings.json"]), true);
		assert.equal(touchesBuild(["bin/notify"]), true);
		assert.equal(touchesBuild(["docs/install.md", "agent/skills/ui-ux/SKILL.md", "README.md"]), false);
		assert.equal(touchesBuild([]), false);
	});

	test("a prefix is not a contains: agent/extensions-notes.md is not extension code", () => {
		assert.equal(touchesBuild(["agent/extensions-notes.md"]), false);
	});

	test("the line names both builds and what to do when nothing can reload", () => {
		assert.equal(
			buildLine({ old: "aaaa111", next: "bbbb222", files: ["bin/notify"] }, false),
			"π: new build aaaa111→bbbb222 — extension code changed, /reload to load it",
		);
		assert.equal(
			buildLine({ old: "aaaa111", next: "bbbb222", files: ["bin/notify"] }, true),
			"π: new build aaaa111→bbbb222 — extension code changed, reloading extensions",
		);
	});
});

describe("the state root", () => {
	test("SPACE_STATE wins, then PI_SPACE_ROOT, then PI_HOME", () => {
		assert.equal(stateRoot({ SPACE_STATE: "/s" } as any), "/s");
		assert.equal(stateRoot({ PI_SPACE_ROOT: "/r" } as any), "/r/state");
		assert.equal(stateRoot({ PI_HOME: "/h" } as any), "/h/state");
		assert.equal(reloadLogPath({ PI_HOME: "/h" } as any), "/h/state/reload.log");
		// Nobody said where the state is: the same `~/.pi` every bin/ tool defaults to.
		assert.equal(stateRoot({} as any), join(homedir(), ".pi", "state"));
		assert.equal(stateRoot({} as any).endsWith(join(".pi", "state")), true);
	});

	test("an unwritable log path is silence, not a throw", () => {
		// A regular file standing where a folder would have to be: `mkdir` fails with ENOTDIR on
		// every platform. (`/proc/...` looks like the same failure and is not portable.)
		const blocker = join(tmpdir(), `reload-on-merge-${process.pid}`);
		writeFileSync(blocker, "");
		try {
			assert.doesNotThrow(() => appendLog(join(blocker, "state", "reload.log"), { ts: 1 }));
		} finally {
			rmSync(blocker, { force: true });
		}
	});
});

describe("the default log writer", () => {
	test("no injected log: every merged build appends one JSON line to reload.log", async () => {
		// The writer the extension ships, with nobody's `log` in front of it: a no-op default would
		// leave the file missing and nobody able to answer "did it reload?"
		const home = mkdtempSync(join(tmpdir(), `reload-on-merge-log-${process.pid}-`));
		const env = { PI_HOME: home } as any;
		const logPath = reloadLogPath(env);
		const { exec } = fakeGit({
			heads: ["aaaa111", "bbbb222", "cccc333"],
			diffs: {
				"aaaa111..bbbb222": "agent/extensions/x.ts\n",
				"bbbb222..cccc333": "agent/extensions/y.ts\n",
			},
		});
		const fake = createFakePi();
		reloadOnMerge(fake.pi, { root: ROOT, exec, env, reload: null });
		const { ctx } = createFakeCtx();
		try {
			assert.equal(existsSync(logPath), false, "nothing written before a build settles");
			await fake.emit("agent_settled", { aborted: false }, ctx);
			await fake.emit("agent_settled", { aborted: false }, ctx);
			const lines = readFileSync(logPath, "utf8").trimEnd().split("\n");
			assert.equal(lines.length, 2, "one line per build, not one for the process");
			const records = lines.map((line) => JSON.parse(line));
			assert.equal(typeof records[0].ts, "number");
			assert.deepEqual(
				records.map(({ ts: _ts, ...rest }) => rest),
				[
					{ old: "aaaa111", next: "bbbb222", files: ["agent/extensions/x.ts"] },
					{ old: "bbbb222", next: "cccc333", files: ["agent/extensions/y.ts"] },
				],
			);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});

describe("the extension", () => {
	test("without a programmatic reload the line says /reload and no command is registered", async () => {
		const { exec } = fakeGit({ heads: ["aaaa111", "bbbb222"], diffs: { "aaaa111..bbbb222": "bin/notify\n" } });
		const fake = createFakePi();
		fake.pi.sendUserMessage = undefined;
		reloadOnMerge(fake.pi, {
			root: ROOT,
			exec,
			env: { PI_HOME: "/h" } as any,
			log: () => {},
		});
		const { ctx, notices } = createFakeCtx();

		await fake.emit("agent_settled", { aborted: false }, ctx);

		assert.equal(fake.commands.size, 0);
		assert.deepEqual(
			notices.map((notice) => notice.message),
			["π: new build aaaa111→bbbb222 — extension code changed, /reload to load it"],
		);
	});

	test("with no root option the watch reads the checkout this file lives in", async () => {
		// `options.root ?? repoRoot()`: without a root the extension must not call git in `false`,
		// which is what a dropped `??` turns the default into.
		const roots: string[] = [];
		const exec: Exec = async (_args, root) => {
			roots.push(root);
			return "aaaa111\n";
		};
		const fake = createFakePi();
		reloadOnMerge(fake.pi, { exec, env: { PI_HOME: "/h" } as any, log: () => {} });
		await new Promise((done) => setTimeout(done, 0));

		assert.deepEqual(roots, [repoRoot()]);
	});

	test("with the reload API it registers one command, reloads it once, and reloads the session", async () => {
		const { exec } = fakeGit({ heads: ["aaaa111", "bbbb222"], diffs: { "aaaa111..bbbb222": "bin/notify\n" } });
		const fake = createFakePi();
		let reloaded = 0;
		reloadOnMerge(fake.pi, {
			root: ROOT,
			exec,
			env: { PI_HOME: "/h" } as any,
			log: () => {},
			reload: () => {
				reloaded += 1;
			},
		});
		const { ctx, notices } = createFakeCtx();

		await fake.emit("agent_settled", { aborted: false }, ctx);

		assert.deepEqual([...fake.handlers.keys()], ["agent_settled"]);
		assert.equal(reloaded, 1);
		assert.equal(notices.length, 1);
		assert.match(notices[0]?.message ?? "", /reloading extensions/);
	});

	test("the registered command is the one that calls ctx.reload()", async () => {
		const fake = createFakePi();
		let reloaded = 0;
		reloadOnMerge(fake.pi, {
			root: ROOT,
			exec: fakeGit({ heads: ["aaaa111"] }).exec,
			env: { PI_HOME: "/h" } as any,
			log: () => {},
		});
		assert.deepEqual([...fake.commands.keys()], ["reload-on-merge"], "the name a person types");
		const command = fake.commands.get(RELOAD_COMMAND);
		assert.equal(typeof command?.handler, "function");
		assert.equal(command?.description, "Load a merged harness build into this session", "the /command list is the only place it is read");
		await command.handler("", { reload: async () => void (reloaded += 1) });
		assert.equal(reloaded, 1);
	});

	test("without registerCommand there is no command and no reload, even if sendUserMessage exists", async () => {
		// Both halves of the API are needed: half of it would send `/${RELOAD_COMMAND}` to a pi that
		// has no such command, and the model would read it as input.
		const fake = createFakePi();
		fake.pi.registerCommand = undefined;
		const { exec } = fakeGit({ heads: ["aaaa111", "bbbb222"], diffs: { "aaaa111..bbbb222": "bin/notify\n" } });
		reloadOnMerge(fake.pi, { root: ROOT, exec, env: { PI_HOME: "/h" } as any, log: () => {} });
		const { ctx, notices } = createFakeCtx();

		await fake.emit("agent_settled", { aborted: false }, ctx);

		assert.equal(fake.commands.size, 0);
		assert.deepEqual(fake.sentMessages, []);
		assert.match(notices[0]?.message ?? "", /\/reload to load it/);
	});

	test("the reload is sent as a command, not as model input", async () => {
		const { exec } = fakeGit({ heads: ["aaaa111", "bbbb222"], diffs: { "aaaa111..bbbb222": "bin/notify\n" } });
		const fake = createFakePi();
		reloadOnMerge(fake.pi, { root: ROOT, exec, env: { PI_HOME: "/h" } as any, log: () => {} });
		const { ctx } = createFakeCtx();

		await fake.emit("agent_settled", { aborted: false }, ctx);

		assert.deepEqual(
			fake.sentMessages.map((sent) => sent.text),
			["/reload-on-merge"],
			"one reload per build, dispatched by name",
		);
		assert.equal(fake.sentMessages[0]?.opts?.expandPromptTemplates, true, "without this it reaches the model");
	});
});
