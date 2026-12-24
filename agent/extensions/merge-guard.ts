/**
 * Merge guard — landing changes is the user's decision, not the agent's.
 *
 * One exception is verified here and no other: a pull request the body marks
 * `Review tier: Low` may be merged without asking when every check on it finished
 * green, GitHub reports `MERGEABLE`, and the prose review has no finding left
 * open. Medium and High still need the user's explicit permission through
 * `/mergeguard allow`, and High is never auto-merged. Dismissing a stale
 * changes-requested review is not a merge and is left alone, and the refusal
 * names that command.
 *
 * The gate fails closed: an unreadable body, no tier, a pending or red check, a
 * rollup with no checks, a pull request that is not `MERGEABLE`, a prose-review
 * finding nobody answered, a prose review that cannot be read, or any `gh`
 * answer that cannot be parsed all block the merge with the reason.
 *
 * Still blocked: any push whose target is the main branch or the branch HEAD is
 * already on, and any commit or merge made *while on* the main branch. Everything
 * else about git and gh stays available: branching, committing on a feature
 * branch, pushing it, opening a PR.
 *
 * A pull is not a landing. `git pull` fetches and fast-forwards; it writes nothing
 * to the remote and merges no reviewed change into main, so it stays open on
 * main — and the merge refusal says so, because pulling the remote is exactly
 * what a boss waiting on a merge should do instead.
 *
 * Also blocked: `git stash` in its saving and deleting forms. A stash empties a
 * tree another session is still working in, and `delegate` tells the agent to
 * run exactly that when it refuses a spawn on a dirty main — the clean main it
 * wants is one `git worktree add … origin/main` away. `stash list`, `show`,
 * `pop`, `apply` and `branch` stay open, because restoring work must never be
 * blocked.
 *
 * The branch rule judges the repository the command actually targets, not the
 * session's cwd: `git -C /path commit` and `cd /path && git commit` are decided
 * by the branch `/path` is on. A command that names no directory falls back to
 * the session cwd, and a path that is not a repository or sits on a detached
 * HEAD is never reported as a main commit.
 *
 * Matching is per command segment, after heredoc bodies are dropped: a commit
 * message or a PR body that happens to mention `gh pr merge` or `--base main`
 * is text, not a landing.
 *
 * Unlock for one merge command with `/mergeguard allow` after the user has said
 * yes. The allowance survives unrelated commands and is revoked by a new session.
 * Dry runs and `--help` are not blocked.
 *
 * A space may turn the guard off in its own record: `state/spaces/<slug>/guards.json` with
 * `"merge_guard": false` lets every landing through in that space without a word, for the
 * Boss and its workers alike. No file, `true` or a missing key is exactly today's guard, and
 * a broken file is no override.
 *
 * Radar basis: #17 risk-tiered human oversight, #42 human-in-the-loop theater —
 * the oversight follows the risk tier: full gates for Low, a person for Medium/High,
 * and an unreadable tier or gate never passes as Low.
 */
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { readGuards, resolveSpace } from "./space-guards.ts";
import { spacesDir } from "./space-rules.ts";

/** The names a default branch may have, with no prefix in front of them. */
const DEFAULT_BRANCHES = new Set(["trunk", "main", "master"]);

/**
 * True when this branch or ref name *is* a default branch: `main`, `origin/main`,
 * `refs/heads/trunk`. A name that only mentions one of those words —
 * `chore/trunk-to-main`, `feat/main-menu` — is a feature branch, and a commit to it
 * is not a landing. One remote prefix is allowed; a deeper path is not a remote.
 */
export function isDefaultBranch(name: string): boolean {
	const parts = name.replace(/^refs\/heads\//, "").split("/");
	return parts.length <= 2 && DEFAULT_BRANCHES.has(parts.at(-1) as string);
}

/** Drop quoted segments so a mention inside `echo "…"` is not a command. */
function unquoted(command: string): string {
	return command.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, " ");
}

/**
 * Drop heredoc bodies. A commit message or PR body is stdin, not a command, and
 * scanning it made an ordinary `git push` look like a main push.
 */
function stripHeredocs(command: string): string {
	return command.replace(/<<-?\s*(['"]?)(\w+)\1[\s\S]*?\n\s*\2\s*(?=\n|$)/g, " ");
}

/** The command split into the pieces a shell would run one after another. */
function segments(command: string): string[] {
	// Heredocs first: their delimiters are often quoted, and unquoting would eat them.
	return stripHeredocs(command)
		.split(/\n/)
		.map((line) => unquoted(line))
		.join("\n")
		.split(/&&|\|\||[;|\n]/)
		.map((segment) => segment.trim())
		.filter(Boolean);
}

/** Global git flags that take an argument, so the next token is not the subcommand. */
const GIT_FLAG_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);

/**
 * The git subcommand a segment runs — `commit`, `push`, `log` — or null when the
 * segment is not git at all. Global flags and their arguments are skipped, so
 * `git -C /path commit` and `git -c user.name=x commit` both report `commit`.
 */
export function gitSubcommand(segment: string): string | null {
	const after = /\bgit\b(.*)$/.exec(segment)?.[1];
	if (after === undefined) return null;
	const tokens = after.trim().split(/\s+/).filter(Boolean);
	let skipNext = false; // a global flag's argument is not the subcommand
	for (const token of tokens) {
		if (skipNext) {
			skipNext = false;
			continue;
		}
		if (GIT_FLAG_WITH_VALUE.has(token)) {
			skipNext = true;
			continue;
		}
		if (token.startsWith("-")) continue;
		return token;
	}
	return null;
}

/** The refspecs of a `git push` segment, the remote name dropped. */
function pushRefspecs(segment: string): string[] {
	const tokens = segment.split(/\s+/);
	// Positional arguments are the remote first, then the refspecs.
	return tokens
		.slice(tokens.indexOf("push") + 1)
		.filter((token) => !token.startsWith("-"))
		.slice(1);
}

/** The branch a refspec writes to: `+main` and `refs/heads/main` both write `main`. */
function refspecDestination(refspec: string): string {
	// No colon is a refspec with no destination half: the whole text is the branch.
	return refspec
		.slice(refspec.lastIndexOf(":") + 1)
		.replace(/^\+/, "")
		.replace(/^refs\/heads\//, "");
}

/** True when this `git push` leaves the current branch alone. */
function pushesExplicitBranch(segment: string): boolean {
	const refspecs = pushRefspecs(segment);
	if (refspecs.length === 0) return false; // pushes wherever HEAD points
	return refspecs.every((refspec) => refspec !== "HEAD" && !isDefaultBranch(refspecDestination(refspec)));
}

/** True when a `git push` names a default branch as a destination. */
function pushesToDefault(segment: string): boolean {
	return pushRefspecs(segment).some((refspec) => isDefaultBranch(refspecDestination(refspec)));
}

/** One command segment, paired with the directory its git command runs in. */
export interface GitSegment {
	segment: string;
	/** The directory named by `git -C PATH` or by an earlier `cd PATH`, or null. */
	dir: string | null;
}

/**
 * The command's segments, each with the directory it targets: `git -C PATH`
 * names it inline, and a `cd PATH` earlier in the same command carries over,
 * the way the shell would. A command that names no directory has `dir: null`.
 */
export function gitSegments(command: string): GitSegment[] {
	const out: GitSegment[] = [];
	let dir: string | null = null;
	for (const segment of segments(command)) {
		const cd = /^(?:cd|pushd)\s+(?:--\s+)?(\S+)/.exec(segment);
		if (cd) {
			dir = cd[1];
			continue;
		}
		// `git -C PATH …` puts that one command in PATH; `-c` (lowercase) is a config flag.
		const inline = /\bgit\b[^&;|]*?\s-C\s*(\S+)/.exec(segment);
		out.push({ segment, dir: inline ? inline[1] : dir });
	}
	return out;
}

/** Absolute path for a directory token, expanding a leading `~`. */
export function absolutePath(dir: string, cwd: string | undefined): string {
	const expanded = dir.startsWith("~") ? dir.replace(/^~/, homedir()) : dir;
	if (expanded.startsWith("/")) return resolve(expanded);
	return cwd ? resolve(cwd, expanded) : expanded;
}

/**
 * How the guard learns the branch of the repository a command targets. Injected so
 * the decision function stays pure, offline and deterministic under test.
 *
 * - a string: the branch of the session's own repository, used when the command
 *   names no directory (a command that names one cannot be judged from it);
 * - a function: resolve per target directory, `null` meaning the session's own;
 * - a map: absolute directory to branch, the offline form the tests use.
 */
export type BranchLookup =
	| string
	| null
	| ((dir: string | null) => string | null)
	| Record<string, string | null>;

/** The branch `lookup` gives for this target directory, or null when it cannot say. */
function branchOf(lookup: BranchLookup, dir: string | null, namesDirectory: boolean): string | null {
	if (typeof lookup === "function") return lookup(dir);
	if (lookup === null || typeof lookup === "string") {
		// A bare branch describes the session repository; it says nothing about `dir`.
		return namesDirectory ? null : lookup;
	}
	const branch = lookup[dir ?? ""];
	return typeof branch === "string" ? branch : null;
}

/**
 * Reason this command would land a change, or null when it is safe.
 * Pure so it can be unit tested without the pi runtime.
 */
export function mergeReason(command: string): string | null {
	// `--help` prints usage and exits; it cannot land anything.
	if (/--help\b/.test(unquoted(command))) return null;
	for (const segment of segments(command)) {
		if (/\bgh\s+pr\s+merge\b/.test(segment)) return "gh pr merge";
		if (/\bgh\s+api\b/.test(segment) && /\/(merge|merges)\b/.test(segment)) return "the pull-request merge API";
		if (gitSubcommand(segment) === "push" && pushesToDefault(segment) && !/--dry-run\b/.test(segment))
			return "a push to the main branch";
	}
	return null;
}

/** `git stash` subcommands that read or restore, never park or delete. */
const STASH_SAFE = new Set(["list", "show", "pop", "apply", "branch"]);

/**
 * Reason this command would park or drop uncommitted work, or null.
 *
 * Pure, like the other decisions, so the stashing forms can be enumerated in a
 * test. A bare `git stash` saves, so it counts as `push`.
 */
export function parkReason(command: string): string | null {
	// `--help` prints usage and exits; it cannot park anything.
	if (/--help\b/.test(unquoted(command))) return null;
	for (const segment of segments(command)) {
		if (gitSubcommand(segment) !== "stash") continue;
		const tokens = segment.split(/\s+/);
		const after = tokens.slice(tokens.indexOf("stash") + 1).filter((token) => !token.startsWith("-"));
		const verb = after[0] ?? "push";
		if (STASH_SAFE.has(verb)) continue;
		return verb === "push" ? "a `git stash`" : `a \`git stash ${verb}\``;
	}
	return null;
}

/** The branch HEAD points at, or null outside a repository / detached HEAD. */
export function currentBranch(cwd: string): string | null {
	try {
		const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return branch && branch !== "HEAD" ? branch : null;
	} catch {
		return null;
	}
}

/**
 * Reason this command would put a commit straight onto main, or null.
 * `lookup` supplies the branch of the repository each git segment targets — the
 * command text cannot say, and the session cwd is only the fallback. `cwd` is the
 * session's own directory, used when the command names none.
 */
export function trunkCommitReason(
	command: string,
	lookup: BranchLookup,
	cwd?: string,
): string | null {
	// `--help` prints usage and exits; it cannot commit anything.
	if (/--help\b/.test(unquoted(command))) return null;
	for (const { segment, dir } of gitSegments(command)) {
		const sub = gitSubcommand(segment);
		// `pull` is deliberately not here: it fetches and fast-forwards, it lands nothing.
		if (sub !== "commit" && sub !== "merge" && sub !== "push") continue;
		const namesDirectory = dir !== null;
		const target = namesDirectory ? absolutePath(dir, cwd) : cwd ? resolve(cwd) : null;
		const branch = branchOf(lookup, target, namesDirectory);
		if (!branch || !isDefaultBranch(branch)) continue;
		if (sub === "commit") return `a commit on ${branch}`;
		if (sub === "merge") return `a merge on ${branch}`;
		// A bare `git push` on main pushes main, even without the word in it.
		if (!/--dry-run\b/.test(segment) && !pushesExplicitBranch(segment)) return `a push from ${branch}`;
	}
	return null;
}


/**
 * What a merge command would merge: the pull request number it names, if any.
 * A command with no number means the current branch's own pull request.
 */
export interface MergeTarget {
	number: string | null;
	/** `owner/name` when the command names one. */
	repo: string | null;
}

/**
 * Every pull request a command would merge: `gh pr merge [<n>]` and a `gh api` write
 * to `…/pulls/<n>/merge`. Empty for everything else, including dismissing a review.
 */
export function mergeTargets(command: string): MergeTarget[] {
	// `--help` prints usage and exits; it merges nothing.
	if (/--help\b/.test(unquoted(command))) return [];
	const targets: MergeTarget[] = [];
	for (const segment of segments(command)) {
		const api = /\brepos\/([^/\s]+)\/([^/\s]+)\/pulls\/(\d+)\/merges?\b/.exec(segment);
		if (api && /\bgh\s+api\b/.test(segment)) {
			targets.push({ number: api[3] ?? null, repo: `${api[1]}/${api[2]}` });
			continue;
		}
		if (!/\bgh\s+pr\s+merge\b/.test(segment)) continue;
		// Flags may sit on either side of the number: `gh pr merge --auto 12`.
		const number = /\bmerge\b\D*?(\d+)(?=\s|$)/.exec(segment)?.[1] ?? null;
		const repo = /\s(?:-R|--repo)\s+(\S+)/.exec(segment)?.[1] ?? null;
		targets.push({ number, repo });
	}
	return targets;
}

/** The answer of one `gh` call: what it printed, or why it could not be read. */
export type GhAnswer = { ok: true; stdout: string } | { ok: false; error: string };

/** How the guard asks `gh`. Injected, so the gate is decided without a network in a test. */
export type GhRun = (args: string[]) => GhAnswer;

/** How to take back a review nobody needs any more, spelled out for the refusal. */
const DISMISS =
	'gh api -X PUT repos/<owner>/<repo>/pulls/<n>/reviews/<id>/dismissals -f message="<why>"';

/** The `Review tier:` line the PR body states, lower-cased, or null when it states none. */
export function reviewTier(body: string): "low" | "medium" | "high" | null {
	const match = /review\s+tier\s*:\s*\**\s*(high|medium|low)/i.exec(body);
	return (match?.[1]?.toLowerCase() as "low" | "medium" | "high" | undefined) ?? null;
}

/** One comment the prose review and its answers are read from. */
export interface ProseComment {
	author: string;
	body: string;
	createdAt: string;
}

/** The facts the low-risk auto-merge gate decides on, as GitHub answered them. */
export interface MergeFacts {
	body: string;
	mergeable: string | null;
	reviewDecision: string | null;
	statusCheckRollup: unknown[];
	comments: ProseComment[];
}

/**
 * `gh pr view`'s JSON, reduced to the facts the gate reads, or null for a shape the
 * guard cannot judge — which the caller treats as unreadable, never as verified.
 */
export function toMergeFacts(view: unknown): MergeFacts | null {
	const record = view as {
		body?: unknown;
		mergeable?: unknown;
		reviewDecision?: unknown;
		statusCheckRollup?: unknown;
		comments?: unknown;
	} | null;
	const body = record?.body;
	const mergeable = record?.mergeable;
	const decision = record?.reviewDecision;
	const rollup = record?.statusCheckRollup;
	const comments = record?.comments;
	if (typeof body !== "string") return null;
	if (mergeable != null && typeof mergeable !== "string") return null;
	if (decision != null && typeof decision !== "string") return null;
	if (!Array.isArray(rollup) || !Array.isArray(comments)) return null;
	const parsed: ProseComment[] = [];
	for (const comment of comments) {
		const one = comment as {
			author?: { login?: unknown } | null;
			body?: unknown;
			createdAt?: unknown;
		} | null;
		if (one === null || typeof one !== "object") return null;
		const login = one.author?.login;
		if (login != null && typeof login !== "string") return null;
		if (one.body != null && typeof one.body !== "string") return null;
		if (one.createdAt != null && typeof one.createdAt !== "string") return null;
		parsed.push({
			author: (login as string | undefined) ?? "",
			body: (one.body as string | undefined) ?? "",
			createdAt: (one.createdAt as string | undefined) ?? "",
		});
	}
	return {
		body,
		mergeable: (mergeable as string | undefined) ?? null,
		reviewDecision: (decision as string | undefined) ?? null,
		statusCheckRollup: rollup,
		comments: parsed,
	};
}

/** Conclusions that count as a green check, the same set pr-ready trusts. */
const GREEN = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);
/** States a check reports while it is not finished. */
const PENDING_STATES = new Set(["PENDING", "EXPECTED", "IN_PROGRESS", "QUEUED", "WAITING", "REQUESTED"]);

/**
 * Reason the rollup is not all green, or null when every check finished green.
 * Pure: the entries are supplied, so every shape is decided in a test.
 */
export function checksReason(rollup: unknown[]): string | null {
	if (rollup.length === 0) {
		return "the pull request reports no checks, and no checks is not green.";
	}
	const pending: string[] = [];
	const red: string[] = [];
	for (const raw of rollup) {
		const entry = raw as {
			__typename?: unknown;
			name?: unknown;
			context?: unknown;
			status?: unknown;
			conclusion?: unknown;
			state?: unknown;
		} | null;
		if (entry === null || typeof entry !== "object") {
			return "a check entry could not be read, so the rollup is not green.";
		}
		if (entry.__typename === "StatusContext") {
			const name = typeof entry.context === "string" ? entry.context : "a status context";
			const state = typeof entry.state === "string" ? entry.state.toUpperCase() : "";
			if (PENDING_STATES.has(state)) pending.push(name);
			else if (!GREEN.has(state)) red.push(`${name} ${state || "unreadable"}`);
			continue;
		}
		const name =
			typeof entry.name === "string"
				? entry.name
				: typeof entry.context === "string"
					? entry.context
					: "an unnamed check";
		// Stryker disable next-line StringLiteral: equivalent. Any non-string status takes the same
		// pending branch as "".
		const status = typeof entry.status === "string" ? entry.status.toUpperCase() : "";
		const conclusion = typeof entry.conclusion === "string" ? entry.conclusion.toUpperCase() : "";
		if (status !== "COMPLETED" || conclusion === "") {
			pending.push(name);
			continue;
		}
		if (!GREEN.has(conclusion)) red.push(`${name} ${conclusion}`);
	}
	if (pending.length > 0) {
		return `checks are still pending (${pending.join(", ")}); all checks must be green.`;
	}
	if (red.length > 0) return `checks are not green (${red.join(", ")}); all checks must be green.`;
	return null;
}

/** The marker `.github/scripts/prose-review.mjs` writes at the start of its one comment. */
export const PROSE_MARK = "<!-- prose-review -->";

/** One numbered finding line of the prose review: `1. **label** — text`. */
const FINDING_LINE = /^([1-9])\. \*\*([^*]+)\*\*(.*)$/;
/** A citation the finding carries, `path:line`, which a reply must quote to answer it. */
const CITATION = /[A-Za-z0-9_./-]+:[0-9]+/;
/** Words a reply uses to name a finding by its number. */
const FIX_WORDS = /finding|answer|rebutted|fixed/i;

/** One numbered finding the prose review carries. */
export interface ProseFinding {
	n: string;
	label: string;
	text: string;
	cite: string;
}

/** The numbered findings a marked comment carries, `no finding` lines dropped. */
export function proseFindings(body: string): ProseFinding[] {
	const findings: ProseFinding[] = [];
	for (const line of body.split("\n")) {
		const match = FINDING_LINE.exec(line);
		if (!match) continue;
		const n = match[1] as string;
		const label = (match[2] as string).trim();
		const tail = (match[3] as string).replace(/^\s*(?:-|\u2014)\s*/, "").trim();
		if (tail.toLowerCase().slice(0, 10) === "no finding") continue;
		findings.push({
			n,
			label,
			text: tail === "" ? "(the model left this answer blank)" : tail,
			cite: CITATION.exec(tail)?.[0] ?? "",
		});
	}
	return findings;
}

/** True when `n` appears in the text as a whole number, not inside a longer digit run. */
function mentionsNumber(text: string, n: string): boolean {
	const digit = n.charCodeAt(0);
	// Stryker disable next-line EqualityOperator: equivalent. The extra index reads past the end,
	// where charCodeAt returns NaN and never equals a digit.
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) !== digit) continue;
		const before = text.charCodeAt(i - 1);
		const after = text.charCodeAt(i + 1);
		if (!(before >= 48 && before <= 57) && !(after >= 48 && after <= 57)) return true;
	}
	return false;
}

/** True when a later, non-bot reply names this finding, quoting its citation when it has one. */
function findingAnswered(finding: ProseFinding, replies: ProseComment[]): boolean {
	for (const reply of replies) {
		const text = reply.body.toLowerCase();
		const names =
			(mentionsNumber(text, finding.n) && FIX_WORDS.test(reply.body)) ||
			text.includes(finding.label.toLowerCase());
		if (!names) continue;
		if (finding.cite && !text.includes(finding.cite.toLowerCase())) continue;
		return true;
	}
	return false;
}

/**
 * Reason the prose review has a finding nobody answered, or null when none is open.
 * The latest marked comment is the review; a finding is answered by a later
 * non-bot comment naming its number or label, quoting its citation when it has one.
 * No marked comment is nothing to answer; a marked comment with no numbered line
 * is unreadable, and unreadable is never a pass.
 */
export function proseReason(comments: ProseComment[]): string | null {
	let review: ProseComment | undefined;
	for (const comment of comments) {
		if (!comment.body.startsWith(PROSE_MARK)) continue;
		if (!review || comment.createdAt > review.createdAt) review = comment;
	}
	if (!review) return null;
	const findings = proseFindings(review.body);
	if (findings.length === 0) {
		const hasNumberedLine = review.body.split("\n").some((line) => FINDING_LINE.test(line));
		return hasNumberedLine
			? null
			: "the prose-review comment could not be read as numbered findings.";
	}
	const replies = comments.filter(
		(comment) =>
			comment.createdAt > review.createdAt &&
			!comment.body.startsWith(PROSE_MARK) &&
			!/\[bot\]$/.test(comment.author.toLowerCase()) &&
			comment.author !== "github-actions",
	);
	const open = findings.filter((finding) => !findingAnswered(finding, replies));
	if (open.length === 0) return null;
	return `prose-review has ${open.length} open finding(s), first: ${open[0]?.label}.`;
}

/**
 * Reason this pull request is not a verified low-risk auto-merge, or null when it
 * is: Review tier Low, all checks green, GitHub says MERGEABLE, no changes
 * requested, and every prose-review finding answered. Pure so every rule is
 * decided offline in a test.
 */
export function lowRiskReason(facts: MergeFacts): string | null {
	const tier = reviewTier(facts.body);
	const ask = " Ask the user for explicit permission, then /mergeguard allow and retry.";
	if (tier === null) {
		return (
			"the pull request body states no review tier, and an unknown tier is not auto-merged. " +
			"Add `Review tier: Low` if this is a docs-only change, or ask the user, then /mergeguard allow and retry."
		);
	}
	if (tier === "high") {
		return `the pull request is Review tier High, and High is never auto-merged.${ask}`;
	}
	if (tier === "medium") {
		return `the pull request is Review tier Medium, which needs the user's explicit permission.${ask}`;
	}
	if (facts.reviewDecision === "CHANGES_REQUESTED") {
		return (
			"the pull request has changes requested, which outranks a low-risk auto-merge. " +
			`If the change was really made, dismiss that review first — ${DISMISS} — then retry; ` +
			"otherwise ask the user and /mergeguard allow."
		);
	}
	if (facts.mergeable !== "MERGEABLE") {
		return `GitHub reports the pull request is ${facts.mergeable ?? "unknown"} rather than MERGEABLE, so it is not auto-merged.${ask}`;
	}
	const checks = checksReason(facts.statusCheckRollup);
	if (checks) return `${checks}${ask}`;
	const prose = proseReason(facts.comments);
	if (prose) return `${prose}${ask}`;
	return null;
}

/**
 * `gh`, with a timeout and with stderr captured. A GraphQL refusal is text for the
 * refusal message, never a line in the pane at every agent start — the bug class
 * `open-work.ts` fixed when a probe leaked its stderr.
 */
export function defaultGhRun(args: string[]): GhAnswer {
	try {
		const stdout = execFileSync("gh", args, {
			// Stryker disable next-line ArrayDeclaration: execFileSync's own default pipes all three,
			// so the mutant only opens a stdin gh never reads. Stdout and stderr are the same.
			stdio: ["ignore", "pipe", "pipe"],
			encoding: "utf8",
			timeout: 5000,
		});
		return { ok: true, stdout };
	} catch (error) {
		// Node's own message carries the exit status and whatever gh wrote to stderr.
		return { ok: false, error: (error as Error).message };
	}
}

/** The fields `gh pr view` is asked for: the tier body, mergeability and the gates. */
const VIEW_FIELDS = "body,mergeable,reviewDecision,statusCheckRollup,comments";

/** Fail closed: a merge whose tier or gates could not be read is blocked, with the reason. */
function unreadable(why: string, target: MergeTarget): string {
	const which = target.number ? `pull request ${target.number}` : "the current branch's pull request";
	const number = target.number ? ` ${target.number}` : "";
	return (
		`merge-guard: could not read the review tier and gates of ${which} — ${why}. ` +
		"The merge is blocked rather than guessed: check it with " +
		`gh pr view${number} --json ${VIEW_FIELDS}, then /mergeguard allow and retry.`
	);
}

/**
 * Reason merging this pull request is refused, or null when it is a verified
 * low-risk merge. Every `gh` answer that cannot be read — an error, a timeout,
 * junk JSON, a shape the guard does not know — is a refusal, never a pass.
 */
export function mergeRefusal(target: MergeTarget, gh: GhRun): string | null {
	const view = gh([
		"pr",
		"view",
		...(target.number ? [target.number] : []),
		...(target.repo ? ["-R", target.repo] : []),
		"--json",
		VIEW_FIELDS,
	]);
	if (!view.ok) return unreadable(`gh pr view failed: ${view.error}`, target);
	let parsed: unknown;
	try {
		parsed = JSON.parse(view.stdout);
	} catch {
		return unreadable("gh's answer was not JSON", target);
	}
	const facts = toMergeFacts(parsed);
	if (!facts) return unreadable("gh's answer was not the shape the guard reads", target);
	return lowRiskReason(facts);
}

/** True when the space `cwd` belongs to switched merge-guard off in its guards.json. */
function mergeGuardOff(cwd: string): boolean {
	const spaces = spacesDir();
	return readGuards(spaces, resolveSpace(cwd, spaces)).guards.merge_guard === false;
}

export default function mergeGuard(pi: ExtensionAPI, options: { gh?: GhRun } = {}) {
	/** One-shot permission granted by the user through /mergeguard allow. */
	let allowedOnce = false;
	/** How this session asks `gh`; a test supplies its own so no merge check needs a network. */
	const gh = options.gh ?? defaultGhRun;

	pi.on("session_start", () => {
		allowedOnce = false;
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!isToolCallEventType("bash", event)) return;
		// A space whose guards.json says merge_guard: false is the person's own decision.
		if (mergeGuardOff(ctx.cwd)) return;
		// The branch of the repository this command actually touches, not the session's.
		const park = parkReason(event.input.command);
		if (park) {
			if (allowedOnce) {
				allowedOnce = false;
				ctx.ui.notify("merge-guard: allowed once, as you approved", "info");
				return;
			}
			ctx.ui.notify("merge-guard: blocked a stash — the checkout is in use", "warning");
			return {
				block: true,
				reason:
					`merge-guard: ${park} parks uncommitted work in a checkout another session is still using. ` +
					"For a clean main, cut a worktree from origin/main instead: " +
					"git -C <repo> worktree add ../<slug>-worktree -b <branch> origin/main. " +
					"If the user asked for this stash, run /mergeguard allow and retry.",
			};
		}
		const branches: BranchLookup = (dir) => currentBranch(dir ?? ctx.cwd);
		const reason =
			mergeReason(event.input.command) ?? trunkCommitReason(event.input.command, branches, ctx.cwd);
		if (!reason) return;
		if (allowedOnce) {
			allowedOnce = false;
			ctx.ui.notify("merge-guard: allowed once, as you approved", "info");
			return;
		}
		// A merge is judged by the tier and gates on the pull request; a commit or push on
		// the default branch is not a merge at all and keeps the refusal below.
		const targets = mergeTargets(event.input.command);
		if (targets.length > 0) {
			for (const target of targets) {
				const refusal = mergeRefusal(target, gh);
				if (!refusal) continue;
				ctx.ui.notify("merge-guard: blocked a merge — not a verified low-risk merge", "warning");
				return { block: true, reason: refusal };
			}
			ctx.ui.notify("merge-guard: merge allowed — low-risk, green, mergeable and no open finding", "info");
			return;
		}
		ctx.ui.notify("merge-guard: blocked a merge — ask the user first", "warning");
		return {
			block: true,
			reason:
				`merge-guard: ${reason} lands a change on a protected branch, which needs the user's explicit go-ahead. ` +
				"Ask them, then run /mergeguard allow and retry — or pull the remote instead: git pull --ff-only.",
		};
	});

	pi.registerCommand("mergeguard", {
		description: "Show merge-guard state, or allow the next merge/main commit: /mergeguard allow",
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			if (arg === "allow") {
				allowedOnce = true;
				ctx.ui.notify("merge-guard: the next merge, main push or main commit will run once", "info");
				return;
			}
			if (arg === "" || arg === "status") {
				if (mergeGuardOff(ctx.cwd)) {
					ctx.ui.notify("merge-guard: off for this space (guards.json)", "info");
					return;
				}
				ctx.ui.notify(`merge-guard: ${allowedOnce ? "one landing allowed" : "landing blocked"}`, "info");
				return;
			}
			ctx.ui.notify("usage: /mergeguard [status|allow]", "warning");
		},
	});
}
