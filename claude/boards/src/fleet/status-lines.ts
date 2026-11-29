// `boards fleet status-lines [dir]`: what the two lines coder-fleet draws
// under the prompt (hooks/boards-status.ts) need from the board, as one line
// of JSON, so the hooks module asks the board once and reads nothing of its
// files itself. For the repo at `dir`, the session's directory by default:
//
//   board           whether the repo has a board
//   next            the card the board would hand out next (takeNext), or null
//   blockedByHuman  how many cards wait in Blocked by Human
//   focus           the checkout's focus, or null: the card a spawn with no
//                   Board-Item: line is bound to
//   web             the web UI's address while it runs for this board, or null
//   remote          for a board on a boards host, the host's name, whether
//                   it could be reached, and the age of the last copy shown
//                   (lastCopy, such as "12m") when it could not; or, when
//                   the boards host setting or the token is refused,
//                   { refused: true, reason } with the reason in a few
//                   words; else null
//
// It never fails for want of a board: a repo without one answers
// board: false, so the lines can say there is nothing to show.
import { existsSync } from "node:fs";
import { openBoard } from "../board.ts";
import { listCards } from "../cards.ts";
import { focusBase, readFocus } from "../focus.ts";
import { alive } from "../lock.ts";
import { takeNext } from "../moves.ts";
import { type Env, privateStateDir } from "../paths.ts";
import { RemoteRefused } from "../remote-setting.ts";
import { boardsStore } from "../storage.ts";
import { type RemoteClient, RemoteUnreachable, remoteOf, shortAge } from "../storage-remote.ts";
import { readWebState, webUrl } from "../web.ts";
import { join } from "node:path";

export interface StatusLinesFacts {
	board: boolean;
	next: string | null;
	blockedByHuman: number;
	focus: string | null;
	web: string | null;
	remote: { host: string; unreachable: boolean; lastCopy: string | null } | { refused: true; reason: string } | null;
}

// The running web UI's address for the board with this prefix, read without
// creating its state directory.
function runningWeb(prefix: string, env: Env): string | null {
	const state = join(privateStateDir(env), "web", `${prefix}.json`);
	if (!existsSync(state)) return null;
	const s = readWebState(state);
	return s && s.error === undefined && s.port > 0 && alive(s.pid) ? webUrl(s.port) : null;
}

function remoteFacts(client: RemoteClient | null): StatusLinesFacts["remote"] {
	if (!client) return null;
	const s = client.state();
	return { host: s.host, unreachable: s.unreachable, lastCopy: s.lastCopyMs === null ? null : shortAge(s.lastCopyMs) };
}

export function statusLinesFacts(cwd: string, env: Env = process.env): StatusLinesFacts {
	const focus = readFocus(focusBase(cwd, env), env);
	try {
		return boardFacts(cwd, env, focus);
	} catch (e) {
		// A boards host setting that is refused, or a host that refused the
		// token: said as a fact, in a few words that carry no token.
		if (!(e instanceof RemoteRefused)) throw e;
		return { board: false, next: null, blockedByHuman: 0, focus, web: null, remote: { refused: true, reason: e.reason } };
	}
}

function boardFacts(cwd: string, env: Env, focus: string | null): StatusLinesFacts {
	let board: ReturnType<typeof openBoard>;
	try {
		board = openBoard(cwd, env);
	} catch (e) {
		// A boards host down, with no last copy to find the board in.
		if (!(e instanceof RemoteUnreachable)) throw e;
		return { board: false, next: null, blockedByHuman: 0, focus, web: null, remote: remoteFacts(remoteOf(boardsStore(env))) };
	}
	if (!board) return { board: false, next: null, blockedByHuman: 0, focus, web: null, remote: null };
	const host = remoteOf(board.store);
	return {
		board: true,
		next: takeNext(board)?.id ?? null,
		blockedByHuman: listCards(board).filter((f) => f.card.column === "Blocked by Human").length,
		focus,
		// The web UI's server runs on this machine, for a board on a boards
		// host too.
		web: runningWeb(board.config.prefix, env),
		remote: remoteFacts(host),
	};
}

export function statusLinesCommand(args: string[]): number {
	if (args.length > 1) {
		process.stderr.write("usage: boards fleet status-lines [dir]\n");
		return 2;
	}
	process.stdout.write(`${JSON.stringify(statusLinesFacts(args[0] ?? process.cwd()))}\n`);
	return 0;
}
