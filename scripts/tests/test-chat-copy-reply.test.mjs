// The chat mod's copy/reply split: message text is selectable and copyable through the real
// TextView selection API, and replying is a separate button so dragging over text never turns
// into a quote.
//
// Plain node: no herdr-app, no gpui-*, no home folder. `env -i node --test
// scripts/tests/test-chat-copy-reply.test.mjs` runs it on a machine that never opened the app.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { SELECTION_COLOR, UNREAD_LABEL, chatReadPlan, composerKeyAction, copyMessageText, isCopyChord, parseChatRead, withUnreadMarker } from "../../herdr-mods/chat/chat.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const MAIN = readFileSync(`${HERE}../../herdr-mods/chat/main.js`, "utf8");
const PURE = readFileSync(`${HERE}../../herdr-mods/chat/chat.mjs`, "utf8");

test("copying takes the message body verbatim, never its sender label", () => {
	assert.equal(copyMessageText("regel een\nregel twee"), "regel een\nregel twee");
	assert.equal(copyMessageText({ text: "  vet  " }), "  vet  ");
	assert.equal(copyMessageText({ label: "harness / Boss" }), "");
	assert.equal(copyMessageText(null), "");
	assert.equal(copyMessageText(undefined), "");
});

test("chat-read state: first visit has no unread marker, new messages and sidebar state do", () => {
	// First direct open with no state yet: mark visible messages read, no marker at the top.
	const first = chatReadPlan({}, "t1z5", 5);
	assert.equal(first.unreadFrom, null);
	assert.deepEqual(first.reads.t1z5, { lastReadCount: 5, unreadFrom: null });
	assert.equal(first.changed, true);

	// Sidebar already set unreadFrom=2, lastReadCount=5: keep that marker, no rewrite.
	const sidebar = chatReadPlan({ t1z5: { lastReadCount: 5, unreadFrom: 2 } }, "t1z5", 5);
	assert.equal(sidebar.unreadFrom, 2);
	assert.deepEqual(sidebar.reads.t1z5, { lastReadCount: 5, unreadFrom: 2 });
	assert.equal(sidebar.changed, false);

	// Direct open after new messages: marker at the old count and lastReadCount moves to 5.
	const direct = chatReadPlan({ t1z5: { lastReadCount: 2, unreadFrom: null } }, "t1z5", 5);
	assert.equal(direct.unreadFrom, 2);
	assert.deepEqual(direct.reads.t1z5, { lastReadCount: 5, unreadFrom: 2 });
	assert.equal(direct.changed, true);

	// Caught up with null from the sidebar: no divider.
	const caughtUp = chatReadPlan({ t1z5: { lastReadCount: 5, unreadFrom: null } }, "t1z5", 5);
	assert.equal(caughtUp.unreadFrom, null);
	assert.equal(caughtUp.changed, false);

	// Stale/out-of-range unreadFrom is ignored; not shown over the top of the chat.
	assert.equal(chatReadPlan({ t1z5: { lastReadCount: 5, unreadFrom: 5 } }, "t1z5", 5).unreadFrom, null);
	assert.equal(chatReadPlan({ t1z5: { lastReadCount: 0, unreadFrom: 0 } }, "t1z5", 0).unreadFrom, null);

	// Junk, missing terminal and null/undefined unreadFrom stay safe.
	assert.deepEqual(parseChatRead("not json"), {});
	assert.deepEqual(parseChatRead({ " t1z5 ": { lastReadCount: 4, unreadFrom: 2 }, bad: 7 }), {
		t1z5: { lastReadCount: 4, unreadFrom: 2 },
	});
	assert.equal(parseChatRead({ t1z5: { lastReadCount: 4, unreadFrom: null } }).t1z5.unreadFrom, null);
	assert.equal(parseChatRead({ t1z5: { lastReadCount: 4 } }).t1z5.unreadFrom, null);
	assert.equal(chatReadPlan({ t1z5: { lastReadCount: 4, unreadFrom: 2 } }, "", 9).unreadFrom, null);
});

test("unread marker sits before the exact message, splitting a same-speaker group", () => {
	const items = [
		{ type: "date", key: "date:a", label: "dag" },
		{ type: "group", speakerKey: "own", messages: [{ text: "a" }, { text: "b" }] },
		{ type: "group", speakerKey: "assistant", messages: [{ text: "c" }, { text: "d" }] },
	];
	const split = withUnreadMarker(items, 3, 4);
	assert.equal(split.index, 3);
	assert.equal(split.items[3].type, "unread");
	assert.equal(split.items[3].label, UNREAD_LABEL);
	assert.deepEqual(split.items[2].messages, [{ text: "c" }]);
	assert.deepEqual(split.items[4].messages, [{ text: "d" }]);
	// Before the first message, and out of range.
	const atStart = withUnreadMarker(items, 0, 4);
	assert.equal(atStart.items[1].type, "unread");
	assert.equal(atStart.index, 1);
	assert.equal(withUnreadMarker(items, null, 4).index, -1);
	assert.equal(withUnreadMarker(items, undefined, 4).index, -1);
	assert.equal(withUnreadMarker(items, 4, 4).index, -1);
});

test("composer keys: Enter sends, Alt+Enter inserts a newline, shifted Enter is left alone", () => {
	assert.equal(composerKeyAction({ key: "enter", modifiers: { alt: false, shift: false, control: false, platform: false } }), "send");
	assert.equal(composerKeyAction({ key: "enter", modifiers: { alt: true } }), "newline");
	assert.equal(composerKeyAction({ key: "enter", modifiers: { alt: false, shift: true } }), "ignore");
	assert.equal(composerKeyAction({ key: "enter", modifiers: { alt: false, control: true } }), "ignore");
	assert.equal(composerKeyAction({ key: "enter", modifiers: { alt: false, platform: true } }), "ignore");
	assert.equal(composerKeyAction({ key: "a", modifiers: { alt: true } }), "ignore");
	assert.equal(composerKeyAction(null), "ignore");

	assert.match(MAIN, /import \{[^}]*\bTextareaState\b[^}]*\bTextarea\b[^}]*\} from "gpui-base"/);
	assert.match(MAIN, /this\.composer = TextareaState\.new\(\{ value: "", placeholder: "Schrijf een bericht…", rows: 1 \}\)/);
	assert.match(MAIN, /this\.composer\.set_auto_grow\(1, 6\)/);
	assert.match(MAIN, /Textarea\.new\(this\.composer\)/);
	assert.match(MAIN, /\.on_key_down\(\(e, cx\) => this\.key\(e, cx\)\)/);
	assert.match(MAIN, /composerKeyAction\(e\)/);
	assert.match(MAIN, /const NEWLINE = String\.fromCharCode\(10\);/);
	assert.match(MAIN, /this\.composer\.replace\(NEWLINE\)/);
	assert.match(MAIN, /this\.send\(cx\)/);
	assert.doesNotMatch(MAIN, /InputState\.new|Input\.new\(this\.composer\)/);
});

test("Ctrl+C and Cmd+C are the selection-copy chords, other keys are not", () => {
	assert.equal(isCopyChord({ keystroke: "ctrl-c", key: "c", modifiers: { control: true } }), true);
	assert.equal(isCopyChord({ keystroke: "cmd-c", key: "c", modifiers: { platform: true } }), true);
	assert.equal(isCopyChord({ key: "c", modifiers: { control: true } }), true);
	assert.equal(isCopyChord({ key: "c", modifiers: { platform: true } }), true);
	assert.equal(isCopyChord({ keystroke: "c", key: "c", modifiers: { control: false, platform: false } }), false);
	assert.equal(isCopyChord({ keystroke: "ctrl-v", key: "v", modifiers: { control: true } }), false);
	assert.equal(isCopyChord(null), false);
});

test("message bubbles render markdown with the real selectable TextView, no fake builder names", () => {
	assert.match(MAIN, /import \{[^}]*\bTextView\b[^}]*\} from "gpui-base"/);
	assert.match(MAIN, /let textView = TextView\.markdown\(`chat-text-\$\{at\}-\$\{i\}`, String\(message\.text \?\? ""\)\)/);
	assert.doesNotMatch(MAIN, /TextView\.html/);
	assert.doesNotMatch(MAIN, /messageHtml/);
	assert.match(MAIN, /\.selectable\(true\)/);
	assert.match(MAIN, /\.on_selection_change\(\(selection, cx\) => \{/);
	assert.match(MAIN, /const selected = selection\?\.text \?\? "";/);
	assert.match(MAIN, /if \(selected\) this\.copyText\(selected, cx\);/);
	assert.match(MAIN, /\.on_key_down\(\(e, cx\) => \{/);
	assert.match(MAIN, /if \(!isCopyChord\(e\)\) return;/);
	assert.match(MAIN, /this\.copyText\(selected, cx\)/);
	assert.match(MAIN, /cx\.stop_propagation\(\)/);
	assert.match(MAIN, /\.child\(textView\)/);

	// Markdown code blocks/spans stay selectable through the same TextView.
	assert.doesNotMatch(MAIN, /selectable\(false\)/);

	// The old fake selectable() guessing on a div is gone.
	assert.doesNotMatch(MAIN, /selectableElement/);
	assert.doesNotMatch(PURE, /selectableElement|SELECTABLE_METHODS|text_selectable|allow_selection/);
});

test("selected chat text is auto-copied on settle and highlighted visibly", () => {
	assert.equal(SELECTION_COLOR, "#1d4ed8");
	assert.match(MAIN, /SELECTION_COLOR/);
	assert.match(MAIN, /this\.selRange = selection\?\.range\s*\?\s*\{ at, i, start: selection\.range\.start, end: selection\.range\.end \}\s*:\s*null;/);
	assert.match(MAIN, /if \(selected\) this\.copyText\(selected, cx\);/);
	assert.match(MAIN, /cx\.notify\(\);/);
	assert.match(MAIN, /\.highlight_range\(this\.selRange\.start, this\.selRange\.end, SELECTION_COLOR\)/);
	assert.match(MAIN, /this\.selRange\.at === at && this\.selRange\.i === i/);
	// The highlight is a full, saturated blue, not a faint or transparent tint.
	assert.match(PURE, /SELECTION_COLOR = "#1d4ed8"/);
});

test("a bubble has no click-reply: copy/reply are explicit buttons and reply stays working", () => {
	const start = MAIN.indexOf("const bubble = div()");
	const end = MAIN.indexOf("const actions = h_flex()", start);
	assert.ok(start > 0 && end > start, "the bubble chain must be built before its action buttons");
	const chain = MAIN.slice(start, end);
	assert.doesNotMatch(chain, /\.on_click\(/);
	assert.doesNotMatch(chain, /\.cursor_pointer\(/);
	assert.doesNotMatch(chain, /\.hover\(/);

	assert.match(MAIN, /`chat-copy-\$\{at\}-\$\{i\}`/);
	assert.match(MAIN, /copyMessageText\(message\)/);
	assert.match(MAIN, /`chat-reply-\$\{at\}-\$\{i\}`/);
	assert.match(MAIN, /this\.reply = \{ label: item\.label, text: message\.text \}/);
	// The reply assignment sits inside a button handler, not on the bubble itself.
	const replyAt = MAIN.indexOf("this.reply = { label: item.label, text: message.text }");
	assert.ok(replyAt > end, "reply assignment must be after the bubble action chain");
});

test("the chat reads the shared read state and jumps to the unread marker", () => {
	assert.match(MAIN, /home\(\)\}\/\.pi\/state\/chat-read\.json/);
	assert.match(MAIN, /const READ_FILE = `\$\{home\(\)\}\/\.pi\/state\/chat-read\.json`/);
	assert.match(MAIN, /parseChatRead\(raw\)/);
	assert.match(MAIN, /chatReadPlan\(reads, this\.terminal, count\)/);
	assert.match(MAIN, /extractSessionMessages\(text\)\.length/);
	assert.match(MAIN, /persistReadState\(plan\.reads, raw, cx\)/);
	assert.match(MAIN, /writeTextFile\(READ_FILE/);
	assert.match(MAIN, /withUnreadMarker\(baseItems, this\.unreadFrom, messages\.length\)/);
	assert.match(MAIN, /this\.scroll\?\.scroll_to_item\(marked\.index\)/);
	assert.match(MAIN, /item\.type === "unread"/);
	assert.match(MAIN, /chat-unread-/);
	assert.match(MAIN, /UNREAD_LABEL|\.child\(item\.label\)/);
	assert.match(MAIN, /this\.unreadFrom = plan\.unreadFrom/);
});

test("copying writes the clipboard through the app if present, else an X11 clipboard tool", () => {
	assert.match(MAIN, /async function writeClipboard\(text, cx\)/);
	assert.match(MAIN, /gpuiKit/);
	assert.match(MAIN, /writeClipboard/);
	assert.match(MAIN, /\[cx, "write_to_clipboard"\]/);
	assert.match(MAIN, /wl-copy/);
	assert.match(MAIN, /xclip/);
	assert.match(MAIN, /async copyText\(text, cx\)/);
	assert.match(MAIN, /this\.notice = ok \? "gekopieerd"/);
	assert.match(MAIN, /kopiëren naar klembord mislukt/);
});
