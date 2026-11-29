import type { BoardConfig } from "./config.ts";
import type { Source } from "./events.ts";
import type { BoardPaths, Env } from "./paths.ts";
import { type Resolution, resolveBoard } from "./resolve.ts";
import { CLI_PATH, COMPILED } from "./self.ts";
import { type BoardStore, boardsStore } from "./storage.ts";
import { boardOf, openLocalBoard } from "./storage-local.ts";

// Single-quotes a word for a POSIX shell, so a path with a space or a quote
// pastes as one argument.
export function shellQuote(word: string): string {
	return `'${word.replace(/'/g, `'\\''`)}'`;
}

// How the human runs the CLI, from inside the repo: the compiled binary by
// its quoted absolute path, or from source Bun on this package's own cli.ts.
// Every message that sends an agent to the human for a board names it.
export const CLI_COMMAND = COMPILED ? shellQuote(process.execPath) : `bun ${shellQuote(CLI_PATH)}`;

export interface Board {
	// Every read and write of the board goes through its store.
	store: BoardStore;
	config: BoardConfig;
	// The store's local layout, which the tests read the files through; absent
	// for a board on a boards host (src/storage-remote.ts), which has none on
	// this machine. Nothing in src touches it (test/storage-boundary.test.ts).
	paths?: BoardPaths;
	// How a checkout reached the board; absent when it was opened by its
	// directory (boardAt), as the test gate's background run opens it.
	resolution?: Resolution;
}

// The board in `dir`, opened by its directory rather than from a checkout.
export function boardAt(dir: string, env: Env = process.env): Board {
	return openLocalBoard(dir, env);
}

// One letter, then up to nine letters or digits; typed in either case and
// kept in upper case. It names the board's directory, so it is unique on the
// machine, and it never changes once the board exists: nothing writes a new
// one, and a board whose config names a prefix other than its directory's is
// not found at all.
export const PREFIX_RE = /^[A-Z][A-Z0-9]{0,9}$/;

export function normalisePrefix(input: string): string {
	const p = input.trim().toUpperCase();
	if (!PREFIX_RE.test(p)) {
		throw new Error(`"${input.trim()}" is not a board prefix: use a letter, then up to nine letters or digits, for example XY`);
	}
	return p;
}

export class NoBoardError extends Error {}

// What an agent is told when its repo has no board. A board is created only
// by the human, through the CLI or the web UI, because only the human picks
// the prefix.
export function noBoardMessage(res: Resolution | null): string {
	if (!res) return "There is no board here: this directory is not inside a git repository.";
	return `This repo has no board yet. Ask the human to create one: they run \`${CLI_COMMAND} init\` from inside this repo, which asks for the board's id prefix. Until then there is nothing to read or write.`;
}

// The board with `prefix` among the boards this environment reaches, as a
// process started by the board opens a board on a boards host, which has no
// directory on this machine: a held test run and the web UI's server.
export function boardByPrefix(prefix: string, env: Env = process.env): Board {
	const root = boardsStore(env);
	const config = root.listBoards().find((c) => c.prefix === prefix);
	if (!config) throw new Error(`No board ${prefix} among the boards this machine reaches`);
	return boardOf(root.board(config), config);
}

export function openBoard(cwd: string, env: Env = process.env): Board | null {
	const res = resolveBoard(cwd, env);
	if (!res?.found) return null;
	return { ...res.found, resolution: res };
}

export function requireBoard(cwd: string, env: Env = process.env): Board {
	const res = resolveBoard(cwd, env);
	if (!res?.found) throw new NoBoardError(noBoardMessage(res));
	return { ...res.found, resolution: res };
}

// Creates the board for the repo at cwd, in a directory named by the prefix
// the human gave. Only the CLI's init and the web UI call this; no
// agent-facing tool does.
// Throws unless cwd is in a git repository whose key has no board yet. The
// CLI calls this before asking for a prefix, so nobody types one for nothing.
export function assertCanCreate(cwd: string, env: Env = process.env): Resolution {
	const res = resolveBoard(cwd, env);
	if (!res) throw new NoBoardError(noBoardMessage(null));
	if (res.found) {
		throw new Error(`This repo already has a board, prefix ${res.found.config.prefix}, at ${res.found.store.location.dir}`);
	}
	return res;
}

export function createBoard(cwd: string, prefixInput: string, env: Env = process.env, source: Source = "cli"): Board {
	const prefix = normalisePrefix(prefixInput);
	const res = assertCanCreate(cwd, env);
	const root = boardsStore(env);
	const config: BoardConfig = { prefix, key: res.key.value, keyKind: res.key.kind, created: new Date().toISOString() };
	// The store claims the prefix, which fails when another board has it, and
	// writes config.yml last, since its presence is what makes a board exist.
	root.createBoard(config, source);
	const found = boardOf(root.board(config), config);
	return { ...found, resolution: { ...res, found } };
}
