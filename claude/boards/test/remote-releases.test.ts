import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createBoard } from "../src/board.ts";
import { createCard, readCard } from "../src/cards.ts";
import { commentsOf } from "../src/comments.ts";
import { type LoggedEvent, readEvents } from "../src/events.ts";
import { ensureHostToken } from "../src/host.ts";
import { alive } from "../src/lock.ts";
import { thisMachine } from "../src/machine.ts";
import { moveCard } from "../src/moves.ts";
import { writeRemoteSetting } from "../src/remote-setting.ts";
import { World } from "./fixtures.ts";

// CF-51.4 criterion 1: a release tag pushed from any machine runs its test
// gate on that machine, and the run's log and the cards it moves land on the
// host's board. The host runs `boards serve` in its own process; each client
// is a world of its own with its own HOME, config and state, so its own
// machine id, and its own clone of one origin.
const SRC = join(import.meta.dir, "..", "src");
const CLI = join(SRC, "cli.ts");

const host = new World("rr-host");
const hostEnv = { ...(host.env as Record<string, string>), XDG_STATE_HOME: join(host.root, "state") };
const TOKEN = ensureHostToken(hostEnv).token;
const origin = join(host.root, "origin.git");
host.git(host.root, "init", "-q", "--bare", "-b", "main", origin);
const hostRepo = host.repo("rs", origin);
host.git(hostRepo, "push", "-q", "origin", "main");
const board = createBoard(hostRepo, "RS", hostEnv);
writeFileSync(board.paths?.config ?? "", `${readFileSync(board.paths?.config ?? "", "utf8").trimEnd()}\ntest: "sh ./test.sh"\n`);

interface Machine {
	name: string;
	world: World;
	env: Record<string, string>;
	repo: string;
}

const worlds = [host];
afterAll(() => {
	for (const w of worlds) w.dispose();
});

// Everything any client printed, which must never carry the token.
const seen: string[] = [];

function machine(name: string, url: string): Machine {
	const world = new World(`rr-${name}`);
	worlds.push(world);
	const env = { ...(world.env as Record<string, string>), XDG_STATE_HOME: join(world.root, "state") };
	const repo = join(world.root, "rs");
	world.git(world.root, "clone", "-q", origin, repo);
	writeRemoteSetting(env, url, TOKEN);
	return { name, world, env, repo };
}

function hook(m: Machine, name: string, input: Record<string, unknown>, extra: Record<string, string> = {}): string {
	const p = Bun.spawnSync(["bun", "--no-env-file", join(SRC, "hooks", `${name}.ts`)], {
		cwd: m.repo,
		env: { ...m.env, ...extra, CLAUDE_PROJECT_DIR: m.repo },
		stdin: new TextEncoder().encode(JSON.stringify({ cwd: m.repo, ...input })),
		stdout: "pipe",
		stderr: "pipe",
	});
	const out = p.stdout.toString();
	seen.push(out, p.stderr.toString());
	expect({ code: p.exitCode, err: p.stderr.toString() }).toEqual({ code: 0, err: "" });
	return out ? String(JSON.parse(out).hookSpecificOutput.additionalContext) : "";
}

let n = 0;
const sessionStart = (m: Machine, extra: Record<string, string> = {}) => hook(m, "session-start", { session_id: `${m.name}${++n}`, hook_event_name: "SessionStart", source: "startup" }, extra);
const postPush = (m: Machine, command: string, extra: Record<string, string> = {}) =>
	hook(m, "post-push", { session_id: `${m.name}-push`, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command }, tool_response: { stdout: "", stderr: "" } }, extra);

function cli(m: Machine, args: string[]): { code: number; out: string; err: string } {
	const p = Bun.spawnSync(["bun", "--no-env-file", CLI, ...args], { cwd: m.repo, env: m.env, stdout: "pipe", stderr: "pipe" });
	const r = { code: p.exitCode ?? -1, out: p.stdout.toString(), err: p.stderr.toString() };
	seen.push(r.out, r.err);
	return r;
}

// A commit on main whose test.sh is `script`, pushed; returns its sha.
function commitTest(m: Machine, script: string): string {
	writeFileSync(join(m.repo, "test.sh"), `# ${++n}\necho "testing $(git rev-parse HEAD)"\n${script}\n`);
	m.world.git(m.repo, "add", "test.sh");
	m.world.git(m.repo, "commit", "-q", "-m", `test ${n}`);
	m.world.git(m.repo, "push", "-q", "origin", "HEAD:main");
	return m.world.git(m.repo, "rev-parse", "HEAD");
}

function tag(m: Machine, name: string, cards: string[]): void {
	m.world.git(m.repo, "tag", "-a", name, "-m", `${name}\n\nCards: ${cards.join(", ")}`);
	m.world.git(m.repo, "push", "-q", "origin", name);
}

// The other machine takes what origin has: the tag and its commit on main.
function pull(m: Machine): void {
	m.world.git(m.repo, "pull", "-q", "--ff-only", "--tags", "origin", "main");
}

function cardIn(column: string): string {
	const { id } = createCard(board, { title: `${column} ${++n}` }).card;
	moveCard(board, { card: id, to: "Backlog", source: "web" });
	moveCard(board, { card: id, to: column, source: "web" });
	return id;
}

const columnOf = (id: string) => readCard(board, id).card.column;
const events = (kind: string) => readEvents(board).filter((e) => e.event === kind);
const startedFor = (t: string) => events("release-started").filter((e) => e.tag === t);
const finished = (t: string) => events("release-finished").find((e) => e.tag === t);
const runOf = (t: string) => String(startedFor(t)[0]?.run);
const startsOf = (run: string) => events("test-run-started").filter((e) => e.run === run);
const hostLog = (run: string) => readFileSync(join(board.paths?.testRuns ?? "", `${run}.log`), "utf8");

async function until<T>(what: string, get: () => T | undefined | null | false, ms = 20_000): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = get();
		if (v) return v;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(50);
	}
}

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
const a = machine("a", service.url);
const b = machine("b", service.url);
// A machine whose clone stays at origin's first commit: it never pulls.
const c = machine("c", service.url);
// The host itself, a session in its own checkout of the repo, with no
// setting: its board is the local one, the same board the clients reach.
const onHost: Machine = { name: "host", world: host, env: hostEnv, repo: hostRepo };
const idA = thisMachine(a.env).id;
const idB = thisMachine(b.env).id;

describe("a release on a board on a boards host (criterion 1)", () => {
	it("gives each machine an id of its own, kept across processes", () => {
		expect(idA).toMatch(/^[0-9a-f]{32}$/);
		expect(idB).not.toBe(idA);
		expect(thisMachine(a.env).id).toBe(idA);
	});

	it("runs on the machine that pushed the tag, and its log and the card's move land on the host", async () => {
		const id = cardIn("Done");
		const sha = commitTest(a, "exit 0");
		tag(a, "v1.0.0", [id]);
		const said = postPush(a, "git push origin v1.0.0");
		expect(said).toContain(`Release v1.0.0: the test gate is running \`sh ./test.sh\` in the background on this machine, ${thisMachine(a.env).name}, against ${sha.slice(0, 12)}`);
		const run = runOf("v1.0.0");
		// The other machine sees the tag too and leaves it alone.
		pull(b);
		expect(sessionStart(b)).not.toContain("v1.0.0");
		await until("v1.0.0", () => finished("v1.0.0"));
		expect(columnOf(id)).toBe("Released");
		expect(startedFor("v1.0.0").length).toBe(1);
		expect(startsOf(run).map((e) => e.machine)).toEqual([idA]);
		expect(events("test-run").find((e) => e.run === run)).toMatchObject({ result: "passed", machine: idA });
		const log = hostLog(run);
		expect(log).toContain(`testing ${sha}`);
		expect(log).toContain(`Running on ${thisMachine(a.env).name}`);
		// The temporary worktree was cut from the machine's own checkout, in its own state directory.
		expect(log).toContain(`in ${join(a.env.XDG_STATE_HOME, "coder-fleet-boards", "runs", `RS-${run}`)}`);
		expect(cli(a, ["runs"]).out).toContain(`${run}\tv1.0.0\t${sha.slice(0, 12)}\tpassed\t`);
		expect(cli(a, ["runs"]).out).toMatch(new RegExp(`${run}\\t.*\\ton \\S+ \\(this machine\\)\\n`));
		expect(cli(b, ["runs"]).out).toMatch(new RegExp(`${run}\\t.*\\tpassed\\t.*\\ton \\S+\\n`));
		expect(cli(b, ["runs"]).out).not.toMatch(new RegExp(`${run}\\t.*this machine`));
		const shown = cli(b, ["run-log", run]);
		expect(shown.out).toBe(log);
		expect(shown.err).toMatch(new RegExp(`^Run ${run} is passed on \\S+\\.\\n$`));
	}, 30_000);

	it("is claimed by exactly one of two machines that see the same tag at once", async () => {
		const id = cardIn("Done");
		commitTest(a, "sleep 1; exit 0");
		tag(a, "v1.1.0", [id]);
		pull(b);
		const both = await Promise.all(
			[a, b].map(async (m) => {
				const p = Bun.spawn(["bun", "--no-env-file", join(SRC, "hooks", "session-start.ts")], {
					cwd: m.repo,
					env: { ...m.env, CLAUDE_PROJECT_DIR: m.repo },
					stdin: new TextEncoder().encode(JSON.stringify({ cwd: m.repo, session_id: `${m.name}-race`, hook_event_name: "SessionStart", source: "startup" })),
					stdout: "pipe",
					stderr: "pipe",
				});
				const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
				await p.exited;
				seen.push(out, err);
				return out;
			}),
		);
		expect(both.filter((o) => o.includes("Release v1.1.0: the test gate is running")).length).toBe(1);
		await until("v1.1.0", () => finished("v1.1.0"));
		expect(startedFor("v1.1.0").length).toBe(1);
		expect(startsOf(runOf("v1.1.0")).length).toBe(1);
		expect(events("test-run").filter((e) => e.run === runOf("v1.1.0")).length).toBe(1);
		expect(columnOf(id)).toBe("Released");
	}, 30_000);

	it("moves the named Done card to Blocked on the host with the run's output when the run fails", async () => {
		const id = cardIn("Done");
		commitTest(a, "echo boom-on-a-client; exit 3");
		tag(a, "v2.0.0", [id]);
		postPush(a, "git push origin v2.0.0");
		const fin = await until("v2.0.0", () => finished("v2.0.0"));
		expect(fin).toMatchObject({ result: "failed", blocked: [id] });
		expect(columnOf(id)).toBe("Blocked");
		expect(commentsOf(readCard(board, id).card).at(-1)?.text).toContain("boom-on-a-client");
	}, 30_000);

	it("starts a killed run again on its own machine, and never on another while its claim is renewed", async () => {
		const id = cardIn("Done");
		const marker = join(host.root, "let-v3-pass");
		commitTest(a, `if [ -f '${marker}' ]; then exit 0; fi; sleep 60`);
		tag(a, "v3.0.0", [id]);
		postPush(a, "git push origin v3.0.0");
		const run = runOf("v3.0.0");
		await until("the run's first line", () => existsSync(join(board.paths?.testRuns ?? "", `${run}.log`)) && hostLog(run).includes("testing"));
		const pid = Number(startsOf(run)[0]?.pid);
		process.kill(-pid, "SIGKILL");
		await until("the run to be gone", () => !alive(pid));
		pull(b);
		// Not b's to judge: its lease is fresh, so b sees it running elsewhere.
		expect(sessionStart(b)).not.toContain("v3.0.0");
		expect(cli(b, ["runs"]).out).toMatch(new RegExp(`${run}\\tv3\\.0\\.0\\t\\S+\\trunning\\t.*\\ton \\S+\\n`));
		expect(cli(a, ["runs"]).out).toMatch(new RegExp(`${run}\\tv3\\.0\\.0\\t\\S+\\tstopped\\t.*\\(this machine\\)\\n`));
		expect(startsOf(run).length).toBe(1);
		writeFileSync(marker, "");
		expect(sessionStart(a)).toContain("Release v3.0.0's test run had stopped without a result, so it was started again on this machine");
		const fin = await until("v3.0.0", () => finished("v3.0.0"));
		expect(fin).toMatchObject({ result: "passed", released: [id] });
		expect(startsOf(run).at(-1)).toMatchObject({ restart: true, machine: idA });
		expect(hostLog(run)).toContain("the run's process had gone without a result, so it starts again on");
	}, 40_000);

	it("lets another machine take over a claim whose lease ran out, and the run finishes there", async () => {
		const id = cardIn("Done");
		const marker = join(host.root, "let-v4-pass");
		const sha = commitTest(a, `if [ -f '${marker}' ]; then exit 0; fi; sleep 60`);
		tag(a, "v4.0.0", [id]);
		const short = { BOARDS_RELEASE_LEASE_MS: "1500" };
		postPush(a, "git push origin v4.0.0", short);
		const run = runOf("v4.0.0");
		await until("the run's first line", () => existsSync(join(board.paths?.testRuns ?? "", `${run}.log`)) && hostLog(run).includes("testing"));
		// a goes to sleep for good: its runner stops renewing.
		const pid = Number(startsOf(run)[0]?.pid);
		process.kill(-pid, "SIGKILL");
		await until("the run to be gone", () => !alive(pid));
		pull(b);
		expect(b.world.git(b.repo, "rev-parse", "HEAD")).toBe(sha);
		await Bun.sleep(1_700);
		writeFileSync(marker, "");
		// c's checkout lacks the tagged commit on its base branch: it says so,
		// and takes nothing.
		expect(sessionStart(c)).toContain(`Release v4.0.0's test run on ${thisMachine(a.env).name} has not renewed its claim for`);
		expect(startsOf(run).length).toBe(1);
		expect(sessionStart(b)).toContain(`Release v4.0.0's test run on ${thisMachine(a.env).name} had not renewed its claim for`);
		const fin = await until("v4.0.0", () => finished("v4.0.0"));
		expect(fin).toMatchObject({ result: "passed", released: [id] });
		expect(startsOf(run).at(-1)).toMatchObject({ restart: true, machine: idB, takenFrom: thisMachine(a.env).name });
		expect(events("test-run").find((e) => e.run === run)).toMatchObject({ result: "passed", machine: idB });
		expect(hostLog(run)).toContain("stopped renewing its claim on this run, so");
		expect(hostLog(run)).toContain(`in ${join(b.env.XDG_STATE_HOME, "coder-fleet-boards", "runs", `RS-${run}`)}`);
		// a, waking, has nothing to restart: the run is b's, and finished.
		expect(sessionStart(a)).not.toContain("v4.0.0");
	}, 40_000);

	// The host's own sessions run the local path, which judges runs by pid on
	// the host: a run held on another machine must never be judged there.
	it("leaves a run held on another machine alone at a session start on the host, and takes that machine's result", () => {
		const id = cardIn("Done");
		const commit = host.git(hostRepo, "rev-parse", "HEAD");
		// A pid that no longer runs on this machine, as a client's pid is to the host.
		const gone = Bun.spawnSync(["true"]).pid;
		const holder = { machine: "f".repeat(32), name: "elsewhere", pid: gone };
		const release = "20261130T000000-held";
		const claimed = board.store.claimRelease(
			{ event: "release-started", source: "hook", release, tag: "v6.0.0", tagObject: "0".repeat(40), commit, gitDir: join(hostRepo, ".git"), cards: [id], run: release },
			{ runOn: holder, leaseMs: 600_000 },
		);
		expect(claimed?.event.release).toBe(release);
		expect(sessionStart(onHost)).not.toContain("v6.0.0");
		expect(startsOf(release).length).toBe(1);
		expect(board.store.recordRun(release, holder, { event: "test-run", source: "hook", commit, result: "passed", exit: 0 })).toMatchObject({ result: "passed", machine: holder.machine });
		expect(board.store.finishRelease({ release, outcome: "passed", output: "" })).toContain("passed its test gate");
		expect(columnOf(id)).toBe("Released");
	});

	it("stops a runner still alive when it finds its claim taken, which records nothing and writes nothing into the taker's log", async () => {
		const id = cardIn("Done");
		const marker = join(host.root, "let-v5-pass");
		// Each run waits for the marker, so b's run is still going when a wakes.
		commitTest(a, `until [ -f '${marker}' ]; do sleep 0.1; done; echo b-ran`);
		tag(a, "v5.0.0", [id]);
		const short = { BOARDS_RELEASE_LEASE_MS: "1500" };
		postPush(a, "git push origin v5.0.0", short);
		const run = runOf("v5.0.0");
		await until("the run's first line", () => existsSync(join(board.paths?.testRuns ?? "", `${run}.log`)) && hostLog(run).includes("testing"));
		// a's machine sleeps: its runner and command are suspended, not killed.
		const pid = Number(startsOf(run)[0]?.pid);
		process.kill(-pid, "SIGSTOP");
		try {
			pull(b);
			await Bun.sleep(1_700);
			expect(sessionStart(b)).toContain("took it over");
		} finally {
			process.kill(-pid, "SIGCONT");
		}
		// a wakes while b's run goes on, finds the run b's, stops its command and exits.
		await until("a's runner to stop", () => !alive(pid), 8_000);
		expect(board.store.runLeases().find((l) => l.release === run)).toMatchObject({ machine: idB, expired: false });
		expect(hostLog(run)).not.toContain("records no result");
		const was = { machine: idA, name: thisMachine(a.env).name, pid };
		expect(() => board.store.appendRunLog(run, "late from a\n", was)).toThrow(/is no longer held by/);
		expect(hostLog(run)).not.toContain("late from a");
		writeFileSync(marker, "");
		await until("v5.0.0", () => finished("v5.0.0"));
		expect(events("test-run").filter((e) => e.run === run).map((e) => e.machine)).toEqual([idB]);
		expect(finished("v5.0.0")).toMatchObject({ result: "passed", released: [id] });
		expect(hostLog(run)).toContain("b-ran");
		expect(hostLog(run)).not.toContain("records no result");
	}, 40_000);

	it("keeps the token out of every hook's words, the host's logs and its trail", async () => {
		const serviceLog = await service.stop();
		expect(seen.length).toBeGreaterThan(20);
		for (const text of seen) expect(text).not.toContain(TOKEN);
		expect(serviceLog).toContain("POST /v1/boards/RS/holdRun 200");
		expect(serviceLog).not.toContain(TOKEN);
		const dir = board.paths?.testRuns ?? "";
		for (const f of readdirSync(dir)) expect(readFileSync(join(dir, f), "utf8")).not.toContain(TOKEN);
		expect(JSON.stringify(readEvents(board) as LoggedEvent[])).not.toContain(TOKEN);
	});
});
