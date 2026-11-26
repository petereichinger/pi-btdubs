import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { snapshotQuerySession } from "../query-session.ts";
import { generateSideAnswer } from "../side-answer.ts";

const message = (role, content) => ({ role, content, timestamp: 0 });
const text = (value) => ({ type: "text", text: value });
const projected = (id, ...messages) => ({ sourceEntry: { id }, messages });
const output = { ...message("toolResult", [text("PS output: deployment (OK)"), { type: "image" }]), toolName: "powershell", details: { hidden: "not searchable" } };

const query = snapshotQuerySession([
	projected("user", message("user", "Initial question")),
	projected("tool", output),
	projected("summary", message("system", "Hidden prompt"), { role: "compactionSummary", summary: "Old details summarized." }),
	projected("assistant", message("assistant", [{ type: "thinking", thinking: "Hidden reasoning" }, text("Final reply")])),
]);

test("lists recent entries, searches literally, and reads slices", () => {
	const first = query({ operation: "recent", limit: 2 });
	assert.deepEqual(first.entries.map(({ id }) => id), ["assistant", "summary"]);
	assert.equal(first.nextCursor, 2);
	const second = query({ operation: "recent", cursor: first.nextCursor });
	assert.deepEqual(second.entries.map(({ id }) => id), ["tool", "user"]);
	assert.equal(second.nextCursor, null);
	assert.deepEqual(query({ operation: "search", query: "(ok)" }).entries.map(({ id }) => id), ["tool"]);
	assert.deepEqual(query({ operation: "search", query: ".*" }).entries, []);
	assert.equal(query({ operation: "get", entryId: "tool", offset: 3, length: 6 }).text, "output");
	assert.equal(query({ operation: "get", entryId: "tool", offset: 3, length: 6 }).nextOffset, 9);
	assert.equal(query({ operation: "get", entryId: "summary" }).text, "Old details summarized.");
});

test("rejects invisible IDs, malformed arguments, and source overrides", () => {
	for (const args of [null, [], { operation: "get", entryId: "other" }, { operation: "recent", limit: 0 }, { operation: "recent", cursor: -1 }, { operation: "get", entryId: "tool", sourceSessionId: "other" }, { operation: "search", query: " " }]) {
		assert.equal(typeof query(args).error, "string");
	}
	assert.deepEqual(query({ operation: "search", query: "hidden" }).entries, []);
	assert.deepEqual(snapshotQuerySession([])({ operation: "recent" }), { entries: [], nextCursor: null });
});

test("snapshot does not see subsequent updates to the live projection", () => {
	const tool = projected("tool", structuredClone(output));
	const entries = [tool];
	const anchored = snapshotQuerySession(entries);
	entries.push(projected("late", message("user", "Later entry")));
	tool.messages[0].content[0].text = "Edited after submit";
	assert.equal(anchored({ operation: "get", entryId: "tool" }).text, "PS output: deployment (OK)");
	assert.equal(typeof anchored({ operation: "get", entryId: "late" }).error, "string");
});

const fakeStream = (result, events = []) => ({
	async *[Symbol.asyncIterator]() { yield* events; },
	async result() { return result; },
});
const runOptions = () => ({ model: {}, question: "What did PowerShell report?", query, signal: new AbortController().signal, sessionId: "side-run", onText() {} });

test("assistant sees no source text up front and gets only requested excerpts on follow-up", async () => {
	const requests = [];
	const options = runOptions();
	const updates = [];
	const { text: final } = await generateSideAnswer({
		...options,
		onText: (value) => updates.push(value),
		stream(_model, context, streamOptions) {
			assert.equal(streamOptions.signal, options.signal);
			assert.equal(streamOptions.sessionId, options.sessionId);
			requests.push(structuredClone(context));
			if (requests.length === 1) return fakeStream({ stopReason: "toolUse", content: [{ type: "toolCall", id: "call-1", name: "query_session", arguments: { operation: "get", entryId: "tool" } }] });
			return fakeStream({ stopReason: "stop", content: [text("Deployment OK")] }, [{ type: "text_delta", delta: "Deployment" }, { type: "text_delta", delta: " OK" }]);
		},
	});
	assert.equal(final, "Deployment OK");
	assert.deepEqual(updates, ["", "Deployment", "Deployment OK"]);
	assert.equal(requests.length, 2);
	assert.deepEqual(requests[0].messages.map(({ role, content }) => [role, content]), [["user", options.question]]);
	assert.deepEqual(requests[0].tools.map(({ name }) => name), ["query_session"]);
	const result = requests[1].messages.at(-1);
	assert.equal(result.toolCallId, "call-1");
	assert.equal(JSON.parse(result.content[0].text).text, "PS output: deployment (OK)");
	assert.doesNotMatch(JSON.stringify(requests[1]), /Initial question|Old details|not searchable/);
});

test("surfaces provider errors and stops before another request when cancelled", async () => {
	await assert.rejects(generateSideAnswer({ ...runOptions(), stream: () => fakeStream({ stopReason: "error", errorMessage: "Provider rejected tools" }) }), /Provider rejected tools/);
	const controller = new AbortController();
	let calls = 0;
	await assert.rejects(generateSideAnswer({
		...runOptions(),
		signal: controller.signal,
		onText: () => controller.abort(),
		stream: () => {
			calls++;
			return fakeStream({ stopReason: "toolUse", content: [{ type: "toolCall", id: "call-1", name: "query_session", arguments: { operation: "recent" } }] });
		},
	}), { name: "AbortError" });
	assert.equal(calls, 1);
});

const piPackage = process.env.BTDUBS_PI_PACKAGE;
test("uses Pi's compaction, branch, and context-edit projection", { skip: !piPackage }, async () => {
	const { buildSessionProjection } = await import(pathToFileURL(join(piPackage, "dist/core/session-manager.js")));
	const add = (id, parentId, data) => ({ id, parentId, timestamp: new Date(0).toISOString(), ...data });
	const user = (value) => ({ type: "message", message: message("user", value) });
	const entries = [
		add("old", null, user("Raw compacted history")),
		add("kept", "old", user("Raw before edit")),
		add("compact", "kept", { type: "compaction", summary: "Summary text", firstKeptEntryId: "kept", tokensBefore: 100 }),
		add("edit", "compact", { type: "context_edit", targetId: "kept", replacement: { content: "Edited text" } }),
		add("sibling", "old", user("Different branch")),
		add("later", "edit", user("Later entry")),
	];
	const lookup = snapshotQuerySession(buildSessionProjection(entries, "edit").entries);
	assert.deepEqual(lookup({ operation: "recent" }).entries.map(({ id }) => id).sort(), ["compact", "kept"]);
	assert.equal(lookup({ operation: "get", entryId: "compact" }).text, "Summary text");
	assert.equal(lookup({ operation: "get", entryId: "kept" }).text, "Edited text");
	assert.deepEqual(lookup({ operation: "search", query: "Raw" }).entries, []);
});
