import type { Board } from "./board.ts";
import type { Source } from "./events.ts";
import { localStore, type WriteOptions } from "./storage-local.ts";

export { cardPath, type WriteOptions } from "./storage-local.ts";

// A card is one markdown file, cards/<ID>.md: YAML frontmatter between two
// --- lines, then the markdown body. The frontmatter always carries id and
// title, and the board writes only the fields in CARD_FIELDS. A field already
// on a card, one written by hand, is kept by every write.
export const CARD_FIELDS = [
	"id",
	"title",
	"column",
	"parent",
	"created",
	"updated",
	"lastEvent",
	"rank",
	"criteria",
	"dod",
	"defaultsTicked",
	"actions",
	"dependencies",
	"comments",
] as const;

// Refuses a write that adds a field outside CARD_FIELDS to a card. `kept` is
// what the card carried before, whose fields stay whatever they are.
export function checkFields(id: string, card: Card, kept: object): void {
	const added = Object.keys(card).filter((f) => !(CARD_FIELDS as readonly string[]).includes(f) && !(f in kept));
	if (added.length) throw new Error(`Card ${id}: the board writes no field ${added.map((f) => `"${f}"`).join(", ")}`);
}

export interface Card {
	id: string;
	title: string;
	parent?: string;
	created: string;
	updated: string;
	[field: string]: unknown;
}

export interface CardFile {
	card: Card;
	body: string;
}

export function parseCard(text: string, where = "card"): CardFile {
	const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(text);
	if (!m) throw new Error(`${where} has no YAML frontmatter`);
	const card = Bun.YAML.parse(m[1] ?? "") as Card | null;
	if (!card || typeof card.id !== "string" || typeof card.title !== "string") {
		throw new Error(`${where}'s frontmatter lacks an id or a title`);
	}
	return { card, body: m[2] ?? "" };
}

export function serialiseCard({ card, body }: CardFile): string {
	const fm = Bun.YAML.stringify(card, null, 2).trimEnd();
	const tail = body.length && !body.endsWith("\n") ? `${body}\n` : body;
	return `---\n${fm}\n---\n${tail}`;
}

// PREFIX-n, then any number of .n for sub-issues: XY-12, XY-12.1, XY-12.1.3.
export function idPattern(prefix: string): RegExp {
	return new RegExp(`^${prefix}-([1-9][0-9]*)((?:\\.[1-9][0-9]*)*)$`);
}

export function checkId(board: Board, id: string): string {
	if (!idPattern(board.config.prefix).test(id)) {
		throw new Error(`"${id}" is not a card id on this board: ids look like ${board.config.prefix}-12 or ${board.config.prefix}-12.1`);
	}
	return id;
}

// Every function below goes through the board's store (src/storage.ts),
// which keeps the locks, the numbering and the write order.

export function cardExists(board: Board, id: string): boolean {
	return board.store.cardExists(id);
}

export function readCard(board: Board, id: string): CardFile {
	return board.store.readCard(id);
}

// Every card that parses, in id order. A card file that does not parse is
// skipped and named through `warn`, so one broken file never hides the rest.
export function listCards(board: Board, warn: (message: string) => void = (m) => console.warn(m)): CardFile[] {
	const { cards, skipped } = board.store.listCards();
	for (const s of skipped) warn(`Skipped ${s.id}: ${s.message}`);
	return cards;
}

// Hands out the next id: the next top-level number, or the next sub-issue
// number under `parent`. A deleted card's number is never handed out again.
export function allocateId(board: Board, parent?: string, actor?: string): string {
	return board.store.allocateId(parent, actor);
}

export interface NewCard {
	title: string;
	parent?: string;
	body?: string;
	fields?: Record<string, unknown>;
}

export function createCard(board: Board, spec: NewCard, actor?: string): CardFile {
	return board.store.createCard(spec, actor);
}

// Changes a card under its lock with a closure, on a board on this machine
// only. A closure cannot cross the storage interface, so the board's own code
// changes a card by name (board.store.mutateCard); this is the local
// primitive under that, kept for the tests that drive the lock directly.
export function updateCard(board: Board, id: string, change: (file: CardFile) => CardFile, opts: WriteOptions = {}): CardFile {
	return localStore(board).update(id, change, opts);
}

// Changes a card's title, its description (the markdown body) or both. A
// title is never empty.
export function editCard(board: Board, id: string, edit: { title?: string; body?: string }, actor?: string): CardFile {
	const title = edit.title?.trim();
	if (edit.title !== undefined && !title) throw new Error("A card needs a title");
	return board.store.mutateCard(id, { op: "edit", ...(title ? { title } : {}), ...(edit.body !== undefined ? { body: edit.body } : {}) }, actor).file;
}

// Replaces a card's frontmatter and body with `file`, under its lock.
export function writeCard(board: Board, file: CardFile, actor?: string): CardFile {
	return board.store.mutateCard(file.card.id, { op: "replace", file }, actor).file;
}

// Deletes a card's file and logs the deletion. Any interface may call this;
// `source` says which. The card's sub-issues are left as they are, and a card
// whose file does not parse can still be deleted.
export function deleteCard(board: Board, id: string, source: Source, actor?: string): void {
	board.store.deleteCard(id, source, actor);
}
