import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createBoard } from "../src/board.ts";
import { createCard, readCard } from "../src/cards.ts";
import { commentsOf } from "../src/comments.ts";
import { ensureHostToken } from "../src/host.ts";
import { callTool } from "../src/mcp.ts";
import { moveCard } from "../src/moves.ts";
import { writeRemoteSetting } from "../src/remote-setting.ts";
import { readWebState, webStatePaths } from "../src/web.ts";
import { World } from "./fixtures.ts";

// CF-51.4 criterion 2: the board's web UI opened on a client machine shows and
// edits the host's board. Its server runs on the client, on loopback, and its
// API goes through the client's store, so the token stays in that process.
// The host runs `boards serve` in its own process; the client is a world of
// its own.
const SRC = join(import.meta.dir, "..", "src");
const CLI = join(SRC, "cli.ts");
const ORIGIN = "https://example.com/o/rw";

const host = new World("rw-host");
const hostEnv = { ...(host.env as Record<string, string>), XDG_STATE_HOME: join(host.root, "state") };
const TOKEN = ensureHostToken(hostEnv).token;
const hostBoard = createBoard(host.repo("rw", ORIGIN), "RW", hostEnv);
// The host serves its own web UI on every address; a client never does.
writeFileSync(hostBoard.paths?.config ?? "", `${readFileSync(hostBoard.paths?.config ?? "", "utf8").trimEnd()}\nlisten: 0.0.0.0\n`);

const client = new World("rw-client");
const env = { ...(client.env as Record<string, string>), XDG_STATE_HOME: join(client.root, "state") };
const repo = client.repo("rw", ORIGIN);

async function serve(): Promise<{ url: string; stop: () => Promise<string> }> {
	const p = Bun.spawn(["bun", "--no-env-file", CLI, "serve", "--port", "0", "--listen", "127.0.0.1"], { env: hostEnv, stdout: "pipe", stderr: "pipe" });
	let out = "";
	const reader = p.stdout.getReader();
	const decoder = new TextDecoder();
	while (!/listening on 127\.0\.0\.1:(\d+)/.test(out)) {
		const { value, done } = await reader.read();
		if (done) throw new Error(`the service stopped: ${out}`);
		out += decoder.decode(value);
	}
	return {
		url: `http://127.0.0.1:${/listening on 127\.0\.0\.1:(\d+)/.exec(out)?.[1]}`,
		stop: async () => {
			p.kill();
			await p.exited;
			for (let r = await reader.read(); !r.done; r = await reader.read()) out += decoder.decode(r.value);
			return out;
		},
	};
}

const service = await serve();
writeRemoteSetting(env, service.url, TOKEN);

afterAll(() => {
	const s = readWebState(webStatePaths("RW", env).state);
	if (s) process.kill(s.pid);
	host.dispose();
	client.dispose();
});

// Every answer the web server gave, headers and body, which must never carry
// the token.
const seen: string[] = [];

let web = "";

async function get(path: string): Promise<Response> {
	const res = await fetch(`${web}${path.slice(1)}`);
	seen.push(JSON.stringify([...res.headers]), await res.clone().text());
	return res;
}

async function post(path: string, body: unknown): Promise<Response> {
	const res = await fetch(`${web}${path.slice(1)}`, { method: "POST", headers: { "content-type": "application/json", origin: web.slice(0, -1) }, body: JSON.stringify(body) });
	seen.push(JSON.stringify([...res.headers]), await res.clone().text());
	return res;
}

function files(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((d) => d.isFile())
		.map((d) => join(d.parentPath, d.name));
}

describe("the web UI on a client machine (criterion 2)", () => {
	const { id } = createCard(hostBoard, { title: "on the host" }).card;
	moveCard(hostBoard, { card: id, to: "Backlog", source: "web" });
	hostBoard.store.appendRunLog("20261130T000000-abcd", "the run's output\n");

	it("starts on this machine's loopback alone, whatever the host's config.yml says, from the tool and the CLI alike", () => {
		const r = callTool("board_web", {}, { cwd: repo, env, holder: process.pid });
		const text = r.content.map((c) => c.text).join("\n");
		seen.push(text);
		expect(r.isError).toBeUndefined();
		expect(text).toMatch(/^Started the board's web UI: http:\/\/127\.0\.0\.1:\d+\/$/);
		web = /http:\/\/127\.0\.0\.1:\d+\//.exec(text)?.[0] ?? "";
		expect(readWebState(webStatePaths("RW", env).state)?.listen).toBe("127.0.0.1");
		const p = Bun.spawnSync(["bun", "--no-env-file", CLI, "web"], { cwd: repo, env: { ...env, CLAUDE_PID: String(process.pid) }, stdout: "pipe", stderr: "pipe" });
		seen.push(p.stdout.toString(), p.stderr.toString());
		expect(p.stdout.toString()).toStartWith(`The board's web UI is running: ${web}`);
		// The status lines point at it, as the plugin's boards-status.ts checks.
		const facts = Bun.spawnSync(["bun", "--no-env-file", CLI, "fleet", "status-lines", repo], { cwd: repo, env, stdout: "pipe" });
		const line = JSON.parse(facts.stdout.toString()) as { web: string; remote: { host: string } };
		seen.push(facts.stdout.toString());
		expect(line.web).toBe(web);
		expect(line.web).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
		expect(line.remote.host).toBe("127.0.0.1");
	});

	it("shows the host's board, a card and a run's log", async () => {
		const board = (await (await get("/api/board")).json()) as { prefix: string; notice: string | null };
		expect(board.prefix).toBe("RW");
		expect(board.notice).toBeNull();
		const backlog = (await (await get("/api/columns/Backlog")).json()) as { cards: { id: string; column: string }[]; notice: string | null };
		expect(backlog.cards).toContainEqual(expect.objectContaining({ id, column: "Backlog" }));
		expect(backlog.notice).toBeNull();
		const card = (await (await get(`/api/cards/${id}`)).json()) as { title: string };
		expect(card.title).toBe("on the host");
		const log = await get("/api/runs/20261130T000000-abcd/log");
		expect(log.status).toBe(200);
		expect(await log.text()).toBe("the run's output\n");
		await get("/");
	});

	it("makes its writes on the host: a comment and a move", async () => {
		expect((await post(`/api/cards/${id}/comment`, { text: "from the client's page" })).status).toBe(200);
		expect(commentsOf(readCard(hostBoard, id).card).map((c) => [c.by, c.text])).toEqual([["human", "from the client's page"]]);
		expect((await post(`/api/cards/${id}/move`, { to: "Next", index: 0 })).status).toBe(200);
		expect(readCard(hostBoard, id).card.column).toBe("Next");
		const refused = await post(`/api/cards/${id}/move`, { to: "Nowhere" });
		expect(refused.status).toBe(409);
	});

	it("shows the last copy with its age while the host is down, and refuses writes the way the CLI does", async () => {
		await get("/api/board");
		await get("/api/columns/Next");
		await get(`/api/cards/${id}`);
		const serviceLog = await service.stop();
		expect(serviceLog).toContain("POST /v1/boards/RW/mutateCard 200");
		expect(serviceLog).not.toContain(TOKEN);
		const res = await get("/api/columns/Next");
		expect(res.status).toBe(200);
		const board = (await res.json()) as { cards: { id: string; column: string }[]; notice: string };
		expect(board.cards).toContainEqual(expect.objectContaining({ id, column: "Next" }));
		expect(board.notice).toMatch(new RegExp(`^The boards host 127\\.0\\.0\\.1 can't be reached at ${service.url.replace(/\./g, "\\.")} .*, so this shows the last copy of the board fetched from it, [0-9]+ seconds? old\\. Nothing can be written`));
		const write = await post(`/api/cards/${id}/comment`, { text: "never" });
		expect(write.status).toBe(503);
		expect(((await write.json()) as { error: string }).error).toContain(`The boards host 127.0.0.1 can't be reached at ${service.url}`);
		expect(commentsOf(readCard(hostBoard, id).card).length).toBe(1);
	}, 30_000);

	it("never carries the token in an answer, a page, a URL or a file of the client's but the setting's own", () => {
		expect(seen.length).toBeGreaterThan(10);
		for (const text of seen) expect(text).not.toContain(TOKEN);
		expect(web).not.toContain(TOKEN);
		for (const f of files(client.root)) {
			if (f === join(env.XDG_CONFIG_HOME, "boards-remote", "token")) continue;
			if (f.includes(`${join(repo, ".git")}/`)) continue;
			expect(readFileSync(f, "utf8")).not.toContain(TOKEN);
		}
		expect(existsSync(join(env.XDG_CONFIG_HOME, "boards"))).toBe(false);
	});
});
