# Redundancy inventory — harness

**Status: approval only. Nothing on this list has been removed or changed.**

Generated from the checkout at `149585c`; reproducible commands are in
`reports/harness-audit.md`. Line numbers are evidence at that commit.

## Candidate removals / consolidations

| # | Candidate | Evidence (`file:line`) | Why redundant | Approval decision |
|---|---|---|---|---|
| 1 | `usage()` helper | `bin/ci:83`, `bin/context-audit:117`, `bin/context-settings:56`, `bin/guard:295`, `bin/notify:231`, `bin/overleg-inbox:33`, `bin/pr-ready:171`, `bin/preflight:2025`, `bin/prose-review:43`, `bin/publish:539`, `bin/space:104`, `bin/test-changed:49`, `scripts/context-budget-gate.sh:30`, `scripts/harness-check.sh:124`, `scripts/pr-gate.sh:71` | 15 copies of the same usage printer | keep / replace with shared helper |
| 2 | `die()` helper | 15 files from `bin/context-settings:76` to `scripts/prune-sessions.sh:31` | 15 copies | keep / shared helper |
| 3 | `say()` helper | 7 files (`bin/delegate:363` … `bin/space:101`) | 7 copies | keep / shared helper |
| 4 | `need()` | `bin/delegate:365`, `bin/space:102`, `scripts/agent-pane.sh:66` | 3 copies | keep / shared helper |
| 5 | `json_field()` | `bin/delegate:367`, `bin/space:161` | 2 copies | keep / shared helper |
| 6 | `json_escape()` | `bin/notify:80`, `scripts/harness-check.sh:135` | 2 copies | keep / shared helper |
| 7 | `cmd_list()` | `bin/delegate:4551`, `bin/overleg-inbox:194`, `bin/space:483`, `scripts/agent-pane.sh:563` | 4 command functions with same name | inspect callers before removal |
| 8 | `cmd_show()` | `bin/context-settings:120`, `bin/overleg-inbox:249`, `bin/space:574`, `scripts/agent-pane.sh:443` | 4 copies | inspect callers |
| 9 | `cmd_close()` | `bin/delegate:5660`, `scripts/agent-pane.sh:479` | 2 copies | inspect callers |
| 10 | `cmd_spawn()` | `bin/delegate:3505`, `scripts/agent-pane.sh:281` | 2 copies | inspect callers |
| 11 | `space_tabs()` | `bin/delegate:5551`, `bin/space-lib.sh:131` | 2 copies | candidate for shared lib |
| 12 | `wait_tick_seconds()` | `bin/delegate:4323`, `bin/pr-ready:120` | 2 copies | candidate for shared lib |
| 13 | `verdict()` | `bin/publish:334`, `scripts/harness-check.sh:193` | 2 copies | inspect semantics (possibly different) |
| 14 | `report()` | `bin/pr-ready:579`, `scripts/learn-publish.sh:284` | same name, different use | do not remove until inspected |
| 15 | `resolve()` | `bin/preflight:2037`, `scripts/agent-pane.sh:120` | same name, different use | do not remove until inspected |
| 16 | `record()` | `scripts/harness-check.sh:142`, `scripts/learn-publish.sh:317` | same name, different use | do not remove until inspected |

## Existing audit findings (not removals by themselves)

`bin/harness-audit --json` reports 221 findings across 25 files:
188 boosters, 7 prescribed steps, 21 uncheckable, 5 duplicated, 0 over budget.
Those findings are prompts for review, not an automatic deletion list.

## Limit

Only duplicate definitions in `bin/*` and `scripts/*.sh` were mechanically
counted. Duplicate behavior with different names, and duplicated prose rules,
were not exhaustively classified in this pass; they are listed as unknown rather
than zero.
