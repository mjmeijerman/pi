/**
 * reload-on-merge: one line per merged build, and no line when there is no news.
 *
 * `git` is injected (`exec`), so nothing here spawns a child or reads this machine's repo, and
 * the notice/reload/log are recorded rather than shown. The six cases the spec names are the
 * ones below, in its order.
 */
import "./helpers/hooks.ts";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import reloadOnMerge, {
	RELOAD_COMMAND,
	appendLog,
	buildLine,
	createBuildWatch,
	reloadLogPath,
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
		assert.equal(run1.notes[0]?.line, "π: new build aaaa111→bbbb222 — extension code changed, reloading extensions");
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
		const command = fake.commands.get(RELOAD_COMMAND);
		assert.equal(typeof command?.handler, "function");
		await command.handler("", { reload: async () => void (reloaded += 1) });
		assert.equal(reloaded, 1);
	});

	test("the reload is sent as a command, not as model input", async () => {
		const { exec } = fakeGit({ heads: ["aaaa111", "bbbb222"], diffs: { "aaaa111..bbbb222": "bin/notify\n" } });
		const fake = createFakePi();
		reloadOnMerge(fake.pi, { root: ROOT, exec, env: { PI_HOME: "/h" } as any, log: () => {} });
		const { ctx } = createFakeCtx();

		await fake.emit("agent_settled", { aborted: false }, ctx);

		assert.deepEqual(
			fake.sentMessages.map((sent) => sent.text),
			[`/${RELOAD_COMMAND}`],
			"one reload per build, dispatched by name",
		);
		assert.equal(fake.sentMessages[0]?.opts?.expandPromptTemplates, true, "without this it reaches the model");
	});
});
