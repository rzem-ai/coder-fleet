import { requireBoard } from "../src/board.ts";
import { createCard } from "../src/cards.ts";
import { addComment } from "../src/comments.ts";
import { moveCard } from "../src/moves.ts";

// A session on another machine, for the remote board's concurrency test:
// `bun remote-client.ts <repo> <card> <n>`, with that machine's boards host
// setting in its environment. Files n cards, moves each out of Draft, and
// comments n times on <card>, through the board's own functions and so the
// remote store, and prints each id it filed.
const [repo, card, count] = process.argv.slice(2);
if (!repo || !card || !count) throw new Error("usage: remote-client.ts <repo> <card> <n>");
const board = requireBoard(repo);
for (let i = 0; i < Number(count); i++) {
	const { id } = createCard(board, { title: `r${process.pid}-${i}` }).card;
	moveCard(board, { card: id, to: "Backlog", source: "cli" });
	addComment(board, card, `from ${process.pid} #${i}`, "agent");
	console.log(id);
}
