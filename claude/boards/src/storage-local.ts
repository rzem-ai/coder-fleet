import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Board } from "./board.ts";
import { type Card, type CardFile, checkFields, checkId, idPattern, type NewCard, parseCard, serialiseCard } from "./cards.ts";
import { FIRST_COLUMN } from "./columns.ts";
import type { BoardConfig } from "./config.ts";
import type { BoardEvent, LoggedEvent, Source } from "./events.ts";
import { withLock, writeAtomic } from "./lock.ts";
import { applyMutation } from "./mutations.ts";
import { type BoardPaths, boardPaths, type Env } from "./paths.ts";
import { claimedTags, finishReleaseNow, heldRunStarted, type ReleaseEvent, releases, restartVanishedNow, startRun } from "./releases.ts";
import type { BoardLocation, BoardStore, BoardsStore, CardMutation, DocKind, Mutated, ReleaseNext, ReleaseResult, RunHolder, RunLease } from "./storage.ts";

// The local filesystem implementation of src/storage.ts: a board is a
// directory under the boards root, laid out as LAYOUT in src/paths.ts says.
// This file is the only one that reads or writes a board's directory. Its
// locks are files under locks/ (src/lock.ts): one per card, ids.lock for
// numbering and releases.lock for the test gate, each taken with a 5 second
// wait and broken when its holder's process has gone or it is 30 seconds old.

// config.yml.
export function readConfigAt(paths: BoardPaths): BoardConfig {
	const cfg = Bun.YAML.parse(readFileSync(paths.config, "utf8")) as BoardConfig | null;
	if (!cfg || typeof cfg.prefix !== "string") throw new Error(`${paths.config} carries no prefix`);
	return cfg;
}

export function writeConfigAt(paths: BoardPaths, cfg: BoardConfig): void {
	writeFileSync(paths.config, `${Bun.YAML.stringify(cfg, null, 2).trimEnd()}\n`);
}

// events.log: one JSON object per line, each appended in a single
// append-mode write.
export function appendEventAt(paths: BoardPaths, ev: BoardEvent): LoggedEvent {
	const { time, ...rest } = ev;
	const logged: LoggedEvent = { time: time ?? new Date().toISOString(), ...rest };
	appendFileSync(paths.events, `${JSON.stringify(logged)}\n`);
	return logged;
}

export function readEventsAt(paths: BoardPaths): LoggedEvent[] {
	if (!existsSync(paths.events)) return [];
	return readFileSync(paths.events, "utf8")
		.split("\n")
		.filter((l) => l.trim())
		.map((l) => JSON.parse(l) as LoggedEvent);
}

// A test-run log, by the board's directory alone: the background run's last
// word when it cannot open the board at all.
export function appendRunLogAt(dir: string, release: string, data: string | Uint8Array): void {
	const testRuns = boardPaths(dir).testRuns;
	mkdirSync(testRuns, { recursive: true });
	appendFileSync(join(testRuns, `${segment(release, "run")}.log`), data);
}

// One file name inside a board's directory: no separator, no leading dot.
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function segment(name: string, what: string): string {
	if (!SEGMENT.test(name)) throw new Error(`"${name}" is not a ${what} name: use letters, digits, ".", "_" and "-", not starting with "."`);
	return name;
}

export function cardPath(board: Board, id: string): string {
	return join(board.paths.cards, `${checkId(board, id)}.md`);
}

export interface WriteOptions {
	actor?: string; // the session or agent, where known: named in the lock and the event
	// Logged once the card is written; a function is given the written card.
	event?: BoardEvent | ((written: CardFile) => BoardEvent | undefined);
	// Set only for a move (src/moves.ts), the one change to a card's column.
	// Any other write that would change it is refused.
	columnMove?: true;
}

interface StoredLease {
	machine: string;
	name: string;
	pid: number;
	renewed: number; // ms since the epoch, this machine's clock
	leaseMs: number;
}

function sameHolder(a: { machine: string; pid: number }, b: { machine: string; pid: number }): boolean {
	return a.machine === b.machine && a.pid === b.pid;
}

interface Ids {
	top: number; // the highest top-level number ever handed out
	sub: Record<string, number>; // per parent id, the highest sub-issue number ever handed out
}

function compareIds(a: string, b: string): number {
	const na = a.slice(a.indexOf("-") + 1).split(".").map(Number);
	const nb = b.slice(b.indexOf("-") + 1).split(".").map(Number);
	for (let i = 0; i < Math.max(na.length, nb.length); i++) {
		const d = (na[i] ?? -1) - (nb[i] ?? -1);
		if (d) return d;
	}
	return 0;
}

export class LocalStore implements BoardStore {
	readonly location: BoardLocation;
	// The environment of the process that opened the board, kept on this
	// side: a release's test run is started with it, and no operation takes
	// one. A true private field, so serialising a store or a board never
	// carries it.
	readonly #env: Env;

	constructor(
		readonly paths: BoardPaths,
		readonly config: BoardConfig,
		env: Env = process.env,
	) {
		this.#env = env;
		const { dir, config: cfg, specs, runs, testRuns } = paths;
		this.location = { dir, config: cfg, specs, runs, testRuns };
	}

	// The board as the domain code takes it, for the work done on this side.
	private board(): Board {
		return { paths: this.paths, config: this.config, store: this };
	}

	readConfig(): BoardConfig {
		return readConfigAt(this.paths);
	}

	writeConfig(config: BoardConfig): void {
		writeConfigAt(this.paths, config);
	}

	// Cards. The per-card lock every writer of a card holds, and the
	// board-wide one that hands out numbers.
	private cardFile(id: string): string {
		return cardPath(this.board(), id);
	}

	private cardLock(id: string): string {
		return join(this.paths.locks, `${checkId(this.board(), id)}.lock`);
	}

	private cardIds(): string[] {
		const re = idPattern(this.config.prefix);
		return readdirSync(this.paths.cards)
			.filter((f) => f.endsWith(".md"))
			.map((f) => f.slice(0, -3))
			.filter((id) => re.test(id));
	}

	cardExists(id: string): boolean {
		return existsSync(this.cardFile(id));
	}

	readCard(id: string): CardFile {
		const p = this.cardFile(id);
		if (!existsSync(p)) throw new Error(`No card ${id} on this board`);
		return parseCard(readFileSync(p, "utf8"), id);
	}

	listCards(): { cards: CardFile[]; skipped: { id: string; message: string }[] } {
		const cards: CardFile[] = [];
		const skipped: { id: string; message: string }[] = [];
		for (const id of this.cardIds().sort(compareIds)) {
			try {
				cards.push(this.readCard(id));
			} catch (e) {
				skipped.push({ id, message: (e as Error).message });
			}
		}
		return { cards, skipped };
	}

	private readIds(): Ids {
		if (!existsSync(this.paths.ids)) return { top: 0, sub: {} };
		const raw = JSON.parse(readFileSync(this.paths.ids, "utf8")) as Partial<Ids>;
		return { top: raw.top ?? 0, sub: raw.sub ?? {} };
	}

	// Hands out the next id: the next top-level number, or the next sub-issue
	// number under `parent`. ids.json keeps the highest number ever handed
	// out, so a deleted card's number is never handed out again; a card file
	// present with a higher number (one written by hand) is also stepped over.
	// This is a read-modify-write of ids.json, so all of it runs under the
	// board-wide numbering lock.
	allocateId(parent?: string, actor?: string): string {
		return withLock(join(this.paths.locks, "ids.lock"), `The numbering of ${this.config.prefix}'s cards`, actor, () => this.allocateUnlocked(parent));
	}

	private allocateUnlocked(parent?: string): string {
		const ids = this.readIds();
		const present = this.cardIds();
		const { prefix } = this.config;
		let id: string;
		if (parent) {
			checkId(this.board(), parent);
			if (!this.cardExists(parent)) throw new Error(`No card ${parent} on this board to file a sub-issue under`);
			const child = new RegExp(`^${parent.replace(/\./g, "\\.")}\\.([1-9][0-9]*)$`);
			const seen = present.map((p) => Number(child.exec(p)?.[1] ?? 0));
			const n = Math.max(ids.sub[parent] ?? 0, ...seen) + 1;
			ids.sub[parent] = n;
			id = `${parent}.${n}`;
		} else {
			const top = idPattern(prefix);
			const seen = present.map((p) => {
				const m = top.exec(p);
				return m && !m[2] ? Number(m[1]) : 0;
			});
			const n = Math.max(ids.top, ...seen) + 1;
			ids.top = n;
			id = `${prefix}-${n}`;
		}
		writeAtomic(this.paths.ids, `${JSON.stringify(ids)}\n`);
		return id;
	}

	createCard(spec: NewCard, actor?: string): CardFile {
		const title = spec.title.trim();
		if (!title) throw new Error("A card needs a title");
		const id = this.allocateId(spec.parent, actor);
		const now = new Date().toISOString();
		// id and title lead the frontmatter, and no extra field can replace
		// them. Every card is filed into Draft, whatever the fields say.
		const card: Card = Object.assign({ id, title }, spec.fields, { id, title, column: FIRST_COLUMN }, spec.parent ? { parent: spec.parent } : {}, {
			created: now,
			updated: now,
		});
		checkFields(id, card, spec.fields ?? {});
		const file: CardFile = { card, body: spec.body ?? "" };
		// Exclusive: a fresh id never lands on an existing file.
		writeAtomic(this.cardFile(id), serialiseCard(file), true);
		return file;
	}

	// Changes a card under its lock: reads it, applies `change`, and writes
	// the result atomically, so a reader sees the old card or the new one. The
	// card file is the source of truth, so it is written first and the event,
	// if any, is appended after; a crash between the two leaves the card
	// changed and the log without that line. This is the local side's own
	// primitive, under every mutateCard; a closure never crosses the
	// interface, so nothing but this file and the tests call it.
	update(id: string, change: (file: CardFile) => CardFile, opts: WriteOptions = {}): CardFile {
		return withLock(this.cardLock(id), `Card ${id}`, opts.actor, () => {
			const before = this.readCard(id);
			const next = change(before);
			if (!opts.columnMove && next.card.column !== before.card.column) {
				throw new Error(`Card ${id}'s column changes only through a move`);
			}
			const card = { ...next.card, id, updated: new Date().toISOString() };
			checkFields(id, card, before.card);
			const written = { card, body: next.body };
			writeAtomic(this.cardFile(id), serialiseCard(written));
			const ev = typeof opts.event === "function" ? opts.event(written) : opts.event;
			if (ev) this.appendEvent({ ...ev, card: id, ...(opts.actor ? { actor: opts.actor } : {}) });
			return written;
		});
	}

	mutateCard(id: string, mutation: CardMutation, actor?: string): Mutated {
		const board = this.board();
		let applied: ReturnType<typeof applyMutation> | undefined;
		const file = this.update(
			id,
			(f) => {
				applied = applyMutation(board, id, f, mutation, actor);
				return applied.file;
			},
			{ actor, ...(mutation.op === "move" ? { columnMove: true as const } : {}), event: () => applied?.event },
		);
		return { file, ...(applied?.event ? { event: applied.event } : {}), ...(applied?.last !== undefined ? { last: applied.last } : {}) };
	}

	// Deletes a card's file and logs the deletion. The card's sub-issues are
	// left as they are. A card whose file does not parse can still be
	// deleted; its log line then carries the id alone, with no title.
	deleteCard(id: string, source: Source, actor?: string): void {
		withLock(this.cardLock(id), `Card ${id}`, actor, () => {
			const p = this.cardFile(id);
			if (!existsSync(p)) throw new Error(`No card ${id} on this board`);
			let title: string | undefined;
			try {
				title = parseCard(readFileSync(p, "utf8"), id).card.title;
			} catch {
				title = undefined;
			}
			unlinkSync(p);
			this.appendEvent({
				event: "card-deleted",
				source,
				card: id,
				...(title !== undefined ? { title } : {}),
				...(actor ? { actor } : {}),
			});
		});
	}

	appendEvent(event: BoardEvent): LoggedEvent {
		return appendEventAt(this.paths, event);
	}

	readEvents(): LoggedEvent[] {
		return readEventsAt(this.paths);
	}

	// The board-wide releases lock, so two hooks never claim the same tag or
	// finish the same release, and a claimed run is started before anyone
	// looks for a vanished one.
	private releasesLocked<T>(actor: string | undefined, fn: (board: Board) => T): T {
		return withLock(join(this.paths.locks, "releases.lock"), `The releases of ${this.config.prefix}`, actor, () => fn(this.board()));
	}

	claimRelease(started: BoardEvent, next: ReleaseNext, actor?: string): { event: LoggedEvent; finished?: string } | null {
		return this.releasesLocked(actor, (board) => {
			if (claimedTags(board).has(String(started.tagObject))) return null;
			const rel = this.appendEvent(started) as ReleaseEvent;
			if ("finish" in next) {
				const outcome = next.finish === "failed" ? "failed" : "passed";
				return { event: rel, finished: finishReleaseNow(board, rel, outcome, "", actor, undefined, next.finish === "untested") };
			}
			if ("runOn" in next) {
				this.writeLease(rel.release, next.runOn, next.leaseMs);
				this.appendEvent(heldRunStarted(board, rel, next.runOn, actor));
				return { event: rel };
			}
			startRun(board, rel, this.#env, false, actor);
			return { event: rel };
		});
	}

	finishRelease(result: ReleaseResult, actor?: string): string | null {
		return this.releasesLocked(actor, (board) => {
			const { started, finished } = releases(board);
			if (finished.has(result.release)) return null;
			const rel = started.find((e) => e.release === result.release && e.run === result.release);
			if (!rel) throw new Error(`No release ${result.release} waiting on a run on ${this.config.prefix}`);
			const said = finishReleaseNow(board, rel, result.outcome, result.output, actor, result.reason);
			this.dropLease(result.release);
			return said;
		});
	}

	// A held run's lease: test-runs/<release>.lease, its holder and when the
	// holder last renewed it, by this machine's clock.
	private leaseFile(release: string): string {
		return join(this.paths.testRuns, `${segment(release, "run")}.lease`);
	}

	private readLease(release: string): StoredLease | null {
		try {
			const l = JSON.parse(readFileSync(this.leaseFile(release), "utf8")) as StoredLease;
			return typeof l.machine === "string" && typeof l.pid === "number" && typeof l.renewed === "number" && typeof l.leaseMs === "number" ? l : null;
		} catch {
			return null;
		}
	}

	private writeLease(release: string, holder: RunHolder, leaseMs: number): void {
		mkdirSync(this.paths.testRuns, { recursive: true });
		const lease: StoredLease = { machine: holder.machine, name: holder.name, pid: holder.pid, renewed: Date.now(), leaseMs };
		writeAtomic(this.leaseFile(release), `${JSON.stringify(lease)}\n`);
	}

	private dropLease(release: string): void {
		try {
			unlinkSync(this.leaseFile(release));
		} catch {}
	}

	holdRun(release: string, holder: RunHolder, leaseMs: number, from?: RunHolder): boolean {
		return this.releasesLocked(undefined, (board) => {
			const { started, finished } = releases(board);
			const rel = started.find((e) => e.release === release && e.run === release);
			if (!rel || finished.has(release)) return false;
			const lease = this.readLease(release);
			if (!lease) return false;
			if (sameHolder(lease, holder)) {
				this.writeLease(release, holder, leaseMs);
				return true;
			}
			if (!from || !sameHolder(lease, from)) return false;
			// Another machine's run is taken only once its lease has run out:
			// only its own machine can tell its process has gone.
			const elsewhere = from.machine !== holder.machine;
			if (elsewhere && Date.now() - lease.renewed < lease.leaseMs) return false;
			this.writeLease(release, holder, leaseMs);
			this.appendEvent(heldRunStarted(board, rel, holder, undefined, elsewhere ? { restart: true, takenFrom: lease.name } : { restart: true }));
			return true;
		});
	}

	recordRun(release: string, holder: RunHolder, result: BoardEvent): LoggedEvent | null {
		return this.releasesLocked(undefined, () => {
			const lease = this.readLease(release);
			if (!lease || !sameHolder(lease, holder)) return null;
			const { time: _t, ...rest } = result;
			return this.appendEvent({ ...rest, event: "test-run", source: "hook", run: release, release, machine: holder.machine, machineName: holder.name });
		});
	}

	runLeases(): RunLease[] {
		const { started, finished } = releases(this.board());
		const now = Date.now();
		return started.flatMap((rel) => {
			if (rel.run !== rel.release || finished.has(rel.release)) return [];
			const l = this.readLease(rel.release);
			if (!l) return [];
			const ago = Math.max(0, now - l.renewed);
			return [{ release: rel.release, machine: l.machine, name: typeof l.name === "string" ? l.name : "unnamed", pid: l.pid, expired: ago >= l.leaseMs, renewedMsAgo: ago }];
		});
	}

	restartVanishedRuns(actor?: string): string[] {
		return this.releasesLocked(actor, (board) => restartVanishedNow(board, this.#env, actor));
	}

	appendRunLog(release: string, data: string | Uint8Array, holder?: RunHolder): void {
		if (!holder) {
			appendRunLogAt(this.paths.dir, release, data);
			return;
		}
		// The check and the append under the releases lock that holdRun takes,
		// so no takeover lands between them.
		this.releasesLocked(undefined, () => {
			const lease = this.readLease(release);
			if (!lease || !sameHolder(lease, holder)) throw new Error(`Run ${release} is no longer held by ${holder.name} (process ${holder.pid}), so its output was not kept`);
			appendRunLogAt(this.paths.dir, release, data);
		});
	}

	// Null when there is no such log, a name that could not be one included.
	readRunLog(release: string): string | null {
		if (!SEGMENT.test(release)) return null;
		const p = join(this.paths.testRuns, `${release}.log`);
		return existsSync(p) ? readFileSync(p, "utf8") : null;
	}

	private docDir(kind: DocKind): string {
		if (kind !== "specs" && kind !== "runs") throw new Error(`"${String(kind)}" is not a kind of document: use specs or runs`);
		return this.paths[kind];
	}

	private docPath(kind: DocKind, name: string): string {
		return join(this.docDir(kind), segment(name, "document"));
	}

	listDocs(kind: DocKind): string[] {
		const dir = this.docDir(kind);
		if (!existsSync(dir)) return [];
		return readdirSync(dir, { withFileTypes: true })
			.filter((d) => d.isFile() && !d.name.startsWith("."))
			.map((d) => d.name)
			.sort();
	}

	readDoc(kind: DocKind, name: string): Uint8Array | null {
		const p = this.docPath(kind, name);
		try {
			if (!statSync(p).isFile()) return null;
		} catch {
			return null;
		}
		return readFileSync(p);
	}

	// Through a temporary file beside it, made 0600 and then given the old
	// file's mode, so a failure at any point leaves the old file whole.
	writeDoc(kind: DocKind, name: string, data: Uint8Array | string): void {
		const p = this.docPath(kind, name);
		mkdirSync(dirname(p), { recursive: true });
		let mode: number | null = null;
		try {
			mode = statSync(p).mode & 0o7777;
		} catch {}
		const tmp = join(dirname(p), `.${basename(p)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
		try {
			writeFileSync(tmp, data, mode === null ? { flag: "wx" } : { flag: "wx", mode: 0o600 });
			if (mode !== null) chmodSync(tmp, mode);
			renameSync(tmp, p);
		} catch (e) {
			try {
				unlinkSync(tmp);
			} catch {}
			throw e;
		}
	}

	appendDoc(kind: DocKind, name: string, data: Uint8Array | string): void {
		const p = this.docPath(kind, name);
		mkdirSync(dirname(p), { recursive: true });
		appendFileSync(p, data);
	}
}

// The board in `dir`, opened by its directory, as the background test run
// and the web UI's server open it.
export function openLocalBoard(dir: string, env: Env = process.env): Board {
	const paths = boardPaths(dir);
	const config = readConfigAt(paths);
	return { paths, config, store: new LocalStore(paths, config, env) };
}

// The board behind `store`: with its local layout when it is on this
// machine, and without one when it is a boards host's.
export function boardOf(store: BoardStore, config: BoardConfig): Board {
	return store instanceof LocalStore ? { paths: store.paths, config, store } : { config, store };
}

// The local primitive behind a board, for updateCard.
export function localStore(board: Board): LocalStore {
	if (!(board.store instanceof LocalStore)) throw new Error(`The board ${board.config.prefix} is not on this machine, so it takes only named card changes`);
	return board.store;
}

// The boards root. A board's directory is named by its prefix; it is a
// board when it holds a config.yml whose prefix is the directory's name. One
// whose config cannot be read is skipped, so a broken board elsewhere never
// stops this repo's. There is no index: every listing reads the configs, so
// nothing can go stale.
export class LocalBoards implements BoardsStore {
	// Handed to each board's store; a true private field, as there.
	readonly #env: Env;

	constructor(
		readonly location: string,
		env: Env = process.env,
	) {
		this.#env = env;
	}

	listBoards(): BoardConfig[] {
		if (!existsSync(this.location)) return [];
		const out: BoardConfig[] = [];
		for (const name of readdirSync(this.location).sort()) {
			const paths = boardPaths(join(this.location, name));
			if (!existsSync(paths.config)) continue;
			try {
				const config = readConfigAt(paths);
				if (config.prefix === name) out.push(config);
			} catch {
				// unreadable: not a board a listing can use
			}
		}
		return out;
	}

	createBoard(config: BoardConfig, source: Source): void {
		const { prefix } = config;
		mkdirSync(this.location, { recursive: true });
		const paths = boardPaths(join(this.location, segment(prefix, "board prefix")));
		// Not recursive: the directory is the claim on the prefix, and a second
		// board asking for it fails here, whoever made the first.
		try {
			mkdirSync(paths.dir);
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
			let owner = "";
			try {
				owner = ` for ${readConfigAt(paths).key}`;
			} catch {}
			throw new Error(`The prefix ${prefix} is taken: a board already exists at ${paths.dir}${owner}. Choose another prefix.`);
		}
		for (const d of [paths.cards, paths.specs, paths.runs, paths.locks, paths.testRuns]) mkdirSync(d);
		writeFileSync(paths.ids, `${JSON.stringify({ top: 0, sub: {} })}\n`);
		// config.yml is written last: its presence is what makes a board exist.
		writeConfigAt(paths, config);
		appendEventAt(paths, { event: "board-created", source, prefix, key: config.key });
	}

	board(config: BoardConfig): BoardStore {
		return new LocalStore(boardPaths(join(this.location, segment(config.prefix, "board prefix"))), config, this.#env);
	}
}
