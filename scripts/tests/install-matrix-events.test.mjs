// Tests for which legs install-matrix.yml runs, and on which events.
//
// Radar Vol. 35: blip 38 CI hardening, blip 29 harness quality evaluation. A gate that
// goes red because GitHub had no machine teaches people to re-run instead of to read:
// on 2026-12-02 four pull requests (#281, #288, #289, #290) were blocked by
// `install (macos-latest)` with `conclusion: cancelled`, `runner_id: 0`, `steps: []` — no
// step ever ran, so no change of ours could have fixed it. macOS therefore runs on a push
// to `main`, on the daily schedule and by hand, and stays off the pull-request path.
//
// The repo has no YAML dependency (there is no package.json), so the file is read as text:
// the event block is matched literally, and the matrix expression is evaluated as
// JavaScript — `&&`, `||`, `==` and truthiness behave the same there, and `fromJSON` is
// `JSON.parse`. That evaluates GitHub's own combinatorics for both event names instead of
// pinning today's string, so a rewritten expression that means something else fails here.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const WORKFLOW = join(ROOT, ".github/workflows/install-matrix.yml");
const yaml = readFileSync(WORKFLOW, "utf8");

/** Evaluate one `${{ ... }}` body with `github.event_name` bound, the way Actions does. */
function evaluate(expr, eventName) {
	const body = expr.replace(/^\$\{\{\s*/, "").replace(/\s*\}\}$/, "");
	const js = body
		.replace(/fromJSON\(/g, "JSON.parse(")
		.replace(/github\.event_name/g, JSON.stringify(eventName));
	return new Function(`return (${js});`)();
}

/** The `exclude:` value, as written in the workflow. */
function excludeExpr() {
	const line = yaml.split("\n").find((l) => /^\s+exclude:/.test(l));
	assert.ok(line, "install-matrix.yml has no `exclude:` line under matrix");
	const m = line.match(/\$\{\{(.*)\}\}/);
	assert.ok(m, "the exclude is not an expression, so the selection is not event-driven");
	return m[0];
}

/** `matrix.os`, as a list of runner labels. */
function osList() {
	const m = yaml.match(/^\s+os:\s*\[(.*)\]\s*$/m);
	assert.ok(m, "install-matrix.yml has no `os: [...]` matrix line");
	return m[1].split(",").map((s) => s.trim());
}

/** The legs a given event actually gets: the os list minus whatever the exclude removes. */
function legs(eventName) {
	const excluded = evaluate(excludeExpr(), eventName).map((e) => e.os);
	return osList().filter((os) => !excluded.includes(os));
}

test("a pull request runs ubuntu and windows, and no macOS leg", () => {
	assert.deepEqual(legs("pull_request"), ["ubuntu-latest", "windows-latest"]);
});

for (const event of ["push", "schedule", "workflow_dispatch"]) {
	test(`${event} still runs all three legs, macOS included`, () => {
		assert.deepEqual(legs(event), ["ubuntu-latest", "macos-latest", "windows-latest"]);
	});
}

test("macOS runs after the merge, daily, and by hand — never on a pull request", () => {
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
