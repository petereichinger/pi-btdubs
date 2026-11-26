import assert from "node:assert/strict";
import * as fs from "node:fs";
import mutableFs from "node:fs";
import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";

// Run with Node >= 24 and Pi installed locally, or set BTDUBS_PI_PACKAGE.
const piPackage = process.env.BTDUBS_PI_PACKAGE;
if (piPackage) {
	registerHooks({
		resolve(specifier, context, nextResolve) {
			if (specifier === "@earendil-works/pi-coding-agent") return { url: pathToFileURL(join(piPackage, "dist/index.js")).href, shortCircuit: true };
			return nextResolve(specifier, context);
		},
	});
}

const worker = process.env.BTDUBS_STORE_WORKER ? JSON.parse(process.env.BTDUBS_STORE_WORKER) : null;
if (worker) {
	const crash = () => {
		process.send({ crashReady: true });
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
	};
	const rename = mutableFs.renameSync;
	mutableFs.renameSync = (...args) => {
		if (worker.fault === "rename-fails") throw new Error("injected atomic replacement failure");
		if (worker.fault === "exit-before-rename") crash();
		if (worker.holdAtRename) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, worker.holdAtRename);
		rename(...args);
		if (worker.fault === "exit-after-rename") crash();
	};
	const unlink = mutableFs.unlinkSync;
	mutableFs.unlinkSync = (...args) => {
		if (worker.fault === "exit-before-unlink") crash();
		if (worker.fault === "unlink-fails") throw new Error("injected cleanup failure");
		return unlink(...args);
	};
	syncBuiltinESMExports();
}
const { ThreadStore } = await import("../thread-store.ts");
const { SessionManager } = await import("@earendil-works/pi-coding-agent");

const exchange = (number, overrides = {}) => ({ question: `Question ${number}`, answer: `Answer ${number}`, sourceEntryId: `leaf-${number}`, timestamp: number, ...overrides });
const response = () => ({
	role: "assistant", content: [{ type: "thinking", thinking: "private reasoning" }, { type: "text", text: "provider text" }],
	api: "openai-responses", provider: "openai", model: "offline-fixture", stopReason: "stop", timestamp: 1,
	usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});
function input(state, number, threadId = null, sourceId = "source") {
	return { sourceId, cwd: process.cwd(), threadId, clearVersion: state.clearVersion, selectionVersion: state.selectionVersion, exchange: exchange(number), response: response() };
}
const key = (sourceId = "source") => createHash("sha256").update(sourceId).digest("hex");
const directory = (root, sourceId = "source") => join(root, "sessions", key(sourceId));
const transcript = (root, id, sourceId = "source") => join(directory(root, sourceId), `btdubs-${id}.jsonl`);
function fixture(t) {
	const root = fs.mkdtempSync(join(tmpdir(), "btdubs-store-"));
	const store = new ThreadStore(root);
	t.after(() => { store.close(); fs.rmSync(root, { force: true, recursive: true }); });
	return { root, store };
}

if (worker) {
	process.send({ ready: true });
	await new Promise((resolve) => process.once("message", resolve));
	let store;
	try {
		store = new ThreadStore(worker.root);
		const result = store[worker.operation](...(worker.args ?? []));
		process.send({ result: result ?? null });
	} catch (error) {
		process.send({ error: error.message });
	} finally {
		store?.close();
		process.disconnect();
	}
} else {
	function child(options) {
		const processChild = fork(fileURLToPath(import.meta.url), [], {
			env: { ...process.env, BTDUBS_STORE_WORKER: JSON.stringify(options) },
			execArgv: [], stdio: ["ignore", "pipe", "pipe", "ipc"],
		});
		let output = "";
		processChild.stdout.on("data", (value) => { output += value; });
		processChild.stderr.on("data", (value) => { output += value; });
		let message;
		const ready = new Promise((resolve, reject) => {
			processChild.on("message", (value) => {
				if (value.ready) resolve();
				else if (value.crashReady) processChild.kill("SIGKILL");
				else message = value;
			});
			processChild.on("error", reject);
			processChild.on("exit", (code) => { if (code) reject(new Error(`Worker exited ${code}: ${output}`)); });
		});
		const done = new Promise((resolve, reject) => {
			processChild.on("error", reject);
			processChild.on("exit", (code, signal) => {
				if (code !== 0 && signal !== "SIGKILL") reject(new Error(`Worker exited ${code}: ${output}`));
				else resolve({ code, ...(signal ? { signal } : {}), ...message });
			});
		});
		return { ready, done, start: () => processChild.send("go") };
	}
	async function run(options) {
		const worker = child(options);
		await worker.ready;
		worker.start();
		return worker.done;
	}

	test("native Pi transcript round-trips complete exchanges and source metadata", (t) => {
		const { root, store } = fixture(t);
		const initial = store.inspect("source");
		assert.deepEqual(initial, { clearVersion: 0, selectionVersion: 0, activeId: null, threads: [] });
		assert.deepEqual(fs.readdirSync(directory(root)), []);
		const request = input(initial, 1);
		request.exchange = exchange(1, { sourceEntryId: null, modelOverride: "provider/model" });
		const saved = store.save(request);
		assert.equal(saved.selected, true);
		const second = input(store.inspect("source"), 2, saved.threadId);
		assert.deepEqual(store.save(second), saved);
		const state = store.inspect("source");
		assert.equal(state.selectionVersion, 1);
		assert.deepEqual(state.threads, [{ id: saved.threadId, exchanges: [request.exchange, second.exchange] }]);
		const native = SessionManager.open(transcript(root, saved.threadId));
		assert.equal(native.getSessionId(), saved.threadId);
		assert.deepEqual(native.buildSessionContext().messages.map((message) => message.role), ["user", "assistant", "user", "assistant"]);
		assert.deepEqual(native.getEntries().filter((entry) => entry.type === "custom").map(({ data }) => data), [
			{ sourceSessionId: "source", sourceEntryId: null, modelOverride: "provider/model" },
			{ sourceSessionId: "source", sourceEntryId: "leaf-2" },
		]);
		assert.doesNotMatch(fs.readFileSync(transcript(root, saved.threadId), "utf8"), /private reasoning|provider text|toolResult|toolCall/);
		const reopened = new ThreadStore(root);
		try { assert.deepEqual(reopened.inspect("source"), state); } finally { reopened.close(); }
		if (process.platform !== "win32") {
			assert.equal(fs.statSync(root).mode & 0o777, 0o700);
			assert.equal(fs.statSync(transcript(root, saved.threadId)).mode & 0o777, 0o600);
			assert.equal(fs.statSync(join(root, "index.sqlite3")).mode & 0o777, 0o600);
		}
	});

	test("failed first answers never publish or change selection; close is final and idempotent", (t) => {
		const { root, store } = fixture(t);
		const before = store.inspect("source");
		for (const stopReason of ["error", "aborted", "toolUse", "length"]) {
			const request = input(before, 1);
			request.response.stopReason = stopReason;
			assert.throws(() => store.save(request), /complete, successful/);
		}
		assert.deepEqual(store.inspect("source"), before);
		assert.deepEqual(fs.readdirSync(directory(root)), []);
		store.close(); store.close();
		assert.throws(() => store.inspect("source"), /closed/);
	});

	test("selection CAS survives ABA and existing saves never select their target", (t) => {
		const { store } = fixture(t);
		const first = store.save(input(store.inspect("source"), 1));
		const pending = input(store.inspect("source"), 2);
		const second = store.save(input(store.inspect("source"), 3));
		store.select("source", first.threadId);
		const state = store.inspect("source");
		assert.equal(state.selectionVersion, 3);
		const late = store.save(pending);
		assert.equal(late.selected, false);
		assert.equal(store.inspect("source").activeId, first.threadId);
		const appended = store.save(input(store.inspect("source"), 4, second.threadId));
		assert.equal(appended.selected, false);
		assert.equal(store.inspect("source").activeId, first.threadId);
		assert.equal(store.inspect("source").selectionVersion, state.selectionVersion);
		store.select("source", first.threadId);
		assert.equal(store.inspect("source").selectionVersion, 4);
		assert.throws(() => store.select("other-source", first.threadId), /no longer exists/);
		assert.deepEqual(store.inspect("other-source").threads, []);
	});

	test("persistent clear invalidates old existing and new saves, including empty clears", (t) => {
		const { root, store } = fixture(t);
		const saved = store.save(input(store.inspect("source"), 1));
		const staleNew = input(store.inspect("source"), 2);
		const staleExisting = input(store.inspect("source"), 3, saved.threadId);
		const other = store.save(input(store.inspect("other-source"), 4, null, "other-source"));
		store.clear("source");
		assert.deepEqual(store.inspect("source"), { activeId: null, threads: [], clearVersion: 1, selectionVersion: 2 });
		assert.deepEqual(fs.readdirSync(directory(root)), []);
		assert.equal(store.inspect("other-source").activeId, other.threadId);
		store.clear("source");
		const reopened = new ThreadStore(root);
		try {
			assert.equal(reopened.inspect("source").clearVersion, 2);
			for (const stale of [staleNew, staleExisting]) assert.throws(() => reopened.save(stale), /cleared.*not saved/);
		} finally { reopened.close(); }
	});

	test("lost targets and indexed missing or mismatched transcripts are errors, never recreated", (t) => {
		const { root, store } = fixture(t);
		const saved = store.save(input(store.inspect("source"), 1));
		const path = transcript(root, saved.threadId);
		const original = fs.readFileSync(path, "utf8");
		fs.unlinkSync(path);
		assert.throws(() => store.inspect("source"), /Cannot read indexed.*ENOENT/);
		assert.throws(() => store.save(input({ clearVersion: 0, selectionVersion: 1 }, 2, saved.threadId)), /Cannot read indexed/);
		assert.equal(fs.existsSync(path), false);
		const wrong = original.replace(saved.threadId, randomUUID());
		fs.writeFileSync(path, wrong);
		assert.throws(() => store.inspect("source"), /mismatched native session header/);
		assert.equal(fs.readFileSync(path, "utf8"), wrong);
		fs.writeFileSync(path, original.replace('"sourceSessionId":"source"', '"sourceSessionId":"other"'));
		assert.throws(() => store.inspect("source"), /mismatched source metadata/);
		fs.writeFileSync(path, original + "not-json\n");
		assert.throws(() => store.inspect("source"), /Cannot read indexed/);
		assert.throws(() => store.save(input({ clearVersion: 0, selectionVersion: 1 }, 3, randomUUID())), /no longer exists.*not saved/);
	});

	test("cleanup removes only owned orphan files for the opened source", (t) => {
		const { root, store } = fixture(t);
		store.inspect("source"); store.inspect("other");
		const abandoned = `btdubs-${randomUUID()}.jsonl`;
		const staged = `.btdubs-${randomUUID()}.tmp`;
		for (const name of [abandoned, staged, "keep.jsonl", ".keep.tmp"]) fs.writeFileSync(join(directory(root), name), "unindexed");
		fs.writeFileSync(join(directory(root, "other"), abandoned), "other source");
		store.inspect("source");
		assert.deepEqual(fs.readdirSync(directory(root)).sort(), [".keep.tmp", "keep.jsonl"]);
		assert.equal(fs.existsSync(join(directory(root, "other"), abandoned)), true);
	});

	test("failed atomic replacement leaves the old transcript and selection intact", async (t) => {
		const { root, store } = fixture(t);
		const saved = store.save(input(store.inspect("source"), 1));
		const before = store.inspect("source");
		const bytes = fs.readFileSync(transcript(root, saved.threadId));
		const result = await run({ root, operation: "save", args: [input(before, 2, saved.threadId)], fault: "rename-fails" });
		assert.match(result.error, /not saved.*atomic replacement failure/);
		assert.deepEqual(fs.readFileSync(transcript(root, saved.threadId)), bytes);
		assert.deepEqual(store.inspect("source"), before);
		assert.deepEqual(fs.readdirSync(directory(root)), [`btdubs-${saved.threadId}.jsonl`]);
	});

	test("two processes reload under the writer guard and preserve both appends", async (t) => {
		const { root, store } = fixture(t);
		const saved = store.save(input(store.inspect("source"), 1));
		const snapshot = store.inspect("source");
		const workers = [2, 3].map((number) => child({ root, operation: "save", args: [input(snapshot, number, saved.threadId)], holdAtRename: 150 }));
		await Promise.all(workers.map(({ ready }) => ready));
		workers.forEach(({ start }) => start());
		const results = await Promise.all(workers.map(({ done }) => done));
		results.forEach((result) => assert.deepEqual(result, { code: 0, result: saved }));
		assert.deepEqual(store.inspect("source").threads[0].exchanges.map(({ question }) => question).sort(), ["Question 1", "Question 2", "Question 3"]);
		assert.equal(store.inspect("source").selectionVersion, snapshot.selectionVersion);
	});

	test("simultaneous first answers publish both threads but only one selects", async (t) => {
		const { root, store } = fixture(t);
		const snapshot = store.inspect("source");
		const workers = [1, 2].map((number) => child({ root, operation: "save", args: [input(snapshot, number)], holdAtRename: 150 }));
		await Promise.all(workers.map(({ ready }) => ready));
		workers.forEach(({ start }) => start());
		const results = await Promise.all(workers.map(({ done }) => done));
		results.forEach((result) => assert.equal(result.code, 0));
		assert.equal(results.filter(({ result }) => result.selected).length, 1);
		const state = store.inspect("source");
		assert.equal(state.threads.length, 2);
		assert.equal(state.selectionVersion, 1);
		assert.equal(state.activeId, results.find(({ result }) => result.selected).result.threadId);
	});

	test("cross-process selection and clear revisions reject stale decisions", async (t) => {
		const { root, store } = fixture(t);
		const first = store.save(input(store.inspect("source"), 1));
		const pending = input(store.inspect("source"), 2);
		await run({ root, operation: "select", args: ["source", first.threadId] });
		const late = await run({ root, operation: "save", args: [pending] });
		assert.equal(late.result.selected, false);
		assert.equal(store.inspect("source").activeId, first.threadId);
		await run({ root, operation: "clear", args: ["source"] });
		for (const threadId of [null, first.threadId]) {
			const rejected = await run({ root, operation: "save", args: [{ ...pending, threadId }] });
			assert.match(rejected.error, /cleared.*not saved/);
		}
		assert.deepEqual(store.inspect("source").threads, []);
	});

	test("process exit before replacement retains the original and releases the guard", async (t) => {
		const { root, store } = fixture(t);
		const saved = store.save(input(store.inspect("source"), 1));
		const snapshot = store.inspect("source");
		const crashed = await run({ root, operation: "save", args: [input(snapshot, 2, saved.threadId)], fault: "exit-before-rename" });
		assert.equal(crashed.signal, "SIGKILL");
		assert.equal(fs.readdirSync(directory(root)).length, 2);
		assert.deepEqual(store.inspect("source"), snapshot);
		assert.equal(fs.readdirSync(directory(root)).length, 1);
	});

	test("process exit after replacement leaves an existing indexed transcript complete", async (t) => {
		const { root, store } = fixture(t);
		const saved = store.save(input(store.inspect("source"), 1));
		const crashed = await run({ root, operation: "save", args: [input(store.inspect("source"), 2, saved.threadId)], fault: "exit-after-rename" });
		assert.equal(crashed.signal, "SIGKILL");
		assert.deepEqual(store.inspect("source").threads[0].exchanges, [exchange(1), exchange(2)]);
	});

	test("process exit between new publication and commit leaves an orphan, not a selection", async (t) => {
		const { root, store } = fixture(t);
		store.save(input(store.inspect("source"), 1));
		const before = store.inspect("source");
		const crashed = await run({ root, operation: "save", args: [input(before, 2)], fault: "exit-after-rename" });
		assert.equal(crashed.signal, "SIGKILL");
		assert.equal(fs.readdirSync(directory(root)).length, 2);
		assert.deepEqual(store.inspect("source"), before);
		assert.equal(fs.readdirSync(directory(root)).length, 1);
	});

	test("clear commits before deletion, reports cleanup failure, and retries on open", async (t) => {
		const { root, store } = fixture(t);
		store.save(input(store.inspect("source"), 1));
		const failed = await run({ root, operation: "clear", args: ["source"], fault: "unlink-fails" });
		assert.match(failed.error, /cleanup will retry.*injected cleanup failure/);
		assert.equal(fs.readdirSync(directory(root)).length, 1);
		const db = new DatabaseSync(join(root, "index.sqlite3"));
		try {
			assert.equal(db.prepare("SELECT count(*) AS count FROM threads").get().count, 0);
			assert.equal(db.prepare("SELECT clear_version FROM sources").get().clear_version, 1);
		} finally { db.close(); }
		assert.equal(store.inspect("source").clearVersion, 1);
		assert.deepEqual(fs.readdirSync(directory(root)), []);
		store.save(input(store.inspect("source"), 2));
		const crashed = await run({ root, operation: "clear", args: ["source"], fault: "exit-before-unlink" });
		assert.equal(crashed.signal, "SIGKILL");
		assert.equal(fs.readdirSync(directory(root)).length, 1);
		assert.equal(store.inspect("source").clearVersion, 2);
		assert.deepEqual(fs.readdirSync(directory(root)), []);
	});

	test("source IDs cannot escape storage and future schema versions are rejected", (t) => {
		const { root, store } = fixture(t);
		const sourceId = "../../outside/\\source";
		const saved = store.save(input(store.inspect(sourceId), 1, null, sourceId));
		assert.equal(dirname(transcript(root, saved.threadId, sourceId)), directory(root, sourceId));
		assert.deepEqual(fs.readdirSync(join(root, "sessions")), [key(sourceId)]);
		store.close();
		const db = new DatabaseSync(join(root, "index.sqlite3"));
		db.exec("PRAGMA user_version = 99"); db.close();
		assert.throws(() => new ThreadStore(root), /Unsupported btdubs index version: 99/);
	});
}
