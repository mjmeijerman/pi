// stryker-config.test.mjs — the mutation gate must not answer from a cache.
//
// Why this exists. On 2026-12-09 two pull requests went red on `mutation on
// changed files (stryker)` at 99.25% and 99.27% against `break: 100`, both with
// exactly one survivor. A fresh run of the very script the gate names, on the
// same tree and the same range (`reload-on-merge.ts:1-238`, `--force`,
// node 24.22.3), tested 164 mutants and found 44 survivors, 73.17%. The CI job
// instrumented 134 of those 164 — the other 30 came from the restored
// incremental cache — and counted its 15 timeouts as killed, so 43 of 164
// mutants changed verdict between the two runs and 29 of them are Killed in the
// report while a fresh run cannot kill them. A cached Kill is a gate that passes
// a mutant nobody decided, and a percentage nobody can reproduce is not a
// measurement.
//
// The rule this pins: `agent/stryker.conf.json` reuses no verdict, and the
// config the PR job derives from it — the same object spread with
// `thresholds.break = 100` and its own report paths, see
// `.github/workflows/test.yml` — cannot turn reuse back on by inheriting it.
// Derived here the way that workflow derives it, so the two cannot drift.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CONFIG = path.join(ROOT, 'agent/stryker.conf.json');

function baseConfig() {
	return JSON.parse(readFileSync(CONFIG, 'utf8'));
}

// prConfig — the PR job's derivation, in the workflow's order and nothing else.
function prConfig(base) {
	return {
		...base,
		thresholds: { ...base.thresholds, break: 100 },
		htmlReporter: { fileName: 'reports/stryker-pr/mutation.html' },
		jsonReporter: { fileName: 'reports/stryker-pr/mutation.json' },
	};
}

test('the checked-in config reuses no mutant verdict', () => {
	const base = baseConfig();
	assert.equal(
		base.incremental,
		false,
		'agent/stryker.conf.json has `incremental: true`: a restored cache answers for mutants this run never ' +
			'tested, measured 2026-12-09 at 29 cached Kills that a fresh run finds Survived (99.25% reported ' +
			'against 73.17% measured). Every run decides its own mutants, or the score is not a score.',
	);
});

test('the PR job’s derived config cannot inherit reuse', () => {
	const derived = prConfig(baseConfig());
	assert.equal(derived.incremental, false);
	assert.equal(derived.thresholds.break, 100, 'the PR gate is still the break-100 one this rule was measured under');
	assert.equal(derived.htmlReporter.fileName, 'reports/stryker-pr/mutation.html');
	assert.equal(derived.jsonReporter.fileName, 'reports/stryker-pr/mutation.json');
});

test('the command runner scopes tests only when STRYKER_TEST_FILES is set, and defaults to the full glob', () => {
	const base = baseConfig();
	const command = String(base.commandRunner?.command ?? '');
	assert.match(
		command,
		/\$\{STRYKER_TEST_FILES:-extensions\/__tests__\/\*\.test\.ts\}/,
		'agent/stryker.conf.json commandRunner.command must default to the full extensions glob and honor STRYKER_TEST_FILES, ' +
			'so CI and full runs are unchanged while scripts/mutate-changed.sh can scope its mutants to the suites the diff can break',
	);
});
