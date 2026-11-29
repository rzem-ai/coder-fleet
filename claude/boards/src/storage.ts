import type { CardFile, NewCard } from "./cards.ts";
import type { ListName } from "./checklists.ts";
import type { BoardConfig } from "./config.ts";
import type { BoardEvent, LoggedEvent, Source } from "./events.ts";
import { boardsRoot, type Env } from "./paths.ts";
import { readRemoteSetting } from "./remote-setting.ts";
import { LocalBoards } from "./storage-local.ts";
import { RemoteBoards } from "./storage-remote.ts";

// The one way in to what a board keeps: every read and write of a board's
// directory goes through a BoardStore, and every read of the boards root
// through a BoardsStore. Nothing else in this package touches a board's
// directory; test/storage-boundary.test.ts fails when something does.
//
// Every method is meant to be callable across a network: its arguments and
// its result are plain data (strings, numbers, booleans, arrays, plain
// objects, Uint8Array for document bytes), and none takes a callback, a file
// handle or a path into the board's directory. Where today's code ran work
// under a lock, the work is an operation here, which the implementation
// performs atomically on its own side: a card change is a named
// CardMutation, numbering is allocateId, and the releases lock is held only
// inside claimRelease, finishRelease, restartVanishedRuns, holdRun and
// recordRun.
//
// No operation takes an environment: the caller's environment holds its
// secrets, and a remote implementation would send it to the host. The local
// implementation starts a release's test run with the environment of the
// process that opened the board (boardsStore's `env`), on the caller's side.
//
// Errors are thrown as they are today: a refused move as MoveRefused (by its
// name), a missing card as an Error whose message starts "No card ".
//
// Two implementations: the local filesystem, src/storage-local.ts, and a
// boards host's, over its service, src/storage-remote.ts.

// Where a board's parts are, for messages and the event trail only: never
// opened by anything outside the implementation. A remote implementation
// would give its host's locations.
export interface BoardLocation {
	dir: string;
	config: string;
	specs: string;
	runs: string;
	testRuns: string;
}

// The documents agents write beside the cards: specs/<issue>.md and the run
// articles under runs/. A name is one file name, letters, digits, `.`, `_`
// and `-`, never starting with a dot.
export type DocKind = "specs" | "runs";

// Every change the board makes to one card, by name, with what it needs.
// The implementation applies it to the card as it stands under the card's
// lock, so a change computed from the card never loses a concurrent one.
export type CardMutation =
	| { op: "edit"; title?: string; body?: string } // a title already trimmed and not empty
	| { op: "replace"; file: CardFile } // the whole frontmatter and body, column unchanged
	| { op: "move"; to: string; source: Source; forAction?: true; forLastTick?: true } // through the column rules
	| { op: "rank"; rank: number } // the card's place in Next
	| { op: "comment"; text: string; by: string }
	| { op: "add-actions"; texts: string[] } // texts already trimmed and not empty
	| { op: "tick-action"; n: number }
	| { op: "add-dependency"; on: string }
	| { op: "remove-dependency"; on: string }
	| { op: "add-item"; list: ListName; text: string } // text already trimmed and not empty
	| { op: "tick-item"; list: ListName; n: number }
	| { op: "untick-item"; list: ListName; n: number }
	| { op: "edit-item"; list: ListName; n: number; text: string } // text already trimmed and not empty
	| { op: "remove-item"; list: ListName; n: number };

export interface Mutated {
	file: CardFile; // the card as written
	event?: LoggedEvent; // the line the change appended to the trail, for a move
	last?: boolean; // for tick-action: the tick left no action open on a card in Blocked by Human
}

// The process running a release's test run on a board on a boards host, and
// the machine it runs on (src/machine.ts): its id, which is what is compared,
// and its hostname, for people.
export interface RunHolder {
	machine: string;
	name: string;
	pid: number;
}

// Who holds a waiting run, as the store sees it: `expired` when the holder
// has not renewed its lease within the lease's length, by the store's own
// clock, so machines whose clocks differ agree on it.
export interface RunLease {
	release: string;
	machine: string;
	name: string;
	pid: number;
	expired: boolean;
	renewedMsAgo: number;
}

// How a claimed release goes on, in the same atomic step as its claim.
export type ReleaseNext =
	| { finish: "failed" | "passed" | "untested" } // apply the result to its cards now
	| { startRun: true } // start its background test run on the store's machine
	// Its test run runs on the claiming machine, which has started `holder`
	// already: record the run as started there, held by it, with a lease the
	// holder renews.
	| { runOn: RunHolder; leaseMs: number };

export interface ReleaseResult {
	release: string;
	outcome: "passed" | "failed" | "not started";
	output: string; // the tail of the run's log
	reason?: string; // why the run never started, when it did not
}

export interface BoardStore {
	readonly location: BoardLocation;

	// config.yml, read afresh each time, so an edit counts at once.
	readConfig(): BoardConfig;
	writeConfig(config: BoardConfig): void;

	// Cards.
	cardExists(id: string): boolean;
	readCard(id: string): CardFile; // throws "No card <id> on this board"
	// Every card that parses, in id order, and each one that does not, by id.
	listCards(): { cards: CardFile[]; skipped: { id: string; message: string }[] };
	allocateId(parent?: string, actor?: string): string;
	createCard(spec: NewCard, actor?: string): CardFile; // into Draft, with a fresh id
	mutateCard(id: string, mutation: CardMutation, actor?: string): Mutated;
	deleteCard(id: string, source: Source, actor?: string): void;

	// The event trail: appended to, never rewritten.
	appendEvent(event: BoardEvent): LoggedEvent;
	readEvents(): LoggedEvent[];

	// Releases and the test gate. claimRelease appends `started`, a
	// release-started line, unless its tag object is claimed already, and
	// then goes on as `next` says; null when the tag was claimed. finished is
	// the release's result in a sentence, when `next` finished it.
	claimRelease(started: BoardEvent, next: ReleaseNext, actor?: string): { event: LoggedEvent; finished?: string } | null;
	// Applies a run's result to its release's cards, once: null when the
	// release is finished already.
	finishRelease(result: ReleaseResult, actor?: string): string | null;
	// Starts again each run whose process has gone without a result. A line
	// per restart.
	restartVanishedRuns(actor?: string): string[];

	// A run held on a machine (ReleaseNext's runOn), each step atomic under
	// the releases lock. holdRun renews the lease when `holder` holds it, or
	// takes the run over from `from` when `from` still holds it and is on the
	// holder's own machine, whose caller has seen its process gone, or its
	// lease has run out; a take appends test-run-started. False when the run
	// is not waiting or someone else holds it.
	holdRun(release: string, holder: RunHolder, leaseMs: number, from?: RunHolder): boolean;
	// Appends the run's test-run line, only while `holder` holds it; null
	// otherwise, when another took it over.
	recordRun(release: string, holder: RunHolder, result: BoardEvent): LoggedEvent | null;
	// Every run waiting on a holder, with its lease.
	runLeases(): RunLease[];

	// Test-run logs, test-runs/<release>.log: text, or a run's output byte
	// for byte. A held run's runner names itself as `holder`, and its output
	// is refused once it no longer holds the run, so a runner that lost its
	// claim writes nothing into the log of the one that took it over.
	appendRunLog(release: string, data: string | Uint8Array, holder?: RunHolder): void;
	readRunLog(release: string): string | null;

	// Specs and run articles.
	listDocs(kind: DocKind): string[];
	readDoc(kind: DocKind, name: string): Uint8Array | null;
	// Replaces the document whole, so a reader sees the old or the new; an
	// existing file keeps its mode.
	writeDoc(kind: DocKind, name: string, data: Uint8Array | string): void;
	// Appends to the document, making it when it is not there, in one
	// append-mode write: a progress log's line.
	appendDoc(kind: DocKind, name: string, data: Uint8Array | string): void;
}

// The boards root: every board on the machine, by prefix.
export interface BoardsStore {
	readonly location: string;
	// The config of every board there, by its prefix's order. A directory
	// whose config cannot be read, or names another prefix, is no board.
	listBoards(): BoardConfig[];
	// Claims the prefix, lays the board out and logs board-created. Throws
	// when the prefix is taken.
	createBoard(config: BoardConfig, source: Source): void;
	// A handle on one board; reads nothing.
	board(config: BoardConfig): BoardStore;
}

// The boards this environment reaches: the boards host's, through its
// service, while this machine's boards host setting is there
// (src/remote-setting.ts, src/storage-remote.ts); else the local root, whose
// boards keep `env` on this side to start test runs with. A setting that is
// there but refused throws: it never falls back to the local root.
export function boardsStore(env: Env = process.env): BoardsStore {
	const remote = readRemoteSetting(env);
	if (remote) return new RemoteBoards(remote, env);
	return new LocalBoards(boardsRoot(env), env);
}

// The boards on this machine's own disk, whatever the setting says: what the
// board service serves.
export function localBoardsStore(env: Env = process.env): BoardsStore {
	return new LocalBoards(boardsRoot(env), env);
}
