import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isIPv4 } from "node:net";
import { MoveRefused } from "./moves.ts";
import {
	BOARD_OPERATIONS,
	DEFAULT_PORT,
	decodeBytes,
	encodeBytes,
	errorKind,
	isEncodedBytes,
	type Operation,
	type Param,
	PREFIX_ROUTE,
	STORE_OPERATIONS,
} from "./service-protocol.ts";
import { type BoardStore, type BoardsStore, localBoardsStore } from "./storage.ts";
import type { Env } from "./paths.ts";
import { readHostToken } from "./host.ts";

// The board service: every board under this machine's boards root, and every
// operation of the storage interface, served over HTTP as
// src/service-protocol.ts describes, behind the shared token. It is its own
// process, `boards serve`, apart from the web UI's server, and it reaches the
// boards only through the BoardsStore it is given, which on the host is the
// local one, so the locks and the numbering keep their guarantees: the
// service is one more local writer, and every client's write is made here.
//
// The token is never logged, echoed or put in an answer, and neither is the
// Authorization header: a request is refused with 401 before its route, its
// method or its body is looked at, and the comparison is of two HMACs under a
// key made at start, so it takes the same time whatever the token sent.

export const MAX_BODY = 64 * 1024 * 1024;

export interface ServeOptions {
	boards: BoardsStore;
	token: string;
	port?: number; // 0 for a free one
	hostname?: string; // 0.0.0.0, every IPv4 address, by default
	log?: (line: string) => void; // one line per request, and the start
}

class BadRequest extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

function answer(status: number, body: unknown, extra: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra } });
}

function failure(status: number, name: string, message: string): Response {
	return answer(status, { error: { name, message } }, status === 401 ? { "www-authenticate": 'Bearer realm="boards"' } : {});
}

// A checker for the Authorization header: true only for exactly
// `Bearer <token>`. Anything else, a missing header, another scheme, extra
// spaces or a token of another length included, is false.
export function tokenChecker(token: string): (header: string | null) => boolean {
	const key = randomBytes(32);
	const mac = (s: string) => createHmac("sha256", key).update(s).digest();
	const want = mac(token);
	return (header) => {
		if (header === null) return false;
		const m = /^Bearer ([!-~]+)$/.exec(header);
		if (!m?.[1]) return false;
		return timingSafeEqual(mac(m[1]), want);
	};
}

function checkArg(kind: Param, v: unknown, n: number): unknown {
	const bad = (what: string) => new BadRequest(400, `Argument ${n} must be ${what}`);
	switch (kind) {
		case "string":
			if (typeof v !== "string") throw bad("text");
			return v;
		case "string?":
			if (v !== undefined && v !== null && typeof v !== "string") throw bad("text or absent");
			return v ?? undefined;
		case "number":
			if (typeof v !== "number") throw bad("a number");
			return v;
		case "object":
			if (typeof v !== "object" || v === null || Array.isArray(v)) throw bad("an object");
			return v;
		case "object?":
			if (v !== undefined && v !== null && (typeof v !== "object" || Array.isArray(v))) throw bad("an object or absent");
			return v ?? undefined;
		case "data":
			if (typeof v === "string") return v;
			if (isEncodedBytes(v)) return decodeBytes(v);
			throw bad('text or {"base64": ...}');
	}
}

function args(op: Operation, body: unknown): unknown[] {
	if (typeof body !== "object" || body === null || Array.isArray(body)) throw new BadRequest(400, 'The body must be a JSON object, {"args": [...]}');
	const raw = (body as { args?: unknown }).args ?? [];
	if (!Array.isArray(raw)) throw new BadRequest(400, "args must be an array");
	if (raw.length > op.params.length) throw new BadRequest(400, `This operation takes at most ${op.params.length} arguments`);
	return op.params.map((kind, i) => checkArg(kind, raw[i], i));
}

// A release's test run for a client runs on the client, from its checkout
// (ReleaseNext's runOn), so the service never starts one here, and never
// judges a run by a pid on this machine for a client.
export const HOST_RUNS_REFUSED = "The board service starts and restarts no test run on the host: a client runs its release's test run on its own machine and claims it with runOn.";

function call(target: object, name: string, op: Operation, argv: unknown[]): unknown {
	if (name === "location") return (target as { location: unknown }).location;
	if (name === "restartVanishedRuns" || (name === "claimRelease" && typeof argv[1] === "object" && argv[1] !== null && "startRun" in argv[1])) throw new Error(HOST_RUNS_REFUSED);
	const fn = (target as Record<string, (...a: unknown[]) => unknown>)[name];
	if (typeof fn !== "function") throw new BadRequest(404, `No operation ${name}`);
	const out = fn.apply(target, argv);
	if (op.bytesResult) return out === null || out === undefined ? null : encodeBytes(out as Uint8Array);
	return out === undefined ? null : out;
}

function boardOf(boards: BoardsStore, prefix: string): BoardStore {
	const config = boards.listBoards().find((c) => c.prefix === prefix);
	if (!config) throw new BadRequest(404, `No board ${prefix} on this host`);
	return boards.board(config);
}

// What a request's route names: the operation and what it runs on.
function route(boards: BoardsStore, path: string): { op: Operation; name: string; target: () => object } {
	const store = /^\/v1\/store\/([A-Za-z]+)$/.exec(path);
	if (store?.[1] && Object.hasOwn(STORE_OPERATIONS, store[1])) {
		return { op: (STORE_OPERATIONS as Record<string, Operation>)[store[1]] as Operation, name: store[1], target: () => boards };
	}
	const board = /^\/v1\/boards\/([^/]+)\/([A-Za-z]+)$/.exec(path);
	if (board?.[1] && board[2] && PREFIX_ROUTE.test(board[1]) && Object.hasOwn(BOARD_OPERATIONS, board[2])) {
		const prefix = board[1];
		return { op: (BOARD_OPERATIONS as Record<string, Operation>)[board[2]] as Operation, name: board[2], target: () => boardOf(boards, prefix) };
	}
	throw new BadRequest(404, "No such route: see the board service's protocol, version 1");
}

export function serveBoards(opts: ServeOptions): ReturnType<typeof Bun.serve> {
	const log = opts.log ?? ((line: string) => process.stdout.write(`${line}\n`));
	const authorised = tokenChecker(opts.token);
	const { boards } = opts;

	async function handle(req: Request, path: string): Promise<Response> {
		// First, before the route, the method or the body.
		if (!authorised(req.headers.get("authorization"))) return failure(401, "Unauthorized", "This request carries no valid token");
		if (req.method !== "POST") return failure(405, "Error", "Every operation is a POST");
		const { op, name, target } = route(boards, path);
		const text = await req.text();
		let body: unknown = {};
		if (text.trim()) {
			try {
				body = JSON.parse(text);
			} catch {
				throw new BadRequest(400, "The body is not JSON");
			}
		}
		const argv = args(op, body);
		let result: unknown;
		try {
			result = call(target(), name, op, argv);
		} catch (e) {
			if (e instanceof BadRequest) throw e;
			return failure(e instanceof MoveRefused ? 409 : 422, errorKind(e), (e as Error).message);
		}
		return answer(200, { result });
	}

	const server = Bun.serve({
		port: opts.port ?? DEFAULT_PORT,
		hostname: opts.hostname ?? "0.0.0.0",
		maxRequestBodySize: MAX_BODY,
		async fetch(req) {
			const started = Date.now();
			// The path alone: a query string is never logged.
			const path = new URL(req.url).pathname;
			let res: Response;
			try {
				res = await handle(req, path);
			} catch (e) {
				res = e instanceof BadRequest ? failure(e.status, "Error", e.message) : failure(500, "Error", "The service failed on this request");
				if (!(e instanceof BadRequest)) log(`${new Date().toISOString()} error on ${req.method} ${path}: ${(e as Error).message}`);
			}
			log(`${new Date().toISOString()} ${req.method} ${path} ${res.status} ${Date.now() - started}ms`);
			return res;
		},
	});
	log(`${new Date().toISOString()} boards serve: listening on ${server.hostname}:${server.port}, serving the boards under ${boards.location}`);
	return server;
}

const SERVE_USAGE = "Usage: boards serve [--port <port>] [--listen <IPv4 address>]";

// `boards serve`: reads the token from its file (src/host.ts), never from the
// command line or the environment, so neither ps nor the launchd agent's
// plist shows it, and serves until it is stopped.
export async function serveMain(argv: string[], env: Env = process.env): Promise<number> {
	let port = DEFAULT_PORT;
	let hostname = "0.0.0.0";
	for (let i = 0; i < argv.length; i++) {
		const flag = argv[i];
		const value = argv[i + 1];
		if (flag === "--port" && value !== undefined && /^[0-9]+$/.test(value) && Number(value) <= 65535) port = Number(value);
		else if (flag === "--listen" && value !== undefined && isIPv4(value)) hostname = value;
		else throw new Error(SERVE_USAGE);
		i++;
	}
	const token = readHostToken(env);
	serveBoards({ boards: localBoardsStore(env), token, port, hostname });
	await new Promise(() => {});
	return 0;
}
