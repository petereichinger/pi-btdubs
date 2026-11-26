import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { openAnswerOverlay } from "../answer-overlay.ts";

export default function (pi: ExtensionAPI) {
	pi.registerCommand("btw:escape-smoke", {
		description: "Check Escape order with a permission dialog under the answer overlay",
		async handler(_args, ctx) {
			if (ctx.mode !== "tui") return;
			let cancelled = false;
			let closed = false;
			const permission = ctx.ui.select("Fixture permission prompt", ["Allow", "Deny"], { blockedKind: "permission" });
			const overlay = openAnswerOverlay(ctx, { question: "Fixture side question", status: "running", text: "Fixture answer" }, {
				close() { closed = true; },
				cancel() { cancelled = true; },
				rerun() {},
				error(error) { ctx.ui.notify(String(error), "error"); },
			});
			const choice = await permission;
			ctx.ui.notify(cancelled && closed && choice === undefined ? "Escape order passed" : "Escape order failed", "info");
			overlay.close();
		},
	});
}
