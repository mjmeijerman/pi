/**
 * herdr-resume: which answer `startedWitness` gives on Linux.
 *
 * On Linux hc answers the real foreground, so a tab that came back as a shell whose status still
 * claims `app: pi` has not started at all: counting it as started would leave the exec line untyped
 * and the tab a plain shell — the failure this service exists to end. A real program in the
 * foreground is a start because `exec` replaced the shell and that process is alive.
 *
 * The answer is asked of the real module in a scratch child process because importing the script
 * also runs its CLI pass, which appends one "nothing to restore" line when its entries folder is
 * empty.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";

const script = join(import.meta.dirname, "..", "herdr-resume.mjs");
const root = mkdtempSync(join(tmpdir(), "herdr-witness-"));
after(() => rmSync(root, { recursive: true, force: true }));

function witness(facts) {
	const source = `import { startedWitness } from ${JSON.stringify(pathToFileURL(script).href)};
const facts = ${JSON.stringify(facts)};
console.log(JSON.stringify({ started: startedWitness(facts) }));`;
	const out = execFileSync(process.execPath, ["--input-type=module", "-e", source], {
		encoding: "utf8",
		// An empty entries folder: the import's CLI pass has nothing to restore and stops there.
		env: { ...process.env, PI_HERDR_RESUME_DIR: join(root, "empty"), PI_HERDR_RESUME_WAIT_MS: "0" },
	});
	return JSON.parse(out.trim().split("\n").pop()).started;
}

function shellWithPiStatus(foreground) {
	return {
		state: "live",
		argv: ["bash"],
		foreground,
		status: { app: "pi", state: "working" },
	};
}

test("a shell that still says app: pi is not a start on Linux", () => {
	assert.equal(witness(shellWithPiStatus({ argv: ["/bin/bash"], name: "bash", pid: process.pid })), false);
});

test("a foreground with no argv and app: pi is not a start on Linux", () => {
	assert.equal(witness(shellWithPiStatus({ name: "bash", pid: process.pid })), false);
});

test("a real program in the foreground is a start", () => {
	assert.equal(
		witness({
			state: "live",
			argv: ["node"],
			foreground: { argv: ["/usr/bin/node", "--session", "/home/mark/.pi/sessions/a.jsonl"], name: "node", pid: process.pid },
			status: {},
		}),
		true,
	);
});
