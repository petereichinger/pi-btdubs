import { setImmediate } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { openAnswerOverlay } from "../answer-overlay.ts";

export default function (pi: ExtensionAPI) {
	pi.registerCommand("btw:escape-smoke", {
		description: "Check Escape order with a permission dialog (pass overlay-first to open it last)",
		async handler(args, ctx) {
			if (ctx.mode !== "tui") return;
			let cancelled = false;
			let closed = false;
			const showPermission = () => ctx.ui.select("Fixture permission prompt", ["Allow", "Deny"], { blockedKind: "permission" });
			const permissionFirst = args.trim() !== "overlay-first";
			const permission = permissionFirst ? showPermission() : undefined;
			const overlay = openAnswerOverlay(ctx, { question: "Fixture side question", status: "running", text: "Fixture answer" }, {
				close() { closed = true; },
				cancel() { cancelled = true; },
				rerun() {},
				error(error) { ctx.ui.notify(String(error), "error"); },
			});
			if (!permissionFirst) await setImmediate();
			const choice = await (permission ?? showPermission());
			ctx.ui.notify(cancelled && closed && choice === undefined ? "Escape order passed" : "Escape order failed", "info");
			overlay.close();
		},
	});
}
