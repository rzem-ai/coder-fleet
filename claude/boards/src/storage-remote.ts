import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";
import type { CardFile, NewCard } from "./cards.ts";
import type { BoardConfig } from "./config.ts";
import type { BoardEvent, LoggedEvent, Source } from "./events.ts";
import { type Env, privateStateDir } from "./paths.ts";
import { RemoteRefused, type RemoteSetting } from "./remote-setting.ts";
import { decodeBytes, encodeData, isEncodedBytes, PREFIX_ROUTE, rebuildError } from "./service-protocol.ts";
import type { BoardLocation, BoardStore, BoardsStore, CardMutation, DocKind, Mutated, ReleaseNext, ReleaseResult, RunHolder, RunLease } from "./storage.ts";

// The second implementation of src/storage.ts: the boards of a boards host,
// reached through its service (src/service.ts, protocol version 1 in
// src/service-protocol.ts). boardsStore returns it while the machine's boards
// host setting (src/remote-setting.ts) is there.
//
// The interface is synchronous and so is this: each call is one HTTP request
// made by a worker thread while this thread waits on a SharedArrayBuffer with
// Atomics.wait, and the answer is taken off a MessageChannel with
// receiveMessageOnPort. Every caller stays as it is. The token goes to the
// worker in memory and from it only in the Authorization header: never in a
// URL, on a command line, in an environment variable, a log, the cache or a
// message.
//
// Timeouts are short, so an unreachable host never holds a hook past its
// limit: 2 seconds to connect and 6 more for the answer, unless
// BOARDS_REMOTE_CONNECT_TIMEOUT_MS or BOARDS_REMOTE_TIMEOUT_MS says otherwise.
// A refused connection is tried twice more. Once the host has failed to
// answer, this process treats it as unreachable for OFFLINE_MS without asking
// again, so a hook that makes many calls pays the wait once.
//
// Reads: every one that succeeds is kept, with its time, in the private state
// directory, under remote-cache/<host>/<board>/, the last copy. When the host
// cannot be reached a read is answered from there, and lastCopyNotice says how
// old it is, for the CLI, the MCP tools, the hooks and the status lines to
// show. The cache is never written back and never opened as a board.
//
// Writes: never retried once sent, and never made anywhere but the host. One
// the host cannot be reached for is refused with RemoteUnreachable, naming the
// host and the address tried; one whose connection failed after it was sent
// is RemoteWriteUnknown, since the host may have made it. Nothing is ever
// written to a board's directory on this machine.
//
// Releases: a release's test run on a board on a host runs on the machine
// that claimed it (src/releases.ts), so claimRelease never asks the host to
// start one (`startRun` is refused here), and restartVanishedRuns, which
// judges runs by a pid on the store's machine, is never asked of the host.

export class RemoteUnreachable extends Error {}

const HELD_ONLY = "A board on a boards host runs a release's test run on the machine that claims it, so the host is never asked to start or restart one itself.";
export class RemoteWriteUnknown extends Error {}

const OFFLINE_MS = 15_000;
const DEFAULT_CONNECT_MS = 2_000;
const DEFAULT_RESPONSE_MS = 6_000;
const RETRIES = 2;

// ---- the transport -------------------------------------------------------

interface Request {
	url: string;
	token: string;
	body: string;
	probe: boolean; // connect first and alone, so a failure to connect is known to have sent nothing
	connectMs: number;
	responseMs: number;
	retries: number;
}

type Reply = { kind: "answer"; status: number; text: string } | { kind: "not-sent"; why: string } | { kind: "unknown"; why: string };

// The worker, run from this text so the compiled binary needs no file of its
// own for it. It never logs, and a failure's description is made from its
// code alone, so nothing it says carries a header.
const WORKER = `
const { parentPort } = require("node:worker_threads");
const net = require("node:net");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NOT_SENT = { ECONNREFUSED: "the connection was refused", ENOTFOUND: "its name does not resolve", EAI_AGAIN: "its name does not resolve", EHOSTUNREACH: "there is no route to it", ENETUNREACH: "there is no route to it", EADDRNOTAVAIL: "there is no route to it" };
function connectOnly(u, ms) {
	return new Promise((resolve) => {
		let done = false;
		const end = (why) => { if (done) return; done = true; clearTimeout(t); s.destroy(); resolve(why); };
		const s = net.connect({ host: u.hostname.replace(/^\\[|\\]$/g, ""), port: Number(u.port) });
		const t = setTimeout(() => end("it did not accept a connection within " + ms / 1000 + " s"), ms);
		s.once("connect", () => end(null));
		s.once("error", (e) => end(NOT_SENT[e && e.code] || "the connection failed" + (e && e.code ? " (" + e.code + ")" : "")));
	});
}
async function handle(r) {
	const u = new URL(r.url);
	for (let attempt = 0; ; attempt++) {
		if (r.probe) {
			const why = await connectOnly(u, r.connectMs);
			if (why) {
				if (why === NOT_SENT.ECONNREFUSED && attempt < r.retries) { await sleep(150 * (attempt + 1)); continue; }
				return { kind: "not-sent", why };
			}
		}
		try {
			const res = await fetch(r.url, {
				method: "POST",
				headers: { authorization: "Bearer " + r.token, "content-type": "application/json" },
				body: r.body,
				keepalive: false,
				redirect: "error",
				signal: AbortSignal.timeout(r.connectMs + r.responseMs),
			});
			return { kind: "answer", status: res.status, text: await res.text() };
		} catch (e) {
			const code = e && e.code;
			if (code === "ECONNREFUSED" && attempt < r.retries) { await sleep(150 * (attempt + 1)); continue; }
			if (NOT_SENT[code]) return { kind: "not-sent", why: NOT_SENT[code] };
			if (e && (e.name === "TimeoutError" || e.name === "AbortError")) return { kind: "unknown", why: "it did not answer within " + (r.connectMs + r.responseMs) / 1000 + " s" };
			return { kind: "unknown", why: code === "ECONNRESET" ? "the connection was reset" : "the connection failed" + (typeof code === "string" ? " (" + code + ")" : "") };
		}
	}
}
parentPort.on("message", async ({ port, flag, req }) => {
	let out;
	try {
		out = await handle(req);
	} catch {
		out = { kind: "unknown", why: "the request failed on this machine" };
	}
	port.postMessage(out);
	port.close();
	Atomics.store(flag, 0, 1);
	Atomics.notify(flag, 0);
});
`;

let worker: Worker | null = null;

function theWorker(): Worker {
	if (!worker) {
		worker = new Worker(WORKER, { eval: true });
		// A process never stays up for its transport.
		worker.unref();
	}
	return worker;
}

// The shortest limit a hook calling the store runs under (hooks.json:
// PreToolUse and SubagentStart, 20 s), less room for the rest of the hook.
export const BACKSTOP_CAP_MS = 15_000;

// How long a caller waits on the worker before giving it up: the longest a
// request can rightly take (a connect alone, the retries' pauses, then the
// request's whole timeout), a second more, and never past BACKSTOP_CAP_MS,
// whatever the timeouts are set to.
export function backstopMs(connectMs: number, responseMs: number, retries: number = RETRIES): number {
	let pauses = 0;
	for (let i = 1; i <= retries; i++) pauses += 150 * i;
	return Math.min(BACKSTOP_CAP_MS, connectMs + pauses + connectMs + responseMs + 1_000);
}

function send(req: Request): Reply {
	const w = theWorker();
	const { port1, port2 } = new MessageChannel();
	const flag = new Int32Array(new SharedArrayBuffer(4));
	w.postMessage({ port: port2, flag, req }, [port2]);
	// The worker's own timeouts end every request; this one is the backstop
	// for a worker that never answers at all.
	const budget = backstopMs(req.connectMs, req.responseMs, req.retries);
	const waited = Atomics.wait(flag, 0, 0, budget);
	const got = receiveMessageOnPort(port1);
	port1.close();
	if (waited === "timed-out" || !got) {
		void w.terminate();
		worker = null;
		return { kind: "unknown", why: `it did not answer within ${Math.round(budget / 1000)} s` };
	}
	return got.message as Reply;
}

function ms(env: Env, name: string, fallback: number): number {
	const v = env[name];
	return v && /^[1-9][0-9]{0,6}$/.test(v) ? Number(v) : fallback;
}

// ---- this process's view of each host -------------------------------------

// The hosts this process has had an answer from, so a read skips the
// separate connect; and the ones it found unreachable, until when, and why.
const contacted = new Set<string>();
const offline = new Map<string, { until: number; why: string }>();

// The oldest last copy this process has shown since the notice was last
// taken, per host.
const shownCopies = new Map<string, { host: string; url: string; why: string; time: number }>();

export function formatAge(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return s === 1 ? "1 second" : `${s} seconds`;
	const m = Math.round(s / 60);
	if (m < 60) return m === 1 ? "1 minute" : `${m} minutes`;
	const h = Math.round(m / 60);
	if (h < 48) return h === 1 ? "1 hour" : `${h} hours`;
	const d = Math.round(h / 24);
	return `${d} days`;
}

export function shortAge(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s}s`;
	if (s < 3600) return `${Math.round(s / 60)}m`;
	if (s < 48 * 3600) return `${Math.round(s / 3600)}h`;
	return `${Math.round(s / 86400)}d`;
}

// What a human or a session is told when this process has shown a last
// copy: the host, the address, why, and the copy's age. Null when every read
// was the host's own answer.
export function lastCopyNotice(now = Date.now()): string | null {
	const lines = [...shownCopies.values()].map(
		(c) =>
			`The boards host ${c.host} can't be reached at ${c.url} (${c.why}), so this shows the last copy of the board fetched from it, ${formatAge(now - c.time)} old. Nothing can be written to the board until the host answers again.`,
	);
	return lines.length ? lines.join("\n") : null;
}

// The notice, once: a long-lived process (the MCP server) takes it per call.
export function takeLastCopyNotice(now = Date.now()): string | null {
	const n = lastCopyNotice(now);
	shownCopies.clear();
	return n;
}

export interface RemoteState {
	host: string;
	url: string;
	unreachable: boolean; // this process found it so, lately
	lastCopyMs: number | null; // the age of the oldest last copy shown, when one was
}

// ---- the client ----------------------------------------------------------

type Route = "store" | string; // "store", or a board's prefix

function hostKey(url: string): string {
	return url.replace(/^[a-z]+:\/\//, "").replace(/[^A-Za-z0-9.-]/g, "_");
}

interface Cached {
	time: number;
	result: unknown;
}

export class RemoteClient {
	readonly url: string;
	readonly host: string;
	// A true private field, so serialising the client or a store never
	// carries the token.
	readonly #token: string;

	constructor(
		setting: RemoteSetting,
		readonly env: Env,
	) {
		this.url = setting.url;
		this.host = setting.host;
		this.#token = setting.token;
	}

	state(): RemoteState {
		const down = offline.get(this.url);
		const shown = shownCopies.get(this.url);
		return { host: this.host, url: this.url, unreachable: !!down && down.until > Date.now(), lastCopyMs: shown ? Date.now() - shown.time : null };
	}

	// A board's prefix comes from the host (its listBoards), so it is checked
	// against the board's own rule before it goes into a URL or a path here.
	private route(route: Route): string {
		if (route === "store") return route;
		if (!PREFIX_ROUTE.test(route)) throw new Error(`The boards host ${this.host} at ${this.url} named a board "${route.slice(0, 40)}", which is not a board prefix, so it was not reached`);
		return route;
	}

	private path(route: Route, op: string): string {
		return route === "store" ? `${this.url}/v1/store/${op}` : `${this.url}/v1/boards/${this.route(route)}/${op}`;
	}

	private request(route: Route, op: string, args: unknown[], probe: boolean): Reply {
		return send({
			url: this.path(route, op),
			token: this.#token,
			body: JSON.stringify({ args }),
			probe,
			connectMs: ms(this.env, "BOARDS_REMOTE_CONNECT_TIMEOUT_MS", DEFAULT_CONNECT_MS),
			responseMs: ms(this.env, "BOARDS_REMOTE_TIMEOUT_MS", DEFAULT_RESPONSE_MS),
			retries: RETRIES,
		});
	}

	// The answer's result, or the error the host gave, rebuilt.
	private answer(reply: { status: number; text: string }, op: string): unknown {
		contacted.add(this.url);
		offline.delete(this.url);
		if (reply.status === 401) {
			throw new RemoteRefused(
				`The boards host ${this.host} at ${this.url} refused this machine's token, so the board was not reached. Copy the host's current token and run \`boards remote set ${this.url}\` again, in your own terminal.`,
				`${this.host} refused this machine's token`,
			);
		}
		let body: { result?: unknown; error?: { name?: unknown; message?: unknown } };
		try {
			body = JSON.parse(reply.text);
		} catch {
			throw new Error(`The boards host ${this.host} at ${this.url} answered ${op} with status ${reply.status}, not as a board service answers`);
		}
		if (reply.status === 200 && body && "result" in body) return body.result;
		const err = body?.error;
		if (err && typeof err.message === "string") throw rebuildError({ name: typeof err.name === "string" ? err.name : "Error", message: err.message });
		throw new Error(`The boards host ${this.host} at ${this.url} answered ${op} with status ${reply.status}`);
	}

	private down(why: string): void {
		offline.set(this.url, { until: Date.now() + OFFLINE_MS, why });
	}

	private downNow(): string | null {
		const d = offline.get(this.url);
		return d && d.until > Date.now() ? d.why : null;
	}

	// ---- the last copy ----

	private cacheFile(route: Route, op: string, args: unknown[]): string {
		const name = args.length ? `${op}-${createHash("sha256").update(JSON.stringify(args)).digest("hex").slice(0, 16)}` : op;
		return join(privateStateDir(this.env), "remote-cache", hostKey(this.url), route === "store" ? "_store" : this.route(route), `${name}.json`);
	}

	private keep(route: Route, op: string, args: unknown[], result: unknown): void {
		try {
			const file = this.cacheFile(route, op, args);
			mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
			const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
			try {
				writeFileSync(tmp, JSON.stringify({ time: Date.now(), op, args, result }), { mode: 0o600, flag: "wx" });
				renameSync(tmp, file);
			} catch (e) {
				try {
					unlinkSync(tmp);
				} catch {}
				throw e;
			}
		} catch {
			// A copy not kept costs only the next outage's read.
		}
	}

	private kept(route: Route, op: string, args: unknown[]): Cached | null {
		try {
			const c = JSON.parse(readFileSync(this.cacheFile(route, op, args), "utf8")) as Cached;
			return typeof c.time === "number" ? c : null;
		} catch {
			return null;
		}
	}

	private shown(c: Cached, why: string): unknown {
		const was = shownCopies.get(this.url);
		if (!was || c.time < was.time) shownCopies.set(this.url, { host: this.host, url: this.url, why, time: c.time });
		return c.result;
	}

	// The last copy of a read, or RemoteUnreachable when there is none. A
	// card's read falls back to the last copy of the whole list, when that is
	// newer.
	private lastCopy(route: Route, op: string, args: unknown[], why: string): unknown {
		const own = this.kept(route, op, args);
		if ((op === "readCard" || op === "cardExists") && route !== "store") {
			const list = this.kept(route, "listCards", []);
			if (list && (!own || list.time > own.time)) {
				const found = (list.result as { cards?: CardFile[] })?.cards?.find((f) => f.card.id === args[0]);
				if (op === "cardExists") return this.shown({ time: list.time, result: !!found }, why);
				if (found) return this.shown({ time: list.time, result: found }, why);
			}
		}
		if (own) return this.shown(own, why);
		throw new RemoteUnreachable(`The boards host ${this.host} can't be reached at ${this.url} (${why}), and this machine has no copy of what was asked for (${op}) fetched before, so there is nothing to show.`);
	}

	// ---- reads and writes ----

	read(route: Route, op: string, args: unknown[] = []): unknown {
		this.route(route);
		const was = this.downNow();
		if (was) return this.lastCopy(route, op, args, was);
		const reply = this.request(route, op, args, !contacted.has(this.url));
		if (reply.kind !== "answer") {
			this.down(reply.why);
			return this.lastCopy(route, op, args, reply.why);
		}
		const result = this.answer(reply, op);
		this.keep(route, op, args, result);
		return result;
	}

	write(route: Route, op: string, args: unknown[] = []): unknown {
		this.route(route);
		const what = route === "store" ? op : `${op} on ${route}`;
		const was = this.downNow();
		if (was) throw this.unreachable(was, what);
		const reply = this.request(route, op, args, true);
		if (reply.kind === "not-sent") {
			this.down(reply.why);
			throw this.unreachable(reply.why, what);
		}
		if (reply.kind === "unknown") {
			this.down(reply.why);
			throw new RemoteWriteUnknown(
				`The boards host ${this.host} at ${this.url} was sent ${what}, but ${reply.why}, so this machine can't tell whether it was made. It was not tried again; read the board before trying it again.`,
			);
		}
		return this.answer(reply, op);
	}

	// Whether the host answers and takes the token, asked afresh: nothing
	// kept, no last copy, and no memory of an earlier failure.
	check(): { ok: true; boards: string[] } | { ok: false; refused: boolean; why: string } {
		offline.delete(this.url);
		const reply = this.request("store", "listBoards", [], true);
		if (reply.kind !== "answer") return { ok: false, refused: false, why: reply.why };
		if (reply.status === 401) return { ok: false, refused: true, why: "it refused the token" };
		try {
			const boards = this.answer(reply, "listBoards") as BoardConfig[];
			return { ok: true, boards: boards.map((b) => b.prefix) };
		} catch (e) {
			return { ok: false, refused: false, why: (e as Error).message };
		}
	}

	// When the newest last copy of anything from this host was fetched, or
	// null when there is none.
	newestCopy(): number | null {
		let newest: number | null = null;
		let root: string;
		let names: string[];
		try {
			root = join(privateStateDir(this.env), "remote-cache", hostKey(this.url));
			names = readdirSync(root, { recursive: true }) as string[];
		} catch {
			return null;
		}
		for (const name of names) {
			if (!name.endsWith(".json")) continue;
			try {
				const t = (JSON.parse(readFileSync(join(root, name), "utf8")) as Cached).time;
				if (typeof t === "number" && (newest === null || t > newest)) newest = t;
			} catch {}
		}
		return newest;
	}

	private unreachable(why: string, what: string): RemoteUnreachable {
		return new RemoteUnreachable(
			`The boards host ${this.host} can't be reached at ${this.url} (${why}), so nothing was written (${what}). The board is the host's alone: no copy on this machine takes writes. Try again once the host answers.`,
		);
	}
}

// ---- the stores ------------------------------------------------------------

function bytes(v: unknown): Uint8Array | null {
	if (v === null || v === undefined) return null;
	if (isEncodedBytes(v)) return decodeBytes(v);
	throw new Error("The boards host sent a document that is not bytes");
}

export class RemoteStore implements BoardStore {
	#location: BoardLocation | undefined;

	constructor(
		readonly client: RemoteClient,
		readonly config: BoardConfig,
	) {}

	// The host's own locations, for messages: none of them is on this machine.
	get location(): BoardLocation {
		this.#location ??= this.read("location") as BoardLocation;
		return this.#location;
	}

	private read(op: string, ...args: unknown[]): unknown {
		return this.client.read(this.config.prefix, op, args);
	}

	private write(op: string, ...args: unknown[]): unknown {
		return this.client.write(this.config.prefix, op, args);
	}

	readConfig(): BoardConfig {
		return this.read("readConfig") as BoardConfig;
	}

	writeConfig(config: BoardConfig): void {
		this.write("writeConfig", config);
	}

	cardExists(id: string): boolean {
		return this.read("cardExists", id) as boolean;
	}

	readCard(id: string): CardFile {
		return this.read("readCard", id) as CardFile;
	}

	listCards(): { cards: CardFile[]; skipped: { id: string; message: string }[] } {
		return this.read("listCards") as { cards: CardFile[]; skipped: { id: string; message: string }[] };
	}

	allocateId(parent?: string, actor?: string): string {
		return this.write("allocateId", parent ?? null, actor ?? null) as string;
	}

	createCard(spec: NewCard, actor?: string): CardFile {
		return this.write("createCard", spec, actor ?? null) as CardFile;
	}

	mutateCard(id: string, mutation: CardMutation, actor?: string): Mutated {
		return this.write("mutateCard", id, mutation, actor ?? null) as Mutated;
	}

	deleteCard(id: string, source: Source, actor?: string): void {
		this.write("deleteCard", id, source, actor ?? null);
	}

	appendEvent(event: BoardEvent): LoggedEvent {
		return this.write("appendEvent", event) as LoggedEvent;
	}

	readEvents(): LoggedEvent[] {
		return this.read("readEvents") as LoggedEvent[];
	}

	claimRelease(started: BoardEvent, next: ReleaseNext, actor?: string): { event: LoggedEvent; finished?: string } | null {
		if ("startRun" in next) throw new Error(HELD_ONLY);
		return this.write("claimRelease", started, next, actor ?? null) as { event: LoggedEvent; finished?: string } | null;
	}

	finishRelease(result: ReleaseResult, actor?: string): string | null {
		return this.write("finishRelease", result, actor ?? null) as string | null;
	}

	restartVanishedRuns(_actor?: string): string[] {
		throw new Error(HELD_ONLY);
	}

	holdRun(release: string, holder: RunHolder, leaseMs: number, from?: RunHolder): boolean {
		return this.write("holdRun", release, holder, leaseMs, from ?? null) as boolean;
	}

	recordRun(release: string, holder: RunHolder, result: BoardEvent): LoggedEvent | null {
		return this.write("recordRun", release, holder, result) as LoggedEvent | null;
	}

	runLeases(): RunLease[] {
		return this.read("runLeases") as RunLease[];
	}

	appendRunLog(release: string, data: string | Uint8Array, holder?: RunHolder): void {
		this.write("appendRunLog", release, encodeData(data), holder ?? null);
	}

	readRunLog(release: string): string | null {
		return this.read("readRunLog", release) as string | null;
	}

	listDocs(kind: DocKind): string[] {
		return this.read("listDocs", kind) as string[];
	}

	readDoc(kind: DocKind, name: string): Uint8Array | null {
		return bytes(this.read("readDoc", kind, name));
	}

	writeDoc(kind: DocKind, name: string, data: Uint8Array | string): void {
		this.write("writeDoc", kind, name, encodeData(data));
	}

	appendDoc(kind: DocKind, name: string, data: Uint8Array | string): void {
		this.write("appendDoc", kind, name, encodeData(data));
	}
}

export class RemoteBoards implements BoardsStore {
	readonly client: RemoteClient;
	#location: string | undefined;

	constructor(setting: RemoteSetting, env: Env = process.env) {
		this.client = new RemoteClient(setting, env);
	}

	// The host's boards root, a path on the host.
	get location(): string {
		this.#location ??= this.client.read("store", "location") as string;
		return this.#location;
	}

	listBoards(): BoardConfig[] {
		return this.client.read("store", "listBoards") as BoardConfig[];
	}

	createBoard(config: BoardConfig, source: Source): void {
		this.client.write("store", "createBoard", [config, source]);
	}

	board(config: BoardConfig): BoardStore {
		return new RemoteStore(this.client, config);
	}
}

// The host behind a store, or null for a board on this machine.
export function remoteOf(store: BoardStore | BoardsStore): RemoteClient | null {
	if (store instanceof RemoteStore || store instanceof RemoteBoards) return store.client;
	return null;
}
