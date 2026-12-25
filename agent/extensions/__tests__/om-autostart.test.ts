/**
 * om-autostart: `/om on` at session start — where the command exists.
 *
 * `pi-observational-memory` gates itself per session through a ledger entry and
 * defaults to off, so a new session has no memory unless someone types `/om on`.
 * This dispatches that command at session start; with `expandPromptTemplates`
 * the input pipeline runs the extension command instead of sending a user
 * message, so no agent turn starts and no tokens are spent.
 *
 * What these cases pin, and why each one is a turn that was lost:
 *   - a plain Boss session with the package in settings still gets exactly one
 *     `/om on`, or the feature is dead;
 *   - a worker (`PI_WORKER`), a learner (`PI_SELF_LEARN`) and a session whose
 *     settings file lost `packages` get none — that combination sent the literal
 *     text "/om on" into three workers' contexts after their task, and all three
 *     spent the turn on it instead of their spec;
 *   - a settings file that cannot be read is a skip and never a throw;
 *   - `PI_OM_AUTOSTART=0` is the off switch, and it is honoured.
 *
 * The seam is `$PI_HOME` plus an injected `read`, so every case is a temp dir or
 * a throwaway function: no network, no real `~/.pi`, no process.env mutation
 * except in the one case that pins the default seam on purpose.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";

const mod = await import("../om-autostart.ts");
const omAutostart = mod.default;
const { NOT_JSON, decision, harnessRoot, namesOmPackage, parseJson, parsePackages, readFile, readSettings, workerMarker } = mod;

const MADE: string[] = [];

after(() => {
	for (const dir of MADE) rmSync(dir, { recursive: true, force: true });
});

/** A harness root under $TMP with `agent/settings.json` (and the default when asked). */
const LOCAL_ROUTE = { provider: "deepseek", id: "deepseek-flash", thinking: "low" };

/** The provider registry a local-OM root carries: loopback Ollama, Qwen capped at 16k tokens. */
const LOCAL_MODELS = {
	providers: {
		ollama: {
			baseUrl: "http://localhost:11434/v1",
			api: "openai-completions",
			models: [{ id: "qwen3.8:27b", contextWindow: 16384, maxTokens: 4096 }],
		},
	},
};

function harnessRootWith(live: unknown, def?: unknown, models: unknown = LOCAL_MODELS): string {
	const root = mkdtempSync(join(tmpdir(), "om-autostart-"));
	MADE.push(root);
	mkdirSync(join(root, "agent"), { recursive: true });
	if (live !== undefined) writeFileSync(join(root, "agent", "settings.json"), JSON.stringify(live));
	if (def !== undefined) writeFileSync(join(root, "agent", "settings.default.json"), JSON.stringify(def));
	if (models !== null) writeFileSync(join(root, "agent", "models.json"), JSON.stringify(models));
	return root;
}

const LOCAL_OM = {
	"observational-memory": { models: { observer: LOCAL_ROUTE, consolidator: LOCAL_ROUTE } },
};
const WITH_OM = { packages: ["npm:pi-web-access", "git:example/pi-observational-memory.git"], ...LOCAL_OM };
const WITHOUT_OM = { packages: ["npm:pi-web-access"] };

function setup(options: Parameters<typeof omAutostart>[1] = {}) {
	const fake = createFakePi();
	omAutostart(fake.pi, options);
	const { ctx } = createFakeCtx();
	return { ...fake, ctx };
}

const env = (root: string, extra: NodeJS.ProcessEnv = {}) => ({ PI_HOME: root, ...extra }) as NodeJS.ProcessEnv;

describe("om-autostart decisions", () => {
	test("harnessRoot follows PI_HOME before HOME", () => {
		assert.equal(harnessRoot(env("/harness", { HOME: "/home/somebody" })), "/harness");
	});

	test("harnessRoot without PI_HOME is $HOME/.pi", () => {
		const home = mkdtempSync(join(tmpdir(), "om-home-"));
		MADE.push(home);
		assert.equal(harnessRoot({ HOME: home } as NodeJS.ProcessEnv), join(home, ".pi"));
	});

	test("harnessRoot without PI_HOME or HOME falls back to the real home", () => {
		assert.equal(harnessRoot({} as NodeJS.ProcessEnv), join(homedir(), ".pi"));
	});

	test("workerMarker names PI_WORKER first, whatever the other markers say", () => {
		assert.equal(workerMarker({ PI_WORKER: "1", AGENT_SLUG: "x" } as NodeJS.ProcessEnv), "PI_WORKER");
		assert.equal(workerMarker({ PI_WORKER: "yes", PI_WORKER_PORTS: "3400-3409" } as NodeJS.ProcessEnv), "PI_WORKER");
		// A non-string value is still a set marker: the flag exists, so the session is a worker's.
		assert.equal(workerMarker({ PI_WORKER: 1 } as any), "PI_WORKER");
	});

	test("workerMarker falls through to the shared Boss markers", () => {
		assert.equal(workerMarker({ AGENT_SLUG: "om-guard" } as NodeJS.ProcessEnv), "AGENT_SLUG");
		assert.equal(workerMarker({ PI_SELF_LEARN: "1" } as NodeJS.ProcessEnv), "PI_SELF_LEARN");
		assert.equal(workerMarker({} as NodeJS.ProcessEnv), "");
	});

	test("parsePackages reads a list and drops entries that are not sources", () => {
		assert.deepEqual(parsePackages('{"packages":["a","b"]}'), ["a", "b"]);
		assert.deepEqual(parsePackages('{"packages":[1,"a",null]}'), ["a"]);
		assert.deepEqual(parsePackages("{}"), [], "no packages key is an empty list, not an error");
	});

	test("the not-JSON sentinel is a frozen marker no document can equal", () => {
		assert.deepEqual(NOT_JSON, { notJson: true });
		assert.equal(Object.isFrozen(NOT_JSON), true);
		assert.notDeepEqual(parseJson("{}").doc, NOT_JSON, "an empty document is not the sentinel");
	});

	test("parseJson tags invalid text instead of throwing", () => {
		assert.deepEqual(parseJson('{"a":1}'), { doc: { a: 1 } });
		const broken = parseJson("{oops");
		assert.equal(broken.doc, NOT_JSON, "invalid text is a sentinel, so no document can be mistaken for it");
	});

	test("parsePackages gives null for anything that is not a JSON object", () => {
		assert.equal(parsePackages("not json"), null);
		assert.equal(parsePackages("null"), null);
		assert.equal(parsePackages('"a string"'), null);
		assert.equal(parsePackages("[1,2]"), null, "an array is not a settings document");
		assert.equal(parsePackages('{"packages":"npm:a"}'), null, "a string is not a list");
	});

	test("namesOmPackage matches the spec forms and nothing else", () => {
		assert.equal(namesOmPackage("npm:pi-observational-memory"), true);
		assert.equal(namesOmPackage("git:https://github.com/x/pi-observational-memory.git"), true);
		assert.equal(namesOmPackage("npm:pi-web-access"), false);
	});

	test("readSettings takes the first readable file, with its path", () => {
		const root = harnessRootWith(WITH_OM);
		const live = join(root, "agent", "settings.json");
		const got = readSettings([live, join(root, "agent", "settings.default.json")], readFile);
		assert.deepEqual(Object.keys(got), ["text", "used"]);
		assert.equal((got as { used: string }).used, live);
	});

	test("readSettings steps over a missing file and stops at the next", () => {
		const root = harnessRootWith(undefined, WITH_OM);
		const got = readSettings(
			[join(root, "agent", "settings.json"), join(root, "agent", "settings.default.json")],
			readFile,
		);
		assert.equal((got as { used: string }).used, join(root, "agent", "settings.default.json"));
	});

	test("readSettings refuses to read past a file it cannot open", () => {
		const got = readSettings(["/harness/agent/settings.json", "/harness/agent/settings.default.json"], () => {
			const error: NodeJS.ErrnoException = new Error("EACCES: permission denied");
			error.code = "EACCES";
			throw error;
		});
		assert.deepEqual(got, {
			why: "/harness/agent/settings.json cannot be read (EACCES), so the package cannot be confirmed",
		});
	});

	test("readSettings names the error even when it carries no code", () => {
		const got = readSettings(["/harness/agent/settings.json"], () => {
			throw new Error("the disk went away");
		});
		assert.deepEqual(got, {
			why: "/harness/agent/settings.json cannot be read (error), so the package cannot be confirmed",
		});
	});

	test("readSettings says which path it looked at when none could be read", () => {
		const got = readSettings(["/harness/agent/settings.json"], () => {
			const error: NodeJS.ErrnoException = new Error("ENOENT: no such file");
			error.code = "ENOENT";
			throw error;
		});
		assert.deepEqual(got, { why: "no settings file under /harness/agent/settings.json — nothing declares a package" });
	});

	test("readFile returns text, so a settings file parses", () => {
		const root = harnessRootWith({ packages: ["npm:pi-observational-memory"] });
		const text = readFile(join(root, "agent", "settings.json"));
		assert.equal(typeof text, "string");
		assert.match(text, /pi-observational-memory/);
	});
});

describe("om-autostart reasoning", () => {
	test("a Boss session whose settings name the package runs", () => {
		const root = harnessRootWith(WITH_OM);
		const verdict = decision(env(root));
		assert.equal(verdict.run, true);
		assert.deepEqual(verdict, { run: true, why: `${join(root, "agent", "settings.json")} names pi-observational-memory` });
	});

	test("PI_OM_AUTOSTART=0 says so and runs nothing", () => {
		const root = harnessRootWith(WITH_OM);
		const verdict = decision(env(root, { PI_OM_AUTOSTART: "0" }));
		assert.deepEqual(verdict, { run: false, why: "PI_OM_AUTOSTART=0" });
	});

	test("a worker is named as the reason, before any file is read", () => {
		const verdict = decision({ PI_WORKER: "1", PI_HOME: "/nonexistent" } as NodeJS.ProcessEnv, () => {
			throw new Error("a worker must not open a settings file");
		});
		assert.equal(verdict.run, false);
		assert.match(verdict.why, /^PI_WORKER is set, so this is a worker or learner session/);
	});

	test("a learner is named as the reason", () => {
		const verdict = decision({ PI_SELF_LEARN: "1", PI_HOME: "/nonexistent" } as NodeJS.ProcessEnv, () => {
			throw new Error("a learner must not open a settings file");
		});
		assert.equal(verdict.run, false);
		assert.match(verdict.why, /^PI_SELF_LEARN is set/);
	});

	test("settings without the package say how many they do name", () => {
		const root = harnessRootWith(WITHOUT_OM);
		const verdict = decision(env(root));
		assert.equal(verdict.run, false);
		assert.deepEqual(verdict, {
			run: false,
			why: `${join(root, "agent", "settings.json")} names 1 package(s) and not pi-observational-memory — no package, no command`,
		});
	});

	test("a cloud observer/consolidator route withholds /om on, naming the chain", () => {
		const cloud = { ...WITH_OM, ...{ "observational-memory": { models: { observer: { provider: "openrouter", id: "z-ai/glm-5.3", thinking: "low" }, consolidator: LOCAL_ROUTE } } } };
		const root = harnessRootWith(cloud);
		const verdict = decision(env(root));
		assert.equal(verdict.run, false);
		assert.match(verdict.why, /OM memory chain is not the explicit DeepSeek Flash low route/);
		assert.match(verdict.why, /routes to openrouter\/z-ai\/glm-5\.3 \(thinking low\), not the explicitly approved/);
	});

	test("a DeepSeek Flash route without explicit low thinking withholds /om on", () => {
		const noThinking = { ...WITH_OM, ...{ "observational-memory": { models: { observer: { provider: "deepseek", id: "deepseek-flash" }, consolidator: LOCAL_ROUTE } } } };
		const root = harnessRootWith(noThinking);
		const verdict = decision(env(root));
		assert.equal(verdict.run, false);
		assert.match(verdict.why, /models\.observer has no explicit thinking level/);
	});

	test("local Qwen for tool-using OM work withholds /om on", () => {
		const qwen = { ...WITH_OM, ...{ "observational-memory": { models: { observer: { provider: "ollama", id: "qwen3.8:27b" }, consolidator: LOCAL_ROUTE } } } };
		const root = harnessRootWith(qwen);
		const verdict = decision(env(root));
		assert.equal(verdict.run, false);
		assert.match(verdict.why, /local Qwen is only for short tasks without tools/);
	});

	test("a settings file with no observational-memory block withholds /om on, because the OM default is cloud", () => {
		const root = harnessRootWith({ packages: ["git:example/pi-observational-memory.git"] });
		const verdict = decision(env(root));
		assert.equal(verdict.run, false);
		assert.match(verdict.why, /models\.observer is missing/);
	});

	test("an explicit approved route needs no local models.json", () => {
		const root = harnessRootWith(WITH_OM, undefined, null);
		const verdict = decision(env(root));
		assert.equal(verdict.run, true);
	});

	test("the local route in settings.default.json is enough to enable /om on", () => {
		const root = harnessRootWith(undefined, WITH_OM);
		const verdict = decision(env(root));
		assert.equal(verdict.run, true);
	});

	test("an unreadable live file is a skip, and the reason names the code", () => {
		const verdict = decision({ PI_HOME: "/harness" } as NodeJS.ProcessEnv, () => {
			const error: NodeJS.ErrnoException = new Error("EACCES: permission denied");
			error.code = "EACCES";
			throw error;
		});
		assert.equal(verdict.run, false);
		assert.match(verdict.why, /^\/harness\/agent\/settings\.json cannot be read \(EACCES\)/);
	});

	test("no settings file at all says where it looked", () => {
		const verdict = decision({ PI_HOME: "/harness" } as NodeJS.ProcessEnv, () => {
			const error: NodeJS.ErrnoException = new Error("ENOENT: no such file");
			error.code = "ENOENT";
			throw error;
		});
		assert.equal(verdict.run, false);
		assert.deepEqual(verdict, {
			run: false,
			why: "no settings file under /harness/agent/settings.json — nothing declares a package",
		});
	});

	test("a settings file that is not JSON is a skip, and the reason says which file", () => {
		const verdict = decision({ PI_HOME: "/harness" } as NodeJS.ProcessEnv, () => "not json");
		assert.equal(verdict.run, false);
		assert.deepEqual(verdict, {
			run: false,
			why: "/harness/agent/settings.json is not a JSON object, so the package cannot be confirmed",
		});
	});

	test("the fallback to the tracked default is named in the reason", () => {
		const root = harnessRootWith(undefined, WITH_OM);
		const verdict = decision(env(root));
		assert.equal(verdict.run, true);
		assert.deepEqual(verdict, {
			run: true,
			why: `${join(root, "agent", "settings.default.json")} names pi-observational-memory`,
		});
	});
});

describe("om-autostart", () => {
	test("asks for /om on when a Boss session has the package", async () => {
		const root = harnessRootWith(WITH_OM);
		const { emit, ctx, sentMessages } = setup({ env: env(root) });
		await emit("session_start", {}, ctx);
		assert.equal(sentMessages.length, 1);
		assert.equal(sentMessages[0].text, "/om on");
		assert.deepEqual(
			sentMessages[0].opts,
			{ expandPromptTemplates: true },
			"must dispatch the command, not send a message — and nothing else in the options",
		);
	});

	test("a worker session gets nothing: PI_WORKER=1", async () => {
		const root = harnessRootWith(WITH_OM);
		const { emit, ctx, sentMessages } = setup({ env: env(root, { PI_WORKER: "1" }) });
		await emit("session_start", {}, ctx);
		assert.equal(sentMessages.length, 0);
	});

	test("a learner session gets nothing: PI_SELF_LEARN=1", async () => {
		const root = harnessRootWith(WITH_OM);
		const { emit, ctx, sentMessages } = setup({ env: env(root, { PI_SELF_LEARN: "1" }) });
		await emit("session_start", {}, ctx);
		assert.equal(sentMessages.length, 0);
	});

	test("a marked worker tab gets nothing: AGENT_SLUG", async () => {
		const root = harnessRootWith(WITH_OM);
		const { emit, ctx, sentMessages } = setup({ env: env(root, { AGENT_SLUG: "om-guard" }) });
		await emit("session_start", {}, ctx);
		assert.equal(sentMessages.length, 0);
	});

	test("settings without the OM package get nothing: no package, no command", async () => {
		const root = harnessRootWith(WITHOUT_OM);
		const { emit, ctx, sentMessages } = setup({ env: env(root) });
		await emit("session_start", {}, ctx);
		assert.equal(sentMessages.length, 0);
	});

	test("a live file missing entirely falls back to the tracked default", async () => {
		const root = harnessRootWith(undefined, WITH_OM);
		const { emit, ctx, sentMessages } = setup({ env: env(root) });
		await emit("session_start", {}, ctx);
		assert.equal(sentMessages.length, 1, "the default still names the package");
	});

	test("an unreadable settings file sends nothing and does not throw", async () => {
		const { emit, ctx, sentMessages } = setup({
			env: { PI_HOME: "/nonexistent-harness" } as NodeJS.ProcessEnv,
			read: () => {
				const error: NodeJS.ErrnoException = new Error("EACCES: permission denied");
				error.code = "EACCES";
				throw error;
			},
		});
		await assert.doesNotReject(() => emit("session_start", {}, ctx));
		assert.equal(sentMessages.length, 0);
	});

	test("the injected reader is the one the extension uses", async () => {
		const root = harnessRootWith(WITH_OM);
		const fake = createFakePi();
		omAutostart(fake.pi, { env: env(root), read: () => '{"packages":["npm:pi-web-access"]}' });
		const { ctx } = createFakeCtx();
		await fake.emit("session_start", {}, ctx);
		assert.equal(fake.sentMessages.length, 0, "the file on disk names the package; only the injected reader does not");
	});

	test("a settings file that is not JSON sends nothing", async () => {
		const { emit, ctx, sentMessages } = setup({
			env: { PI_HOME: "/nonexistent-harness" } as NodeJS.ProcessEnv,
			read: () => "not json at all",
		});
		await assert.doesNotReject(() => emit("session_start", {}, ctx));
		assert.equal(sentMessages.length, 0);
	});

	test("PI_OM_AUTOSTART=0 is the off switch", async () => {
		const root = harnessRootWith(WITH_OM);
		const { emit, ctx, sentMessages } = setup({ env: env(root, { PI_OM_AUTOSTART: "0" }) });
		await emit("session_start", {}, ctx);
		assert.equal(sentMessages.length, 0);
	});

	test("does not fire before a session starts", async () => {
		const root = harnessRootWith(WITH_OM);
		const { emit, ctx, sentMessages } = setup({ env: env(root) });
		await emit("agent_start", {}, ctx);
		assert.equal(sentMessages.length, 0);
	});

	test("a missing om command does not break the session", async () => {
		const root = harnessRootWith(WITH_OM);
		const fake = createFakePi({
			sendUserMessage() {
				throw new Error("no such command");
			},
		});
		omAutostart(fake.pi, { env: env(root) });
		const { ctx } = createFakeCtx();
		await assert.doesNotReject(() => fake.emit("session_start", {}, ctx));
	});

	test("session_start is the only trigger", async () => {
		const root = harnessRootWith(WITH_OM);
		const { handlers, emit, ctx } = setup({ env: env(root) });
		assert.deepEqual([...handlers.keys()], ["session_start"]);
		await emit("agent_settled", {}, ctx);
		assert.equal(handlers.size, 1);
	});

	test("no options at all reads process.env at session start", async () => {
		const root = harnessRootWith(WITH_OM);
		const saved: Record<string, string | undefined> = {};
		const keys = [
			"PI_HOME",
			"HOME",
			"PI_WORKER",
			"PI_WORKER_PORT",
			"PI_WORKER_PORTS",
			"PI_DELEGATE_SLUG",
			"AGENT_SLUG",
			"PI_SELF_LEARN",
			"PI_SELF_LEARN_SLUG",
			"PI_OM_AUTOSTART",
		];
		for (const key of keys) {
			saved[key] = process.env[key];
			delete process.env[key];
		}
		process.env.PI_HOME = root;
		try {
			const fake = createFakePi();
			omAutostart(fake.pi);
			const { ctx } = createFakeCtx();
			// Set after the extension was registered: the decision is taken at session start,
			// never at import, so last session's answer cannot leak into this one.
			process.env.PI_HOME = root;
			await fake.emit("session_start", {}, ctx);
			assert.equal(fake.sentMessages.length, 1, "the real reader found the package under PI_HOME");
		} finally {
			for (const key of keys) {
				if (saved[key] === undefined) delete process.env[key];
				else process.env[key] = saved[key];
			}
		}
	});
});
