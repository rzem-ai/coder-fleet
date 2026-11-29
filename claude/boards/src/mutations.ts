import { addedActions, tickedAction } from "./actions.ts";
import type { Board } from "./board.ts";
import type { CardFile } from "./cards.ts";
import { addedItem, editedItem, removedItem, tickedItem } from "./checklists.ts";
import { commented } from "./comments.ts";
import { withDependency, withoutDependency } from "./dependencies.ts";
import type { LoggedEvent } from "./events.ts";
import { moved } from "./moves.ts";
import type { CardMutation } from "./storage.ts";

// What a named card change does to the card as it stands, under the card's
// lock on the implementation's side (LocalStore.mutateCard in
// src/storage-local.ts). Each case is the change its module's function made
// in a closure before the storage interface existed; the modules keep the
// rules, this file only dispatches by name.
export interface Applied {
	file: CardFile;
	event?: LoggedEvent; // the line to append once the card is written
	last?: boolean;
}

export function applyMutation(board: Board, id: string, f: CardFile, m: CardMutation, actor?: string): Applied {
	switch (m.op) {
		case "edit":
			return { file: { card: m.title ? { ...f.card, title: m.title } : f.card, body: m.body ?? f.body } };
		case "replace":
			return { file: m.file };
		case "move": {
			const { file, event } = moved(board, f, { card: id, to: m.to, source: m.source, ...(actor ? { actor } : {}), ...(m.forAction ? { forAction: true } : {}), ...(m.forLastTick ? { forLastTick: true } : {}) });
			return { file, event };
		}
		case "rank":
			return { file: { ...f, card: { ...f.card, rank: m.rank } } };
		case "comment":
			return { file: commented(f, m.text, m.by) };
		case "add-actions":
			return { file: addedActions(f, m.texts) };
		case "tick-action":
			return tickedAction(id, f, m.n);
		case "add-dependency":
			return { file: withDependency(f, m.on) };
		case "remove-dependency":
			return { file: withoutDependency(id, f, m.on) };
		case "add-item":
			return { file: addedItem(f, m.list, m.text) };
		case "tick-item":
			return { file: tickedItem(board, id, f, m.list, m.n, true) };
		case "untick-item":
			return { file: tickedItem(board, id, f, m.list, m.n, false) };
		case "edit-item":
			return { file: editedItem(board, id, f, m.list, m.n, m.text) };
		case "remove-item":
			return { file: removedItem(board, id, f, m.list, m.n) };
		default:
			throw new Error(`No card change ${(m as { op?: unknown }).op}`);
	}
}
