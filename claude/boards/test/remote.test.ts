import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createBoard } from "../src/board.ts";
import { createCard, readCard } from "../src/cards.ts";
import { addItem, tickItem } from "../src/checklists.ts";
import { readEvents } from "../src/events.ts";
import { ensureHostToken } from "../src/host.ts";
import { callTool } from "../src/mcp.ts";
import { moveCard } from "../src/moves.ts";
import { writeRemoteSetting } from "../src/remote-setting.ts";
import { boardsStore } from "../src/storage.ts";
import { LocalBoards } from "../src/storage-local.ts";
import { RemoteBoards } from "../src/storage-remote.ts";
import { World } from "./fixtures.ts";

// CF-51.3: a machine with the boards host setting reaches the host's board
// through the service, and one without it keeps its own. The host is a world
// of its own with `boards serve` running in its own process; each client is
// another world, a machine with its own HOME, config and state, set up
// through `boards remote set` as the human would.
const SRC = join(import.meta.dir, "..", "src");
const CLI = join(SRC, "cli.ts");
const ORIGIN = "https://example.com/o/rr";

const host = new World("remote-host");
const hostEnv = { ...host.env, XDG_STATE_HOME: join(host.root, "state") };
const TOKEN = ensureHostToken(hostEnv).token;
const hostRepo = host.repo("rr", ORIGIN);
const hostBoard = createBoard(hostRepo, "RR", hostEnv);

interface Machine {
	world: World;
	env: Record<string, string>;
	repo: string;
}

function machine(name: string): Machine {
	const world = new World(`remote-${name}`);
	return { world, env: { ...(world.env as Record<string, string>), XDG_STATE_HOME: join(world.root, "state") }, repo: world.repo("rr", ORIGIN) };
}

const a = machine("a");
const b = machine("b");
const worlds = [host, a.world, b.world];
afterAll(() => {
	for (const w of worlds) w.dispose();
});

// Everything any client printed, wrote or answered, which must never carry
// the token.
const seen: string[] = [];

function run(m: Machine, args: string[], stdin = "", extra: Record<string, string> = {}): { code: number; out: string; err: string; ms: number } {
	const t = performance.now();
	const p = Bun.spawnSync(["bun", "--no-env-file", CLI, ...args], { cwd: m.repo, env: { ...m.env, ...extra }, stdin: new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
	const r = { code: p.exitCode ?? -1, out: p.stdout.toString(), err: p.stderr.toString(), ms: performance.now() - t };
	seen.push(r.out, r.err);
	return r;
}

function hook(m: Machine, name: string, input: Record<string, unknown>): { code: number; out: string; err: string; ms: number } {
	const t = performance.now();
	const p = Bun.spawnSync(["bun", "--no-env-file", join(SRC, "hooks", `${name}.ts`)], {
		cwd: m.repo,
		env: { ...m.env, CLAUDE_PROJECT_DIR: m.repo },
		stdin: new TextEncoder().encode(JSON.stringify({ cwd: m.repo, ...input })),
		stdout: "pipe",
		stderr: "pipe",
	});
	const r = { code: p.exitCode ?? -1, out: p.stdout.toString(), err: p.stderr.toString(), ms: performance.now() - t };
	seen.push(r.out, r.err);
	return r;
}

function mcp(m: Machine, tool: string, args: Record<string, unknown>): { text: string; isError: boolean } {
	const r = callTool(tool, args, { cwd: m.repo, env: m.env, holder: process.pid });
	const text = r.content.map((c) => c.text).join("\n");
	seen.push(text);
	return { text, isError: r.isError === true };
}

function statusLines(m: Machine): Record<string, unknown> {
	const r = run(m, ["fleet", "status-lines", m.repo]);
	expect(r.code).toBe(0);
	return JSON.parse(r.out) as Record<string, unknown>;
}

// Every file under a directory, by path.
function files(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((d) => d.isFile())
		.map((d) => join(d.parentPath, d.name));
}

// No board directory, and no boards root at all, on a client.
function noLocalBoards(m: Machine): void {
	expect(existsSync(join(m.env.XDG_CONFIG_HOME as string, "boards"))).toBe(false);
	expect(existsSync(join(m.env.HOME as string, ".config", "boards"))).toBe(false);
}

interface Service {
	url: string;
	log: () => Promise<string>;
	stop: () => Promise<string>;
}

async function serve(port = 0): Promise<Service> {
	const p = Bun.spawn(["bun", "--no-env-file", CLI, "serve", "--port", String(port), "--listen", "127.0.0.1"], { env: hostEnv as Record<string, string>, stdout: "pipe", stderr: "pipe" });
	let out = "";
	const reader = p.stdout.getReader();
	const decoder = new TextDecoder();
	while (!/listening on 127\.0\.0\.1:(\d+)/.test(out)) {
		const { value, done } = await reader.read();
		if (done) throw new Error(`the service stopped: ${out}${await new Response(p.stderr).text()}`);
		out += decoder.decode(value);
	}
	const url = `http://127.0.0.1:${/listening on 127\.0\.0\.1:(\d+)/.exec(out)?.[1]}`;
	return {
		url,
		log: async () => out,
		stop: async () => {
			p.kill();
			await p.exited;
			for (let r = await reader.read(); !r.done; r = await reader.read()) out += decoder.decode(r.value);
			return out + (await new Response(p.stderr).text());
		},
	};
}

const service = await serve();

// A spec whose one challenge is resolved, so the challenge gate passes and
// closes it.
const SPEC = "# RR-1\n\nWhy.\n\n## Challenges (spec-editor)\n\n- C1 [must resolve] [resolved] Say why.\n\n## Acceptance criteria\n\n0. It works.\n";
let serviceLog = "";

describe("boards remote set (the setting)", () => {
	it("takes the address alone on its command line, never the token", () => {
		const r = run(a, ["remote", "set", service.url, TOKEN]);
		expect(r.code).toBe(1);
		expect(r.err).toContain("takes the host's address alone");
		expect(existsSync(join(a.env.XDG_CONFIG_HOME as string, "boards-remote"))).toBe(false);
	});

	it("refuses an address that carries a user, a path or a query", () => {
		for (const bad of [`http://u:${TOKEN}@127.0.0.1:1`, `${service.url}/v1`, `${service.url}/?token=${TOKEN}`, "ftp://127.0.0.1:21"]) {
			const r = run(a, ["remote", "set", bad], `${TOKEN}\n`);
			expect(r.code).toBe(1);
		}
		expect(existsSync(join(a.env.XDG_CONFIG_HOME as string, "boards-remote"))).toBe(false);
	});

	it("checks the token against the host first, and keeps nothing when the host refuses it", () => {
		const wrong = `${TOKEN.slice(0, -1)}${TOKEN.endsWith("A") ? "B" : "A"}`;
		const r = run(a, ["remote", "set", service.url], `${wrong}\n`);
		expect(r.code).toBe(1);
		expect(r.err).toContain("refused that token, so nothing was set");
		expect(r.out + r.err).not.toContain(wrong);
		expect(existsSync(join(a.env.XDG_CONFIG_HOME as string, "boards-remote", "url"))).toBe(false);
	});

	it("keeps nothing when the host can't be reached to check it", () => {
		const r = run(a, ["remote", "set", "http://127.0.0.1:1"], `${TOKEN}\n`);
		expect(r.code).toBe(1);
		expect(r.err).toContain("can't be reached at http://127.0.0.1:1");
		expect(existsSync(join(a.env.XDG_CONFIG_HOME as string, "boards-remote", "url"))).toBe(false);
	});

	it("stores the address and the token 0600 in a 0700 directory, and never prints the token", () => {
		for (const m of [a, b]) {
			const r = run(m, ["remote", "set", service.url], `${TOKEN}\n`);
			expect(r).toMatchObject({ code: 0, err: "" });
			expect(r.out).toContain(`The boards host is set: 127.0.0.1, at ${service.url}`);
			expect(r.out).toContain("serves RR");
			const dir = join(m.env.XDG_CONFIG_HOME as string, "boards-remote");
			expect(statSync(dir).mode & 0o777).toBe(0o700);
			expect(statSync(join(dir, "token")).mode & 0o777).toBe(0o600);
			expect(statSync(join(dir, "url")).mode & 0o777).toBe(0o600);
			expect(readFileSync(join(dir, "url"), "utf8")).toBe(`${service.url}\n`);
		}
	});

	it("says where the host is and whether it answers, never the token", () => {
		const r = run(a, ["remote", "status"]);
		expect(r.code).toBe(0);
		expect(r.out).toContain(`Boards host: 127.0.0.1, at ${service.url}.`);
		expect(r.out).toContain("It answers, and serves RR.");
	});

	it("refuses a setting whose token file is open to others, or a symlink, and then reaches no board at all", () => {
		const c = machine("refused");
		worlds.push(c.world);
		writeRemoteSetting(c.env, service.url, TOKEN);
		const dir = join(c.env.XDG_CONFIG_HOME as string, "boards-remote");
		chmodSync(join(dir, "token"), 0o644);
		const loose = run(c, ["list"]);
		expect(loose.code).toBe(1);
		expect(loose.err).toContain("can be read or written by group or others, so the boards host setting is not used");
		expect(run(c, ["remote", "status"]).out).toContain("can be read or written by group or others");
		chmodSync(join(dir, "token"), 0o600);
		renameSync(join(dir, "token"), join(c.world.root, "elsewhere"));
		symlinkSync(join(c.world.root, "elsewhere"), join(dir, "token"));
		const linked = run(c, ["list"]);
		expect(linked.code).toBe(1);
		expect(linked.err).toContain("is a symlink");
		noLocalBoards(c);
	});
});

describe("with the setting, every surface uses the host's board (criterion 0)", () => {
	it("selects the remote store", () => {
		expect(boardsStore(a.env)).toBeInstanceOf(RemoteBoards);
	});

	it("files a card from one machine's CLI that the other's reads straight away", () => {
		const filed = run(a, ["new", "filed", "on", "a"]);
		expect(filed).toMatchObject({ code: 0, err: "" });
		const id = filed.out.trim();
		expect(id).toBe("RR-1");
		const shown = run(b, ["show", id]);
		expect(shown).toMatchObject({ code: 0, err: "" });
		expect(shown.out).toContain(`${id}\tfiled on a`);
		expect(readCard(hostBoard, id).card.title).toBe("filed on a");
		const where = run(b, ["where"]);
		expect(where.out).toContain(`host: 127.0.0.1 (${service.url})`);
		expect(where.out).toContain(`dir: ${join(host.boardsRoot, "RR")}, on 127.0.0.1`);
	});

	it("serves the MCP tools from the host's board", () => {
		const filed = mcp(a, "card_file", { title: "from a's MCP" });
		expect(filed.isError).toBe(false);
		const id = (JSON.parse(filed.text) as { id: string }).id;
		expect(mcp(b, "card_comment", { id, text: "seen on b" }).isError).toBe(false);
		expect(mcp(b, "card_to_backlog", { id }).isError).toBe(false);
		const read = JSON.parse(mcp(a, "card_read", { id }).text) as { column: string; comments: { text: string }[] };
		expect(read.column).toBe("Backlog");
		expect(read.comments.map((c) => c.text)).toEqual(["seen on b"]);
		// The column rules are the host's, and a refused move comes back as one.
		const refused = mcp(a, "card_to_backlog", { id });
		expect(refused.isError).toBe(true);
		expect(readCard(hostBoard, id).card.column).toBe("Backlog");
	});

	it("runs the hooks and the card gate against the host's board", () => {
		const start = hook(a, "session-start", { session_id: "sa", source: "startup" });
		expect(start.code).toBe(0);
		const context = (JSON.parse(start.out) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
		expect(context).toContain("This repo has a board.");
		expect(context).toContain(`The board is on the boards host 127.0.0.1 (${service.url}), not on this machine`);

		// A coder bound by its Board-Item: line, stopping with an unticked
		// criterion: the gate's MoveRefused is the host's, rebuilt here as one,
		// so the gate logs the skip rather than failing.
		const { id } = createCard(hostBoard, { title: "gated" }).card;
		moveCard(hostBoard, { card: id, to: "Backlog", source: "web" });
		addItem(hostBoard, id, "criteria", "it works");
		const sent = hook(a, "pre-agent", { session_id: "sa", tool_use_id: "toolu_g", hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: { prompt: `Board-Item: ${id}\nBuild it.`, subagent_type: "coder" } });
		expect(sent).toMatchObject({ code: 0, err: "" });
		expect(readCard(hostBoard, id).card.column).toBe("In Progress");
		hook(a, "subagent-start", { session_id: "sa", agent_id: "ag", agent_type: "coder", hook_event_name: "SubagentStart" });
		const handoff = "## Done\n- x\n\n## Not done\n- None\n\n## Unverified\n- None\n\n## Decisions needed\n- None\n";
		const transcript = join(a.world.root, "t", "agent-ag.jsonl");
		mkdirSync(join(transcript, ".."), { recursive: true });
		writeFileSync(transcript, "");
		writeFileSync(transcript.replace(/\.jsonl$/, ".meta.json"), JSON.stringify({ agentType: "coder-fleet:coder", toolUseId: "toolu_g" }));
		const stop = () => hook(a, "subagent-stop", { session_id: "sa", agent_id: "ag", agent_type: "coder", hook_event_name: "SubagentStop", agent_transcript_path: transcript, last_assistant_message: handoff });
		expect(stop()).toMatchObject({ code: 0, err: "" });
		expect(readCard(hostBoard, id).card.column).toBe("In Progress");
		expect(readEvents(hostBoard).filter((e) => e.event === "move-skipped" && e.card === id).length).toBe(1);
		tickItem(hostBoard, id, "criteria", 0);
		expect(stop()).toMatchObject({ code: 0, err: "" });
		expect(readCard(hostBoard, id).card.column).toBe("Done");
	});

	it("gives the status lines the host's board, and says it is the host's", () => {
		const facts = statusLines(b);
		expect(facts).toMatchObject({ board: true, blockedByHuman: 0, web: null, remote: { host: "127.0.0.1", unreachable: false, lastCopy: null } });
		expect(typeof facts.next).toBe("string");
	});

	// CF-51.4 criterion 0.
	it("keeps specs and run articles on the host, written and read from either machine through the tools and the CLI", () => {
		const where = `on the boards host 127.0.0.1 (${service.url})`;
		expect(mcp(a, "spec_write", { issue: "RR-1", text: SPEC })).toEqual({ text: `Wrote the spec RR-1.md on the board RR, ${where}.`, isError: false });
		expect(readFileSync(join(host.boardsRoot, "RR", "specs", "RR-1.md"), "utf8")).toBe(SPEC);
		expect(mcp(b, "spec_read", { issue: "RR-1" })).toEqual({ text: SPEC, isError: false });
		expect(mcp(b, "spec_list", {}).text).toBe("RR-1.md");
		expect(run(b, ["spec", "read", "RR-1"])).toMatchObject({ code: 0, out: SPEC, err: "" });
		expect(run(b, ["article", "write", "2026-11-30-coder-RR-1.md"], "# Run\n")).toMatchObject({ code: 0, err: "" });
		expect(mcp(a, "run_article_append", { name: "2026-11-30-reviewer-RR-1-progress.log", line: "gates start" }).isError).toBe(false);
		expect(run(a, ["article", "append", "2026-11-30-reviewer-RR-1-progress.log", "gates", "finish"]).code).toBe(0);
		expect(mcp(a, "run_article_list", {}).text).toBe("2026-11-30-coder-RR-1.md\n2026-11-30-reviewer-RR-1-progress.log");
		expect(mcp(b, "run_article_read", { name: "2026-11-30-coder-RR-1.md" }).text).toBe("# Run\n");
		expect(readFileSync(join(host.boardsRoot, "RR", "runs", "2026-11-30-reviewer-RR-1-progress.log"), "utf8")).toMatch(/^\S+Z gates start\n\S+Z gates finish\n$/);
		expect(mcp(a, "spec_read", { issue: "RR-404" })).toEqual({ text: `No spec RR-404.md on the board RR, ${where}`, isError: true });
	});

	it("runs the challenge gate on the host's spec, closing it in place there", () => {
		const p = Bun.spawnSync(["bun", "--no-env-file", CLI, "fleet", "challenge-gate", "run", "RR-1"], { cwd: a.repo, env: a.env, stdout: "pipe", stderr: "pipe" });
		const out = p.stdout.toString();
		seen.push(out, p.stderr.toString());
		expect(p.exitCode).toBe(0);
		expect(out).toContain("verdict\tpass\nreason\tresolved\n");
		expect(out).toContain("spec\tRR-1.md on the boards host 127.0.0.1\n");
		const head = a.world.git(a.repo, "rev-parse", "HEAD");
		expect(out).toContain(`closed\t${head}`);
		expect(readFileSync(join(host.boardsRoot, "RR", "specs", "RR-1.md"), "utf8")).toContain(`## Challenges (spec-editor): closed in ${head}`);
	});

	it("writes no board directory on either client", () => {
		noLocalBoards(a);
		noLocalBoards(b);
	});
});

describe("two machines writing at once (criterion 1)", () => {
	it("never hands out one id twice and loses no move or comment", async () => {
		const { id: shared } = createCard(hostBoard, { title: "commented from both" }).card;
		const before = new LocalBoards(host.boardsRoot, hostEnv).board(hostBoard.config).listCards().cards.length;
		const EACH = 15;
		const runs = await Promise.all(
			[a, b].map(async (m) => {
				const p = Bun.spawn(["bun", "--no-env-file", join(import.meta.dir, "remote-client.ts"), m.repo, shared, String(EACH)], { cwd: m.repo, env: m.env, stdout: "pipe", stderr: "pipe" });
				const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
				await p.exited;
				seen.push(out, err);
				return { code: p.exitCode, out, err };
			}),
		);
		for (const r of runs) expect(r).toMatchObject({ code: 0, err: "" });
		const ids = runs.flatMap((r) => r.out.trim().split("\n"));
		expect(new Set(ids).size).toBe(2 * EACH);
		const cards = new LocalBoards(host.boardsRoot, hostEnv).board(hostBoard.config).listCards().cards;
		expect(cards.length).toBe(before + 2 * EACH);
		for (const id of ids) expect(cards.find((c) => c.card.id === id)?.card.column).toBe("Backlog");
		const comments = readCard(hostBoard, shared).card.comments as { text: string }[];
		expect(comments.length).toBe(2 * EACH);
		expect(new Set(comments.map((c) => c.text)).size).toBe(2 * EACH);
	}, 60_000);
});

describe("with the host unreachable (criterion 2)", () => {
	let listed = "";
	it("reads the last copy fetched, saying how old it is", async () => {
		listed = run(a, ["list"]).out;
		expect(mcp(a, "card_read", { id: "RR-1" }).isError).toBe(false);
		const spec = mcp(a, "spec_read", { issue: "RR-1" }).text;
		serviceLog = await service.stop();
		const offlineSpec = mcp(a, "spec_read", { issue: "RR-1" });
		expect(offlineSpec.isError).toBe(false);
		expect(offlineSpec.text.startsWith(`${spec}\n\nThe boards host 127.0.0.1 can't be reached`)).toBe(true);
		expect(offlineSpec.text).toContain("this shows the last copy of the board fetched from it");
		expect(run(a, ["spec", "read", "RR-1"]).out).toBe(spec);
		const r = run(a, ["list"]);
		expect(r.code).toBe(0);
		expect(r.out).toBe(listed);
		expect(r.err).toMatch(new RegExp(`The boards host 127\\.0\\.0\\.1 can't be reached at ${service.url.replace(/\./g, "\\.")} \\(the connection was refused\\), so this shows the last copy of the board fetched from it, [0-9]+ seconds? old`));
		const shown = run(a, ["show", "RR-1"]);
		expect(shown.code).toBe(0);
		expect(shown.out).toContain("RR-1\tfiled on a");
		const read = mcp(a, "card_read", { id: "RR-1" });
		expect(read.isError).toBe(false);
		expect(read.text).toContain('"id": "RR-1"');
		expect(read.text).toContain("this shows the last copy of the board fetched from it");
		expect(statusLines(a)).toMatchObject({ board: true, remote: { host: "127.0.0.1", unreachable: true } });
		expect((statusLines(a).remote as { lastCopy: string }).lastCopy).toMatch(/^[0-9]+[smhd]$/);
	});

	it("refuses every write, naming the host and the address tried, and writes no copy", () => {
		const named = `The boards host 127.0.0.1 can't be reached at ${service.url}`;
		const cli = run(a, ["new", "never"]);
		expect(cli.code).toBe(1);
		expect(cli.err).toContain(named);
		expect(cli.err).toContain("so nothing was written");
		for (const args of [["move", "RR-1", "Backlog"], ["add", "criteria", "RR-1", "x"], ["delete", "RR-1"]]) {
			const r = run(a, args);
			expect(r.code).toBe(1);
			expect(r.err).toContain(named);
		}
		for (const [tool, args] of [
			["card_file", { title: "never" }],
			["card_comment", { id: "RR-1", text: "never" }],
			["card_tick", { id: "RR-1", list: "criteria", n: 0 }],
			["spec_write", { issue: "RR-1", text: "never" }],
			["run_article_append", { name: "never.log", line: "never" }],
		] as const) {
			const r = mcp(a, tool, args);
			expect(r.isError).toBe(true);
			expect(r.text).toContain(named);
		}
		const sent = hook(a, "pre-agent", { session_id: "sb", tool_use_id: "toolu_x", hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: { prompt: "Board-Item: RR-1\nBuild it.", subagent_type: "coder" } });
		expect(sent.code).toBe(0);
		expect(sent.err).toContain(named);
		expect(sent.ms).toBeLessThan(20_000);
		noLocalBoards(a);
		expect(run(a, ["list"]).out).toBe(listed);
	});

	it("starts a session with the last copy, said as such, within the hook's time", () => {
		const start = hook(a, "session-start", { session_id: "sc", source: "startup" });
		expect(start.code).toBe(0);
		expect(start.ms).toBeLessThan(20_000);
		const context = (JSON.parse(start.out) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
		expect(context).toContain("This repo has a board.");
		expect(context).toContain("this shows the last copy of the board fetched from it");
	});

	it("says plainly at session start when there is no last copy at all", () => {
		const c = machine("cold");
		worlds.push(c.world);
		writeRemoteSetting(c.env, service.url, TOKEN);
		const start = hook(c, "session-start", { session_id: "sd", source: "startup" });
		const context = (JSON.parse(start.out) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
		expect(context).toContain(`can't be reached at ${service.url}`);
		expect(context).toContain("no copy of what was asked for");
		expect(statusLines(c)).toMatchObject({ board: false, remote: { host: "127.0.0.1", unreachable: true, lastCopy: null } });
		noLocalBoards(c);
	});

	it("holds no hook past its time against a host that takes the connection and never answers, and calls the write unknown", async () => {
		const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
		try {
			const c = machine("silent");
			worlds.push(c.world);
			const url = `http://127.0.0.1:${silent.port}`;
			writeRemoteSetting(c.env, url, TOKEN);
			// A transcript on disk, so the stop is a real agent's and reaches the board.
			const transcript = join(c.world.root, "agent-ae.jsonl");
			writeFileSync(transcript, "");
			const stop = hook(c, "subagent-stop", { session_id: "se", agent_id: "ae", agent_type: "coder", hook_event_name: "SubagentStop", agent_transcript_path: transcript, last_assistant_message: "## Done\n- x\n\n## Not done\n- None\n\n## Unverified\n- None\n\n## Decisions needed\n- None\n" });
			expect(stop.code).toBe(0);
			expect(stop.ms).toBeLessThan(20_000);
			expect(stop.err).toContain(`can't be reached at ${url} (it did not answer within 8 s)`);
			const write = run(c, ["remote", "status"]);
			expect(write.out).toContain("It can't be reached (it did not answer within 8 s)");
			// The write itself, sent and never answered: unknown, not failed.
			const p = Bun.spawn(["bun", "--no-env-file", "-e", `import { RemoteBoards } from "${join(SRC, "storage-remote.ts")}"; import { readRemoteSetting } from "${join(SRC, "remote-setting.ts")}"; try { new RemoteBoards(readRemoteSetting(), process.env).createBoard({ prefix: "ZZ", key: "k", keyKind: "url", created: "" }, "cli"); } catch (e) { console.log(e.message); }`], {
				env: { ...c.env, BOARDS_REMOTE_TIMEOUT_MS: "500" },
				stdout: "pipe",
				stderr: "pipe",
			});
			const out = await new Response(p.stdout).text();
			await p.exited;
			seen.push(out);
			expect(out).toContain(`The boards host 127.0.0.1 at ${url} was sent createBoard, but it did not answer within 2.5 s, so this machine can't tell whether it was made. It was not tried again`);
			noLocalBoards(c);
		} finally {
			silent.stop(true);
		}
	}, 60_000);
});

describe("the token", () => {
	it("travels only in the Authorization header, never in the address", async () => {
		const got: { url: string; auth: string | null }[] = [];
		const capture = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				got.push({ url: req.url, auth: req.headers.get("authorization") });
				return Response.json({ result: [] });
			},
		});
		try {
			const c = machine("capture");
			worlds.push(c.world);
			const p = Bun.spawn(["bun", "--no-env-file", CLI, "remote", "set", `http://127.0.0.1:${capture.port}`], { cwd: c.repo, env: c.env, stdin: new TextEncoder().encode(`${TOKEN}\n`), stdout: "pipe", stderr: "pipe" });
			const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
			await p.exited;
			seen.push(out, err);
			expect(p.exitCode).toBe(0);
			expect(got.length).toBeGreaterThan(0);
			for (const r of got) {
				expect(r.url).toBe(`http://127.0.0.1:${capture.port}/v1/store/listBoards`);
				expect(r.auth).toBe(`Bearer ${TOKEN}`);
			}
		} finally {
			capture.stop(true);
		}
	});

	it("never reaches any output, cache file, state file or the service's log", () => {
		expect(seen.length).toBeGreaterThan(40);
		for (const text of seen) expect(text).not.toContain(TOKEN);
		expect(serviceLog).toContain("POST /v1/boards/RR/createCard 200");
		expect(serviceLog).not.toContain(TOKEN);
		for (const m of [a, b]) {
			const cache = files(join(m.env.XDG_STATE_HOME as string, "coder-fleet-boards", "remote-cache"));
			expect(cache.length).toBeGreaterThan(0);
			for (const f of files(m.world.root)) {
				if (f === join(m.env.XDG_CONFIG_HOME as string, "boards-remote", "token")) continue;
				if (f.includes(`${join(m.repo, ".git")}/`)) continue;
				expect(readFileSync(f, "utf8")).not.toContain(TOKEN);
			}
			for (const f of cache) expect(statSync(f).mode & 0o077).toBe(0);
		}
	});
});

describe("with no setting (criterion 3)", () => {
	it("is the local store, on the boards root", () => {
		const store = boardsStore(host.env);
		expect(store).toBeInstanceOf(LocalBoards);
		expect(store.location).toBe(host.boardsRoot);
	});

	it("clears back to the local store", () => {
		const r = run(b, ["remote", "clear"]);
		expect(r.code).toBe(0);
		expect(r.out).toContain("The boards host setting is cleared");
		expect(boardsStore(b.env)).toBeInstanceOf(LocalBoards);
		expect(existsSync(join(b.env.XDG_CONFIG_HOME as string, "boards-remote"))).toBe(false);
	});
});
