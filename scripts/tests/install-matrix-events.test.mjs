// Tests for which legs install-matrix.yml runs, and on which events.
//
// Radar Vol. 35: blip 38 CI hardening, blip 29 harness quality evaluation. A gate that
// goes red because GitHub had no machine teaches people to re-run instead of to read:
// on 2026-12-02 four pull requests (#281, #288, #289, #290) were blocked by the macOS
// leg with `conclusion: cancelled`, `runner_id: 0`, `steps: []` — no step ever ran, so
// no change of ours could have fixed it. macOS is now off the matrix on every event;
// the matrix runs ubuntu and windows only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const WORKFLOW = join(ROOT, ".github/workflows/install-matrix.yml");
const yaml = readFileSync(WORKFLOW, "utf8");

/** `matrix.os`, as a list of runner labels. */
function osList() {
	const m = yaml.match(/^\s+os:\s*\[(.*)\]\s*$/m);
	assert.ok(m, "install-matrix.yml has no `os: [...]` matrix line");
	return m[1].split(",").map((s) => s.trim());
}

test("the matrix runs ubuntu and windows only", () => {
	assert.deepEqual(osList(), ["ubuntu-latest", "windows-latest"]);
});

test("macOS is off the matrix on every event, with no matrix entry left behind", () => {
	assert.doesNotMatch(yaml, /macos-latest/, "install-matrix.yml still names a macos-latest leg");
});

test("the same two legs run on PR, push to main, schedule and by hand", () => {
	assert.match(yaml, /^ {2}pull_request:\s*$/m);
	assert.match(yaml, /^ {2}push:\n {4}branches: \[main\]\s*$/m);
	assert.match(yaml, /^ {2}schedule:\n {4}- cron: '17 4 \* \* \*'\s*$/m);
	assert.match(yaml, /^ {2}workflow_dispatch:\s*$/m);
	assert.doesNotMatch(yaml, /^\s+pull_request:\n\s+branches:/m, "a branch filter would hide the PR run entirely");
});

test("the matrix is one job, so the steps are written down once", () => {
	const runners = yaml.match(/^\s+runs-on:/gm) ?? [];
	assert.equal(runners.length, 1, `expected one job in the workflow, found ${runners.length}`);
});
