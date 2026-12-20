/**
 * Space guards — a space's own rules about what its agents may land.
 *
 * Why this exists. The person asked for rules that hold in one space only, read from that
 * space's own record `state/spaces/<slug>/guards.json`:
 *
 *   { "merge_guard": false, "workflows_manual_only": true, "dependabot_off": true }
 *
 * A space with `workflows_manual_only: true` may not commit, push, open or merge a pull
 * request while any `.github/workflows/*.yml|*.yaml` in the repository carries a trigger
 * other than `workflow_dispatch` (or none at all): a push trigger runs CI the person did
 * not ask for. A space with `dependabot_off: true` blocks the same commands while
 * `.github/dependabot.yml` or `.yaml` exists. A space without the keys is untouched, and a
 * missing or unparsable file is no override at all — a broken file warns once a session.
 *
 * The space is `PI_SPACE_SLUG` when the environment names one, else the space whose
 * `space.json` `project` is the longest path containing the session's cwd, so a worker in a
 * worktree under the project is judged by the same guards its Boss is.
 *
 * Radar basis: #42 human-in-the-loop theater — a guard that holds in one space only is the
 * person's own decision, read from that space's record, never granted by the agent itself.
 */
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { absolutePath, gitSegments, gitSubcommand } from "./merge-guard.ts";
import { spaceForCwd, spacesDir } from "./space-rules.ts";

/** What one space's `guards.json` may say; unknown keys are ignored. */
export interface SpaceGuards {
	merge_guard?: boolean;
	workflows_manual_only?: boolean;
	dependabot_off?: boolean;
}

/** A space's guards, plus the warning a broken file owes the pane once. */
export interface GuardsRead {
	guards: SpaceGuards;
	/** Set when the file exists but is not a JSON object: no override, and one warning. */
	broken: string | null;
}

/**
 * The slug of the session's space: `slug` (`PI_SPACE_SLUG`) when it names one, else the
 * space whose project is the longest path containing `cwd`. `spaces` and `slug` are
 * parameters so a test decides both without a running pi or a real environment; a session
 * with no cwd is judged in this process's own folder.
 */
export function resolveSpace(
	cwd: string = process.cwd(),
	spaces: string = spacesDir(),
	slug: string | undefined = process.env.PI_SPACE_SLUG,
): string | null {
	const named = typeof slug === "string" ? slug.trim() : "";
	if (named) return named;
	return spaceForCwd(cwd, spaces);
}

/** Read one space's guards. A missing file is no override and not a fault. */
export function readGuards(spaces: string, slug: string): GuardsRead {
	// A stray `state/spaces/guards.json` is no space's record, so an empty slug reads nothing.
	if (!slug) return { guards: {}, broken: null };
	const file = join(spaces, slug, "guards.json");
	let text: string;
	try {
		// Stryker disable next-line StringLiteral: equivalent. Without the encoding the read answers
		// a Buffer, and `JSON.parse` stringifies that the same way, so no fixture can tell them apart.
		text = readFileSync(file, "utf8");
	} catch {
		return { guards: {}, broken: null };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		return {
			guards: {},
			broken: `space-guards: ${file} is not JSON (${(error as Error).message}) — ignoring it, no guard is on`,
		};
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { guards: {}, broken: `space-guards: ${file} is not a JSON object — ignoring it, no guard is on` };
	}
	const record = parsed as Record<string, unknown>;
	const guards: SpaceGuards = {};
	if (typeof record.merge_guard === "boolean") guards.merge_guard = record.merge_guard;
	if (typeof record.workflows_manual_only === "boolean")
		guards.workflows_manual_only = record.workflows_manual_only;
	if (typeof record.dependabot_off === "boolean") guards.dependabot_off = record.dependabot_off;
	return { guards, broken: null };
}

/** The triggers an inline `on:` value names: `push`, `[push, schedule]`, `"workflow_dispatch"`. */
function inlineTriggers(inline: string): string[] {
	const listed = inline.startsWith("[") && inline.endsWith("]") ? inline.slice(1, -1) : inline;
	return listed
		.split(",")
		.map((part) => part.trim().replaceAll('"', "").replaceAll("'", ""))
		.filter((name) => name !== "");
}

/**
 * The triggers a workflow's `on:` names — `push`, `pull_request`, `workflow_dispatch` —
 * or `[]` when the file has no `on:` at all. Handles the block form (`on:` then indented
 * keys), the inline form (`on: push`, `on: workflow_dispatch`) and the list form
 * (`on: [push, workflow_dispatch]`), which is everything a `.github/workflows` file in the
 * wild uses; an inline `#` comment is text, and only the first `on:` is read.
 */
export function workflowTriggers(text: string): string[] {
	const lines = text.split(/\r?\n/);
	const at = lines.findIndex((line) => /^on\s*:/.test(line));
	if (at < 0) return [];
	const head = lines[at] as string;
	const inline = (head.slice(head.indexOf(":") + 1).split("#")[0] as string).trim();
	if (inline) return inlineTriggers(inline);
	const triggers: string[] = [];
	let indent = 0;
	for (const line of lines.slice(at + 1)) {
		if (line.trim() === "" || line.trim().startsWith("#")) continue;
		if (!line.startsWith(" ") && !line.startsWith("\t")) break;
		const lead = line.length - line.trimStart().length;
		if (indent === 0) indent = lead;
		if (lead !== indent) continue;
		const key = /^\s+([A-Za-z_][\w-]*)\s*:/.exec(line);
		if (key) {
			triggers.push(key[1] as string);
			continue;
		}
		const item = /^\s+-\s*['"]?([A-Za-z_][\w-]*)['"]?\s*$/.exec(line);
		if (item) triggers.push(item[1] as string);
	}
	return triggers;
}

/**
 * Why this workflow file breaks `workflows_manual_only`, or null when it only runs on
 * `workflow_dispatch`. Pure: the file's name and text are all it reads.
 */
export function workflowReason(file: string, text: string): string | null {
	const triggers = workflowTriggers(text);
	const others = triggers.filter((trigger) => trigger !== "workflow_dispatch");
	if (others.length > 0)
		return `${file} has trigger ${others.join(", ")}; this space's guards allow workflow_dispatch only`;
	if (!triggers.includes("workflow_dispatch"))
		return `${file} has no workflow_dispatch trigger; this space's guards allow workflow_dispatch only`;
	return null;
}

/** The workflow files under `dir` — `.yml` and `.yaml` only — or `[]` when there are none. */
function workflowFiles(dir: string): string[] {
	try {
		return readdirSync(dir).filter((name) => /\.ya?ml$/.test(name));
	} catch {
		return [];
	}
}

/**
 * Why the repository at `root` breaks this space's guards, or null when it does not.
 * Only the keys the space actually set are checked; a workflow file that cannot be read
 * blocks, because a file nobody read is not a file that passed.
 */
export function repoGuardReason(guards: SpaceGuards, root: string): string | null {
	if (guards.workflows_manual_only === true) {
		const dir = join(root, ".github", "workflows");
		for (const name of workflowFiles(dir)) {
			let text: string;
			try {
				text = readFileSync(join(dir, name), "utf8");
			} catch {
				return `.github/workflows/${name} could not be read; this space's guards cannot check it`;
			}
			const reason = workflowReason(`.github/workflows/${name}`, text);
			if (reason) return reason;
		}
	}
	if (guards.dependabot_off === true) {
		for (const name of ["dependabot.yml", "dependabot.yaml"]) {
			if (existsSync(join(root, ".github", name)))
				return `.github/${name} exists; this space's guards turn dependabot off`;
		}
	}
	return null;
}

/** True when this command segment commits, pushes, opens a PR or merges one. */
function lands(segment: string): boolean {
	// `--help` prints usage and exits; it lands nothing.
	if (/--help\b/.test(segment)) return false;
	if (/\bgh\s+pr\s+(?:create|merge)\b/.test(segment)) return true;
	const sub = gitSubcommand(segment);
	return sub === "commit" || sub === "push";
}

/**
 * Why this command is refused by the space's guards, or null when it is allowed.
 * The repository is the one `git -C PATH` or an earlier `cd PATH` names, resolved against
 * `cwd`, else `cwd` itself — the same rule merge-guard uses for the branch a command hits.
 */
export function spaceGuardReason(command: string, guards: SpaceGuards, cwd: string): string | null {
	for (const { segment, dir } of gitSegments(command)) {
		if (!lands(segment)) continue;
		const reason = repoGuardReason(guards, dir ? absolutePath(dir, cwd) : cwd);
		if (reason) return `space-guards: ${reason}`;
	}
	return null;
}

export default function spaceGuards(pi: ExtensionAPI) {
	/** Slugs whose guards.json already warned this session: a broken file says it once. */
	const warned = new Set<string>();

	pi.on("session_start", () => {
		warned.clear();
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!isToolCallEventType("bash", event)) return;
		const slug = resolveSpace(ctx.cwd);
		// Stryker disable next-line ConditionalExpression: equivalent. `readGuards` reads nothing for a
		// null slug, so without this return the lines below still block nothing and notify nothing.
		if (slug === null) return;
		const { guards, broken } = readGuards(spacesDir(), slug);
		if (broken && !warned.has(slug)) {
			warned.add(slug);
			ctx.ui.notify(broken, "warning");
		}
		const reason = spaceGuardReason(event.input.command, guards, ctx.cwd);
		if (!reason) return;
		ctx.ui.notify("space-guards: blocked — this space's guards do not allow it", "warning");
		return { block: true, reason };
	});
}
