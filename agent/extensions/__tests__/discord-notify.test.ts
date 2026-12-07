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
import {
	createNotifier,
	harnessRoot,
	lastMessageLine,
	notifyScript,
	promptBody,
	promptHook,
	settledBody,
	settledHook,
} from "../discord-notify.ts";
import type { Notifier, Run } from "../discord-notify.ts";

interface Call {
	script: string;
	args: string[];
}

/** A notifier whose run records the call, and a clock the test moves by hand. */
function harness(startAt = 1_000_000) {
	const calls: Call[] = [];
	let at = startAt;
	const run: Run = (script, args) => {
		calls.push({ script, args });
	};
	const notifier: Notifier = createNotifier({ run, now: () => at, script: "/fake/bin/notify" });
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

	test("an aborted run is nothing: the user pressed Escape and is already looking", () => {
		assert.equal(settledBody({ aborted: true }, { cwd: "/x/y", env: {} }), null);
	});

	test("a field of the wrong type never becomes \"[object Object]\"", () => {
		const message = settledBody({ lastAssistantMessage: { content: 42 } }, { cwd: "/x/y", env: {} });
		assert.equal(message?.body, "y · y");
	});

	test("no space variable falls back to the folder name, once", () => {
		assert.equal(settledBody({}, { cwd: "/home/mark/projects/x", env: {} })?.body, "x · x");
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
});

describe("settledHook", () => {
	test("a settled event posts once", async () => {
		const { calls, notifier } = harness();
		const handler = settledHook({ notifier, cwd: "/x/proj", env: { PI_SPACE: "sp" } });
		await handler({ aborted: false, lastAssistantMessage: "All green." });
		assert.deepEqual(calls, [{ script: "/fake/bin/notify", args: ["π klaar", "sp · proj · All green."] }]);
	});

	test("an aborted event posts nothing", async () => {
		const { calls, notifier } = harness();
		await settledHook({ notifier, cwd: "/x/proj", env: {} })({ aborted: true });
		assert.deepEqual(calls, []);
	});

	test("the same body inside 60 s posts once, and once more after it", async () => {
		const clock = harness();
		const handler = settledHook({ notifier: clock.notifier, cwd: "/x/proj", env: {} });
		await handler({});
		clock.advance(3_000);
		await handler({});
		assert.equal(clock.calls.length, 1, "the identical body was dropped inside the window");
		clock.advance(60_000);
		await handler({});
		assert.equal(clock.calls.length, 2, "the same body after the window is news again");
	});

	test("never more than one post per 3 s, even for different bodies", async () => {
		const clock = harness();
		await promptHook({ notifier: clock.notifier, cwd: "/x/proj", env: {} })({ kind: "confirm" });
		await promptHook({ notifier: clock.notifier, cwd: "/x/proj2", env: {} })({ kind: "confirm" });
		assert.equal(clock.calls.length, 1, "the second prompt inside 3 s was throttled");
		clock.advance(3_000);
		await promptHook({ notifier: clock.notifier, cwd: "/x/proj2", env: {} })({ kind: "confirm" });
		assert.equal(clock.calls.length, 2);
	});

	test("a throwing run does not reject the handler", async () => {
		const notifier: Notifier = createNotifier({
			run: () => {
				throw new Error("no such file");
			},
			now: () => 1_000_000,
			script: "/fake/bin/notify",
		});
		await assert.doesNotReject(settledHook({ notifier, cwd: "/x/proj", env: {} })({}));
	});

	test("a rejecting run does not reject the handler", async () => {
		const notifier: Notifier = createNotifier({
			run: () => Promise.reject(new Error("spawn failed")),
			now: () => 1_000_000,
			script: "/fake/bin/notify",
		});
		await assert.doesNotReject(settledHook({ notifier, cwd: "/x/proj", env: {} })({}));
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

	test("nothing to say is an empty string, not undefined", () => {
		assert.equal(lastMessageLine({}), "");
		assert.equal(lastMessageLine({ message: { content: null } }), "");
	});
});
