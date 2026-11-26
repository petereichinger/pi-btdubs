import { getMarkdownTheme, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, Markdown, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export type AnswerView = {
	question: string;
	status: "running" | "done" | "cancelled" | "error";
	text: string;
	error?: string;
	detail?: string;
};

export function openAnswerOverlay(ctx: ExtensionContext, state: AnswerView, actions: {
	close(): void;
	cancel(): void;
	rerun(): void;
	error(error: unknown): void;
}) {
	let finish: (() => void) | undefined;
	let refresh: (() => void) | undefined;
	let unsubscribeInput: (() => void) | undefined;
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		unsubscribeInput?.();
		finish?.();
		actions.close();
	};

	void ctx.ui.custom<void>((tui, theme, _keys, done) => {
		finish = () => done(undefined);
		if (closed) finish();
		else {
			// A later permission dialog can take focus while the overlay is still visible.
			unsubscribeInput = ctx.ui.onTerminalInput((data) => {
				if (closed || isKeyRelease(data) || !matchesKey(data, "escape")) return;
				if (state.status === "running") actions.cancel();
				close();
				return { consume: true };
			});
		}
		refresh = () => tui.requestRender();
		const markdown = new Markdown("", 1, 0, getMarkdownTheme());
		const border = (text: string) => theme.fg("borderAccent", text);
		const background = (text: string) => {
			const ansi = theme.getBgAnsi("customMessageBg");
			// Markdown styling can reset the terminal background inside a row.
			return theme.bg("customMessageBg", text.replace(/\x1b\[(?:0|49)?m/g, (reset) => reset + ansi));
		};
		let fromBottom = 0;
		let maxOffset = 0;
		return {
			handleInput(data: string) {
				if (matchesKey(data, "return") || matchesKey(data, "space")) {
					close();
				} else if (state.status !== "running" && (matchesKey(data, "r") || matchesKey(data, "shift+r"))) {
					actions.rerun();
				} else if (matchesKey(data, "up") || matchesKey(data, "down")) {
					fromBottom = Math.max(0, Math.min(maxOffset, fromBottom + (matchesKey(data, "up") ? 1 : -1)));
					tui.requestRender();
				}
			},
			render(width: number) {
				const status = theme.fg(state.status === "error" ? "error" : "accent", ` /btw (${state.status}): ${state.question.replace(/\s+/g, " ")}`);
				if (width < 3 || tui.terminal.rows < 6) return [background(truncateToWidth(status, width))];
				const innerWidth = width - 2;
				const row = (line: string) => {
					const content = truncateToWidth(line, innerWidth);
					return background(border("\u2502") + content + " ".repeat(innerWidth - visibleWidth(content)) + border("\u2502"));
				};
				const bodyText = state.text || (state.status === "running" ? "Waiting for the model..." : "");
				markdown.setText([bodyText, state.error].filter(Boolean).join("\n\n"));
				const body = markdown.render(innerWidth);
				const height = Math.max(1, Math.floor(tui.terminal.rows * 0.6) - (state.detail ? 5 : 4));
				maxOffset = Math.max(0, body.length - height);
				fromBottom = Math.min(maxOffset, fromBottom);
				const end = body.length - fromBottom;
				const rule = "\u2500".repeat(innerWidth);
				return [
					background(border(`\u256d${rule}\u256e`)),
					row(status),
					...(state.detail ? [row(theme.fg("muted", ` ${state.detail}`))] : []),
					...body.slice(Math.max(0, end - height), end).map(row),
					row(theme.fg("muted", state.status === "running"
						? " Up/Down: scroll | Enter/Space: hide | Esc: cancel"
						: " R: rerun | Up/Down: scroll | Enter/Space: hide | Esc: close")),
					background(border(`\u2570${rule}\u256f`)),
				];
			},
			invalidate() { markdown.invalidate(); },
			dispose: close,
		};
	}, { overlay: true, overlayOptions: { anchor: "bottom-center", width: "100%" } }).catch((error: unknown) => {
		close();
		actions.error(error);
	});
	return { close, render: () => { if (!closed) refresh?.(); } };
}
