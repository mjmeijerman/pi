/**
 * merge-guard: an agent may not land a change on its own.
 *
 * The decision function is pure and tested directly; the handler is exercised
 * through the fake pi/context so the block, the one-shot allowance and the
 * session reset are all covered.
 */
import "./helpers/hooks.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";

const mod = await import("../merge-guard.ts");
const mergeGuard = mod.default;
const {
	mergeReason,
	trunkCommitReason,
	currentBranch,
	gitSegments,
	parkReason,
	isDefaultBranch,
	mergeTargets,
	reviewTier,
	checksReason,
	proseFindings,
	proseReason,
	lowRiskReason,
	toMergeFacts,
	defaultGhRun,
} = mod;

/** A throwaway repo whose HEAD is on `branch`, for the branch-dependent rules. */
function repoOn(branch: string): string {
	const dir = mkdtempSync(join(tmpdir(), `pi-merge-guard-${branch.replace(/[^a-z0-9]+/gi, "-")}-`));
	execFileSync("git", ["init", "-q", "-b", branch, dir]);
	// A CI runner has no global git identity, so supply one for this commit only.
	execFileSync("git", [
		"-C", dir,
		"-c", "user.name=merge-guard-test",
		"-c", "user.email=merge-guard@example.invalid",
		"commit", "-q", "--allow-empty", "-m", "init",
	]);
	return dir;
}

/** One `gh` answer: the text it printed, or why it could not answer. */
type GhRun = (args: string[]) => { ok: true; stdout: string } | { ok: false; error: string };

/** `gh` that cannot answer at all: no test reaches the network, and the gate must fail closed. */
const noGh: GhRun = () => ({ ok: false, error: "gh: not available in this test" });

/** `gh` whose pull-request answer a test sets, so the gate is decided offline. */
function ghSaying(view: unknown): GhRun {
	return () => ({ ok: true as const, stdout: JSON.stringify(view) });
}

/** What `gh pr view --json body,mergeable,reviewDecision,statusCheckRollup,comments` prints. */
interface PrOverrides {
	mergeable?: string | null;
	reviewDecision?: string | null;
	statusCheckRollup?: unknown[];
	comments?: unknown[];
}

function prView(body: string, over: PrOverrides = {}) {
	return {
		body,
		mergeable: "mergeable" in over ? over.mergeable : "MERGEABLE",
		reviewDecision: "reviewDecision" in over ? over.reviewDecision : null,
		statusCheckRollup: over.statusCheckRollup ?? [
			{ __typename: "CheckRun", name: "pr-tier", status: "COMPLETED", conclusion: "SUCCESS" },
		],
		comments: over.comments ?? [],
	};
}

/** One prose-review comment, by the bot that posts it. */
function proseComment(body: string, at = "2026-12-24T00:00:01Z", login = "github-actions[bot]") {
	return { author: { login }, body, createdAt: at };
}

/** A clean prose review: no finding lines at all, which is a pass. */
function cleanProse() {
	return proseComment(
		"<!-- prose-review -->\n**prose-review** — five questions (stub).\n\n1. **contradiction** — no finding\n",
	);
}

const LOW_BODY = "Mission: a low-risk docs change.\n\nReview tier: Low\n";

function setup(gh: GhRun = noGh) {
	const fake = createFakePi();
	mergeGuard(fake.pi, { gh });
	const { ctx, notices } = createFakeCtx();
	return { ...fake, ctx, notices };
}

async function run(command: string) {
	const { emit, ctx } = setup();
	const [result] = await emit("tool_call", { toolName: "bash", input: { command } }, ctx);
	return result;
}

describe("merge-guard: decision", () => {
	const blocked = [
		["gh pr merge 4 --squash --delete-branch", "gh pr merge"],
		["gh pr merge --admin", "gh pr merge"],
		["gh  pr   merge 4", "gh pr merge"],
		["git push origin main", "main"],
		["git push -u origin HEAD:main", "main"],
		["git push --force-with-lease origin master", "main"],
		["gh api -X PUT repos/o/r/pulls/4/merge", "merge API"],
		["gh api repos/o/r/pulls/4/merges -X POST", "merge API"],
		["gh  api -X PUT repos/o/r/pulls/4/merge", "merge API, however spaced"],
		// A quoted fragment glued to a word is a separator, not glue.
		[`gh"x"pr merge 4`, "gh pr merge"],
	];

	for (const [command, why] of blocked) {
		test(`blocks \`${command}\` (${why})`, () => {
			assert.ok(mergeReason(command), `expected a reason for: ${command}`);
		});
	}

	const allowed = [
		"gh pr create --base main --title t",
		"gh pr view 4",
		"gh pr checks 4",
		"gh pr diff 4",
		"git status",
		"git switch -c feat/x",
		"git commit -m 'feat: x'",
		"git push -u origin feat/x",
		"git push origin HEAD:feat/x",
		"git log --oneline main..HEAD",
		"git fetch origin main",
		// A pull writes nothing and merges no reviewed change: it is not a landing.
		"git pull",
		"git pull --ff-only",
		"git pull origin main",
		"git push --dry-run origin main",
		"gh pr merge --help",
		`echo "gh pr merge 4"`,
		`git commit -m 'never git push origin main'`,
		"npm test",
		// A quoted mention is text, in either quote style and however many spaces
		// the segment splitter has to look past.
		`echo 'gh pr merge 4'`,
		`echo 'a && git push origin main'`,
		"git push origin 'main'",
		"gh api repos/o/r/pulls/4",
		// The regression that blocked a real push: the PR body below is stdin.
		["git push -u origin feat/x && gh pr create --base main --body-file - <<'EOF'",
			"## What",
			"merges with `gh pr merge` once approved, base main",
			"EOF"].join("\n"),
		["git commit -F - <<'EOF'", "feat(x): y", "", "gh pr merge 3", "main", "EOF"].join("\n"),
		["cat <<EOF", "git push origin main", "EOF"].join("\n"),
		// An indented closing delimiter with trailing spaces still ends the body.
		["cat <<EOF", "git push origin main", "  EOF  "].join("\n"),
		// A space between << and the delimiter is allowed.
		["cat << EOF", "git push origin main", "EOF"].join("\n"),
	];

	for (const command of allowed) {
		test(`allows \`${command}\``, () => {
			assert.equal(mergeReason(command), null, `unexpected block: ${command}`);
		});
	}
	const blockedCommands = [
		["git status && git push origin main", "main"],
		[["git status", "git push origin main"].join("\n"), "main"],
		["gh pr view 4 ; gh pr merge 4", "gh pr merge"],
	];

	for (const [command, why] of blockedCommands) {
		test(`blocks a later segment: \`${command.replace(/\n/g, " ; ")}\` (${why})`, () => {
			assert.ok(mergeReason(command), `expected a reason for: ${command}`);
		});
	}
});

describe("merge-guard: branch rules", () => {
	const dirs = ["main", "feat/x"].map(repoOn);
	after(() => {
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	test("currentBranch reads the real repository", () => {
		assert.equal(currentBranch(dirs[0]), "main");
		assert.equal(currentBranch(dirs[1]), "feat/x");
		assert.equal(currentBranch(tmpdir()), null, "outside a repo there is no branch");
	});

	for (const branch of ["main", "master"]) {
		test(`a commit on ${branch} needs permission`, () => {
			assert.match(trunkCommitReason('git commit -m "x"', branch), new RegExp(branch));
		});
		test(`a merge on ${branch} needs permission`, () => {
			assert.ok(trunkCommitReason("git merge feat/x", branch));
		});
	}

	test("a global git flag never becomes the subcommand", () => {
		// Each flag takes a separate argument, so the token after it is not the verb.
		for (const command of [
			"git -c user.name=x commit -m y",
			"git --git-dir /tmp/x/.git commit -m y",
			"git --work-tree /tmp/x commit -m y",
			"git --namespace ns commit -m y",
			"git --exec-path /tmp/x commit -m y",
			"git --no-pager commit -m y",
			"git  commit -m y",
		]) {
			assert.match(trunkCommitReason(command, "main") ?? "", /a commit on main/, command);
		}
	});

	test("a pull on main is free, and its reason never says merge", () => {
		// The false positive this pins: `git pull --ff-only` was refused as a main merge,
		// so a boss told to pull the merged main was stuck behind its own guard.
		for (const command of ["git pull", "git pull --ff-only", "git pull origin main", "git pull --rebase"]) {
			assert.equal(trunkCommitReason(command, "main"), null, command);
			assert.equal(mergeReason(command), null, command);
		}
		// The verbs that do land a change stay blocked on the same branch.
		assert.ok(trunkCommitReason("git merge origin/main", "main"));
		assert.ok(trunkCommitReason("git push", "main"));
		assert.ok(trunkCommitReason('git commit -m "x"', "main"));
	});

	test("a git command with no subcommand is not a commit", () => {
		assert.equal(mergeReason("git -c user.name=x"), null);
		assert.equal(trunkCommitReason("git -c user.name=x", "main"), null);
	});

	test("a commit on a feature branch is free", () => {
		assert.equal(trunkCommitReason('git commit -m "x"', "feat/x"), null);
		assert.equal(trunkCommitReason("git merge main", "feat/x"), null);
	});

	test("a push with no refspec on main pushes main", () => {
		assert.match(trunkCommitReason("git push", "main"), /push from main/);
		assert.match(trunkCommitReason("git push -u origin", "main"), /push from main/);
		assert.match(trunkCommitReason("git push origin HEAD", "master"), /push from master/);
	});

	test("a refspec list that includes main is not a branch push", () => {
		assert.match(trunkCommitReason("git push origin main feat/x", "main") ?? "", /push from main/);
		assert.match(trunkCommitReason("git push origin feat/x main", "main") ?? "", /push from main/);
	});

	test("pushing another branch while on main is free", () => {
		assert.equal(trunkCommitReason("git push -u origin feat/x", "main"), null);
		assert.equal(trunkCommitReason("git push origin HEAD:refs/heads/feat/x", "main"), null);
		assert.equal(trunkCommitReason("git push --dry-run origin main", "main"), null);
	});

	test("a heredoc body cannot smuggle a commit onto main", () => {
		const command = ["git status", "cat <<'EOF'", 'git commit -m "x"', "EOF"].join("\n");
		assert.equal(trunkCommitReason(command, "main"), null);
	});

	test("outside a repository nothing is blocked by the branch rule", () => {
		assert.equal(trunkCommitReason('git commit -m "x"', null), null);
	});

	test("--help and quoted mentions are not commits", () => {
		assert.equal(trunkCommitReason("git commit --help", "main"), null);
		assert.equal(trunkCommitReason('echo "git commit -m x"', "main"), null);
	});
});

describe("merge-guard: stash rules", () => {
	test("the reason names the verb it would run", () => {
		assert.equal(parkReason("git stash"), "a `git stash`");
		assert.equal(parkReason("git stash -u"), "a `git stash`");
		assert.equal(parkReason("git stash drop"), "a `git stash drop`");
		// A token that ends with a dash is a verb, not a flag.
		assert.equal(parkReason("git stash drop-"), "a `git stash drop-`");
	});

	const blocked = [
		["git stash", "a bare stash saves"],
		["git stash -u", "push is the default verb"],
		["git stash push -u -m 'boss: unblock worker spawn'", "the form delegate suggests"],
		["git -C /home/mark/.pi stash -u", "the exact command delegate prints"],
		["cd /home/mark/.pi && git stash push", "a cd before the stash"],
		["git stash save 'wip'", "the deprecated verb still parks"],
		["git stash drop stash@{0}", "dropping a stash deletes work"],
		["git stash clear", "clearing deletes every stash"],
	];

	for (const [command, why] of blocked) {
		test(`blocks \`${command}\` (${why})`, () => {
			assert.ok(parkReason(command), `expected a reason for: ${command}`);
		});
	}

	const allowed = [
		"git stash list",
		"git stash show -p stash@{0}",
		"git stash pop",
		"git stash apply stash@{0}",
		"git stash branch recover stash@{0}",
		"git stash --help",
		`echo "git stash -u"`,
		"git status --short",
	];

	for (const command of allowed) {
		test(`allows \`${command}\``, () => {
			assert.equal(parkReason(command), null, `unexpected block: ${command}`);
		});
	}
});

describe("merge-guard: handler", () => {
	test("a stash is blocked, and the reason names the worktree instead", async () => {
		const { emit, ctx, notices } = setup();
		const [result] = await emit("tool_call", { toolName: "bash", input: { command: "git -C /home/mark/.pi stash -u" } }, ctx);
		assert.equal(result?.block, true);
		assert.equal(notices.at(-1)?.message, "merge-guard: blocked a stash — the checkout is in use");
		assert.equal(notices.at(-1)?.level, "warning");
		const reason = String(result?.reason);
		assert.match(reason, /parks uncommitted work in a checkout/);
		assert.match(reason, /cut a worktree from origin\/main instead/);
		assert.match(reason, /worktree add/);
		assert.match(reason, /\/mergeguard allow and retry/);
	});

	test("a one-shot stash allowance is spent by that stash", async () => {
		const { emit, ctx, commands, notices } = setup();
		await commands.get("mergeguard").handler("allow", ctx);
		const [stashed] = await emit("tool_call", { toolName: "bash", input: { command: "git stash -u" } }, ctx);
		assert.equal(stashed, undefined);
		assert.equal(notices.at(-1)?.message, "merge-guard: allowed once, as you approved");
		assert.equal(notices.at(-1)?.level, "info");
		const [again] = await emit("tool_call", { toolName: "bash", input: { command: "git stash -u" } }, ctx);
		assert.equal(again?.block, true, "the allowance must not survive the stash it approved");
	});

	test("/mergeguard allow unlocks one stash, and the pop after it stays free", async () => {
		const { emit, ctx, commands } = setup();
		await commands.get("mergeguard").handler("allow", ctx);
		const [allowed] = await emit("tool_call", { toolName: "bash", input: { command: "git stash -u" } }, ctx);
		assert.equal(allowed, undefined);
		const [popped] = await emit("tool_call", { toolName: "bash", input: { command: "git stash pop" } }, ctx);
		assert.equal(popped, undefined);
	});
	test("a merge whose tier or gates cannot be read is blocked, not guessed", async () => {
		const { emit, ctx, notices } = setup();
		const [result] = await emit("tool_call", { toolName: "bash", input: { command: "gh pr merge 1 --squash" } }, ctx);
		assert.equal(result?.block, true);
		assert.match(result.reason, /could not read the review tier and gates/);
		assert.match(result.reason, /gh: not available in this test/);
		assert.match(result.reason, /\/mergeguard allow and retry/);
		assert.equal(notices.at(-1)?.message, "merge-guard: blocked a merge — not a verified low-risk merge");
		assert.equal(notices.at(-1)?.level, "warning");
	});

	test("an allowed merge says so once", async () => {
		const { emit, ctx, commands, notices } = setup();
		await commands.get("mergeguard").handler("allow", ctx);
		const [allowed] = await emit("tool_call", { toolName: "bash", input: { command: "gh pr merge 1" } }, ctx);
		assert.equal(allowed, undefined);
		assert.equal(notices.at(-1)?.message, "merge-guard: allowed once, as you approved");
		assert.equal(notices.at(-1)?.level, "info");
	});

	test("the command's own words are what the user sees", async () => {
		const { ctx, commands, notices } = setup();
		const command = commands.get("mergeguard");
		assert.equal(
			command.description,
			"Show merge-guard state, or allow the next merge/main commit: /mergeguard allow",
		);
		await command.handler("allow", ctx);
		assert.equal(notices.at(-1)?.message, "merge-guard: the next merge, main push or main commit will run once");
		await command.handler("banana", ctx);
		assert.equal(notices.at(-1)?.message, "usage: /mergeguard [status|allow]");
		assert.equal(notices.at(-1)?.level, "warning");
	});

	test("the command argument is trimmed and case-folded", async () => {
		const { ctx, commands, notices } = setup();
		await commands.get("mergeguard").handler("  ALLOW  ", ctx);
		assert.equal(notices.at(-1)?.message, "merge-guard: the next merge, main push or main commit will run once");
		await commands.get("mergeguard").handler(" STATUS ", ctx);
		assert.equal(notices.at(-1)?.message, "merge-guard: one landing allowed");
	});

	test("an ordinary command passes through untouched", async () => {
		assert.equal(await run("git push -u origin feat/x"), undefined);
	});

	test("/mergeguard allow unlocks exactly one merge", async () => {
		const { emit, ctx, commands, notices } = setup();
		const command = commands.get("mergeguard");
		assert.ok(command, "/mergeguard must be registered");

		assert.equal((await emit("tool_call", { toolName: "bash", input: { command: "gh pr merge 1" } }, ctx))[0]?.block, true);

		await command.handler("allow", ctx);
		assert.match(notices.at(-1).message, /will run once/);

		assert.equal((await emit("tool_call", { toolName: "bash", input: { command: "gh pr merge 1" } }, ctx))[0], undefined);
		assert.equal((await emit("tool_call", { toolName: "bash", input: { command: "gh pr merge 1" } }, ctx))[0]?.block, true);
	});

	test("the allowance survives unrelated commands and is spent by the merge", async () => {
		const { emit, ctx, commands } = setup();
		await commands.get("mergeguard").handler("allow", ctx);
		await emit("tool_call", { toolName: "bash", input: { command: "git status" } }, ctx);
		await emit("tool_call", { toolName: "bash", input: { command: "git push -u origin feat/x" } }, ctx);
		// still allowed: the approval was for the merge, not for these
		assert.equal((await emit("tool_call", { toolName: "bash", input: { command: "git push origin main" } }, ctx))[0], undefined);
		// and now it is gone
		assert.equal((await emit("tool_call", { toolName: "bash", input: { command: "gh pr merge 1" } }, ctx))[0]?.block, true);
	});

	test("a new session revokes the allowance", async () => {
		const { emit, ctx, commands } = setup();
		await commands.get("mergeguard").handler("allow", ctx);
		await emit("session_start", {}, ctx);
		assert.equal((await emit("tool_call", { toolName: "bash", input: { command: "gh pr merge 1" } }, ctx))[0]?.block, true);
	});

	test("/mergeguard status reports the state", async () => {
		const { ctx, commands, notices } = setup();
		await commands.get("mergeguard").handler("", ctx);
		assert.match(notices.at(-1).message, /landing blocked/);
		await commands.get("mergeguard").handler("allow", ctx);
		assert.equal(notices.at(-1)?.level, "info");
		await commands.get("mergeguard").handler("status", ctx);
		assert.equal(notices.at(-1)?.message, "merge-guard: one landing allowed");
		assert.equal(notices.at(-1)?.level, "info");
	});

	test("a commit on main is blocked through the handler", async () => {
		const dir = repoOn("main");
		try {
			const { emit } = setup();
			const { ctx } = createFakeCtx({ cwd: dir });
			const [result] = await emit("tool_call", { toolName: "bash", input: { command: 'git commit -m "x"' } }, ctx);
			assert.equal(result?.block, true);
			assert.match(result.reason, /on main/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the same commit on a feature branch runs", async () => {
		const dir = repoOn("feat/x");
		try {
			const { emit } = setup();
			const { ctx } = createFakeCtx({ cwd: dir });
			const [result] = await emit("tool_call", { toolName: "bash", input: { command: 'git commit -m "x"' } }, ctx);
			assert.equal(result, undefined);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("non-bash tools are ignored", async () => {
		const { emit, ctx } = setup();
		const [result] = await emit("tool_call", { toolName: "write", input: { path: "notes.md", content: "gh pr merge 1" } }, ctx);
		assert.equal(result, undefined);
	});
});

/**
 * The false positive this fixes: the branch rule read the session cwd, so a commit in a
 * completely different repository was refused whenever the session happened to sit on
 * `main`. The rule now judges the repository the command targets.
 */
describe("merge-guard: the repository the command targets", () => {
	const trunkDir = repoOn("main");
	const featureDir = repoOn("feat/x");
	const detachedDir = (() => {
		const dir = repoOn("main");
		execFileSync("git", ["-C", dir, "switch", "-q", "--detach"]);
		return dir;
	})();
	const plainDir = mkdtempSync(join(tmpdir(), "pi-merge-guard-not-a-repo-"));
	after(() => {
		for (const dir of [trunkDir, featureDir, detachedDir, plainDir]) rmSync(dir, { recursive: true, force: true });
	});

	// The session cwd only has to be a directory that exists: the rule reads it as a
	// default path, never as a repository.
	const session = plainDir;

	/** The resolver the handler installs: the branch of the directory, else the session's. */
	const resolver = (dir: string | null) => currentBranch(dir ?? session);

	test("git -C puts the commit in the named repository", () => {
		assert.equal(trunkCommitReason(`git -C ${featureDir} commit -m "x"`, resolver, session), null);
		assert.match(
			trunkCommitReason(`git -C ${trunkDir} commit -m "x"`, resolver, session) ?? "",
			/a commit on main/,
		);
	});

	test("a cd earlier in the command does too", () => {
		assert.equal(trunkCommitReason(`cd ${featureDir} && git commit -m "x"`, resolver, session), null);
		assert.match(
			trunkCommitReason(`cd ${trunkDir} && git commit -m "x"`, resolver, session) ?? "",
			/a commit on main/,
		);
	});

	test("a command that names no directory still uses the session cwd", () => {
		assert.match(trunkCommitReason('git commit -m "x"', { [session]: "main" }, session) ?? "", /a commit on main/);
		assert.equal(trunkCommitReason('git commit -m "x"', { [session]: "feat/x" }, session), null);
		// No session cwd known and no branch named: nothing to block on.
		assert.equal(trunkCommitReason('git commit -m "x"', null), null);
	});

	test("a detached HEAD is not a main commit", () => {
		assert.equal(trunkCommitReason(`git -C ${detachedDir} commit -m "x"`, resolver, session), null);
	});

	test("a path that is not a repository is not a main commit", () => {
		assert.equal(trunkCommitReason(`git -C ${plainDir} commit -m "x"`, resolver, session), null);
		assert.equal(trunkCommitReason("git -C /nonexistent/repo commit -m x", resolver, session), null);
	});

	test("a bare branch name cannot describe a directory the command names", () => {
		// The old shape: a string only ever described the session's own repository.
		assert.equal(trunkCommitReason(`git -C ${trunkDir} commit -m "x"`, "main", session), null);
		assert.match(trunkCommitReason('git commit -m "x"', "main", session) ?? "", /a commit on main/);
	});

	test("the segments say which directory they target", () => {
		assert.deepEqual(gitSegments(`cd ${featureDir} && git commit -m "x"`).map((s) => s.dir), [featureDir]);
		assert.deepEqual(gitSegments(`git -C ${trunkDir} commit -m "x"`).map((s) => s.dir), [trunkDir]);
		assert.deepEqual(gitSegments("git status").map((s) => s.dir), [null]);
		// `-c` is a git config flag, not a directory.
		assert.deepEqual(gitSegments("git -c user.name=x commit -m y").map((s) => s.dir), [null]);
		// No space between the flag and its path is still a path.
		assert.deepEqual(gitSegments(`git -C${trunkDir} commit -m x`).map((s) => s.dir), [trunkDir]);
	});

	test("cd takes its path however it is spaced, and after --", () => {
		assert.match(
			trunkCommitReason(`cd  ${trunkDir} && git commit -m x`, resolver, session) ?? "",
			/a commit on main/,
		);
		assert.match(
			trunkCommitReason(`cd -- ${trunkDir} && git commit -m x`, resolver, session) ?? "",
			/a commit on main/,
		);
		assert.match(
			trunkCommitReason(`cd --  ${trunkDir} && git commit -m x`, resolver, session) ?? "",
			/a commit on main/,
		);
	});

	test("an indented cd on its own line still carries over", () => {
		const command = ["git status", `  cd ${trunkDir} && git commit -m x`].join("\n");
		assert.match(trunkCommitReason(command, { [trunkDir]: "main", [session]: "feat/x" }, session) ?? "", /a commit on main/);
	});

	test("a relative path is resolved against the session cwd", () => {
		assert.match(trunkCommitReason("git -C sub commit -m x", { [`${session}/sub`]: "main" }, session) ?? "", /a commit on main/);
		// With no cwd to resolve against, the token is used as written.
		assert.match(trunkCommitReason("git -C relative commit -m x", { relative: "main" }) ?? "", /a commit on main/);
	});

	test("a ~ path is expanded before the lookup", () => {
		assert.match(
			trunkCommitReason("git -C ~/repo commit -m x", { [`${homedir()}/repo`]: "main" }) ?? "",
			/a commit on main/,
		);
	});

	test("a bare branch name is only consulted for the session cwd", () => {
		// The map with no directory named falls back to the empty key.
		assert.equal(trunkCommitReason("git commit -m x", { "": "feat/x" }), null);
		assert.match(trunkCommitReason("git commit -m x", { "": "main" }) ?? "", /a commit on main/);
	});

	test("currentBranch reports null on a detached HEAD", () => {
		assert.equal(currentBranch(detachedDir), null);
	});

	test("through the handler: a commit in another repo on a feature branch runs", async () => {
		const { emit } = setup();
		const { ctx } = createFakeCtx({ cwd: trunkDir }); // the session sits on main
		const [result] = await emit(
			"tool_call",
			{ toolName: "bash", input: { command: `git -C ${featureDir} commit -m "x"` } },
			ctx,
		);
		assert.equal(result, undefined);
	});

	test("through the handler: -C into a main repo is blocked", async () => {
		const { emit } = setup();
		const { ctx } = createFakeCtx({ cwd: featureDir });
		const [result] = await emit(
			"tool_call",
			{ toolName: "bash", input: { command: `git -C ${trunkDir} commit -m "x"` } },
			ctx,
		);
		assert.equal(result?.block, true);
		assert.match(result.reason, /on main/);
	});

	test("through the handler: cd into a main repo is blocked", async () => {
		const { emit } = setup();
		const { ctx } = createFakeCtx({ cwd: featureDir });
		const [result] = await emit(
			"tool_call",
			{ toolName: "bash", input: { command: `cd ${trunkDir} && git commit -m "x"` } },
			ctx,
		);
		assert.equal(result?.block, true);
		assert.match(result.reason, /on main/);
	});
});

/**
 * The parser's own shapes: a hole where a segment used to be, a word that only
 * looks like a `cd`, a `~` that is not an expansion, extra whitespace. Each one
 * decides which directory a git command is judged in, so each one is a guard
 * rule and not a formatting detail.
 */
describe("merge-guard: command shapes the parser has to survive", () => {
	test("an empty segment is dropped, not carried", () => {
		// A trailing `&&` leaves a hole. Kept, the hole becomes a segment that
		// inherits the directory of the command before it.
		assert.deepEqual(
			gitSegments("git status &&").map((s) => s.segment),
			["git status"],
		);
		assert.deepEqual(
			gitSegments("; git status").map((s) => s.segment),
			["git status"],
		);
	});

	test("a cd only counts when it starts the segment", () => {
		// `echo cd /nowhere` prints two words; it does not change directory, and
		// it certainly does not move the next command into /nowhere.
		assert.deepEqual(
			gitSegments("echo cd /nowhere && git status").map((s) => s.dir),
			[null, null],
		);
	});

	test("-C is read after a global flag that takes its own argument", () => {
		assert.match(
			trunkCommitReason("git -c user.name=x -C /p commit -m y", { "/p": "main" }) ?? "",
			/a commit on main/,
		);
		assert.match(
			trunkCommitReason("git --git-dir=/r/.git -C /p commit -m x", { "/p": "main" }) ?? "",
			/a commit on main/,
		);
	});

	test("only a leading ~ is an expansion", () => {
		// A directory whose name contains a tilde is a directory, not a home.
		assert.match(
			trunkCommitReason("git -C /tmp/a~b commit -m x", { "/tmp/a~b": "main" }) ?? "",
			/a commit on main/,
		);
		assert.match(
			trunkCommitReason("git -C ~/repo commit -m x", { [`${homedir()}/repo`]: "main" }) ?? "",
			/a commit on main/,
		);
	});

	test("a relative path ending in / resolves against the session cwd", () => {
		const session = mkdtempSync(join(tmpdir(), "pi-merge-guard-session-"));
		try {
			assert.match(
				trunkCommitReason("git -C sub/ commit -m x", { [`${session}/sub`]: "main" }, session) ?? "",
				/a commit on main/,
			);
		} finally {
			rmSync(session, { recursive: true, force: true });
		}
	});

	test("a path is normalised before the branch lookup", () => {
		// `..` in a directory the command names is the same repository as the
		// normalised path, and the lookup has to agree.
		assert.match(
			trunkCommitReason("git -C /tmp/a/../main commit -m x", { "/tmp/main": "main" }) ?? "",
			/a commit on main/,
		);
	});

	test("whitespace between `stash` and its verb is never a verb", () => {
		// Splitting on a single space leaves an empty token in front of the verb,
		// and an empty verb would be reported as parked work.
		assert.equal(parkReason("git stash  list"), null);
		assert.equal(parkReason("git stash   show"), null);
		assert.equal(parkReason("git stash  pop"), null);
	});
});

/**
 * The branch-name false positive: `\b(trunk|main|master)\b` read `chore/trunk-to-main`
 * as the default branch and refused a plain feature commit. A branch is the default
 * only when its name *is* one of them, optionally behind one remote prefix.
 */
describe("merge-guard: a name that only contains a default branch", () => {
	for (const name of ["trunk", "main", "master", "origin/main", "origin/trunk", "refs/heads/master"]) {
		test(`\`${name}\` is the default branch`, () => {
			assert.equal(isDefaultBranch(name), true, name);
			assert.match(trunkCommitReason('git commit -m "x"', name) ?? "", /a commit on/, name);
		});
	}

	for (const name of [
		"chore/trunk-to-main",
		"feat/main-menu",
		"fix/master-key",
		"feat/x/main",
		// Only a leading refs/heads/ is a prefix, not one buried in a branch name.
		"feat/refs/heads/main",
		"",
		"mainline",
		"main/",
	]) {
		test(`\`${name}\` is not the default branch`, () => {
			assert.equal(isDefaultBranch(name), false, name);
			assert.equal(trunkCommitReason('git commit -m "x"', name), null, name);
			assert.equal(trunkCommitReason(`git -C /tmp/${name} commit -m x`, { [`/tmp/${name}`]: name }), null, name);
		});
	}

	test("a force marker and a refs prefix are stripped, but only at the front", () => {
		assert.ok(mergeReason("git push origin m:main"), "a colon puts the destination on the right");
		assert.ok(mergeReason("git push origin +main"), "+main writes main");
		assert.equal(mergeReason("git push origin +feat/x"), null);
		// A plus or a refs/heads/ buried inside a name is part of that name, not a prefix.
		assert.equal(mergeReason("git push origin feat/+main"), null);
		assert.equal(mergeReason("git push origin feat/refs/heads/main"), null);
	});

	test("spacing never makes an empty token look like a refspec", () => {
		// A remote named main carries a feature refspec: nothing lands on main.
		assert.equal(mergeReason("git  push  main feat/x"), null);
	});

	test("a push that only mentions a default branch in a feature name is free", () => {
		assert.equal(mergeReason("git push origin chore/trunk-to-main"), null);
		assert.equal(mergeReason("git push origin feat/main-menu"), null);
		assert.ok(mergeReason("git push origin trunk"));
		assert.ok(mergeReason("git push origin refs/heads/main"));
		// A refspec's destination is what lands: main into a feature branch writes the feature.
		assert.equal(mergeReason("git push origin main:feat/x"), null);
		assert.ok(mergeReason("git push origin feat/x:main"));
	});
});

/** Which pull request a merge command means, so the gate asks about the right one. */
describe("merge-guard: the pull request a merge command means", () => {
	test("the target names the number and the repo it knows", () => {
		assert.deepEqual(mergeTargets("gh pr merge 4 --squash --delete-branch"), [{ number: "4", repo: null }]);
		assert.deepEqual(mergeTargets("gh pr merge"), [{ number: null, repo: null }]);
		assert.deepEqual(mergeTargets("gh pr merge --auto 12"), [{ number: "12", repo: null }]);
		assert.deepEqual(mergeTargets("gh pr merge 12 -R o/r"), [{ number: "12", repo: "o/r" }]);
		assert.deepEqual(mergeTargets("gh pr merge 12 --repo o/r"), [{ number: "12", repo: "o/r" }]);
		assert.deepEqual(mergeTargets("gh api -X PUT repos/o/r/pulls/7/merge"), [{ number: "7", repo: "o/r" }]);
		assert.deepEqual(mergeTargets("gh api repos/o/r/pulls/7/merges -X POST"), [{ number: "7", repo: "o/r" }]);
		// A number and a slug wider than one character are read whole, and spacing never matters.
		assert.deepEqual(mergeTargets("gh  pr   merge  12  --squash"), [{ number: "12", repo: null }]);
		assert.deepEqual(mergeTargets("gh api  -X PUT repos/owner/repo/pulls/345/merge"), [
			{ number: "345", repo: "owner/repo" },
		]);
		assert.deepEqual(mergeTargets("gh  api -X PUT repos/owner/repo/pulls/345/merge"), [
			{ number: "345", repo: "owner/repo" },
		]);
		assert.deepEqual(mergeTargets("gh pr merge 12 -R   o/r"), [{ number: "12", repo: "o/r" }]);
	});

	test("a command that merges nothing has no targets", () => {
		for (const command of [
			"gh pr merge --help",
			"gh pr view 4 --json reviews",
			"gh pr checks 4",
			"gh pr comment 4 --body ok",
			"git push origin feat/x",
			`echo "gh pr merge 4"`,
			// Dismissing a stale changes-requested review is the way out, not a merge.
			"gh api -X PUT repos/o/r/pulls/7/reviews/3/dismissals -f message=done",
		]) {
			assert.deepEqual(mergeTargets(command), [], command);
		}
	});
});

/** The approval rule itself, decided offline from the facts GitHub returned. */
/** The low-risk gate itself, decided offline from the facts GitHub returned. */
describe("merge-guard: the low-risk gate", () => {
	test("the tier is read from the body, case- and markdown-insensitively", () => {
		assert.equal(reviewTier(LOW_BODY), "low");
		assert.equal(reviewTier("Mission: x\n\nReview tier: **Medium** — code\n"), "medium");
		assert.equal(reviewTier("Review tier : HIGH\n"), "high");
		assert.equal(reviewTier("Review tier:Low"), "low");
		assert.equal(reviewTier("Review  tier: Low"), "low");
		assert.equal(reviewTier("Mission: x\n\nno tier line here\n"), null);
		assert.equal(reviewTier("Review tier: Unknown\n"), null);
		// A word glued after the markdown stars is not a tier.
		assert.equal(reviewTier("Review tier: **xLow\n"), null);
	});

	test("a verified green Low pull request clears the gate", () => {
		assert.equal(lowRiskReason(toMergeFacts(prView(LOW_BODY)) as never), null);
		assert.equal(
			lowRiskReason(toMergeFacts(prView(LOW_BODY, { comments: [cleanProse()] })) as never),
			null,
		);
	});

	test("every check must be finished and green", () => {
		const low = (rollup: unknown[]) => lowRiskReason(toMergeFacts(prView(LOW_BODY, { statusCheckRollup: rollup })) as never) ?? "";
		// SUCCESS, SKIPPED and NEUTRAL are green; a StatusContext SUCCESS is too.
		assert.equal(
			low([
				{ __typename: "CheckRun", name: "a", status: "COMPLETED", conclusion: "SUCCESS" },
				{ __typename: "CheckRun", name: "b", status: "COMPLETED", conclusion: "SKIPPED" },
				{ __typename: "CheckRun", name: "c", status: "COMPLETED", conclusion: "NEUTRAL" },
				{ __typename: "StatusContext", context: "d", state: "SUCCESS" },
			]),
			"",
		);
		// No checks at all is not green.
		assert.match(low([]), /no checks/);
		// Pending: a check run not completed, or a status context pending/expected.
		assert.match(low([{ __typename: "CheckRun", name: "tests", status: "IN_PROGRESS", conclusion: null }]), /pending.*tests/);
		assert.match(low([{ __typename: "CheckRun", name: "tests", status: "COMPLETED", conclusion: "" }]), /pending.*tests/);
		assert.match(low([{ __typename: "StatusContext", context: "ci", state: "PENDING" }]), /pending.*ci/);
		assert.match(low([{ __typename: "StatusContext", context: "ci", state: "EXPECTED" }]), /pending.*ci/);
		// Red: anything not in the green set, named with its conclusion.
		assert.match(low([{ __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "FAILURE" }]), /lint FAILURE/);
		assert.match(low([{ __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "CANCELLED" }]), /lint CANCELLED/);
		assert.match(low([{ __typename: "StatusContext", context: "ci", state: "FAILURE" }]), /ci FAILURE/);
		assert.match(low([{ __typename: "StatusContext", context: "ci", state: "ERROR" }]), /ci ERROR/);
		// Two red checks are both named, comma-separated.
		assert.match(
			low([
				{ __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "FAILURE" },
				{ __typename: "StatusContext", context: "ci", state: "ERROR" },
			]),
			/not green \(lint FAILURE, ci ERROR\)/,
		);
		// A StatusContext with an unreadable state still names its check.
		assert.match(low([{ __typename: "StatusContext", context: "ci", state: "" }]), /ci unreadable/);
		assert.match(low([{ __typename: "StatusContext", context: "ci", state: 7 }]), /ci unreadable/);
		// Two pending checks are both named, comma-separated.
		assert.match(
			low([
				{ __typename: "CheckRun", name: "tests", status: "IN_PROGRESS", conclusion: null },
				{ __typename: "CheckRun", name: "lint", status: "QUEUED", conclusion: null },
			]),
			/pending \(tests, lint\)/,
		);
		// A CheckRun with no status or a non-string status is pending, never a crash.
		assert.match(low([{ __typename: "CheckRun", name: "x", conclusion: "SUCCESS" }]), /pending.*x/);
		assert.match(low([{ __typename: "CheckRun", name: "x", status: 7, conclusion: "SUCCESS" }]), /pending.*x/);
		// A CheckRun named only by its context still carries that name in the refusal.
		assert.match(
			low([{ __typename: "CheckRun", context: "ci", status: "COMPLETED", conclusion: "FAILURE" }]),
			/ci FAILURE/,
		);
		// A shape that cannot be read fails closed.
		assert.match(low([null]), /could not be read/);
		assert.match(low(["nope"]), /could not be read/);
		// An entry with no name is still judged, under a placeholder.
		assert.match(low([{ status: "COMPLETED", conclusion: "FAILURE" }]), /unnamed check/);
		// A StatusContext whose context is not a string is judged under a placeholder too.
		assert.match(
			low([{ __typename: "StatusContext", context: 7, state: "FAILURE" }]),
			/a status context FAILURE/,
		);
	});

	test("the prose review blocks only when a finding is open", () => {
		const review = proseComment(
			"<!-- prose-review -->\n**prose-review** — one question.\n\n1. **too long** — agent/AGENTS.md:23 says it twice\n",
		);
		const comments = (list: ReturnType<typeof proseComment>[]) =>
			proseReason(list.map((c) => ({ author: c.author.login, body: c.body, createdAt: c.createdAt })));
		// No prose-review comment is nothing to answer.
		assert.equal(comments([]), null);
		// A finding nobody answered blocks, and names its label.
		assert.match(comments([review]) ?? "", /open finding.*too long/);
		// An answer posted later by a person, naming the number and the citation, clears it.
		const answer = (body: string, at = "2026-12-24T00:00:02Z", login = "mark") =>
			proseComment(body, at, login);
		assert.equal(comments([review, answer("finding 1 fixed: agent/AGENTS.md:23 now says it once")]), null);
		// Naming the label alone answers a finding with no citation.
		const uncited = proseComment("<!-- prose-review -->\n\n1. **spelling** — a typo\n");
		assert.equal(comments([uncited, answer("spelling fixed")]), null);
		// A numbered reply without the citation does not answer a cited finding.
		assert.match(comments([review, answer("1. fixed")]) ?? "", /open finding/);
		// A longer number that merely contains the finding's digit is not the finding,
		// whether the extra digit comes after it or before it.
		assert.match(comments([review, answer("finding 12 fixed agent/AGENTS.md:23")]) ?? "", /open finding/);
		assert.match(comments([review, answer("finding 21 fixed agent/AGENTS.md:23")]) ?? "", /open finding/);
		// A bot or a comment posted before the review is not an answer.
		assert.match(comments([review, answer("finding 1 fixed agent/AGENTS.md:23", "2026-12-24T00:00:02Z", "ci[bot]")]) ?? "", /open finding/);
		assert.match(comments([review, answer("finding 1 fixed agent/AGENTS.md:23", "2026-12-24T00:00:02Z", "github-actions")]) ?? "", /open finding/);
		// Only a login ending in [bot] is a bot; [bot] in the middle is an ordinary person.
		assert.equal(
			comments([review, answer("finding 1 fixed: agent/AGENTS.md:23", "2026-12-24T00:00:02Z", "mark[bot]fan")]),
			null,
		);
		assert.match(comments([review, answer("finding 1 fixed agent/AGENTS.md:23", "2026-12-23T00:00:00Z")]) ?? "", /open finding/);
		// A later clean review supersedes one with findings, whatever order it is listed in.
		const cleanLater = proseComment("<!-- prose-review -->\n\n1. **contradiction** — no finding\n", "2026-12-24T00:00:05Z");
		assert.equal(comments([review, cleanLater]), null);
		assert.equal(comments([cleanLater, review]), null);
		// A marked comment with no numbered line at all is unreadable, never a pass.
		assert.match(comments([proseComment("<!-- prose-review -->\nI could not answer these.")]) ?? "", /could not be read/);
		// A "no finding" line is not a finding.
		assert.deepEqual(proseFindings("1. **contradiction** — no finding"), []);
		assert.deepEqual(proseFindings("1. **too long** — a/b.ts:4 repeats"), [
			{ n: "1", label: "too long", text: "a/b.ts:4 repeats", cite: "a/b.ts:4" },
		]);
		assert.deepEqual(proseFindings("2. **blank** — "), [
			{ n: "2", label: "blank", text: "(the model left this answer blank)", cite: "" },
		]);
	});

	test("the numbered finding line pins 1-9, the bold label, the anchors and the citation", () => {
		// Every number 1 through 9 is a finding line, carrying its number and bold label.
		for (let n = 1; n <= 9; n++) {
			assert.deepEqual(proseFindings(`${n}. **label ${n}** — src/file${n}.ts:${n} says so`), [
				{
					n: String(n),
					label: `label ${n}`,
					text: `src/file${n}.ts:${n} says so`,
					cite: `src/file${n}.ts:${n}`,
				},
			]);
		}
		// 0 and a two-digit number are outside the 1-9 range.
		assert.deepEqual(proseFindings("0. **zero** — a/b.ts:1"), []);
		assert.deepEqual(proseFindings("10. **ten** — a/b.ts:10"), []);
		// Malformed lines are rejected: missing bold label, unclosed label, missing
		// dot-space, a leading anchor before the number, or a trailing line
		// separator the trailing `$` anchor cannot cross.
		for (const malformed of [
			"1. no bold — a/b.ts:1",
			"1. **unclosed — a/b.ts:1",
			"1. **spa*ced** — a/b.ts:1",
			"1.**no space** — a/b.ts:1",
			" 1. **indented** — a/b.ts:1",
			"x1. **prefixed** — a/b.ts:1",
			"1. **split** — a/b.ts:1\u2028still the same split() line",
		]) {
			assert.deepEqual(proseFindings(malformed), [], JSON.stringify(malformed));
		}
		// The text after the label is captured whole, and the first path:line is the citation.
		assert.deepEqual(
			proseFindings("3. **many words** — left - right, see src/a.ts:12 and src/b.ts:34"),
			[
				{
					n: "3",
					label: "many words",
					text: "left - right, see src/a.ts:12 and src/b.ts:34",
					cite: "src/a.ts:12",
				},
			],
		);
		// A hyphen or em dash with no surrounding spaces still separates label from text.
		assert.deepEqual(proseFindings("4. **tight**—no-space"), [
			{ n: "4", label: "tight", text: "no-space", cite: "" },
		]);
		// Only a leading separator is stripped; a separator inside the text is kept.
		assert.deepEqual(proseFindings("5. **inner** plain - text and em — dash"), [
			{ n: "5", label: "inner", text: "plain - text and em — dash", cite: "" },
		]);
		// Extra spaces around the separator and inside the bold label are stripped.
		assert.deepEqual(proseFindings("6. **  spaced label  **   —   text"), [
			{ n: "6", label: "spaced label", text: "text", cite: "" },
		]);
	});

	test("Medium, High and an unknown tier are never auto-merged", () => {
		const reason = (tier: string) => lowRiskReason(toMergeFacts(prView(tier)) as never) ?? "";
		assert.match(reason("Review tier: Medium\n"), /Medium.*explicit permission/);
		assert.match(reason("Review tier: **High**\n"), /High.*never auto-merged/);
		assert.match(reason("Mission: no tier here\n"), /states no review tier/);
	});

	test("not mergeable, changes requested and an unreadable shape fail closed", () => {
		const withFacts = (over: PrOverrides) => lowRiskReason(toMergeFacts(prView(LOW_BODY, over)) as never) ?? "";
		assert.match(withFacts({ mergeable: "CONFLICTING" }), /CONFLICTING rather than MERGEABLE/);
		assert.match(withFacts({ mergeable: "UNKNOWN" }), /UNKNOWN rather than MERGEABLE/);
		assert.match(withFacts({ mergeable: null }), /unknown rather than MERGEABLE/);
		assert.match(withFacts({ reviewDecision: "CHANGES_REQUESTED" }), /changes requested/);
		assert.match(withFacts({ reviewDecision: "CHANGES_REQUESTED" }), /dismissals/);
		const good = prView(LOW_BODY);
		assert.deepEqual(toMergeFacts(good), {
			body: LOW_BODY,
			mergeable: "MERGEABLE",
			reviewDecision: null,
			statusCheckRollup: good.statusCheckRollup,
			comments: [],
		});
		// A comment with no author (a deleted account) is read, not refused.
		assert.deepEqual(
			toMergeFacts(prView(LOW_BODY, { comments: [{ author: null, body: "x", createdAt: "t" }] }))?.comments,
			[{ author: "", body: "x", createdAt: "t" }],
		);
		// Missing body and createdAt default to empty strings, never undefined.
		assert.deepEqual(
			toMergeFacts(prView(LOW_BODY, { comments: [{ author: null }] }))?.comments,
			[{ author: "", body: "", createdAt: "" }],
		);
		for (const bad of [
			null,
			"nope",
			{ ...good, body: 7 },
			{ ...good, mergeable: 7 },
			{ ...good, reviewDecision: 7 },
			{ ...good, statusCheckRollup: "nope" },
			{ ...good, comments: "nope" },
			{ ...good, comments: [null] },
			{ ...good, comments: ["nope"] },
			{ ...good, comments: [7] },
			{ ...good, comments: [{ author: { login: 7 } }] },
			{ ...good, comments: [{ body: 7 }] },
			{ ...good, comments: [{ createdAt: 7 }] },
		]) {
			assert.equal(toMergeFacts(bad), null, JSON.stringify(bad));
		}
	});
});

/** The gate through the handler: blocked, allowed, and never a guess. */
describe("merge-guard: the low-risk gate through the handler", () => {
	async function merge(command: string, gh: GhRun) {
		const { emit, ctx, notices } = setup(gh);
		const [result] = await emit("tool_call", { toolName: "bash", input: { command } }, ctx);
		return { result, notices };
	}

	test("a Low pull request that is green, mergeable and clean is merged", async () => {
		const { result, notices } = await merge("gh pr merge 4", ghSaying(prView(LOW_BODY, { comments: [cleanProse()] })));
		assert.equal(result, undefined);
		assert.equal(notices.at(-1)?.message, "merge-guard: merge allowed — low-risk, green, mergeable and no open finding");
		assert.equal(notices.at(-1)?.level, "info");
	});

	test("Medium and High block, and the refusal says who may allow it", async () => {
		const medium = await merge("gh pr merge 4", ghSaying(prView("Review tier: Medium\n")));
		assert.equal(medium.result?.block, true);
		assert.match(String(medium.result?.reason), /explicit permission/);
		const high = await merge("gh pr merge 4", ghSaying(prView("Review tier: High\n")));
		assert.equal(high.result?.block, true);
		assert.match(String(high.result?.reason), /never auto-merged/);
		assert.equal(high.notices.at(-1)?.level, "warning");
	});

	test("a pending check blocks a Low pull request and names the check", async () => {
		const view = prView(LOW_BODY, {
			statusCheckRollup: [{ __typename: "CheckRun", name: "suites", status: "QUEUED", conclusion: null }],
		});
		const { result } = await merge("gh pr merge 4 --auto", ghSaying(view));
		assert.equal(result?.block, true);
		assert.match(String(result?.reason), /pending.*suites/);
	});

	test("an open finding blocks a Low pull request", async () => {
		const view = prView(LOW_BODY, {
			comments: [proseComment("<!-- prose-review -->\n\n1. **a finding** — bin/x:1 is wrong\n")],
		});
		const { result } = await merge("gh pr merge 4", ghSaying(view));
		assert.equal(result?.block, true);
		assert.match(String(result?.reason), /open finding.*a finding/);
	});

	test("the merge API endpoint is gated the same way, and asked about the right repo", async () => {
		const asked: string[][] = [];
		const answer = ghSaying(prView(LOW_BODY));
		const { result } = await merge("gh api -X PUT repos/o/r/pulls/7/merge", (args) => {
			asked.push(args);
			return answer(args);
		});
		assert.equal(result, undefined);
		assert.deepEqual(asked, [
			["pr", "view", "7", "-R", "o/r", "--json", "body,mergeable,reviewDecision,statusCheckRollup,comments"],
		]);
	});

	test("each way gh can fail is blocked with its reason", async () => {
		const failures: [string, GhRun][] = [
			["gh pr view failed", () => ({ ok: false, error: "HTTP 502" })],
			["was not JSON", () => ({ ok: true, stdout: "not json" })],
			["was not the shape the guard reads", () => ({ ok: true, stdout: '{"body":7}' })],
		];
		for (const [why, gh] of failures) {
			const { result } = await merge("gh pr merge 4", gh);
			assert.equal(result?.block, true, why);
			assert.match(String(result?.reason), /could not read the review tier and gates/, why);
			assert.match(String(result?.reason), new RegExp(why), why);
		}
	});

	test("the current branch's pull request is asked about by name, and no repo flag is invented", async () => {
		const asked: string[][] = [];
		const answer = ghSaying(prView(LOW_BODY));
		const gh: GhRun = (args) => {
			asked.push(args);
			return answer(args);
		};
		const { result } = await merge("gh pr merge --auto", gh);
		assert.equal(result, undefined);
		assert.deepEqual(asked, [
			["pr", "view", "--json", "body,mergeable,reviewDecision,statusCheckRollup,comments"],
		]);
	});

	test("the refusal names the pull request it could not read", async () => {
		const numbered = await merge("gh pr merge 4", () => ({ ok: false, error: "timeout" }));
		assert.match(String(numbered.result?.reason), /review tier and gates of pull request 4/);
		assert.match(String(numbered.result?.reason), /gh pr view 4 --json/);
		assert.match(String(numbered.result?.reason), /blocked rather than guessed/);
		const branch = await merge("gh pr merge", () => ({ ok: false, error: "timeout" }));
		assert.match(String(branch.result?.reason), /review tier and gates of the current branch's pull request/);
		assert.match(String(branch.result?.reason), /gh pr view --json/);
	});

	test("dismissing a review is untouched", async () => {
		const { result, notices } = await merge(
			"gh api -X PUT repos/o/r/pulls/7/reviews/3/dismissals -f message=done",
			noGh,
		);
		assert.equal(result, undefined);
		assert.equal(notices.length, 0);
	});
});

describe("merge-guard: the gh runner", () => {
	/** A `gh` on PATH that runs `body`; the return value puts PATH back and deletes it. */
	function fakeGh(body: string): () => void {
		const dir = mkdtempSync(join(tmpdir(), "pi-merge-guard-gh-"));
		writeFileSync(join(dir, "gh"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
		const before = process.env.PATH ?? "";
		process.env.PATH = `${dir}:${before}`;
		return () => {
			process.env.PATH = before;
			rmSync(dir, { recursive: true, force: true });
		};
	}

	test("an answer is read as a string", () => {
		const restore = fakeGh(`printf '{"ok":true}'`);
		try {
			assert.deepEqual(defaultGhRun(["pr", "view", "4"]), { ok: true, stdout: '{"ok":true}' });
		} finally {
			restore();
		}
	});

	test("a failure carries its exit status and what gh wrote", () => {
		const restore = fakeGh("printf 'boom\\n' >&2; exit 1");
		try {
			const answer = defaultGhRun(["pr", "view"]);
			assert.equal(answer.ok, false);
			const error = answer.ok === false ? answer.error : "";
			assert.match(error, /Command failed: gh pr view/);
			assert.match(error, /boom/);
		} finally {
			restore();
		}
	});

	test("a silent failure still says something", () => {
		const restore = fakeGh("exit 1");
		try {
			const answer = defaultGhRun(["api", "user"]);
			assert.equal(answer.ok, false);
			assert.match(answer.ok === false ? answer.error : "", /Command failed/);
		} finally {
			restore();
		}
	});
});

describe("merge-guard: a space that switched it off", () => {
	// Three repositories on main, each claimed by a space with a different guards.json.
	const offDir = repoOn("main");
	const onDir = repoOn("main");
	const plainDir = repoOn("main");
	const root = mkdtempSync(join(tmpdir(), "pi-merge-guard-spaces-"));
	const spaces = join(root, "state", "spaces");
	for (const [slug, dir, guards] of [
		["off", offDir, JSON.stringify({ merge_guard: false })],
		["on", onDir, JSON.stringify({ merge_guard: true })],
		["plain", plainDir, undefined],
	] as [string, string, string | undefined][]) {
		mkdirSync(join(spaces, slug), { recursive: true });
		writeFileSync(join(spaces, slug, "space.json"), JSON.stringify({ name: slug, project: dir }));
		if (guards !== undefined) writeFileSync(join(spaces, slug, "guards.json"), guards);
	}
	const keys = ["PI_BOSS_ROOT", "PI_MASTER_ROOT", "PI_HOME", "PI_SPACE_SLUG"] as const;
	const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
	after(() => {
		for (const key of keys) {
			const value = saved[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		for (const dir of [offDir, onDir, plainDir, root]) rmSync(dir, { recursive: true, force: true });
	});

	/** A session standing in `cwd`, with the fixture as the checkout's state. */
	async function runIn(cwd: string, command: string) {
		process.env.PI_BOSS_ROOT = root;
		process.env.PI_MASTER_ROOT = "";
		process.env.PI_HOME = "";
		delete process.env.PI_SPACE_SLUG;
		const { emit, ctx, notices } = setup();
		ctx.cwd = cwd;
		const [result] = await emit("tool_call", { toolName: "bash", input: { command } }, ctx);
		return { result, notices };
	}

	test("a main commit runs and says nothing when merge_guard is false", async () => {
		const { result, notices } = await runIn(offDir, 'git commit -m "x"');
		assert.equal(result, undefined);
		assert.deepEqual(notices, []);
	});

	test("gh pr merge runs without asking about reviews when merge_guard is false", async () => {
		// `noGh` would fail closed if the review gate were reached at all.
		const { result, notices } = await runIn(offDir, "gh pr merge 4 --squash");
		assert.equal(result, undefined);
		assert.deepEqual(notices, []);
	});

	test("a stash is not blocked either: the guard is off for that space", async () => {
		const { result, notices } = await runIn(offDir, "git stash -u");
		assert.equal(result, undefined);
		assert.deepEqual(notices, []);
	});

	test("merge_guard true keeps today's block, byte for byte", async () => {
		const { result, notices } = await runIn(onDir, 'git commit -m "x"');
		assert.equal(result?.block, true);
		assert.match(String(result?.reason), /lands a change on a protected branch/);
		assert.equal(notices.at(-1)?.message, "merge-guard: blocked a merge — ask the user first");
	});

	test("a different space with no guards.json still blocks", async () => {
		const { result, notices } = await runIn(plainDir, 'git commit -m "x"');
		assert.equal(result?.block, true);
		assert.equal(notices.at(-1)?.message, "merge-guard: blocked a merge — ask the user first");
	});

	test("/mergeguard status says the guard is off for this space", async () => {
		process.env.PI_BOSS_ROOT = root;
		process.env.PI_MASTER_ROOT = "";
		process.env.PI_HOME = "";
		delete process.env.PI_SPACE_SLUG;
		const { ctx, commands, notices } = setup();
		ctx.cwd = offDir;
		await commands.get("mergeguard").handler("status", ctx);
		assert.equal(notices.at(-1)?.message, "merge-guard: off for this space (guards.json)");
		assert.equal(notices.at(-1)?.level, "info");
		ctx.cwd = plainDir;
		await commands.get("mergeguard").handler("status", ctx);
		assert.equal(notices.at(-1)?.message, "merge-guard: landing blocked");
	});
});
