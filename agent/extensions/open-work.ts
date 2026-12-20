/**
 * Open work — the prompt names what is unfinished, every turn, until it is finished.
 *
 * Why this exists. Twice in one session the boss read `bin/delegate status` as `reported`, stopped,
 * and left a branch unpublished until a person noticed. The rule was in `AGENTS.md` and in context,
 * and was skipped anyway: a rule you have to remember is not a control. So the check becomes part of
 * the prompt instead of part of the advice — one line per open item, and nothing at all when
 * nothing is open.
 *
 *   worker <slug>: <word>, report at <path> — next: bin/delegate finish <slug>
 *   PR #<n> (<owner/name>): <rollup>, <mergeable|conflicts> — next: gh pr view <n> -R <owner/name>
 *
 * The repository is carried with the number. A number alone means nothing to `gh` outside the repo
 * that owns it: the probe used to run in whatever checkout the agent sat in and printed GitHub's
 * GraphQL refusal in the pane at every start. The row `delegate finish` writes keeps its `repo`,
 * and a space's `space.json` names the remote for a row that does not.
 *
 * The worker word is not guessed here. It is `bin/delegate status --json`'s own word, so the line
 * and `delegate list` can never disagree about the same worker (`bin/delegate` is the one place
 * that word is computed). That call is only made for a worker whose report file exists at all, so a
 * turn with no workers costs one directory read and no process at all.
 *
 * Neither call is made on the turn's own path. `pi` awaits `before_agent_start` before it emits the
 * user's message, so a child process there is a delay between Enter and the bubble (measured:
 * 1011–1036 ms per turn, 3× `delegate status` plus 13× `gh`). The turn reads the caches — the same
 * minute-long ttl as `gh`'s answers, in `state/cache/worker-status.json` and `state/cache/open-prs.json`
 * — and `refreshOpenWork` asks the questions beside the turn, one refresh per state at a time.
 *
 * The PR half costs nothing until a pull request is already known to be open: `delegate finish`
 * records `{"pr":n,"sha":…}` in the space's decisions when it publishes, and only those numbers are
 * asked of `gh`, with the answer cached for a minute (`state/cache/open-prs.json`). A merged or
 * closed pull request is cached for a day and never produces a line again.
 *
 * Radar basis: #20 stateful guardrails — a rule that lives in prose is not a control; the state has
 * to be read from the record and pushed in front of the agent on every turn.
 */
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const TREE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FRESH_MS = 60_000;
const TERMINAL_MS = 24 * 3600_000;
const BOM = 0xfeff;

/** The checkout this lives in, resolved exactly the way `bin/delegate` resolves its root. */
export function piRoot(): string {
	return (
		process.env.PI_BOSS_ROOT ||
		process.env.PI_MASTER_ROOT ||
		process.env.PI_HOME ||
		TREE
	);
}

export interface Probe {
	/** `<root>/state` — the record every line is read from. */
	state: string;
	/** `<root>/bin/delegate` — the one tool that decides a worker's state word. */
	delegate: string;
	run(cmd: string, args: string[]): string;
	now?: () => number;
}

/** The same probe, asked without a blocking child: the background refresh runs on this one. */
export interface AsyncProbe {
	state: string;
	delegate: string;
	now?: () => number;
	run(cmd: string, args: string[]): Promise<string>;
}

interface Worker {
	slug: string;
	report: string;
}

/**
 * A record file's text, or `""` when it cannot be read. A leading BOM is dropped: a record saved by
 * an editor that writes one still has to parse, and `JSON.parse` refuses the BOM itself.
 */
export function readText(file: string): string {
	try {
		const text = readFileSync(file, "utf8");
		return text.charCodeAt(0) === BOM ? text.slice(1) : text;
	} catch {
		return "";
	}
}

/** The spaces under `state`, or none when the state has no `spaces/` yet. */
function spaceNames(state: string): string[] {
	try {
		return readdirSync(join(state, "spaces"));
	} catch {
		return [];
	}
}

/** Every delegations record worth reading: the state's own, then one per space. */
export function delegationFiles(state: string): string[] {
	const files = [join(state, "delegations.json")];
	for (const space of spaceNames(state)) files.push(join(state, "spaces", space, "delegations.json"));
	return files;
}

/** A report's size in bytes, 0 when there is no such file. */
export function reportSize(file: string): number {
	let size: number;
	try {
		size = statSync(file).size;
	} catch {
		size = 0;
	}
	return size;
}

/** Every worker whose report file exists and is not empty — the only ones worth a status call. */
export function workersWithReports(state: string): Worker[] {
	const out: Worker[] = [];
	for (const file of delegationFiles(state)) {
		const text = readText(file);
		let entries: Record<string, any>;
		try {
			entries = JSON.parse(text);
		} catch {
			continue;
		}
		for (const [slug, entry] of Object.entries(entries)) {
			if (!slug || !entry || typeof entry !== "object") continue;
			const report =
				typeof entry.report === "string" && entry.report
					? entry.report
					: join(dirname(file), "reports", `${slug}.md`);
			if (reportSize(report) > 0) out.push({ slug, report });
		}
	}
	return out;
}

/** `bin/delegate status`'s answer, read from its last printed line. */
function parseStatus(out: string, fallbackReport: string): { word: string; report: string } {
	try {
		const lines = out.trim().split("\n");
		const parsed = JSON.parse(lines[lines.length - 1]);
		return { word: String(parsed.status ?? ""), report: String(parsed.report || fallbackReport) };
	} catch {
		return { word: "", report: fallbackReport };
	}
}

/** The word `bin/delegate status` gives a worker, and the report it names. */
export function statusWord(probe: Probe, slug: string, report: string): { word: string; report: string } {
	try {
		return parseStatus(probe.run(probe.delegate, ["status", slug, "--json"]), report);
	} catch {
		return { word: "", report };
	}
}

/** The same word, asked without blocking the caller: the background refresh's path. */
export async function statusWordAsync(probe: AsyncProbe, slug: string, report: string): Promise<{ word: string; report: string }> {
	try {
		return parseStatus(await probe.run(probe.delegate, ["status", slug, "--json"]), report);
	} catch {
		return { word: "", report };
	}
}

interface PrCandidate {
	pr: number;
	/** `owner/name` of the repository that owns the number: `gh -R` needs it, the cwd cannot say it. */
	repo: string;
}

/**
 * `owner/name` from a remote url or a bare slug — the shape `gh -R` takes, `""` when it cannot be
 * one. A probe without a repo is a probe in the wrong repository: the number is global to GitHub
 * only within a repo, so `gh pr view 262` in a checkout that does not own it answers with an error
 * that lands in the pane.
 */
export function repoSlug(remote: unknown): string {
	if (typeof remote !== "string") return "";
	// A `.git` suffix and the slashes around it are not part of `owner/name`.
	let url = remote.trim().replace(/\.git\/*$/i, "").replace(/\/+$/, "");
	if (url.includes("://")) {
		// The scheme and the authority — `user@`, a port, the host — are both before the first
		// "/" that follows the scheme, so what follows that slash is the owner/name.
		url = url.slice(url.indexOf("://") + 3);
		url = url.slice(url.indexOf("/") + 1);
	} else if (url.includes("@")) {
		// The scp form, `git@host:owner/name`: the owner/name follows the colon, and an `@` with
		// no colon at all names no repository.
		const colon = url.indexOf(":");
		if (colon === -1) return "";
		url = url.slice(colon + 1);
	}
	const parts = url.split("/");
	if (parts.length !== 2 || !parts[0] || !parts[1]) return "";
	return url;
}

/** A decisions file and the space that owns it: the space's `space.json` names its remote. */
export interface DecisionSource {
	file: string;
	space: string;
}

/** Every decisions file worth reading: the state's own, then one per space. */
export function decisionSources(state: string): DecisionSource[] {
	const out: DecisionSource[] = [{ file: join(state, "decisions.jsonl"), space: "" }];
	for (const space of spaceNames(state)) {
		out.push({ file: join(state, "spaces", space, "state", "decisions.jsonl"), space });
	}
	return out;
}

export function decisionFiles(state: string): string[] {
	return decisionSources(state).map((source) => source.file);
}

/** The `owner/name` a space's record names, or `""` when the record has no remote. */
function spaceRepo(state: string, space: string): string {
	if (!space) return "";
	try {
		const record = JSON.parse(readText(join(state, "spaces", space, "space.json")));
		// `JSON.parse("null")` answers `null`, and the property read that throws lands in the catch
		// below that answers the same `""`.
		// Stryker disable next-line OptionalChaining: equivalent, see above
		return repoSlug(record?.remote);
	} catch {
		return "";
	}
}

/**
 * Every pull request `delegate finish` recorded as published, smallest number first, each with the
 * repository that owns it. A row that names neither a repo nor a space with a remote is skipped: a
 * guess here is the wrong-repo probe this file exists to stop, not a line.
 */
export function prCandidates(state: string): PrCandidate[] {
	const seen = new Map<string, PrCandidate>();
	for (const { file, space } of decisionSources(state)) {
		const fromSpace = spaceRepo(state, space);
		for (const line of readText(file).split("\n")) {
			let row: any;
			try {
				row = JSON.parse(line);
			} catch {
				continue;
			}
			const pr = Number(row.pr);
			if (!Number.isInteger(pr) || pr <= 0) continue;
			const repo = repoSlug(row.repo) || fromSpace;
			if (!repo) continue;
			seen.set(`${repo}#${pr}`, { pr, repo });
		}
	}
	return [...seen.values()].sort((a, b) => a.pr - b.pr || a.repo.localeCompare(b.repo));
}

interface PrFact {
	checkedAt: number;
	state: string;
	mergeable: string;
	rollup: string;
}

export function cacheFile(state: string): string {
	return join(state, "cache", "open-prs.json");
}

export interface StatusFact {
	checkedAt: number;
	word: string;
	report: string;
}

/** The worker words live beside the pull requests' answers: one cache each, same state dir. */
export function statusCacheFile(state: string): string {
	return join(state, "cache", "worker-status.json");
}

function readJsonFile(file: string): any {
	try {
		return JSON.parse(readText(file));
	} catch {
		return {};
	}
}

function writeJsonFile(file: string, value: unknown): void {
	try {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, `${JSON.stringify(value)}\n`);
	} catch {
		// A cache that cannot be written is a repeated probe, never a missing line.
	}
}

export function readCache(state: string): Record<string, PrFact> {
	return readJsonFile(cacheFile(state));
}

export function writeCache(state: string, cache: Record<string, PrFact>): void {
	writeJsonFile(cacheFile(state), cache);
}

export function readStatusCache(state: string): Record<string, StatusFact> {
	return readJsonFile(statusCacheFile(state));
}

export function writeStatusCache(state: string, cache: Record<string, StatusFact>): void {
	writeJsonFile(statusCacheFile(state), cache);
}

/**
 * `gh pr view`'s answer, cached under `<repo>#<pr>`: a minute for an open pull request, a day once
 * it is settled. A cache written by the numeric key of an earlier version is not read — the number
 * alone never said which repo answered it, so it was never known in the first place.
 */
/** Whether a cached pull-request answer is still inside its ttl: a minute open, a day settled. */
export function prFresh(known: PrFact | undefined, now: number): boolean {
	if (!known) return false;
	const terminal = known.state === "MERGED" || known.state === "CLOSED";
	const ttl = terminal ? TERMINAL_MS : FRESH_MS;
	return now - known.checkedAt < ttl;
}

export function ghArgs(pr: number, repo: string): string[] {
	return ["pr", "view", String(pr), "-R", repo, "--json", "number,state,mergeable,statusCheckRollup"];
}

function prFactFrom(now: number, parsed: any): PrFact {
	return {
		checkedAt: now,
		state: String(parsed?.state ?? ""),
		mergeable: String(parsed?.mergeable ?? ""),
		rollup: rollupWord(parsed?.statusCheckRollup),
	};
}

export function prFact(probe: Probe, pr: number, repo: string, cache: Record<string, PrFact>): PrFact | undefined {
	const now = probe.now?.() ?? Date.now();
	const key = `${repo}#${pr}`;
	const known = cache[key];
	if (prFresh(known, now)) return known;
	let parsed: any;
	try {
		parsed = JSON.parse(probe.run("gh", ghArgs(pr, repo)));
	} catch {
		return known;
	}
	const fact = prFactFrom(now, parsed);
	cache[key] = fact;
	return fact;
}

/** The rollup in one word: red if any check failed, pending while any is unfinished, else green. */
export function rollupWord(checks: any): string {
	if (!Array.isArray(checks) || checks.length === 0) return "no checks";
	let pending = false;
	for (const check of checks) {
		const conclusion = String(check?.conclusion ?? "").toUpperCase();
		const state = String(check?.state ?? "").toUpperCase();
		const status = String(check?.status ?? "").toUpperCase();
		if (["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "ERROR"].includes(conclusion) ||
			["FAILURE", "ERROR"].includes(state)) {
			return "red";
		}
		if (!conclusion && !state && !status) {
			// A check with nothing in it yet has not succeeded; it is still on its way.
			pending = true;
			continue;
		}
		if ((status && status !== "COMPLETED") || (state && state !== "SUCCESS")) {
			pending = true;
		}
	}
	return pending ? "pending" : "green";
}

export function mergeableWord(mergeable: string): string {
	const word = mergeable.toUpperCase();
	if (word === "MERGEABLE") return "mergeable";
	if (word === "CONFLICTING") return "conflicts";
	return "unknown";
}

export function workerLine(slug: string, report: string): string {
	return `worker ${slug}: reported, report at ${report} — next: bin/delegate finish ${slug}`;
}

export function prLine(pr: number, repo: string, fact: PrFact): string {
	return `PR #${pr} (${repo}): ${fact.rollup}, ${mergeableWord(fact.mergeable)} — next: gh pr view ${pr} -R ${repo}`;
}

function isOpenPr(fact: PrFact): boolean {
	return fact.state !== "MERGED" && fact.state !== "CLOSED";
}

/** The lines one turn gets: one per open item, and nothing when nothing is open. */
export function openLines(probe: Probe): string[] {
	const lines: string[] = [];
	for (const worker of workersWithReports(probe.state)) {
		const fact = statusWord(probe, worker.slug, worker.report);
		if (fact.word === "reported") lines.push(workerLine(worker.slug, fact.report));
	}
	const candidates = prCandidates(probe.state);
	const cache = readCache(probe.state);
	let touched = false;
	for (const { pr, repo } of candidates) {
		const fact = prFact(probe, pr, repo, cache);
		if (!fact) continue;
		touched = true;
		if (isOpenPr(fact)) lines.push(prLine(pr, repo, fact));
	}
	if (touched) writeCache(probe.state, cache);
	return lines;
}

/**
 * The lines a turn gets from the caches alone: no child process, no waiting. A line can be one turn
 * old, and `refreshOpenWork` catches it up while the turn is already on its way.
 */
export function cachedLines(state: string): string[] {
	const lines: string[] = [];
	const statuses = readStatusCache(state);
	for (const worker of workersWithReports(state)) {
		const fact = statuses[worker.slug];
		if (fact && fact.word === "reported") lines.push(workerLine(worker.slug, fact.report || worker.report));
	}
	const cache = readCache(state);
	for (const { pr, repo } of prCandidates(state)) {
		const fact = cache[`${repo}#${pr}`];
		if (fact && isOpenPr(fact)) lines.push(prLine(pr, repo, fact));
	}
	return lines;
}

/** A pull request's answer, asked of `gh` without blocking the caller. */
export async function prFactAsync(probe: AsyncProbe, pr: number, repo: string, now: number): Promise<PrFact | undefined> {
	let parsed: any;
	try {
		parsed = JSON.parse(await probe.run("gh", ghArgs(pr, repo)));
	} catch {
		return undefined;
	}
	return prFactFrom(now, parsed);
}

/** One refresh per state at a time: a turn never stacks a second probe on a probe still running. */
const refreshing = new Set<string>();

/**
 * Catch both caches up off the turn's path. One refresh at a time per state, both caches written
 * once at the end, and a failed call leaves the old answer in place rather than an empty line.
 */
export async function refreshOpenWork(probe: AsyncProbe): Promise<void> {
	if (refreshing.has(probe.state)) return;
	refreshing.add(probe.state);
	try {
		const now = probe.now?.() ?? Date.now();
		const statuses = readStatusCache(probe.state);
		const kept: Record<string, StatusFact> = {};
		for (const worker of workersWithReports(probe.state)) {
			const known = statuses[worker.slug];
			if (known && now - known.checkedAt < FRESH_MS) {
				kept[worker.slug] = known;
				continue;
			}
			kept[worker.slug] = { checkedAt: now, ...(await statusWordAsync(probe, worker.slug, worker.report)) };
		}
		writeStatusCache(probe.state, kept);
		const cache = readCache(probe.state);
		let touched = false;
		for (const { pr, repo } of prCandidates(probe.state)) {
			const key = `${repo}#${pr}`;
			if (prFresh(cache[key], now)) continue;
			const fact = await prFactAsync(probe, pr, repo, now);
			if (!fact) continue;
			cache[key] = fact;
			touched = true;
		}
		if (touched) writeCache(probe.state, cache);
	} finally {
		refreshing.delete(probe.state);
	}
}

/** The checkout's own probe: `bin/delegate` for the word, `gh` for the pull request. */
export function defaultProbe(): Probe {
	const root = piRoot();
	return {
		state: join(root, "state"),
		delegate: join(root, "bin", "delegate"),
		run(cmd, args) {
			// stderr is piped and dropped: a probe that fails has nothing to say in the pane. `gh`
			// prints its GraphQL refusal for a number the cwd does not own, and execFileSync's
			// default hands that text to the parent, at every agent start, in every space.
			return execFileSync(cmd, args, {
				stdio: ["ignore", "pipe", "pipe"],
				encoding: "utf8",
				timeout: 5000,
			});
		},
	};
}

/** The checkout's own probe, with a child that never blocks the turn: the background refresh. */
export function defaultAsyncProbe(): AsyncProbe {
	const root = piRoot();
	return {
		state: join(root, "state"),
		delegate: join(root, "bin", "delegate"),
		run(cmd, args) {
			return new Promise((resolveText, reject) => {
				// Stryker disable next-line ObjectLiteral: `{}` differs only in the 5 s timeout,
				// because execFile's own default encoding is utf8, and no test can afford a child
				// that hangs for five seconds.
				execFile(cmd, args, { encoding: "utf8", timeout: 5000 }, (error, stdout) => {
					if (error) reject(error);
					else resolveText(stdout);
				});
			});
		},
	};
}

export default function openWork(pi: ExtensionAPI) {
	pi.on("before_agent_start", (event) => {
		// The caches answer the turn and nothing here waits for a child: pi emits the user's own
		// message only after this handler returns, so a probe on this path is a delay between
		// Enter and the bubble. The refresh runs beside the turn and the next turn reads it.
		const probe = defaultAsyncProbe();
		const lines = cachedLines(probe.state);
		void refreshOpenWork(probe);
		if (lines.length === 0) return;
		return { systemPrompt: `${event.systemPrompt}\n\n${lines.join("\n")}` };
	});
}
