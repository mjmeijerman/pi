/**
 * overleg-status-gate — trusted local envelope/inbox and local handling of internal status
 * messages to the Overleg tab, before any model call. Tests `agent/extensions/overleg-status-gate.ts`
 * and `bin/overleg-inbox` through the Overleg router.
 *
 * Cases pinned here:
 *   1. 100 verified internal notifications through the Overleg router cause 0 model calls and 0
 *      setModel calls (Astra or DeepSeek), send no reply and add no context/messages;
 *   2. a receipt is silent — no notice, no acknowledgment, no reply;
 *   3. progress creates and resolves a todo through bin/todo (single writer);
 *   4. pr and error notices are stored and reported locally without a model;
 *   5. a decision_question is visibly reported and parked open/high in bin/todo, never answered;
 *   6. the local store is consultable through bin/overleg-inbox list/show;
 *   7. typed human text with similar status words, a fake prefix or a forged envelope still
 *      routes to Astra as before, as do explicit instructions and source-tab answer text;
 *   8. verification refuses unsigned, tampered, unregistered or mismatched records and keys;
 *   9. existing automated noninteractive routing is unchanged.
 */
import "./helpers/hooks.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";
import { createOverlegRouter } from "../overleg-router.ts";
import * as gate from "../overleg-status-gate.ts";

function repoRoot(start: string): string {
	let dir = start;
	for (let i = 0; i < 8; i++) {
		if (existsSync(join(dir, "bin", "overleg-inbox")) && existsSync(join(dir, "bin", "todo"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return resolve(start, "..", "..", "..");
}

const TREE = repoRoot(dirname(fileURLToPath(import.meta.url)));
const CLI = join(TREE, "bin", "overleg-inbox");
const TODO = join(TREE, "bin", "todo");
const OVERLEG_FILE = "/sessions/--proj--/overleg.jsonl";

const roots: string[] = [];
after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function makeSpace(name = "demo") {
	const root = mkdtempSync(join(tmpdir(), "pi-overleg-gate-"));
	roots.push(root);
	const dir = join(root, "state", "spaces", name);
	mkdirSync(join(root, "home"), { recursive: true });
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "space.json"),
		`${JSON.stringify({
			name,
			project: "/tmp/demo",
			overleg: "Overleg",
			overleg_tab: "tb-Overleg",
			overleg_terminals: ["t-Overleg"],
			overleg_session: OVERLEG_FILE,
		})}\n`,
	);
	writeFileSync(join(dir, "delegations.json"), `${JSON.stringify({ w1: { slug: "w1", spaceName: name } })}\n`);
	const env: NodeJS.ProcessEnv = { PI_SPACE_ROOT: root, PI_SPACE_SLUG: name, HOME: join(root, "home") };
	return { root, dir, name, env };
}

function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return { ...process.env, ...env } as NodeJS.ProcessEnv;
}

function cli(space: ReturnType<typeof makeSpace>, args: string[]): string {
	return execFileSync(CLI, args, { env: childEnv(space.env), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function cliError(space: ReturnType<typeof makeSpace>, args: string[]): { status: number; stderr: string } {
	try {
		execFileSync(CLI, args, { env: childEnv(space.env), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
		assert.fail(`expected bin/overleg-inbox ${args.join(" ")} to fail`);
	} catch (error: any) {
		return { status: Number(error.status), stderr: String(error.stderr ?? "") };
	}
}

function sendRecord(
	space: ReturnType<typeof makeSpace>,
	kind: string,
	sender: string,
	text: string,
	extra: string[] = [],
): { id: string; envelope: string; record: any } {
	const out = cli(space, ["send", space.name, kind, sender, text, "--json", "--no-deliver", ...extra]);
	const parsed = JSON.parse(out);
	return { id: parsed.id, envelope: parsed.envelope, record: parsed };
}

function todoJson(space: ReturnType<typeof makeSpace>, status = "open"): any[] {
	const out = execFileSync(TODO, ["list", space.name, "--status", status, "--json"], {
		env: childEnv(space.env),
		encoding: "utf8",
	});
	return JSON.parse(out);
}

function harness(env: NodeJS.ProcessEnv, sessionFile = OVERLEG_FILE) {
	const models = new Map<string, any>([
		["openai/gpt-6.3-astra", { provider: "openai", id: "gpt-6.3-astra" }],
		["deepseek/deepseek-flash", { provider: "deepseek", id: "deepseek-flash" }],
	]);
	const setModelCalls: any[] = [];
	const thinkingCalls: string[] = [];
	const messages: any[] = [];
	const bundle = createFakeCtx({
		model: { provider: "deepseek", id: "deepseek-flash" },
		thinkingLevel: "high",
		cwd: "/tmp/demo",
		messages,
		modelRegistry: {
			find(provider: string, id: string) {
				return models.get(`${provider}/${id}`);
			},
			getError() {
				return undefined;
			},
			getProviderAuthStatus() {
				return { configured: true };
			},
			isUsingOAuth() {
				return true;
			},
		},
		sessionManager: { getSessionFile: () => sessionFile },
	});
	const ctx = bundle.ctx;
	const fake = createFakePi({
		async setModel(model: any) {
			setModelCalls.push(model);
			ctx.model = model;
			return true;
		},
		setThinkingLevel(level: string) {
			thinkingCalls.push(level);
			ctx.thinkingLevel = level;
		},
		getThinkingLevel() {
			return ctx.thinkingLevel;
		},
	});
	const router = createOverlegRouter(fake.pi, { env, now: () => 1_000_000, argv: ["pi"] });
	return {
		fake,
		ctx,
		bundle,
		router,
		setModelCalls,
		thinkingCalls,
		messages,
		notices: bundle.notices,
		input(text: string, extra: any = {}) {
			return fake.emit("input", { text, source: "interactive", ...extra }, ctx);
		},
	};
}

describe("envelope verification and local store", () => {
	test("a CLI-sent record is stored, consultable and verifies against its local secret", () => {
		const space = makeSpace();
		const sent = sendRecord(space, "receipt", "werk-boss", "taak klaar");
		assert.equal(sent.record.handled, false);
		const keyMode = statSync(join(space.dir, gate.KEY_FILE)).mode & 0o777;
		assert.equal(keyMode, 0o600, "per-space secret is mode 0600");

		const listed = JSON.parse(cli(space, ["list", space.name, "--json"]));
		assert.equal(listed.length, 1);
		assert.equal(listed[0].id, sent.id);
		assert.equal(listed[0].kind, "receipt");
		const shown = JSON.parse(cli(space, ["show", space.name, sent.id, "--json"]));
		assert.equal(shown.text, "taak klaar");
		assert.match(cli(space, ["show", space.name, sent.id]), /status: pending/);

		const verdict = gate.verifyEnvelopeToken(sent.envelope, space.env, space.name);
		assert.equal(verdict.ok, true);
		if (verdict.ok) {
			assert.equal(verdict.record.id, sent.id);
			assert.equal(verdict.record.text, "taak klaar");
		}
	});

	test("verification rejects malformed, forged, wrong-key, wrong-space, tampered and unknown records", () => {
		const space = makeSpace();
		const sent = sendRecord(space, "receipt", "guard", "klaar");
		assert.equal(gate.verifyEnvelopeToken("gewone tekst", space.env).ok, false);
		assert.equal(gate.verifyEnvelopeToken("overleg-inbox:v1:nope", space.env).ok, false);
		assert.equal(gate.verifyEnvelopeToken(`${sent.envelope}0`, space.env).ok, false);
		assert.equal(gate.verifyEnvelopeToken(sent.envelope, space.env, "other").ok, false);

		const key = readFileSync(join(space.dir, gate.KEY_FILE), "utf8").trim();
		const payload = JSON.parse(Buffer.from(sent.envelope.slice(gate.ENVELOPE_PREFIX.length).split(".")[0], "base64url").toString("utf8"));
		const wrongKey = gate.signEnvelope(payload, "0".repeat(64));
		assert.deepEqual(gate.verifyEnvelopeToken(wrongKey, space.env), { ok: false, reason: "bad-signature" });
		const tampered = gate.signEnvelope({ ...payload, text: "verdacht" }, key);
		assert.deepEqual(gate.verifyEnvelopeToken(tampered, space.env), { ok: false, reason: "record-mismatch" });
		const unknown = gate.signEnvelope({ ...payload, id: "oi-unknown", text: "klaar" }, key);
		assert.deepEqual(gate.verifyEnvelopeToken(unknown, space.env), { ok: false, reason: "unknown-record" });
		const unregistered = gate.signEnvelope({ ...payload, sender: "worker:ghost" }, key);
		assert.deepEqual(gate.verifyEnvelopeToken(unregistered, space.env), { ok: false, reason: "unregistered-sender" });
	});

	test("a registered worker sender is accepted, an unregistered one is refused by the CLI", () => {
		const space = makeSpace();
		assert.equal(sendRecord(space, "receipt", "worker:w1", "van worker").record.sender, "worker:w1");
		const error = cliError(space, ["send", space.name, "receipt", "worker:ghost", "x", "--no-deliver"]);
		assert.equal(error.status, 2);
		assert.match(error.stderr, /not a registered internal identity/);
	});

	test("CLI error paths exit non-zero with a named reason", () => {
		const space = makeSpace();
		assert.equal(cliError(space, []).status, 2);
		assert.equal(cliError(space, ["nope"]).status, 2);
		assert.equal(cliError(space, ["send", "bad_name", "receipt", "guard", "x"]).status, 2);
		assert.equal(cliError(space, ["send", "missing", "receipt", "guard", "x"]).status, 1);
		assert.equal(cliError(space, ["send", space.name, "nope", "guard", "x"]).status, 2);
		assert.equal(cliError(space, ["send", space.name, "receipt", "guard", "   "]).status, 2);
		assert.equal(cliError(space, ["send", space.name, "receipt", "guard", "x", "--state", "done"]).status, 2);
		assert.equal(cliError(space, ["send", space.name, "receipt", "guard", "x", "--state", "wat"]).status, 2);
		assert.equal(cliError(space, ["list", space.name, "--kind", "nope"]).status, 2);
		assert.equal(cliError(space, ["list", space.name, "--status", "nope"]).status, 2);
		const missing = cliError(space, ["show", space.name, "oi-missing"]);
		assert.equal(missing.status, 1);
		assert.match(missing.stderr, /no such record/);
	});

	test("the CLI store never prints the per-space secret", () => {
		const space = makeSpace();
		const out = cli(space, ["send", space.name, "receipt", "guard", "klaar", "--json", "--no-deliver"]);
		const key = readFileSync(join(space.dir, gate.KEY_FILE), "utf8").trim();
		assert.equal(out.includes(key), false);
		assert.match(cli(space, ["list", space.name]), /receipt\s+pending\s+guard\s+klaar/);
	});
});

describe("through the Overleg router", () => {
	test("100 verified internal notifications cause 0 model calls/setModel/Astra/DeepSeek and zero context", async () => {
		const space = makeSpace();
		const sent = sendRecord(space, "receipt", "guard", "init");
		const key = readFileSync(join(space.dir, gate.KEY_FILE), "utf8").trim();
		const inbox = join(space.dir, gate.INBOX_FILE);
		const envelopes: string[] = [sent.envelope];
		let extra = "";
		for (let i = 1; i < 100; i++) {
			const id = `oi-proof-${i}`;
			const ts = new Date(1_800_000_000_000 + i).toISOString();
			const record = {
				id,
				space: space.name,
				kind: "receipt",
				sender: "guard",
				text: `melding ${i}`,
				ts,
				handled: false,
				handled_at: null,
				handled_action: null,
			};
			extra += `${JSON.stringify(record)}\n`;
			envelopes.push(
				gate.signEnvelope({ v: 1, id, space: space.name, kind: "receipt", sender: "guard", text: record.text, ts }, key),
			);
		}
		appendFileSync(inbox, extra);

		const h = harness(space.env);
		assert.equal(envelopes.length, 100);
		for (const envelope of envelopes) {
			const results = await h.input(envelope);
			assert.deepEqual(results[0], { action: "handled" });
		}
		assert.equal(h.setModelCalls.length, 0, "no setModel for Astra or DeepSeek");
		assert.equal(h.thinkingCalls.length, 0);
		assert.equal(h.notices.length, 0, "receipts are silent");
		assert.equal(h.fake.sentMessages.length, 0, "no reply or ack is sent");
		assert.equal(h.messages.length, 0, "no context/message is injected");
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.ctx.model.id, "deepseek-flash");
		assert.equal(h.router.state.astraCalls, 0);
		const stored = JSON.parse(cli(space, ["list", space.name, "--status", "handled", "--json"]));
		assert.equal(stored.length, 100);
	});

	test("a receipt is silent, marked handled, and not acknowledged; a duplicate stays silent", async () => {
		const space = makeSpace();
		const sent = sendRecord(space, "receipt", "werk-boss", "rapport ontvangen");
		const h = harness(space.env);
		const first = await h.input(sent.envelope);
		assert.deepEqual(first[0], { action: "handled" });
		assert.equal(h.notices.length, 0);
		assert.equal(h.fake.sentMessages.length, 0);
		assert.equal(h.setModelCalls.length, 0);
		const record = JSON.parse(cli(space, ["show", space.name, sent.id, "--json"]));
		assert.equal(record.handled, true);
		assert.equal(record.handled_action, "silent");

		const again = await h.input(sent.envelope);
		assert.deepEqual(again[0], { action: "handled" });
		assert.equal(h.setModelCalls.length, 0);
		assert.equal(h.notices.length, 0);
		const afterDup = JSON.parse(cli(space, ["show", space.name, sent.id, "--json"]));
		assert.equal(afterDup.handled_action, "silent");
	});

	test("progress creates and resolves a todo through bin/todo", async () => {
		const space = makeSpace();
		const active = sendRecord(space, "progress", "worker:w1", "bezig met de migratie", ["--ref", "job-1", "--state", "active"]);
		const h = harness(space.env);
		await h.input(active.envelope);
		const open = todoJson(space, "open");
		assert.equal(open.length, 1);
		assert.equal(open[0].text, "bezig met de migratie");
		assert.equal(open[0].source, "overleg-progress:job-1");
		assert.equal(open[0].priority, "normal");
		assert.equal(h.setModelCalls.length, 0);

		const done = sendRecord(space, "progress", "worker:w1", "migratie klaar", ["--ref", "job-1", "--state", "done"]);
		await h.input(done.envelope);
		assert.equal(todoJson(space, "open").length, 0);
		const all = todoJson(space, "all");
		assert.equal(all.length, 1);
		assert.equal(all[0].status, "done");
		assert.equal(all[0].resolved_by, "auto");
		assert.equal(h.setModelCalls.length, 0);
		assert.equal(h.fake.sentMessages.length, 0);
	});

	test("pr and error notices are stored and reported locally without a model", async () => {
		const space = makeSpace();
		const pr = sendRecord(space, "pr", "werk-boss", "PR #42 is groen");
		const error = sendRecord(space, "error", "guard", "preflight faalde op semgrep");
		const h = harness(space.env);
		await h.input(pr.envelope);
		await h.input(error.envelope);
		assert.equal(h.setModelCalls.length, 0);
		assert.equal(h.fake.sentMessages.length, 0);
		assert.equal(h.notices.length, 2);
		assert.match(h.notices[0].message, /PR #42 is groen/);
		assert.match(h.notices[1].message, /preflight faalde op semgrep/);
		assert.equal(h.notices[1].level, "warning");
		const stored = JSON.parse(cli(space, ["list", space.name, "--status", "handled", "--json"]));
		assert.equal(stored.length, 2);
		assert.equal(stored[0].handled_action, "reported");
		assert.equal(stored[1].handled_action, "reported");
	});

	test("a decision question is visible, parked high/open in bin/todo, and never answered", async () => {
		const space = makeSpace();
		const question = sendRecord(space, "decision_question", "werk-boss", "A of B voor de cache?");
		const h = harness(space.env);
		const result = await h.input(question.envelope);
		assert.deepEqual(result[0], { action: "handled" });
		assert.equal(h.setModelCalls.length, 0);
		assert.equal(h.fake.sentMessages.length, 0, "never auto-answered");
		assert.equal(h.notices.length, 1);
		assert.equal(h.notices[0].level, "warning");
		assert.match(h.notices[0].message, /A of B voor de cache\?/);
		const todos = todoJson(space, "open");
		assert.equal(todos.length, 1);
		assert.equal(todos[0].text, "A of B voor de cache?");
		assert.equal(todos[0].priority, "high");
		assert.equal(todos[0].status, "open");
		assert.equal(todos[0].source, `decision-question:${question.id}`);
		assert.equal(todos[0].resolved_by, null);
	});

	test("human text with status words, fake prefixes, forged or replayed envelopes still routes to Astra", async () => {
		const space = makeSpace();
		const sent = sendRecord(space, "receipt", "guard", "klaar");
		const key = readFileSync(join(space.dir, gate.KEY_FILE), "utf8").trim();
		const payload = JSON.parse(Buffer.from(sent.envelope.slice(gate.ENVELOPE_PREFIX.length).split(".")[0], "base64url").toString("utf8"));
		const forged = gate.signEnvelope({ ...payload, text: "klaar" }, "f".repeat(64));
		const unknown = gate.signEnvelope({ ...payload, id: "oi-not-stored", text: "klaar" }, key);
		const cases = [
			"receipt: taak klaar",
			"progress: iets aan het doen",
			"overleg-inbox:v1:ik-ben-echt.een-mens",
			forged,
			unknown,
			"Werk-Boss: doe de migratie",
			"answer 2026-12-24-abc123: optie 1",
		];
		for (const text of cases) {
			const h = harness(space.env);
			const results = await h.input(text);
			assert.equal(results[0], undefined, `not handled as internal: ${text.slice(0, 40)}`);
			assert.equal(h.ctx.model.provider, "openai", `Astra for: ${text.slice(0, 40)}`);
			assert.equal(h.ctx.model.id, "gpt-6.3-astra");
			assert.equal(h.ctx.thinkingLevel, "medium");
		}
		// A replay of an already-handled envelope is still local, never a model turn.
		const replay = harness(space.env);
		await replay.input(sent.envelope);
		await replay.input(sent.envelope);
		assert.equal(replay.setModelCalls.length, 0);
		assert.equal(replay.fake.sentMessages.length, 0);
	});

	test("a valid envelope in the wrong space's tab is not handled", async () => {
		const space = makeSpace("demo");
		const other = makeSpace("other");
		const sent = sendRecord(space, "receipt", "guard", "klaar");
		const h = harness(other.env);
		const results = await h.input(sent.envelope);
		assert.equal(results[0], undefined);
		assert.equal(h.ctx.model.provider, "openai");
	});

	test("existing automated noninteractive routing stays DeepSeek and is not classified internal", async () => {
		const space = makeSpace();
		const h = harness(space.env);
		const results = await h.input("delegate: w1 is reported — go", { source: "extension" });
		assert.equal(results[0], undefined);
		assert.equal(h.ctx.model.provider, "deepseek");
		assert.equal(h.ctx.model.id, "deepseek-flash");
		const typedNotice = await h.input("delegate: w1 is reported — go");
		assert.equal(typedNotice[0], undefined);
		assert.equal(h.ctx.model.provider, "deepseek");
	});
});


describe("gate validation, session lookup, registration and verification branches", () => {
	const KEY = "a".repeat(64);
	const TS = "2026-01-01T00:00:00.000Z";
	function rec(over: any = {}) {
		return {
			id: "oi-one",
			space: "demo",
			kind: "receipt",
			sender: "guard",
			text: "klaar",
			ts: TS,
			handled: false,
			handled_at: null,
			handled_action: null,
			...over,
		};
	}
	function payloadOf(r: any) {
		return { v: 1 as const, id: r.id, space: r.space, kind: r.kind, sender: r.sender, text: r.text, ts: r.ts, ...(r.ref ? { ref: r.ref } : {}), ...(r.state ? { state: r.state } : {}) };
	}
	function seed(space: ReturnType<typeof makeSpace>, records: any[] = [rec()], key: string | null = KEY) {
		writeFileSync(join(space.dir, gate.INBOX_FILE), `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
		if (key !== null) writeFileSync(join(space.dir, gate.KEY_FILE), `${key}\n`);
	}
	function verifyWith(space: ReturnType<typeof makeSpace>, record: any, payload: any, key = KEY) {
		seed(space, [record], key);
		return gate.verifyEnvelopeToken(gate.signEnvelope(payload, key), space.env, space.name);
	}

	test("validSpaceSlug and isInboxKind pin their input domains", () => {
		assert.equal(gate.validSpaceSlug("demo"), true);
		assert.equal(gate.validSpaceSlug("a-1"), true);
		for (const bad of [null, undefined, 42, {}, [], "", "Demo", "bad_slug", "-lead", "a".repeat(32)]) {
			assert.equal(gate.validSpaceSlug(bad), false, `slug ${String(bad)}`);
		}
		for (const kind of gate.INBOX_KINDS) assert.equal(gate.isInboxKind(kind), true);
		for (const bad of [null, undefined, 1, {}, "unknown", ""]) assert.equal(gate.isInboxKind(bad), false);
	});

	test("readInbox returns [] for bad space or missing file and skips blank/corrupt lines", () => {
		const space = makeSpace();
		assert.deepEqual(gate.readInbox("bad_name", space.env), []);
		const badDir = join(space.root, "state", "spaces", "bad_name");
		mkdirSync(badDir, { recursive: true });
		writeFileSync(join(badDir, gate.INBOX_FILE), `${JSON.stringify(rec())}\n`);
		assert.deepEqual(gate.readInbox("bad_name", space.env), [], "invalid slug is refused before reading");
		assert.deepEqual(gate.readInbox("demo", space.env), []);
		const good = rec();
		writeFileSync(
			join(space.dir, gate.INBOX_FILE),
			`\n  ${JSON.stringify(good)}  \nnot-json\n[]\nnull\n"text"\n{"kind":"receipt"}\n{"id":42}\n42\n`,
		);
		const rows = gate.readInbox("demo", space.env);
		assert.equal(rows.length, 1);
		assert.equal(rows[0].id, "oi-one");
		assert.equal(rows[0].text, "klaar");
	});

	test("sessionFileFor reads a string file and ignores absent, non-function, throwing or empty managers", () => {
		assert.equal(gate.sessionFileFor(undefined), undefined);
		assert.equal(gate.sessionFileFor({}), undefined);
		assert.equal(gate.sessionFileFor({ sessionManager: {} }), undefined);
		assert.equal(
			gate.sessionFileFor({
				sessionManager: {
					getSessionFile() {
						throw new Error("no");
					},
				},
			}),
			undefined,
		);
		assert.equal(gate.sessionFileFor({ sessionManager: { getSessionFile: () => "" } }), undefined);
		assert.equal(gate.sessionFileFor({ sessionManager: { getSessionFile: () => 42 } }), undefined);
		assert.equal(gate.sessionFileFor({ sessionManager: { getSessionFile: () => "/x/overleg.jsonl" } }), "/x/overleg.jsonl");
	});

	test("resolveSpaceForContext follows env slug, name, overleg_session, then project cwd", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-overleg-gate-resolve-"));
		roots.push(root);
		const spaces = join(root, "state", "spaces");
		mkdirSync(join(spaces, "by-session"), { recursive: true });
		mkdirSync(join(spaces, "by-cwd"), { recursive: true });
		mkdirSync(join(spaces, "malformed"), { recursive: true });
		writeFileSync(join(spaces, "malformed", "space.json"), "not json");
		writeFileSync(join(spaces, "by-session", "space.json"), `${JSON.stringify({ name: "by-session", overleg_session: "/sessions/--proj--/overleg.jsonl", project: "/other" })}\n`);
		writeFileSync(join(spaces, "by-cwd", "space.json"), `${JSON.stringify({ name: "by-cwd", project: "/tmp/proj", overleg: "Overleg" })}\n`);
		mkdirSync(join(spaces, "empty-session"), { recursive: true });
		writeFileSync(join(spaces, "empty-session", "space.json"), `${JSON.stringify({ name: "empty-session", overleg_session: "", project: "/other" })}\n`);
		mkdirSync(join(spaces, "bad-project"), { recursive: true });
		writeFileSync(join(spaces, "bad-project", "space.json"), `${JSON.stringify({ name: "bad-project", project: 42 })}\n`);
		const env: NodeJS.ProcessEnv = { PI_SPACE_ROOT: root, HOME: join(root, "home") };
		assert.equal(gate.resolveSpaceForContext({}, { ...env, PI_SPACE_SLUG: "  named  " }), "named");
		assert.equal(gate.resolveSpaceForContext({}, { ...env, PI_SPACE_SLUG: "", PI_SPACE_NAME: " named2 " }), "named2");
		assert.equal(gate.resolveSpaceForContext({}, { ...env, PI_SPACE_SLUG: "BAD" }), undefined);
		assert.equal(gate.resolveSpaceForContext(undefined, env), undefined);
		assert.equal(gate.resolveSpaceForContext({ cwd: 42 }, env), undefined);
		assert.equal(gate.resolveSpaceForContext({ cwd: "" }, env), undefined);
		assert.equal(
			gate.resolveSpaceForContext(
				{ sessionManager: { getSessionFile: () => process.cwd() } },
				env,
			),
			undefined,
			"an empty overleg_session does not match the cwd path",
		);
		assert.equal(gate.resolveSpaceForContext({ sessionManager: { getSessionFile: () => "/sessions/--proj--/overleg.jsonl" } }, env), "by-session");
		assert.equal(gate.resolveSpaceForContext({ sessionManager: { getSessionFile: () => "/sessions/--proj--/other.jsonl" } }, { ...env, PI_SPACE_ROOT: "/nonexistent" }), undefined);
		assert.equal(
			gate.resolveSpaceForContext(
				{ cwd: "/tmp/proj", sessionManager: { getSessionFile: () => "/sessions/--proj--/other.jsonl" } },
				env,
			),
			"by-cwd",
		);
		assert.equal(gate.resolveSpaceForContext({ cwd: "/tmp/other" }, env), undefined);
		const plainRoot = mkdtempSync(join(tmpdir(), "pi-overleg-gate-plain-"));
		roots.push(plainRoot);
		const plainDir = join(plainRoot, "state", "spaces", "plain");
		mkdirSync(plainDir, { recursive: true });
		writeFileSync(join(plainDir, "space.json"), `${JSON.stringify({ name: "plain", project: "/tmp/plain" })}\n`);
		const plainEnv: NodeJS.ProcessEnv = { PI_SPACE_ROOT: plainRoot, HOME: join(plainRoot, "home") };
		assert.equal(
			gate.resolveSpaceForContext(
				{ cwd: "/tmp/plain", sessionManager: { getSessionFile: () => "/sessions/--plain--/boss.jsonl" } },
				plainEnv,
			),
			undefined,
			"a project record without Overleg fields is not the Overleg tab",
		);
		assert.equal(
			gate.resolveSpaceForContext(
				{ cwd: "/tmp/plain", sessionManager: { getSessionFile: () => "/sessions/--plain--/overleg.jsonl" } },
				plainEnv,
			),
			"plain",
		);
		const bare = mkdtempSync(join(tmpdir(), "pi-overleg-gate-nospace-"));
		roots.push(bare);
		assert.equal(gate.resolveSpaceForContext({}, { PI_SPACE_ROOT: bare, HOME: bare }), undefined);
	});

	test("isRegisteredSender accepts fixed roles and delegation workers only", () => {
		const space = makeSpace();
		for (const role of gate.INTERNAL_SENDERS) assert.equal(gate.isRegisteredSender(role, space.name, space.env), true, role);
		assert.equal(gate.isRegisteredSender("worker:w1", space.name, space.env), true);
		for (const bad of [
			null,
			undefined,
			"",
			3,
			{},
			"unknown",
			"worker:",
			"worker:BAD",
			"worker:ghost",
			"worker:w1!",
			"xworker:w1",
			"abcdefgw1",
			`worker:${"a".repeat(31)}`,
			"worker:_a",
		]) {
			assert.equal(gate.isRegisteredSender(bad, space.name, space.env), false, String(bad));
		}
		writeFileSync(join(space.dir, "delegations.json"), `${JSON.stringify({ w12: {}, direct: {} })}\n`);
		assert.equal(gate.isRegisteredSender("worker:w12", space.name, space.env), true);
		assert.equal(gate.isRegisteredSender("worker:direct", space.name, space.env), true);
		writeFileSync(join(space.dir, "delegations.json"), "[]");
		assert.equal(gate.isRegisteredSender("worker:w1", space.name, space.env), false);
		writeFileSync(join(space.dir, "delegations.json"), "not json");
		assert.equal(gate.isRegisteredSender("worker:w1", space.name, space.env), false);
		writeFileSync(join(space.dir, "delegations.json"), "null\n");
		assert.equal(gate.isRegisteredSender("worker:w1", space.name, space.env), false);
		writeFileSync(join(space.dir, "delegations.json"), "42\n");
		assert.equal(gate.isRegisteredSender("worker:w1", space.name, space.env), false);
		writeFileSync(join(space.dir, "delegations.json"), `${JSON.stringify({ odd: { slug: "w2" }, empty: null, worker: { slug: "w1" } })}\n`);
		assert.equal(gate.isRegisteredSender("worker:w2", space.name, space.env), true);
		assert.equal(gate.isRegisteredSender("worker:w1", space.name, space.env), true);
		assert.equal(gate.isRegisteredSender("worker:w3", space.name, space.env), false);
		writeFileSync(join(space.dir, "delegations.json"), `${JSON.stringify({ w1: {}, "w1!": {}, "worker:w1": {} })}\n`);
		assert.equal(gate.isRegisteredSender("worker:w1!", space.name, space.env), false, "missing $ is refused");
		assert.equal(gate.isRegisteredSender("xxxxxxxworker:w1", space.name, space.env), false, "missing ^ is refused");
		rmSync(join(space.dir, "delegations.json"));
		assert.equal(gate.isRegisteredSender("worker:w1", space.name, space.env), false);
	});

	test("markHandled updates one record, preserves other lines, and refuses bad space or missing id/file", () => {
		const space = makeSpace();
		assert.equal(gate.markHandled("bad_name", "oi-one", "silent", space.env), undefined);
		const badDir = join(space.root, "state", "spaces", "bad_name");
		mkdirSync(badDir, { recursive: true });
		writeFileSync(join(badDir, gate.INBOX_FILE), `${JSON.stringify(rec())}\n`);
		assert.equal(gate.markHandled("bad_name", "oi-one", "silent", space.env), undefined);
		assert.match(readFileSync(join(badDir, gate.INBOX_FILE), "utf8"), /"handled":false/);
		assert.equal(gate.markHandled("demo", "oi-one", "silent", space.env), undefined);
		const first = rec();
		const second = rec({ id: "oi-two" });
		const original = `\n${JSON.stringify(first)}\nnot-json\n   \n[]\nnull\n${JSON.stringify(second)}\n`;
		writeFileSync(join(space.dir, gate.INBOX_FILE), original);
		assert.equal(gate.markHandled("demo", "oi-none", "silent", space.env), undefined);
		assert.equal(
			readFileSync(join(space.dir, gate.INBOX_FILE), "utf8"),
			original,
			"a missing id does not rewrite the file",
		);
		const hit = gate.markHandled("demo", "oi-two", "todo", space.env, 1_700_000_000_000);
		assert.equal(hit?.id, "oi-two");
		const raw = readFileSync(join(space.dir, gate.INBOX_FILE), "utf8");
		const expected = `${JSON.stringify(first)}\nnot-json\n[]\nnull\n${JSON.stringify({
			...second,
			handled: true,
			handled_at: "2023-11-14T22:13:20.000Z",
			handled_action: "todo",
		})}\n`;
		assert.equal(raw, expected);
	});

	test("validPayload pins every field and the optional ref/state pair", () => {
		const good = { v: 1, id: "oi-one", space: "demo", kind: "progress", sender: "guard", text: "bezig", ts: TS };
		assert.equal(gate.validPayload(good), true);
		assert.equal(gate.validPayload({ ...good, ref: "job-1", state: "done" }), true);
		const bads: any[] = [
			null,
			undefined,
			42,
			[],
			"x",
			{ ...good, v: 2 },
			{ ...good, id: undefined },
			{ ...good, id: "" },
			{ ...good, space: "BAD" },
			{ ...good, kind: "nope" },
			{ ...good, sender: undefined },
			{ ...good, sender: "" },
			{ ...good, text: undefined },
			{ ...good, text: "   " },
			{ ...good, ts: undefined },
			{ ...good, ts: "" },
			{ ...good, ref: 5 },
			{ ...good, state: false },
		];
		for (const bad of bads) assert.equal(gate.validPayload(bad), false, JSON.stringify(bad));
		const fn: any = () => {};
		Object.assign(fn, good);
		assert.equal(gate.validPayload(fn), false, "a callable is not a payload object");
	});

	test("verifyEnvelopeToken names every malformed, key, signature, sender and record failure", () => {
		const space = makeSpace();
		const record = rec();
		const payload = payloadOf(record);
		const token = gate.signEnvelope(payload, KEY);
		seed(space, [record]);

		assert.deepEqual(gate.verifyEnvelopeToken(null, space.env), { ok: false, reason: "not-text" });
		assert.deepEqual(gate.verifyEnvelopeToken(42, space.env), { ok: false, reason: "not-text" });
		assert.deepEqual(gate.verifyEnvelopeToken("  hello  ", space.env), { ok: false, reason: "not-envelope" });
		assert.equal(gate.verifyEnvelopeToken(`  ${token}\n`, space.env, space.name).ok, true);
		assert.deepEqual(gate.verifyEnvelopeToken(`${gate.ENVELOPE_PREFIX}abc`, space.env), { ok: false, reason: "malformed" });
		assert.deepEqual(gate.verifyEnvelopeToken(`${gate.ENVELOPE_PREFIX}.${"a".repeat(64)}`, space.env), {
			ok: false,
			reason: "malformed",
		});
		assert.deepEqual(gate.verifyEnvelopeToken(`${gate.ENVELOPE_PREFIX}abc.xyz`, space.env), {
			ok: false,
			reason: "malformed",
		});
		const badJson = Buffer.from("not json", "utf8").toString("base64url");
		assert.deepEqual(gate.verifyEnvelopeToken(`${gate.ENVELOPE_PREFIX}${badJson}.${"a".repeat(64)}`, space.env), {
			ok: false,
			reason: "malformed",
		});
		assert.deepEqual(gate.verifyEnvelopeToken(`${gate.ENVELOPE_PREFIX}a.b.c`, space.env), {
			ok: false,
			reason: "malformed",
		});
		assert.deepEqual(gate.verifyEnvelopeToken(`${token}.extra`, space.env), {
			ok: false,
			reason: "malformed",
		});
		assert.deepEqual(gate.verifyEnvelopeToken(gate.signEnvelope({ ...payload, v: 2 } as any, KEY), space.env), {
			ok: false,
			reason: "invalid-payload",
		});
		assert.deepEqual(gate.verifyEnvelopeToken(token, space.env, "other"), { ok: false, reason: "wrong-space" });

		rmSync(join(space.dir, gate.KEY_FILE));
		assert.deepEqual(gate.verifyEnvelopeToken(token, space.env), { ok: false, reason: "no-key" });
		for (const badKey of ["short\n", `${"G".repeat(64)}\n`, `x${"a".repeat(64)}\n`, `${"a".repeat(64)}x\n`]) {
			writeFileSync(join(space.dir, gate.KEY_FILE), badKey);
			assert.deepEqual(gate.verifyEnvelopeToken(token, space.env), { ok: false, reason: "bad-key" }, badKey.trim());
		}
		seed(space, [record], KEY);
		assert.deepEqual(gate.verifyEnvelopeToken(gate.signEnvelope(payload, "b".repeat(64)), space.env), {
			ok: false,
			reason: "bad-signature",
		});
		assert.deepEqual(gate.verifyEnvelopeToken(`${gate.ENVELOPE_PREFIX}${token.slice(gate.ENVELOPE_PREFIX.length).split(".")[0]}.${"0".repeat(64)}`, space.env), {
			ok: false,
			reason: "bad-signature",
		});

		const ghost = rec({ sender: "worker:ghost" });
		assert.deepEqual(verifyWith(space, ghost, payloadOf(ghost)), { ok: false, reason: "unregistered-sender" });
		const missingPayload = { ...payload, id: "oi-missing" };
		seed(space, [record]);
		assert.deepEqual(gate.verifyEnvelopeToken(gate.signEnvelope(missingPayload, KEY), space.env), {
			ok: false,
			reason: "unknown-record",
		});
		for (const changed of [{ space: "other" }, { kind: "progress" }, { sender: "werk-boss" }, { text: "anders" }, { ts: "2026-02-02T00:00:00.000Z" }]) {
			assert.deepEqual(verifyWith(space, rec(changed), payload), { ok: false, reason: "record-mismatch" }, JSON.stringify(changed));
		}
		seed(space, [record]);
		const ok = gate.verifyEnvelopeToken(token, space.env);
		assert.equal(ok.ok, true);
		if (ok.ok) assert.equal(ok.record.id, "oi-one");
	});

	test("handleStatusInput returns null for non-envelopes, unresolved space and invalid envelopes", () => {
		const space = makeSpace();
		const record = rec();
		seed(space, [record]);
		assert.equal(gate.handleStatusInput(undefined, {}, { env: space.env }), null);
		assert.equal(gate.handleStatusInput({ text: 42 }, {}, { env: space.env }), null);
		assert.equal(gate.handleStatusInput({ text: "hello" }, {}, { env: space.env }), null);
		assert.equal(gate.handleStatusInput({ text: `${gate.ENVELOPE_PREFIX}bad` }, {}, { env: space.env }), null);
		const noSpaceRoot = mkdtempSync(join(tmpdir(), "pi-overleg-gate-empty-"));
		roots.push(noSpaceRoot);
		assert.equal(
			gate.handleStatusInput(
				{ text: gate.signEnvelope(payloadOf(record), KEY) },
				{},
				{ env: { PI_SPACE_ROOT: noSpaceRoot, HOME: noSpaceRoot } },
			),
			null,
		);
		// A valid envelope whose space cannot be resolved from this context is refused, not handled.
		const recordRoot = mkdtempSync(join(tmpdir(), "pi-overleg-gate-nospace-valid-"));
		roots.push(recordRoot);
		const recordDir = join(recordRoot, "state", "spaces", "demo");
		mkdirSync(recordDir, { recursive: true });
		writeFileSync(join(recordDir, gate.INBOX_FILE), `${JSON.stringify(record)}\n`);
		writeFileSync(join(recordDir, gate.KEY_FILE), `${KEY}\n`);
		writeFileSync(join(recordDir, "space.json"), `${JSON.stringify({ name: "demo", project: "/tmp/demo" })}\n`);
		assert.equal(
			gate.handleStatusInput(
				{ text: gate.signEnvelope(payloadOf(record), KEY) },
				{},
				{ env: { PI_SPACE_ROOT: recordRoot, HOME: recordRoot } },
			),
			null,
		);
		// Leading/trailing whitespace around a valid envelope is still that envelope.
		seed(space, [record]);
		assert.deepEqual(
			gate.handleStatusInput({ text: `  ${gate.signEnvelope(payloadOf(record), KEY)}\n` }, {}, { env: space.env }),
			{ handled: true, kind: "receipt", id: "oi-one", action: "silent" },
		);
	});

	test("handleStatusInput reports already_handled, works without ui, uses defaults and records actions", async () => {
		const space = makeSpace();
		seed(space, [rec({ kind: "pr", text: "PR #7 groen" })]);
		const token = gate.signEnvelope(payloadOf(rec({ kind: "pr", text: "PR #7 groen" })), KEY);
		const noUi = gate.handleStatusInput({ text: token }, {}, { env: space.env });
		assert.deepEqual(noUi, { handled: true, kind: "pr", id: "oi-one", action: "reported" });
		const again = gate.handleStatusInput({ text: token }, {}, { env: space.env });
		assert.deepEqual(again, { handled: true, kind: "pr", id: "oi-one", action: "already_handled" });

		const bundle = createFakeCtx({});
		for (const [kind, expected] of [
			["progress", "todo"],
			["error", "reported"],
			["decision_question", "presented"],
		] as const) {
			const r = rec({ id: `oi-${kind}`, kind, text: `${kind} tekst`, sender: "guard" });
			seed(space, [r]);
			const result = gate.handleStatusInput({ text: gate.signEnvelope(payloadOf(r), KEY) }, bundle.ctx, { env: space.env });
			assert.deepEqual(result, { handled: true, kind, id: r.id, action: expected });
		}
		const r = rec({ id: "oi-pr2", kind: "pr", text: "PR #8", sender: "guard" });
		seed(space, [r]);
		gate.handleStatusInput({ text: gate.signEnvelope(payloadOf(r), KEY) }, bundle.ctx, { env: space.env });
		const prNotice = bundle.notices[bundle.notices.length - 1];
		assert.equal(prNotice.level, "info");
		const r2 = rec({ id: "oi-pr3", kind: "pr", text: "PR #9", sender: "guard" });
		seed(space, [r2]);
		assert.deepEqual(
			gate.handleStatusInput({ text: gate.signEnvelope(payloadOf(r2), KEY) }, undefined, { env: space.env }),
			{ handled: true, kind: "pr", id: "oi-pr3", action: "reported" },
		);
		const merged = gate.childEnv({ KEEP: "yes", DROP: undefined });
		assert.equal(merged.KEEP, "yes");
		assert.equal(Object.prototype.hasOwnProperty.call(merged, "DROP"), false);
		if (process.env.PATH !== undefined) assert.equal(merged.PATH, process.env.PATH);
		assert.equal(gate.progressSource({}), "overleg-progress:unknown");
	});

	test("progress uses defaults for ref/sender and resolved state, and forwards why/priority", () => {
		const space = makeSpace();
		const r = rec({ id: "oi-prog", kind: "progress", state: "active", text: "taak", sender: "worker:w1" });
		seed(space, [r]);
		gate.handleStatusInput({ text: gate.signEnvelope(payloadOf(r), KEY) }, {}, { env: { ...space.env, EXTRA_UNDEFINED: undefined } });
		const open = todoJson(space, "open");
		assert.equal(open.length, 1);
		assert.equal(open[0].why, "progress from worker:w1");
		assert.equal(open[0].priority, "normal");
		assert.equal(open[0].source, "overleg-progress:worker:w1");
		const stored = JSON.parse(cli(space, ["show", space.name, "oi-prog", "--json"]));
		assert.equal(stored.handled_action, "todo");

		const resolved = rec({ id: "oi-prog2", kind: "progress", state: "resolved", text: "af", sender: "worker:w1" });
		seed(space, [resolved]);
		gate.handleStatusInput({ text: gate.signEnvelope(payloadOf(resolved), KEY) }, {}, { env: space.env });
		assert.equal(todoJson(space, "open").length, 0);
	});

	test("a decision question records why/priority/source and handled_action presented", () => {
		const space = makeSpace();
		const r = rec({ id: "oi-dec", kind: "decision_question", text: "A of B?", sender: "werk-boss" });
		seed(space, [r]);
		const bundle = createFakeCtx({});
		const result = gate.handleStatusInput({ text: gate.signEnvelope(payloadOf(r), KEY) }, bundle.ctx, { env: space.env, now: () => 123 });
		assert.deepEqual(result, { handled: true, kind: "decision_question", id: "oi-dec", action: "presented" });
		const todos = todoJson(space, "open");
		assert.equal(todos[0].why, "decision question from werk-boss");
		assert.equal(todos[0].priority, "high");
		assert.equal(todos[0].source, "decision-question:oi-dec");
		const stored = JSON.parse(cli(space, ["show", space.name, "oi-dec", "--json"]));
		assert.equal(stored.handled_at, "1970-01-01T00:00:00.123Z");
		assert.equal(stored.handled_action, "presented");
	});
});
