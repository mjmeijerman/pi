/**
 * herdr-resume: the line it types, per shell.
 *
 * The reboot end-to-end in `herdr-resume-reboot.test.mjs` needs a POSIX host and a scratch hc
 * core, so the one thing that broke on Windows was untestable where it broke. This file asks the
 * line builder alone: no hc, no terminal, the same answer on every host.
 *
 * What it pins: herdr hands a Windows tab back as `powershell.exe`, and PowerShell has no `exec`.
 * The POSIX line was typed there every boot — `hc read t15` on 2026-11-24 shows the same
 * `CommandNotFoundException` twice per pass, twice per boot, and a Boss tab that never came back.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { resumeArgv, resumeLine, shellFamily } from "../herdr-resume.mjs";
import { roleEnvPrefix, roleNotCarried, stripSessionArgs } from "../herdr-terminal.mjs";

const cliJs = "C:\\Users\\markm\\AppData\\Roaming\\npm\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js";
const sessionFile = "C:\\Users\\markm\\.pi\\agent\\sessions\\--C--Users-markm--\\2026-11-23T17-59-08-737Z_01a2098f.jsonl";
const windowsEntry = { argv: [cliJs], session_path: sessionFile };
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

test("a recovered PowerShell tab is never told to exec", () => {
	for (const shell of [
		"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
		"C:\\Program Files\\PowerShell\\7\\pwsh.exe",
	]) {
		const line = resumeLine(windowsEntry, shellThatIs(shell, "-NoExit", "-Command", "$function:prompt"));
		assert.match(line, /^& /, `${shell} must get the call operator`);
		assert.doesNotMatch(line, /\bexec\b/, `${shell} has no exec: that line is CommandNotFoundException`);
		assert.match(line, /--session/);
	}
});

test("a .js argv[0] is run by an interpreter, not by the file association", () => {
	// PowerShell would hand `…\cli.js` to whatever owns `.js` on that machine. The script is
	// already running under an interpreter, so it names it.
	const line = resumeLine(windowsEntry, shellThatIs("C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"));
	assert.ok(line.includes(process.execPath), "the interpreter that runs the resume is named");
	assert.ok(line.includes("'C:\\Users\\markm\\AppData"), "the cli path is there, single-quoted");
	assert.ok(line.indexOf(process.execPath) < line.indexOf("cli.js"), "node comes first, not the script");
});

test("a path with a quote in it survives the quoting", () => {
	const entry = { argv: ["C:\\Program Files\\it's\\cli.js"], session_path: "C:\\a\\b.jsonl" };
	const line = resumeLine(entry, shellThatIs("C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"));
	assert.ok(line.includes("'C:\\Program Files\\it''s\\cli.js'"), `PowerShell escapes a quote by doubling it: ${line}`);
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

test("a recovered cmd.exe gets cmd quoting", () => {
	const line = resumeLine(windowsEntry, shellThatIs("C:\\WINDOWS\\system32\\cmd.exe"));
	assert.doesNotMatch(line, /\bexec\b/);
	// The interpreter is the node that runs this test, so its spelling is asked of the host instead
	// of a `C:\\Program Files` written here: on a Linux runner that path does not exist and the
	// literal expectation was the only thing that was wrong. cmd quotes what is not a plain word.
	const interpreter = /[^A-Za-z0-9_+:,./\\-]/.test(process.execPath) ? `"${process.execPath}"` : process.execPath;
	assert.ok(line.startsWith(`${interpreter} `), `the interpreter comes first and is quoted: ${line}`);
	assert.match(line, /--session /, "a plain flag is not quoted");
	assert.match(line, / "C:\\Users\\markm\\AppData.*cli\.js" /, "a path with an `@` in it is quoted");
});

test("every shell that herdr hands back is placed in one family", () => {
	assert.equal(shellFamily(["C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"]), "powershell");
	assert.equal(shellFamily(["powershell.exe"]), "powershell");
	assert.equal(shellFamily(["C:\\Program Files\\PowerShell\\7\\pwsh.exe"]), "powershell");
	assert.equal(shellFamily(["C:\\WINDOWS\\system32\\cmd.exe"]), "cmd");
	assert.equal(shellFamily(["/usr/bin/zsh"]), "posix");
	assert.equal(shellFamily(["/bin/bash"]), "posix");
	assert.equal(shellFamily(undefined), "posix");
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
		assert.equal(roleEnvPrefix(role, "posix"), "", `role ${String(role)} must not be passed`);
		assert.equal(roleNotCarried(role, "cmd"), "", `role ${String(role)} is not a registered role at all`);
	}
	assert.equal(roleEnvPrefix("overleg", "posix"), "/usr/bin/env PI_CONTEXT_ROLE=overleg PI_SPACE_ROLE=overleg ");
	assert.equal(roleEnvPrefix("overleg", "powershell"), "", "PowerShell sets the role inside the block");
	assert.equal(roleEnvPrefix("overleg", "cmd"), "", "cmd has no safe per-command environment");
	assert.equal(roleNotCarried("overleg", "cmd"), "cmd cannot carry an explicit environment");
	assert.equal(roleNotCarried("boss", "posix"), "");
	assert.equal(roleNotCarried("boss", "powershell"), "");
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

test("PowerShell carries the role in a scriptblock with local saved variables and a finally", () => {
	const facts = shellThatIs("C:\\Program Files\\PowerShell\\7\\pwsh.exe");
	const line = resumeLine(windowsEntry, facts, "overleg");
	assert.ok(line.startsWith("& { "), line);
	assert.ok(line.includes("try { "), "save and set happen inside try");
	assert.ok(line.includes("$piResumeRoleCtxSet=$false"), "local flags start unset before try");
	assert.ok(line.includes("$piResumeRoleChanged=$false"), "the change-phase flag starts false before try");
	assert.ok(line.includes("if (Test-Path Env:PI_CONTEXT_ROLE) { $piResumeRoleCtx=$env:PI_CONTEXT_ROLE; $piResumeRoleCtxSet=$true }"), line);
	assert.ok(line.includes("if (Test-Path Env:PI_SPACE_ROLE) { $piResumeRoleSpace=$env:PI_SPACE_ROLE; $piResumeRoleSpaceSet=$true }"), line);
	assert.ok(
		line.indexOf("$piResumeRoleSpaceSet=$true") < line.indexOf("$piResumeRoleChanged=$true") &&
			line.indexOf("$piResumeRoleChanged=$true") < line.indexOf("$env:PI_CONTEXT_ROLE="),
		"both originals are inventoried before the change phase starts",
	);
	assert.ok(line.includes("$piResumeRoleChanged=$true; $env:PI_CONTEXT_ROLE='overleg'; $env:PI_SPACE_ROLE='overleg'; & "), line);
	assert.ok(line.includes("$piResumeRoleExit=$LASTEXITCODE"), "the launched program's real exit code is kept");
	assert.ok(line.includes("} finally { "), line);
	assert.ok(
		line.includes(
			"if ($piResumeRoleChanged) { if ($piResumeRoleCtxSet) { $env:PI_CONTEXT_ROLE=$piResumeRoleCtx } else { Remove-Item Env:PI_CONTEXT_ROLE -ErrorAction SilentlyContinue }; if ($piResumeRoleSpaceSet) { $env:PI_SPACE_ROLE=$piResumeRoleSpace } else { Remove-Item Env:PI_SPACE_ROLE -ErrorAction SilentlyContinue } }",
		),
		"finally restores only after the change phase was reached",
	);
	assert.ok(line.includes("if ($null -ne $piResumeRoleExit) { $global:LASTEXITCODE=$piResumeRoleExit }"), line);
	assert.doesNotMatch(line, /\$r1|\$r2/, "the user's $r1/$r2 are never touched");
	assert.doesNotMatch(line, /\bexec\b/);
	assert.equal((line.match(/--session/g) || []).length, 1);
	assert.ok(line.trimEnd().endsWith("} }"), line);
});

test("a PowerShell entry without a role stays the plain call it was", () => {
	const line = resumeLine(windowsEntry, shellThatIs("C:\\Program Files\\PowerShell\\7\\pwsh.exe"));
	assert.ok(line.startsWith("& "), line);
	assert.doesNotMatch(line, /PI_CONTEXT_ROLE|PI_SPACE_ROLE|try \{|finally/);
});

test("cmd.exe never gets a role environment on its line", () => {
	const plain = resumeLine(windowsEntry, shellThatIs("C:\\WINDOWS\\system32\\cmd.exe"));
	const registered = resumeLine(windowsEntry, shellThatIs("C:\\WINDOWS\\system32\\cmd.exe"), "overleg");
	assert.equal(registered, plain, "cmd has no safe env prefix: the line stays as it was");
	assert.doesNotMatch(registered, /PI_CONTEXT_ROLE|PI_SPACE_ROLE/);
});
