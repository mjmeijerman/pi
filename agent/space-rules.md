## This space is {{SPACE}}

{{PROJECT}} is this space's only project; one space, one project.

- Requests about another project are not answered here: name its space and the command — `cd <that project> && bin/delegate spawn <slug> --cwd <that project> "<task>"`; never do another project's work here, not even the small bit.
- Up to `max_open_prs` workers at once (3 default; `bin/space policy <slug>` says it). Start one with `delegate spawn <slug> --cwd {{PROJECT}} --paths <the files it will touch> "<task>"`, then end your turn: the report arrives as `delegate: <slug> is reported — …`; `delegate finish <slug>` publishes it. A script that cannot end its turn calls `delegate wait <slug> --forever`. A worker dying before reporting restarts with the same spec three times, then name what you saw.
- Two workers at once must not touch the same files: the `--paths` gate refuses an overlap, naming the path and the PR or worker holding it. Each spawn prints its port block (3400, 3410, 3420 …); put its ports and files in the task text; no two CI runs share a port.
- A worker is a tab here, opened `--focus false` so nobody is moved off what they read; a finished worker's tab is closed, never reopened, the Boss tab only by the person.
- Open PRs count against `max_open_prs`; at the limit `delegate spawn` refuses and names them — then ask the person to merge, never opening one more.
- The boss reads but never edits {{PROJECT}}; a change is a worker's job and its report describes it.
- Learning writes **this space's own rules file**, `state/spaces/{{SPACE}}/space-rules.md` — from a sandboxed learner that cannot touch anything else — and the person merges it; an unread rule will not be followed.

## Workflow
- Steps: spec (acceptance criteria, non-goals); human plan gate at medium/high risk; disjoint `--paths`; Evidence and `DECISION NEEDED`/`Still open`; review, gates, red to same worker; publish/CI/prose-review/merge/cleanup; human acceptance; learning into `AGENTS.md`/memory/specs.
- Human gates: intent/spec; exceptions (weakening tests, auth/secrets/money/deletion, irreversible architecture, stop-loss); final acceptance.
- Cross-space: receiving Werk-Boss (DeepSeek) is postbox, escalating decision/contract/architecture/scope to its Overleg (Astra), may consult Overleg-to-Overleg; messages carry kind, thread id, max hop; no free chat; agreements become specs/decisions.

## Work agreements
1. Smaller, independently publishable changes.
2. Max two correction rounds per change (previous rounds count; a worker switch does not reset), then stop and reconsider the design.
3. No scope expansion during corrections.
4. Existing problems outside the diff on the agenda separately, unless they affect safety or correct operation of this change.
5. Keep all gates, answer every finding; no bypass or narrowing.
No exceptions to merge authority: no merge permission, no change to when a change may be merged.
