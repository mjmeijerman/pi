// The timers have to arrive with the units they name.
//
// Why this exists: systemd/pi-evals.timer:17 says `Unit=pi-evals.service` and
// systemd/pi-retro.timer:16 says `Unit=pi-retro.service`. A timer naming a unit
// file that is not in systemd/ is a timer that will never fire once installed.
//
// These tests read the real systemd/ directory: every `Unit=` a timer names has
// to be a unit file that exists beside it. No installer list to drift from —
// the directory itself is the truth.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SYSTEMD = path.join(ROOT, 'systemd');

/** unitFiles — every service and timer file in the directory. */
function unitFiles(dir) {
	return fs.readdirSync(dir).filter((name) => /\.(service|timer)$/.test(name));
}

/** timerTargets — every `Unit=` a timer in the directory names, with its timer. */
function timerTargets(dir) {
	const out = [];
	for (const name of unitFiles(dir).filter((n) => n.endsWith('.timer'))) {
		const text = fs.readFileSync(path.join(dir, name), 'utf8');
		for (const match of text.matchAll(/^Unit=(.+)$/gm)) out.push({ timer: name, target: match[1].trim() });
	}
	return out;
}

test('every unit a timer in systemd/ names is a unit file in systemd/', () => {
	const present = new Set(unitFiles(SYSTEMD));
	const dangling = timerTargets(SYSTEMD).filter((t) => !present.has(t.target));
	assert.deepEqual(
		dangling,
		[],
		`a timer names a unit that is not in systemd/: ${dangling.map((t) => `${t.timer} -> ${t.target}`).join(', ')}`,
	);
	assert.ok(timerTargets(SYSTEMD).length >= 2, 'no timer in systemd/ names a Unit= — the check read nothing');
});

test('the dangling-target check bites: a timer naming a missing unit is reported', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-systemd-units-'));
	try {
		fs.writeFileSync(
			path.join(dir, 'fifth.timer'),
			'[Timer]\nOnCalendar=daily\nUnit=fifth.service\n\n[Install]\nWantedBy=timers.target\n',
		);
		const present = new Set(unitFiles(dir));
		const dangling = timerTargets(dir).filter((t) => !present.has(t.target));
		assert.deepEqual(dangling, [{ timer: 'fifth.timer', target: 'fifth.service' }]);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
