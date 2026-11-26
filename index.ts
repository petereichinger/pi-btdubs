import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Context } from "@earendil-works/pi-ai";
import { openAnswerOverlay, type AnswerView } from "./answer-overlay.ts";
import { snapshotQuerySession } from "./query-session.ts";
import { generateSideAnswer } from "./side-answer.ts";
import { ThreadStore, type Exchange } from "./thread-store.ts";

type Model = NonNullable<ExtensionContext["model"]>;
type Display = AnswerView & { threadId: string | null; modelOverride?: string };
type Run = Display & { controller: AbortController; sourceId: string; clearVersion: number };
const storageRoot = () => join(getAgentDir(), "btdubs");
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

function parseQuestion(input: string) {
	const args = input.trim();
	if (/^--(?:\s|$)/.test(args)) return { question: args.slice(2).trim() };
	if (!/^--model(?:\s|$)/.test(args)) return { question: args };
	const [, modelOverride = "", question = ""] = /^--model\s+(\S+)(?:\s+([\s\S]*))?$/.exec(args) ?? [];
	return { question: question.trim(), modelOverride };
}

function resolveModel(ctx: ExtensionContext, override?: string): Model {
	let configured = override;
	if (configured === undefined) {
		let raw: string | undefined;
		try {
			raw = readFileSync(join(storageRoot(), "config.json"), "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		if (raw !== undefined) {
			try {
				const config: unknown = JSON.parse(raw);
				if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("Expected a JSON object.");
				if ("model" in config) {
					if (typeof config.model !== "string") throw new Error("The model setting must be a string.");
					configured = config.model;
				}
			} catch (error) {
				throw new Error(`Invalid btdubs/config.json: ${errorText(error)}`);
			}
		}
	}
	if (configured === undefined) {
		if (!ctx.model) throw new Error("Select a model before asking a side question.");
		return ctx.model;
	}
	const slash = configured.indexOf("/");
	if (slash < 1 || slash === configured.length - 1) throw new Error("Expected a model in provider/model-id format.");
	const model = ctx.modelRegistry.find(configured.slice(0, slash), configured.slice(slash + 1));
	if (!model) throw new Error(`Unknown model: ${configured}`);
	return model;
}

function exchangeMessages(exchanges: Exchange[], model: Model): Context["messages"] {
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	return exchanges.flatMap(({ question, answer, timestamp }): Context["messages"] => [
		{ role: "user", content: question, timestamp },
		{
			role: "assistant", content: [{ type: "text", text: answer }], timestamp,
			api: model.api, provider: model.provider, model: model.id, stopReason: "stop",
			usage: { ...cost, totalTokens: 0, cost },
		},
	]);
}

function visible(exchanges: Exchange[], source: ExtensionContext["sessionManager"]) {
	const branch = new Set(source.getBranch().map(({ id }) => id));
	return exchanges.filter(({ sourceEntryId }) => sourceEntryId === null || branch.has(sourceEntryId));
}

export default function (pi: ExtensionAPI) {
	let store: ThreadStore | undefined;
	let latest: Run | undefined;
	let overlay: ReturnType<typeof openAnswerOverlay> | undefined;
	let disposed = false;

	function storage() {
		if (disposed) throw new Error("The main session has closed.");
		return store ??= new ThreadStore(storageRoot());
	}

	function reset() {
		latest?.controller.abort();
		latest = undefined;
		overlay?.close();
	}

	pi.on("session_tree", reset);
	pi.on("session_shutdown", () => {
		disposed = true;
		reset();
		store?.close();
		store = undefined;
	});

	function show(state: Display, ctx: ExtensionContext) {
		overlay?.close();
		const view = openAnswerOverlay(ctx, state, {
			close() { if (overlay === view) overlay = undefined; },
			cancel() {
				if (latest !== state) return;
				latest.status = "cancelled";
				latest.text = "";
				latest.controller.abort();
			},
			rerun() { start(ctx, state.question, state.modelOverride, state.threadId); },
			error(error) { if (!disposed) ctx.ui.notify(`Side overlay failed: ${errorText(error)}`, "error"); },
		});
		overlay = view;
	}

	function start(ctx: ExtensionContext, question: string, modelOverride?: string, threadId: string | null = null) {
		if (latest?.status === "running") return ctx.ui.notify("A side answer is already running. Use /btw:show.", "warning");
		try {
			const model = resolveModel(ctx, modelOverride);
			const source = ctx.sessionManager;
			const sourceId = source.getSessionId();
			const sourceEntryId = source.getLeafId();
			const database = storage();
			const { clearVersion, selectionVersion, threads } = database.inspect(sourceId);
			const thread = threads.find(({ id }) => id === threadId);
			if (threadId !== null && !thread) throw new Error("That side thread no longer exists.");
			const history = exchangeMessages(visible(thread?.exchanges ?? [], source), model);
			const query = snapshotQuerySession(source.buildSessionProjection().entries);
			const cwd = source.getCwd();
			const run: Run = { question, threadId, modelOverride, sourceId, clearVersion, status: "running", text: "", controller: new AbortController() };
			latest = run;
			show(run, ctx);
			void (async () => {
				const signal = run.controller.signal;
				try {
					const { text, response } = await generateSideAnswer({
						stream: ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry), model, question, history, query, signal, sessionId: randomUUID(),
						onText(text) {
							if (latest !== run || signal.aborted) return;
							run.text = text;
							overlay?.render();
						},
					});
					if (latest !== run || signal.aborted) return;
					run.text = text;
					try {
						const saved = database.save({ sourceId, cwd, threadId, clearVersion, selectionVersion, response, exchange: { question, answer: text, sourceEntryId, timestamp: Date.now(), modelOverride } });
						run.threadId = saved.threadId;
					} catch (error) {
						run.text = "";
						throw new Error(`Answer not saved: ${errorText(error)}`);
					}
					run.status = "done";
					overlay?.render();
				} catch (error) {
					if (latest !== run || signal.aborted) return;
					run.status = "error";
					run.error = errorText(error);
					if (overlay) overlay.render();
					else ctx.ui.notify(run.error, "error");
				}
			})();
		} catch (error) {
			ctx.ui.notify(errorText(error), "error");
		}
	}

	pi.registerCommand("btw", {
		description: "Ask a side question in a new thread",
		async handler(args, ctx) {
			if (ctx.mode !== "tui") return;
			const { question, modelOverride } = parseQuestion(args);
			if (!question) return ctx.ui.notify("Usage: /btw [--model <provider/model-id>] <question>", "warning");
			start(ctx, question, modelOverride);
		},
	});

	pi.registerCommand("btw:show", {
		description: "Reopen the current answer or the latest exchange in the selected side thread",
		async handler(_args, ctx) {
			if (ctx.mode !== "tui" || overlay) return;
			if (latest?.status === "running") return show(latest, ctx);
			try {
				const source = ctx.sessionManager;
				const state = storage().inspect(source.getSessionId());
				if (latest?.sourceId === source.getSessionId() && latest.status !== "done" &&
					(latest.clearVersion === state.clearVersion || (latest.status === "error" && !latest.text))) return show(latest, ctx);
				const thread = state.threads.find(({ id }) => id === state.activeId);
				const exchange = visible(thread?.exchanges ?? [], source).at(-1);
				if (!thread || !exchange) return ctx.ui.notify("No side exchange on this branch. Ask with /btw <question>.", "info");
				show({ status: "done", question: exchange.question, text: exchange.answer, threadId: thread.id, modelOverride: exchange.modelOverride }, ctx);
			} catch (error) {
				ctx.ui.notify(errorText(error), "error");
			}
		},
	});

	pi.registerCommand("btw:threads", {
		description: "Select a saved side thread for this main session",
		async handler(_args, ctx) {
			if (ctx.mode !== "tui") return;
			if (latest?.status === "running") return ctx.ui.notify("Finish or cancel the side answer first.", "warning");
			try {
				const sourceId = ctx.sessionManager.getSessionId();
				const database = storage();
				const { threads, activeId } = database.inspect(sourceId);
				if (!threads.length) return ctx.ui.notify("No saved side threads for this session.", "info");
				const choices = threads.map(({ id, exchanges }) => {
					const title = (exchanges[0]?.question ?? "Side thread").replace(/\s+/g, " ").slice(0, 60);
					const activity = exchanges.at(-1)?.timestamp;
					return `${id === activeId ? "* " : "  "}${title} | ${activity === undefined ? "" : new Date(activity).toLocaleString()} | ${id}`;
				});
				const choice = await ctx.ui.select("Side threads (* selected)", choices);
				if (!choice || disposed || ctx.sessionManager.getSessionId() !== sourceId) return;
				if (latest?.status === "running") return ctx.ui.notify("Finish or cancel the side answer first.", "warning");
				const thread = threads[choices.indexOf(choice)];
				if (!thread) return;
				database.select(sourceId, thread.id);
				reset();
				const selected = database.inspect(sourceId).threads.find(({ id }) => id === thread.id);
				const exchange = visible(selected?.exchanges ?? [], ctx.sessionManager).at(-1);
				if (exchange) show({ status: "done", question: exchange.question, text: exchange.answer, threadId: thread.id, modelOverride: exchange.modelOverride }, ctx);
				else ctx.ui.notify("Selected thread has no exchanges on this branch.", "info");
			} catch (error) {
				ctx.ui.notify(errorText(error), "error");
			}
		},
	});

	pi.registerCommand("btw:clear", {
		description: "Delete all side threads for this main session",
		async handler(_args, ctx) {
			if (ctx.mode !== "tui") return;
			const sourceId = ctx.sessionManager.getSessionId();
			try {
				if (!await ctx.ui.confirm("Clear side threads?", "Delete every side thread for this main session and discard pending answers?")) return;
				if (disposed || ctx.sessionManager.getSessionId() !== sourceId) return;
				reset();
				storage().clear(sourceId);
				ctx.ui.notify("Side threads cleared.", "info");
			} catch (error) {
				ctx.ui.notify(errorText(error), "error");
			}
		},
	});
}
