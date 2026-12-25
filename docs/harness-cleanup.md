# Harness cleanup

Owner: Mark Meijerman (`mjmeijerman`)
Review: 2027-06-25 — whenever the cleanup policy or an archive location changes.

`bin/harness-cleanup` tidies the local state a long-lived pi checkout accumulates: old session
files, finished reports, old proposals, unused snippets/prompts, unbounded logs and the dictation
venv whose extension is gone. Radar Vol. 35 blips 36 (agent instruction bloat) and 29 (harness
quality evaluation): state and instruction surface nobody measured or retired.

The tool is safe by default. Without `--apply` it prints the plan and changes nothing; `--apply`
is the only mode that archives, trims or deletes. Destructive cleanup is never run on live state
by the test suite, which builds temp roots instead.

## Usage

```bash
bin/harness-cleanup                 # dry-run on this checkout
bin/harness-cleanup --json          # the same plan as JSON
bin/harness-cleanup --only logs     # one section: sessions reports state proposals snippets prompts logs dictation
bin/harness-cleanup --apply         # perform the plan
bin/harness-cleanup --root DIR --now 2026-12-25T12:00:00Z --apply
```

Exit 0 when the dry-run or apply completes, 1 when an archive, verification or write fails, 2 on a
usage error.

## What it does, and what it refuses to touch

- **Sessions**: `agent/sessions/**/*.jsonl` older than 14 days are archived to
  `state/archive/harness-cleanup/sessions-<stamp>.tar.gz`. Anything named by the active session
  map is kept: every `session_path` in `agent/herdr-resume/*.json`, and every `--session` (or
  `canary_resume.session`) in `state/spaces/*/space.json`. Active and resume sessions are never
  aged out.
- **Reports**: `state/spaces/*/reports/*.md` older than 30 days are archived to
  `reports-<stamp>.tar.gz`, except a report named by a live delegation
  (`state/spaces/*/delegations.json`), by `state/cache/worker-status.json`, or one that mentions an
  open PR (`state/cache/open-prs.json` with `state: OPEN`, or an open `pr:<n>` todo). Open-PR
  evidence and running-worker reports stay in place.
- **State assets**: preflight receipts (`state/preflight`, `state/spaces/*/state/preflight`),
  `state/backups` files, old `state/wip-*.patch` and old `agent/reports/stryker` artifacts older
  than 30 days are archived to `state-assets-<stamp>.tar.gz`. Empty `state/read` markers older than
  30 days are deleted.
- **Proposals**: `agent/proposals/*.md` that are empty, `# Nothing` (or `**Verdict:** nothing`),
  or older than 30 days with no successful `publish`/`applied` row in
  `agent/proposals/runs.jsonl` are deleted. `runs.jsonl` and `publish-log.jsonl` are the audit log
  and are never changed. A proposal tied to an open PR via `publish-log.jsonl` is kept.
- **Snippets**: unreferenced `agent/snippets/**/*.md` are archived to `snippets-<stamp>.tar.gz`.
  The prompt-snippets package is gone and the tree no longer references these files, so they are
  removed from the harness (the live cleanup that retired them was not run by this tool).
- **Prompts**: `agent/prompts/*.md` unreferenced outside `agent/prompts/` and older than 30 days
  (or marked `retired`/`outdated`/`status: retired`) are archived to `prompts-<stamp>.tar.gz`.
  `grill.md`, `learn.md` and `learn-space.md` stay: extensions, evals and docs reference them.
- **Logs**: `*.log` under `agent/`, `agent/herdr-resume/`, `state/`, `state/spaces/*/state/` plus
  `agent/suggestions.jsonl` keep lines newer than 30 days and at most the last 5 MB, whichever is
  smaller. A log is rewritten through a temp file, never truncated in place; an undated file older
  than 30 days is emptied.
- **Dictation**: `agent/dictation/venv` is removed only when `agent/extensions/dictation.ts` is
  absent. The extension was retired in #450; without that check the venv would have been a 1.5 GB
  orphan. If the extension is present the venv is kept and the plan says why.

Every archive is a `.tar.gz` under `state/archive/harness-cleanup/`. Before any original is
unlinked the archive is extracted into a temp directory and every file is compared by sha256 to its
pre-archive copy; a mismatch removes the tar and leaves the tree untouched.

## Recurring audit reminder (relocated from `audit-due`)

The `audit-due` extension was retired in #450; the reminder now lives in documentation and todo.
Before starting a pass, read `state/audit/last.json` and run `bin/harness-audit` when the file is
missing or its `ts` is older than 30 days. `docs/radar-conformance.md` §6 carries the same rule.
To put it on the space board instead of a session banner:

```bash
bin/todo add harness "Periodic harness audit due — read state/audit/last.json; run bin/harness-audit if missing or older than 30 days" \
  --source audit:due --priority high
```

The audit itself is still `make audit` (`bash scripts/harness-check.sh` plus `bin/harness-audit`).

## Tests

`bash scripts/tests/test-harness-cleanup.sh` builds temp roots and proves: dry-run writes nothing;
old inactive sessions are archived losslessly and removed while active/resume sessions stay; old
reports are archived losslessly while live-worker and open-PR reports stay; empty/# Nothing and old
failed proposals are deleted while `runs.jsonl`/`publish-log.jsonl` stay byte-identical; unused
snippets and old unused prompts are archived losslessly while referenced ones stay; log retention
caps both age and 5 MB; the dictation venv is removed only with the extension absent; and the
relocated audit reminder is documented here.
