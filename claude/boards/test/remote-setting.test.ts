import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readRemoteSetting, RemoteRefused, remoteTokenPath, urlPath, writeRemoteSetting } from "../src/remote-setting.ts";
import { boardsStore } from "../src/storage.ts";
import { World } from "./fixtures.ts";

// CF-51.3 review round 1: every check on the boards host setting refuses the
// whole setting, never falls back to the machine's own boards, and says why
// in the CLI, at session start and in the status lines, with no token text.
// Each case is a fresh machine with a good setting, then broken one way.
const SRC = join(import.meta.dir, "..", "src");
const CLI = join(SRC, "cli.ts");
const TOKEN = `${"t".repeat(40)}Tok`;
const URL = "http://127.0.0.1:1";

const worlds: World[] = [];
afterAll(() => {
	for (const w of worlds) w.dispose();
});

interface Machine {
	env: Record<string, string>;
	repo: string;
	root: string;
	dir: string;
}

function machine(): Machine {
	const w = new World("remote-setting");
	worlds.push(w);
	const env = { ...(w.env as Record<string, string>), XDG_STATE_HOME: join(w.root, "state") };
	writeRemoteSetting(env, URL, TOKEN);
	return { env, repo: w.repo("rr", "https://example.com/o/rr"), root: w.root, dir: join(env.XDG_CONFIG_HOME as string, "boards-remote") };
}

function run(m: Machine, argv: string[], stdin = ""): { code: number; out: string; err: string } {
	const p = Bun.spawnSync(argv, { cwd: m.repo, env: { ...m.env, CLAUDE_PROJECT_DIR: m.repo }, stdin: new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
	return { code: p.exitCode ?? -1, out: p.stdout.toString(), err: p.stderr.toString() };
}

// The machine with its setting broken: refused by the store, the CLI, session
// start and the status lines alike, each naming `why`, none falling back to
// a local boards root, none carrying the token.
function refusedEverywhere(m: Machine, why: string): void {
	expect(() => boardsStore(m.env)).toThrow(RemoteRefused);
	expect(() => boardsStore(m.env)).toThrow(why);
	const list = run(m, ["bun", "--no-env-file", CLI, "list"]);
	expect(list.code).toBe(1);
	expect(list.err).toContain(why);
	expect(list.err).toContain("so the boards host setting is not used and no board is reached");
	const start = run(m, ["bun", "--no-env-file", join(SRC, "hooks", "session-start.ts")], JSON.stringify({ cwd: m.repo, session_id: "s", source: "startup" }));
	expect(start.code).toBe(0);
	const context = (JSON.parse(start.out) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
	expect(context).toContain(why);
	const lines = run(m, ["bun", "--no-env-file", CLI, "fleet", "status-lines", m.repo]);
	expect(lines.code).toBe(0);
	const facts = JSON.parse(lines.out) as { board: boolean; remote: { refused: boolean; reason: string } };
	expect(facts.board).toBe(false);
	expect(facts.remote.refused).toBe(true);
	expect(facts.remote.reason).toContain(why);
	for (const text of [list.out, list.err, start.out, start.err, lines.out, lines.err]) expect(text).not.toContain(TOKEN);
	expect(existsSync(join(m.env.XDG_CONFIG_HOME as string, "boards"))).toBe(false);
	expect(existsSync(join(m.env.HOME as string, ".config", "boards"))).toBe(false);
}

describe("the setting's directory", () => {
	for (const mode of [0o755, 0o770]) {
		it(`is refused when it is ${mode.toString(8)}`, () => {
			const m = machine();
			chmodSync(m.dir, mode);
			refusedEverywhere(m, "boards-remote can be read or written by group or others");
		});
	}

	it("is refused when it is a symlink to a directory holding a good setting", () => {
		const m = machine();
		const real = join(m.root, "real-setting");
		renameSync(m.dir, real);
		symlinkSync(real, m.dir);
		refusedEverywhere(m, "boards-remote is a symlink");
	});

	it("is refused when it is a regular file, not read as no setting", () => {
		const m = machine();
		rmSync(m.dir, { recursive: true });
		writeFileSync(m.dir, `${URL}\n`, { mode: 0o600 });
		refusedEverywhere(m, "boards-remote is not a directory");
	});
});

describe("the url file, which decides which host gets the token", () => {
	for (const [what, mode] of [
		["world-writable", 0o666],
		["group-writable", 0o620],
	] as const) {
		it(`is refused when it is ${what}`, () => {
			const m = machine();
			chmodSync(urlPath(m.env), mode);
			refusedEverywhere(m, "url can be read or written by group or others");
		});
	}

	it("is refused when it is a symlink to a good address file", () => {
		const m = machine();
		const real = join(m.root, "real-url");
		renameSync(urlPath(m.env), real);
		symlinkSync(real, urlPath(m.env));
		refusedEverywhere(m, "url is a symlink");
	});

	it("is refused when another user owns it", () => {
		const m = machine();
		const uid = process.getuid?.() ?? 0;
		const theirs = (p: string) => {
			const st = lstatSync(p);
			if (p !== urlPath(m.env)) return st;
			return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: uid + 1 }) as typeof st;
		};
		expect(() => readRemoteSetting(m.env, theirs)).toThrow(`${urlPath(m.env)} belongs to another user`);
		expect(readRemoteSetting(m.env)?.url).toBe(URL);
	});
});

describe("the token file", () => {
	it("is refused when it is missing beside a url, never read as no setting", () => {
		const m = machine();
		unlinkSync(remoteTokenPath(m.env));
		refusedEverywhere(m, "token is missing");
	});
});

describe("no setting", () => {
	it("is a missing directory, or a real one with no url in it", () => {
		const m = machine();
		unlinkSync(urlPath(m.env));
		expect(readRemoteSetting(m.env)).toBeNull();
		rmSync(m.dir, { recursive: true });
		expect(readRemoteSetting(m.env)).toBeNull();
		mkdirSync(m.dir, { mode: 0o700 });
		expect(readRemoteSetting(m.env)).toBeNull();
	});
});
