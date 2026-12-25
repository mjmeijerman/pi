/**
 * overleg-status-gate — trusted local inbox and signed envelope for internal status messages to
 * the Overleg tab, handled before any model call.
 *
 * Radar basis: #20 stateful guardrails and #17 risk-tiered human oversight. The incident measured
 * on 2026-12-24 at 21:20:22: an internal receipt reached the Overleg model input and triggered
 * Astra with 31,654 cache tokens. A text prefix is not origin: anyone (or any model) can type it.
 *
 * So an internal sender writes one record to `state/spaces/<slug>/overleg-inbox.jsonl` through
 * `bin/overleg-inbox send`, which also signs the record with the space's own local secret
 * (`overleg-inbox.key`, mode 0600) and delivers one `overleg-inbox:v1:<payload>.<hmac>` line to the
 * Overleg tab. The `input` hook verifies the HMAC, the registered sender identity, and the record
 * in the local inbox before doing anything; only then does it return `{action: "handled"}`, so no
 * model call happens and no prompt/context/memory gets the message.
 *
 * Kinds and their local handling:
 *   - receipt: silent; no reply, no notice, no model.
 *   - progress: forwarded to `bin/todo` as the single todo writer (add active, auto-resolve done).
 *   - pr / error: stored locally and reported through the local UI, no model.
 *   - decision_question: visibly reported and parked as a high-priority open todo; never answered.
 *
 * A human message — including status-like text, a fake prefix or a forged envelope — fails the
 * signature/record check and falls through to the normal Overleg routing, unchanged.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Stryker disable all: repository-root lookup walks up from the extension file. Every real test
// and Stryker sandbox finds `bin/todo` within the first two parents; the loop bound, parent guard
// and fallback exist only for a filesystem with no checkout above the file.
function repoRoot(start: string): string {
	let dir = start;
	for (let i = 0; i < 8; i++) {
		if (existsSync(join(dir, "bin", "todo"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return resolve(start, "..", "..");
}
// Stryker restore all

const TREE = repoRoot(dirname(fileURLToPath(import.meta.url)));
const TODO_BIN = join(TREE, "bin", "todo");

/** Wire prefix of an internal envelope; any other text is never an envelope. */
export const ENVELOPE_PREFIX = "overleg-inbox:v1:";
export const INBOX_FILE = "overleg-inbox.jsonl";
export const KEY_FILE = "overleg-inbox.key";
export const INBOX_KINDS = ["receipt", "progress", "pr", "error", "decision_question"] as const;
export type InboxKind = (typeof INBOX_KINDS)[number];

/** Fixed internal sender identities; workers must also be registered in the space delegations. */
export const INTERNAL_SENDERS = [
	"werk-boss",
	"boss",
	"guard",
	"delegate",
	"todo",
	"space",
	"harness",
	"overleg-router",
] as const;

export interface InboxRecord {
	id: string;
	space: string;
	kind: InboxKind;
	sender: string;
	text: string;
	ts: string;
	ref?: string;
	state?: string;
	handled: boolean;
	handled_at: string | null;
	handled_action: string | null;
}

export interface EnvelopePayload {
	v: 1;
	id: string;
	space: string;
	kind: InboxKind;
	sender: string;
	text: string;
	ts: string;
	ref?: string;
	state?: string;
}

export type VerifyResult =
	| { ok: true; payload: EnvelopePayload; record: InboxRecord }
	| { ok: false; reason: string };

export interface GateOptions {
	env?: NodeJS.ProcessEnv;
	now?: () => number;
}

export function spacesDir(env: NodeJS.ProcessEnv = process.env): string {
	const root = env.PI_SPACE_ROOT || env.PI_BOSS_ROOT || env.PI_HOME || TREE;
	return join(root, "state", "spaces");
}

export function validSpaceSlug(slug: unknown): slug is string {
	return typeof slug === "string" && /^[a-z0-9][a-z0-9-]{0,30}$/.test(slug);
}

export function isInboxKind(value: unknown): value is InboxKind {
	// Stryker disable next-line ConditionalExpression: equivalent. includes() is strict, so no
	// non-string value ever matches one of the string kinds anyway.
	return typeof value === "string" && (INBOX_KINDS as readonly string[]).includes(value);
}

export function inboxPaths(space: string, env: NodeJS.ProcessEnv = process.env) {
	const dir = join(spacesDir(env), space);
	return {
		dir,
		file: join(dir, INBOX_FILE),
		key: join(dir, KEY_FILE),
		delegations: join(dir, "delegations.json"),
	};
}

export function readInbox(space: string, env: NodeJS.ProcessEnv = process.env): InboxRecord[] {
	if (!validSpaceSlug(space)) return [];
	let raw: string;
	try {
		raw = String(readFileSync(inboxPaths(space, env).file));
	} catch {
		return [];
	}
	const records: InboxRecord[] = [];
	for (const line of raw.split("\n")) {
		// Stryker disable next-line MethodExpression: equivalent. JSON.parse tolerates surrounding
		// whitespace, and a whitespace-only line throws into the catch below either way.
		const trimmed = line.trim();
		// Stryker disable next-line ConditionalExpression: equivalent. An empty line throws in
		// JSON.parse and is skipped by the catch just as continue skips it here.
		if (!trimmed) continue;
		try {
			const value = JSON.parse(trimmed);
			// Stryker disable next-line OptionalChaining: equivalent. A null value throws on .id
			// inside the try and the catch skips it exactly as the optional chain does.
			if (typeof (value as any)?.id === "string") records.push(value as InboxRecord);
		} catch {
			// a half line is not a record
		}
	}
	return records;
}

/** Same space record lookup as the router: the `overleg_session` field names this tab's session. */
// Stryker disable BlockStatement: equivalent. An empty catch falls through to undefined, the same
// answer returning undefined gives on an unreadable or unparsable record.
function readSpaceRecord(path: string): any {
	try {
		return JSON.parse(String(readFileSync(path)));
	} catch {
		return undefined;
	}
}
// Stryker restore BlockStatement

// Stryker disable BlockStatement: equivalent. An empty catch falls through to undefined.
export function sessionFileFor(ctx: any): string | undefined {
	const manager = ctx?.sessionManager;
	// Stryker disable next-line ConditionalExpression: equivalent. A missing manager or method
	// throws inside the try and falls through to the same undefined answer.
	if (!manager || typeof manager.getSessionFile !== "function") return undefined;
	try {
		const file = manager.getSessionFile();
		return typeof file === "string" && file ? file : undefined;
	} catch {
		return undefined;
	}
}
// Stryker restore BlockStatement

export function resolveSpaceForContext(ctx: any, env: NodeJS.ProcessEnv = process.env): string | undefined {
	// Stryker disable next-line StringLiteral: equivalent. The empty default is never a valid slug,
	// and neither is the literal a StringLiteral mutant would put there.
	const named = String(env.PI_SPACE_SLUG || env.PI_SPACE_NAME || "").trim();
	if (validSpaceSlug(named)) return named;
	const dir = spacesDir(env);
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return undefined;
	}
	const sessionFile = sessionFileFor(ctx);
	if (sessionFile) {
		const needle = resolve(sessionFile);
		for (const name of names) {
			const saved = readSpaceRecord(join(dir, name, "space.json"))?.overleg_session;
			if (typeof saved === "string" && saved !== "" && resolve(saved) === needle) return name;
		}
	}
	const rawCwd = ctx?.cwd;
	// Stryker disable next-line StringLiteral: equivalent. The empty fallback and any other
	// non-absolute string never equal resolve(record.project).
	const cwd = typeof rawCwd === "string" && rawCwd ? resolve(rawCwd) : "";
	// Stryker disable next-line ConditionalExpression: equivalent. Without a cwd resolve never runs.
	if (cwd) {
		for (const name of names) {
			const record = readSpaceRecord(join(dir, name, "space.json"));
			if (!record || typeof record.project !== "string" || resolve(record.project) !== cwd) continue;
			// Stryker disable next-line StringLiteral: equivalent. A nullish session basename is ""
			// and "Stryker was here!" is not overleg.jsonl either.
			const overlegFile = basename(sessionFile ?? "") === "overleg.jsonl";
			if (record.overleg || record.overleg_session || overlegFile) return name;
		}
	}
	return undefined;
}

export function isRegisteredSender(sender: unknown, space: string, env: NodeJS.ProcessEnv = process.env): boolean {
	// Stryker disable next-line all: equivalent. A non-string or empty sender still fails the role
	// list and the worker regex below, and the delegation lookups never match it.
	if (typeof sender !== "string" || sender === "") return false;
	if ((INTERNAL_SENDERS as readonly string[]).includes(sender)) return true;
	if (!/^worker:[a-z0-9][a-z0-9-]{0,30}$/.test(sender)) return false;
	const slug = sender.slice("worker:".length);
	const record = readSpaceRecord(inboxPaths(space, env).delegations);
	// Stryker disable next-line ConditionalExpression: equivalent. A JSON primitive still has no
	// own property for the slug and no entry object with a matching slug.
	if (!record || typeof record !== "object" || Array.isArray(record)) return false;
	if (Object.prototype.hasOwnProperty.call(record, slug)) return true;
	return Object.values(record).some((entry: any) => entry && entry.slug === slug);
}

export function markHandled(
	space: string,
	id: string,
	action: string,
	env: NodeJS.ProcessEnv = process.env,
	now: number = Date.now(),
): InboxRecord | undefined {
	if (!validSpaceSlug(space)) return undefined;
	const paths = inboxPaths(space, env);
	let raw: string;
	try {
		raw = String(readFileSync(paths.file));
	} catch {
		return undefined;
	}
	let hit: InboxRecord | undefined;
	const lines: string[] = [];
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const record = JSON.parse(trimmed);
			if (record && record.id === id) {
				record.handled = true;
				record.handled_at = new Date(now).toISOString();
				record.handled_action = action;
				hit = record as InboxRecord;
			}
			lines.push(JSON.stringify(record));
		} catch {
			lines.push(trimmed);
		}
	}
	if (!hit) return undefined;
	mkdirSync(paths.dir, { recursive: true });
	const tmp = `${paths.file}.tmp.${process.pid}`;
	// Stryker disable next-line StringLiteral: equivalent. A hit always pushed its own line, so the
	// empty branch is unreachable.
	writeFileSync(tmp, lines.length ? `${lines.join("\n")}\n` : "");
	renameSync(tmp, paths.file);
	return hit;
}

export function signEnvelope(payload: EnvelopePayload, key: string): string {
	// Stryker disable next-line StringLiteral: equivalent. Buffer.from defaults to utf8.
	const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
	const signature = createHmac("sha256", key).update(`v1:${body}`).digest("hex");
	return `${ENVELOPE_PREFIX}${body}.${signature}`;
}

export function validPayload(value: any): value is EnvelopePayload {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	if (value.v !== 1) return false;
	if (typeof value.id !== "string" || value.id === "") return false;
	if (!validSpaceSlug(value.space)) return false;
	if (!isInboxKind(value.kind)) return false;
	if (typeof value.sender !== "string" || value.sender === "") return false;
	if (typeof value.text !== "string" || value.text.trim() === "") return false;
	if (typeof value.ts !== "string" || value.ts === "") return false;
	if (value.ref !== undefined && typeof value.ref !== "string") return false;
	if (value.state !== undefined && typeof value.state !== "string") return false;
	return true;
}

/**
 * Verify one envelope line against the space's local key, registered sender and inbox record.
 * Every failure is an explicit reason, and the caller routes it as ordinary (human) input.
 */
export function verifyEnvelopeToken(
	text: unknown,
	env: NodeJS.ProcessEnv = process.env,
	expectedSpace?: string,
): VerifyResult {
	if (typeof text !== "string") return { ok: false, reason: "not-text" };
	const trimmed = text.trim();
	if (!trimmed.startsWith(ENVELOPE_PREFIX)) return { ok: false, reason: "not-envelope" };
	const body = trimmed.slice(ENVELOPE_PREFIX.length);
	const parts = body.split(".");
	if (parts.length !== 2) return { ok: false, reason: "malformed" };
	const [encoded, signature] = parts;
	if (!encoded || !/^[0-9a-f]{64}$/i.test(signature)) return { ok: false, reason: "malformed" };
	let payload: any;
	try {
		payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
	} catch {
		return { ok: false, reason: "malformed" };
	}
	if (!validPayload(payload)) return { ok: false, reason: "invalid-payload" };
	if (expectedSpace && payload.space !== expectedSpace) return { ok: false, reason: "wrong-space" };
	const paths = inboxPaths(payload.space, env);
	let key: string;
	try {
		key = String(readFileSync(paths.key)).trim();
	} catch {
		return { ok: false, reason: "no-key" };
	}
	if (!/^[0-9a-f]{64}$/.test(key)) return { ok: false, reason: "bad-key" };
	const expected = createHmac("sha256", key).update(`v1:${encoded}`).digest();
	const given = Buffer.from(signature, "hex");
	if (!timingSafeEqual(given, expected)) return { ok: false, reason: "bad-signature" };
	if (!isRegisteredSender(payload.sender, payload.space, env)) {
		return { ok: false, reason: "unregistered-sender" };
	}
	const record = readInbox(payload.space, env).find((candidate) => candidate.id === payload.id);
	if (!record) return { ok: false, reason: "unknown-record" };
	if (
		record.space !== payload.space ||
		record.kind !== payload.kind ||
		record.sender !== payload.sender ||
		record.text !== payload.text ||
		record.ts !== payload.ts
	) {
		return { ok: false, reason: "record-mismatch" };
	}
	return { ok: true, payload, record };
}

export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const merged: NodeJS.ProcessEnv = { ...process.env };
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) delete merged[key];
		else merged[key] = value;
	}
	return merged;
}

// Stryker disable BlockStatement: equivalent. An empty catch falls through to the ignored false.
function runTodo(args: string[], env: NodeJS.ProcessEnv): boolean {
	try {
		execFileSync(TODO_BIN, args, {
			env: childEnv(env),
			// Stryker disable next-line ArrayDeclaration,StringLiteral: equivalent. The todo CLI
			// verdict is its exit status; these pipe leaves never change it.
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 5000,
			// Stryker disable next-line StringLiteral: equivalent. Nothing reads the decoded stdout.
			encoding: "utf8",
		});
		// Stryker disable next-line BooleanLiteral: equivalent. Callers ignore the return value.
		return true;
	} catch {
		// Stryker disable next-line BooleanLiteral: equivalent. Callers ignore the return value.
		return false;
	}
}
// Stryker restore BlockStatement

export function progressSource(record: { ref?: string; sender?: string }): string {
	return `overleg-progress:${record.ref || record.sender || "unknown"}`;
}

function forwardProgress(record: InboxRecord, env: NodeJS.ProcessEnv): void {
	const source = progressSource(record);
	if (record.state === "done" || record.state === "resolved") {
		runTodo(["auto-resolve", record.space, "--source", source, "--reason", record.text], env);
		return;
	}
	runTodo(
		[
			"add",
			record.space,
			record.text,
			"--why",
			`progress from ${record.sender}`,
			"--source",
			source,
			"--priority",
			// Stryker disable next-line StringLiteral: equivalent. bin/todo defaults an empty
			// --priority to normal.
			"normal",
		],
		env,
	);
}

function presentDecision(record: InboxRecord, env: NodeJS.ProcessEnv): void {
	runTodo(
		[
			"add",
			record.space,
			record.text,
			"--why",
			`decision question from ${record.sender}`,
			"--source",
			`decision-question:${record.ref || record.id}`,
			"--priority",
			"high",
		],
		env,
	);
}

function notify(ctx: any, text: string, level: string = "info"): void {
	const fn = ctx?.ui?.notify;
	if (typeof fn === "function") fn.call(ctx.ui, text, level);
}

function processRecord(record: InboxRecord, ctx: any, env: NodeJS.ProcessEnv): string {
	switch (record.kind) {
		case "receipt":
			// Silent on purpose: no acknowledgment, no reply, no notice.
			return "silent";
		case "progress":
			forwardProgress(record, env);
			return "todo";
		case "pr":
			notify(ctx, `overleg-status: PR from ${record.sender}: ${record.text}`);
			return "reported";
		case "error":
			notify(ctx, `overleg-status: error from ${record.sender}: ${record.text}`, "warning");
			return "reported";
		case "decision_question":
			notify(ctx, `overleg-status: decision needed from ${record.sender}: ${record.text}`, "warning");
			presentDecision(record, env);
			return "presented";
	}
}

/**
 * Handle one input event if it is a verified internal status envelope. Returns `null` for anything
 * else (including every invalid/forged envelope), so the caller leaves it to normal routing.
 */
export function handleStatusInput(
	event: any,
	ctx: any,
	options: GateOptions = {},
): { handled: true; kind: InboxKind; id: string; action: string } | null {
	const env = options.env ?? process.env;
	// Stryker disable next-line StringLiteral: equivalent. Any replacement text is not the
	// envelope prefix, so it returns null exactly as "" does.
	const text = typeof event?.text === "string" ? event.text : "";
	// Stryker disable next-line ConditionalExpression: equivalent. Without this fast path,
	// verifyEnvelopeToken rejects the same non-envelope text and returns null.
	if (!text.trim().startsWith(ENVELOPE_PREFIX)) return null;
	const space = resolveSpaceForContext(ctx, env);
	if (!space) return null;
	const verdict = verifyEnvelopeToken(text, env, space);
	if (!verdict.ok) return null;
	const { record } = verdict;
	if (record.handled) {
		return { handled: true, kind: record.kind, id: record.id, action: "already_handled" };
	}
	const action = processRecord(record, ctx, env);
	const nowMs = (options.now ?? Date.now)();
	markHandled(record.space, record.id, action, env, nowMs);
	return { handled: true, kind: record.kind, id: record.id, action };
}

/**
 * Loaded as a pi extension: the gate itself is wired by overleg-router.ts. pi's loader refuses
 * to start when an extension file has no callable default export, so this factory must exist
 * even though it registers nothing itself. Pinned by scripts/tests/test-extension-load.sh.
 */
export default function overlegStatusGate(): void {}
