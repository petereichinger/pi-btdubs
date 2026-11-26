import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";

const previewLength = 180;
const defaultPageSize = 10;

export const querySessionTool = {
	name: "query_session",
	description: "Read text from the main conversation as it stood when this question was submitted. recent lists newest entries first; search finds entries containing literal text (case-insensitive); get reads one entry by ID. Text offsets are zero-based UTF-16 offsets. Follow nextCursor or nextOffset to continue.",
	parameters: {
		type: "object",
		properties: {
			operation: { type: "string", enum: ["recent", "search", "get"] },
			query: { type: "string", description: "Literal search text for search." },
			entryId: { type: "string", description: "Entry ID for get." },
			cursor: { type: "integer", minimum: 0, description: "Pagination position for recent or search." },
			limit: { type: "integer", minimum: 1, description: "Page size for recent or search (default 10, no maximum)." },
			offset: { type: "integer", minimum: 0, description: "Start offset for get." },
			length: { type: "integer", minimum: 1, description: "Optional slice length for get. Omit for the remaining text." },
		},
		required: ["operation"],
		additionalProperties: false,
	},
};

type Entry = { id: string; role: string; text: string; toolName?: string };

type Query =
	| { operation: "recent"; cursor: number; limit: number }
	| { operation: "search"; cursor: number; limit: number; query: string }
	| { operation: "get"; entryId: string; offset: number; length?: number };

function getText(content: string | readonly { type: string }[]): string {
	if (typeof content === "string") return content;
	return content.flatMap((part) => part.type === "text" && "text" in part && typeof part.text === "string" ? [part.text] : []).join("\n");
}

function parseQuery(value: unknown): Query | { error: string } {
	if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "Expected tool arguments as an object." };
	const args = value as Record<string, unknown>;
	const allowed = {
		recent: ["operation", "cursor", "limit"],
		search: ["operation", "query", "cursor", "limit"],
		get: ["operation", "entryId", "offset", "length"],
	};
	const operation = args.operation;
	if (operation !== "recent" && operation !== "search" && operation !== "get") return { error: "Expected operation: recent, search, or get." };
	for (const key of Object.keys(args)) {
		if (!allowed[operation].includes(key)) return { error: `Unexpected argument ${key} for ${operation}.` };
	}
	const { query, entryId, cursor = 0, limit = defaultPageSize, offset = 0, length } = args;
	const isInteger = (input: unknown, min: number): input is number => typeof input === "number" && Number.isSafeInteger(input) && input >= min;
	if (operation === "get") {
		if (typeof entryId !== "string" || !entryId.trim()) return { error: "get requires a non-blank entryId." };
		if (!isInteger(offset, 0) || (length !== undefined && !isInteger(length, 1))) return { error: "Expected a non-negative integer offset and an optional positive integer length." };
		return { operation, entryId, offset, length };
	}
	if (!isInteger(cursor, 0) || !isInteger(limit, 1)) return { error: "Expected a non-negative integer cursor and a positive integer limit." };
	if (operation === "recent") return { operation, cursor, limit };
	if (typeof query !== "string" || !query.trim()) return { error: "search requires non-blank query text." };
	return { operation, cursor, limit, query };
}

function metadata({ id, role, toolName }: Entry) {
	return { id, role, toolName };
}

function excerpt(text: string, matchIndex = 0, matchLength = 0) {
	const start = Math.max(0, matchIndex - Math.floor(previewLength / 3));
	const end = start + Math.max(previewLength, matchIndex + matchLength - start);
	return { text: text.slice(start, end), truncatedBefore: start > 0, truncatedAfter: end < text.length };
}

export function snapshotQuerySession(projected: readonly ProjectedSessionEntry[]) {
	const entries: Entry[] = [];
	for (const { sourceEntry, messages } of projected) {
		for (const message of messages) {
			let text: string;
			let toolName: string | undefined;
			switch (message.role) {
				case "user":
				case "assistant":
					text = getText(message.content);
					break;
				case "toolResult":
					text = getText(message.content);
					toolName = message.toolName;
					break;
				case "compactionSummary":
				case "branchSummary":
					text = message.summary;
					break;
				default:
					continue;
			}
			if (text.trim()) entries.push({ id: sourceEntry.id, role: message.role, text, toolName });
		}
	}
	const newest = entries.reverse();
	const byId = new Map(newest.map((entry) => [entry.id, entry]));

	return (value: unknown) => {
		const args = parseQuery(value);
		if ("error" in args) return args;
		if (args.operation === "get") {
			const entry = byId.get(args.entryId);
			if (!entry) return { error: "No visible text entry has that ID." };
			if (args.offset > entry.text.length) return { error: "Offset is past the end of the entry." };
			const end = Math.min(entry.text.length, args.offset + (args.length ?? entry.text.length));
			return { ...metadata(entry), text: entry.text.slice(args.offset, end), offset: args.offset, nextOffset: end < entry.text.length ? end : null };
		}
		const pattern = args.operation === "search" ? new RegExp(args.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu") : undefined;
		const results = [];
		let matched = 0;
		for (const entry of newest) {
			const match = pattern?.exec(entry.text);
			if (pattern && !match) continue;
			if (matched++ < args.cursor) continue;
			if (results.length === args.limit) return { entries: results, nextCursor: args.cursor + results.length };
			results.push({ ...metadata(entry), preview: excerpt(entry.text, match?.index, match?.[0].length) });
		}
		return { entries: results, nextCursor: null };
	};
}
