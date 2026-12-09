/**
 * discord-notify: the hook bodies, the throttle, and the fact that a broken run is silence.
 *
 * The child process is injected (`run`), so nothing here can spawn `bin/notify` and nothing here
 * can reach a webhook — the test machine's real `~/.pi/state/notify.json` is never read. The clock
 * is injected too: a 60 s window is asserted by moving time, not by waiting.
 */
import "./helpers/hooks.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import discordNotify, {
	createNotifier,
	defaultRun,
	forgetRememberedMessage,
	harnessRoot,
	isBoss,
	lastMessageLine,
	lastMessageSummary,
	messageHook,
	notABossMarker,
	notifyScript,
	promptBody,
	promptHook,
	rememberMessage,
	rememberedAssistantText,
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

// The remembered assistant text is process state: one test must not inherit another's.
beforeEach(() => forgetRememberedMessage());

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
	test("names the space, the folder and the whole summary, and no worker slug", () => {
		const message = settledBody(
			{ aborted: false, lastAssistantMessage: { text: "Done.\nMore detail below." } },
			{ cwd: "/home/mark/.pi", env: { PI_SPACE: "harness", PI_DELEGATE_SLUG: "notify" } },
		);
		assert.deepEqual(message, {
			title: "π klaar",
			body: "harness · .pi · Done. More detail below.",
		});
	});

	test("a Boss body carries no worker slug: a Boss never has one", () => {
		assert.equal(
			settledBody({}, { cwd: "/x/y", env: { PI_SELF_LEARN_SLUG: "learn-1", PI_DELEGATE_SLUG: "w" } })?.body,
			"y",
		);
	});

	test("an empty slug is not a worker", () => {
		assert.equal(settledBody({}, { cwd: "/x/y", env: { PI_SELF_LEARN_SLUG: "", PI_DELEGATE_SLUG: "" } })?.body, "y");
	});

	test("an aborted run is nothing: the user pressed Escape and is already looking", () => {
		assert.equal(settledBody({ aborted: true }, { cwd: "/x/y", env: {} }), null);
	});

	test("an event with no fields at all is still a message, not a crash", () => {
		assert.equal(settledBody(undefined, { cwd: "/x/y", env: {} })?.body, "y");
	});

	test("a field of the wrong type never becomes \"[object Object]\"", () => {
		const message = settledBody({ lastAssistantMessage: { content: 42 } }, { cwd: "/x/y", env: {} });
		assert.equal(message?.body, "y");
	});

	test("no space variable falls back to the folder name, once", () => {
		assert.equal(settledBody({}, { cwd: "/home/mark/projects/x", env: {} })?.body, "x");
	});

	test("an empty PI_SPACE is no space, not an empty prefix", () => {
		assert.equal(settledBody({}, { cwd: "/home/mark/projects/x", env: { PI_SPACE: "" } })?.body, "x");
	});

	test("a PI_SPACE that is not a string is no space", () => {
		const env = { PI_SPACE: 42 } as unknown as NodeJS.ProcessEnv;
		assert.equal(settledBody({}, { cwd: "/home/mark/projects/x", env })?.body, "x");
	});

	test("a worker slug that is not a string is not a worker", () => {
		const env = { PI_DELEGATE_SLUG: 42 } as unknown as NodeJS.ProcessEnv;
		assert.equal(settledBody({}, { cwd: "/x/y", env })?.body, "y");
	});
});

describe("the remembered assistant text", () => {
	test("agent_settled carries no message, so the recorded one is the body", async () => {
		forgetRememberedMessage();
		await messageHook()({ message: { role: "assistant", content: [{ type: "text", text: "Done: 3 checks green." }] } });
		const message = settledBody({ aborted: false }, { cwd: "/home/mark/.pi", env: {} });
		assert.deepEqual(message, { title: "π klaar", body: ".pi · Done: 3 checks green." });
	});

	test("no assistant text at all is the space alone: no empty `·`, no invented third part", () => {
		forgetRememberedMessage();
		assert.deepEqual(settledBody({ aborted: false }, { cwd: "/home/mark/.pi", env: {} }), {
			title: "π klaar",
			body: ".pi",
		});
		assert.equal(settledBody({}, { cwd: "/home/mark/.pi", env: {} })?.body, ".pi");
		assert.doesNotMatch(settledBody({}, { cwd: "/home/mark/.pi", env: {} })?.body ?? "", /·/, "no trailing `·`");
	});

	test("a real space name still shows both parts", async () => {
		forgetRememberedMessage();
		await messageHook()({ message: { role: "assistant", content: [{ type: "text", text: "All green." }] } });
		assert.equal(
			settledBody({}, { cwd: "/home/mark/.pi", env: { PI_SPACE: "harness" } })?.body,
			"harness · .pi · All green.",
		);
	});

	test("a long recorded message is cut at a word boundary with an ellipsis", async () => {
		forgetRememberedMessage();
		const long = `${"word ".repeat(200)}end`;
		await messageHook()({ message: { role: "assistant", content: [{ type: "text", text: long }] } });
		assert.equal(rememberedAssistantText(), long, "the buffer holds the whole text: one string, never a list");
		const body = settledBody({}, { cwd: "/x/y", env: {} })?.body ?? "";
		const summary = body.slice("y · ".length);
		assert.ok(summary.endsWith("…"), `a cut message ends with an ellipsis: ${summary.slice(-10)}`);
		assert.ok([...summary].length <= 201, "the summary is at most 200 characters plus the ellipsis");
		assert.equal(summary, lastMessageSummary(long), "the recorded text is summarised exactly like an event's");
	});

	test("only the text parts of a message are kept, in order, one per line", () => {
		forgetRememberedMessage();
		rememberMessage({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "a thought is not the answer" },
				{ type: "text", text: "first" },
				null,
				{ type: "text", text: 42 },
				{ type: "text", text: "second" },
			],
		});
		assert.equal(rememberedAssistantText(), "first\nsecond");
	});

	test("a message of nothing but whitespace is nothing to remember", () => {
		rememberMessage({ role: "assistant", content: [{ type: "text", text: "   " }] });
		assert.equal(rememberedAssistantText(), "");
		rememberMessage({ role: "assistant", content: [{ type: "text", text: "  padded  " }] });
		assert.equal(rememberedAssistantText(), "padded", "the remembered text is trimmed, not padded");
	});

	test("no message, no role, or no text is not news: the last real one stands", () => {
		forgetRememberedMessage();
		assert.doesNotThrow(() => rememberMessage(undefined), "a missing message is not a crash");
		rememberMessage({ role: "assistant", content: [{ type: "text", text: "Done." }] });
		rememberMessage(undefined);
		rememberMessage({ content: [{ type: "text", text: "no role at all" }] });
		rememberMessage({ role: "assistant", content: [{ type: "thinking", thinking: "only a thought" }] });
		assert.equal(rememberedAssistantText(), "Done.", "nothing that is not assistant text overwrites it");
	});

	test("a message_end event with no message does not throw", async () => {
		await assert.doesNotReject(messageHook()(undefined));
	});

	test("an aborted run is still not news, recorded text or not", async () => {
		forgetRememberedMessage();
		await messageHook()({ message: { role: "assistant", content: [{ type: "text", text: "Half a thought" }] } });
		assert.equal(settledBody({ aborted: true }, { cwd: "/home/mark/.pi", env: {} }), null);
	});

	test("a user or tool message is not the assistant speaking, and an event field still wins", async () => {
		forgetRememberedMessage();
		await messageHook()({ message: { role: "user", content: [{ type: "text", text: "my prompt" }] } });
		await messageHook()({ message: { role: "toolResult", content: [{ type: "text", text: "a tool" }] } });
		assert.equal(rememberedAssistantText(), "", "neither role is remembered");
		await messageHook()({ message: { role: "assistant", content: "plain text" } });
		assert.equal(rememberedAssistantText(), "plain text", "a plain string message is remembered too");
		assert.match(
			settledBody({ lastAssistantMessage: "from the event" }, { cwd: "/x/y", env: {} })?.body ?? "",
			/from the event$/,
			"an event that does carry a message still beats the remembered one",
		);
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
	// The hooks read `process.env` when no env is injected, and this test process may itself be a
	// worker's shell — so the Boss markers are cleared for the length of the case.
	const MARKERS = ["AGENT_SLUG", "PI_WORKER_PORT", "PI_WORKER_PORTS", "PI_SELF_LEARN", "PI_SELF_LEARN_SLUG", "PI_DELEGATE_SLUG"];

	async function asBoss(body: () => Promise<void>): Promise<void> {
		const saved = MARKERS.map((key) => [key, process.env[key]] as const);
		for (const key of MARKERS) delete process.env[key];
		try {
			await body();
		} finally {
			for (const [key, value] of saved) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	}

	test("registers both moments and posts through the notifier it was given", async () => {
		const clock = harness();
		const fake = createFakePi();
		discordNotify(fake.pi, clock.notifier);
		await asBoss(async () => {
		assert.deepEqual([...fake.handlers.keys()], ["agent_settled", "message_end", "ui_prompt_start"]);

			await fake.emit("agent_settled", { aborted: false, lastAssistantMessage: { text: "Done." } });
			assert.deepEqual(clock.calls[0]?.args, [
				"π klaar",
				`${process.cwd().split(/[\\/]/).pop()} · Done.`,
			]);

			clock.advance(3_000);
			await fake.emit("ui_prompt_start", { kind: "confirm" });
			assert.equal(clock.calls[1]?.args[0], "π wacht op input");
			assert.match(clock.calls[1]?.args[1] ?? "", /confirm$/);
		});
	});
});

describe("isBoss", () => {
	test("a clean environment, with no markers at all, is a Boss", () => {
		assert.equal(isBoss({}), true);
		assert.equal(notABossMarker({}), "");
	});

	test("an empty marker is no marker", () => {
		assert.equal(isBoss({ AGENT_SLUG: "", PI_WORKER_PORT: "", PI_SELF_LEARN_SLUG: "" }), true);
	});

	for (const env of [
		{ AGENT_SLUG: "w" },
		{ PI_WORKER_PORT: "3400" },
		{ PI_WORKER_PORTS: "3409" },
		{ PI_SELF_LEARN: "1" },
		{ PI_SELF_LEARN_SLUG: "l" },
		{ PI_DELEGATE_SLUG: "w" },
	]) {
		const [key] = Object.keys(env);
		test(`${key} makes this process a worker, not a Boss`, () => {
			assert.equal(isBoss(env as NodeJS.ProcessEnv), false);
			assert.equal(notABossMarker(env as NodeJS.ProcessEnv), key, "the marker that decided it is named");
		});
	}

	test("PI_SELF_LEARN only counts as its \"1\" flag", () => {
		assert.equal(isBoss({ PI_SELF_LEARN: "0" }), true);
	});

	test("a marker that is not a string is no marker", () => {
		const env = { AGENT_SLUG: 42, PI_WORKER_PORT: null } as unknown as NodeJS.ProcessEnv;
		assert.equal(isBoss(env), true);
	});
});

describe("the mounted extension in a worker environment", () => {
	test("posts nothing for agent_settled or ui_prompt_start", async () => {
		const clock = harness();
		const fake = createFakePi();
		discordNotify(fake.pi, clock.notifier);
		const env = { AGENT_SLUG: "w", PI_WORKER_PORT: "3410", PI_SPACE: "harness" };
		await settledHook({ notifier: clock.notifier, cwd: "/x/proj", env })({
			aborted: false,
			lastAssistantMessage: "Done.",
		});
		await promptHook({ notifier: clock.notifier, cwd: "/x/proj", env })({ kind: "confirm" });
		assert.deepEqual(clock.calls, []);
	});

	test("the same events in a clean environment still post, so the gate did not break the Boss", async () => {
		const clock = harness();
		const fake = createFakePi();
		discordNotify(fake.pi, clock.notifier);
		await settledHook({ notifier: clock.notifier, cwd: "/x/proj", env: { PI_SPACE: "sp" } })({
			aborted: false,
			lastAssistantMessage: "Done.",
		});
		assert.deepEqual(clock.calls.map((call) => call.args), [["π klaar", "sp · proj · Done."]]);
		clock.advance(3_000);
		await promptHook({ notifier: clock.notifier, cwd: "/x/proj", env: { PI_SPACE: "sp" } })({ kind: "confirm" });
		assert.equal(clock.calls.length, 2);
		assert.equal(clock.calls[1]?.args[0], "π wacht op input");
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

describe("lastMessageSummary", () => {
	test("drops a fence and a heading, keeps both sentences", () => {
		const text = [
			"# Green everywhere",
			"All suites pass.",
			"```",
			"$ bash scripts/ci-offline.sh",
			"ok 43 suite(s)",
			"```",
			"The branch is ready to publish.",
		].join("\n");
		const summary = lastMessageSummary(text);
		assert.ok(summary.length <= 200, `summary is ${summary.length} characters`);
		assert.doesNotMatch(summary, /```/);
		assert.doesNotMatch(summary, /^#/);
		assert.match(summary, /All suites pass\./);
		assert.match(summary, /The branch is ready to publish\./);
		assert.equal(summary, "Green everywhere All suites pass. The branch is ready to publish.");
	});

	test("a 900-character single sentence is cut at a word boundary and says so", () => {
		const long = `${"word ".repeat(200)}end`;
		assert.ok(long.length >= 900, "the fixture is at least 900 characters");
		const summary = lastMessageSummary(long);
		assert.ok(summary.length <= 200, `summary is ${summary.length} characters`);
		assert.ok(summary.endsWith("…"), "a cut sentence ends with an ellipsis");
		const cut = summary.slice(0, -1);
		assert.equal(long.slice(0, cut.length), cut, "the cut is a prefix of the message");
		assert.equal(long[cut.length], " ", "the cut is on a space, so no word is cut in half");
	});

	test("a pull request URL adds the number the channel links", () => {
		const message = settledBody(
			{ lastAssistantMessage: { text: "Pushed to https://github.com/mjmeijerman/pi/pull/305 — flaky test fixed." } },
			{ cwd: "/home/mark/.pi", env: { PI_SPACE: "harness" } },
		);
		assert.match(message?.body ?? "", / · #305$/);
	});

	test("a message of two fenced blocks keeps what is between and after them", () => {
		const text = "before\n```\nA. B.\n```\nmiddle\n```\nC.\n```\nafter";
		assert.equal(lastMessageSummary(text), "before middle after");
		assert.equal(lastMessageSummary("before\n~~~\nx. y.\n~~~\nafter"), "before after");
		assert.equal(lastMessageSummary("before\n```\ncode with no closing fence"), "before");
	});

	test("inline code is not a sentence", () => {
		assert.equal(lastMessageSummary("Use `a` and `b` here."), "Use and here.");
		assert.equal(lastMessageSummary("`only code`"), "");
		assert.equal(lastMessageSummary("path`/x`next"), "path next", "a dropped code span leaves a space, not a gap");
	});

	test("leading markdown is stripped from every line", () => {
		const text = "## heading\n> quote\n* item\n- dash\n+ plus\nplain";
		assert.equal(lastMessageSummary(text), "heading quote item dash plus plain");
	});

	test("a whole sentence that fits exactly on the limit is kept", () => {
		assert.equal(lastMessageSummary("aaa bbb.", 8), "aaa bbb.");
		assert.equal(lastMessageSummary("aaa bbb. ccc.", 8), "aaa bbb.", "the second sentence does not fit");
	});

	test("a long single word is cut where it is, with the ellipsis inside the limit", () => {
		const summary = lastMessageSummary("x".repeat(500), 10);
		assert.equal(summary, `${"x".repeat(9)}…`);
	});

	test("a cut ending in punctuation drops all of it before the ellipsis", () => {
		assert.equal(lastMessageSummary("one, ".repeat(60), 20), "one, one, one…");
		assert.equal(lastMessageSummary("one-- ".repeat(30), 20), "one-- one-- one…");
	});

	test("a fence or a code span touching a word still leaves the words apart", () => {
		assert.equal(lastMessageSummary("before```\ncode\n```after"), "before after");
		assert.equal(lastMessageSummary("before`x`after"), "before after");
	});

	test("a message that is only a pull request URL is still that PR", () => {
		assert.equal(lastMessageSummary("```\nhttps://github.com/mjmeijerman/pi/pull/305\n```"), "#305");
	});

	test("two spaces between sentences are one separator", () => {
		assert.equal(lastMessageSummary("A.  B."), "A. B.");
		assert.equal(lastMessageSummary("A.\r\nB. next line"), "A. B. next line");
		assert.equal(lastMessageSummary("alpha\r\nbeta"), "alpha beta", "a CRLF is one separator, not two");
	});

	test("a non-string message is no summary, and it does not throw", () => {
		assert.doesNotThrow(() => lastMessageSummary(42));
		assert.equal(lastMessageSummary(42), "");
		assert.equal(lastMessageSummary(undefined), "");
		assert.equal(lastMessageSummary(""), "");
	});

	test("an empty, absent or non-string message is the body without a summary", () => {
		for (const lastAssistantMessage of ["", undefined, 42, {}, { text: null }]) {
			assert.deepEqual(settledBody({ lastAssistantMessage }, { cwd: "/x/y", env: {} }), {
				title: "π klaar",
				body: "y",
			});
		}
		assert.equal(lastMessageSummary("```\nonly code\n```"), "", "a message of code alone has no summary");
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
