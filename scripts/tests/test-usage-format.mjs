// Formatting regression tests: a cost is a USD string when known and the word "unknown" when not,
// so an unknown value can never render as $0. Also verifies the stats text panel uses the same
// rule on the usage-cost fixture.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { formatUsd } from "../../bin/usage.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const STATS = path.join(ROOT, "bin", "stats.mjs");
const FIXTURE = path.join(HERE, "fixtures", "usage-cost", "root");

test("formatUsd keeps six decimals for a known cost", () => {
	assert.equal(formatUsd(0), "$0.000000");
	assert.equal(formatUsd(0.007), "$0.007000");
	assert.equal(formatUsd(1.23456789), "$1.234568");
});

test("formatUsd prints unknown, never 0, for unknown values", () => {
	for (const value of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY, "0.5"]) {
		assert.equal(formatUsd(value), "unknown");
	}
});

test("stats text output prints unknown (not $0.000000) for an unmapped task's worker cost", () => {
	const work = fs.mkdtempSync(path.join(os.tmpdir(), "usage-format-"));
	try {
		fs.cpSync(FIXTURE, work, { recursive: true });
		const out = execFileSync(process.execPath, [STATS], {
			env: { ...process.env, PI_BOSS_ROOT: work, PI_MASTER_ROOT: "" },
			encoding: "utf8",
		});
		const line = out.split("\n").find((l) => l.startsWith("  harness/task-b:"));
		assert.ok(line, "the text output carries the task-b cost line");
		assert.match(line, /worker unknown/);
		assert.equal(line.includes("$0.000000"), false);
		assert.match(out, /^spaces \(read-only\):/m);
		assert.match(out, /^completed task costs:/m);
	} finally {
		fs.rmSync(work, { recursive: true, force: true });
	}
});
