/**
 * Covers agent/extensions/context-retrieval.ts: opt-in registration, strict
 * active project/session scoping over the existing bin/memory-search and
 * bin/project-symbol-index FTS5 indexes, bounded citation-only output, secret
 * and cross-scope filtering, stale/missing/corrupt index handling, no shell
 * interpolation and cancellation.
 *
 * Integration cases build synthetic temp fixtures outside the repository and
 * run the real CLIs there; pure cases drive `retrieve` with a fake runner.
 * No test touches ~/.pi sessions/settings/memory, live caches or the network.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";

const mod = await import("../context-retrieval.ts");
const contextRetrieval = mod.default;
const {
	DEFAULT_LIMIT,
	ENABLE_ENV,
	MAX_LIMIT,
	MAX_OUTPUT_CHARS,
	MAX_QUERY_CHARS,
	TOOL_NAME,
	buildMemoryArgs,
	buildProjectArgs,
	clip,
	pickBinRoot,
	containsSecret,
	isEnabled,
	isSecretFilename,
	redactSecrets,
	retrieve,
	safeRelativePath,
	sanitizeMessage,
	scopeForProject,
	scopeForSession,
} = mod;

/**
 * Resolve the checkout by walking up to the directory holding both CLIs, so
 * the suite also runs from stryker's sandbox under `agent/.stryker-tmp`.
 */
function findRoot(startDir: string): string {
	let dir = startDir;
	for (let depth = 0; depth < 8; depth += 1) {
		if (
			existsSync(join(dir, "bin", "memory-search")) &&
			existsSync(join(dir, "bin", "project-symbol-index"))
		) {
			return dir;
		}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	throw new Error(`harness bin/ not found above ${startDir}`);
}
const ROOT = findRoot(dirname(fileURLToPath(import.meta.url)));
const PROJECT_BIN = join(ROOT, "bin", "project-symbol-index");
const MEMORY_BIN = join(ROOT, "bin", "memory-search");

const FAKE_KEY = "sk-" + "a".repeat(24);
const FAKE_TOKEN = "ghp_" + "b".repeat(24);
const FAKE_AWS = "AKIA" + "ABCDEFGHIJKLMNOP";

function write(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text, "utf8");
}

function baseEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
	return {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: home,
		LANG: "C.UTF-8",
		PYTHONDONTWRITEBYTECODE: "1",
		...extra,
	};
}

interface Fixture {
	tmp: string;
	home: string;
	project: string;
	otherProject: string;
	memory: string;
	cacheProject: string;
	cacheMemory: string;
	sessionA: string;
	sessionB: string;
	env: NodeJS.ProcessEnv;
	cleanup: () => void;
}

function makeFixture(): Fixture {
	const tmp = realpathSync(mkdtempSync(join(tmpdir(), "context-retrieval-test-")));
	const home = join(tmp, "home");
	const project = join(tmp, "project");
	const otherProject = join(tmp, "other-project");
	const memory = join(tmp, "memory");
	const cacheProject = join(tmp, "cache-project");
	const cacheMemory = join(tmp, "cache-memory");
	for (const dir of [home, project, otherProject, memory, cacheProject, cacheMemory]) {
		mkdirSync(dir, { recursive: true });
	}
	write(
		join(project, "src", "parse.ts"),
		[
			"export function parseChunk(text: string): string[] {",
			"  // unique-body-marker-project",
			"  return text.split('\\n');",
			"}",
			"",
			"export class RetryBudget {",
			"  delay(): number {",
			"    return 250;",
			"  }",
			"}",
			"",
		].join("\n"),
	);
	write(
		join(project, "docs", "guide.md"),
		"# Retry Budget Guide\n\nunique-body-marker-guide\n\nRetry budget details.\n",
	);
	write(
		join(otherProject, "src", "other.ts"),
		"export function otherOnlySymbol(): number {\n  // unique-body-marker-other\n  return 7;\n}\n",
	);
	write(
		join(memory, "session-active-a", "retry-budget.md"),
		[
			"---",
			"id: retry-budget",
			"title: Retry budget decision",
			"summary: Retry budget is 250ms",
			"updated: 2026-12-01",
			"---",
			"",
			"The retry budget decision is 250ms.",
			"unique-body-marker-memory-a",
			"",
		].join("\n"),
	);
	write(
		join(memory, "session-other-b", "other-session.md"),
		[
			"---",
			"id: other-session",
			"title: Retry budget from another session",
			"summary: Other session retry budget",
			"updated: 2026-12-01",
			"---",
			"",
			"cross-session-marker-b retry budget 999ms",
			"",
		].join("\n"),
	);
	write(
		join(memory, "session-active-a", "leaky.md"),
		[
			"---",
			"id: leaky",
			"title: Leaky secret topic",
			"summary: leakytoken credentials",
			"updated: 2026-12-01",
			"---",
			"",
			`leakytoken ${FAKE_KEY} ${FAKE_TOKEN}`,
			"",
		].join("\n"),
	);
	const env = baseEnv(home, {
		PI_PROJECT_SYMBOL_INDEX_CACHE: cacheProject,
		PI_MEMORY_SEARCH_CACHE: cacheMemory,
	});
	return {
		tmp,
		home,
		project,
		otherProject,
		memory,
		cacheProject,
		cacheMemory,
		sessionA: "session-active-a",
		sessionB: "session-other-b",
		env,
		cleanup: () => rmSync(tmp, { recursive: true, force: true }),
	};
}

function runBin(bin: string, args: string[], env: NodeJS.ProcessEnv) {
	const result = spawnSync(bin, args, { env, encoding: "utf8" });
	assert.equal(
		result.status,
		0,
		`${bin} ${args.join(" ")} failed: ${result.status} ${result.stderr}`,
	);
	return result;
}

function buildProjectIndex(fx: Fixture, projectDir = fx.project, scope?: string): void {
	runBin(
		PROJECT_BIN,
		[
			"index",
			"--scope",
			scope ?? scopeForProject(projectDir),
			"--project",
			projectDir,
			"--json",
		],
		fx.env,
	);
}

function buildMemoryIndex(fx: Fixture): void {
	runBin(
		MEMORY_BIN,
		[
			"index",
			"--scope",
			scopeForSession(fx.sessionA),
			"--memory",
			fx.memory,
			"--json",
		],
		fx.env,
	);
}

type RunnerCall = { file: string; args: string[]; options: any };
type Handler = (call: RunnerCall) => any;

function fakeRunner(handler: Handler): { run: any; calls: RunnerCall[] } {
	const calls: RunnerCall[] = [];
	const run = async (file: string, args: string[], options: any) => {
		const call = { file, args, options };
		calls.push(call);
		return handler(call);
	};
	return { run, calls };
}

function ok(stdout: unknown, stderr = "") {
	return {
		stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout),
		stderr,
		code: 0,
		aborted: false,
	};
}

function fail(code: number | null, stderr: string, extra: Record<string, any> = {}) {
	return { stdout: "", stderr, code, aborted: false, ...extra };
}

async function withEnv<T>(
	overrides: Record<string, string | undefined>,
	fn: () => T | Promise<T>,
): Promise<T> {
	const saved = new Map<string, string | undefined>();
	for (const key of Object.keys(overrides)) saved.set(key, process.env[key]);
	for (const [key, value] of Object.entries(overrides)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return await fn();
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

describe("opt-in registration and no auto-load", () => {
	test("only the literal 1 enables the tool", () => {
		assert.equal(isEnabled({}), false);
		assert.equal(isEnabled({ [ENABLE_ENV]: "0" }), false);
		assert.equal(isEnabled({ [ENABLE_ENV]: "true" }), false);
		assert.equal(isEnabled({ [ENABLE_ENV]: "1" }), true);
	});

	test("env flag absent registers nothing and installs no event hooks", async () => {
		await withEnv({ [ENABLE_ENV]: undefined }, () => {
			const tools = new Map<string, any>();
			const fake = createFakePi({ registerTool: (def: any) => tools.set(def.name, def) });
			contextRetrieval(fake.pi);
			assert.equal(tools.size, 0);
			assert.equal(fake.handlers.size, 0);
		});
	});

	test("enabled registers one bounded tool and no context/turn hook", async () => {
		await withEnv({ [ENABLE_ENV]: "1" }, () => {
			const tools = new Map<string, any>();
			const fake = createFakePi({ registerTool: (def: any) => tools.set(def.name, def) });
			contextRetrieval(fake.pi);
			assert.equal(tools.size, 1);
			assert.ok(tools.has("context_retrieval"), "public tool name is literal");
			assert.equal(TOOL_NAME, "context_retrieval");
			const tool = tools.get(TOOL_NAME);
			assert.ok(tool, "tool registered under its public name");
			assert.equal(tool.name, TOOL_NAME);
			assert.equal(tool.parameters.required.includes("query"), true);
			assert.deepEqual(tool.parameters.properties.source.enum, ["memory", "project", "both"]);
			assert.equal(tool.parameters.properties.limit.maximum, MAX_LIMIT);
			assert.ok(typeof tool.promptSnippet === "string" && tool.promptSnippet.length > 0);
			assert.equal(fake.handlers.size, 0, "no event handler may auto-load results");
		});
	});
});

describe("scope derivation and argv safety", () => {
	test("pickBinRoot chooses the first candidate with both CLIs and falls back to the first", () => {
		const tmp = realpathSync(mkdtempSync(join(tmpdir(), "context-retrieval-bin-")));
		try {
			const withBoth = join(tmp, "both");
			const onlyOne = join(tmp, "only-one");
			const onlyProject = join(tmp, "only-project");
			const empty = join(tmp, "empty");
			write(join(withBoth, "bin", "memory-search"), "x");
			write(join(withBoth, "bin", "project-symbol-index"), "x");
			write(join(onlyOne, "bin", "memory-search"), "x");
			write(join(onlyProject, "bin", "project-symbol-index"), "x");
			mkdirSync(empty, { recursive: true });
			assert.equal(pickBinRoot([empty, onlyOne, withBoth]), withBoth);
			assert.equal(pickBinRoot([empty, onlyOne]), empty, "both CLIs are required");
			assert.equal(pickBinRoot([onlyProject, withBoth]), withBoth, "only project-symbol-index is not enough");
			assert.equal(pickBinRoot([onlyProject]), onlyProject, "fallback is the first candidate");
			assert.equal(pickBinRoot([withBoth]), withBoth);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	test("project and session scopes are deterministic, collision-safe and valid CLI scopes", () => {
		const scopePattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;
		const projectScope = scopeForProject("/tmp/project-a");
		assert.equal(projectScope, scopeForProject("/tmp/project-a"));
		assert.match(projectScope, scopePattern);
		assert.notEqual(projectScope, scopeForProject("/tmp/project-b"));
		const sessionScope = scopeForSession("session-a");
		assert.equal(sessionScope, scopeForSession("session-a"));
		assert.match(sessionScope, scopePattern);
		assert.notEqual(sessionScope, scopeForSession("session-b"));
		assert.notEqual(projectScope, sessionScope);
	});

	test("argv arrays pin scope, active project/session, never index and never ask for snippets", () => {
		const tricky = 'x; touch /tmp/pwned # $(id) `whoami`';
		const projectArgs = buildProjectArgs(tricky, 5, "/tmp/project", "proj-abc");
		const memoryArgs = buildMemoryArgs(tricky, 3, "session-1", "sess-abc");
		assert.deepEqual(projectArgs, [
			"query",
			"--scope",
			"proj-abc",
			"--query",
			tricky,
			"--limit",
			"5",
			"--project",
			"/tmp/project",
			"--json",
		]);
		assert.deepEqual(memoryArgs, [
			"query",
			"--scope",
			"sess-abc",
			"--query",
			tricky,
			"--limit",
			"3",
			"--session",
			"session-1",
			"--json",
		]);
		for (const args of [projectArgs, memoryArgs]) {
			assert.equal(args[0], "query");
			assert.equal(args.includes("index"), false);
			assert.equal(args.includes("--snippet"), false);
			assert.equal(args.filter((arg) => arg === tricky).length, 1);
		}
		assert.ok(buildProjectArgs("q", 1, "/p").includes(scopeForProject("/p")));
		assert.ok(buildMemoryArgs("q", 1, "s").includes(scopeForSession("s")));
	});
});

describe("secret and message sanitizing", () => {
	test("credential patterns are detected and redacted without echoing values", () => {
		const secretValues = [
			FAKE_KEY,
			FAKE_TOKEN,
			FAKE_AWS,
			"-----BEGIN RSA " + "PRIVATE KEY-----",
			"sk-" + "a".repeat(16),
			"pk-" + "a".repeat(16),
			"rk-" + "a".repeat(16),
			"ghp_" + "b".repeat(20),
			"gho_" + "b".repeat(20),
			"ghu_" + "b".repeat(20),
			"ghs_" + "b".repeat(20),
			"ghr_" + "b".repeat(20),
			"AKIA" + "ABCDEFGHIJKLMNOP",
			"api_key: " + "a".repeat(16),
			"api_key : " + "a".repeat(16),
			"api_key:" + "a".repeat(16),
			"apikey=" + "b".repeat(16),
			"API-KEY = '" + "c".repeat(16) + "'",
			"secret=" + "d".repeat(16),
			"token: " + "e".repeat(16),
			"password = " + "f".repeat(16),
			"passwd:" + "g".repeat(16),
			"credential: " + "h".repeat(16),
		];
		for (const value of secretValues) {
			assert.equal(containsSecret(value), true, value);
		}
		const benignValues = [
			"ordinary project title",
			"sk-" + "a".repeat(15),
			"ghp_" + "b".repeat(19),
			"AKIA" + "ABCDEFGHIJKLMNO",
			"api_key: short",
			"notapi_key: " + "a".repeat(16),
		];
		for (const value of benignValues) {
			assert.equal(containsSecret(value), false, value);
		}
		const redacted = redactSecrets(`prefix ${FAKE_KEY} and ${FAKE_TOKEN} suffix`);
		assert.equal(redacted.includes(FAKE_KEY), false);
		assert.equal(redacted.includes(FAKE_TOKEN), false);
		assert.ok(redacted.includes("[redacted]"));
		const twice = redactSecrets(`${FAKE_KEY} middle ${FAKE_KEY}`);
		assert.equal(twice.includes(FAKE_KEY), false);
		assert.equal(twice.split("[redacted]").length - 1, 2, "every occurrence is redacted");
	});

	test("secret-looking file names are matched by anchor and every alternative", () => {
		for (const name of [
			".env",
			".env.local",
			"credentials-2026.md",
			"secret.md",
			"secrets.md",
			"auth.json",
			".npmrc",
			".netrc",
			"id_rsa",
			"id_rsa.pub",
			"id_ed25519",
			"id_ed25519.pub",
			"private.pem",
			"private.key",
			"store.p12",
			"store.pfx",
			"store.keystore",
		]) {
			assert.equal(isSecretFilename(name), true, name);
		}
		for (const name of [
			"readme.md",
			"src/a.ts",
			"my-credentials-file.md",
			"credentialz.md",
			"foo.pem.txt",
			"env.md",
		]) {
			assert.equal(isSecretFilename(name), false, name);
		}
	});

	test("relative hit paths reject empties, traversal, absolute, home and drive paths", () => {
		for (const good of ["src/a.ts", "a.ts", "memory/sess/topic.md", "a/b/c.py"]) {
			assert.equal(safeRelativePath(good), true, good);
		}
		for (const bad of [
			"",
			"a".repeat(301),
			"a\0b",
			"../escape.md",
			"a/../../b",
			"a\\..\\b",
			"/etc/passwd",
			"~/secret",
			"C:\\Windows\\x",
			"D:/x",
		]) {
			assert.equal(safeRelativePath(bad), false, bad);
		}
	});

	test("messages redact secrets, absolute paths and control characters, and clip safely", () => {
		const cleaned = sanitizeMessage(
			`boom\n\tat /home/someone/other-project\nkey ${FAKE_KEY} ${FAKE_AWS}`,
		);
		assert.equal(cleaned.includes("/home/someone"), false);
		assert.equal(cleaned.includes(FAKE_KEY), false);
		assert.equal(cleaned.includes(FAKE_AWS), false);
		assert.ok(cleaned.includes("<path>"));
		assert.ok(cleaned.includes("[redacted]"));
		assert.equal(cleaned.includes("\n"), false);
		assert.ok(sanitizeMessage("x".repeat(500)).length <= 320);
		assert.ok(sanitizeMessage("x".repeat(500)).endsWith("..."));
		assert.equal(sanitizeMessage("x".repeat(320)), "x".repeat(320), "exact bound kept");
		assert.equal(sanitizeMessage("a\nb"), "a b", "control characters become spaces");
		assert.equal(clip("abcdef", 3), "abc");
		assert.equal(clip("abcdef", 6), "abcdef", "exact length kept");
		assert.equal(clip("abcdef", 10), "abcdef");
		assert.equal(clip("abcdef", 0), "");
		assert.equal(clip("abcdef", -1), "");
		const emoji = "a\u{1f600}b";
		assert.equal(clip(emoji, 2).length, 1, "never splits a surrogate pair");
		assert.equal(clip("\ue000b", 1), "\ue000", "a BMP char above the high-surrogate range is kept");
		assert.equal(clip("\ud800b", 1), "", "a lone high surrogate at the cut is dropped");
		assert.equal(clip("\udbffb", 1), "", "the highest high surrogate is still a high surrogate");
	});
});

describe("validation and limits through retrieve with a fake runner", () => {
	test("empty, overlong, NUL and unknown-source requests never spawn a child", async () => {
		const { run, calls } = fakeRunner(() => ok({ scope: "x", hits: [] }));
		for (const options of [
			{ query: "   " },
			{ query: "q", source: "elsewhere" },
			{ query: "x".repeat(MAX_QUERY_CHARS + 1) },
			{ query: "a\0b" },
		]) {
			const result = await retrieve({ ...options, cwd: "/tmp", sessionId: "s", run });
			assert.equal(result.isError, true);
		}
		assert.equal(calls.length, 0);
	});

	test("limit is clamped and query metacharacters stay one argv element", async () => {
		const cases: { input: unknown; expected: string }[] = [
			{ input: undefined, expected: String(DEFAULT_LIMIT) },
			{ input: 999, expected: String(MAX_LIMIT) },
			{ input: 0, expected: "1" },
			{ input: Number.NaN, expected: String(DEFAULT_LIMIT) },
			{ input: 3, expected: "3" },
		];
		for (const entry of cases) {
			const scope = scopeForSession("s1");
			const { run, calls } = fakeRunner(() => ok({ scope, query: "q", hits: [] }));
			const query = 'retry; rm -rf / && echo "x"';
			const env = { PATH: "/usr/bin:/bin" };
			const result = await retrieve({
				query,
				source: "memory",
				limit: entry.input,
				sessionId: "s1",
				run,
				env,
			});
			assert.equal(result.isError, false);
			assert.equal(calls.length, 1);
			assert.equal(calls[0].file, MEMORY_BIN);
			assert.equal(calls[0].options.env, env);
			assert.equal(calls[0].options.signal, undefined);
			const args = calls[0].args;
			assert.equal(args[args.indexOf("--query") + 1], query);
			assert.equal(args[args.indexOf("--limit") + 1], entry.expected);
			assert.equal(args.includes("--snippet"), false);
		}
	});

	test("memory source without a session id and project source without a cwd fail without spawning", async () => {
		const { run, calls } = fakeRunner(() => fail(0, ""));
		const memory = await retrieve({ query: "q", source: "memory", run, env: {} });
		assert.equal(memory.isError, true);
		assert.ok(memory.content.includes("no active session id"));
		const project = await retrieve({
			query: "q",
			source: "project",
			cwd: "/definitely/not/a/directory",
			run,
			env: {},
		});
		assert.equal(project.isError, true);
		assert.ok(project.content.includes("active project directory is not readable"));
		for (const badCwd of [undefined, null, 42, "   "]) {
			const bad = await retrieve({ query: "q", source: "project", cwd: badCwd, run, env: {} });
			assert.equal(bad.isError, true, String(badCwd));
			assert.ok(bad.content.includes("active project directory is not readable"));
		}
		assert.equal(calls.length, 0);
	});

	test("a cwd padded with whitespace is trimmed before resolving the project", async () => {
		const tmp = realpathSync(mkdtempSync(join(tmpdir(), "context-retrieval-cwd-")));
		write(join(tmp, "a.ts"), "export function a() {}\n");
		try {
			const { run } = fakeRunner(() =>
				ok({
					scope: scopeForProject(tmp),
					project: tmp,
					hits: [{ citation: "a.ts:1", path: "a.ts", line: 1, kind: "function", name: "a", score: 1 }],
				}),
			);
			const result = await retrieve({
				query: "a",
				source: "project",
				cwd: `  ${tmp}  `,
				run,
				env: {},
			});
			assert.equal(result.isError, false);
			assert.equal(result.details.hits.length, 1);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});
});

describe("response validation, filtering and error mapping with a fake runner", () => {
	const projectFile = () => {
		const tmp = realpathSync(mkdtempSync(join(tmpdir(), "context-retrieval-proj-")));
		write(join(tmp, "src", "a.ts"), "export function a() { return 1; }\n");
		return { tmp, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
	};

	test("scope and project mismatches in CLI JSON are refused without exposing hits", async () => {
		const fixture = projectFile();
		try {
			const realProject = fixture.tmp;
			const scope = scopeForProject(realProject);
			const wrongScope = scopeForSession("other");
			const responses = [
				{
					scope: wrongScope,
					project: realProject,
					hits: [{ citation: "src/a.ts:1", path: "src/a.ts", line: 1, kind: "function", name: "a", score: 1 }],
				},
				{
					scope,
					project: "/some/other/project",
					hits: [{ citation: "src/a.ts:1", path: "src/a.ts", line: 1, kind: "function", name: "a", score: 1 }],
				},
			];
			for (const payload of responses) {
				const { run } = fakeRunner(() => ok(payload));
				const result = await retrieve({
					query: "a",
					source: "project",
					cwd: realProject,
					run,
					env: {},
				});
				assert.equal(result.isError, true);
				assert.equal(result.details.hits.length, 0);
				assert.ok(result.content.includes("does not match the active project"));
			}
		} finally {
			fixture.cleanup();
		}
	});

	test("invalid JSON and unexpected payloads become warnings, never hits", async () => {
		const scope = scopeForSession("s1");
		for (const payload of ["not json", JSON.stringify(null), JSON.stringify({ scope, hits: "nope" })]) {
			const { run } = fakeRunner(() => ok(payload));
			const result = await retrieve({
				query: "q",
				source: "memory",
				sessionId: "s1",
				run,
				env: {},
			});
			assert.equal(result.isError, true);
			assert.equal(result.details.hits.length, 0);
			assert.equal(result.details.warnings.length, 1);
			assert.ok(result.details.warnings[0].includes("memory"));
		}
	});

	test("nonzero exits and timeouts are mapped and sanitized", async () => {
		const scope = scopeForSession("s1");
		const { run } = fakeRunner(() =>
			fail(4, `no index for scope '${scope}' at /home/x/cache/index.sqlite key ${FAKE_KEY}`),
		);
		const missing = await retrieve({ query: "q", source: "memory", sessionId: "s1", run, env: {} });
		assert.equal(missing.isError, true);
		assert.ok(missing.content.includes("exit 4"));
		assert.ok(missing.content.includes("<path>"));
		assert.equal(missing.content.includes("/home/x"), false);
		assert.equal(missing.content.includes(FAKE_KEY), false);

		const timeout = fakeRunner(() => fail(null, "", { timedOut: true }));
		const timed = await retrieve({
			query: "q",
			source: "memory",
			sessionId: "s1",
			run: timeout.run,
			env: {},
		});
		assert.ok(timed.content.includes("query timed out"));
	});

	test("secret-bearing hits and foreign-session hits are dropped and counted", async () => {
		const scope = scopeForSession("s1");
		const hits = [
			{
				session: "s1",
				citation: "memory:s1/ok.md:1",
				path: "s1/ok.md",
				line_start: 1,
				line_end: 1,
				title: "safe title",
				score: -1,
			},
			{
				session: "s1",
				citation: "memory:s1/leak.md:1",
				path: "s1/leak.md",
				line_start: 1,
				line_end: 1,
				title: `key ${FAKE_KEY}`,
				score: -2,
			},
			{
				session: "s1",
				citation: "memory:s1/secrets.md:1",
				path: "s1/secrets.md",
				line_start: 1,
				line_end: 1,
				title: "secret filename",
				score: -3,
			},
			{
				session: "other",
				citation: "memory:other/x.md:1",
				path: "other/x.md",
				line_start: 1,
				line_end: 1,
				title: "foreign session",
				score: -4,
			},
			{
				session: "s1",
				citation: "memory:s1/../escape.md:1",
				path: "../escape.md",
				line_start: 1,
				line_end: 1,
				title: "traversal",
				score: -5,
			},
		];
		const { run } = fakeRunner(() => ok({ scope, query: "q", hits }));
		const result = await retrieve({ query: "q", source: "memory", sessionId: "s1", run, env: {} });
		assert.equal(result.isError, false);
		assert.equal(result.details.hits.length, 1);
		assert.equal(result.details.hits[0].title, "safe title");
		assert.equal(result.details.filtered.secret, 2);
		assert.equal(result.details.filtered.foreign, 1);
		assert.equal(result.details.filtered.invalid, 1);
		const serialized = JSON.stringify(result);
		assert.equal(serialized.includes(FAKE_KEY), false);
		assert.equal(serialized.includes("other/x.md"), false);
		assert.equal(serialized.includes("escape.md"), false);
	});

	test("project hits with traversal, missing files or escaping symlinks are dropped", async () => {
		const fixture = projectFile();
		const outside = realpathSync(mkdtempSync(join(tmpdir(), "context-retrieval-out-")));
		try {
			const realProject = fixture.tmp;
			write(join(outside, "out.ts"), "export function out() {}\n");
			symlinkSync(join(outside, "out.ts"), join(realProject, "src", "link.ts"));
			const sibling = `${realProject}-sibling`;
			mkdirSync(sibling, { recursive: true });
			write(join(sibling, "evil.ts"), "export function evil() {}\n");
			symlinkSync(join(sibling, "evil.ts"), join(realProject, "src", "sibling.ts"));
			const { run } = fakeRunner(() =>
				ok({
					scope: scopeForProject(realProject),
					project: realProject,
					hits: [
						{ citation: "src/a.ts:1", path: "src/a.ts", line: 1, kind: "function", name: "a", score: 1 },
						{ citation: "../outside.ts:1", path: "../outside.ts", line: 1, kind: "function", name: "x", score: 2 },
						{ citation: "/etc/passwd:1", path: "/etc/passwd", line: 1, kind: "function", name: "y", score: 3 },
						{ citation: "src/deleted.ts:1", path: "src/deleted.ts", line: 1, kind: "function", name: "z", score: 4 },
						{ citation: "src/link.ts:1", path: "src/link.ts", line: 1, kind: "function", name: "l", score: 5 },
						{ citation: "src/sibling.ts:1", path: "src/sibling.ts", line: 1, kind: "function", name: "s", score: 6 },
					],
				}),
			);
			const result = await retrieve({
				query: "a",
				source: "project",
				cwd: realProject,
				run,
				env: {},
			});
			assert.equal(result.details.hits.length, 1);
			assert.equal(result.details.hits[0].path, "src/a.ts");
			assert.ok(result.details.filtered.invalid >= 2);
			assert.equal(result.details.filtered.stale, 3);
		} finally {
			rmSync(`${fixture.tmp}-sibling`, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
			fixture.cleanup();
		}
	});

	test("one failed source keeps the other source's hits and marks only the failure", async () => {
		const scope = scopeForSession("s1");
		const { run } = fakeRunner(() => fail(4, "no index for scope"));
		const failed = await retrieve({
			query: "q",
			source: "memory",
			sessionId: "s1",
			run,
			env: {},
		});
		assert.equal(failed.isError, true);
		assert.equal(failed.details.hits.length, 0);

		const projectTmp = realpathSync(mkdtempSync(join(tmpdir(), "context-retrieval-both-")));
		write(join(projectTmp, "a.ts"), "export function a() {}\n");
		try {
			const both = await retrieve({
				query: "a",
				source: "both",
				cwd: projectTmp,
				sessionId: "s1",
				env: {},
				run: async (file: string) => {
					if (file === MEMORY_BIN) return fail(4, "no index for scope");
					return ok({
						scope: scopeForProject(projectTmp),
						project: projectTmp,
						hits: [{ citation: "a.ts:1", path: "a.ts", line: 1, kind: "function", name: "a", score: 1 }],
					});
				},
			});
			assert.equal(both.isError, false);
			assert.equal(both.details.counts.project, 1);
			assert.equal(both.details.counts.memory, 0);
			assert.equal(both.details.warnings.length, 1);
			assert.ok(both.content.includes("a.ts:1"));
		} finally {
			rmSync(projectTmp, { recursive: true, force: true });
		}
	});
});

describe("deterministic bounded rendering", () => {
	test("repeated calls render the same bytes; many hits are capped and marked", async () => {
		const scope = scopeForSession("s1");
		const longPath = `s1/${"p".repeat(180)}.md`;
		const hits = Array.from({ length: 40 }, (_, i) => ({
			session: "s1",
			citation: `memory:${longPath}:${i + 1}`,
			path: longPath,
			line_start: i + 1,
			line_end: i + 1,
			title: `title-${i}-${"t".repeat(70)}`,
			score: -(i + 1),
		}));
		const { run } = fakeRunner(() => ok({ scope, query: "q", hits }));
		const options = {
			query: "q",
			source: "memory" as const,
			sessionId: "s1",
			limit: MAX_LIMIT,
			run,
			env: {},
		};
		const first = await retrieve(options);
		const second = await retrieve(options);
		assert.equal(first.content, second.content);
		assert.deepEqual(first.details, second.details);
		assert.equal(first.details.hits.length, MAX_LIMIT);
		assert.ok(first.content.length <= MAX_OUTPUT_CHARS, `got ${first.content.length}`);
		assert.equal(first.details.truncated, true);
		assert.ok(first.content.includes("truncated"));
		assert.ok(first.content.indexOf("1.") < first.content.indexOf("2."));
	});
});

describe("cancellation", () => {
	test("an already-aborted signal returns cancelled and spawns nothing", async () => {
		const controller = new AbortController();
		controller.abort();
		const { run, calls } = fakeRunner(() => ok({ scope: scopeForSession("s1"), hits: [] }));
		const result = await retrieve({
			query: "q",
			source: "memory",
			sessionId: "s1",
			signal: controller.signal,
			run,
			env: {},
		});
		assert.equal(calls.length, 0);
		assert.equal(result.isError, false);
		assert.equal(result.details.cancelled, true);
		assert.ok(result.content.includes("cancelled"));
		assert.equal(result.details.hits.length, 0);
	});

	test("aborting during a query returns cancelled and discards partial hits", async () => {
		const controller = new AbortController();
		const scope = scopeForSession("s1");
		const run = (_file: string, _args: string[], options: any) =>
			new Promise((resolve) => {
				options.signal.addEventListener("abort", () => {
					resolve({ stdout: "", stderr: "", code: null, aborted: true });
				});
				setTimeout(() => {
					resolve(
						ok({
							scope,
							hits: [
								{
									session: "s1",
									citation: "memory:s1/a.md:1",
									path: "s1/a.md",
									line_start: 1,
									line_end: 1,
									title: "late",
									score: 1,
								},
							],
						}),
					);
				}, 50);
			});
		const pending = retrieve({
			query: "q",
			source: "memory",
			sessionId: "s1",
			signal: controller.signal,
			run,
			env: {},
		});
		controller.abort();
		const result = await pending;
		assert.equal(result.details.cancelled, true);
		assert.equal(result.details.hits.length, 0);
		assert.ok(result.content.includes("cancelled"));
	});
});

describe("real CLIs on synthetic indexes", () => {
	test("both sources return scoped citations, never bodies, secrets or another session/project", async () => {
		const fx = makeFixture();
		try {
			buildProjectIndex(fx);
			buildMemoryIndex(fx);
			const first = await retrieve({
				query: "retry budget",
				source: "both",
				limit: 5,
				cwd: fx.project,
				sessionId: fx.sessionA,
				env: fx.env,
			});
			assert.equal(first.isError, false, first.content);
			assert.ok(first.details.counts.project >= 1, first.content);
			assert.ok(first.details.counts.memory >= 1, first.content);
			assert.ok(first.content.includes("docs/guide.md:"), first.content);
			assert.ok(first.content.includes("memory:session-active-a/retry-budget.md:"), first.content);
			for (const marker of [
				"unique-body-marker-project",
				"unique-body-marker-guide",
				"unique-body-marker-memory-a",
				"cross-session-marker-b",
			]) {
				assert.equal(first.content.includes(marker), false, marker);
				assert.equal(JSON.stringify(first.details).includes(marker), false, marker);
			}
			assert.equal(first.content.includes("session-other-b"), false);
			assert.equal(first.content.includes("cross-session"), false);
			assert.equal(first.content.includes(fx.project), false, "no absolute project path in content");
			const second = await retrieve({
				query: "retry budget",
				source: "both",
				limit: 5,
				cwd: fx.project,
				sessionId: fx.sessionA,
				env: fx.env,
			});
			assert.equal(first.content, second.content, "deterministic output");
			assert.deepEqual(first.details, second.details);

			const foreign = await retrieve({
				query: "otherOnlySymbol",
				source: "project",
				cwd: fx.project,
				sessionId: fx.sessionA,
				env: fx.env,
			});
			assert.equal(foreign.isError, false);
			assert.equal(foreign.details.hits.length, 0);
			assert.equal(foreign.content.includes("other.ts"), false);

			const leak = await retrieve({
				query: "leakytoken",
				source: "memory",
				cwd: fx.project,
				sessionId: fx.sessionA,
				env: fx.env,
			});
			assert.equal(leak.isError, false);
			assert.equal(leak.details.hits.length, 0);
			assert.equal(JSON.stringify(leak).includes(FAKE_KEY), false);
			assert.equal(JSON.stringify(leak).includes(FAKE_TOKEN), false);

			const pwned = join(fx.tmp, "pwned");
			const injected = await retrieve({
				query: `retry; touch ${pwned} #`,
				source: "memory",
				cwd: fx.project,
				sessionId: fx.sessionA,
				env: fx.env,
			});
			assert.equal(injected.isError, false);
			assert.equal(existsSync(pwned), false);
		} finally {
			fx.cleanup();
		}
	});

	test("missing indexes fail visibly with the scoped build command", async () => {
		const fx = makeFixture();
		try {
			const project = await retrieve({
				query: "retry",
				source: "project",
				cwd: fx.project,
				sessionId: fx.sessionA,
				env: fx.env,
			});
			assert.equal(project.isError, true);
			assert.ok(project.content.includes("exit 4"), project.content);
			assert.ok(project.content.includes("project-symbol-index index --scope"));
			assert.ok(project.content.includes(scopeForProject(fx.project)));

			const memory = await retrieve({
				query: "retry",
				source: "memory",
				cwd: fx.project,
				sessionId: fx.sessionA,
				env: fx.env,
			});
			assert.equal(memory.isError, true);
			assert.ok(memory.content.includes("exit 4"), memory.content);
			assert.ok(memory.content.includes("memory-search index --scope"));
			assert.ok(memory.content.includes(scopeForSession(fx.sessionA)));
		} finally {
			fx.cleanup();
		}
	});

	test("a deleted indexed file is dropped as stale and an index for another project is refused", async () => {
		const fx = makeFixture();
		try {
			buildProjectIndex(fx);
			const before = await retrieve({
				query: "parseChunk",
				source: "project",
				cwd: fx.project,
				sessionId: fx.sessionA,
				env: fx.env,
			});
			assert.equal(before.isError, false);
			assert.ok(before.details.hits.some((hit: any) => hit.path === "src/parse.ts"));
			unlinkSync(join(fx.project, "src", "parse.ts"));
			const after = await retrieve({
				query: "parseChunk",
				source: "project",
				cwd: fx.project,
				sessionId: fx.sessionA,
				env: fx.env,
			});
			assert.equal(after.isError, false);
			assert.equal(after.details.hits.length, 0);
			assert.equal(after.details.filtered.stale, 1);
			assert.equal(after.content.includes("src/parse.ts"), false);
		} finally {
			fx.cleanup();
		}

		const fx2 = makeFixture();
		try {
			buildProjectIndex(fx2, fx2.otherProject, scopeForProject(fx2.project));
			const mismatched = await retrieve({
				query: "otherOnlySymbol",
				source: "project",
				cwd: fx2.project,
				sessionId: fx2.sessionA,
				env: fx2.env,
			});
			assert.equal(mismatched.isError, true);
			assert.equal(mismatched.details.hits.length, 0);
			assert.ok(mismatched.content.includes("exit 2"), mismatched.content);
			assert.equal(mismatched.content.includes(fx2.otherProject), false, "no other project path");
			assert.equal(JSON.stringify(mismatched.details).includes(fx2.otherProject), false);
		} finally {
			fx2.cleanup();
		}
	});

	test("a corrupt index database is reported, not crashed or silently empty", async () => {
		const fx = makeFixture();
		try {
			const scope = scopeForProject(fx.project);
			write(join(fx.cacheProject, scope, "index.sqlite"), "not a sqlite database\n");
			const result = await retrieve({
				query: "retry",
				source: "project",
				cwd: fx.project,
				sessionId: fx.sessionA,
				env: fx.env,
			});
			assert.equal(result.isError, true);
			assert.equal(result.details.hits.length, 0);
			assert.ok(result.content.includes("project index query failed"));
		} finally {
			fx.cleanup();
		}
	});

	test("execute wiring reads cwd and session from ctx and returns tool content + details", async () => {
		const fx = makeFixture();
		try {
			buildProjectIndex(fx);
			buildMemoryIndex(fx);
			const saved = new Map<string, string | undefined>();
			for (const key of [ENABLE_ENV, "PI_PROJECT_SYMBOL_INDEX_CACHE", "PI_MEMORY_SEARCH_CACHE", "HOME"]) {
				saved.set(key, process.env[key]);
			}
			process.env[ENABLE_ENV] = "1";
			process.env.PI_PROJECT_SYMBOL_INDEX_CACHE = fx.cacheProject;
			process.env.PI_MEMORY_SEARCH_CACHE = fx.cacheMemory;
			process.env.HOME = fx.home;
			try {
				const tools = new Map<string, any>();
				const fake = createFakePi({ registerTool: (def: any) => tools.set(def.name, def) });
				contextRetrieval(fake.pi);
				const tool = tools.get(TOOL_NAME);
				const { ctx } = createFakeCtx({
					cwd: fx.project,
					sessionManager: {
						getCwd: () => fx.project,
						getSessionId: () => fx.sessionA,
					},
				});
				const result = await tool.execute(
					"call-1",
					{ query: "retry budget", source: "both", limit: 3 },
					undefined,
					undefined,
					ctx,
				);
				assert.equal(result.isError, undefined);
				assert.equal(result.content.length, 1);
				assert.equal(result.content[0].type, "text");
				assert.ok(result.content[0].text.includes("docs/guide.md:"));
				assert.ok(result.details.hits.length >= 2);

				const cancelledController = new AbortController();
				cancelledController.abort();
				const cancelled = await tool.execute(
					"call-2",
					{ query: "retry budget", source: "both" },
					cancelledController.signal,
					undefined,
					ctx,
				);
				assert.equal(cancelled.details.cancelled, true);
				assert.equal(cancelled.details.hits.length, 0);
			} finally {
				for (const [key, value] of saved) {
					if (value === undefined) delete process.env[key];
					else process.env[key] = value;
				}
			}
		} finally {
			fx.cleanup();
		}
	});
});

describe("role-aware output cap with compaction retention on", () => {
	test("overleg caps the rendered result at 1,500 chars; off keeps MAX_OUTPUT_CHARS", async () => {
		const hits = Array.from({ length: 40 }, (_, i) => ({
			session: "s1",
			citation: `memory:s1/${"sub".repeat(40)}/file-${i}.md:${i + 1}`,
			path: `s1/${"sub".repeat(40)}/file-${i}.md`,
			line_start: i + 1,
			line_end: i + 1,
			title: `note ${i} ${"t".repeat(240)}`,
			score: 1 - i / 100,
		}));
		const scope = scopeForSession("s1");
		const { run } = fakeRunner(() => ok({ scope, hits }));
		const on = await retrieve({
			query: "note",
			limit: MAX_LIMIT,
			source: "memory",
			sessionId: "s1",
			run,
			env: { PI_CONTEXT_RETENTION: "1", PI_SPACE_ROLE: "overleg" },
		});
		assert.equal(on.isError, false);
		assert.ok(on.content.length <= 1500, `overleg output ${on.content.length}`);
		assert.equal(on.details.truncated, true);
		const off = await retrieve({ query: "note", limit: MAX_LIMIT, source: "memory", sessionId: "s1", run, env: {} });
		assert.ok(off.content.length <= MAX_OUTPUT_CHARS);
		assert.ok(off.content.length > 1500, `off output ${off.content.length}`);
		const boss = await retrieve({
			query: "note",
			limit: MAX_LIMIT,
			source: "memory",
			sessionId: "s1",
			run,
			env: { PI_CONTEXT_RETENTION: "1", PI_SPACE_ROLE: "boss" },
		});
		assert.ok(boss.content.length <= MAX_OUTPUT_CHARS);
	});

	test("an explicit maxChars request is honoured and never exceeds MAX_OUTPUT_CHARS", async () => {
		const hits = Array.from({ length: 30 }, (_, i) => ({
			session: "s1",
			citation: `memory:s1/${"seg".repeat(40)}/f-${i}.md:${i + 1}`,
			path: `s1/${"seg".repeat(40)}/f-${i}.md`,
			line_start: i + 1,
			line_end: i + 1,
			title: `note ${i} ${"t".repeat(240)}`,
			score: 1,
		}));
		const scope = scopeForSession("s1");
		const { run } = fakeRunner(() => ok({ scope, hits }));
		const tight = await retrieve({ query: "note", limit: MAX_LIMIT, source: "memory", sessionId: "s1", run, env: {}, maxChars: 900 });
		assert.ok(tight.content.length <= 900, `got ${tight.content.length}`);
		const wide = await retrieve({ query: "note", limit: MAX_LIMIT, source: "memory", sessionId: "s1", run, env: {}, maxChars: 99_999 });
		assert.ok(wide.content.length <= MAX_OUTPUT_CHARS);
	});
});

describe("compaction retention: output cap, truncation boundary and join", () => {
	const hit = (i: number) => ({
		session: "s1",
		citation: `src/some/deeper/directory/module${i}.ts:${10 + i}:4 context_retrieval memory hit`,
		path: `src/some/deeper/directory/module${i}.ts`,
		line_start: 10 + i,
		line_end: 10 + i,
		title: `hit ${i} ` + "t".repeat(80),
		score: 1,
	});
	const memRunner = (hits: any[]) => fakeRunner(() => ok({ scope: scopeForSession("s1"), query: "q", hits }));

	test("text exactly at maxChars is not truncated; one char less clips it and sets truncated", async () => {
		const first = memRunner([]);
		const base = await retrieve({ query: "q", source: "memory", sessionId: "s1", run: first.run, env: {} });
		assert.equal(base.isError, false);
		assert.equal(base.details.truncated, false);
		const exact = memRunner([]);
		const same = await retrieve({ query: "q", source: "memory", sessionId: "s1", run: exact.run, env: {}, maxChars: base.content.length });
		assert.equal(same.content, base.content);
		assert.equal(same.details.truncated, false, "length == maxChars is not over the bound");
		const tighter = memRunner([]);
		const clipped = await retrieve({ query: "q", source: "memory", sessionId: "s1", run: tighter.run, env: {}, maxChars: base.content.length - 1 });
		assert.equal(clipped.details.truncated, true);
		assert.ok(clipped.content.includes("[truncated: result exceeds the character bound; narrow the query or lower the limit]"));
	});

	test("the hit budget breaks at exactly zero remaining room and lists no hits", async () => {
		const one = memRunner([hit(1)]);
		const full = await retrieve({ query: "q", source: "memory", sessionId: "s1", run: one.run, env: {} });
		const [header, line] = full.content.split("\n");
		assert.ok(line && line.includes("module1.ts:11:4"), full.content);
		const exact = memRunner([hit(1)]);
		const r = await retrieve({ query: "q", source: "memory", sessionId: "s1", run: exact.run, env: {}, maxChars: header.length + 1 + line.length + 1 });
		assert.equal(r.content, `${header}\n[truncated: 0 of 1 hits shown; lower the limit or narrow the query]`);
		assert.equal(r.details.truncated, true);
	});

	test("the overleg role caps the output at 1500 chars", async () => {
		const hits = Array.from({ length: 8 }, (_, i) => hit(i));
		const { run } = memRunner(hits);
		const r = await retrieve({ query: "q", limit: 8, source: "memory", sessionId: "s1", run, env: { PI_SPACE_ROLE: "overleg" } });
		assert.equal(r.isError, false);
		assert.ok(r.content.length <= 1500, `content ${r.content.length}`);
		assert.ok(r.content.includes("[truncated:"), r.content.slice(-120));
		const { run: runUncapped } = memRunner(hits);
		const uncapped = await retrieve({ query: "q", limit: 8, source: "memory", sessionId: "s1", run: runUncapped, env: {} });
		assert.ok(uncapped.content.length > 1500 && uncapped.content.length < 2400, `uncapped ${uncapped.content.length}`);
	});
});
