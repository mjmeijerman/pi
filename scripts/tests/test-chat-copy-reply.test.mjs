// The chat mod's copy/reply split: message text is selectable and copyable through the real
// TextView selection API, and replying is a separate button so dragging over text never turns
// into a quote.
//
// Plain node: no herdr-app, no gpui-*, no home folder. `env -i node --test
// scripts/tests/test-chat-copy-reply.test.mjs` runs it on a machine that never opened the app.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { SELECTION_COLOR, UNREAD_LABEL, TYPING_SEND_WINDOW_MS, SESSION_TAIL_LINES, COMPACT_SESSION_SCRIPT, bottomScrollIndex, buildChatItems, chatMarkdown, chatReadPlan, composerKeyAction, composerSubmitAction, composerSubmitPlan, composerText, copyMessageText, dropMatchedOutbox, isCopyChord, normalizeOutgoing, extractSessionMessages, outgoingText, paneVisible, parseChatRead, parseSessionMeta, pollSafely, quoteReply, reconcileOutbox, scrollPlan, sessionMessages, sessionReadMode, sessionTailText, typingIndicator, usableSessionText, withOutbox, withUnreadMarker, markOutboxSent } from "../../herdr-mods/chat/chat.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const MAIN = readFileSync(`${HERE}../../herdr-mods/chat/main.js`, "utf8");
const PURE = readFileSync(`${HERE}../../herdr-mods/chat/chat.mjs`, "utf8");

/** Extract one method from main.js source (balanced braces) so tests run the real handler. */
function extractMethod(source, signature) {
	const start = source.indexOf(signature);
	assert.ok(start > 0, `missing method: ${signature}`);
	let depth = 0;
	for (let at = source.indexOf("{", start); at < source.length; at++) {
		if (source[at] === "{") depth++;
		else if (source[at] === "}") {
			depth--;
			if (depth === 0) return source.slice(start, at + 1);
		}
	}
	throw new Error(`unbalanced method: ${signature}`);
}

test("copying takes the message body verbatim, never its sender label", () => {
	assert.equal(copyMessageText("regel een\nregel twee"), "regel een\nregel twee");
	assert.equal(copyMessageText({ text: "  vet  " }), "  vet  ");
	assert.equal(copyMessageText({ label: "harness / Boss" }), "");
	assert.equal(copyMessageText(null), "");
	assert.equal(copyMessageText(undefined), "");
});

test("chat-read state: first visit has no unread marker, a valid sidebar marker is shown once then cleared", () => {
	// First direct open with no state yet: mark visible messages read, no marker at the top.
	const first = chatReadPlan({}, "t1z5", 5);
	assert.equal(first.unreadFrom, null);
	assert.deepEqual(first.reads.t1z5, { lastReadCount: 5, unreadFrom: null });
	assert.equal(first.changed, true);

	// Sidebar wrote unreadFrom=2 for a genuine unread run (2 of 5 seen): show that marker
	// once at the first unread message, then persist unreadFrom null so the next open never
	// puts it back at the top.
	const sidebar = chatReadPlan({ t1z5: { lastReadCount: 2, unreadFrom: 2 } }, "t1z5", 5);
	assert.equal(sidebar.unreadFrom, 2);
	assert.deepEqual(sidebar.reads.t1z5, { lastReadCount: 5, unreadFrom: null });
	assert.equal(sidebar.changed, true);
	const reopened = chatReadPlan(sidebar.reads, "t1z5", 5);
	assert.equal(reopened.unreadFrom, null);
	assert.equal(reopened.changed, false);

	// Stale markers: a lastReadCount already at/past total, an invalid marker index, or an
	// empty unread run never show a divider and always persist unreadFrom null.
	const staleZero = chatReadPlan({ t1xq: { lastReadCount: 40, unreadFrom: 0 } }, "t1xq", 40);
	assert.equal(staleZero.unreadFrom, null);
	assert.deepEqual(staleZero.reads.t1xq, { lastReadCount: 40, unreadFrom: null });
	const pastTotal = chatReadPlan({ t29t: { lastReadCount: 88, unreadFrom: 88 } }, "t29t", 80);
	assert.equal(pastTotal.unreadFrom, null);
	assert.deepEqual(pastTotal.reads.t29t, { lastReadCount: 80, unreadFrom: null });
	const badIndex = chatReadPlan({ t1z9: { lastReadCount: 3, unreadFrom: 9 } }, "t1z9", 5);
	assert.equal(badIndex.unreadFrom, null);
	assert.deepEqual(badIndex.reads.t1z9, { lastReadCount: 5, unreadFrom: null });

	// A genuine unread run starts at the seen/previous read count, never at 0 just because
	// the stored marker was 0/missing.
	const genuine = chatReadPlan({ t1z5: { lastReadCount: 3, unreadFrom: 0 } }, "t1z5", 5);
	assert.equal(genuine.unreadFrom, 3);
	assert.deepEqual(genuine.reads.t1z5, { lastReadCount: 5, unreadFrom: null });
	const markerAtTwo = chatReadPlan({ t1z5: { lastReadCount: 2, unreadFrom: 2 } }, "t1z5", 5);
	assert.equal(markerAtTwo.unreadFrom, 2);

	// A stale lastReadCount never invents a divider when unreadFrom is null.
	const direct = chatReadPlan({ t1z5: { lastReadCount: 2, unreadFrom: null } }, "t1z5", 5);
	assert.equal(direct.unreadFrom, null);
	assert.deepEqual(direct.reads.t1z5, { lastReadCount: 5, unreadFrom: null });
	assert.equal(direct.changed, true);

	// Caught up with null from the sidebar: no divider and no rewrite.
	const caughtUp = chatReadPlan({ t1z5: { lastReadCount: 5, unreadFrom: null } }, "t1z5", 5);
	assert.equal(caughtUp.unreadFrom, null);
	assert.equal(caughtUp.changed, false);

	// Stale/out-of-range unreadFrom is ignored and cleared; never shown over the top.
	const stale = chatReadPlan({ t1z5: { lastReadCount: 5, unreadFrom: 5 } }, "t1z5", 5);
	assert.equal(stale.unreadFrom, null);
	assert.equal(stale.reads.t1z5.unreadFrom, null);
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

test("composer submit: Enter sends, secondary/shift Enter keeps a newline, and the registered handler does it", () => {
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

	assert.equal(composerSubmitAction({}), "send");
	assert.equal(composerSubmitAction(null), "send");
	assert.equal(composerSubmitAction({ secondary: true }), "newline");
	assert.equal(composerSubmitAction({ shift: true }), "newline");
	assert.deepEqual(composerSubmitPlan({}, "hallo\n"), { action: "send", value: "hallo", strip: true });
	assert.deepEqual(composerSubmitPlan({}, "hallo"), { action: "send", value: "hallo", strip: false });
	assert.deepEqual(composerSubmitPlan({ secondary: true }, "a\n"), { action: "newline", value: "a\n", insert: "" });
	assert.deepEqual(composerSubmitPlan({ secondary: true }, "a"), { action: "newline", value: "a", insert: "\n" });

	assert.match(MAIN, /import \{[^}]*\bTextareaState\b[^}]*\bTextarea\b[^}]*\} from "gpui-base"/);
	assert.match(MAIN, /this\.composer = TextareaState\.new\(\{ value: "", placeholder: "Schrijf een bericht…", rows: 1 \}\)/);
	assert.match(MAIN, /this\.composer\.set_auto_grow\(1, 6\)/);
	assert.match(MAIN, /Textarea\.new\(this\.composer\)/);
	// Textarea is a NativeElement: on_key_down there never reaches GPUI. Its retained state's
	// documented submit event carries the modifiers; the handler is registered on the state.
	assert.match(MAIN, /this\.composer\.on\("submit", \(event, cx\) => this\.composerSubmit\(event, cx\)\);/);
	assert.doesNotMatch(MAIN, /Textarea\.new\(this\.composer\)[\s\S]{0,500}\.on_key_down\(/);
	assert.doesNotMatch(MAIN, /InputState\.new|Input\.new\(this\.composer\)/);

	// Run the real registered handler method from main.js against a fake composer.
	const method = extractMethod(MAIN, "composerSubmit(event, cx) {");
	const handlerFor = new Function("composerSubmitPlan", "composerText", `return ({ ${method} }).composerSubmit;`)(composerSubmitPlan, composerText);
	const fake = (initial) => {
		const state = { value: initial, replaced: [], set: [], sent: 0, notified: 0 };
		const chat = {
			session: "/s.jsonl",
			composer: {
				value: () => state.value,
				replace: (text) => {
					state.replaced.push(text);
					state.value += text;
				},
				set_value: (next) => {
					state.set.push(next);
					state.value = next;
				},
			},
			send: () => {
				state.sent += 1;
			},
			notify: () => {
				state.notified += 1;
			},
		};
		return { chat, state };
	};
	const cx = { notify() {} };
	// Plain Enter after the Textarea inserted a newline: the newline is stripped and it sends.
	const plain = fake("hallo\n");
	handlerFor.call(plain.chat, {}, cx);
	assert.equal(plain.state.sent, 1);
	assert.deepEqual(plain.state.set, ["hallo"]);
	// A send without a trailing newline also sends.
	const bare = fake("hallo");
	handlerFor.call(bare.chat, {}, cx);
	assert.equal(bare.state.sent, 1);
	// Alt+Enter (secondary) or Shift+Enter never sends; newline not already inserted is added once.
	const alt = fake("a\n");
	handlerFor.call(alt.chat, { secondary: true }, cx);
	assert.equal(alt.state.sent, 0);
	assert.deepEqual(alt.state.replaced, []);
	const altBare = fake("a");
	handlerFor.call(altBare.chat, { secondary: true }, cx);
	assert.equal(altBare.state.sent, 0);
	assert.deepEqual(altBare.state.replaced, ["\n"]);
	const shift = fake("a");
	handlerFor.call(shift.chat, { shift: true }, cx);
	assert.equal(shift.state.sent, 0);
	assert.deepEqual(shift.state.replaced, ["\n"]);
	// No session: nothing is sent.
	const noSession = fake("hallo");
	noSession.chat.session = "";
	handlerFor.call(noSession.chat, {}, cx);
	assert.equal(noSession.state.sent, 0);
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
	assert.match(MAIN, /let textView = TextView\.markdown\(`chat-text-\$\{at\}-\$\{i\}`, chatMarkdown\(message\.text\)\)/);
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

test("the chat reads the shared read state, shows a fresh valid marker once, and persists it cleared", () => {
	assert.match(MAIN, /home\(\)\}\/\.pi\/state\/chat-read\.json/);
	assert.match(MAIN, /const READ_FILE = `\$\{home\(\)\}\/\.pi\/state\/chat-read\.json`/);
	assert.match(MAIN, /parseChatRead\(raw\)/);
	assert.match(MAIN, /chatReadPlan\(reads, this\.terminal, count\)/);
	assert.match(MAIN, /sessionMessages\(text, this\.lastText, this\.sessionMessages\)/);
	assert.match(MAIN, /persistReadState\(plan\.reads, raw\)/);
	assert.match(MAIN, /writeTextFile\(READ_FILE/);
	assert.match(MAIN, /withUnreadMarker\(baseItems, this\.unreadFrom, messages\.length\)/);
	assert.match(MAIN, /item\.type === "unread"/);
	assert.match(MAIN, /chat-unread-/);
	assert.match(MAIN, /UNREAD_LABEL|\.child\(item\.label\)/);

	// Only a fresh, valid unreadFrom sets the marker; the divider never scrolls the view.
	assert.match(MAIN, /let marker = plan\.unreadFrom;/);
	assert.match(MAIN, /if \(marker !== null && consumedKey === this\.unreadConsumedKey\) marker = null;/);
	assert.match(MAIN, /if \(marker !== null\) \{[\s\S]{0,260}this\.unreadConsumedKey = consumedKey;[\s\S]{0,80}this\.unreadFrom = marker;/);
	assert.match(MAIN, /\} else if \(this\.unreadFor !== file\) \{[\s\S]{0,60}this\.unreadFrom = null;/);
	assert.match(MAIN, /const markerChanged = marker !== null \|\| this\.unreadFor !== file;/);
	// Nothing scrolls to the divider: no pendingUnreadScroll flag, no scroll_to_item(marked.index).
	assert.doesNotMatch(MAIN, /pendingUnreadScroll/);
	assert.doesNotMatch(MAIN, /scroll_to_item\(marked\.index\)/);
	// The cached items are rebuilt without the stale divider and repainted; scrolling to the
	// bottom or refocusing clears the marker so returning never shows it again.
	assert.match(MAIN, /clearUnreadMarker\(cx\) \{[\s\S]{0,420}this\.unreadFrom = null;[\s\S]{0,260}this\.items = baseItems;[\s\S]{0,80}this\.notify\(cx \|\| this\._cx\);/);
	assert.match(MAIN, /this\.unreadFrom !== null && this\.scrollAtBottom\(\)\) this\.clearUnreadMarker\(cx\)/);
	assert.match(MAIN, /command === "focus"[\s\S]{0,160}this\.landOnFocus\(cx\)/);
	assert.match(MAIN, /this\.applySession\(text, messages\);/);
});

test("clearing the unread marker rebuilds cached items without it and repaints, no new message", () => {
	const method = extractMethod(MAIN, "clearUnreadMarker(cx) {");
	const clear = new Function("withOutbox", "buildChatItems", `return ({ ${method} }).clearUnreadMarker;`)(withOutbox, buildChatItems);
	const messages = [{ role: "user", text: "hallo", timestamp: "2026-12-21T12:00:00Z" }];
	let notified = 0;
	const state = {
		unreadFrom: 1,
		messages,
		ctx: {},
		outbox: [],
		items: [...buildChatItems(messages), { type: "unread", key: "unread:1", label: UNREAD_LABEL }],
		notify: () => {
			notified += 1;
		},
	};
	assert.equal(clear.call(state, null), true);
	assert.equal(state.unreadFrom, null);
	assert.equal(state.items.some((item) => item.type === "unread"), false);
	assert.equal(state.items.filter((item) => item.type === "group").length, 1);
	assert.equal(notified, 1);
	// No unread marker and no divider: nothing to do.
	assert.equal(clear.call(state, null), false);
	assert.equal(notified, 1);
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
	// The unread divider never gates the bottom landing: open/load/return still force it.
	assert.match(MAIN, /const bottom = this\.forceBottom \|\| forceBottom;/);
	assert.doesNotMatch(MAIN, /noUnread/);
	assert.match(MAIN, /first: previous === 0 \|\| bottom/);
	assert.match(MAIN, /force: bottom/);
	assert.match(MAIN, /if \(follow\) \{[\s\S]{0,80}this\.scrollToBottom\(\);/);
	// scrollToBottom really calls the handle's bottom method when present, else reveals the last child.
	assert.match(MAIN, /scrollToBottom\(\) \{[\s\S]{0,260}"scroll_to_bottom", "scroll_to_end"/);
	assert.match(MAIN, /const last = bottomScrollIndex\(this\.items\.length, this\.typingVisible\(\)\);/);
	assert.match(MAIN, /handle\.scroll_to_item\(last\)/);
	assert.equal(bottomScrollIndex(0, false), 0);
	assert.equal(bottomScrollIndex(3, false), 2);
	assert.equal(bottomScrollIndex(3, true), 3);
	// Focus lands at the bottom with and without an unread marker.
	assert.match(MAIN, /landOnFocus\(cx\) \{[\s\S]{0,300}this\.forceBottom = true;[\s\S]{0,80}this\.followTail = true;[\s\S]{0,120}this\.scrollToBottom\(\);[\s\S]{0,80}this\.settleBottom\(cx\);/);
	// A fresh open and a candidate switch both start with forceBottom and clear the consumed key.
	assert.match(MAIN, /this\.forceBottom = true;/);
	assert.match(MAIN, /openCandidate\(row, cx\)[\s\S]{0,1400}this\.unreadConsumedKey = "";[\s\S]{0,120}this\.forceBottom = true;/);
	// New messages while scrolled up do not yank: no force unless the user is at the bottom.
	assert.match(MAIN, /this\.followTail = follow \? true : wasAtBottom;/);
	assert.equal(scrollPlan({ previous: 3, next: 4, atBottom: true }), true);
	assert.equal(scrollPlan({ previous: 3, next: 4, atBottom: false }), false);
	// Tail-window slide: the same or a smaller item count while at the bottom still follows,
	// otherwise GPUI resets the new list to offset 0 (the chat jumps to the top of the window).
	assert.equal(scrollPlan({ previous: 4, next: 4, atBottom: true }), true);
	assert.equal(scrollPlan({ previous: 4, next: 3, atBottom: true }), true);
	assert.equal(scrollPlan({ previous: 4, next: 0, atBottom: true }), false);
	assert.equal(scrollPlan({ previous: 4, next: 3, atBottom: false }), false);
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
	assert.match(load, /if \(!force && unchanged && !markerChanged && !staleUnread\) return;/);

	// Polling is the view's own timer with a non-overlap guard: refresh/loadSession never
	// spawn host tasks and no long-lived loop or native setTimeout survives a mod reload.
	const refreshStart = MAIN.indexOf("refresh(cx, force = false) {");
	const refreshEnd = MAIN.indexOf("async tick(cx) {", refreshStart);
	const refresh = MAIN.slice(refreshStart, refreshEnd);
	assert.ok(refreshStart > 0 && refreshEnd > refreshStart);
	assert.doesNotMatch(refresh, /cx\.spawn/);
	assert.doesNotMatch(load, /cx\.spawn/);
	assert.match(refresh, /this\.scheduleTick\(cx\);/);
	assert.match(MAIN, /cx\.timer\.every\(REFRESH_MS, \(cx\) => \{[\s\S]{0,220}if \(this\.polling\) return;/);
	const bootStart = MAIN.indexOf("await this.boot(cx);");
	const bootEnd = MAIN.indexOf("cx.timer.every(REFRESH_MS", bootStart);
	const boot = MAIN.slice(bootStart, bootEnd);
	assert.ok(bootStart > 0 && bootEnd > bootStart);
	assert.doesNotMatch(boot, /for \(;;\)|waitTick/);
	assert.doesNotMatch(MAIN, /waitTick/);
	assert.doesNotMatch(MAIN, /\bsetTimeout\s*\(/);
	// watchFolder bursts go through cx.timer.after, owned by the view.
	assert.match(MAIN, /refreshLater\(\) \{[\s\S]{0,260}ctx\.timer\.after\(150,/);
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
	// Each tick catches its own poll error instead of leaving a rejected task behind.
	const tickStart = MAIN.indexOf("async tick(cx) {");
	const tickEnd = MAIN.indexOf("async poll(cx) {", tickStart);
	const tick = MAIN.slice(tickStart, tickEnd);
	assert.ok(tickStart > 0 && tickEnd > tickStart);
	assert.match(tick, /if \(this\.polling\) \{[\s\S]{0,120}this\.pendingTick = true;[\s\S]{0,40}return;/);
	assert.match(tick, /await pollSafely\(\s*\(\) => this\.poll\(cx\),/);
	assert.match(tick, /this\.error = `poll: \$\{e\?\.message \?\? e\}`;/);
	assert.match(tick, /\} finally \{[\s\S]{0,160}this\.polling = false;/);
	assert.match(tick, /if \(again && cx && cx\.timer[\s\S]{0,120}cx\.timer\.after\(0, \(acx\) => this\.tick\(acx\)\);/);
	assert.doesNotMatch(tick, /\.spawn\(/);
	// The poll returns before host calls when there is no session to follow.
	assert.match(MAIN, /async poll\(cx\) \{[\s\S]{0,200}if \(!this\.session\) return;/);

	// Behavioral check of the guard: a second tick while one is running never overlaps and
	// asks the view timer for one more pass after the first finishes.
	const method = extractMethod(MAIN, "async tick(cx) {");
	const tickFor = new Function("pollSafely", `return ({ ${method} }).tick;`)(pollSafely);
	let release;
	let polls = 0;
	const scheduled = [];
	const fake = {
		polling: false,
		pendingTick: false,
		error: "",
		notify() {},
		poll() {
			polls += 1;
			return new Promise((resolve) => {
				release = resolve;
			});
		},
	};
	const ctx = { timer: { after: (ms, fn) => scheduled.push({ ms, fn }) }, notify() {} };
	const first = tickFor.call(fake, ctx);
	const second = tickFor.call(fake, ctx);
	await second;
	assert.equal(polls, 1, "the second tick must not poll while the first is running");
	assert.equal(fake.pendingTick, true);
	release();
	await first;
	assert.equal(fake.polling, false);
	assert.equal(scheduled.length, 1);
	assert.equal(scheduled[0].ms, 0);

	// A throwing poll is caught per tick: the error is recorded, polling resets, no rejection.
	const failing = {
		polling: false,
		pendingTick: false,
		error: "",
		notify() {},
		poll() {
			throw new Error("interrupted");
		},
	};
	await tickFor.call(failing, { timer: { after() {} }, notify() {} });
	assert.equal(failing.error, "poll: interrupted");
	assert.equal(failing.polling, false);
});


test("the composer is read as full text with newlines, and outgoing text keeps them", async () => {
	assert.equal(composerText({ value: () => "regel een\nregel twee" }), "regel een\nregel twee");
	// A state exposing only the tokenized content snapshot still yields its full text.
	assert.equal(composerText({ value: () => undefined, content: () => ({ text: "a\nb" }) }), "a\nb");
	assert.equal(composerText({ value: () => undefined, content: () => ["a", "\n", "b"] }), "a\nb");
	assert.equal(composerText({ content: () => ({ keys: ["a", "\n", "b"] }) }), "a\nb");
	assert.equal(composerText(null), "");
	assert.equal(composerText({}), "");

	assert.equal(outgoingText("regel een\nregel twee"), "regel een\nregel twee");
	assert.equal(outgoingText("regel een\r\nregel twee"), "regel een\nregel twee");
	assert.equal(outgoingText("regel een\rregel twee"), "regel een\nregel twee");
	assert.equal(outgoingText("regel een\nregel twee\n"), "regel een\nregel twee");
	assert.equal(outgoingText("a\nb\n\n"), "a\nb\n");

	// The real send method hands the full multi-line text to hc send and keeps it in the outbox.
	const method = extractMethod(MAIN, "async send(cx) {");
	const sent = [];
	const sendFor = new Function(
		"hc",
		"composerText",
		"outgoingText",
		"quoteReply",
		"withOutbox",
		"markOutboxSent",
		`return ({ ${method} }).send;`,
	)(
		async (args) => {
			sent.push(args);
			return { ok: true };
		},
		composerText,
		outgoingText,
		quoteReply,
		withOutbox,
		markOutboxSent,
	);
	const state = { value: "regel een\nregel twee", set: [] };
	const chat = {
		terminal: "t1",
		ctx: { resumes: {}, delegations: {} },
		composer: {
			value: () => state.value,
			set_value: (next) => {
				state.set.push(next);
				state.value = next;
			},
		},
		outbox: [],
		items: [],
		reply: null,
		error: "",
		notice: "",
		sentAt: 0,
		typing: false,
		notify() {},
		terminalForSession: () => "",
	};
	const timers = [];
	const cx = { notify() {}, timer: { after: (ms, fn) => timers.push({ ms, fn }) } };
	await sendFor.call(chat, cx);
	assert.deepEqual(sent, [["send", "t1", "regel een\nregel twee"]]);
	assert.equal(chat.outbox.length, 1);
	assert.equal(chat.outbox[0].text, "regel een\nregel twee");
	assert.equal(chat.outbox[0].status, "queued");
	assert.deepEqual(state.set, [""]);
	// A trailing newline is not pasted into the terminal before hc presses Enter.
	state.value = "een\ntwee\n";
	const sent2 = [];
	const send2 = new Function("hc", "composerText", "outgoingText", "quoteReply", "withOutbox", "markOutboxSent", `return ({ ${method} }).send;`)(
		async (args) => {
			sent2.push(args);
			return { ok: true };
		},
		composerText,
		outgoingText,
		quoteReply,
		withOutbox,
		markOutboxSent,
	);
	chat.composer.value = () => state.value;
	await send2.call(chat, { notify() {}, timer: { after() {} } });
	assert.deepEqual(sent2, [["send", "t1", "een\ntwee"]]);

	assert.match(MAIN, /composerText\(this\.composer\)/);
	assert.match(MAIN, /outgoingText\(quoteReply\(reply, text\)\)/);
	assert.match(MAIN, /hc\(\["send", terminal, text\]\)/);
});

test("chat bubbles show every newline as a visible line break, not a markdown softbreak", () => {
	assert.equal(chatMarkdown("regel een\nregel twee"), "regel een  \nregel twee");
	assert.equal(chatMarkdown("a\r\nb"), "a  \nb");
	assert.equal(chatMarkdown("a\n\nb"), "a\n\nb");
	assert.equal(chatMarkdown("klaar"), "klaar");
	// Fenced code blocks already preserve their line breaks: no extra trailing spaces inside
	// or around them (a fence is a block boundary of its own).
	assert.equal(chatMarkdown("voor\n```\nx = 1\ny = 2\n```\nna"), "voor\n```\nx = 1\ny = 2\n```\nna");
	// A single newline inside code stays exactly one newline.
	assert.equal(chatMarkdown("```\na\nb\n```"), "```\na\nb\n```");
	// Copying the message still yields the original text, newlines and all.
	assert.equal(copyMessageText({ text: "regel een\nregel twee" }), "regel een\nregel twee");
	assert.equal(quoteReply({ label: "Boss", text: "vraag" }, "een\ntwee"), "> Boss: vraag\n\neen\ntwee");
	assert.match(MAIN, /chatMarkdown\(message\.text\)/);
});

test("opening a chat lands at the newest message even when layout settles after the first scroll", () => {
	assert.match(MAIN, /settleBottom\(cx\) \{[\s\S]{0,300}\[0, 80, 250\]/);
	assert.match(MAIN, /if \(follow\) \{[\s\S]{0,160}this\.settleBottom\(this\._cx\);/);
	assert.match(MAIN, /landOnFocus\(cx\) \{[\s\S]{0,300}this\.settleBottom\(cx\);/);

	// The real method re-asks the scroll handle after layout and stops when the person leaves.
	const method = extractMethod(MAIN, "settleBottom(cx) {");
	const settleFor = new Function(`return ({ ${method} }).settleBottom;`)();
	let scrolls = 0;
	const scheduled = [];
	const fake = {
		settleId: 0,
		followTail: true,
		scrollToBottom() {
			scrolls += 1;
		},
	};
	const ctx = { timer: { after: (ms, fn) => scheduled.push({ ms, fn }) } };
	settleFor.call(fake, ctx);
	assert.deepEqual(scheduled.map((t) => t.ms), [0, 80, 250]);
	for (const task of scheduled) task.fn();
	assert.equal(scrolls, 3);

	// A newer settle cancels the older chain, and scrolling up stops the re-asks.
	scrolls = 0;
	scheduled.length = 0;
	settleFor.call(fake, ctx);
	settleFor.call(fake, ctx);
	fake.followTail = false;
	for (const task of scheduled) task.fn();
	assert.equal(scrolls, 0);

	// scrollToBottom itself reveals the last direct child (typing bubble included) when the
	// handle has no scroll_to_bottom (plain ScrollHandle only exposes scroll_to_item).
	const bottomMethod = extractMethod(MAIN, "scrollToBottom() {");
	const bottomFor = new Function("bottomScrollIndex", `return ({ ${bottomMethod} }).scrollToBottom;`)(bottomScrollIndex);
	const calls = [];
	const scroller = {
		items: [{}, {}, {}],
		typingVisible: () => false,
		scroll: { scroll_to_item: (i) => calls.push(i) },
	};
	bottomFor.call(scroller);
	scroller.typingVisible = () => true;
	bottomFor.call(scroller);
	assert.deepEqual(calls, [2, 3]);
});


test("outbox entries merge once and stay in chronological order (no stale or duplicate bubble at the bottom)", () => {
	const messages = [
		{ role: "assistant", text: "nieuw", timestamp: "2026-12-21T12:08:00" },
		{ role: "user", text: "die is afgerond?", timestamp: "2026-12-21T12:10:00" },
		{ role: "assistant", text: "ja", timestamp: "2026-12-21T12:11:00" },
	];
	// An old own outbox entry (11:51) belongs before the newer 12:08 message, never under it.
	const old = [{ id: "old", text: "oud bericht", status: "read", timestamp: "2026-12-21T11:51:00" }];
	const ordered = withOutbox(buildChatItems(messages.slice(0, 1)), old);
	assert.deepEqual(
		ordered.filter((item) => item.type === "group").map((group) => group.messages[0].text),
		["oud bericht", "nieuw"],
	);
	// Two outbox entries with the same text never make a second bubble; the newest assistant
	// message stays at the bottom.
	const dupes = [
		{ id: "a", text: "die is afgerond?", status: "queued", timestamp: "2026-12-21T12:10:00" },
		{ id: "b", text: "die is afgerond?", status: "read", timestamp: "2026-12-21T12:10:01" },
	];
	const once = withOutbox(buildChatItems(messages), dupes);
	const own = once.filter((item) => item.type === "group" && item.side === "right");
	assert.equal(own.length, 1);
	assert.equal(own[0].messages[0].text, "die is afgerond?");
	assert.equal(own[0].status, "read");
	assert.equal(once.at(-1).messages[0].text, "ja");

	// Reconcile drops empty entries and unmatched old sends, and marks the matched one read.
	const rec = reconcileOutbox([...old, ...dupes, { id: "e", text: "   ", status: "queued", timestamp: "2026-12-21T12:00:00" }], messages);
	assert.equal(rec.some((e) => e.id === "old"), false);
	assert.equal(rec.some((e) => e.id === "e"), false);
	assert.equal(rec.filter((e) => e.text === "die is afgerond?").length, 2);
	assert.equal(rec.every((e) => e.status === "read"), true);
});

test("chat typing clears on idle, on an answer and after the short send window — never a 2-minute fallback", () => {
	const sentAt = Date.parse("2026-12-21T10:00:00Z");
	const old = [{ role: "assistant", text: "eerder", timestamp: "2026-12-21T09:59:50Z" }];
	// 5 s after the send, before the session caught up: the short send window still shows typing.
	assert.equal(typingIndicator(old, { sentAt, now: sentAt + 5000, working: false }), true);
	// 30 s after the send with an idle agent: no typing (the old 120 s fallback would still show it).
	assert.equal(typingIndicator(old, { sentAt, now: sentAt + 30000, working: false }), false);
	// The own message is in the session, no reply yet, the agent is working: typing.
	const own = [...old, { role: "user", text: "die is afgerond?", timestamp: "2026-12-21T10:00:01Z" }];
	assert.equal(typingIndicator(own, { sentAt, now: sentAt + 30000, working: true }), true);
	// The assistant reply after the send clears it immediately, even with a stale working status.
	const answered = [...own, { role: "assistant", text: "ja", timestamp: "2026-12-21T10:00:04Z" }];
	assert.equal(typingIndicator(answered, { sentAt, now: sentAt + 5000, working: true }), false);
	assert.equal(typingIndicator(answered, { sentAt, now: sentAt + 5000, working: false }), false);
	// An aborted or unanswered send clears once the short window passed; a zero sentAt never shows it.
	assert.equal(typingIndicator(own, { sentAt, now: sentAt + TYPING_SEND_WINDOW_MS + 1, working: false }), false);
	assert.equal(typingIndicator(own, { sentAt: 0, now: sentAt + 5000, working: false }), false);
	// The default window is a short send window, not minutes.
	assert.ok(TYPING_SEND_WINDOW_MS > 0 && TYPING_SEND_WINDOW_MS <= 15000);
	assert.match(PURE, /timeoutMs = TYPING_SEND_WINDOW_MS/);
	// main.js drops a stale sentAt on the same window so a forced bottom scroll cannot stick.
	assert.match(MAIN, /Date\.now\(\) - this\.sentAt > TYPING_SEND_WINDOW_MS[\s\S]{0,60}this\.sentAt = 0/);
});

test("an unloaded or failed session shows no endless 'aan het typen…'", () => {
	assert.equal(typingIndicator([], { sentAt: 0, working: true, loaded: false }), false);
	assert.equal(typingIndicator([], { sentAt: 0, working: true, loaded: true }), true);
	const sentAt = Date.parse("2026-12-21T10:00:00Z");
	// A fresh send still shows typing for its short window even before the first load lands.
	assert.equal(typingIndicator([], { sentAt, now: sentAt + 1000, working: true, loaded: false }), true);
	assert.equal(typingIndicator([], { sentAt, now: sentAt + 30000, working: true, loaded: false }), false);
	assert.match(MAIN, /typingVisible\(\) \{[\s\S]{0,260}loaded: this\.lastText !== null && !this\.error/);
});

test("a large or null session read falls back to a bounded host tail instead of empty chat", async () => {
	// The gpui host caps readTextFile at 1 MiB and resolves null beyond it; null must never be
	// accepted as text, and a large session must not be pulled whole into QuickJS per poll.
	const readMethod = extractMethod(MAIN, "async readSession(file) {");
	const make = (exec, readTextFile) =>
		new Function(
			"exec",
			"readTextFile",
			"usableSessionText",
			"sessionReadMode",
			"sessionTailText",
			"SESSION_TAIL_LINES",
			"COMPACT_SESSION_SCRIPT",
			`return ({ ${readMethod} }).readSession;`,
		)(exec, readTextFile, usableSessionText, sessionReadMode, sessionTailText, SESSION_TAIL_LINES, COMPACT_SESSION_SCRIPT);

	const compactText = '{"type":"message","timestamp":"2026-12-21T14:35:00.000Z","message":{"role":"user","content":[{"type":"text","text":"nieuwste"}]}}\n';
	// Small file whose readTextFile resolves null (the 1 MiB host cap): the host extractor
	// supplies compact JSONL, never raw tail lines, and the raw tail is only the last resort.
	const calls = [];
	const smallNull = make(
		async (cmd, args) => {
			calls.push([cmd, args]);
			return cmd === "stat" ? { code: 0, stdout: "1024\n" } : cmd === "python3" ? { code: 0, stdout: compactText } : { code: 0, stdout: "raw" };
		},
		async () => null,
	);
	assert.equal(await smallNull("/tmp/s.jsonl"), compactText);
	assert.deepEqual(calls.map((c) => c[0]), ["stat", "python3"]);
	assert.equal(calls[1][1][0], "-c");
	assert.equal(calls[1][1][1], COMPACT_SESSION_SCRIPT);
	assert.equal(calls[1][1][2], "/tmp/s.jsonl");

	// 31 MB session: readTextFile is never called, only stat + the host-side compact extractor.
	const bigCalls = [];
	let directReads = 0;
	const big = make(
		async (cmd, args) => {
			bigCalls.push([cmd, args]);
			return cmd === "stat" ? { code: 0, stdout: "32505856\n" } : { code: 0, stdout: compactText };
		},
		async () => {
			directReads += 1;
			return null;
		},
	);
	assert.equal(await big("/tmp/s.jsonl"), compactText);
	assert.equal(directReads, 0);
	assert.deepEqual(bigCalls.map((c) => c[0]), ["stat", "python3"]);

	// Without python3 the raw tail is the documented fallback (not an empty chat).
	const fallbackCalls = [];
	const tailOnly = make(
		async (cmd, args) => {
			fallbackCalls.push([cmd, args]);
			if (cmd === "stat") return { code: 0, stdout: "32505856\n" };
			if (cmd === "tail") return { code: 0, stdout: "raw-tail\n" };
			return { code: 1, stdout: "" };
		},
		async () => null,
	);
	assert.equal(await tailOnly("/tmp/s.jsonl"), "raw-tail\n");
	assert.deepEqual(fallbackCalls.find((c) => c[0] === "tail")[1], ["-n", "400", "/tmp/s.jsonl"]);
	assert.equal(SESSION_TAIL_LINES, 400);

	// An unreadable file returns undefined so loadSession shows an error instead of empty chat.
	const broken = make(
		async (cmd) => (cmd === "stat" ? { code: 1, stdout: "" } : { code: 1, stdout: "" }),
		async () => null,
	);
	assert.equal(await broken("/tmp/s.jsonl"), undefined);
	assert.doesNotMatch(MAIN, /if \(text !== undefined\) return text;/);
	assert.match(MAIN, /usableSessionText\(direct\)/);
	assert.equal(usableSessionText(null), false);
	assert.equal(usableSessionText(""), false);
	assert.equal(usableSessionText(" "), false);
	assert.equal(usableSessionText("x"), true);
	assert.equal(sessionReadMode(32505856), "tail");
	assert.equal(sessionReadMode(1024), "direct");
	assert.equal(sessionTailText({ code: 0, stdout: "" }), undefined);
});

test("a large session loads its newest messages and refreshes when the tail grows", async () => {
	const loadMethod = extractMethod(MAIN, "async loadSession(cx, force = false) {");
	const loadSession = new Function(
		"readTextFile",
		"parseChatRead",
		"sessionMessages",
		"chatReadPlan",
		"READ_FILE",
		`return ({ ${loadMethod} }).loadSession;`,
	)(async () => null, parseChatRead, sessionMessages, chatReadPlan, "/tmp/chat-read.json");

	const line = (text) =>
		'{"type":"message","timestamp":"2026-12-21T14:35:00.000Z","message":{"role":"user","content":' +
		JSON.stringify(text) +
		"}}\n";
	const first = line("een") + line("twee");
	const second = first + line("drie");
	let reads = 0;
	let tail = first;
	let stamp = "100:2026-12-21 14:35:00";
	const applied = [];
	const view = {
		session: "/tmp/big.jsonl",
		terminal: "t1",
		watchActive: true,
		watchDirty: false,
		lastText: null,
		lastStamp: "",
		sessionMessages: null,
		items: [],
		messages: [],
		error: "",
		unreadFrom: null,
		unreadFor: "",
		unreadConsumedKey: "",
		forceBottom: true,
		sentAt: 0,
		async readSession() {
			reads += 1;
			return tail;
		},
		async sessionStamp() {
			return stamp;
		},
		async persistReadState() {},
		applySession(_text, messages) {
			applied.push(messages);
			this.messages = messages;
		},
		updateBoss() {},
		notify() {},
		loadSession,
	};
	const cx = { notify() {}, timer: { after() {} } };

	await view.loadSession(cx, true);
	assert.equal(reads, 1);
	assert.deepEqual(view.messages.map((m) => m.text), ["een", "twee"]);
	assert.equal(view.error, "");
	assert.equal(view.lastText, first);

	// A clean watch with an unchanged host stamp reuses the cached text, without a read.
	await view.loadSession(cx, false);
	assert.equal(reads, 1);
	assert.equal(applied.length, 1);

	// watchFolder never fires (watchDirty stays false), but the poll's own stat sees the new
	// tail: the new message loads instead of the chat freezing on the old text.
	tail = second;
	stamp = "150:2026-12-21 14:36:00";
	await view.loadSession(cx, false);
	assert.equal(reads, 2);
	assert.deepEqual(view.messages.map((m) => m.text), ["een", "twee", "drie"]);
	assert.equal(view.lastText, second);
	assert.equal(view.error, "");

	// An unreadable session sets an error and keeps the last loaded messages.
	view.watchDirty = true;
	view.readSession = async () => undefined;
	await view.loadSession(cx, false);
	assert.match(view.error, /kan sessie niet lezen/);
	assert.deepEqual(view.messages.map((m) => m.text), ["een", "twee", "drie"]);
});

test("poll clears the typing bubble when the terminal goes idle without a new message", async () => {
	const pollMethod = extractMethod(MAIN, "async poll(cx) {");
	const poll = new Function(
		"callList",
		"agents",
		"terminals",
		"panes",
		"spaces",
		"paneVisible",
		`return ({ ${pollMethod} }).poll;`,
	)(
		async () => [],
		async () => [],
		async () => [],
		async () => [],
		async () => [],
		paneVisible,
	);
	// Loader that applies nothing: the session text is unchanged for the whole poll.
	let loadCalls = 0;
	const view = {
		session: "/tmp/big.jsonl",
		terminal: "t1",
		wantedForce: false,
		watchDirty: false,
		paneId: "p1",
		visible: true,
		ctx: { agents: [], terminals: [] },
		messages: [{ role: "user", text: "die is afgerond?", timestamp: "2026-12-21T14:35:00.000Z" }],
		sentAt: 0,
		typing: false,
		typingShown: false,
		async loadSession() {
			loadCalls += 1;
		},
		agentWorking: () => false,
		typingVisible() {
			return typingIndicator(this.messages, {
				sentAt: this.sentAt,
				working: this.agentWorking(),
				loaded: this.lastText !== null && !this.error,
			});
		},
		lastText: "loaded",
		error: "",
	};
	let notifies = 0;
	const cx = { notify() { notifies += 1; } };

	// Agent was working from a stale render with a fresh send: one poll sees it idle.
	view.sentAt = Date.parse("2026-12-21T14:35:01Z");
	view.typingShown = true;
	view.agentWorking = () => true;
	await poll.call(view, cx);
	assert.equal(loadCalls, 1);
	assert.equal(view.typingShown, true);
	assert.equal(notifies, 0, "a still-working agent with no change needs no repaint");
	// The turn ends without any new assistant message in the file: typing clears, sentAt is
	// dropped (no 120 s wait), and the view repaints.
	view.agentWorking = () => false;
	await poll.call(view, cx);
	assert.equal(view.sentAt, 0);
	assert.equal(view.typingShown, false);
	assert.equal(view.typing, false);
	assert.equal(notifies, 1);
	// A second idle poll is quiet again.
	await poll.call(view, cx);
	assert.equal(notifies, 1);
});


test("a sent own message stops saying 'aan het verzenden' once it is in the session", () => {
	const messages = [{ role: "user", text: "die is afgerond?", timestamp: "2026-12-21T12:10:00.500Z" }];
	const sending = [{ id: "a", text: "die is afgerond?", status: "sending", timestamp: "2026-12-21T12:10:00.000Z" }];
	// Still "sending" locally but the session has the message: at least queued, never sending.
	assert.equal(reconcileOutbox(sending, messages)[0].status, "queued");
	// withOutbox never paints a session-matched bubble as sending, even without reconcile.
	const own = withOutbox(buildChatItems(messages), sending).find((item) => item.type === "group" && item.side === "right");
	assert.equal(own.status, "queued");
	// An assistant reply after it makes the matched bubble read.
	const answered = [...messages, { role: "assistant", text: "ja", timestamp: "2026-12-21T12:10:04.000Z" }];
	assert.equal(reconcileOutbox(sending, answered)[0].status, "read");
});

test("repeated identical texts pair one-to-one and a newer send never borrows an earlier answer", () => {
	const messages = [
		{ role: "user", text: "die is afgerond?", timestamp: "2026-12-21T12:00:00.000Z" },
		{ role: "assistant", text: "ja", timestamp: "2026-12-21T12:00:05.000Z" },
	];
	// The same question sent two minutes later, not in the session yet: it stays sending instead
	// of matching the answered 12:00 message.
	const newer = { id: "new", text: "die is afgerond?", status: "sending", timestamp: "2026-12-21T12:02:00.000Z" };
	assert.equal(reconcileOutbox([newer], messages)[0].status, "sending");
	// Two session occurrences and two entries: each entry claims its own occurrence, not both.
	const twice = [...messages, { role: "user", text: "die is afgerond?", timestamp: "2026-12-21T12:02:00.000Z" }];
	const old = { id: "old", text: "die is afgerond?", status: "queued", timestamp: "2026-12-21T12:00:00.000Z" };
	const reconciled = reconcileOutbox([newer, old], twice);
	assert.deepEqual(reconciled.map((e) => [e.id, e.status]), [["new", "queued"], ["old", "read"]]);
	// Two identical unmatched bubbles collapse to one, and a double-submitted pair shares its twin.
	const pending = [
		{ id: "p1", text: "een nieuwe vraag", status: "sending", timestamp: "2026-12-21T12:05:00.000Z" },
		{ id: "p2", text: "een nieuwe vraag", status: "sending", timestamp: "2026-12-21T12:05:01.000Z" },
	];
	const bubbles = withOutbox(buildChatItems(messages), pending).filter(
		(item) => item.type === "group" && item.messages.some((m) => m.text === "een nieuwe vraag"),
	);
	assert.equal(bubbles.length, 1);
	const twin = reconcileOutbox(
		[
			{ id: "a", text: "die is afgerond?", status: "queued", timestamp: "2026-12-21T12:00:00.000Z" },
			{ id: "b", text: "die is afgerond?", status: "read", timestamp: "2026-12-21T12:00:01.000Z" },
		],
		messages,
	);
	assert.deepEqual(twin.map((e) => e.status), ["read", "read"]);
});

test("polling skips unchanged reads and never chains a slow tick into a render loop", () => {
	// The timer skips a tick while a poll runs instead of queuing an immediate one.
	assert.match(MAIN, /cx\.timer\.every\(REFRESH_MS, \(cx\) => \{[\s\S]{0,240}if \(this\.polling\) return;/);
	// A live folder watch only marks dirty and schedules one coalesced pass.
	assert.match(MAIN, /const result = watchFolder\(path, \(\) => \{[\s\S]{0,220}this\.watchDirty = true;[\s\S]{0,80}this\.refreshLater\(\);/);
	// A clean watched session reuses the cached text instead of reading the whole JSONL.
	assert.match(MAIN, /const watchSkip = !force && this\.watchActive && !this\.watchDirty && this\.lastText !== null;/);
	assert.match(MAIN, /async loadSession\(cx, force = false\) \{[\s\S]{0,700}if \(watchSkip\) \{[\s\S]{0,80}text = this\.lastText;/);
	// An unchanged poll does not notify/re-render the chat.
	const pollStart = MAIN.indexOf("async poll(cx) {");
	const pollEnd = MAIN.indexOf("openCandidate(", pollStart);
	const poll = MAIN.slice(pollStart, pollEnd);
	assert.match(poll, /await this\.loadSession\(cx, force\);/);
	assert.doesNotMatch(poll, /this\.notify\(cx\)/);
	// The long-lived nextCommand listener ends on a rejected transport instead of leaking.
	assert.match(MAIN, /try \{\s*command = await nextCommand\(\);\s*\} catch \{\s*break;\s*\}/);
});

test("one session message never gets a duplicate outbox bubble, with normalized multiline matching", () => {
	// Single outbox send already in the session: exactly one own bubble, no overlay copy.
	const messages = [{ role: "user", text: "regel een\nregel twee", timestamp: "2026-12-21T12:00:00.000Z" }];
	const outbox = [{ id: "a", text: "regel een\r\nregel twee\n", status: "queued", timestamp: "2026-12-21T12:00:00.000Z" }];
	assert.equal(normalizeOutgoing(" regel een\r\n  regel twee\n"), "regel een regel twee");
	assert.equal(normalizeOutgoing(outbox[0].text), normalizeOutgoing(messages[0].text));
	const items = withOutbox(buildChatItems(messages), outbox);
	const ownBubbles = items.flatMap((item) => (item.type === "group" && item.side === "right" ? item.messages : []));
	assert.equal(ownBubbles.length, 1);
	assert.equal(ownBubbles[0].text, messages[0].text);

	// Two outbox entries matching two messages in the same own-message group never add a third.
	const two = [
		{ role: "user", text: "een", timestamp: "2026-12-21T12:00:00.000Z" },
		{ role: "user", text: "twee", timestamp: "2026-12-21T12:00:05.000Z" },
	];
	const outTwo = [
		{ id: "1", text: "een", status: "queued", timestamp: "2026-12-21T12:00:00.000Z" },
		{ id: "2", text: "twee", status: "queued", timestamp: "2026-12-21T12:00:05.000Z" },
	];
	const grouped = withOutbox(buildChatItems(two), outTwo);
	const groupedBubbles = grouped.flatMap((item) => (item.type === "group" && item.side === "right" ? item.messages : []));
	assert.deepEqual(groupedBubbles.map((m) => m.text), ["een", "twee"]);

	// Repeated identical texts pair one-to-one: the old send matches the old message, a newer
	// identical send outside the window is genuinely new and gets its own bubble only once.
	const repeated = [
		{ role: "user", text: "ja", timestamp: "2026-12-21T12:00:00.000Z" },
		{ role: "assistant", text: "ok", timestamp: "2026-12-21T12:00:01.000Z" },
	];
	const oldSend = { id: "old", text: "ja", status: "read", timestamp: "2026-12-21T12:00:00.000Z" };
	const newSend = { id: "new", text: "ja", status: "sending", timestamp: "2026-12-21T12:02:00.000Z" };
	const pair = withOutbox(buildChatItems(repeated), [oldSend, newSend]);
	const pairBubbles = pair.flatMap((item) => (item.type === "group" && item.side === "right" ? item.messages : []));
	assert.equal(pairBubbles.filter((m) => m.text === "ja").length, 2);
	// The matched entry is removed from the live outbox; the still-pending one stays.
	const pending = dropMatchedOutbox([oldSend, newSend], repeated);
	assert.deepEqual(pending.map((e) => e.id), ["new"]);
	// main.js applies that prune after reconciling so the session renders the matched send once.
	assert.match(MAIN, /const reconciled = reconcileOutbox\(\[\.\.\.this\.outboxSettled, \.\.\.this\.outbox\], messages\);/);
	assert.match(MAIN, /this\.outbox = dropMatchedOutbox\(reconciled, messages\);/);
});

test("herdr agent state leaves working on settle even when isIdle is missing or briefly false", async () => {
	const net = await import("node:net");
	const os = await import("node:os");
	const path = await import("node:path");
	const fs = await import("node:fs");
	const { createFakePi, tick, waitFor } = await import("../../agent/extensions/__tests__/helpers/fake-pi.ts");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-chat-state-"));
	const socketPath = path.join(dir, "sock");
	const messages = [];
	const sockets = new Set();
	const server = net.createServer((socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => {});
		socket.on("data", (chunk) => {
			for (const line of String(chunk).split("\n")) if (line.trim()) messages.push(JSON.parse(line));
			socket.write('{"ok":true}\n');
		});
	});
	await new Promise((resolve) => server.listen(socketPath, resolve));
	const prev = { env: process.env.HERDR_ENV, sock: process.env.HERDR_SOCKET_PATH, pane: process.env.HERDR_PANE_ID };
	process.env.HERDR_ENV = "1";
	process.env.HERDR_SOCKET_PATH = socketPath;
	process.env.HERDR_PANE_ID = "pane-1";
	try {
		const mod = await import(`../../agent/extensions/herdr-agent-state.ts?chat-test=${Date.now()}`);
		const fake = createFakePi();
		mod.default(fake.pi);
		await tick();
		const states = () => messages.filter((m) => m.method === "pane.report_agent").map((m) => m.params.state);
		const ctx = (idle) => ({
			mode: "tui",
			sessionManager: { getSessionFile: () => "/tmp/s.jsonl", getSessionId: () => "s" },
			...(idle === undefined ? {} : { isIdle: () => idle }),
		});
		await fake.emit("session_start", { reason: "startup" }, ctx(true));
		await waitFor(() => states().length >= 1);
		await fake.emit("agent_start", {}, ctx(true));
		await waitFor(() => states().length >= 2);
		assert.deepEqual(states(), ["idle", "working"]);
		// A context without isIdle (older pi) must not leave the pane stuck on working.
		await fake.emit("agent_settled", { aborted: false }, ctx(undefined));
		await waitFor(() => states().length >= 3);
		assert.equal(states()[2], "idle");
		// A settle while a compaction or retry still holds the session busy stays working...
		await fake.emit("agent_start", {}, ctx(false));
		await waitFor(() => states().length >= 4);
		await fake.emit("agent_settled", { aborted: false }, ctx(false));
		await tick(3);
		assert.equal(states().length, 4, "not idle yet -> still working");
		// ...and clears as soon as the session reports idle again (agent_end sees isIdle true).
		let nowIdle = false;
		const flipping = { ...ctx(true), isIdle: () => nowIdle };
		nowIdle = true;
		await fake.emit("agent_end", {}, flipping);
		await waitFor(() => states().length >= 5);
		assert.equal(states()[4], "idle");
	} finally {
		if (prev.env === undefined) delete process.env.HERDR_ENV;
		else process.env.HERDR_ENV = prev.env;
		if (prev.sock === undefined) delete process.env.HERDR_SOCKET_PATH;
		else process.env.HERDR_SOCKET_PATH = prev.sock;
		if (prev.pane === undefined) delete process.env.HERDR_PANE_ID;
		else process.env.HERDR_PANE_ID = prev.pane;
		for (const socket of sockets) socket.destroy();
		await new Promise((resolve) => server.close(() => resolve()));
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("the host extractor compacts a huge tail: newest messages survive, huge tool lines do not", () => {
	const dir = mkdtempSync(join(tmpdir(), "chat-compact-"));
	try {
		const lines = [
			'{"type":"session","id":"s1","cwd":"/home/mark/.pi"}',
			'{"type":"model_change","provider":"deepseek","modelId":"deepseek-flash"}',
			'{"type":"thinking_level_change","thinkingLevel":"high"}',
		];
		// 20 huge tool results (~60 KB each) dominate the raw tail; the compact output drops them.
		for (let i = 0; i < 20; i++) {
			lines.push(JSON.stringify({ type: "message", timestamp: `2026-12-21T14:3${i % 10}:00.000Z`, message: { role: "toolResult", content: [{ type: "text", text: "x".repeat(60000) }] } }));
		}
		// A message split across the 256 KB read chunks is still found.
		lines.push(JSON.stringify({ type: "message", timestamp: "2026-12-21T14:35:00.000Z", message: { role: "assistant", content: "a".repeat(300000) } }));
		lines.push(JSON.stringify({ type: "message", timestamp: "2026-12-21T14:35:01.000Z", message: { role: "user", content: "<hc from=\"t1\">laatste vraag</hc>" } }));
		lines.push(JSON.stringify({ type: "message", timestamp: "2026-12-21T14:35:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "laatste antwoord ✓" }] } }));
		const file = join(dir, "huge.jsonl");
		writeFileSync(file, lines.join("\n") + "\n");

		const run = spawnSync("python3", ["--version"]);
		assert.equal(run.status, 0, "python3 is needed for the host extractor");
		const out = spawnSync("python3", ["-c", COMPACT_SESSION_SCRIPT, file], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
		assert.equal(out.status, 0, out.stderr);
		// The raw tail's 300 KB assistant line dominates; the tool results are gone and the
		// newest messages parse back exactly.
		const parsed = extractSessionMessages(out.stdout);
		assert.deepEqual(parsed.map((m) => [m.role, m.text.slice(0, 14)]), [
			["assistant", "aaaaaaaaaaaaaa"],
			["user", "<hc from=\"t1\">"],
			["assistant", "laatste antwoo"],
		]);
		assert.equal(parsed[2].text, "laatste antwoord ✓");
		const meta = parseSessionMeta(out.stdout);
		assert.equal(meta.cwd, "/home/mark/.pi");
		assert.equal(meta.model, "deepseek/deepseek-flash");
		assert.equal(meta.thinking, "high");
		assert.doesNotMatch(out.stdout, /toolResult/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("hidden chat panes skip polling; the focused or active-tab chat polls", async () => {
	const spaces = [{ id: "s1", active: true, tabs: [{ id: "tab1", active: true }, { id: "tab2", active: false }] }];
	const panes = [
		{ pane: "p1", tab: "tab1", focused: false, mod: "chat" },
		{ pane: "p2", tab: "tab2", focused: false, mod: "chat" },
		{ pane: "p3", tab: "tab2", focused: true, mod: "chat" },
	];
	assert.equal(paneVisible(panes, spaces, "p1"), true);
	assert.equal(paneVisible(panes, spaces, "p2"), false);
	assert.equal(paneVisible(panes, spaces, "p3"), true);
	assert.equal(paneVisible(panes, [{ id: "s2", active: false, tabs: [{ id: "tab2", active: true }] }], "p2"), false);
	assert.equal(paneVisible([], spaces, "p2"), true, "an unknown pane list never stops polling");
	assert.equal(paneVisible(panes, spaces, ""), true, "a mod without a pane prop keeps polling");

	// The poll itself: a hidden pane returns before loadSession or any repaint.
	const pollMethod = extractMethod(MAIN, "async poll(cx) {");
	const hiddenPanes = [{ pane: "p2", tab: "tab2", focused: false, mod: "chat" }];
	const poll = new Function(
		"callList",
		"agents",
		"terminals",
		"panes",
		"spaces",
		"paneVisible",
		`return ({ ${pollMethod} }).poll;`,
	)(
		async (fn) => {
			const value = await fn();
			return Array.isArray(value) ? value : [];
		},
		async () => [],
		async () => [],
		async () => hiddenPanes,
		async () => spaces,
		paneVisible,
	);
	let loads = 0;
	let notifies = 0;
	const view = {
		session: "/tmp/big.jsonl",
		paneId: "p2",
		visible: true,
		wantedForce: false,
		watchDirty: false,
		ctx: { agents: [], terminals: [] },
		messages: [],
		sentAt: 0,
		typingShown: false,
		async loadSession() {
			loads += 1;
		},
		agentWorking: () => true,
		typingVisible: () => false,
	};
	const cx = { notify() { notifies += 1; } };
	await poll.call(view, cx);
	assert.equal(loads, 0);
	assert.equal(notifies, 0);
	assert.equal(view.visible, false);
	// A forced pass (open/focus) still loads once even while the pane list lags.
	view.wantedForce = true;
	await poll.call(view, cx);
	assert.equal(loads, 1);
});

test("refocus/opening lands at the bottom even when the scroll handle resets to 0", () => {
	// Focus arms a bottom landing independent of the handle's offset, so a re-layout that
	// resets the handle to 0 (or focus before the first frame) cannot park the chat at the top.
	assert.match(MAIN, /landOnFocus\(cx\) \{[\s\S]{0,320}this\.forceBottom = true;[\s\S]{0,60}this\.followTail = true;[\s\S]{0,120}this\.scrollToBottom\(\);/);

	const method = extractMethod(MAIN, "applySession(text, messages = sessionMessages(text, null, null)) {");
	const apply = new Function(
		"parseSessionMeta",
		"typingIndicator",
		"TYPING_SEND_WINDOW_MS",
		"reconcileOutbox",
		"withOutbox",
		"dropMatchedOutbox",
		"buildChatItems",
		"withUnreadMarker",
		"scrollPlan",
		`return ({ ${method} }).applySession;`,
	)(
		parseSessionMeta,
		typingIndicator,
		TYPING_SEND_WINDOW_MS,
		reconcileOutbox,
		withOutbox,
		dropMatchedOutbox,
		buildChatItems,
		withUnreadMarker,
		scrollPlan,
	);
	const messages = [
		{ role: "user", text: "een", timestamp: "2026-12-21T12:00:00Z" },
		{ role: "assistant", text: "twee", timestamp: "2026-12-21T12:01:00Z" },
		{ role: "user", text: "drie", timestamp: "2026-12-21T12:02:00Z" },
	];
	let bottoms = 0;
	let settles = 0;
	let itemScrolls = [];
	const base = {
		messages: [],
		items: [{ type: "group" }],
		outbox: [],
		outboxSettled: [],
		error: "",
		meta: {},
		unreadFrom: null,
		forceBottom: true,
		followTail: true,
		sentAt: 0,
		typing: false,
		typingShown: false,
		lastText: "oud",
		ctx: {},
		unreadFor: "file",
		agentWorking: () => false,
		scrollAtBottom: () => false,
		scrollToBottom() {
			bottoms += 1;
		},
		settleBottom() {
			settles += 1;
		},
		startWatch() {},
		scroll: { scroll_to_item: (i) => itemScrolls.push(i) },
	};
	apply.call(base, "text", messages);
	assert.equal(bottoms, 1, "a focus-armed landing reaches the bottom although the handle reads 0");
	assert.equal(settles, 1, "and re-asks after layout");
	assert.equal(base.followTail, true);
	assert.equal(base.forceBottom, false);

	// An unread divider is visual only: the landing still reaches the bottom, never the divider.
	bottoms = 0;
	settles = 0;
	itemScrolls = [];
	const unread = {
		...base,
		items: buildChatItems(messages, {}).slice(0, 1),
		unreadFrom: 1,
		forceBottom: true,
		followTail: false,
	};
	apply.call(unread, "text", messages);
	assert.equal(bottoms, 1, "an unread divider never suppresses the bottom landing");
	assert.equal(settles, 1);
	assert.equal(itemScrolls.length, 0, "the view is never scrolled up to the divider");
	assert.equal(unread.followTail, true);
	assert.equal(unread.forceBottom, false);
	assert.equal(unread.items.some((item) => item.type === "unread"), true, "the divider is still shown as a visual marker");

	// Sticky-bottom: new messages while scrolled up do not yank the viewport down.
	bottoms = 0;
	settles = 0;
	itemScrolls = [];
	const reading = {
		...base,
		forceBottom: false,
		followTail: false,
		items: buildChatItems(messages, {}),
		scrollAtBottom: () => false,
	};
	apply.call(reading, "text", messages.slice(0, 2));
	assert.equal(bottoms, 0, "a reader higher up is not pulled to the bottom by a new message");
	assert.equal(settles, 0);
	assert.equal(reading.followTail, false);

	// A handle reset to 0 during the settle chain is still re-asked until the chain ends.
	const settleMethod = extractMethod(MAIN, "settleBottom(cx) {");
	const settleFor = new Function(`return ({ ${settleMethod} }).settleBottom;`)();
	const queued = [];
	let resetBottoms = 0;
	const resetFake = {
		settleId: 0,
		followTail: true,
		scrollToBottom() {
			resetBottoms += 1;
		},
	};
	settleFor.call(resetFake, { timer: { after: (ms, fn) => queued.push({ ms, fn }) } });
	for (const task of queued) task.fn();
	assert.equal(resetBottoms, 3, "all three layout settles re-ask the bottom after a reset");
});

test("scrollAtBottom reads ScrollHandle's offset/content_size/viewport_size API", () => {
	const method = extractMethod(MAIN, "scrollAtBottom() {");
	const atBottom = new Function(`return ({ ${method} }).scrollAtBottom;`)();
	const handleFor = (y, viewportHeight, contentHeight) => ({
		offset: () => ({ x: 0, y }),
		viewport_size: () => ({ width: 600, height: viewportHeight }),
		content_size: () => ({ width: 600, height: contentHeight }),
	});
	// Scrolled to the very end, and within the 48px bottom-padding tolerance: at bottom.
	assert.equal(atBottom.call({ scroll: handleFor(400, 200, 600), followTail: false }), true);
	// scroll_to_item(last) leaves the 10px bottom padding below the viewport: still at bottom.
	assert.equal(atBottom.call({ scroll: handleFor(390, 200, 600), followTail: false }), true);
	assert.equal(atBottom.call({ scroll: handleFor(352, 200, 600), followTail: false }), true);
	// A real scroll-up is still detected even with followTail true.
	assert.equal(atBottom.call({ scroll: handleFor(351, 200, 600), followTail: false }), false);
	assert.equal(atBottom.call({ scroll: handleFor(300, 200, 600), followTail: true }), false);
	assert.equal(atBottom.call({ scroll: handleFor(0, 200, 600), followTail: true }), false);
	// Zero sizes (not laid out yet) fall back to followTail instead of claiming the end.
	assert.equal(atBottom.call({ scroll: handleFor(0, 0, 600), followTail: true }), true);
	assert.equal(atBottom.call({ scroll: handleFor(0, 0, 600), followTail: false }), false);
	assert.equal(atBottom.call({ scroll: handleFor(0, 200, 0), followTail: false }), false);
	// The API is absent: fall back to followTail, no crash on null or partial handles.
	assert.equal(atBottom.call({ scroll: null, followTail: false }), true);
	assert.equal(atBottom.call({ scroll: {}, followTail: false }), false);
	assert.equal(atBottom.call({ scroll: {}, followTail: true }), true);
	// A legacy object offset carrying its own max still works.
	const legacy = { offset: () => ({ y: 500, max: 600 }) };
	assert.equal(atBottom.call({ scroll: legacy, followTail: false }), false);
	legacy.offset = () => ({ y: 600, max: 600 });
	assert.equal(atBottom.call({ scroll: legacy, followTail: false }), true);
	// A boolean handle probe wins when the handle exposes one.
	assert.equal(atBottom.call({ scroll: { at_bottom: () => true }, followTail: false }), true);
	assert.equal(atBottom.call({ scroll: { at_bottom: () => false }, followTail: true }), false);
});

test("scrollToBottom does nothing on an empty chat and lands on the newest item otherwise", () => {
	const method = extractMethod(MAIN, "scrollToBottom() {");
	const scrollToBottom = new Function("bottomScrollIndex", `return ({ ${method} }).scrollToBottom;`)(bottomScrollIndex);
	let calls = [];
	const handle = {
		scroll_to_item: (i) => calls.push(i),
	};
	const empty = { items: [], scroll: handle, typingVisible: () => false };
	scrollToBottom.call(empty);
	assert.deepEqual(calls, [], "an empty chat never scrolls to item 0");
	const full = { items: [{ type: "group" }, { type: "group" }], scroll: handle, typingVisible: () => false };
	scrollToBottom.call(full);
	assert.deepEqual(calls, [1]);
	const typing = { items: [{ type: "group" }], scroll: handle, typingVisible: () => true };
	scrollToBottom.call(typing);
	assert.deepEqual(calls, [1, 1]);
	assert.match(MAIN, /scrollToBottom\(\) \{[\s\S]{0,120}this\.items\.length === 0\) return;/);
});

test("a sliding tail window at the bottom still follows the newest message", () => {
	const method = extractMethod(MAIN, "applySession(text, messages = sessionMessages(text, null, null)) {");
	const apply = new Function(
		"parseSessionMeta",
		"typingIndicator",
		"TYPING_SEND_WINDOW_MS",
		"reconcileOutbox",
		"withOutbox",
		"dropMatchedOutbox",
		"buildChatItems",
		"withUnreadMarker",
		"scrollPlan",
		`return ({ ${method} }).applySession;`,
	)(
		parseSessionMeta,
		typingIndicator,
		TYPING_SEND_WINDOW_MS,
		reconcileOutbox,
		withOutbox,
		dropMatchedOutbox,
		buildChatItems,
		withUnreadMarker,
		scrollPlan,
	);
	// Page of three messages, already rendered and at the bottom.
	const window = [
		{ role: "user", text: "een", timestamp: "2026-12-21T12:00:00Z" },
		{ role: "assistant", text: "twee", timestamp: "2026-12-21T12:01:00Z" },
		{ role: "user", text: "drie", timestamp: "2026-12-21T12:02:00Z" },
	];
	let bottoms = 0;
	let settles = 0;
	const view = {
		messages: window,
		items: buildChatItems(window, {}),
		outbox: [],
		outboxSettled: [],
		error: "",
		meta: {},
		unreadFrom: null,
		forceBottom: false,
		followTail: true,
		sentAt: 0,
		typing: false,
		typingShown: false,
		lastText: "oud",
		ctx: {},
		unreadFor: "file",
		agentWorking: () => false,
		scrollAtBottom: () => true,
		scrollToBottom() {
			bottoms += 1;
		},
		settleBottom() {
			settles += 1;
		},
		startWatch() {},
		scroll: { scroll_to_item() {} },
	};
	const before = view.items.length;
	// The compact tail slides forward: oldest message dropped, one new assistant line appended.
	const slid = [...window.slice(1), { role: "assistant", text: "vier", timestamp: "2026-12-21T12:03:00Z" }];
	apply.call(view, "text", slid);
	assert.equal(view.items.length, before, "the visible item count stayed equal while the window moved");
	assert.equal(bottoms, 1, "at the bottom a same-count tail slide still lands on the newest message");
	assert.equal(settles, 1);
	assert.equal(view.followTail, true);
	// And a manual scroll-up is still not interrupted by the same slide.
	bottoms = 0;
	const up = { ...view, forceBottom: false, followTail: false, scrollAtBottom: () => false };
	const shorter = slid.slice(1);
	apply.call(up, "text", shorter);
	assert.equal(bottoms, 0, "a reader scrolled up is never yanked by a sliding tail window");
	assert.equal(up.followTail, false);
});

test("refocusing lands at the bottom with and without an unreadFrom marker", () => {
	const method = extractMethod(MAIN, "landOnFocus(cx) {");
	const land = new Function(`return ({ ${method} }).landOnFocus;`)();
	const run = (state) => {
		const calls = { scrolls: 0, settles: 0, cleared: 0 };
		const view = {
			session: "sessie.jsonl",
			items: [],
			...state,
			clearUnreadMarker() {
				calls.cleared += 1;
				view.unreadFrom = null;
				return true;
			},
			scrollToBottom() {
				calls.scrolls += 1;
			},
			settleBottom() {
				calls.settles += 1;
			},
		};
		land.call(view, { notify() {} });
		return { view, calls };
	};
	// No unread marker: straight to the bottom, marker untouched.
	const plain = run({ unreadFrom: null, forceBottom: false, followTail: false });
	assert.equal(plain.calls.scrolls, 1);
	assert.equal(plain.calls.settles, 1);
	assert.equal(plain.calls.cleared, 0);
	assert.equal(plain.view.forceBottom, true);
	assert.equal(plain.view.followTail, true);
	// With an unreadFrom marker: cleared, and the bottom landing still happens.
	const marked = run({ unreadFrom: 2, forceBottom: false, followTail: false });
	assert.equal(marked.calls.cleared, 1, "the unread marker is cleared on refocus");
	assert.equal(marked.view.unreadFrom, null);
	assert.equal(marked.calls.scrolls, 1, "refocus still lands at the bottom after clearing the marker");
	assert.equal(marked.calls.settles, 1);
	assert.equal(marked.view.forceBottom, true);
	assert.equal(marked.view.followTail, true);
	// No session: nothing to scroll or clear.
	const idle = run({ session: null, unreadFrom: 2, forceBottom: false, followTail: false });
	assert.equal(idle.calls.scrolls, 0);
	assert.equal(idle.calls.cleared, 0);
});
