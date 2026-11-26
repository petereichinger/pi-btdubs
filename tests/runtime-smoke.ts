import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { Context } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import btdubs from "../index.ts";
import { ThreadStore } from "../thread-store.ts";

export default function (pi: ExtensionAPI) {
	pi.on("session_start", async () => {
		const root = mkdtempSync(join(tmpdir(), "btdubs-runtime-"));
		const previous = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = root;
		const source = SessionManager.inMemory(root);
		const sourceId = source.getSessionId();
		source.appendMessage({ role: "user", content: "Main-only fixture text", timestamp: 1 });
		const inherited = { api: "openai-responses", provider: "fixture", id: "inherited" };
		const requests: { model: string; messages: Context["messages"] }[] = [];
		const notifications: string[] = [];
		let component: { render(width: number): string[]; handleInput(data: string): void } | undefined;
		const ctx = {
			mode: "tui", model: inherited, sessionManager: source,
			modelRegistry: {
				find: (provider: string, id: string) => provider === inherited.provider ? { ...inherited, id } : undefined,
				streamSimple(model: typeof inherited, context: Context) {
					requests.push({ model: model.id, messages: structuredClone(context.messages) });
					const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
					return {
						async *[Symbol.asyncIterator]() {},
						async result() { return { role: "assistant", content: [{ type: "text", text: `Answer ${requests.length}` }], api: model.api, provider: model.provider, model: model.id, usage: { ...cost, totalTokens: 0, cost }, stopReason: "stop", timestamp: Date.now() }; },
					};
				},
			},
			ui: {
				notify(text: string) { notifications.push(text); },
				async confirm() { return true; },
				async select(_title: string, choices: string[]) { return choices.find((entry) => entry.includes("First question")); },
				onTerminalInput() { return () => {}; },
				async custom(factory: Function) {
					const terminal = { rows: 25 };
					const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, getBgAnsi: () => "" };
					return new Promise<void>((done) => {
						component = factory({ terminal, requestRender() {} }, theme, {}, () => { component = undefined; done(); });
					});
				},
			},
		} as unknown as ExtensionCommandContext;

		function launch() {
			const handlers = new Map<string, () => void>();
			const commands = new Map<string, { handler(input: string, context: ExtensionCommandContext): Promise<void> }>();
			btdubs({ on: handlers.set.bind(handlers), registerCommand: commands.set.bind(commands) } as unknown as ExtensionAPI);
			return {
				async run(name: string, input = "") { await commands.get(name)!.handler(input, ctx); await setImmediate(); },
				close() { handlers.get("session_shutdown")!(); },
			};
		}

		let extension = launch();
		try {
			await extension.run("btw", "First question");
			assert.equal(requests[0].model, "inherited");
			assert.equal(requests[0].messages.length, 1);
			assert.doesNotMatch(JSON.stringify(requests), /Main-only fixture/);
			extension.close();
			extension = launch();
			await extension.run("btw:show");
			assert.match(component!.render(80).join("\n"), /Answer 1/);
			component!.handleInput("\r");
			writeFileSync(join(root, "btdubs", "config.json"), '{"model":"fixture/global"}');
			await extension.run("btw", "Second question");
			assert.equal(requests[1].model, "global");
			assert.deepEqual(requests[1].messages.map(({ role }) => role), ["user"]);
			await extension.run("btw", "--model fixture/override Third question");
			assert.equal(requests[2].model, "override");
			assert.equal(requests[2].messages.length, 1);
			await extension.run("btw:threads");
			assert.equal(requests.length, 3);
			assert.match(component!.render(80).join("\n"), /Answer 1/);
			component!.handleInput("r");
			await setImmediate();
			assert.equal(requests[3].messages.at(-1)?.content, "First question");
			assert.deepEqual(requests[3].messages.map(({ role }) => role), ["user", "assistant", "user"]);
			const beforeClear = new ThreadStore(join(root, "btdubs"));
			try {
				const threads = beforeClear.inspect(sourceId).threads;
				assert.deepEqual(threads.map(({ exchanges }) => exchanges[0].question).sort(), ["First question", "Second question", "Third question"]);
				assert.equal(threads.find(({ exchanges }) => exchanges[0].question === "First question")?.exchanges.length, 2);
			} finally { beforeClear.close(); }
			assert.equal(notifications.length, 0);
			await extension.run("btw:clear");
			const store = new ThreadStore(join(root, "btdubs"));
			try { assert.deepEqual(store.inspect(sourceId).threads, []); } finally { store.close(); }
			assert.equal(source.getEntries().length, 1);
			process.stdout.write("btdubs runtime smoke passed\n");
		} finally {
			extension.close();
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
			rmSync(root, { recursive: true, force: true });
		}
	});
}
