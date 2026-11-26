import { createHash, randomUUID } from "node:crypto";
import { chmodSync, constants, copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";

export type Exchange = {
	question: string;
	answer: string;
	sourceEntryId: string | null;
	timestamp: number;
	modelOverride?: string;
};

type Source = { clearVersion: number; selectionVersion: number; activeId: string | null };
type Thread = { id: string; path: string };
type SaveInput = {
	sourceId: string;
	cwd: string;
	threadId: string | null;
	clearVersion: number;
	selectionVersion: number;
	exchange: Exchange;
	response: AssistantMessage;
};

const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ownedFile = new RegExp(`^(?:btdubs-${uuid}\\.jsonl|\\.btdubs-${uuid}\\.tmp)$`);
const publishedFile = new RegExp(`^btdubs-${uuid}\\.jsonl$`);

function privateDirectory(path: string): void {
	mkdirSync(path, { recursive: true, mode: 0o700 });
	if (!lstatSync(path).isDirectory() || lstatSync(path).isSymbolicLink()) throw new Error(`Not a private storage directory: ${path}`);
	if (process.platform !== "win32") chmodSync(path, 0o700);
}

function privateFile(path: string): void {
	if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) throw new Error(`Not a regular storage file: ${path}`);
	if (process.platform !== "win32") chmodSync(path, 0o600);
}

export class ThreadStore {
	private readonly root: string;
	private readonly db: DatabaseSync;
	private readonly guard: DatabaseSync;
	private closed = false;

	constructor(root: string) {
		this.root = resolve(root);
		privateDirectory(this.root);
		privateDirectory(join(this.root, "sessions"));
		// A separate lock database keeps the guard held after clear's index commit.
		const guardPath = join(this.root, "writer.sqlite3");
		this.guard = new DatabaseSync(guardPath);
		try {
			privateFile(guardPath);
			this.guard.exec("PRAGMA busy_timeout = 30000");
			const indexPath = join(this.root, "index.sqlite3");
			this.db = new DatabaseSync(indexPath);
			try {
				privateFile(indexPath);
				this.db.exec("PRAGMA busy_timeout = 30000; PRAGMA foreign_keys = ON");
				this.guarded(() => this.transaction(() => {
					const version = this.db.prepare("PRAGMA user_version").get()!.user_version;
					if (version !== 0 && version !== 1) throw new Error(`Unsupported btdubs index version: ${version}`);
					this.db.exec(`
						CREATE TABLE IF NOT EXISTS sources (
							source_session_id TEXT PRIMARY KEY,
							clear_version INTEGER NOT NULL DEFAULT 0,
							selection_version INTEGER NOT NULL DEFAULT 0,
							active_id TEXT
						);
						CREATE TABLE IF NOT EXISTS threads (
							btw_session_id TEXT PRIMARY KEY,
							source_session_id TEXT NOT NULL REFERENCES sources(source_session_id),
							transcript_path TEXT NOT NULL UNIQUE,
							created_at INTEGER NOT NULL
						);
						CREATE INDEX IF NOT EXISTS threads_source ON threads(source_session_id);
						PRAGMA user_version = 1;
					`);
				}));
			} catch (error) {
				this.db.close();
				throw error;
			}
		} catch (error) {
			this.guard.close();
			throw error;
		}
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		try { this.db.close(); } finally { this.guard.close(); }
	}

	inspect(sourceId: string): Source & { threads: { id: string; exchanges: Exchange[] }[] } {
		return this.guarded(() => {
			const state = this.source(sourceId);
			const threads = this.rows(sourceId);
			this.cleanup(sourceId, threads);
			if (state.activeId !== null && !threads.some(({ id }) => id === state.activeId)) {
				throw new Error(`Selected side thread ${state.activeId} does not belong to source ${sourceId}.`);
			}
			return { ...state, threads: threads.map((thread) => ({ id: thread.id, exchanges: this.load(sourceId, thread).exchanges })) };
		});
	}

	select(sourceId: string, threadId: string): void {
		this.guarded(() => {
			this.source(sourceId);
			const threads = this.rows(sourceId);
			this.cleanup(sourceId, threads);
			const thread = threads.find(({ id }) => id === threadId);
			if (!thread) throw new Error(`Side thread ${threadId} no longer exists for source ${sourceId}.`);
			this.load(sourceId, thread);
			this.db.prepare("UPDATE sources SET active_id = ?, selection_version = selection_version + 1 WHERE source_session_id = ?").run(threadId, sourceId);
		});
	}

	clear(sourceId: string): void {
		this.guarded(() => {
			this.transaction(() => {
				this.source(sourceId);
				this.db.prepare("DELETE FROM threads WHERE source_session_id = ?").run(sourceId);
				this.db.prepare("UPDATE sources SET active_id = NULL, clear_version = clear_version + 1, selection_version = selection_version + 1 WHERE source_session_id = ?").run(sourceId);
			});
			this.cleanup(sourceId, []);
		});
	}

	save(input: SaveInput): { threadId: string; selected: boolean } {
		return this.guarded(() => {
			const { sourceId, exchange, response } = input;
			const state = this.source(sourceId);
			if (state.clearVersion !== input.clearVersion) throw new Error("Side threads were cleared while this answer was running. The answer was not saved.");
			const threads = this.rows(sourceId);
			this.cleanup(sourceId, threads);
			const target = input.threadId === null ? undefined : threads.find(({ id }) => id === input.threadId);
			if (input.threadId !== null && !target) throw new Error(`Side thread ${input.threadId} no longer exists for source ${sourceId}. The answer was not saved.`);
			if (!exchange || typeof exchange.question !== "string" || !exchange.question.trim() || typeof exchange.answer !== "string"
				|| !Number.isFinite(exchange.timestamp) || !(exchange.sourceEntryId === null || typeof exchange.sourceEntryId === "string")
				|| !(exchange.modelOverride === undefined || typeof exchange.modelOverride === "string")
				|| response.role !== "assistant" || response.stopReason !== "stop") {
				throw new Error("Only complete, successful side exchanges can be saved.");
			}
			const directory = this.directory(sourceId);
			const staged = join(directory, `.btdubs-${randomUUID()}.tmp`);
			try {
				let session: SessionManager;
				if (target) {
					this.load(sourceId, target);
					copyFileSync(this.path(sourceId, target), staged, constants.COPYFILE_EXCL);
					privateFile(staged);
					session = SessionManager.open(staged);
				} else {
					session = SessionManager.create(input.cwd, directory);
					session.setSessionFile(staged);
				}
				session.appendMessage({ role: "user", content: exchange.question, timestamp: exchange.timestamp });
				privateFile(staged);
				session.appendMessage({ ...response, content: [{ type: "text", text: exchange.answer }] });
				session.appendCustomEntry("btdubs.exchange", {
					sourceSessionId: sourceId,
					sourceEntryId: exchange.sourceEntryId,
					...(exchange.modelOverride === undefined ? {} : { modelOverride: exchange.modelOverride }),
				});
				const threadId = session.getSessionId();
				const filename = `btdubs-${threadId}.jsonl`;
				if (!publishedFile.test(filename)) throw new Error(`Invalid native side session ID: ${threadId}`);
				const selected = target ? state.activeId === target.id : state.selectionVersion === input.selectionVersion;
				this.transaction(() => {
					// Native SessionManager writes are synchronous and close their file handles.
					// Never unlink the destination or fall back to an in-place write.
					renameSync(staged, target ? this.path(sourceId, target) : join(directory, filename));
					if (!target) {
						this.db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?)").run(threadId, sourceId, `${this.sourceKey(sourceId)}/${filename}`, exchange.timestamp);
						if (selected) this.db.prepare("UPDATE sources SET active_id = ?, selection_version = selection_version + 1 WHERE source_session_id = ?").run(threadId, sourceId);
					}
				});
				return { threadId, selected };
			} catch (error) {
				throw new Error(`Side answer was not saved: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
			} finally {
				try { unlinkSync(staged); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`Could not remove staged side transcript ${staged}`, { cause: error }); }
			}
		});
	}

	private guarded<T>(action: () => T): T {
		if (this.closed) throw new Error("The side thread store is closed.");
		this.guard.exec("BEGIN IMMEDIATE");
		try { return action(); } finally { this.guard.exec("ROLLBACK"); }
	}

	private transaction<T>(action: () => T): T {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const result = action();
			this.db.exec("COMMIT");
			return result;
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	private source(sourceId: string): Source {
		if (typeof sourceId !== "string" || !sourceId) throw new Error("A source session ID is required.");
		this.db.prepare("INSERT OR IGNORE INTO sources(source_session_id) VALUES (?)").run(sourceId);
		return this.db.prepare("SELECT clear_version AS clearVersion, selection_version AS selectionVersion, active_id AS activeId FROM sources WHERE source_session_id = ?").get(sourceId) as Source;
	}

	private rows(sourceId: string): Thread[] {
		return this.db.prepare("SELECT btw_session_id AS id, transcript_path AS path FROM threads WHERE source_session_id = ? ORDER BY created_at, btw_session_id").all(sourceId) as Thread[];
	}

	private sourceKey(sourceId: string): string {
		return createHash("sha256").update(sourceId).digest("hex");
	}

	private directory(sourceId: string): string {
		const directory = join(this.root, "sessions", this.sourceKey(sourceId));
		privateDirectory(directory);
		return directory;
	}

	private path(sourceId: string, thread: Thread): string {
		const filename = `btdubs-${thread.id}.jsonl`;
		if (!publishedFile.test(filename) || thread.path !== `${this.sourceKey(sourceId)}/${filename}`) throw new Error(`Invalid indexed side transcript path for ${thread.id}.`);
		return join(this.directory(sourceId), filename);
	}

	private cleanup(sourceId: string, threads: Thread[]): void {
		const directory = this.directory(sourceId);
		const indexed = new Set(threads.map((thread) => this.path(sourceId, thread)));
		const failures: string[] = [];
		for (const filename of readdirSync(directory)) {
			const path = join(directory, filename);
			if (!ownedFile.test(filename) || indexed.has(path)) continue;
			try { unlinkSync(path); } catch (error) { failures.push(`${path}: ${error instanceof Error ? error.message : String(error)}`); }
		}
		if (failures.length) throw new Error(`Could not clean up side transcripts; cleanup will retry on next open: ${failures.join("; ")}`);
	}

	private load(sourceId: string, thread: Thread): { exchanges: Exchange[] } {
		const path = this.path(sourceId, thread);
		try {
			privateFile(path);
			const lines = readFileSync(path, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
			const header = lines.shift();
			if (header?.type !== "session" || header.id !== thread.id || header.version !== 3 || typeof header.cwd !== "string") throw new Error("Missing or mismatched native session header");
			// In-memory loading prevents Pi's automatic migrations from rewriting the authoritative file.
			const session = SessionManager.inMemory(header.cwd, undefined, [header, ...lines]);
			const entries = session.getEntries();
			if (!entries.length || entries.length % 3 !== 0) throw new Error("Incomplete side exchange");
			const exchanges: Exchange[] = [];
			let parent: string | null = null;
			const ids = new Set<string>();
			for (let index = 0; index < entries.length; index += 3) {
				const [user, assistant, metadata] = entries.slice(index, index + 3);
				for (const entry of [user, assistant, metadata]) {
					if (!entry.id || ids.has(entry.id) || entry.parentId !== parent) throw new Error("Invalid side transcript ancestry");
					ids.add(entry.id);
					parent = entry.id;
				}
				if (user.type !== "message" || user.message.role !== "user" || typeof user.message.content !== "string" || !Number.isFinite(user.message.timestamp)
					|| assistant.type !== "message" || assistant.message.role !== "assistant" || assistant.message.stopReason !== "stop"
					|| !Array.isArray(assistant.message.content) || assistant.message.content.some((part) => part.type !== "text" || typeof part.text !== "string")
					|| metadata.type !== "custom" || metadata.customType !== "btdubs.exchange") throw new Error("Invalid side exchange entries");
				const data = metadata.data as { sourceSessionId?: unknown; sourceEntryId?: unknown; modelOverride?: unknown } | null;
				if (!data || data.sourceSessionId !== sourceId || !(data.sourceEntryId === null || typeof data.sourceEntryId === "string")
					|| !(data.modelOverride === undefined || typeof data.modelOverride === "string")) throw new Error("Missing or mismatched source metadata");
				exchanges.push({ question: user.message.content, answer: assistant.message.content.map((part) => part.type === "text" ? part.text : "").join("\n\n"),
					sourceEntryId: data.sourceEntryId, timestamp: user.message.timestamp,
					...(data.modelOverride === undefined ? {} : { modelOverride: data.modelOverride as string }) });
			}
			return { exchanges };
		} catch (error) {
			throw new Error(`Cannot read indexed side transcript ${thread.id} at ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
		}
	}
}
