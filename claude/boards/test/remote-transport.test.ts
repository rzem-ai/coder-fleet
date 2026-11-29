import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { writeRemoteSetting } from "../src/remote-setting.ts";
import { BACKSTOP_CAP_MS, backstopMs } from "../src/storage-remote.ts";
import { World } from "./fixtures.ts";

// CF-51.3 review round 1: the remote store's transport against hosts that
// misbehave. Each fake host runs in this process, so each client is a child
// started with Bun.spawn, never spawnSync, which would block the host too.
const SRC = join(import.meta.dir, "..", "src");
const CALL = join(import.meta.dir, "remote-call.ts");
const TOKEN = `${"k".repeat(40)}Tok`;
const BOARD = { prefix: "RR", key: "example.com/o/rr", keyKind: "url", created: "2026-11-29T00:00:00.000Z" };

const worlds: World[] = [];
afterAll(() => {
	for (const w of worlds) w.dispose();
});

function machine(url: string): { env: Record<string, string>; repo: string; state: string } {
	const w = new World("remote-transport");
	worlds.push(w);
	const env = { ...(w.env as Record<string, string>), XDG_STATE_HOME: join(w.root, "state") };
	writeRemoteSetting(env, url, TOKEN);
	return { env, repo: w.repo("rr", "https://example.com/o/rr"), state: join(env.XDG_STATE_HOME, "coder-fleet-boards") };
}

async function spawn(argv: string[], env: Record<string, string>, cwd?: string): Promise<{ code: number | null; out: string; err: string; ms: number }> {
	const t = performance.now();
	const p = Bun.spawn(argv, { env, cwd, stdout: "pipe", stderr: "pipe" });
	const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
	await p.exited;
	return { code: p.exitCode, out, err, ms: performance.now() - t };
}

async function call(env: Record<string, string>, kind: "read" | "write", route: string, op: string, args: unknown[] = []): Promise<{ ok: boolean; error?: string; message?: string; result?: unknown }> {
	const r = await spawn(["bun", "--no-env-file", CALL, kind, route, op, JSON.stringify(args)], env);
	expect(r.err).toBe("");
	expect(r.out).not.toContain(TOKEN);
	return JSON.parse(r.out);
}

describe("a write the host read whole and then reset", () => {
	it("is RemoteWriteUnknown, never RemoteUnreachable, and is sent once", async () => {
		let requests = 0;
		const bufs = new Map<object, string>();
		const host = Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				data(sock, d) {
					const buf = (bufs.get(sock) ?? "") + d.toString();
					bufs.set(sock, buf);
					const head = buf.indexOf("\r\n\r\n");
					if (head < 0) return;
					const length = Number(/content-length:\s*(\d+)/i.exec(buf.slice(0, head))?.[1] ?? 0);
					if (buf.length - head - 4 < length) return;
					requests++;
					sock.terminate();
				},
			},
		});
		try {
			const m = machine(`http://127.0.0.1:${host.port}`);
			const r = await call(m.env, "write", "store", "createBoard", [BOARD, "cli"]);
			expect(r.ok).toBe(false);
			expect(r.error).toBe("RemoteWriteUnknown");
			expect(r.message).toContain("the connection was reset, so this machine can't tell whether it was made. It was not tried again");
			expect(requests).toBe(1);
		} finally {
			host.stop(true);
		}
	}, 30_000);
});

describe("a host that answers with a redirect", () => {
	it("fails the call, and the token goes to no other origin", async () => {
		const elsewhere: { auth: string | null }[] = [];
		const other = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				elsewhere.push({ auth: req.headers.get("authorization") });
				return Response.json({ result: [BOARD] });
			},
		});
		const host = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => Response.redirect(`http://127.0.0.1:${other.port}${new URL(req.url).pathname}`, 302) });
		try {
			const m = machine(`http://127.0.0.1:${host.port}`);
			const read = await call(m.env, "read", "store", "listBoards");
			expect(read.ok).toBe(false);
			const write = await call(machine(`http://127.0.0.1:${host.port}`).env, "write", "store", "createBoard", [BOARD, "cli"]);
			expect(write.ok).toBe(false);
			expect(elsewhere.filter((r) => r.auth?.includes(TOKEN)).length).toBe(0);
			expect(elsewhere.length).toBe(0);
		} finally {
			host.stop(true);
			other.stop(true);
		}
	}, 30_000);
});

describe("a host that names a board by something that is not a prefix", () => {
	it("is refused before the name reaches a URL or a path", async () => {
		const paths: string[] = [];
		const host = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				const path = new URL(req.url).pathname;
				paths.push(path);
				if (path === "/v1/store/listBoards") return Response.json({ result: [{ ...BOARD, prefix: "../x" }] });
				return Response.json({ result: { cards: [], skipped: [] } });
			},
		});
		try {
			const m = machine(`http://127.0.0.1:${host.port}`);
			const r = await spawn(["bun", "--no-env-file", join(SRC, "cli.ts"), "list"], m.env, m.repo);
			expect(r.code).toBe(1);
			expect(r.err).toContain('named a board "../x", which is not a board prefix');
			expect(paths.every((p) => p.startsWith("/v1/store/"))).toBe(true);
			const cache = join(m.state, "remote-cache");
			expect(readdirSync(cache).sort()).toEqual([`127.0.0.1_${host.port}`]);
			expect(readdirSync(join(cache, `127.0.0.1_${host.port}`))).toEqual(["_store"]);
			expect(existsSync(join(cache, "x"))).toBe(false);
		} finally {
			host.stop(true);
		}
	}, 30_000);
});

describe("a worker that never answers", () => {
	it("is given up on inside the shortest hook limit, whatever the timeouts are set to", () => {
		expect(backstopMs(2_000, 6_000)).toBeLessThan(20_000);
		expect(backstopMs(2_000, 6_000)).toBeGreaterThan(2_000 + 2_000 + 6_000);
		expect(backstopMs(2_000, 600_000)).toBe(BACKSTOP_CAP_MS);
		expect(BACKSTOP_CAP_MS).toBeLessThanOrEqual(15_000);
	});

	it("leaves a call to a host that never answers, with a minute's timeout set, within the cap", async () => {
		const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
		try {
			const m = machine(`http://127.0.0.1:${silent.port}`);
			const r = await spawn(["bun", "--no-env-file", CALL, "read", "store", "listBoards", "[]"], { ...m.env, BOARDS_REMOTE_TIMEOUT_MS: "60000" });
			const out = JSON.parse(r.out) as { ok: boolean; message: string };
			expect(out.ok).toBe(false);
			expect(out.message).toContain(`it did not answer within ${BACKSTOP_CAP_MS / 1000} s`);
			expect(r.ms).toBeLessThan(20_000);
		} finally {
			silent.stop(true);
		}
	}, 60_000);
});
