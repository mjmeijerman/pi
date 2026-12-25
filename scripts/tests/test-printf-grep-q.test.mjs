// Tests for the `printf-grep-q` row in scripts/harness-check.sh.
//
// Radar Vol. 35: blip 38 CI hardening, blip 29 harness quality evaluation.
// `harness-check` on chat-rebind went red in scripts/tests/test-ci-flake.sh on a
// case whose FAIL line was plainly in the test's own output: `printf ... | grep -q`
// under `set -o pipefail`, where grep quits at the first hit, printf dies of
// SIGPIPE, and the pipeline reads as a failed match. test-suggest.sh and
// test-no-big-boss-pi.sh had each fixed their own site by hand; the shape stayed
// in 48 other suites. This file drives the row that stops it coming back: a
// here-string passes, a printf pipe fails and names file:line and the fix, a
// comment is prose, and a counting grep (-c) is not the rule.
//
// Every case runs the real script against a fixture root, so no part of this
// repo's own suites decides a verdict. The offender is assembled from pieces on
// purpose: this file sits inside scripts/tests, and an offender spelled out here
// as a .sh file would be fine, but the pattern string is assembled so the row's
// own test never looks like its subject.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CHECK = join(ROOT, "scripts/harness-check.sh");
const tmp = mkdtempSync(join(tmpdir(), "test-printf-grep-q-"));
const WRITER = "pri" + "ntf";
const PIPE = "|";

let n = 0;

/** A fixture checkout with one shell test file, at the path a real one sits at. */
function fixture(body) {
	const root = join(tmp, `root-${n++}`);
	mkdirSync(join(root, "scripts", "tests"), { recursive: true });
	writeFileSync(join(root, "scripts", "tests", "case.test.sh"), body);
	return root;
}

function run(root) {
	return spawnSync("bash", [CHECK, "--verify-printf-grep-q", "--root", root], { encoding: "utf8" });
}

test("a here-string is what the rule asks for, and the row PASSes", () => {
	const { status, stdout } = run(fixture(`if grep -Fq -- "$1" <<<"$OUT"; then echo ok; fi\n`));
	assert.equal(status, 0, stdout);
	assert.match(stdout, /PASS\s+printf-grep-q/, stdout);
	assert.match(stdout, /reads a here-string or a file/, stdout);
});

test("a printf piped into grep -q FAILs and names file:line", () => {
	const { status, stdout } = run(fixture(`if ${WRITER} '%s\\n' "$OUT" ${PIPE} grep -Fq -- "$1"; then echo ok; fi\n`));
	assert.equal(status, 1, stdout);
	assert.match(stdout, /FAIL\s+printf-grep-q\s+scripts\/tests\/case\.test\.sh:1/, stdout);
});

test("the FAIL says what to write instead, not only that the rule was broken", () => {
	const { stdout } = run(fixture(`if ${WRITER} '%s\\n' "$OUT" ${PIPE} grep -q 'x'; then echo ok; fi\n`));
	assert.match(stdout, /read a here-string: grep \.\.\. <<<"\$OUT"/, stdout);
});

test("echo piped into grep with a combined q flag is caught in the same place", () => {
	const { status, stdout } = run(fixture(`echo "$OUT" ${PIPE} grep -Eiq 'only for a script'\n`));
	assert.equal(status, 1, stdout);
	assert.match(stdout, /case\.test\.sh:1/, stdout);
});

test("a comment about the shape is prose: the rule reads code", () => {
	const { status, stdout } = run(fixture(`# never write ${WRITER} '%s\\n' "$OUT" ${PIPE} grep -q x\nif grep -Fq x <<<"$OUT"; then :; fi\n`));
	assert.equal(status, 0, stdout);
	assert.match(stdout, /PASS\s+printf-grep-q/, stdout);
});

test("a counting grep reads the whole stream, so printf | grep -c is not the rule", () => {
	const { status, stdout } = run(fixture(`n=$(${WRITER} '%s\\n' "$OUT" ${PIPE} grep -c .)\n`));
	assert.equal(status, 0, stdout);
	assert.match(stdout, /PASS\s+printf-grep-q/, stdout);
});

test("a grep -q reading a file is not a pipe and passes", () => {
	const { status, stdout } = run(fixture(`if grep -qF -- "$1" "$LOG"; then echo ok; fi\n`));
	assert.equal(status, 0, stdout);
	assert.match(stdout, /PASS\s+printf-grep-q/, stdout);
});

// The flag above is a way to drive the row alone; the run that decides a pull
// request is the bare one. A row only its own flag can reach is a dead gate, so
// the default run has to reach it.
test("the plain harness-check run reaches the row", () => {
	const root = fixture(`if ${WRITER} '%s\\n' "$OUT" ${PIPE} grep -q 'x'; then echo ok; fi\n`);
	const { status, stdout } = spawnSync("bash", [CHECK, "--root", root], { encoding: "utf8" });
	assert.equal(status, 1, stdout);
	assert.match(stdout, /FAIL\s+printf-grep-q\s+scripts\/tests\/case\.test\.sh:1/, stdout);
});
