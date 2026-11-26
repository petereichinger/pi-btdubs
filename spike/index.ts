import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openAnswerOverlay, type AnswerView } from "../answer-overlay.ts";
import { Type } from "typebox";
import { snapshotQuerySession } from "../query-session.ts";
import { generateSideAnswer } from "../side-answer.ts";

type Run = AnswerView & { controller: AbortController };

export default function (pi: ExtensionAPI) {
	let latest: Run | undefined;
	let view: ReturnType<typeof openAnswerOverlay> | undefined;

	function reset() {
		latest?.controller.abort();
		latest = undefined;
		view?.close();
	}

	pi.on("session_shutdown", reset);
	pi.on("session_tree", reset);

	function show(run: Run, ctx: ExtensionContext) {
		if (view) return;
		const opened = openAnswerOverlay(ctx, run, {
			close() { if (view === opened) view = undefined; },
			cancel() {
				run.status = "cancelled";
				run.text = "";
				run.controller.abort();
			},
			rerun() { if (latest === run) start(run.question, ctx); },
			error(error) { if (latest === run) ctx.ui.notify(`Side overlay failed: ${String(error)}`, "error"); },
		});
		view = opened;
	}

	async function answer(run: Run, ctx: ExtensionContext, model: NonNullable<ExtensionContext["model"]>, query: ReturnType<typeof snapshotQuerySession>) {
		try {
			const { text } = await generateSideAnswer({
				stream: ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry),
				model,
				question: run.question,
				query,
				signal: run.controller.signal,
				sessionId: randomUUID(),
				onText(text) {
					if (latest !== run || run.controller.signal.aborted) return;
					run.text = text;
					view?.render();
				},
			});
			if (latest !== run || run.controller.signal.aborted) return;
			run.text = text;
			run.status = "done";
			view?.render();
		} catch (error) {
			if (latest !== run || run.controller.signal.aborted) return;
			run.status = "error";
			run.error = error instanceof Error ? error.message : String(error);
			if (view) view.render();
			else ctx.ui.notify(run.error, "error");
		}
	}

	function start(question: string, ctx: ExtensionContext) {
		if (latest?.status === "running") return ctx.ui.notify("A side answer is already running. Use /btw-spike:show.", "warning");
		const model = ctx.model;
		if (!model) return ctx.ui.notify("Select a model before asking a side question.", "error");
		const source = ctx.sessionManager;
		const projection = source.buildSessionProjection();
		const query = snapshotQuerySession(projection.entries);
		const toolResults = projection.messages.filter((message) => message.role === "toolResult").length;
		const run: Run = {
			question,
			detail: `Leaf: ${source.getLeafId() ?? "(none)"} | Visible tool results: ${toolResults}`,
			controller: new AbortController(),
			status: "running",
			text: "",
		};
		view?.close();
		latest = run;
		show(run, ctx);
		void answer(run, ctx, model, query);
	}

	pi.registerCommand("btw-spike", {
		description: "Start an independent side request for the btdubs integration spike",
		async handler(args, ctx) {
			if (ctx.mode !== "tui") return;
			const question = args.trim();
			if (!question) return ctx.ui.notify("Usage: /btw-spike <question>", "warning");
			start(question, ctx);
		},
	});

	pi.registerCommand("btw-spike:show", {
		description: "Reopen the spike overlay",
		async handler(_args, ctx) {
			if (ctx.mode !== "tui") return;
			if (!latest) return ctx.ui.notify("No side answer. Use /btw-spike <question>.", "info");
			show(latest, ctx);
		},
	});

	pi.registerTool({
		name: "btdubs_spike_gate",
		label: "Btdubs spike gate",
		description: "Wait ten seconds, then ask for permission to continue. Test fixture only; it performs no external action.",
		parameters: Type.Object({}),
		async execute(_id, _params, signal, _onUpdate, ctx) {
			await delay(10_000, undefined, { signal });
			const confirmed = ctx.mode === "tui" && await ctx.ui.confirm("Btdubs spike", "Allow the main turn to continue?");
			return { content: [{ type: "text" as const, text: confirmed ? "Spike approved." : "Spike declined." }], details: {} };
		},
	});
}
