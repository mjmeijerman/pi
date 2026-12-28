/**
 * usage — the one place a model call gets recorded.
 *
 * Both decision paths write here: bin/jev.mjs (the TypeSafe decision model, kind "jev") and
 * bin/local-run.mjs (the local worker on ollama, kind "local-run"). It is the file that answers
 * "is the model actually used, and how fast does it answer" without inferring it from the absence
 * of something else.
 *
 * One JSON object per call, appended to state/usage.jsonl:
 *
 *   ts          ISO timestamp of when the call started
 *   kind        "jev" | "local-run"
 *   command     jev's subcommand (ask, permit, route, mode, count, thinking, plan) or "run"
 *   model       the model id that actually answered (jev: from bin/jev-model.mjs and the
 *               response; local-run: from bin/local-model.mjs)
 *   latency_ms  wall time from before the request to after the answer (or the failure)
 *   ok          did the model answer at all
 *   error       one class word when ok is false: unreachable, http, auth, no-key, empty,
 *               non-json, malformed, usage
 *   context     the caller's slug or context when it has one (PI_BOSS_CONTEXT), else null
 *   task        the task text, clipped to 200 characters and redacted
 *
 * What is deliberately not logged: environment variables, credentials, endpoints with user
 * info, and the full task text. A task can be long and can contain anything a person typed,
 * so only the first 200 characters survive, after the cheap redaction below. Recording must
 * never break the call it records: a failed write is swallowed.
 *
 * logDecision is the second, smaller writer: jev's permit answers go into state/decisions.jsonl in
 * the same row shape `delegate` writes, because a sandbox permission is a decision with a
 * consequence and a decision that is answered but never logged has no scorecard row at all. It
 * lives here so the decisions path is resolved in one place, and it swallows its own failures for
 * the same reason logUsage does.
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

export const TASK_LIMIT = 200;

const ROOT =
	process.env.PI_BOSS_ROOT ||
	process.env.PI_MASTER_ROOT ||
	path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const USAGE_FILE = path.join(ROOT, "state", "usage.jsonl");
export const DECISIONS_FILE = path.join(ROOT, "state", "decisions.jsonl");

// Cheap redaction: key-shaped tokens and Authorization headers go, everything else stays. It
// is a guard against the obvious accident, not a classification of what is secret.
const REDACTIONS = [
	/\b(sk|rk|pk|ghp|gho|ghs|xox[baprs])[-_][A-Za-z0-9_-]{8,}/g,
	/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
	/\b(api[_-]?key|token|secret|password|passwd|pwd)\s*[=:]\s*\S+/gi,
];

/** clipTask — one line, at most TASK_LIMIT characters, key-shaped values redacted. */
export function clipTask(text) {
	let out = String(text || "").replace(/\s+/g, " ").trim();
	for (const re of REDACTIONS) out = out.replace(re, "[redacted]");
	if (out.length > TASK_LIMIT) out = `${out.slice(0, TASK_LIMIT - 1)}…`;
	return out;
}

/**
 * logUsage — append one call record. Never throws: a logging failure must not fail the call
 * it was recording, and a workspace without a writable state/ directory is not an error worth
 * stopping the model for.
 */
export function logUsage({ kind, command, model, started, latency_ms, ok, error, context, task }) {
	const line = {
		ts: new Date(started ?? Date.now()).toISOString(),
		kind: String(kind || "unknown"),
		command: String(command || ""),
		model: String(model || ""),
		latency_ms: Math.max(0, Math.round(Number(latency_ms) || 0)),
		ok: Boolean(ok),
		error: ok ? null : String(error || "unknown"),
		context: context ? clipTask(context) : null,
		task: clipTask(task),
	};
	try {
		fs.mkdirSync(path.dirname(USAGE_FILE), { recursive: true });
		fs.appendFileSync(USAGE_FILE, `${JSON.stringify(line)}\n`);
	} catch {
		// Deliberate no-op; see the docstring.
	}
	return line;
}

/** context — the caller's slug or context, passed down the environment, never invented. */
export function context() {
	return process.env.PI_BOSS_CONTEXT || "";
}

/**
 * logDecision — append one decision row, in the shape `delegate spawn` writes: the answer, the
 * reason, whether a person overruled jev, the slug, and jev's own answer. `extra` is merged last
 * for a row that carries evidence of its own (a confidence, a sha). Never throws.
 */
export function logDecision({ command, task, decision, reason, overridden = false, slug, jev, extra }) {
	const line = {
		timestamp: new Date().toISOString(),
		command: String(command || ""),
		task: clipTask(task),
		decision: decision === undefined || decision === null ? null : String(decision),
		reason: reason ? clipTask(reason) : null,
		overridden: overridden === true,
		slug: slug || "",
	};
	if (jev !== undefined && jev !== null && jev !== "") line.jev = String(jev);
	if (extra && typeof extra === "object") Object.assign(line, extra);
	try {
		fs.mkdirSync(path.dirname(DECISIONS_FILE), { recursive: true });
		fs.appendFileSync(DECISIONS_FILE, `${JSON.stringify(line)}\n`);
	} catch {
		// Deliberate no-op; see the docstring.
	}
	return line;
}

/**
 * The model catalogues are the only place a USD rate lives (per million tokens). Read, never
 * written: an absent catalogue or model means the rate is unknown, never 0.
 */
export const RATE_FILES = ["agent/models.json", "agent/models-store.json"];

const finiteNonNeg = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
const roundUsd = (v) => Math.round(v * 1e10) / 1e10;

/**
 * loadModelRates — model id (and provider/model) to {input, output, cacheRead, cacheWrite} in USD
 * per million tokens, read from the Pi model catalogue. Missing files are skipped; no estimate.
 */
export function loadModelRates(root = ROOT) {
	const rates = new Map();
	const add = (models, provider) => {
		if (!Array.isArray(models)) return;
		for (const model of models) {
			if (!model || typeof model !== "object") continue;
			const id = typeof model.id === "string" ? model.id : "";
			const cost = model.cost && typeof model.cost === "object" && !Array.isArray(model.cost) ? model.cost : null;
			if (!id || !cost) continue;
			const rate = {
				input: finiteNonNeg(cost.input),
				output: finiteNonNeg(cost.output),
				cacheRead: finiteNonNeg(cost.cacheRead),
				cacheWrite: finiteNonNeg(cost.cacheWrite),
			};
			if (Object.values(rate).every((v) => v === null)) continue;
			if (provider) rates.set(`${provider}/${id}`, rate);
			rates.set(id, rate);
		}
	};
	for (const rel of RATE_FILES) {
		let doc;
		try {
			doc = JSON.parse(fs.readFileSync(path.join(root, rel), "utf8"));
		} catch {
			continue;
		}
		if (!doc || typeof doc !== "object") continue;
		const providers = doc.providers && typeof doc.providers === "object" ? doc.providers : doc;
		for (const [name, entry] of Object.entries(providers)) {
			if (entry && typeof entry === "object" && Array.isArray(entry.models)) add(entry.models, name);
		}
	}
	return rates;
}

/** rateForModel — provider/model first, then the bare id; null when the catalogue has none. */
export function rateForModel(rates, model, provider) {
	if (!rates || typeof model !== "string" || !model) return null;
	if (provider && rates.has(`${provider}/${model}`)) return rates.get(`${provider}/${model}`);
	if (rates.has(model)) return rates.get(model);
	for (const [key, value] of rates) {
		if (key.endsWith(`/${model}`)) return value;
	}
	return null;
}

/**
 * costOfUsage — one usage reading as USD, with its source. A logged `usage.cost` (total or its
 * parts) wins; tokens times the model rate is the fallback; anything incomplete is unknown (null),
 * never 0. `reason` names what is missing when the answer is unknown.
 */
export function costOfUsage(usage, { model, provider, rates } = {}) {
	if (!usage || typeof usage !== "object") return { usd: null, source: "unknown", reason: "no usage record" };
	const cost = usage.cost && typeof usage.cost === "object" && !Array.isArray(usage.cost) ? usage.cost : null;
	if (cost) {
		const total = finiteNonNeg(cost.total);
		if (total !== null) return { usd: total, source: "logged" };
		const parts = ["input", "output", "cacheRead", "cacheWrite"].map((key) => finiteNonNeg(cost[key]));
		if (parts.some((v) => v !== null)) {
			return { usd: roundUsd(parts.reduce((sum, v) => sum + (v || 0), 0)), source: "logged" };
		}
	}
	const keys = ["input", "output", "cacheRead", "cacheWrite"];
	const tokens = {};
	for (const key of keys) tokens[key] = finiteNonNeg(usage[key]);
	if (keys.every((key) => tokens[key] === null)) {
		return { usd: null, source: "unknown", reason: "no tokens or logged cost" };
	}
	const missing = keys.filter((key) => tokens[key] === null);
	if (missing.length) {
		return { usd: null, source: "unknown", reason: `missing token count: ${missing.join(", ")}` };
	}
	const rate = rateForModel(rates, model, provider);
	if (!rate) return { usd: null, source: "unknown", reason: `no rate for model ${model || "unknown"}` };
	let usd = 0;
	for (const key of keys) {
		const perMillion = finiteNonNeg(rate[key]);
		if (perMillion === null) {
			return { usd: null, source: "unknown", reason: `no ${key} rate for model ${model || "unknown"}` };
		}
		usd += (tokens[key] / 1_000_000) * perMillion;
	}
	return { usd: roundUsd(usd), source: "rates" };
}

/**
 * dedupeRows — drop exact duplicate JSONL rows, keeping the first. A replayed/crash-duplicated
 * usage or decision line is counted once; the number dropped is returned, never hidden.
 */
export function dedupeRows(rows) {
	const list = Array.isArray(rows) ? rows : [];
	const seen = new Set();
	const out = [];
	for (const row of list) {
		const key = JSON.stringify(row);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(row);
	}
	return { rows: out, duplicates: list.length - out.length };
}

/** formatUsd — a known cost as USD, anything else as the word unknown (never 0). */
export function formatUsd(value) {
	if (typeof value !== "number" || !Number.isFinite(value)) return "unknown";
	return `$${(Math.round(value * 1e6) / 1e6).toFixed(6)}`;
}

/**
 * readSessionUsage — stream one Pi session JSONL and sum its recorded model usage. Only numeric
 * usage fields, model names and timestamps are kept: message content, tool output and prompts are
 * never stored or returned. Each entry counts once, deduplicated by its entry id and responseId
 * (repeat reads and replayed lines therefore cannot double-count a task's cost). A missing file
 * or a call without a logged cost and without a usable rate is unknown (usd null), never 0.
 */
export async function readSessionUsage(file, rates) {
	const out = {
		exists: false,
		calls: 0,
		duplicates: 0,
		unreadable: 0,
		known_usd: 0,
		unknown_calls: 0,
		sources: { logged: 0, rates: 0, unknown: 0 },
		models: [],
		tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		last_activity: null,
		reason: null,
	};
	if (typeof file !== "string" || !file) return { ...out, reason: "no session path" };
	let stat;
	try {
		stat = fs.statSync(file);
	} catch {
		return { ...out, reason: "session file missing" };
	}
	if (!stat.isFile()) return { ...out, reason: "session path is not a file" };
	out.exists = true;
	const entryIds = new Set();
	const responseIds = new Set();
	const rl = readline.createInterface({
		input: fs.createReadStream(file, { encoding: "utf8" }),
		crlfDelay: Infinity,
	});
	try {
		for await (const line of rl) {
			if (!line.trim()) continue;
			let entry;
			try {
				entry = JSON.parse(line);
			} catch {
				out.unreadable++;
				continue;
			}
			if (!entry || typeof entry !== "object") {
				out.unreadable++;
				continue;
			}
			if (typeof entry.timestamp === "string" && (!out.last_activity || entry.timestamp > out.last_activity)) {
				out.last_activity = entry.timestamp;
			}
			if (entry.type !== "message") continue;
			const message = entry.message;
			if (!message || typeof message !== "object" || message.role !== "assistant") continue;
			if (!message.usage || typeof message.usage !== "object") continue;
			const entryId = typeof entry.id === "string" && entry.id ? entry.id : null;
			const responseId = typeof message.responseId === "string" && message.responseId ? message.responseId : null;
			if ((entryId && entryIds.has(entryId)) || (responseId && responseIds.has(responseId))) {
				out.duplicates++;
				continue;
			}
			if (entryId) entryIds.add(entryId);
			if (responseId) responseIds.add(responseId);
			out.calls++;
			const model = typeof message.model === "string" ? message.model : null;
			const provider = typeof message.provider === "string" ? message.provider : null;
			if (model && !out.models.includes(model)) out.models.push(model);
			for (const key of ["input", "output", "cacheRead", "cacheWrite"]) {
				const value = finiteNonNeg(message.usage[key]);
				if (value !== null) out.tokens[key] += value;
			}
			const cost = costOfUsage(message.usage, { model, provider, rates });
			out.sources[cost.source]++;
			if (cost.usd === null) out.unknown_calls++;
			else out.known_usd += cost.usd;
		}
	} catch {
		out.reason = "session unreadable";
	}
	out.known_usd = roundUsd(out.known_usd);
	return out;
}
