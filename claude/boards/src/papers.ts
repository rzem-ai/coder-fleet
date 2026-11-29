import type { Board } from "./board.ts";
import type { DocKind } from "./storage.ts";
import { remoteOf } from "./storage-remote.ts";

// Specs and run articles, the two kinds of file agents write beside the cards
// (specs/<issue>.md and runs/<name>), read and written only through the
// board's store, so they work the same on a board on this machine and on a
// boards host's: a write reaches the host, and while it can't be reached a
// read is the last copy and a write is refused, as for a card. The MCP tools
// (spec_*, run_article_* in src/mcp.ts) and the CLI (`spec`, `article`) call
// these, and no agent edits a board's directory itself.

// A spec's file name: the issue's id with `.md`, or a name already ending in
// `.md`.
export function specName(issue: string): string {
	const name = issue.trim();
	return name.endsWith(".md") ? name : `${name}.md`;
}

// Where a board's files are, for a message: the directory on this machine, or
// the host that keeps them.
function where(board: Board, kind: DocKind): string {
	const host = remoteOf(board.store);
	if (host) return `on the boards host ${host.host} (${host.url})`;
	return `in ${board.store.location[kind]}`;
}

export function listPapers(board: Board, kind: DocKind): string[] {
	return board.store.listDocs(kind);
}

function text(data: Uint8Array): string {
	return new TextDecoder().decode(data);
}

export function readPaper(board: Board, kind: DocKind, name: string): string {
	const data = board.store.readDoc(kind, name);
	if (data === null) throw new Error(`No ${kind === "specs" ? "spec" : "run article"} ${name} on the board ${board.config.prefix}, ${where(board, kind)}`);
	return text(data);
}

export function writePaper(board: Board, kind: DocKind, name: string, body: string): string {
	board.store.writeDoc(kind, name, body);
	return `Wrote ${kind === "specs" ? "the spec" : "the run article"} ${name} on the board ${board.config.prefix}, ${where(board, kind)}.`;
}

// One line of a progress log, stamped with the time it was added: a run's
// progress kept as it goes, never rewritten.
export function appendPaperLine(board: Board, kind: DocKind, name: string, line: string, now = new Date()): string {
	const one = line.replace(/\r?\n/g, " ").trim();
	if (!one) throw new Error("A progress line needs some text");
	board.store.appendDoc(kind, name, `${now.toISOString().replace(/\.\d{3}Z$/, "Z")} ${one}\n`);
	return `Added a line to ${name} on the board ${board.config.prefix}, ${where(board, kind)}.`;
}
