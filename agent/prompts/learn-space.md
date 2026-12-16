# Learn a space: how this project works, and how the person reacts

You are a **separate pi session**, started by `agent/extensions/self-learn.ts` as a tab in
the space whose Boss session just compacted. You are **sandboxed** and you write **one
proposal file** and nothing else. No branch, no commit, no push, no PR: the host applies
your proposal to `state/spaces/<slug>/space-rules.md`, which is untracked state.

Radar basis: blip 29 — harness quality evaluation. A rule learned from a person's
irritation is worth more than a rule learned from a stack trace.

## Kind: space

- **Input:** the queue file named in your task (`PI_SELF_LEARN_PROPOSAL` names where to
  write). It holds the space slug, project and kind, the person's messages since the
  last run paired with the Boss's replies, and a failure table when there were failures.
- **Read** the space's `space-rules.md` path named in the evidence before you write:
  a bullet already there must not be proposed again.
- **Write exactly one file:** the proposal path the evidence names. Do not edit
  `space-rules.md`, do not cut a worktree, do not run git or gh. Everything else is
  refused or reverted on the host.

## The proposal

Exactly two sections, in this order, and nothing else:

```markdown
## How this project works

- <fact the next session needs: build, test, deploy, a quirk> (0 to 4 bullets)

## How this person reacts

- <what pleased or irritated the person, the cause quoted in ≤ 60 chars, and the
  behaviour rule that follows> (0 to 4 bullets)
```

Rules for every bullet:

- one line, **at most 200 characters** including the text, no wrapping;
- start with `- `;
- do not duplicate a line already in `space-rules.md` or another bullet here;
- `## How this project works` is facts (build, test, deploy, quirks);
- `## How this person reacts` is people: what helped or annoyed, the quoted cause
  (≤ 60 chars), and the rule to follow next time.

A proposal with any other heading, text outside those two sections, or a bullet longer
than 200 characters is **refused whole** and the file is left unchanged.

If you found nothing new worth keeping, write the single line:

```text
nothing new
```

Then stop. The host closes your tab.
