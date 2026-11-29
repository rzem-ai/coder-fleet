import type { Board } from "./board.ts";
import type { BoardPaths } from "./paths.ts";
import { appendEventAt, readEventsAt } from "./storage-local.ts";

// The event log is one JSON object per line in events.log. Lines are only ever
// appended, never removed or rewritten, and the log is kept forever: there is
// no rotation. The board's store (src/storage.ts) is the only writer and
// reader of it.
//
// Every line has `time` (ISO 8601), `event` and `source`, then what the event
// needs. A column move is
//   {"time":"...","event":"card-moved","source":"hook","card":"XY-3",
//    "from":"Backlog","to":"In Progress","actor":"session-1","gate":"test"}
// where `actor` (the session or agent) appears only when known, `gate`
// (the gate the move bypassed, card or test) only when one was bypassed, and
// `forAction` (true) only on the move into Blocked by Human that adding an
// Action for Human makes.
export type Source = "hook" | "mcp" | "cli" | "web";
export type Gate = "card" | "test";

export interface BoardEvent {
	event: string; // what happened: board-created, card-deleted, card-moved
	source: Source;
	time?: string; // set by appendEvent when absent
	card?: string;
	actor?: string; // the session or agent, where known
	[detail: string]: unknown;
}

export type LoggedEvent = BoardEvent & { time: string };

export interface MoveEvent extends LoggedEvent {
	event: "card-moved";
	card: string;
	from: string;
	to: string;
	gate?: Gate;
	forAction?: true;
}

// A board's trail, through its store; or, given a board's local layout, as
// the tests read and seed it, that directory's.
export type Trail = Board | BoardPaths;

function isBoard(t: Trail): t is Board {
	return "store" in t;
}

// Appends one line in a single append-mode write and returns what it wrote.
export function appendEvent(to: Trail, ev: BoardEvent): LoggedEvent {
	return isBoard(to) ? to.store.appendEvent(ev) : appendEventAt(to, ev);
}

export function readEvents(from: Trail): LoggedEvent[] {
	return isBoard(from) ? from.store.readEvents() : readEventsAt(from);
}

// A card's move history, oldest first: the log's card-moved lines for it, in
// the order they were appended.
export function cardHistory(from: Trail, id: string): MoveEvent[] {
	return readEvents(from).filter((e): e is MoveEvent => e.event === "card-moved" && e.card === id);
}
