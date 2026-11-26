import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const piPackage = process.argv[2];
if (!piPackage) throw new Error("Usage: node spike/storage-smoke.mjs <installed Pi 1.6.1 package directory>");
const { SessionManager } = await import(pathToFileURL(join(piPackage, "dist/core/session-manager.js")));
const directory = mkdtempSync(join(tmpdir(), "btdubs-spike-"));
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const usage = { ...cost, totalTokens: 0, cost };
const reference = { sourceSessionId: "fixture-source", sourceEntryId: null };

function appendExchange(session, number) {
	session.appendMessage({ role: "user", content: `Question ${number}`, timestamp: Date.now() });
	session.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: `Answer ${number}` }],
		api: "openai-responses",
		provider: "openai",
		model: "fixture",
		usage,
		stopReason: "stop",
		timestamp: Date.now(),
	});
	session.appendCustomEntry("btdubs.exchange", reference);
}

try {
	const session = SessionManager.create(directory, directory);
	appendExchange(session, 1);
	const published = session.getSessionFile();
	const staged = join(directory, "replacement.tmp");
	copyFileSync(published, staged);
	appendExchange(SessionManager.open(staged), 2);
	assert.equal(SessionManager.open(published).getEntries().length, 3);
	renameSync(staged, published);
	const reopened = SessionManager.open(published);
	assert.equal(reopened.getSessionId(), session.getSessionId());
	assert.deepEqual(reopened.buildSessionContext().messages.map((message) => message.role), ["user", "assistant", "user", "assistant"]);
	const entries = reopened.getEntries();
	assert.deepEqual(entries.map((entry) => entry.type), ["message", "message", "custom", "message", "message", "custom"]);
	assert.deepEqual(entries.filter((entry) => entry.type === "custom").map((entry) => entry.data), [reference, reference]);

	const db = new DatabaseSync(join(directory, "index.sqlite3"));
	try {
		const { version } = db.prepare("SELECT sqlite_version() AS version").get();
		console.log(`Pi JSONL replacement and round trip passed; node:sqlite ${version} works.`);
	} finally {
		db.close();
	}
} finally {
	rmSync(directory, { recursive: true, force: true });
}
