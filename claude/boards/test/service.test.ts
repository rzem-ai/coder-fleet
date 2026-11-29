import { afterAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ensureHostToken } from "../src/host.ts";
import { MoveRefused } from "../src/moves.ts";
import { serveBoards } from "../src/service.ts";
import { BOARD_OPERATIONS, decodeBytes, encodeBytes, isEncodedBytes, rebuildError, STORE_OPERATIONS } from "../src/service-protocol.ts";
import type { BoardsStore } from "../src/storage.ts";
import { LocalBoards } from "../src/storage-local.ts";
import { World } from "./fixtures.ts";

// CF-51.2: the board service, against a running server. Criterion 1, every
// operation of the storage interface round-trips; criterion 2, a request
// without the right token is refused before any store call and the token
// reaches no log or answer; criterion 3, concurrent clients in separate
// processes get distinct ids and lose no comment.
const w = new World("service");
afterAll(() => w.dispose());

const TOKEN = ensureHostToken(w.env).token;

type Server = ReturnType<typeof serveBoards>;

function base(server: Server): string {
	return `http://127.0.0.1:${server.port}`;
}

async function post(server: Server, path: string, args: unknown[] = [], headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) {
	const res = await fetch(`${base(server)}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ args }) });
	const text = await res.text();
	return { status: res.status, text, body: JSON.parse(text) as { result?: unknown; error?: { name: string; message: string } } };
}

// A BoardsStore that counts every touch: any property read but by the test's
// own counter is a call the service made.
function countingStore(): { store: BoardsStore; touches: () => number } {
	let n = 0;
	const store = new Proxy({} as BoardsStore, {
		get(_t, key) {
			n++;
			if (key === "location") return "/nowhere";
			throw new Error(`the service touched the store: ${String(key)}`);
		},
	});
	return { store, touches: () => n };
}

describe("a request without the right token", () => {
	const lines: string[] = [];
	const counted = countingStore();
	const server = serveBoards({ boards: counted.store, token: TOKEN, port: 0, hostname: "127.0.0.1", log: (l) => lines.push(l) });
	afterAll(() => server.stop(true));
	const startTouches = counted.touches(); // the start line names the root

	const cases: [string, Record<string, string>][] = [
		["no Authorization header", {}],
		["a wrong token of the same length", { authorization: `Bearer ${TOKEN.slice(0, -1)}${TOKEN.endsWith("A") ? "B" : "A"}` }],
		["a token of another length", { authorization: `Bearer ${TOKEN}x` }],
		["a shorter token", { authorization: `Bearer ${TOKEN.slice(0, 10)}` }],
		["another scheme", { authorization: `Basic ${TOKEN}` }],
		["a lower-case scheme", { authorization: `bearer ${TOKEN}` }],
		["two spaces", { authorization: `Bearer  ${TOKEN}` }],
		["text after the token", { authorization: `Bearer ${TOKEN} more` }],
		["the scheme alone", { authorization: "Bearer" }],
		["an empty header", { authorization: "" }],
	];
	for (const [what, headers] of cases) {
		it(`is refused with 401 and no store call: ${what}`, async () => {
			for (const path of ["/v1/store/listBoards", "/v1/boards/XY/createCard", "/v1/nothing", "/"]) {
				const r = await post(server, path, [{ title: "never" }], headers);
				expect(r.status).toBe(401);
				expect(r.body.error?.name).toBe("Unauthorized");
				expect(r.text).not.toContain(TOKEN);
				expect(r.text).not.toContain(TOKEN.slice(0, 10));
			}
			const get = await fetch(`${base(server)}/v1/store/listBoards`, { headers });
			expect(get.status).toBe(401);
			expect(counted.touches()).toBe(startTouches);
		});
	}

	it("is refused before its body is read: a body too large and not JSON still gets 401", async () => {
		const res = await fetch(`${base(server)}/v1/store/listBoards`, { method: "POST", body: "{not json".repeat(1000) });
		expect(res.status).toBe(401);
		expect(counted.touches()).toBe(startTouches);
	});

	// CF-51.2 review round 3: the log carries the path alone, so a token sent
	// in a query string, by a client that should never send one, is not kept.
	it("never logs a query string, so a token sent in one stays out of the log", async () => {
		const served = serveBoards({ boards: new LocalBoards(w.boardsRoot, w.env), token: TOKEN, port: 0, hostname: "127.0.0.1", log: (l) => lines.push(l) });
		try {
			const ok = await post(served, `/v1/store/listBoards?token=${TOKEN}`);
			expect(ok.status).toBe(200);
			const refused = await post(served, `/v1/store/listBoards?token=${TOKEN}`, [], {});
			expect(refused.status).toBe(401);
		} finally {
			served.stop(true);
		}
		expect(lines.some((l) => l.includes("POST /v1/store/listBoards 200"))).toBe(true);
		expect(lines.some((l) => l.includes("POST /v1/store/listBoards 401"))).toBe(true);
		expect(lines.join("\n")).not.toContain(TOKEN);
		expect(lines.join("\n")).not.toContain("token=");
	});

	it("never puts the token, or any of the refused headers, in the log", () => {
		expect(lines.length).toBeGreaterThan(cases.length);
		const log = lines.join("\n");
		expect(log).not.toContain(TOKEN);
		expect(log).not.toContain(TOKEN.slice(0, 10));
		expect(log).not.toMatch(/authorization|bearer|basic/i);
	});
});

describe("every operation of the storage interface, through a running service", () => {
	const repoEnv = w.env;
	const boards = new LocalBoards(w.boardsRoot, repoEnv);
	const lines: string[] = [];
	const server = serveBoards({ boards, token: TOKEN, port: 0, hostname: "127.0.0.1", log: (l) => lines.push(l) });
	afterAll(() => server.stop(true));
	const called = new Set<string>();

	async function op(path: string, args: unknown[] = []): Promise<unknown> {
		const name = path.split("/").at(-1) as string;
		called.add(path.startsWith("/v1/store/") ? `store.${name}` : `board.${name}`);
		const r = await post(server, path, args);
		if (r.status !== 200) throw rebuildError(r.body.error ?? { name: "Error", message: r.text });
		return r.body.result;
	}
	const b = (name: string, ...args: unknown[]) => op(`/v1/boards/RT/${name}`, args);

	it("serves the boards root", async () => {
		expect(await op("/v1/store/location")).toBe(w.boardsRoot);
		expect(await op("/v1/store/listBoards")).toEqual([]);
		const config = { prefix: "RT", key: "example.com/o/rt", keyKind: "url", created: new Date().toISOString() };
		expect(await op("/v1/store/createBoard", [config, "cli"])).toBeNull();
		expect(((await op("/v1/store/listBoards")) as { prefix: string }[]).map((c) => c.prefix)).toEqual(["RT"]);
		await expect(op("/v1/store/createBoard", [config, "cli"])).rejects.toThrow(/The prefix RT is taken/);
	});

	it("serves a board's config, cards, mutations and deletion", async () => {
		const loc = (await b("location")) as { dir: string };
		expect(loc.dir).toBe(join(w.boardsRoot, "RT"));
		const cfg = (await b("readConfig")) as Record<string, unknown>;
		expect(cfg.prefix).toBe("RT");
		expect(await b("writeConfig", { ...cfg, test: "true" })).toBeNull();
		expect(((await b("readConfig")) as Record<string, unknown>).test).toBe("true");

		const created = (await b("createCard", { title: "One", body: "Body\n" }, "agent-1")) as { card: { id: string; column: string } };
		expect(created.card).toMatchObject({ id: "RT-1", column: "Draft" });
		expect(await b("cardExists", "RT-1")).toBe(true);
		expect(await b("cardExists", "RT-9")).toBe(false);
		expect(((await b("readCard", "RT-1")) as { body: string }).body).toBe("Body\n");
		await expect(b("readCard", "RT-9")).rejects.toThrow(/^No card RT-9 on this board/);
		expect(await b("allocateId")).toBe("RT-2");
		expect(await b("allocateId", "RT-1", "agent-1")).toBe("RT-1.1");
		const listed = (await b("listCards")) as { cards: { card: { id: string } }[]; skipped: unknown[] };
		expect(listed.cards.map((f) => f.card.id)).toEqual(["RT-1"]);

		const commented = (await b("mutateCard", "RT-1", { op: "comment", text: "hello", by: "agent" })) as { file: { card: { comments: { text: string }[] } } };
		expect(commented.file.card.comments.map((c) => c.text)).toEqual(["hello"]);
		const moved = (await b("mutateCard", "RT-1", { op: "move", to: "Backlog", source: "mcp" }, "agent-1")) as { event: { from: string; to: string } };
		expect(moved.event).toMatchObject({ from: "Draft", to: "Backlog" });
		// A refused move comes back as MoveRefused, rebuilt from its name.
		let refused: unknown;
		try {
			await b("mutateCard", "RT-1", { op: "move", to: "Next", source: "mcp" });
		} catch (e) {
			refused = e;
		}
		expect(refused).toBeInstanceOf(MoveRefused);
		expect((refused as Error).message).toMatch(/only the human fills Next/);

		await b("createCard", { title: "Two" });
		expect(await b("deleteCard", "RT-3", "cli", "agent-1")).toBeNull();
		expect(await b("cardExists", "RT-3")).toBe(false);
	});

	it("serves the event trail and the release operations", async () => {
		const logged = (await b("appendEvent", { event: "note", source: "cli", card: "RT-1" })) as { time: string };
		expect(typeof logged.time).toBe("string");
		const events = (await b("readEvents")) as { event: string }[];
		expect(events.map((e) => e.event)).toEqual(["board-created", "card-moved", "card-deleted", "note"]);

		const started = { event: "release-started", source: "hook", release: "r1", tag: "v1.0.0", tagObject: "abc", commit: "c0ffee", gitDir: "/nowhere", cards: ["RT-1"], run: "r1" };
		const claimed = (await b("claimRelease", started, { finish: "untested" })) as { event: { release: string }; finished: string };
		expect(claimed.event.release).toBe("r1");
		expect(typeof claimed.finished).toBe("string");
		expect(await b("claimRelease", started, { finish: "untested" })).toBeNull();
		expect(await b("finishRelease", { release: "r1", outcome: "passed", output: "" })).toBeNull();
		// A run is a client's to start, on its own machine: never the host's.
		await expect(b("restartVanishedRuns", "agent-1")).rejects.toThrow(/starts and restarts no test run on the host/);
		await expect(b("claimRelease", { ...started, release: "r0", tagObject: "def" }, { startRun: true })).rejects.toThrow(/starts and restarts no test run on the host/);

		// CF-51.4: a run held on a client machine, by a lease.
		const holder = { machine: "m1", name: "one", pid: 11 };
		const held = { ...started, release: "r2", tagObject: "fed", run: "r2" };
		expect(((await b("claimRelease", held, { runOn: holder, leaseMs: 60_000 })) as { event: { release: string } }).event.release).toBe("r2");
		expect(await b("runLeases")).toEqual([{ release: "r2", machine: "m1", name: "one", pid: 11, expired: false, renewedMsAgo: expect.any(Number) }]);
		expect(await b("holdRun", "r2", holder, 60_000)).toBe(true);
		const other = { machine: "m2", name: "two", pid: 22 };
		expect(await b("holdRun", "r2", other, 60_000, holder)).toBe(false);
		expect(await b("recordRun", "r2", other, { event: "test-run", source: "hook", result: "passed", exit: 0, commit: "c0ffee" })).toBeNull();
		const recorded = (await b("recordRun", "r2", holder, { event: "test-run", source: "hook", result: "passed", exit: 0, commit: "c0ffee" })) as { run: string; machine: string };
		expect(recorded).toMatchObject({ event: "test-run", run: "r2", machine: "m1", result: "passed" });
	});

	it("serves test-run logs and documents, bytes kept byte for byte", async () => {
		expect(await b("readRunLog", "r9")).toBeNull();
		expect(await b("appendRunLog", "r9", "text line\n")).toBeNull();
		const raw = new Uint8Array([0xff, 0x00, 0xfe, 0x0a]);
		expect(await b("appendRunLog", "r9", encodeBytes(raw))).toBeNull();
		const logText = (await b("readRunLog", "r9")) as string;
		expect(logText.startsWith("text line\n")).toBe(true);

		expect(await b("listDocs", "specs")).toEqual([]);
		expect(await b("readDoc", "specs", "RT-1.md")).toBeNull();
		expect(await b("writeDoc", "specs", "RT-1.md", "# Spec\n")).toBeNull();
		const binary = new Uint8Array(256).map((_, i) => i);
		expect(await b("writeDoc", "runs", "r.bin", encodeBytes(binary))).toBeNull();
		expect(await b("listDocs", "specs")).toEqual(["RT-1.md"]);
		const spec = await b("readDoc", "specs", "RT-1.md");
		expect(isEncodedBytes(spec) && new TextDecoder().decode(decodeBytes(spec))).toBe("# Spec\n");
		const back = await b("readDoc", "runs", "r.bin");
		expect(isEncodedBytes(back) && Array.from(decodeBytes(back))).toEqual(Array.from(binary));
		await expect(b("writeDoc", "specs", "../escape.md", "x")).rejects.toThrow(/is not a document name/);
		expect(await b("appendDoc", "runs", "p.log", "one\n")).toBeNull();
		expect(await b("appendDoc", "runs", "p.log", encodeBytes(new TextEncoder().encode("two\n")))).toBeNull();
		const log = await b("readDoc", "runs", "p.log");
		expect(isEncodedBytes(log) && new TextDecoder().decode(decodeBytes(log))).toBe("one\ntwo\n");
	});

	it("has called every operation the protocol lists", () => {
		const all = [...Object.keys(STORE_OPERATIONS).map((k) => `store.${k}`), ...Object.keys(BOARD_OPERATIONS).map((k) => `board.${k}`)];
		expect(all.filter((k) => !called.has(k))).toEqual([]);
	});

	it("answers 404 for a board or an operation that is not there, and 400 for a malformed request, calling nothing", async () => {
		expect((await post(server, "/v1/boards/NOPE/readCard", ["NOPE-1"])).status).toBe(404);
		expect((await post(server, "/v1/boards/RT/update", ["RT-1"])).status).toBe(404);
		expect((await post(server, "/v1/boards/RT/constructor")).status).toBe(404);
		expect((await post(server, "/v2/store/listBoards")).status).toBe(404);
		expect((await post(server, "/v1/boards/RT/readCard", [1])).status).toBe(400);
		expect((await post(server, "/v1/boards/RT/readCard", ["RT-1", "extra"])).status).toBe(400);
		const notJson = await fetch(`${base(server)}/v1/boards/RT/readCard`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: "{" });
		expect(notJson.status).toBe(400);
		const get = await fetch(`${base(server)}/v1/store/listBoards`, { headers: { authorization: `Bearer ${TOKEN}` } });
		expect(get.status).toBe(405);
	});

	it("keeps the token out of the log and every event and card it wrote", () => {
		expect(lines.join("\n")).not.toContain(TOKEN);
		const dir = join(w.boardsRoot, "RT");
		expect(readFileSync(join(dir, "events.log"), "utf8")).not.toContain(TOKEN);
		expect(readFileSync(join(dir, "cards", "RT-1.md"), "utf8")).not.toContain(TOKEN);
	});
});

describe("many clients at once, against the service in its own process (criterion 3)", () => {
	const CLI = join(import.meta.dir, "..", "src", "cli.ts");
	const CLIENT = join(import.meta.dir, "service-client.ts");

	it("gives every card a distinct id, keeps ids.json's top equal to the count, and loses no comment", async () => {
		new LocalBoards(w.boardsRoot, w.env).createBoard({ prefix: "CC", key: "example.com/o/cc", keyKind: "url", created: new Date().toISOString() }, "cli");
		const service = Bun.spawn(["bun", "--no-env-file", CLI, "serve", "--port", "0", "--listen", "127.0.0.1"], {
			env: w.env as Record<string, string>,
			stdout: "pipe",
			stderr: "pipe",
		});
		let out = "";
		const reader = service.stdout.getReader();
		const decoder = new TextDecoder();
		while (!/listening on 127\.0\.0\.1:(\d+)/.test(out)) {
			const { value, done } = await reader.read();
			if (done) throw new Error(`the service stopped: ${out}${await new Response(service.stderr).text()}`);
			out += decoder.decode(value);
		}
		const port = /listening on 127\.0\.0\.1:(\d+)/.exec(out)?.[1];
		const url = `http://127.0.0.1:${port}`;
		try {
			const target = await fetch(`${url}/v1/boards/CC/createCard`, {
				method: "POST",
				headers: { authorization: `Bearer ${TOKEN}` },
				body: JSON.stringify({ args: [{ title: "the commented card" }] }),
			});
			const { id } = ((await target.json()) as { result: { card: { id: string } } }).result.card;

			// 100 requests in flight at once: under macOS's listen backlog of 128
			// (kern.ipc.somaxconn), past which the system resets a connection
			// before the service ever sees it (claude/boards/README.md).
			const CLIENTS = 5;
			const EACH = 10;
			const runs = await Promise.all(
				Array.from({ length: CLIENTS }, async () => {
					const p = Bun.spawn(["bun", "--no-env-file", CLIENT, url, "CC", id, String(EACH)], {
						env: { ...(w.env as Record<string, string>), BOARDS_TEST_TOKEN: TOKEN },
						stdout: "pipe",
						stderr: "pipe",
					});
					const [o, e] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
					await p.exited;
					return { code: p.exitCode, out: o, err: e };
				}),
			);
			for (const r of runs) expect(r).toMatchObject({ code: 0, err: "" });
			const ids = runs.flatMap((r) => r.out.trim().split("\n"));
			expect(ids.length).toBe(CLIENTS * EACH);
			expect(new Set([id, ...ids]).size).toBe(CLIENTS * EACH + 1);
			const dir = join(w.boardsRoot, "CC");
			expect(JSON.parse(readFileSync(join(dir, "ids.json"), "utf8")).top).toBe(CLIENTS * EACH + 1);
			const card = await fetch(`${url}/v1/boards/CC/readCard`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ args: [id] }) });
			const comments = ((await card.json()) as { result: { card: { comments: { text: string }[] } } }).result.card.comments;
			expect(comments.length).toBe(CLIENTS * EACH);
			expect(new Set(comments.map((c) => c.text)).size).toBe(CLIENTS * EACH);
		} finally {
			service.kill();
			await service.exited;
		}
		for (let r = await reader.read(); !r.done; r = await reader.read()) out += decoder.decode(r.value);
		const log = out + (await new Response(service.stderr).text());
		expect(log).toContain("POST /v1/boards/CC/createCard 200");
		expect(log).not.toContain(TOKEN);
	}, 60_000);
});
