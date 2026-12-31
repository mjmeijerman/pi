/**
 * herdr-resume: the line it types into a recovered shell.
 *
 * The reboot end-to-end in `herdr-resume-reboot.test.mjs` needs a scratch hc core, so the line
 * builder is asked on its own: no hc, no terminal, the same answer on every host. Linux shells
 * get one POSIX `exec …` line through `/usr/bin/env` when a role is registered.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { resumeArgv, resumeLine } from "../herdr-resume.mjs";
import { roleEnvPrefix, stripSessionArgs } from "../herdr-terminal.mjs";

const posixEntry = { argv: ["/home/m/.local/bin/pi"], session_path: "/home/m/.pi/agent/sessions/x.jsonl" };

/** A terminal whose recovered shell is that program. */
function shellThatIs(...argv) {
	return { state: "live", foreground: { argv, name: argv[0] } };
}

test("a recovered POSIX shell is told to exec, and the shell is replaced", () => {
	for (const shell of ["/usr/bin/zsh", "/bin/bash", "/usr/bin/fish", "/usr/bin/nu"]) {
		const line = resumeLine(posixEntry, shellThatIs(shell));
		assert.match(line, /^exec /, `${shell} must get exec`);
		assert.match(line, /--session /);
	}
});

test("a path with a space, an @ and a quote survives the quoting", () => {
	const entry = {
		argv: ["/home/m/Program Files/it's@bin/cli.js"],
		session_path: "/home/m/with space/session.jsonl",
	};
	const line = resumeLine(entry, shellThatIs("/bin/bash"));
	assert.ok(line.includes(`'/home/m/Program Files/it'\\''s@bin/cli.js'`), `POSIX escapes a quote: ${line}`);
	assert.ok(line.includes(`'/home/m/with space/session.jsonl'`), line);
});

test("a resumed Boss gets the explicit provider pair, not the legacy combined model", () => {
	const legacy = ["/home/m/.local/bin/pi-bare", "--model", "openai/gpt-6.3-astra"];
	assert.deepEqual(resumeArgv(legacy), [
		"/home/m/.local/bin/pi-bare",
		"--provider",
		"openai",
		"--model",
		"gpt-6.3-astra",
		"--thinking",
		"medium",
	]);
	assert.deepEqual(legacy, ["/home/m/.local/bin/pi-bare", "--model", "openai/gpt-6.3-astra"], "the entry array is not mutated");
});

test("a bare astra id and the --model= spelling are pinned the same way", () => {
	assert.deepEqual(resumeArgv(["pi-bare", "--model", "gpt-6.3-astra"]), [
		"pi-bare",
		"--provider",
		"openai",
		"--model",
		"gpt-6.3-astra",
		"--thinking",
		"medium",
	]);
	assert.deepEqual(resumeArgv(["pi-bare", "--model=openai/gpt-6.3-astra:high"]), [
		"pi-bare",
		"--provider",
		"openai",
		"--model=gpt-6.3-astra",
		"--thinking",
		"high",
	]);
});

test("an entry that already names the provider and thinking level keeps its own level", () => {
	assert.deepEqual(
		resumeArgv(["pi-bare", "--provider", "openai", "--model", "gpt-6.3-astra", "--thinking", "low"]),
		["pi-bare", "--provider", "openai", "--model", "gpt-6.3-astra", "--thinking", "low"],
	);
	assert.deepEqual(
		resumeArgv(["pi-bare", "--model", "openai/gpt-6.3-astra", "--thinking=high"]),
		["pi-bare", "--provider", "openai", "--model", "gpt-6.3-astra", "--thinking=high"],
	);
});

test("every other argv comes back exactly as it was", () => {
	for (const argv of [
		["pi-bare", "--model", "deepseek-flash", "--thinking", "medium"],
		["pi-bare", "--model", "gpt-6.2-astra"],
		["pi-bare", "--model", "gpt-6.3-astra-healthcare"],
		["pi-bare", "--model"],
		["pi-sandboxed", "--", "pi", "--model", "deepseek-flash"],
		[],
		["pi-bare"],
	]) {
		assert.equal(resumeArgv(argv), argv, `${JSON.stringify(argv)} must pass through untouched`);
	}
	assert.equal(resumeArgv(undefined), undefined);
	assert.equal(resumeArgv(null), null);
});

test("a --model whose value is not a string is left alone", () => {
	const argv = ["pi-bare", "--model", 7];
	assert.equal(resumeArgv(argv), argv);
});

test("a registered role travels explicitly on a POSIX resume line", () => {
	const overleg = resumeLine({ ...posixEntry, role: "overleg" }, shellThatIs("/bin/bash"), "overleg");
	assert.equal(
		overleg,
		`exec /usr/bin/env PI_CONTEXT_ROLE=overleg PI_SPACE_ROLE=overleg /home/m/.local/bin/pi --session /home/m/.pi/agent/sessions/x.jsonl`,
	);
	const boss = resumeLine({ ...posixEntry, role: "boss" }, shellThatIs("/bin/zsh"));
	assert.ok(boss.startsWith("exec /usr/bin/env PI_CONTEXT_ROLE=boss PI_SPACE_ROLE=boss "), boss);
	const none = resumeLine(posixEntry, shellThatIs("/bin/bash"));
	assert.equal(none, `exec /home/m/.local/bin/pi --session /home/m/.pi/agent/sessions/x.jsonl`);
	assert.doesNotMatch(none, /PI_CONTEXT_ROLE|PI_SPACE_ROLE/);
});

test("a role the launcher does not accept is never put on the line", () => {
	for (const role of ["", "admin", "OVERLEG", "boss worker", undefined, null]) {
		assert.equal(roleEnvPrefix(role), "", `role ${String(role)} must not be passed`);
	}
	assert.equal(roleEnvPrefix("overleg"), "/usr/bin/env PI_CONTEXT_ROLE=overleg PI_SPACE_ROLE=overleg ");
	assert.equal(roleEnvPrefix("boss"), "/usr/bin/env PI_CONTEXT_ROLE=boss PI_SPACE_ROLE=boss ");
});

test("stale session selection is stripped so the line names exactly one session", () => {
	const entry = {
		argv: ["pi-bare", "--session", "/old.jsonl", "--session-id=/x", "--fork", "/y", "-c", "--continue", "-r", "--resume", "--model", "m"],
		session_path: "/new.jsonl",
	};
	const line = resumeLine(entry, shellThatIs("/bin/bash"));
	assert.equal(line, `exec pi-bare --model m --session /new.jsonl`);
	assert.equal((line.match(/--session/g) || []).length, 1);
	assert.deepEqual(stripSessionArgs(entry.argv), ["pi-bare", "--model", "m"]);
});
