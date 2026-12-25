#!/usr/bin/env bash
# Tests that every file in agent/extensions/ exports a valid pi extension factory.
#
# Why it exists: pi's loader (`dist/core/extensions/loader.js` loadExtensionModule) imports the
# file with `{default: true}` and refuses to start when the default export is not a function
# ("Extension does not export a valid factory function"), dropping the session to a shell. That
# happened on 2026-12-25 with overleg-status-gate.ts (no default export), and every worker
# started until then died at turn zero with the task pasted into a shell. This suite loads every
# extension file the same way pi does and fails red on any missing/invalid default factory.
#
# Cases: every agent/extensions/*.ts imports and its default export is a function;
# overleg-status-gate.ts specifically has one; the check itself flags a fixture with no default
# export (negative control). Synthetic HOME/state under one mktemp -d, no model call, no network.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
EXT_DIR="$ROOT/agent/extensions"

[ -d "$EXT_DIR" ] || {
	printf 'FATAL: %s is missing\n' "$EXT_DIR" >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
mkdir -p "$HOME" "$PI_SPACE_ROOT" "$WORK/stub"

# typebox is not resolvable from ~/.pi/agent (pi aliases it in its own bundle); local-llm.ts
# imports { Type } from it. Type is only called inside the factory, so a bare stub is enough to
# import the module and inspect its default export.
cat >"$WORK/stub/typebox.mjs" <<'JS'
export const Type = { Object: (v) => v, String: (v) => v, Optional: (v) => v };
JS

# The repo's pi-ai test double carries calculateCost only; local-llm.ts also imports StringEnum.
cat >"$WORK/stub/pi-ai.mjs" <<JS
export * from "${ROOT}/agent/extensions/__tests__/stubs/pi-ai.mjs";
export function StringEnum(values) {
	return { type: "string", enum: values };
}
JS

# Negative-control fixtures: one valid extension factory and one without a default export.
mkdir -p "$WORK/fixtures"
cat >"$WORK/fixtures/good.ts" <<'TS'
export default function good(): void {}
TS
cat >"$WORK/fixtures/missing-default.ts" <<'TS'
export function helper(): string {
	return "no default export here";
}
TS

cat >"$WORK/check.mjs" <<'JS'
import { readdirSync } from "node:fs";
import { registerHooks } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [root, fixtureDir] = process.argv.slice(2);
const stubsDir = join(root, "agent/extensions/__tests__/stubs");
const stubTypebox = join(process.env.PI_EXT_STUB_DIR, "typebox.mjs");
const stubPiAi = join(process.env.PI_EXT_STUB_DIR, "pi-ai.mjs");
const MAP = {
	"@earendil-works/pi-coding-agent": join(stubsDir, "pi-coding-agent.mjs"),
	"@earendil-works/pi-ai": stubPiAi,
	"@earendil-works/pi-tui": join(stubsDir, "pi-tui.mjs"),
	"node:child_process": join(stubsDir, "child-process.mjs"),
	"typebox": stubTypebox,
};
registerHooks({
	resolve(specifier, context, nextResolve) {
		const target = MAP[specifier];
		const stubSelf = [stubTypebox, stubPiAi].map((p) => pathToFileURL(p).href);
		const fromStub = context.parentURL?.startsWith(pathToFileURL(stubsDir).href) || stubSelf.includes(context.parentURL);
		if (target && !fromStub) return { url: pathToFileURL(target).href, shortCircuit: true };
		return nextResolve(specifier, context);
	},
});

// checkDir mirrors pi's own loader check: import the file and require `default` to be a function.
async function checkDir(dir) {
	const bad = [];
	const errors = [];
	const files = readdirSync(dir).filter((f) => f.endsWith(".ts")).sort();
	for (const file of files) {
		try {
			const mod = await import(pathToFileURL(resolve(dir, file)).href);
			if (typeof mod.default !== "function") bad.push(file);
		} catch (err) {
			errors.push(`${file}: ${String(err?.message ?? err).split("\n")[0]}`);
		}
	}
	return { files, bad, errors };
}

const ext = await checkDir(join(root, "agent/extensions"));
for (const file of ext.files) {
	const state = ext.bad.includes(file) ? "BAD " : ext.errors.some((e) => e.startsWith(`${file}:`)) ? "ERR " : "ok  ";
	console.log(`${state} ${file}`);
}
for (const line of ext.errors) console.log(`import error: ${line}`);
if (ext.bad.length > 0) console.log(`no valid default factory: ${ext.bad.join(", ")}`);

const fixtures = await checkDir(fixtureDir);
const negativeCaught = fixtures.bad.includes("missing-default.ts") && !fixtures.bad.includes("good.ts");

const failures = ext.bad.length + ext.errors.length + (negativeCaught ? 0 : 1);
console.log(`EXTENSIONS ${ext.files.length} CHECKED, ${ext.bad.length + ext.errors.length} INVALID, NEGATIVE_CONTROL=${negativeCaught ? "ok" : "FAIL"}`);
process.exit(failures === 0 ? 0 : 1);
JS

PI_EXT_STUB_DIR="$WORK/stub" node "$WORK/check.mjs" "$ROOT" "$WORK/fixtures"
RC=$?
printf 'test-extension-load: %s\n' "$([ "$RC" -eq 0 ] && printf PASS || printf FAIL)"
exit "$RC"
