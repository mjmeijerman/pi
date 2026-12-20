// The chat mod's copy/reply split: message text is selectable and copyable, and replying is a
// separate button so dragging over text never turns into a quote.
//
// Plain node: no herdr-app, no gpui-*, no home folder. `env -i node --test
// scripts/tests/test-chat-copy-reply.test.mjs` runs it on a machine that never opened the app.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { SELECTABLE_METHODS, copyMessageText, selectableElement } from "../../herdr-mods/chat/chat.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const MAIN = readFileSync(`${HERE}../../herdr-mods/chat/main.js`, "utf8");

test("copying takes the message body verbatim, never its sender label", () => {
	assert.equal(copyMessageText("regel een\nregel twee"), "regel een\nregel twee");
	assert.equal(copyMessageText({ text: "  vet  " }), "  vet  ");
	assert.equal(copyMessageText({ label: "harness / Boss" }), "");
	assert.equal(copyMessageText(null), "");
	assert.equal(copyMessageText(undefined), "");
});

test("selectableElement finds the kit's selection builder and falls back safely", () => {
	assert.ok(SELECTABLE_METHODS.includes("text_selectable"));
	assert.ok(SELECTABLE_METHODS.includes("selectable"));

	const calls = [];
	const element = {
		text_selectable(value) {
			calls.push(value);
			return { applied: value };
		},
	};
	assert.deepEqual(selectableElement(element), { applied: true });
	assert.deepEqual(calls, [true]);

	// A kit that only offers another name still gets used.
	const other = { allow_selection: (value) => ({ picked: "allow", value }) };
	assert.deepEqual(selectableElement(other), { picked: "allow", value: true });

	// A builder that takes no argument is retried once without true.
	let attempts = 0;
	const noArg = {
		selectable(value) {
			attempts++;
			if (value === true) throw new Error("takes no args");
			return { calledWith: value };
		},
	};
	assert.deepEqual(selectableElement(noArg), { calledWith: undefined });
	assert.equal(attempts, 2);

	// Nothing on the element: it comes back unchanged, never a crash or a thrown guess.
	const plain = { id: () => plain };
	assert.equal(selectableElement(plain), plain);
	assert.equal(selectableElement(null), null);
});

test("a bubble has no click-reply: it is selectable, and copy/reply are explicit buttons", () => {
	const start = MAIN.indexOf("let bubble = div()");
	const end = MAIN.indexOf("bubble = selectableElement(bubble);", start);
	assert.ok(start > 0 && end > start, "the bubble chain must be built and made selectable");
	const chain = MAIN.slice(start, end);
	assert.doesNotMatch(chain, /\.on_click\(/);
	assert.doesNotMatch(chain, /\.cursor_pointer\(/);
	assert.doesNotMatch(chain, /\.hover\(/);
	assert.match(MAIN, /bubble = selectableElement\(bubble\)/);

	assert.match(MAIN, /`chat-copy-\$\{at\}-\$\{i\}`/);
	assert.match(MAIN, /copyMessageText\(message\)/);
	assert.match(MAIN, /`chat-reply-\$\{at\}-\$\{i\}`/);
	assert.match(MAIN, /this\.reply = \{ label: item\.label, text: message\.text \}/);
	// The reply assignment sits inside a button handler, not on the bubble itself.
	const replyAt = MAIN.indexOf("this.reply = { label: item.label, text: message.text }");
	assert.ok(replyAt > end, "reply assignment must be after the bubble action chain");
});

test("copying writes the clipboard through the app if present, else an X11 clipboard tool", () => {
	assert.match(MAIN, /async function writeClipboard\(text, cx\)/);
	assert.match(MAIN, /gpuiKit/);
	assert.match(MAIN, /writeClipboard/);
	assert.match(MAIN, /wl-copy/);
	assert.match(MAIN, /xclip/);
	assert.match(MAIN, /async copyText\(text, cx\)/);
	assert.match(MAIN, /this\.notice = ok \? "gekopieerd"/);
	assert.match(MAIN, /kopiëren naar klembord mislukt/);
});
