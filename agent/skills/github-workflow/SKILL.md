---
name: github-workflow
description: Branch naming, conventional commits, syncing a branch and reading CI on a PR — the harness rules in AGENTS.md own publishing and merging. Use for any git or GitHub task.
---

# GitHub Workflow

## Identity

Pushes and PRs from a session go through the harness — `bin/publish`, `bin/delegate finish` — which
pushes as `vlek-ai-agent`. Never set `user.name` to `mjmeijerman` and never push on Mark's key:
`git-hooks/scan-identity.sh` refuses it. The person merges; `agent/extensions/merge-guard.ts` blocks
`gh pr merge` from an agent.

## Branch and commit

- `feat/ fix/ docs/ chore/ refactor/ test/`, short kebab-case (`feat/add-login`), always off the latest `main`, never off a branch.
- Conventional Commits: `<type>(<scope>): <subject>`, imperative, ≤ 72 chars, no trailing period; the body says **why**, and an issue is referenced with `Closes #n`.

## Before a PR

- `git fetch origin && git switch -c <type>/<slug> origin/main`
- Review your own diff: `git diff origin/main...HEAD` — no debug code, no secrets.
- `make pr-check BODY=<file>` is the body gate; start the body from `.github/pull_request_template.md`.

## Review cycle and conflicts

- Answer every comment, or reply why you disagree — never silently ignore; push fixes to the same branch, the PR updates itself.
- To sync: `git rebase main` (or merge `main` in) and fix conflicts on the branch; `--force-with-lease` only on your own branch, never on `main` or a shared branch.

## Cheatsheet

```bash
git fetch origin && git switch -c feat/my-change origin/main   # start
git diff origin/main...HEAD                                    # review
git push -u origin feat/my-change                              # push
gh pr view -w                                                  # open in browser
gh pr checks <number>                                          # CI status
```
