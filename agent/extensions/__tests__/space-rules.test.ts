/**
 * space-rules: the space's own rules reach the prompt, and a session outside a space gets nothing.
 *
 * The resolution is a pure function of cwd and the spaces directory, so the shapes that went wrong
 * before are fed to it directly: a session in a subdirectory, a trailing slash, a symlinked path, two
 * spaces where the longer project path must win, a folder no space claims, a space whose file is
 * missing. The handler is exercised through the fake pi, with `process.cwd()` standing where the
 * session started, so the whole path from folder to prompt is covered and not only the helper.
 */
import "./helpers/hooks.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createFakePi } from "./helpers/fake-pi.ts";

const mod = await import("../space-rules.ts");
const spaceRules = mod.default;
const { canonical, rulesFor, spaceForCwd, spacesDir } = mod;

const dirs: string[] = [];
function tmp(name: string): string {
	const dir = mkdtempSync(join(tmpdir(), `pi-space-rules-${name}-`));
	dirs.push(dir);
	return dir;
}
const cwd0 = process.cwd();
after(() => {
	process.chdir(cwd0);
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A spaces root with one record per entry, plus the rules file when `rules` is given. */
function fixture(
	name: string,
	spaces: { slug: string; project: string; rules?: string; record?: string }[],
): string {
	const root = tmp(name);
	const dir = join(root, "state", "spaces");
	mkdirSync(dir, { recursive: true });
	for (const s of spaces) {
		const space = join(dir, s.slug);
		mkdirSync(space, { recursive: true });
		writeFileSync(
			join(space, "space.json"),
			s.record ?? JSON.stringify({ name: s.slug, project: s.project }),
		);
		mkdirSync(s.project, { recursive: true });
		if (s.rules !== undefined) writeFileSync(join(space, "space-rules.md"), s.rules);
	}
	return dir;
}

/** A project folder that exists, under a fresh temp root. */
function project(name: string): string {
	const dir = join(tmp(name), "proj");
	mkdirSync(dir, { recursive: true });
	return dir;
}

describe("canonical", () => {
	test("the missing tail is kept as written under the folder that does exist", () => {
		const proj = project("canonical");
		const link = join(tmp("canonical-link"), "proj");
		symlinkSync(proj, link);
		// `ghost` and `deeper` do not exist, so each one is carried, whole, past the symlink.
		assert.equal(
			canonical(join(link, "ghost", "deeper")),
			join(realpathSync(proj), "ghost", "deeper"),
		);
		assert.equal(canonical(proj), realpathSync(proj));
	});
});

describe("spaceForCwd", () => {
	test("a subdirectory belongs to the space whose project holds it", () => {
		const proj = project("nested");
		const spaces = fixture("nested", [{ slug: "demo", project: proj }]);
		assert.equal(spaceForCwd(join(proj, "src", "deep"), spaces), "demo");
		assert.equal(spaceForCwd(proj, spaces), "demo");
	});

	test("a trailing slash and a symlinked path still name the space", () => {
		const proj = project("slash");
		const spaces = fixture("slash", [{ slug: "demo", project: proj }]);
		const link = join(tmp("link"), "proj");
		symlinkSync(proj, link);
		assert.equal(spaceForCwd(`${proj}/`, spaces), "demo");
		assert.equal(spaceForCwd(`${link}/sub`, spaces), "demo");
	});

	test("the longer project path wins, even when it is read second", () => {
		const outer = project("two");
		const inner = join(outer, "sub");
		mkdirSync(inner, { recursive: true });
		// `aa-` sorts before `zz-`, so the longer project is the later record.
		const spaces = fixture("two", [
			{ slug: "aa-outer", project: outer },
			{ slug: "zz-inner", project: inner },
		]);
		assert.equal(spaceForCwd(inner, spaces), "zz-inner");
		assert.equal(spaceForCwd(join(inner, "x"), spaces), "zz-inner");
		assert.equal(spaceForCwd(join(outer, "other"), spaces), "aa-outer");
	});

	test("two spaces on the same folder resolve to the first name, every time", () => {
		const proj = project("tie");
		const spaces = fixture("tie", [
			{ slug: "zz-demo", project: proj },
			{ slug: "aa-demo", project: proj },
		]);
		assert.equal(spaceForCwd(proj, spaces), "aa-demo");
	});

	test("a sibling with the same prefix is not inside it", () => {
		const base = tmp("sibling");
		const proj = join(base, "proj");
		mkdirSync(proj, { recursive: true });
		const spaces = fixture("sibling", [{ slug: "demo", project: proj }]);
		assert.equal(spaceForCwd(join(base, "proj-other"), spaces), null);
	});

	test("no space claims the folder, and no spaces directory is not a failure", () => {
		const proj = project("none");
		const spaces = fixture("none", [{ slug: "demo", project: proj }]);
		assert.equal(spaceForCwd(tmp("elsewhere"), spaces), null);
		assert.equal(spaceForCwd(tmp("elsewhere2"), join(tmp("nospaces"), "missing")), null);
	});

	test("a record that is not a record is skipped, not guessed at", () => {
		const proj = project("broken");
		const spaces = fixture("broken", [
			{ slug: "good", project: proj },
			{ slug: "bad", project: proj, record: "{not json" },
			{ slug: "empty", project: proj, record: JSON.stringify({ name: "empty" }) },
		]);
		// The session stands in the project, where an empty project field read as a path
		// (`canonical("")`) would answer the project itself and name `empty`.
		process.chdir(proj);
		// `bad` sorts before `good`, so a reader that guessed at a broken record would answer `bad`.
		assert.equal(spaceForCwd(proj, spaces), "good");
		process.chdir(cwd0);
		assert.equal(
			JSON.parse(readFileSync(join(spaces, "good", "space.json"), "utf8")).project,
			proj,
		);
	});
});

describe("rulesFor", () => {
	test("the space's file is the answer, trimmed", () => {
		const proj = project("rules");
		const spaces = fixture("rules", [{ slug: "demo", project: proj, rules: "\n# demo rules\n\n" }]);
		assert.equal(rulesFor(proj, spaces), "# demo rules");
	});

	test("a space with no file, and a folder with no space, both answer nothing", () => {
		const proj = project("missing");
		const spaces = fixture("missing", [{ slug: "demo", project: proj }]);
		assert.equal(rulesFor(proj, spaces), "");
		assert.equal(rulesFor(tmp("outside"), spaces), "");
	});
});

describe("the handler", () => {
	test("the prompt keeps what came in and gains the rules", async () => {
		const proj = project("handler");
		const spaces = fixture("handler", [
			{ slug: "demo", project: proj, rules: "## This space is demo\n" },
		]);
		// The handler asks the checkout for its own spaces, so the fixture root becomes the checkout.
		process.env.PI_BOSS_ROOT = resolve(spaces, "..", "..");
		process.env.PI_HOME = "";
		process.env.PI_MASTER_ROOT = "";
		// The handler reads process.cwd(), so the test moves to the project for the call and back.
		mkdirSync(join(proj, "nested"), { recursive: true });
		process.chdir(join(proj, "nested"));
		const { pi, emit } = createFakePi();
		spaceRules(pi);
		const out = await emit("before_agent_start", { systemPrompt: "BASE" });
		process.chdir(cwd0);
		delete process.env.PI_BOSS_ROOT;
		assert.equal(out.length, 1);
		assert.equal(out[0].systemPrompt, "BASE\n\n## This space is demo");
		assert.ok(out[0].systemPrompt.startsWith("BASE"));
	});

	test("a session in no space changes nothing at all", async () => {
		fixture("outside", [{ slug: "demo", project: project("outside") }]);
		process.chdir(cwd0);
		const { pi, emit } = createFakePi();
		spaceRules(pi);
		const out = await emit("before_agent_start", { systemPrompt: "BASE" });
		assert.equal(out.length, 1);
		assert.equal(out[0], undefined);
	});

	test("the checkout's own spaces directory is this checkout's state/spaces", () => {
		const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
		// The extension sits two levels below the checkout root; the test file three.
		process.env.PI_BOSS_ROOT = "";
		process.env.PI_MASTER_ROOT = "";
		process.env.PI_HOME = "";
		assert.equal(spacesDir(), join(root, "state", "spaces"));
	});
});
