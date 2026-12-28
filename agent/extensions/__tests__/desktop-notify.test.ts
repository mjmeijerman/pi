import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFakePi, whenChildrenIdle } from "./helpers/fake-pi.ts";

// Exercises agent/extensions/desktop-notify.ts.
// Silent agents (blip 95): desktop-notify must never invoke gdbus/Notify, for any event.
test("desktop-notify never calls gdbus for any event", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-notify-"));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  const log = path.join(dir, "calls.log");
  const gdbus = path.join(bin, "gdbus");
  fs.writeFileSync(gdbus, `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\nexit 0\n`);
  fs.chmodSync(gdbus, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    const mod = await import("../desktop-notify.ts");
    const pi = createFakePi();
    const handler = mod.default;
    // Load the extension with a fresh fake pi; it must register no listeners at all.
    handler(pi);
    for (const ev of ["agent_settled", "ui_prompt_start", "agent_start", "agent_end", "error", "herdr:blocked"]) {
      await pi.emit(ev, { aborted: false, kind: "info", title: "t", message: "m", error: "x", messageText: "b" });
    }
    await whenChildrenIdle();
    assert.equal(fs.existsSync(log), false, "gdbus must never be called");
  } finally {
    process.env.PATH = oldPath;
  }
});
