/**
 * calm-view: hide tool rows, om.* entries and package custom messages so a
 * session reads as a chat; /calm on|off|status toggles it per session.
 *
 * Covers agent/extensions/calm-view.ts and agent/extensions/calm-editor.ts.
 * The pure predicates and renderer factories are imported directly; a fake pi
 * records what the extension registers so the tests need no TUI, and the
 * rounded editor is rendered over a fake CustomEditor base.
 */
import "./helpers/hooks.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import calmView, {
	CALM_STATES_KEY,
	calmUiState,
	createEntryRenderer,
	createMessageRenderer,
	createToolRenderer,
	isCalmDefault,
	isHiddenCustomMessage,
	isHiddenEntryType,
	messageText,
	sessionStates,
} from "../calm-view.ts";
import { CALM_PLACEHOLDER, createCalmEditorFactory, customEditorBase, roundedBorder } from "../calm-editor.ts";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";

function setup() {
	const entryRenderers = new Map<string, any>();
	const messageRenderers = new Map<string, any>();
	const toolRenderers: any[] = [];
	const fake = createFakePi({
		registerEntryRenderer(type: string, renderer: any) {
			entryRenderers.set(type, renderer);
		},
		registerMessageRenderer(type: string, renderer: any) {
			messageRenderers.set(type, renderer);
		},
		registerToolRenderer(resolver: any) {
			toolRenderers.push(resolver);
		},
	});
	calmView(fake.pi);
	return { ...fake, entryRenderers, messageRenderers, toolRenderers };
}

const lines = (component: any) => component.render(80);
const visible = (component: any) => component !== undefined && lines(component).length > 0;

describe("pure predicates", () => {
	test("calm is on by default", () => {
		assert.equal(isCalmDefault(), true);
	});

	test("every om.* entry type is hidden; other types and non-strings are not", () => {
		assert.equal(isHiddenEntryType("om.cost"), true);
		assert.equal(isHiddenEntryType("om.new.thing"), true);
		assert.equal(isHiddenEntryType("audit"), false);
		assert.equal(isHiddenEntryType(""), false);
		assert.equal(isHiddenEntryType(undefined), false);
		assert.equal(isHiddenEntryType(42), false);
	});

	test("package custom messages are hidden, worker and herdr notices are kept", () => {
		for (const type of ["web-search-results", "om.memory-intro", "i-have-adhd-rules", "om.new.type"]) {
			assert.equal(isHiddenCustomMessage(type, "anything"), true, type);
		}
		assert.equal(isHiddenCustomMessage("web-search-results", "delegate: x is reported"), false);
		assert.equal(isHiddenCustomMessage("om.cost", 'hc from="t1"'), false);
		assert.equal(isHiddenCustomMessage("something-else", "hello"), false);
		assert.equal(isHiddenCustomMessage(undefined, "hello"), false);
		assert.equal(isHiddenCustomMessage(42, "hello"), false);
	});

	test("messageText reads string and text-block content only", () => {
		assert.equal(messageText({ content: "delegate: x" }), "delegate: x");
		assert.equal(messageText(undefined), "");
		assert.equal(messageText({ content: 42 }), "");
		assert.equal(
			messageText({
				content: [
					null,
					{ type: "image", data: "x" },
					{ type: "image", text: "DO_NOT_LEAK" },
					{ type: "text", text: "hc " },
					{ type: "text", text: 'from="t1"' },
					{ type: "text", text: 7 },
				],
			}),
			'hc from="t1"',
		);
	});
});

describe("renderers", () => {
	test("the tool resolver hides calls and results as zero-line components for any tool", () => {
		const resolver = createToolRenderer(() => true);
		const nextResult = { renderCall: () => ({ render: () => ["other"] }), renderResult: () => ({ render: () => ["other"] }) };
		const resolved = resolver("mcp__arbitrary_tool", () => nextResult) as any;
		assert.equal(resolved.renderShell, "self");
		assert.notEqual(resolved, nextResult);
		assert.deepEqual(lines(resolved.renderCall({}, {}, {})), []);
		assert.deepEqual(lines(resolved.renderResult({}, {}, {}, {})), []);
	});

	test("tool resolver calls next() when calm is off", () => {
		let calm = false;
		let nextCalls = 0;
		const resolver = createToolRenderer(() => calm);
		const nextResult = { marker: true };
		const next = () => {
			nextCalls++;
			return nextResult;
		};
		assert.equal(resolver("read", next), nextResult);
		assert.equal(nextCalls, 1);
		assert.equal(resolver("read", () => undefined), undefined);
		calm = true;
		assert.equal((resolver("read", next) as any).renderShell, "self");
		assert.equal(nextCalls, 1);
	});

	test("entry renderer hides om.* entries and shows normal content when off", () => {
		let calm = true;
		const renderer = createEntryRenderer(() => calm);
		const entry = { customType: "om.new.thing", data: { n: 1 } };
		assert.deepEqual(lines(renderer(entry)), []);
		assert.equal(renderer({ customType: "other", data: 1 }), undefined);
		assert.equal(renderer(undefined), undefined);
		calm = false;
		const withData = lines(renderer(entry));
		assert.deepEqual(withData, ['[om.new.thing] {"n":1}']);
		assert.deepEqual(lines(renderer({ customType: "bare" })), ["[bare]"]);
		assert.deepEqual(lines(renderer(undefined)), ["[]"]);
	});

	test("message renderer hides packaged messages but keeps delegate/hc text visible", () => {
		let calm = true;
		const web = createMessageRenderer("web-search-results", () => calm);
		const om = createMessageRenderer("om.memory-intro", () => calm);
		const rules = createMessageRenderer("i-have-adhd-rules", () => calm);
		assert.deepEqual(lines(web({ content: "results" })), []);
		assert.deepEqual(lines(om({ content: [{ type: "text", text: "intro" }] })), []);
		assert.deepEqual(lines(rules({ content: "rules" })), []);
		assert.equal(rules({ content: "delegate: x is reported" }), undefined);
		assert.equal(om({ content: 'hc from="t1"' }), undefined);
		assert.equal(createMessageRenderer("other", () => calm)({ content: "hello" }), undefined);
		calm = false;
		assert.equal(web({ content: "results" }), undefined);
	});
});

describe("registration and the /calm command", () => {
	test("known entry and message renderers are registered, and om.* seen in the session are added", async () => {
		const fake = setup();
		for (const type of ["om.cost", "om.observations.recorded", "om.enabled", "om.observations.dropped"]) {
			assert.ok(fake.entryRenderers.has(type), type);
		}
		for (const type of ["web-search-results", "om.memory-intro", "i-have-adhd-rules"]) {
			assert.ok(fake.messageRenderers.has(type), type);
		}
		assert.equal(fake.toolRenderers.length, 1);

		const { ctx } = createFakeCtx();
		ctx.sessionManager = {
			getEntries: () => [
				null,
				"junk",
				{ type: "custom", customType: "om.new.thing", data: 1 },
				{ type: "custom", customType: "audit" },
				{ type: "message", message: { role: "custom", customType: "om.fresh.msg", content: "x" } },
				{ type: "message", message: { role: "custom", customType: "om.visible.msg", content: "delegate: x" } },
				{ type: "message", message: { role: "custom", customType: "other.custom", content: "x" } },
				{ type: "message", message: { role: "custom", customType: "web-search-results", content: "y" } },
				{ type: "message", message: { role: "user", content: "hi" } },
				{ type: "message", message: { role: "custom", customType: 7, content: "z" } },
				{ type: "message" },
			],
		};
		await fake.emit("session_start", {}, ctx);
		assert.ok(fake.entryRenderers.has("om.new.thing"));
		assert.ok(fake.messageRenderers.has("om.new.thing"));
		assert.ok(fake.messageRenderers.has("om.fresh.msg"));
		assert.ok(fake.entryRenderers.has("om.fresh.msg"));
		assert.equal(fake.messageRenderers.has("om.visible.msg"), false);
		assert.equal(fake.entryRenderers.has("audit"), false);
		assert.equal(fake.entryRenderers.has("other.custom"), false);
		assert.equal(fake.messageRenderers.has("other.custom"), false);
		assert.equal(fake.entryRenderers.has(undefined), false);
		assert.equal(fake.messageRenderers.has(undefined), false);
		assert.match(fake.commands.get("calm").description, /calm/i);

		ctx.sessionManager.getEntries = () => [{ type: "custom", customType: "om.tree.type", data: 2 }];
		await fake.emit("session_tree", {}, ctx);
		assert.ok(fake.entryRenderers.has("om.tree.type"));
		ctx.sessionManager.getEntries = () => "not-an-array";
		await fake.emit("session_tree", {}, ctx);
		await fake.emit("session_tree", {}, { sessionManager: {} });
	});

	test("/calm status reports the default, off restores normal rendering, on hides again", async () => {
		const fake = setup();
		const { ctx, notices } = createFakeCtx();
		let reloads = 0;
		ctx.reload = async () => {
			reloads++;
		};
		ctx.sessionManager = { getSessionId: () => "session-a", getEntries: () => [] };
		await fake.emit("session_start", {}, ctx);

		const tool = fake.toolRenderers[0];
		const entry = fake.entryRenderers.get("om.cost");
		const message = fake.messageRenderers.get("web-search-results");
		const next = () => ({ normal: true });

		await fake.commands.get("calm").handler("", ctx);
		assert.deepEqual(notices.at(-1), { message: "calm: on", level: "info" });
		assert.deepEqual(lines(entry({ customType: "om.cost", data: 1 })), []);
		assert.deepEqual(lines(message({ content: "x" })), []);

		await fake.commands.get("calm").handler("off", ctx);
		assert.deepEqual(notices.at(-1), { message: "calm: off", level: "info" });
		assert.equal(reloads, 1);
		assert.deepEqual(tool("read", next), { normal: true });
		assert.ok(visible(entry({ customType: "om.cost", data: 1 })));
		assert.equal(message({ content: "x" }), undefined);

		await fake.commands.get("calm").handler("status", ctx);
		assert.deepEqual(notices.at(-1), { message: "calm: off", level: "info" });

		await fake.commands.get("calm").handler(" ON ", ctx);
		assert.deepEqual(notices.at(-1), { message: "calm: on", level: "info" });
		assert.equal(reloads, 2);
		assert.deepEqual(lines(entry({ customType: "om.cost", data: 1 })), []);

		// Same session reload keeps the toggled state; a new session starts default on.
		await fake.commands.get("calm").handler("off", ctx);
		const reloaded = setup();
		const reloadedCtx = createFakeCtx();
		reloadedCtx.ctx.sessionManager = { getSessionId: () => "session-a", getEntries: () => [] };
		await reloaded.emit("session_start", {}, reloadedCtx.ctx);
		assert.ok(visible(reloaded.entryRenderers.get("om.cost")({ customType: "om.cost", data: 1 })));
		const other = createFakeCtx();
		other.ctx.sessionManager = { getSessionId: () => "session-b", getEntries: () => [] };
		await fake.emit("session_start", {}, other.ctx);
		assert.deepEqual(lines(entry({ customType: "om.cost", data: 1 })), []);
		assert.deepEqual(lines(message({ content: "x" })), []);
	});

	test("/calm tolerates a context without session id, notify or reload and rejects unknown args", async () => {
		const fake = setup();
		const handler = fake.commands.get("calm").handler;
		const { ctx, notices } = createFakeCtx();
		await handler(" status ", ctx);
		assert.deepEqual(notices.at(-1), { message: "calm: on", level: "info" });
		await handler(undefined, ctx);
		assert.deepEqual(notices.at(-1), { message: "calm: on", level: "info" });
		await handler("bogus", ctx);
		assert.equal(notices.at(-1).message, "calm: on — usage: /calm [on|off|status]");
		assert.equal(notices.at(-1).level, "warning");
		await handler("off", { ui: { notify: () => {} }, sessionManager: { getSessionId: () => "" } });
		await handler("off", { ui: {}, sessionManager: { getSessionId: () => 42 } });
		await handler("off", { ui: {}, sessionManager: {} });
		await handler("off", {});
		await handler("off", undefined);
		await handler("status", undefined);
		await handler("status", { ui: {} });
		await handler("status", {});
		await handler("bogus", ctx);
		assert.equal(notices.at(-1).message, "calm: off — usage: /calm [on|off|status]");
		await handler("bogus", {});
		await handler("bogus", undefined);
		await handler("bogus", { ui: {} });
		// An invalid session id must not leave state behind for a later session.
		const fresh = setup();
		await fresh.commands.get("calm").handler("off", { sessionManager: { getSessionId: () => 42 } });
		const check = setup();
		await check.emit("session_start", {}, { sessionManager: { getSessionId: () => 42, getEntries: () => [] } });
		assert.deepEqual(lines(check.entryRenderers.get("om.cost")({ customType: "om.cost", data: 1 })), []);
		await fake.emit("session_tree", {}, undefined);
		await fake.emit("session_tree", {}, {});
	});
});

describe("calm look on pi chrome and the rustig theme", () => {
	test("session_start hides the working loader and thinking label; /calm off restores both", async () => {
		const fake = setup();
		const { ctx } = createFakeCtx();
		const workingVisible: boolean[] = [];
		const thinkingLabels: any[] = [];
		ctx.ui.setWorkingVisible = (v: boolean) => workingVisible.push(v);
		ctx.ui.setHiddenThinkingLabel = (...args: any[]) => thinkingLabels.push(args.length === 0 ? "NO_ARG" : args[0]);
		ctx.sessionManager = { getSessionId: () => "chrome-session", getEntries: () => [] };

		await fake.emit("session_start", {}, ctx);
		assert.deepEqual(workingVisible, [false], "calm on hides the Working spinner");
		assert.deepEqual(thinkingLabels, [""], "empty label renders no Thinking… row");

		await fake.commands.get("calm").handler("off", ctx);
		assert.deepEqual(workingVisible, [false, true]);
		assert.deepEqual(thinkingLabels, ["", "NO_ARG"], "no argument restores the default label");

		await fake.commands.get("calm").handler("on", ctx);
		assert.deepEqual(workingVisible, [false, true, false]);
		assert.deepEqual(thinkingLabels, ["", "NO_ARG", ""]);
	});

	test("calmUiState describes the chrome actions for calm on and off", () => {
		assert.deepEqual(calmUiState(true, "pi"), {
			workingVisible: false,
			thinkingLabel: "",
			header: "pi",
			editor: "calm",
		});
		assert.deepEqual(calmUiState(false, "pi"), {
			workingVisible: true,
			thinkingLabel: undefined,
			header: undefined,
			editor: undefined,
		});
		assert.equal(calmUiState(true).header, "");
	});

	test("session_start sets the quiet header and editor factory, /calm off restores both", async () => {
		const fake = setup();
		const { ctx } = createFakeCtx();
		const headers: any[] = [];
		const editors: any[] = [];
		const workingVisible: boolean[] = [];
		const thinkingLabels: (string | undefined)[] = [];
		ctx.cwd = "/home/mark/project";
		ctx.ui.theme = { fg: (color: string, text: string) => `<${color}>${text}</>` };
		ctx.ui.setHeader = (factory: any) => headers.push(factory);
		ctx.ui.setEditorComponent = (factory: any) => editors.push(factory);
		ctx.ui.setWorkingVisible = (v: boolean) => workingVisible.push(v);
		ctx.ui.setHiddenThinkingLabel = (l?: string) => thinkingLabels.push(l);
		ctx.sessionManager = { getSessionId: () => "box-session", getEntries: () => [] };

		await fake.emit("session_start", {}, ctx);
		assert.deepEqual(workingVisible, [false]);
		assert.deepEqual(thinkingLabels, [""]);
		assert.equal(typeof headers.at(-1), "function");
		assert.deepEqual(headers.at(-1)({}, ctx.ui.theme).render(), ["<muted>project</>"]);
		// a header factory called without a theme still renders the plain folder name
		assert.deepEqual(headers.at(-1)({}, undefined).render(), ["project"]);
		assert.equal(typeof editors.at(-1), "function");

		await fake.commands.get("calm").handler("off", ctx);
		assert.equal(headers.at(-1), undefined);
		assert.equal(editors.at(-1), undefined);
		assert.equal(workingVisible.at(-1), true);
		assert.equal(thinkingLabels.at(-1), undefined);

		await fake.commands.get("calm").handler("on", ctx);
		assert.equal(typeof headers.at(-1), "function");
		assert.equal(typeof editors.at(-1), "function");
	});

	test("the calm editor draws a rounded box with a muted placeholder while empty", () => {
		class FakeBase {
			borderColor = (s: string) => s;
			text = "";
			constructor(_tui: any, _theme: any, _kb: any, _opts: any) {}
			getText() {
				return this.text;
			}
			renderTopBorder(width: number) {
				return "─".repeat(width);
			}
			renderBottomBorder(width: number) {
				return "─".repeat(width);
			}
			render(width: number) {
				return [this.renderTopBorder(width), this.text.padEnd(width), this.renderBottomBorder(width)];
			}
		}
		const factory = createCalmEditorFactory({
			Base: FakeBase,
			placeholder: CALM_PLACEHOLDER,
			muted: (s) => `<m>${s}</m>`,
		});
		const editor = factory({}, { borderColor: (s: string) => s }, {});
		const lines = editor.render(30);
		assert.equal(lines.length, 3);
		for (const line of lines) assert.equal(line.replace(/<\/?m>/g, "").length, 30);
		assert.ok(lines[0].startsWith("╭") && lines[0].endsWith("╮"));
		assert.ok(lines[1].startsWith("│") && lines[1].endsWith("│"));
		assert.ok(lines[2].startsWith("╰") && lines[2].endsWith("╯"));
		assert.ok(lines[1].includes("<m>"), "placeholder is styled muted");
		assert.ok(lines[1].includes(CALM_PLACEHOLDER));

		editor.text = "hallo";
		const typed = editor.render(30);
		assert.ok(typed[1].includes("hallo"));
		assert.equal(typed[1].includes(CALM_PLACEHOLDER), false);

		assert.equal(roundedBorder(10, "╭", "╮"), "╭────────╮");
		assert.ok(roundedBorder(30, "╭", "╮", 3, "↑").includes("↑ 3 more"));
	});

	test("the rustig theme parses as JSON and keeps readable roles on the herdr background", () => {
		// agent/themes/rustig.json, read relative to this test file.
		const raw = readFileSync(new URL("../../themes/rustig.json", import.meta.url), "utf8");
		const theme = JSON.parse(raw);
		assert.equal(theme.name, "rustig");
		assert.equal(theme.appearance, "dark");

		const luminance = (hex: string) => {
			const channels = [1, 3, 5]
				.map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
				.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
			return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
		};
		const ratio = (fg: string, bg: string) => {
			const a = luminance(fg);
			const b = luminance(bg);
			return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
		};
		const BG = "#221a30";
		const readable = ["text", "userMessageText", "customMessageText", "toolTitle", "muted", "dim", "mdHeading", "mdLink", "mdCode", "syntaxVariable", "toolOutput"];
		for (const role of readable) {
			const hex = theme.colors[role];
			assert.match(hex, /^#[0-9a-f]{6}$/i, `${role} is a hex color`);
			assert.ok(ratio(hex, BG) >= 4.5, `${role} ${hex} contrasts >= 4.5:1 against ${BG}`);
		}
		assert.ok(ratio(theme.colors.text, BG) >= 10, `text ${theme.colors.text} contrasts >= 10:1 against ${BG}`);
		assert.ok(ratio(theme.colors.muted, BG) >= 6, `muted ${theme.colors.muted} contrasts >= 6:1 against ${BG}`);
		assert.notEqual(theme.colors.userMessageBg, BG, "user bubble is distinct from the terminal background");
		assert.ok(ratio(theme.colors.userMessageText, theme.colors.userMessageBg) >= 10, "user message text is readable on its bubble");
	});
});

describe("calm editor base, geometry and placeholder", () => {
	test("customEditorBase reads CustomEditor from the pi namespace and falls back to a minimal base", () => {
		class FakeCustom {}
		assert.equal(customEditorBase({ CustomEditor: FakeCustom }), FakeCustom);

		const fallback = customEditorBase();
		assert.equal(typeof fallback, "function");
		const editor = createCalmEditorFactory({ Base: fallback })({}, {}, {});
		assert.equal(editor.getText(), "");
		assert.deepEqual(editor.render(10), ["", "│Schrijf…│"]);
		editor.text = "hallo";
		assert.equal(editor.getText(), "hallo");
		assert.deepEqual(editor.render(10), ["", "│hallo   │"]);
	});

	test("session_start's editor factory styles the placeholder with the context theme, plain without one", async () => {
		const renderWithTheme = async (theme: any) => {
			const fake = setup();
			const { ctx } = createFakeCtx();
			const editors: any[] = [];
			ctx.cwd = "/home/mark/project";
			ctx.ui.theme = theme;
			ctx.ui.setEditorComponent = (factory: any) => editors.push(factory);
			ctx.sessionManager = { getSessionId: () => `theme-${String(theme?.id ?? "none")}`, getEntries: () => [] };
			await fake.emit("session_start", {}, ctx);
			return editors.at(-1)({}, theme, {}).render(30);
		};
		const styled = await renderWithTheme({ id: 1, fg: (color: string, text: string) => `<${color}>${text}</>` });
		assert.ok(styled[1].includes("<muted>Schrijf een bericht…</>"));

		const plain = await renderWithTheme(undefined);
		assert.ok(plain[1].includes(CALM_PLACEHOLDER));
		assert.equal(plain[1].includes("<muted>"), false);
	});

	test("a context without a cwd names an empty header instead of a folder", async () => {
		const fake = setup();
		const { ctx } = createFakeCtx();
		const headers: any[] = [];
		ctx.cwd = undefined;
		ctx.ui.theme = { fg: (color: string, text: string) => `<${color}>${text}</>` };
		ctx.ui.setHeader = (factory: any) => headers.push(factory);
		ctx.sessionManager = { getSessionId: () => "no-cwd-session", getEntries: () => [] };
		await fake.emit("session_start", {}, ctx);
		assert.deepEqual(headers.at(-1)({}, ctx.ui.theme).render(), ["<muted></>"]);
		ctx.cwd = 42;
		await fake.emit("session_start", {}, ctx);
		assert.deepEqual(headers.at(-1)({}, ctx.ui.theme).render(), ["<muted></>"]);
	});

	test("borders prefer the editor's borderColor over the theme's and fall back to identity", () => {
		class Base {
			text = "";
			borderColor = (s: string) => `[E]${s}`;
			constructor(_t: any, _th: any, _k: any, _o: any) {}
			getText() {
				return this.text;
			}
			render(width: number) {
				return [this.renderTopBorder(width), this.text.padEnd(width), this.renderBottomBorder(width)];
			}
		}
		const own = createCalmEditorFactory({ Base })({}, { borderColor: (s: string) => `[T]${s}` }, {});
		assert.equal(own.render(20)[0], "[E]╭" + "─".repeat(18) + "╮");
		assert.equal(own.render(20)[2], "[E]╰" + "─".repeat(18) + "╯");
		assert.ok(own.render(20)[1].startsWith("[E]│"));
		assert.ok(own.render(20)[1].endsWith("[E]│"));

		class PlainBase {
			text = "";
			constructor(_t: any, _th: any, _k: any, _o: any) {}
			getText() {
				return this.text;
			}
			render(width: number) {
				return [this.renderTopBorder(width), this.text.padEnd(width), this.renderBottomBorder(width)];
			}
		}
		const bare = createCalmEditorFactory({ Base: PlainBase })({}, undefined, {});
		const lines = bare.render(20);
		assert.equal(lines[0], "╭" + "─".repeat(18) + "╮");
		assert.equal(lines[2], "╰" + "─".repeat(18) + "╯");
	});

	test("widths under 4 columns render the base unchanged, width 4 wraps", () => {
		class Base {
			text = "";
			borderColor = (s: string) => s;
			constructor(_t: any, _th: any, _k: any, _o: any) {}
			getText() {
				return this.text;
			}
			render(width: number) {
				return ["TOP", "c".repeat(width)];
			}
		}
		const editor = createCalmEditorFactory({ Base, placeholder: "p" })({}, {}, {});
		assert.deepEqual(editor.render(3), ["TOP", "ccc"]);
		assert.deepEqual(editor.render(4), ["TOP", "│p │"]);
	});

	test("roundedBorder centers the hidden-lines label only with an arrow and room for it", () => {
		assert.equal(roundedBorder(10, "╭", "╮"), "╭────────╮");
		assert.equal(roundedBorder(30, "╭", "╮", 3), "╭" + "─".repeat(28) + "╮");
		assert.equal(roundedBorder(30, "╭", "╮", 0, "↑"), "╭" + "─".repeat(28) + "╮");
		assert.equal(roundedBorder(16, "╭", "╮", 3, "↑"), "╭" + "─".repeat(14) + "╮");
		assert.equal(
			roundedBorder(30, "╭", "╮", 3, "↑"),
			"╭" + "─".repeat(9) + " ↑ 3 more " + "─".repeat(9) + "╮",
		);
	});

	test("the placeholder truncates with an ellipsis and strips ANSI while measuring width", () => {
		class Base {
			text = "";
			constructor(_t: any, _th: any, _k: any, _o: any) {}
			getText() {
				return this.text;
			}
			render(width: number) {
				return ["", this.text.padEnd(width)];
			}
		}
		const render = (placeholder: string, width: number) => {
			const factory = createCalmEditorFactory({ Base, placeholder });
			return factory({}, {}, {}).render(width);
		};
		// truncated with an ellipsis (outer width 8 leaves 6 columns inside)
		assert.equal(render("abcdefghij", 8)[1], "│abcde…│");
		// plain length exactly equal to the inner width: not truncated
		assert.equal(render("abcdef", 8)[1], "│abcdef│");
		// shorter than the inner width: padded, no ellipsis
		assert.equal(render("abc", 8)[1], "│abc   │");
		// ANSI colour codes in the placeholder measure as zero width and are stripped
		assert.equal(render("\u001b[31mabcdefghij\u001b[0m", 8)[1], "│abcde…│");
	});

	test("typed content with ANSI is measured without the escapes, padded, and long lines kept whole", () => {
		class Base {
			text = "";
			constructor(_t: any, _th: any, _k: any, _o: any) {}
			getText() {
				return this.text;
			}
			render(width: number) {
				return [this.renderTopBorder(width), this.text.padEnd(width), this.renderBottomBorder(width)];
			}
			renderTopBorder(width: number) {
				return "─".repeat(width);
			}
			renderBottomBorder(width: number) {
				return "─".repeat(width);
			}
		}
		const editor = createCalmEditorFactory({ Base, placeholder: "X" })({}, { borderColor: (s: string) => s }, {});
		editor.text = "\u001b[32mhallo\u001b[0m";
		assert.equal(editor.render(30)[1], "│\u001b[32mhallo\u001b[0m" + " ".repeat(23) + "│");
		editor.text = "x".repeat(40);
		assert.equal(editor.render(30)[1], "│" + "x".repeat(40) + "│");
	});

	test("the editor passes paddingX 1, honors arrow/borders and takes outerWidth over the render width", () => {
		class Base {
			text = "";
			opts: any;
			constructor(_t: any, _th: any, _k: any, o: any) {
				this.opts = o;
			}
			getText() {
				return this.text;
			}
			render(width: number) {
				return [this.renderTopBorder(width), this.text.padEnd(width), this.renderBottomBorder(width)];
			}
			renderTopBorder(width: number) {
				return "─".repeat(width);
			}
			renderBottomBorder(width: number) {
				return "─".repeat(width);
			}
		}
		const editor = createCalmEditorFactory({ Base })({}, {}, {});
		assert.deepEqual(editor.opts, { paddingX: 1 });
		assert.equal(editor.renderTopBorder(10, 0), "╭" + "─".repeat(10) + "╮");
		assert.equal(editor.renderBottomBorder(10, 0), "╰" + "─".repeat(10) + "╯");
		assert.ok(editor.render(20)[0].startsWith("╭"));
		// once rendered, outerWidth (20) wins over width + 2 (12)
		assert.equal(editor.renderTopBorder(10, 0), "╭" + "─".repeat(18) + "╮");
		assert.equal(editor.renderBottomBorder(10, 0), "╰" + "─".repeat(18) + "╯");
		assert.equal(
			editor.renderBottomBorder(10, 3),
			"╰" + "─".repeat(4) + " ↓ 3 more " + "─".repeat(4) + "╯",
		);
		assert.ok(editor.renderTopBorder(10, 3).includes("↑ 3 more"));
	});

	test("a base without getText renders the placeholder; one without a matching bottom border wraps every line", () => {
		class NoGetText {
			constructor(_t: any, _th: any, _k: any, _o: any) {}
			render(_width: number) {
				return ["", "hi"];
			}
		}
		const noText = createCalmEditorFactory({ Base: NoGetText, placeholder: "p" })({}, {}, {});
		assert.deepEqual(noText.render(10), ["", "│p       │"]);

		class GhostBottom {
			text = "";
			constructor(_t: any, _th: any, _k: any, _o: any) {}
			getText() {
				return this.text;
			}
			render(_width: number) {
				return ["top", "a", "b"];
			}
		}
		const ghost = createCalmEditorFactory({ Base: GhostBottom, placeholder: "p" })({}, {}, {});
		assert.deepEqual(ghost.render(10), ["top", "│p       │", "│b       │"]);
	});
});

describe("shared calm state and event bus", () => {
	test("sessionStates reads the global pi.calm-view.states map", () => {
		assert.equal(CALM_STATES_KEY, Symbol.for("pi.calm-view.states"));
		const existing = (globalThis as any)[Symbol.for("pi.calm-view.states")];
		const injected = new Map<string, boolean>([["s", false]]);
		(globalThis as any)[Symbol.for("pi.calm-view.states")] = injected;
		try {
			assert.equal(sessionStates(), injected);
		} finally {
			if (existing === undefined) delete (globalThis as any)[Symbol.for("pi.calm-view.states")];
			else (globalThis as any)[Symbol.for("pi.calm-view.states")] = existing;
		}
	});

	test("/calm emits calm-view:changed so the footer re-renders", async () => {
		const fake = setup();
		const emitted: string[] = [];
		fake.pi.events.emit = (name: string) => emitted.push(name);
		const { ctx } = createFakeCtx();
		await fake.commands.get("calm").handler("off", ctx);
		await fake.commands.get("calm").handler("on", ctx);
		assert.deepEqual(emitted, ["calm-view:changed", "calm-view:changed"]);
	});

	test("calm-view tolerates a pi without an events bus", async () => {
		const fake = createFakePi({
			registerEntryRenderer() {},
			registerMessageRenderer() {},
			registerToolRenderer() {},
		});
		delete (fake.pi as any).events;
		assert.doesNotThrow(() => calmView(fake.pi));
		const { ctx } = createFakeCtx();
		await assert.doesNotReject(fake.commands.get("calm").handler("off", ctx));
	});
});
