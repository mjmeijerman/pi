/**
 * discord-notify: the hook bodies, the throttle, and the fact that a broken run is silence.
 *
 * The child process is injected (`run`), so nothing here can spawn `bin/notify` and nothing here
 * can reach a webhook — the test machine's real `~/.pi/state/notify.json` is never read. The clock
 * is injected too: a 60 s window is asserted by moving time, not by waiting.
 */
import "./helpers/hooks.ts";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import discordNotify, {
	createNotifier,
	defaultRun,
	harnessRoot,
	lastMessageLine,
	notifyScript,
	promptBody,
	promptHook,
	settledBody,
	settledHook,
	spawnRun,
} from "../discord-notify.ts";
import type { Notifier, Run } from "../discord-notify.ts";
import { createFakePi } from "./helpers/fake-pi.ts";

interface Call {
	script: string;
	args: string[];
}

const SCRIPT = "/fake/bin/notify";

/** A notifier whose run records the call, and a clock the test moves by hand. */
function harness(startAt = 1_000_000) {
	const calls: Call[] = [];
	let at = startAt;
	const run: Run = (script, args) => {
		calls.push({ script, args });
	};
	const notifier: Notifier = createNotifier({ run, now: () => at, script: SCRIPT });
	return {
		calls,
		notifier,
		advance(ms: number) {
			at += ms;
		},
	};
}

describe("settledBody", () => {
	test("names the space, the folder, the worker and the last line", () => {
		const message = settledBody(
			{ aborted: false, lastAssistantMessage: { text: "Done.\nMore detail below." } },
			{ cwd: "/home/mark/.pi", env: { PI_SPACE: "harness", PI_DELEGATE_SLUG: "notify" } },
		);
		assert.deepEqual(message, {
			title: "π klaar",
			body: "harness · .pi · notify · Done.",
		});
	});

	test("a learner slug is a worker slug too", () => {
		assert.equal(
			settledBody({}, { cwd: "/x/y", env: { PI_SELF_LEARN_SLUG: "learn-1" } })?.body,
			"y · y · learn-1",
		);
	});

	test("an empty slug is not a worker", () => {
		assert.equal(settledBody({}, { cwd: "/x/y", env: { PI_SELF_LEARN_SLUG: "", PI_DELEGATE_SLUG: "" } })?.body, "y · y");
	});

	test("an aborted run is nothing: the user pressed Escape and is already looking", () => {
		assert.equal(settledBody({ aborted: true }, { cwd: "/x/y", env: {} }), null);
	});

	test("an event with no fields at all is still a message, not a crash", () => {
		assert.equal(settledBody(undefined, { cwd: "/x/y", env: {} })?.body, "y · y");
	});

	test("a field of the wrong type never becomes \"[object Object]\"", () => {
		const message = settledBody({ lastAssistantMessage: { content: 42 } }, { cwd: "/x/y", env: {} });
		assert.equal(message?.body, "y · y");
	});

	test("no space variable falls back to the folder name, once", () => {
		assert.equal(settledBody({}, { cwd: "/home/mark/projects/x", env: {} })?.body, "x · x");
	});

	test("an empty PI_SPACE is no space, not an empty prefix", () => {
		assert.equal(settledBody({}, { cwd: "/home/mark/projects/x", env: { PI_SPACE: "" } })?.body, "x · x");
	});

	test("a PI_SPACE that is not a string is no space", () => {
		const env = { PI_SPACE: 42 } as unknown as NodeJS.ProcessEnv;
		assert.equal(settledBody({}, { cwd: "/home/mark/projects/x", env })?.body, "x · x");
	});

	test("a worker slug that is not a string is not a worker", () => {
		const env = { PI_DELEGATE_SLUG: 42 } as unknown as NodeJS.ProcessEnv;
		assert.equal(settledBody({}, { cwd: "/x/y", env })?.body, "y · y");
	});
});

describe("promptBody", () => {
	test("names the space, the full cwd and the prompt kind", () => {
		assert.deepEqual(promptBody({ kind: "confirm" }, { cwd: "/home/mark/.pi", env: { PI_SPACE: "harness" } }), {
			title: "π wacht op input",
			body: "harness · /home/mark/.pi · confirm",
		});
	});

	test("a missing kind is a generic prompt", () => {
		assert.equal(promptBody({}, { cwd: "/w", env: {} }).body, "w · /w · prompt");
	});

	test("an empty or non-string kind is a generic prompt", () => {
		assert.equal(promptBody({ kind: "" }, { cwd: "/w", env: {} }).body, "w · /w · prompt");
		assert.equal(promptBody({ kind: 42 }, { cwd: "/w", env: {} }).body, "w · /w · prompt");
	});

	test("a non-string PI_SPACE is no space here either", () => {
		const env = { PI_SPACE: 42 } as unknown as NodeJS.ProcessEnv;
		assert.equal(promptBody({ kind: "confirm" }, { cwd: "/w", env }).body, "w · /w · confirm");
	});

	test("an event with no fields at all is still a message", () => {
		assert.equal(promptBody(undefined, { cwd: "/w", env: {} }).body, "w · /w · prompt");
	});
});

describe("settledHook", () => {
	test("a settled event posts once", async () => {
		const { calls, notifier } = harness();
		const handler = settledHook({ notifier, cwd: "/x/proj", env: { PI_SPACE: "sp" } });
		await handler({ aborted: false, lastAssistantMessage: "All green." });
		assert.deepEqual(calls, [{ script: SCRIPT, args: ["π klaar", "sp · proj · All green."] }]);
	});

	test("an aborted event posts nothing", async () => {
		const { calls, notifier } = harness();
		await settledHook({ notifier, cwd: "/x/proj", env: {} })({ aborted: true });
		assert.deepEqual(calls, []);
	});

	test("the same body inside 60 s posts once, exactly 60 s later it is news again", async () => {
		const clock = harness();
		const handler = settledHook({ notifier: clock.notifier, cwd: "/x/proj", env: {} });
		await handler({});
		clock.advance(3_000);
		await handler({});
		assert.equal(clock.calls.length, 1, "the identical body was dropped inside the window");
		clock.advance(56_999);
		await handler({});
		assert.equal(clock.calls.length, 1, "59 999 ms after the first post is still inside the window");
		clock.advance(1);
		await handler({});
		assert.equal(clock.calls.length, 2, "exactly 60 s after the first post the same body is news again");
	});

	test("never more than one post per 3 s, even for different bodies", async () => {
		const clock = harness();
		await promptHook({ notifier: clock.notifier, cwd: "/x/proj", env: {} })({ kind: "confirm" });
		clock.advance(2_999);
		await promptHook({ notifier: clock.notifier, cwd: "/x/proj2", env: {} })({ kind: "confirm" });
		assert.equal(clock.calls.length, 1, "the second prompt 2 999 ms later was throttled");
		clock.advance(3_000);
		await promptHook({ notifier: clock.notifier, cwd: "/x/proj2", env: {} })({ kind: "confirm" });
		assert.equal(clock.calls.length, 2, "3 s later it goes out");
	});

	test("a throwing run does not reject the handler", async () => {
		const notifier: Notifier = createNotifier({
			run: () => {
				throw new Error("no such file");
			},
			now: () => 1_000_000,
			script: SCRIPT,
		});
		await assert.doesNotReject(settledHook({ notifier, cwd: "/x/proj", env: {} })({}));
	});

	test("a rejecting run does not reject the handler", async () => {
		const notifier: Notifier = createNotifier({
			run: () => Promise.reject(new Error("spawn failed")),
			now: () => 1_000_000,
			script: SCRIPT,
		});
		await assert.doesNotReject(settledHook({ notifier, cwd: "/x/proj", env: {} })({}));
	});
});

describe("post", () => {
	test("says whether it handed the line to run", () => {
		const clock = harness();
		assert.equal(clock.notifier.post("t", "body"), true, "the first post goes out");
		assert.equal(clock.notifier.post("t", "body"), false, "the duplicate inside 60 s does not");
		clock.advance(1_000);
		assert.equal(clock.notifier.post("t", "another"), false, "a different body inside 3 s does not");
		clock.advance(3_000);
		assert.equal(clock.notifier.post("t", "another"), true, "3 s later it does");
		assert.deepEqual(
			clock.calls.map((call) => call.args[1]),
			["body", "another"],
		);
	});

	test("an empty body dedupes like any other", () => {
		const clock = harness();
		assert.equal(clock.notifier.post("t", ""), true);
		clock.advance(3_000);
		assert.equal(clock.notifier.post("t", ""), false, "the same empty body is not new news");
	});
});

describe("spawnRun", () => {
	/** The script, the arguments and the options spawnRun passed to the injected exec. */
	function fakeExec(exit: (done: () => void) => void) {
		const seen: any[][] = [];
		const exec = (...args: any[]) => {
			seen.push(args);
			exit(args[3]);
			return {};
		};
		return { exec, seen };
	}

	test("spawns the script with a 6 s timeout and resolves when the child exits", { timeout: 5_000 }, async () => {
		const { exec, seen } = fakeExec((done) => done());
		const promise = spawnRun(exec, "/fake/bin/notify", ["π klaar", "body"]);
		assert.ok(promise instanceof Promise, "the run is a promise");
		await promise;
		assert.equal(seen.length, 1);
		const [script, args, options] = seen[0];
		assert.equal(script, "/fake/bin/notify");
		assert.deepEqual(args, ["π klaar", "body"]);
		assert.deepEqual(options, { timeout: 6000 });
	});
});

describe("defaultRun", () => {
	test("resolves for a script that is not there", { timeout: 5_000 }, async () => {
		const promise = defaultRun("/nonexistent/pi-notify-does-not-exist", ["π klaar", "body"]);
		assert.ok(promise instanceof Promise, "the run is a promise");
		await assert.doesNotReject(promise);
	});
});

describe("the default extension", () => {
	test("registers both moments and posts through the notifier it was given", async () => {
		const clock = harness();
		const fake = createFakePi();
		discordNotify(fake.pi, clock.notifier);
		assert.deepEqual([...fake.handlers.keys()], ["agent_settled", "ui_prompt_start"]);

		await fake.emit("agent_settled", { aborted: false, lastAssistantMessage: { text: "Done." } });
		assert.deepEqual(clock.calls[0]?.args, ["π klaar", `${process.cwd().split(/[\\/]/).pop()} · ${process.cwd().split(/[\\/]/).pop()} · Done.`]);

		clock.advance(3_000);
		await fake.emit("ui_prompt_start", { kind: "confirm" });
		assert.equal(clock.calls[1]?.args[0], "π wacht op input");
		assert.match(clock.calls[1]?.args[1] ?? "", /confirm$/);
	});
});

describe("the script path", () => {
	test("is the harness bin/notify, from PI_HOME when it is set", () => {
		const saved = process.env.PI_HOME;
		process.env.PI_HOME = "/opt/pi-home";
		try {
			assert.equal(harnessRoot(), "/opt/pi-home");
			assert.equal(notifyScript(), "/opt/pi-home/bin/notify");
		} finally {
			if (saved === undefined) delete process.env.PI_HOME;
			else process.env.PI_HOME = saved;
		}
	});

	test("falls back to $HOME/.pi", () => {
		const saved = process.env.PI_HOME;
		delete process.env.PI_HOME;
		try {
			assert.match(notifyScript(), /\/\.pi\/bin\/notify$/);
		} finally {
			if (saved !== undefined) process.env.PI_HOME = saved;
		}
	});
});

describe("lastMessageLine", () => {
	test("takes the first non-empty line and caps it", () => {
		assert.equal(lastMessageLine({ lastMessage: "\n\n  first line  \nsecond" }), "first line");
		assert.equal(lastMessageLine({ lastMessage: { text: "x".repeat(500) } }).length, 140);
	});

	test("reads every field a message may arrive in", () => {
		assert.equal(lastMessageLine({ lastMessage: { text: "from text" } }), "from text");
		assert.equal(lastMessageLine({ lastMessage: { content: "from content" } }), "from content");
		assert.equal(lastMessageLine({ assistantMessage: { message: "from message" } }), "from message");
		assert.equal(lastMessageLine({ message: { summary: "from summary" } }), "from summary");
	});

	test("nothing to say is an empty string, not undefined", () => {
		assert.equal(lastMessageLine({}), "");
		assert.equal(lastMessageLine(undefined), "");
		assert.equal(lastMessageLine({ lastMessage: null }), "");
		assert.equal(lastMessageLine({ lastMessage: { content: null } }), "");
	});

	test("a whitespace-only message is nothing to say", () => {
		assert.equal(lastMessageLine({ lastMessage: "  \n\t\n " }), "");
	});
});
