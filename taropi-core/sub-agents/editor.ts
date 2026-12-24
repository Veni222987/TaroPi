import {
	CustomEditor,
	getSelectListTheme,
	type KeybindingsManager,
	type Theme,
	type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import {
	Key,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	type EditorTheme,
	type TUI,
} from "@earendil-works/pi-tui";

export interface SubAgentEditorHeader {
	name: string;
	status: string;
	statusColor: ThemeColor;
	elapsed: string;
}

export interface SubAgentEditorActions {
	submit(text: string): void;
	escape(): void;
	switchView(): void;
	jumpToLatest(): void;
	interrupt(): void;
	toggleTools(): void;
	toggleThinking(): void;
	changed?(): void;
}

export interface SubAgentEditorOptions {
	theme: Theme;
	keybindings: KeybindingsManager;
	paddingX?: number;
	autocompleteMaxVisible?: number;
	getHeader(): SubAgentEditorHeader;
	actions: SubAgentEditorActions;
}

type KeybindingMatcher = { matches(data: string, action: string): boolean };

// SubAgentEditor 复用主输入框的 CustomEditor，仅在上边框显示子会话标识和按键提示。
export class SubAgentEditor extends CustomEditor {
	private readonly headTheme: Theme;
	private readonly getHeaderFn: () => SubAgentEditorHeader;
	private readonly actions: SubAgentEditorActions;

	constructor(tui: TUI, options: SubAgentEditorOptions) {
		const editorTheme: EditorTheme = {
			borderColor: (text) => options.theme.fg("borderMuted", text),
			selectList: getSelectListTheme(),
		};
		super(tui, editorTheme, options.keybindings, {
			paddingX: options.paddingX,
			autocompleteMaxVisible: options.autocompleteMaxVisible,
			embedWorkingStatus: false,
		});
		this.headTheme = options.theme;
		this.getHeaderFn = options.getHeader;
		this.actions = options.actions;
		this.onSubmit = (text) => this.actions.submit(text);
		this.onChange = () => this.actions.changed?.();
		// 子会话不粘贴图片；保留终端自身的括号粘贴，Ctrl+V 不另作处理。
		this.onPasteImage = () => undefined;
	}

	setThinkingLevel(level: string): void {
		this.borderColor = this.headTheme.getThinkingBorderColor(level as Parameters<Theme["getThinkingBorderColor"]>[0]);
	}

	override handleInput(data: string): void {
		if (matchesKey(data, Key.escape)) {
			this.actions.escape();
			return;
		}
		if (matchesKey(data, Key.ctrl("r"))) {
			this.actions.switchView();
			return;
		}
		if (matchesKey(data, Key.ctrl("f"))) {
			this.actions.jumpToLatest();
			return;
		}
		if (matchesKey(data, Key.ctrl("c"))) {
			this.actions.interrupt();
			return;
		}
		const keybindings = this.keybindingsMatcher();
		if (keybindings?.matches(data, "app.tools.expand")) {
			this.actions.toggleTools();
			return;
		}
		if (keybindings?.matches(data, "app.thinking.toggle")) {
			this.actions.toggleThinking();
			return;
		}
		super.handleInput(data);
	}

	private keybindingsMatcher(): KeybindingMatcher | undefined {
		return (this as unknown as { keybindings?: KeybindingMatcher }).keybindings;
	}

	protected override renderTopBorder(width: number, hiddenLineCount: number): string {
		if (width <= 0) return super.renderTopBorder(width, hiddenLineCount);
		const header = this.getHeaderFn();
		const border = (text: string) => this.borderColor(text);
		const theme = this.headTheme;
		const suffixPlain = ` · ${header.status} · ${header.elapsed} `;
		const suffixWidth = visibleWidth(suffixPlain);
		const minTitleWidth = 3 + 1 + suffixWidth;
		if (width < minTitleWidth + 1) return super.renderTopBorder(width, hiddenLineCount);

		const overflowPlain = hiddenLineCount > 0 ? ` ↑ ${hiddenLineCount} more ` : "";
		const overflowWidth = visibleWidth(overflowPlain);
		const hintPlain = " Esc 返回 · Ctrl+R 切换 ";
		const hintWidth = visibleWidth(hintPlain) + 2;
		let showHint = width >= minTitleWidth + hintWidth + 1;
		let showOverflow = overflowWidth > 0 && width >= minTitleWidth + overflowWidth + 1;
		if (showHint && showOverflow && width < minTitleWidth + hintWidth + overflowWidth + 2) showHint = false;

		const rightWidth = showHint ? hintWidth : 0;
		const middleReserve = showOverflow ? overflowWidth + (showHint ? 2 : 1) : (showHint ? 1 : 0);
		const titleMax = Math.max(minTitleWidth, width - rightWidth - middleReserve);
		const nameBudget = Math.max(1, titleMax - 3 - suffixWidth);
		const shownName = truncateToWidth(header.name, nameBudget, "…");
		const title = border("── ")
			+ theme.fg("accent", shownName)
			+ theme.fg(header.statusColor, ` · ${header.status}`)
			+ theme.fg("dim", ` · ${header.elapsed} `);
		let consumed = 3 + visibleWidth(shownName) + suffixWidth;
		let line = title;
		if (showOverflow) {
			const target = Math.floor((width - overflowWidth) / 2);
			const maxStart = width - overflowWidth - (showHint ? rightWidth + 1 : 1);
			const start = Math.max(consumed + 1, Math.min(target, maxStart));
			const fill = start - consumed;
			if (fill >= 1) {
				line += border("─".repeat(fill)) + theme.fg("dim", overflowPlain);
				consumed = start + overflowWidth;
			} else {
				showOverflow = false;
			}
		}
		if (showHint) {
			const fill = width - consumed - rightWidth;
			if (fill >= 1) {
				line += border("─".repeat(fill)) + theme.fg("dim", hintPlain) + border("──");
				consumed = width;
			} else {
				showHint = false;
			}
		}
		if (!showHint) {
			const fill = width - consumed;
			if (fill > 0) line += border("─".repeat(fill));
		}
		return line;
	}
}
