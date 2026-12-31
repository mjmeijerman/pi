// #260: a copied `space`, `delegate` or `guard` read a different `state/` from a symlinked one.
//
// On a Windows box after #258 (winget, setup.ps1, no Developer Mode, so every bin entry is a
// copy) `space.cmd list` printed `no spaces — bin/space new <slug> in the project folder` while
// `%USERPROFILE%\.pi\state\spaces\harness\space.json` was right there. Cause: `space-lib.sh`
// derived the state root from the directory the library file sits in, so the copy in
// `~\.local\bin` read `~\.local\state` — a folder that holds nothing — while the symlink a Linux
// install makes resolved to `~\.pi`. The same line decided the rules template, so a copied
// `space new` also found no `agent/space-rules.md`.
//
// One decision replaces it — PI_HOME, then the checkout a symlink resolves to, then the
// library's own parent — plus one line the installer writes into the three copies it makes
// (`stampPiHome`, because a copy has no path back to its checkout that is not a guess).
//
// No Windows host exists here, so the platform is forced (`PI_PLATFORM=win32`, the knob the other
// Windows suites read) and the claims are file- and argv-level: which line the copied entry
// carries, which directory it then reads, and that a symlinked entry reads the same one.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { stubHerdrApp, withStub } from './herdr-app-stub.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const BIN_DIR = (home) => path.join(home, '.local', 'bin');
const CHECKOUT = (home) => path.join(home, '.pi');
const SPACES_IN = (dir) => path.join(dir, 'state', 'spaces');
const TOOLS = ['space', 'delegate', 'guard'];
const SOURCE_LIBS = ['pi-resolve.sh', 'receipts.sh', 'records-lib.sh', 'shell-resolve.sh', 'space-lib.sh', 'worker-argv.sh'];

function tempDir(t, prefix = 'pi-space-root-') {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/**
 * cleanEnv — a HOME, and none of the four variables that decide the state root before the code
 * under test does. A stray PI_HOME in the runner's environment would make every case pass.
 */
function cleanEnv(home, extra = {}) {
	const env = { ...process.env, HOME: home, ...extra };
	for (const name of ['USERPROFILE', 'PI_HOME', 'PI_SPACE_ROOT', 'SPACE_STATE', 'PI_SPACE_RULES_TEMPLATE', 'PI_AGENT_DIR', 'PI_DRY_RUN']) {
		if (!(name in extra)) delete env[name];
	}
	return env;
}

function run(entry, args, home, extra = {}) {
	// Every child here gets the stub `herdr-app`: `space new` opens a REAL space in whatever app the
	// child can reach, and a throwaway HOME does not stop that — the record dies with the folder
	// and the space stays. `withStub` is the stub on PATH, the override before PATH, and the real
	// app off PATH.
	return spawnSync(entry, args, { cwd: home, env: withStub(cleanEnv(home, extra), stubHerdrApp(home)), encoding: 'utf8' });
}

/**
 * fakeCheckout — the `~/.pi` a real install has: `bin/` with the tools and the libraries they
 * source, `agent/space-rules.md`, and the `state/` the copy install on a Windows box cannot see.
 * A symlink from the bin directory on PATH lands in here, exactly as `~/.local/bin/space ->
 * ~/.pi/bin/space` does on Linux.
 */
function fakeCheckout(t, home) {
	const co = CHECKOUT(home);
	for (const [dir, names] of [
		['bin', [...TOOLS, ...SOURCE_LIBS]],
		['agent', ['space-rules.md']],
	]) {
		fs.mkdirSync(path.join(co, dir), { recursive: true });
		for (const name of names) {
			fs.copyFileSync(path.join(ROOT, dir, name), path.join(co, dir, name));
			fs.chmodSync(path.join(co, dir, name), 0o755);
		}
	}
	return co;
}

/** copyInstall — a copied entry on PATH with the PI_HOME line it carries, and the libraries beside it. */
function copyInstall(home, co) {
	const bin = BIN_DIR(home);
	fs.mkdirSync(bin, { recursive: true });
	for (const name of SOURCE_LIBS) fs.copyFileSync(path.join(co, 'bin', name), path.join(bin, name));
	for (const name of TOOLS) {
		const text = fs.readFileSync(path.join(co, 'bin', name), 'utf8');
		const nl = text.indexOf('\n');
		const quoted = `'${co.split("'").join("'\\''")}'`;
		fs.writeFileSync(path.join(bin, name), `${text.slice(0, nl + 1)}PI_HOME=${quoted}\n${text.slice(nl + 1)}`);
		fs.chmodSync(path.join(bin, name), 0o755);
	}
	return bin;
}

/** symlinkInstall — what a Linux install leaves on PATH: a link into the checkout. */
function symlinkInstall(home, co) {
	const bin = BIN_DIR(home);
	fs.mkdirSync(bin, { recursive: true });
	for (const name of TOOLS) fs.symlinkSync(path.join(co, 'bin', name), path.join(bin, name));
	return bin;
}

function writeRecord(dir, slug = 'harness', kind = 'harness') {
	const recordDir = path.join(SPACES_IN(dir), slug);
	fs.mkdirSync(recordDir, { recursive: true });
	const record = { name: slug, project: dir, git: false, kind, terminals: [] };
	fs.writeFileSync(path.join(recordDir, 'space.json'), `${JSON.stringify(record, null, 2)}\n`);
}

// --- the two installs -------------------------------------------------------

test('a copied entry and a symlinked entry list the same record from the same state/', (t) => {
	const home = tempDir(t);
	const co = fakeCheckout(t, home);
	writeRecord(co);

	// Symlink install first: this is the shape that always worked, and it is the
	// answer the copy has to reproduce — same record, not merely some record.
	const linked = symlinkInstall(home, co);
	const viaLink = run(path.join(linked, 'space'), ['list'], home);
	assert.equal(viaLink.status, 0, viaLink.stderr);
	assert.match(viaLink.stdout, /^harness\b/m, `the symlinked entry lost the record:\n${viaLink.stdout}`);

	// Copy mode: the entries are copies, and only the line the installer wrote
	// gets them back to the checkout.
	fs.rmSync(linked, { recursive: true, force: true });
	const copied = copyInstall(home, co);
	assert.equal(fs.lstatSync(path.join(copied, 'space')).isSymbolicLink(), false);
	const viaCopy = run(path.join(copied, 'space'), ['list'], home);
	assert.equal(viaCopy.status, 0, viaCopy.stderr);
	assert.equal(viaCopy.stdout, viaLink.stdout, 'the copy install reads a different state/ from the symlink install');

	// `delegate` sources the same library and defaults ROOT to it, so the same
	// record has to be visible to it too — on the broken root it printed `no
	// workers` over a space that had one.
	const delegations = path.join(SPACES_IN(co), 'harness', 'delegations.json');
	fs.writeFileSync(delegations, `${JSON.stringify({ w1: { slug: 'w1', cwd: co, branch: 'b1', space: 's-old', terminal: 't-old' } }, null, 2)}\n`);
	const workers = run(path.join(copied, 'delegate'), ['list'], home);
	assert.equal(workers.status, 0, workers.stderr);
	assert.match(workers.stdout, /^w1\b/m, `the copied delegate read an empty state root:\n${workers.stdout}`);
});

test('a copied space new renders the rules into the space folder, not the project', (t) => {
	const home = tempDir(t);
	const co = fakeCheckout(t, home);
	const bin = copyInstall(home, co);
	const project = path.join(home, 'project');
	fs.mkdirSync(project, { recursive: true });

	const made = run(path.join(bin, 'space'), ['new', 'ruled', '--project', project, '--no-git', '--kind', 'project'], home);
	assert.equal(made.status, 0, `${made.stdout}${made.stderr}`);

	// The template came from the checkout the copy was stamped with: before this,
	// a copy resolved it to `~/.local/agent/space-rules.md` and warned that the
	// project holds no rules.
	const rules = fs.readFileSync(path.join(SPACES_IN(co), 'ruled', 'space-rules.md'), 'utf8');
	assert.equal(rules.match(/<!-- pi-space:begin -->/g)?.length ?? 0, 0, `a marker survived:\n${rules.slice(0, 400)}`);
	assert.match(rules, /## This space is ruled/);
	assert.match(rules, /## This space is ruled[\s\S]*project/, 'the rules do not name the project');
	assert.ok(fs.existsSync(path.join(SPACES_IN(co), 'ruled', 'space.json')), 'the record landed outside the checkout');
	assert.equal(fs.existsSync(path.join(project, 'AGENTS.md')), false, 'space new wrote into the project it was made for');
});

test('an unstamped copy names the directory it read instead of an empty list', (t) => {
	const home = tempDir(t);
	const fake = path.join(home, 'bin');
	fs.mkdirSync(fake, { recursive: true });
	// A copy nobody stamped: the case a person reproduces with `cp bin/space …`.
	for (const name of ['space', ...SOURCE_LIBS]) fs.copyFileSync(path.join(ROOT, 'bin', name), path.join(fake, name));
	fs.chmodSync(path.join(fake, 'space'), 0o755);

	const out = run(path.join(fake, 'space'), ['list'], home);
	assert.equal(out.status, 0, out.stderr);
	// Which directory, always: the old line said "no spaces" for a wrong root and for
	// a machine with none, and that is what hid this for a release.
	assert.ok(out.stdout.includes(`${path.join(home, 'state', 'spaces')} — bin/space new`), `the message does not name the state root:\n${out.stdout}`);
	assert.match(out.stdout, /no PI_HOME set and .* is not a harness checkout/);
});


