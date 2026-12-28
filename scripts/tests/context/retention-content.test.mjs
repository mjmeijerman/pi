// Regression for the retention content bug: a payload can shrink under budget while the
// retained state still carries stale Do rules and prose pseudopaths (head/rg, offset/limit).
// The fixture is exact: tokensBefore is 66773 est. tokens (OM ceil(chars/4)).

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import {
  retainTail,
  readRetentionOptions,
  afterCompactionBudget,
  parseStateMessage,
  extractPaths,
  RETENTION_ENV,
} from "../../../agent/extensions/lib/context-limits.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  readFileSync(resolve(HERE, "../fixtures/context-space-bridge/retention-content.json"), "utf8"),
);

const usr = (content) => ({ role: "user", content });
const asst = (content) => ({ role: "assistant", content });

for (const role of fixture.roles) {
  test(`retention content stays clean under the ${role} budget`, () => {
    const oldState = [
      ...fixture.oldState,
      `[pi context-retention] status: ${fixture.historicalStatus.replace("__ROLE__", role)}`,
    ].join("\n");
    const padChars = fixture.beforeTokens * 4 - fixture.mission.length - fixture.ack.length;
    const messages = [usr(oldState), asst("x".repeat(padChars)), usr(fixture.mission), asst(fixture.ack)];
    const options = readRetentionOptions({ [RETENTION_ENV]: "1", PI_SPACE_ROLE: role });
    const r = retainTail(messages, options);
    assert.equal(r.tokensBefore, fixture.beforeTokens);
    assert.equal(r.verification.ok, true, r.reason);
    const budget = afterCompactionBudget(role).total;
    assert.ok(r.tokensAfter <= budget, `${r.tokensAfter} <= ${budget}`);
    const out = r.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    for (const forbidden of fixture.forbiddenSubstrings) {
      assert.equal(out.includes(forbidden), false, `retained output must not include ${forbidden}`);
    }
    for (const required of fixture.requiredSubstrings) {
      assert.equal(out.includes(required), true, `retained output must include ${required}`);
    }
    const state = r.messages.find(
      (m) => typeof m.content === "string" && m.content.startsWith("[pi context-retention] retained state"),
    );
    assert.ok(state, "retained state message exists");
    assert.deepEqual(parseStateMessage(state.content).paths, [fixture.realPath]);
    assert.equal(parseStateMessage(state.content).lines.some((l) => l.includes("old finished instruction")), false);
    assert.deepEqual(extractPaths("head/rg offset/limit user/assistant"), []);
  });
}
