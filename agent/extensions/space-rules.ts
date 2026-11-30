/**
 * Space rules — the space's own rules, in the prompt, from the space's own folder.
 *
 * Why this exists. `bin/space new` used to append a `<!-- pi-space:begin -->…<!-- pi-space:end -->`
 * block to `<project>/AGENTS.md`, so harness rules were written into somebody's repository: a
 * project with its own `AGENTS.md` got the block mixed into it, and two projects on this machine
 * lost their own rules to the confusion — one deleted the file, one renamed it to `CLAUDE.md`. The
 * block was space-specific, a space exists on one machine, so it belongs in the harness state
 * (`state/spaces/<slug>/space-rules.md`, rendered by `bin/space`).
 *
 * This reads that file and puts it in the system prompt. The space is the one whose `project` is
 * the longest path containing the session's cwd, so a session started in a subdirectory (or with a
 * trailing slash, or through a symlink) still finds its space, and a session in no space gets
 * nothing at all — no file, no warning, nothing added to the prompt.
 *
 * Radar basis: #36 agent instruction bloat — rules that load on every turn belong with the machine
 * that owns them, not copied into every repository the machine touches.
 */
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const TREE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The state folder this checkout keeps its spaces in, resolved like `bin/delegate`'s root. */
export function spacesDir(): string {
	const root =
		process.env.PI_BOSS_ROOT ||
		process.env.PI_MASTER_ROOT ||
		process.env.PI_HOME ||
		TREE;
	return join(root, "state", "spaces");
}

/**
 * A path with its symlinks followed and no trailing slash.
 *
 * The space records the project as `readlink -f` printed it, so a session that reached the project
 * through a symlink has to be followed the same way or the two never match. A folder that does not
 * exist (a subdirectory deleted under a running session) is not an error: the deepest part that does
 * exist is followed, and the rest is appended as written.
 */
export function canonical(dir: string): string {
	let head = resolve(dir);
	const tail: string[] = [];
	for (;;) {
		try {
			return resolve(realpathSync(head), ...tail);
		} catch {
			const cut = head.lastIndexOf("/");
			// Stryker disable next-line ConditionalExpression,EqualityOperator: equivalent. `resolve`
			// is always absolute, so `cut` is 0 only for `/` itself, whose real path never fails, and
			// `cut <= 1` at `cut === 1` rebuilds the same absolute path the loop would. Neither can
			// change an answer, only hang on a machine where `/` cannot be resolved.
			if (cut < 1) return resolve(dir);
			tail.unshift(head.slice(cut + 1));
			head = head.slice(0, cut);
		}
	}
}

/** Is `cwd` the project itself or a folder inside it? `/a/bc` is not inside `/a/b`. */
function within(cwd: string, project: string): boolean {
	return cwd === project || cwd.startsWith(project.endsWith("/") ? project : `${project}/`);
}

/**
 * The slug of the space whose project contains `cwd`, or `null`.
 *
 * Longest project path wins, so a space on a subfolder of another space's project is the one a
 * session in that subfolder belongs to. Names are read in sorted order, so two records claiming the
 * same folder resolve the same way every time. A record that cannot be read is skipped, never
 * guessed at.
 */
export function spaceForCwd(cwd: string, spaces: string): string | null {
	const here = canonical(cwd);
	let names: string[];
	try {
		// Stryker disable next-line MethodExpression: equivalent here. This filesystem already
		// returns names in code-unit order, so no fixture can tell the sort apart; it is kept for
		// the ones that do not, where it is what makes the tie-break below repeatable.
		names = readdirSync(spaces).sort();
	} catch {
		return null;
	}
	let best: { name: string; len: number } | null = null;
	for (const name of names) {
		let project: string | undefined;
		// Stryker disable BlockStatement: equivalent, both blocks. With the catch's `continue` gone
		// the `!project` guard below skips the record anyway; with the try body gone `project` stays
		// undefined and the same guard skips it. (A directive inside the `try` is not seen: it hangs
		// off the try statement, so the region starts above it.)
		try {
			// Stryker disable next-line StringLiteral: equivalent. Without the encoding the read
			// answers a Buffer, and `JSON.parse` stringifies it the same way, so both throw and skip.
			const record = JSON.parse(readFileSync(join(spaces, name, "space.json"), "utf8"));
			// Stryker disable next-line StringLiteral: equivalent. A relative project resolves under
			// the session's cwd, so whatever the fallback text is, it is never the folder itself.
			project = String((record && record.project) || "");
		} catch {
			continue;
		}
		// Stryker restore BlockStatement
		// A record with no project names no folder, and `canonical("")` would name this session's cwd.
		if (!project) continue;
		const proj = canonical(project);
		if (!within(here, proj)) continue;
		if (!best || proj.length > best.len) best = { name, len: proj.length };
	}
	return best ? best.name : null;
}

/**
 * The rules of the space `cwd` belongs to, or `""`.
 *
 * Empty means "add nothing": no space claims the folder, the space keeps no rules file, or the file
 * cannot be read. None of those is worth a word in the pane at every start.
 */
export function rulesFor(cwd: string, spaces: string): string {
	const slug = spaceForCwd(cwd, spaces);
	if (!slug) return "";
	// Built outside the `try`: `join` on a null slug throws, and that is a bug here, not "no rules".
	const file = join(spaces, slug, "space-rules.md");
	try {
		return readFileSync(file, "utf8").trim();
	} catch {
		return "";
	}
}

export default function spaceRules(pi: ExtensionAPI) {
	pi.on("before_agent_start", async (event) => {
		const rules = rulesFor(process.cwd(), spacesDir());
		if (!rules) return;
		return { systemPrompt: `${event.systemPrompt}\n\n${rules}` };
	});
}
