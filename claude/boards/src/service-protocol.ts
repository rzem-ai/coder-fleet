import { MoveRefused } from "./moves.ts";
import { StateDirRefused } from "./paths.ts";
import type { BoardStore, BoardsStore } from "./storage.ts";

// The board service's wire protocol, version 1: the storage interface in
// src/storage.ts, one route per operation, so a client is a thin BoardStore
// and BoardsStore over HTTP. The server is src/service.ts; this file holds
// what both ends need and touches nothing.
//
//   POST /v1/store/<op>             a BoardsStore operation on the host's root
//   POST /v1/boards/<PREFIX>/<op>   a BoardStore operation on one board
//
// Every request carries `Authorization: Bearer <token>`, or is refused with
// 401 before anything else is looked at. The body is JSON, `{"args": [...]}`,
// the operation's arguments in the interface's order (an empty body is no
// arguments). The answer is JSON: `{"result": <value>}` on success, a void
// operation's result being null, or `{"error": {"name", "message"}}`.
//
// Bytes travel as `{"base64": "<standard base64>"}`, only where the interface
// has them: the data of appendRunLog and writeDoc, which may also be a plain
// JSON string, and the result of readDoc.
//
// A store's `location` is a property on the interface and an operation here,
// `location`, on both routes.

export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 4580;

// What an argument is, checked before the store is called: a malformed one is
// a 400 and calls nothing.
export type Param = "string" | "string?" | "number" | "object" | "object?" | "data";

export interface Operation {
	params: Param[];
	bytesResult?: true; // the result is Uint8Array or null
}

// Every BoardsStore operation but `board`, which reads nothing and is the
// client's own: a handle is a prefix on the route.
export const STORE_OPERATIONS: Record<Exclude<keyof BoardsStore, "board">, Operation> = {
	location: { params: [] },
	listBoards: { params: [] },
	createBoard: { params: ["object", "string"] },
};

// Every BoardStore operation, `location` included.
export const BOARD_OPERATIONS: Record<keyof BoardStore, Operation> = {
	location: { params: [] },
	readConfig: { params: [] },
	writeConfig: { params: ["object"] },
	cardExists: { params: ["string"] },
	readCard: { params: ["string"] },
	listCards: { params: [] },
	allocateId: { params: ["string?", "string?"] },
	createCard: { params: ["object", "string?"] },
	mutateCard: { params: ["string", "object", "string?"] },
	deleteCard: { params: ["string", "string", "string?"] },
	appendEvent: { params: ["object"] },
	readEvents: { params: [] },
	claimRelease: { params: ["object", "object", "string?"] },
	finishRelease: { params: ["object", "string?"] },
	restartVanishedRuns: { params: ["string?"] },
	holdRun: { params: ["string", "object", "number", "object?"] },
	recordRun: { params: ["string", "object", "object"] },
	runLeases: { params: [] },
	appendRunLog: { params: ["string", "data", "object?"] },
	readRunLog: { params: ["string"] },
	listDocs: { params: ["string"] },
	readDoc: { params: ["string", "string"], bytesResult: true },
	writeDoc: { params: ["string", "string", "data"] },
	appendDoc: { params: ["string", "string", "data"] },
};

// A board's prefix as a route carries it: the board's own rule.
export const PREFIX_ROUTE = /^[A-Z][A-Z0-9]{0,9}$/;

export type Wire = null | boolean | number | string | Wire[] | { [k: string]: Wire };

export function encodeBytes(data: Uint8Array): { base64: string } {
	return { base64: Buffer.from(data).toString("base64") };
}

export function isEncodedBytes(v: unknown): v is { base64: string } {
	return typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).length === 1 && typeof (v as { base64?: unknown }).base64 === "string";
}

export function decodeBytes(v: { base64: string }): Uint8Array {
	return new Uint8Array(Buffer.from(v.base64, "base64"));
}

// appendRunLog's and writeDoc's data on the wire: a string as itself, bytes
// encoded.
export function encodeData(data: string | Uint8Array): string | { base64: string } {
	return typeof data === "string" ? data : encodeBytes(data);
}

// The kinds of error a client rebuilds by name. Any other error travels as
// "Error", with its message. Matched by class, not by constructor name, which
// the compiled binary's minifier renames.
export const ERROR_KINDS = { MoveRefused, StateDirRefused } as const;
export type ErrorKind = keyof typeof ERROR_KINDS | "Error";

export function errorKind(e: unknown): ErrorKind {
	for (const [name, kind] of Object.entries(ERROR_KINDS)) if (e instanceof kind) return name as ErrorKind;
	return "Error";
}

// The error a client throws for an answer's `error`.
export function rebuildError(err: { name: string; message: string }): Error {
	const Kind = (ERROR_KINDS as Record<string, new (message: string) => Error>)[err.name];
	return Kind ? new Kind(err.message) : new Error(err.message);
}
