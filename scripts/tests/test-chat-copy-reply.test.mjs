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

import { SELECTION_COLOR, UNREAD_LABEL, chatReadPlan, composerKeyAction, copyMessageText, isCopyChord, parseChatRead, pollSafely, scrollPlan, sessionMessages, withUnreadMarker } from "../../herdr-mods/chat/chat.mjs";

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
	// GPUI may report the Return key as "return"; it sends exactly like "enter".
	assert.equal(composerKeyAction({ key: "return", modifiers: { alt: false, shift: false, control: false, platform: false } }), "send");
	assert.equal(composerKeyAction({ key: "return", modifiers: { alt: true } }), "newline");

	assert.match(MAIN, /import \{[^}]*\bTextareaState\b[^}]*\bTextarea\b[^}]*\} from "gpui-base"/);
	assert.match(MAIN, /this\.composer = TextareaState\.new\(\{ value: "", placeholder: "Schrijf een bericht…", rows: 1 \}\)/);
	assert.match(MAIN, /this\.composer\.set_auto_grow\(1, 6\)/);
	assert.match(MAIN, /Textarea\.new\(this\.composer\)/);
	assert.match(MAIN, /\.on_key_down\(\(e, cx\) => this\.key\(e, cx\)\)/);
	// The composer itself handles keys: the Textarea would otherwise swallow Enter as a newline.
	assert.match(MAIN, /Textarea\.new\(this\.composer\)[\s\S]{0,400}\.on_key_down\(\(e, cx\) => this\.key\(e, cx\)\)/);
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
	assert.match(MAIN, /sessionMessages\(text, this\.lastText, this\.sessionMessages\)/);
	assert.match(MAIN, /persistReadState\(plan\.reads, raw\)/);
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


test("the chat lands at the bottom without unread and sticks there unless the user scrolled up", () => {
	// No unread marker anywhere -> open/load/return forces the newest message into view.
	assert.match(MAIN, /const noUnread = marked\.index < 0;/);
	assert.match(MAIN, /const bottom = \(this\.forceBottom && noUnread\) \|\| forceBottom;/);
	assert.match(MAIN, /first: previous === 0 \|\| bottom/);
	assert.match(MAIN, /force: bottom/);
	assert.match(MAIN, /scrollToBottom\(\)/);
	assert.match(MAIN, /"scroll_to_bottom", "scroll_to_end"/);
	assert.match(MAIN, /handle\.scroll_to_item\(last\)/);
	// Focus returns to the bottom when there is no unread marker.
	assert.match(MAIN, /command === "focus"[\s\S]{0,220}this\.unreadFrom === null[\s\S]{0,120}scrollToBottom\(\)/);
	// A fresh open and a candidate switch both start with forceBottom.
	assert.match(MAIN, /this\.forceBottom = true;/);
	assert.match(MAIN, /openCandidate\(row, cx\)[\s\S]{0,1200}this\.forceBottom = true;/);
	// New messages while scrolled up do not yank: no force unless the user is at the bottom.
	assert.match(MAIN, /this\.followTail = follow \? true : wasAtBottom;/);
	assert.equal(scrollPlan({ previous: 3, next: 4, atBottom: true }), true);
	assert.equal(scrollPlan({ previous: 3, next: 4, atBottom: false }), false);
});


test("an unchanged session file is not reparsed on every poll", () => {
	let parses = 0;
	const parse = (text) => {
		parses += 1;
		return [{ role: "user", text }];
	};
	const cached = [{ role: "assistant", text: "klaar" }];
	assert.equal(sessionMessages("same", "same", cached, parse), cached);
	assert.equal(parses, 0);
	assert.equal(sessionMessages("same", "same", null, parse).length, 1);
	assert.equal(parses, 1);
	parses = 0;
	const changed = sessionMessages("new", "same", cached, parse);
	assert.deepEqual(changed, [{ role: "user", text: "new" }]);
	assert.equal(parses, 1);
	// No cache yet or a different text always parses.
	parses = 0;
	sessionMessages("x", null, null, parse);
	assert.equal(parses, 1);

	// main.js checks unchanged/cached before doing any session parse on the polling path.
	const start = MAIN.indexOf("async loadSession(");
	const end = MAIN.indexOf("\n\tasync persistReadState(", start);
	const load = MAIN.slice(start, end);
	assert.ok(start > 0 && end > start);
	assert.match(load, /const unchanged = text === this\.lastText;/);
	assert.match(load, /sessionMessages\(text, this\.lastText, this\.sessionMessages\)/);
	assert.doesNotMatch(load, /extractSessionMessages\(text\)/);
	assert.match(load, /if \(!force && unchanged && !markerChanged\) return;/);

	// Polling is one long-lived loop: refresh and loadSession never spawn host tasks.
	const refreshStart = MAIN.indexOf("refresh(cx, force = false) {");
	const refreshEnd = MAIN.indexOf("waitTick()", refreshStart);
	const refresh = MAIN.slice(refreshStart, refreshEnd);
	assert.ok(refreshStart > 0 && refreshEnd > refreshStart);
	assert.doesNotMatch(refresh, /cx\.spawn/);
	assert.doesNotMatch(load, /cx\.spawn/);
	const loopStart = MAIN.indexOf("await this.boot(cx);");
	const loopEnd = MAIN.indexOf("cx.timer.every(REFRESH_MS", loopStart);
	const loop = MAIN.slice(loopStart, loopEnd);
	assert.ok(loopStart > 0 && loopEnd > loopStart);
	assert.match(loop, /await this\.waitTick\(\);/);
	assert.match(loop, /await pollSafely\(/);
	assert.match(MAIN, /this\.wanted = true;/);
	assert.match(MAIN, /let timer;\s*const wake = \(\) => \{\s*clearTimeout\(timer\);/);
});

test("a failed poll is caught and the next tick still loads new text", async () => {
	let calls = 0;
	const errors = [];
	const step = async () => {
		calls += 1;
		if (calls === 1) throw new Error("interrupted");
		return "new text";
	};
	assert.equal(await pollSafely(step, (e) => errors.push(e.message)), undefined);
	assert.deepEqual(errors, ["interrupted"]);
	assert.equal(await pollSafely(step, (e) => errors.push(e.message)), "new text");
	assert.equal(calls, 2);

	// New text is applied before lastText is recorded, so a throw retries instead of skipping it.
	const loadStart = MAIN.indexOf("async loadSession(");
	const loadEnd = MAIN.indexOf("\n\tasync persistReadState(", loadStart);
	const load = MAIN.slice(loadStart, loadEnd);
	const applyAt = load.indexOf("this.applySession(text, messages);");
	const lastAt = load.indexOf("this.lastText = text;");
	assert.ok(applyAt > 0 && lastAt > applyAt, "lastText must be recorded only after applySession succeeds");
	// The single loop catches poll errors itself instead of leaving a rejected task behind.
	const loopStart = MAIN.indexOf("await this.boot(cx);");
	const loopEnd = MAIN.indexOf("cx.timer.every(REFRESH_MS", loopStart);
	const loop = MAIN.slice(loopStart, loopEnd);
	assert.match(loop, /await pollSafely\(\s*\(\) => this\.poll\(cx\),/);
	assert.match(loop, /this\.error = `poll: \$\{e\?\.message \?\? e\}`;/);
	assert.doesNotMatch(loop, /\.spawn\(/);
});
