/**
 * calm-editor: a rounded, chat-app input box wrapping pi's own editor.
 *
 * The wrapping class extends pi's CustomEditor (same pattern as
 * examples/extensions/rainbow-editor.ts and border-status-editor.ts), so all
 * editing behaviour stays pi's: typing, Enter/Shift+Enter, history, paste,
 * cursor, slash commands and Esc. Only the chrome is drawn here: a muted
 * rounded box over the full width, with a Dutch placeholder while empty.
 *
 * Radar basis: #29 Harness quality evaluation — the calm chat view is measured
 * against the reference screenshot (rounded input box, placeholder, quiet
 * header), instead of leaving pi's Working/Thinking chrome in the transcript.
 */
export const CALM_PLACEHOLDER = "Schrijf een bericht…";

// Loaded dynamically so the extension-test stubs (which register a resolve hook
// first) win over the bare specifier.
const piCodingAgent: any = await import("@earendil-works/pi-coding-agent");

const ANSI = /\u001b\[[0-9;]*m/g;

function visibleWidth(text: string): number {
	return [...text.replace(ANSI, "")].length;
}

function truncateToWidth(text: string, width: number, ellipsis: string): string {
	const plain = text.replace(ANSI, "");
	if ([...plain].length <= width) return text;
	const keep = Math.max(0, width - [...ellipsis].length);
	return [...plain].slice(0, keep).join("") + ellipsis;
}

/** Minimal editor used when the running pi exports no CustomEditor (e.g. the test stubs). */
class FallbackEditor {
	text = "";
	constructor(_tui: any, _theme: any, _keybindings: any, _options: any) {}
	getText(): string {
		return this.text;
	}
	render(_width: number): string[] {
		return ["", this.text];
	}
}

/** pi's CustomEditor, read as a namespace so a stub without it still loads. */
export function customEditorBase(ns: any = piCodingAgent): any {
	return (ns as any).CustomEditor ?? FallbackEditor;
}

/** One rounded horizontal border spanning `width` columns. */
export function roundedBorder(
	width: number,
	left: string,
	right: string,
	hiddenLineCount = 0,
	arrow = "",
): string {
	const inner = Math.max(0, width - 2);
	if (hiddenLineCount > 0 && arrow && inner > 14) {
		const label = ` ${arrow} ${hiddenLineCount} more `;
		const rest = Math.max(0, inner - visibleWidth(label));
		const lead = Math.floor(rest / 2);
		return left + "─".repeat(lead) + label + "─".repeat(rest - lead) + right;
	}
	return left + "─".repeat(inner) + right;
}

function padToWidth(text: string, width: number): string {
	const gap = width - visibleWidth(text);
	return text + " ".repeat(Math.max(0, gap));
}

interface CalmEditorOptions {
	/** The editor class to extend (pi's CustomEditor in production). */
	Base: any;
	placeholder?: string;
	/** Styles the placeholder, e.g. ctx.ui.theme.fg("muted", …). */
	muted?: (text: string) => string;
}

/**
 * Build the `setEditorComponent` factory for calm view. The factory creates a
 * CustomEditor subclass that renders its content inside a rounded box and
 * shows the placeholder while the editor is empty.
 */
export function createCalmEditorFactory(options: CalmEditorOptions) {
	const Base = options.Base;
	const placeholder = options.placeholder ?? CALM_PLACEHOLDER;
	const muted = options.muted ?? ((text: string) => text);
	return (tui: any, theme: any, keybindings: any): any => {
		const borderOf = (self: any): ((text: string) => string) =>
			self.borderColor ?? theme?.borderColor ?? ((text: string) => text);

		class CalmEditor extends Base {
			outerWidth = 0;
			// 0 is not a rendered line (lines are strings): indexOf(0, 1) is -1 until renderBottomBorder runs
			lastBottom: any = 0;

			constructor() {
				super(tui, theme, keybindings, { paddingX: 1 });
			}

			renderTopBorder(width: number, hiddenLineCount: number): string {
				const outer = this.outerWidth || width + 2;
				return (this.borderColor ?? theme?.borderColor ?? ((s: string) => s))(
					roundedBorder(outer, "╭", "╮", hiddenLineCount, "↑"),
				);
			}

			renderBottomBorder(width: number, hiddenLineCount: number): string {
				const outer = this.outerWidth || width + 2;
				const line = (this.borderColor ?? theme?.borderColor ?? ((s: string) => s))(
					roundedBorder(outer, "╰", "╯", hiddenLineCount, "↓"),
				);
				this.lastBottom = line;
				return line;
			}

			render(width: number): string[] {
				this.outerWidth = width;
				this.lastBottom = 0;
				if (width < 4) return super.render(width);

				const innerWidth = width - 2;
				const raw: string[] = super.render(innerWidth);
				const bottomIndex = raw.indexOf(this.lastBottom, 1);
				const contentEnd = bottomIndex === -1 ? raw.length : bottomIndex;
				const border = borderOf(this);
				const empty = (this.getText?.() ?? "") === "";
				const out = [...raw];

				for (let i = 1; i < contentEnd; i++) {
					let content: string;
					if (empty && i === 1) {
						const text = truncateToWidth(placeholder, innerWidth, "…");
						const gap = Math.max(0, innerWidth - visibleWidth(text));
						content = muted(text) + " ".repeat(gap);
					} else {
						content = padToWidth(raw[i], innerWidth);
					}
					out[i] = border("│") + content + border("│");
				}
				return out;
			}
		}

		return new CalmEditor();
	};
}

/** calm-editor is imported by calm-view; pi also scans top-level files in agent/extensions/ as extensions, so give it a no-op default factory. */
export default function calmEditorHelper(): void {}
