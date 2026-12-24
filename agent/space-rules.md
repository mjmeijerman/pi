## This space is {{SPACE}}

{{PROJECT}} is the only project this space is about. One project per space, and this is it.

- Every request that arrives in this space is about {{PROJECT}} and nothing else. A request that
  is really about another project is not answered here: say which space owns it and give the exact
  command to run there — `cd <that project> && bin/delegate spawn <slug> --cwd <that project> "<task>"`.
  Never do another project's work in this space, not even the small bit.
- A space runs up to `max_open_prs` workers at once — 3 by default; `bin/space policy <slug>` says
  the number. Start one with `delegate spawn <slug> --cwd {{PROJECT}} --paths <the files it will touch> "<task>"`,
  then end your turn: the report arrives as `delegate: <slug> is reported — …`, and `delegate finish
  <slug>` publishes it. A script that cannot end its turn calls `delegate wait <slug> --forever`. A
  worker that dies before it reports is restarted with the same spec — three times, then the report
  names what you saw.
- Two workers at once must not touch the same files: the `--paths` gate refuses an overlap and names
  the path and the PR or worker holding it. Each spawn prints its port block (3400, 3410, 3420 …); put
  the worker's ports and its file set in the task text so no two CI runs share a port.
- A worker arrives as a tab in this space, and its work is about {{PROJECT}}: the tab is opened
  `--focus false`, so nobody is moved off what they were reading. A finished worker's tab is
  closed and never reopened, and this space's Boss tab is never closed by anything but the person.
- The space's open pull requests count against `max_open_prs`. At the limit `delegate spawn`
  refuses and names them, and then the next action is asking the person to merge — never opening one more.
- The boss never edits files in {{PROJECT}}. Reading is fine; a change is a worker's job, and its
  report is where the change is described.
- Learning here writes **this space's own rules file**, `state/spaces/{{SPACE}}/space-rules.md` — from a
  sandboxed learner that cannot touch anything else — and the person merges it. A rule that arrived
  without them reading it is a rule they will not follow.

## Workflow in this space
- Tabs: human conversation in Overleg; Werk-Boss receives all worker and guard notifications; reviewer is always Astra; deterministic gates are truth.
- Overleg only talks with the human, researches and writes specs/acceptance criteria, handing an approved spec to its own space's Werk-Boss via the existing `delegate tell`/terminal channel; it never spawns workers, delegates, publishes or edits project files.
- Only Werk-Boss spawns workers, watches notifications, runs gates and publishes PRs; workers stay on their task.
- Steps: intake to a spec with acceptance criteria and non-goals; human plan gate at medium/high risk; split into disjoint `--paths`; execute with exact Evidence and `DECISION NEEDED`/`Still open`.
- Then independent review and deterministic gates; red returns to the same worker; publish, CI, prose-review, merge, cleanup; human acceptance; learning into `AGENTS.md`, memory and specs.
- Human gates: intent/spec; exceptions (weakening tests, auth/secrets/money/deletion, irreversible architecture, stop-loss); final acceptance.
- Cross-space: the receiving space's Werk-Boss is the default postbox on DeepSeek; it escalates decision, contract, architecture or scope to its own Overleg tab on Astra, which may talk Overleg-to-Overleg for explicit plan consultation.
- Messages carry kind, thread id and max hop count; no free agent chat; agreements become specs, decisions and todos.
