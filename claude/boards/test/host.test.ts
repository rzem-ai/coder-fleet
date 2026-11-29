import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Address, ensureHostToken, HostRefused, hostAddresses, LABEL, launcherScript, readHostToken, setupHost, tokenPath } from "../src/host.ts";
import { World } from "./fixtures.ts";

// CF-51.2 criterion 0: the host setup, in a temporary HOME, with launchctl
// replaced by a recorder so nothing is loaded on this machine.
const w = new World("host");
afterAll(() => w.dispose());
const asRoot = process.getuid?.() === 0;

function envIn(name: string) {
	const root = join(w.root, name);
	for (const d of ["config", "home", "state"]) mkdirSync(join(root, d), { recursive: true });
	return { ...w.env, XDG_CONFIG_HOME: join(root, "config"), HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), PATH: "/usr/bin:/bin", SECRET_KEY: "do-not-copy" };
}

function recorder() {
	const calls: string[][] = [];
	return { calls, run: (argv: string[]) => (calls.push(argv), { code: 0, err: "" }) };
}

const ADDRESSES: Address[] = [
	{ url: "http://10.0.0.31:4580", kind: "LAN", iface: "en0" },
	{ url: "http://100.82.96.107:4580", kind: "tailnet", iface: "utun4" },
];

describe("the token", () => {
	it("is made once, 0600 in a 0700 directory beside the boards root, and reused after", () => {
		const env = envIn("token");
		const first = ensureHostToken(env);
		expect(first.created).toBe(true);
		expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(tokenPath(env)).toBe(join(env.XDG_CONFIG_HOME, "boards-host", "token"));
		expect(statSync(tokenPath(env)).mode & 0o777).toBe(0o600);
		expect(statSync(join(env.XDG_CONFIG_HOME, "boards-host")).mode & 0o777).toBe(0o700);
		expect(ensureHostToken(env)).toEqual({ token: first.token, created: false });
		expect(readHostToken(env)).toBe(first.token);
		expect(ensureHostToken(envIn("token-other")).token).not.toBe(first.token);
	});

	it.skipIf(asRoot)("is refused when group or others can read it, or it is a symlink, and the refusal never carries it", () => {
		const env = envIn("token-loose");
		const { token } = ensureHostToken(env);
		chmodSync(tokenPath(env), 0o640);
		expect(() => readHostToken(env)).toThrow(HostRefused);
		try {
			readHostToken(env);
		} catch (e) {
			expect((e as Error).message).toContain("group or others");
			expect((e as Error).message).not.toContain(token);
		}
		const link = envIn("token-link");
		mkdirSync(join(link.XDG_CONFIG_HOME, "boards-host"), { mode: 0o700 });
		symlinkSync(tokenPath(env), tokenPath(link));
		expect(() => readHostToken(link)).toThrow(/is a symlink/);
		expect(() => ensureHostToken(link)).toThrow(/is a symlink/);
	});

	it("is refused, not made, when the service starts without one", () => {
		expect(() => readHostToken(envIn("token-none"))).toThrow(/no board service token/);
	});

	const refusal = (fn: () => unknown): string => {
		try {
			fn();
		} catch (e) {
			expect(e).toBeInstanceOf(HostRefused);
			return (e as Error).message;
		}
		return "";
	};

	it("is refused when its directory is open to group or others, the file still 0600, and serve will not start", () => {
		const CLI = join(import.meta.dir, "..", "src", "cli.ts");
		for (const mode of [0o755, 0o750, 0o705, 0o770]) {
			const env = envIn(`token-dir-${mode.toString(8)}`);
			const { token } = ensureHostToken(env);
			const dir = join(env.XDG_CONFIG_HOME, "boards-host");
			chmodSync(dir, mode);
			expect(statSync(tokenPath(env)).mode & 0o777).toBe(0o600);
			const message = refusal(() => readHostToken(env));
			expect(message).toBe(`${dir} can be read or written by group or others, so the board service will not use it. Remove it and run the setup again.`);
			const serve = Bun.spawnSync([process.execPath, "--no-env-file", CLI, "serve", "--port", "0", "--listen", "127.0.0.1"], {
				env: env as Record<string, string>,
				stdout: "pipe",
				stderr: "pipe",
				timeout: 10_000,
			});
			expect(serve.exitCode).toBe(1);
			expect(serve.stderr.toString()).toContain(`${dir} can be read or written by group or others`);
			expect(serve.stdout.toString() + serve.stderr.toString()).not.toContain(token);
		}
	}, 30_000);

	it("is refused when the file or its directory belongs to another user, and the refusal never carries it", () => {
		const env = envIn("token-owner");
		const { token } = ensureHostToken(env);
		const dir = join(env.XDG_CONFIG_HOME, "boards-host");
		// Only root can make a path another user owns, so lstat says one is.
		const ownedByAnother = (who: string) => (p: string) => {
			const real = lstatSync(p);
			return p === who ? Object.assign(Object.create(Object.getPrototypeOf(real)), real, { uid: real.uid + 1 }) : real;
		};
		for (const who of [dir, tokenPath(env)]) {
			const message = refusal(() => readHostToken(env, ownedByAnother(who)));
			expect(message).toBe(`${who} belongs to another user, so the board service will not use it. Remove it and run the setup again.`);
			expect(message).not.toContain(token);
		}
		expect(readHostToken(env)).toBe(token);
	});
});

describe("the launcher", () => {
	const bin = join(w.root, "data", "bin");
	mkdirSync(bin, { recursive: true });
	const fake = (name: string) => {
		writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*"\n`);
		chmodSync(join(bin, name), 0o755);
	};
	const launcher = join(w.root, "launcher.sh");
	writeFileSync(launcher, launcherScript({ dir: bin }, 4580));
	const start = () => {
		const p = Bun.spawnSync(["/bin/bash", launcher], { stdout: "pipe", stderr: "pipe" });
		return { code: p.exitCode, out: p.stdout.toString().trim(), err: p.stderr.toString() };
	};

	it("runs the newest boards-<version> in the data directory, and still finds one after a plugin update replaces it", () => {
		fake("boards-0.80.1");
		fake("boards-0.81.3");
		writeFileSync(join(bin, ".boards-unavailable-0.82.0"), "fetch-failed\n");
		writeFileSync(join(bin, "boards-0.99.0.tmp"), "");
		expect(start().out).toBe("boards-0.81.3 serve --port 4580");
		// The update: boards-binary.sh prunes the older versions and puts the new one in.
		rmSync(join(bin, "boards-0.80.1"));
		rmSync(join(bin, "boards-0.81.3"));
		fake("boards-0.82.0");
		expect(start().out).toBe("boards-0.82.0 serve --port 4580");
		fake("boards-0.9.0");
		fake("boards-0.10.0");
		expect(start().out).toBe("boards-0.82.0 serve --port 4580");
		fake("boards-1.0.0");
		expect(start().out).toBe("boards-1.0.0 serve --port 4580");
	});

	it("exits non-zero with a line in the log when there is no binary, so launchd tries again", () => {
		for (const f of ["boards-0.82.0", "boards-0.9.0", "boards-0.10.0", "boards-1.0.0"]) rmSync(join(bin, f));
		const r = start();
		expect(r.code).toBe(1);
		expect(r.err).toContain(`no boards-<version> binary in ${bin}`);
	});

	it("runs a binary not named by version as it is", () => {
		const one = join(w.root, "boards-darwin-arm64");
		writeFileSync(one, '#!/bin/sh\necho "fixed $*"\n');
		chmodSync(one, 0o755);
		const path = join(w.root, "fixed.sh");
		writeFileSync(path, launcherScript({ binary: one }, 4999));
		expect(Bun.spawnSync(["/bin/bash", path]).stdout.toString().trim()).toBe("fixed serve --port 4999");
	});
});

describe("the setup", () => {
	it("refuses a host that is not macOS, and sets nothing up", () => {
		const env = envIn("linux");
		const rec = recorder();
		expect(() => setupHost({ env, binary: "/x/bin/boards-1.0.0", platform: "linux", launchctl: rec.run, addresses: ADDRESSES })).toThrow(
			"The board service is set up on macOS hosts only for now; this machine is not macOS, so nothing was set up.",
		);
		expect(existsSync(tokenPath(env))).toBe(false);
		expect(rec.calls).toEqual([]);
	});

	const env = envIn("mac");
	const data = join(w.root, "mac-data", "bin");
	const rec = recorder();
	const first = setupHost({ env, binary: join(data, "boards-0.81.3"), port: 4580, platform: "darwin", launchctl: rec.run, uid: 501, addresses: ADDRESSES });
	const token = readHostToken(env);

	it("writes a launchd agent that starts at login and stays running, through the launcher, logging to the state directory", () => {
		expect(first.plist).toBe(join(env.HOME, "Library", "LaunchAgents", `${LABEL}.plist`));
		const text = readFileSync(first.plist, "utf8");
		expect(text).toContain(`<key>Label</key>\n\t<string>${LABEL}</string>`);
		expect(text).toContain(`<key>ProgramArguments</key>\n\t<array>\n\t\t<string>/bin/bash</string>\n\t\t<string>${first.launcher}</string>\n\t</array>`);
		expect(text).toContain("<key>RunAtLoad</key>\n\t<true/>");
		expect(text).toContain("<key>KeepAlive</key>\n\t<true/>");
		expect(first.log).toBe(join(env.XDG_STATE_HOME, "coder-fleet-boards", "host", "serve.log"));
		expect(text).toContain(`<key>StandardOutPath</key>\n\t<string>${first.log}</string>`);
		expect(text).toContain(`<key>StandardErrorPath</key>\n\t<string>${first.log}</string>`);
		expect(text).toContain(`<key>XDG_CONFIG_HOME</key>\n\t\t<string>${env.XDG_CONFIG_HOME}</string>`);
		expect(text).toContain("<key>PATH</key>\n\t\t<string>/usr/bin:/bin</string>");
		expect(text).not.toContain("SECRET_KEY");
		expect(text).not.toContain(token);
		if (existsSync("/usr/bin/plutil")) expect(Bun.spawnSync(["/usr/bin/plutil", "-lint", first.plist]).exitCode).toBe(0);
		const launcher = readFileSync(first.launcher, "utf8");
		expect(launcher).toContain(`bin_dir='${data}'`);
		expect(launcher).not.toContain(token);
		expect(statSync(first.launcher).mode & 0o777).toBe(0o700);
	});

	it("loads it with launchctl in the user's gui domain, replacing any agent already there", () => {
		expect(rec.calls).toEqual([
			["bootout", `gui/501/${LABEL}`],
			["enable", `gui/501/${LABEL}`],
			["bootstrap", "gui/501", first.plist],
		]);
	});

	it("prints the LAN and tailnet addresses, the token file and how to read it outside the session, never the token", () => {
		expect(first.message).toContain("http://10.0.0.31:4580  (LAN, en0)");
		expect(first.message).toContain("http://100.82.96.107:4580  (tailnet, utun4)");
		expect(first.message).toContain(`Token file (a new token): ${tokenPath(env)}`);
		expect(first.message).toContain(`run this in your own terminal, not in a Claude session: cat '${tokenPath(env)}'`);
		expect(first.message).not.toContain(token);
		expect(first.message).toContain("On each other machine, run `boards remote set <address>` with one of the addresses above, in your own terminal");
	});

	it("on a rerun keeps the token, replaces the agent and its files, and says the token is the one made before", () => {
		const again = recorder();
		const second = setupHost({ env, binary: join(data, "boards-0.82.0"), port: 4590, platform: "darwin", launchctl: again.run, uid: 501, addresses: ADDRESSES });
		expect(readHostToken(env)).toBe(token);
		expect(second.message).toContain(`Token file (the token made before): ${tokenPath(env)}`);
		expect(second.message).not.toContain(token);
		expect(second.plist).toBe(first.plist);
		expect(readFileSync(second.launcher, "utf8")).toContain("port='4590'");
		expect(again.calls.map((c) => c[0])).toEqual(["bootout", "enable", "bootstrap"]);
	});

	it("tries bootstrap again while the old agent is still going, and fails naming launchctl when it never loads", () => {
		let n = 0;
		const slow = (argv: string[]) => (argv[0] === "bootstrap" && n++ < 2 ? { code: 5, err: "Input/output error" } : { code: 0, err: "" });
		expect(() => setupHost({ env, binary: join(data, "boards-0.82.0"), platform: "darwin", launchctl: slow, uid: 501, addresses: ADDRESSES })).not.toThrow();
		expect(n).toBe(3);
		const never = (argv: string[]) => (argv[0] === "bootstrap" ? { code: 5, err: "Input/output error" } : { code: 0, err: "" });
		expect(() => setupHost({ env, binary: join(data, "boards-0.82.0"), platform: "darwin", launchctl: never, uid: 501, addresses: ADDRESSES })).toThrow(/launchctl could not load .* \(exit 5\): Input\/output error/);
	}, 15_000);

	it("tells a tailnet address from a LAN one", () => {
		const ifaces = {
			lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
			en0: [{ address: "10.0.0.31", family: "IPv4", internal: false }, { address: "fe80::1", family: "IPv6", internal: false }],
			utun4: [{ address: "100.82.96.107", family: "IPv4", internal: false }],
			en1: [{ address: "100.20.0.1", family: "IPv4", internal: false }],
		} as unknown as Parameters<typeof hostAddresses>[1];
		expect(hostAddresses(4580, ifaces)).toEqual([
			{ url: "http://10.0.0.31:4580", kind: "LAN", iface: "en0" },
			{ url: "http://100.20.0.1:4580", kind: "LAN", iface: "en1" },
			{ url: "http://100.82.96.107:4580", kind: "tailnet", iface: "utun4" },
		]);
	});

	it("as a command, puts no token on stdout or stderr: a first run, a rerun, and each refusal", () => {
		const SETUP = join(import.meta.dir, "host-setup.ts");
		const runEnv = envIn("process");
		const bin = join(w.root, "process-data", "bin", "boards-0.81.3");
		const setup = (platform: string, launchctl: string) => {
			const p = Bun.spawnSync([process.execPath, "--no-env-file", SETUP, bin, platform, launchctl], { env: runEnv as Record<string, string>, stdout: "pipe", stderr: "pipe" });
			return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
		};
		const first = setup("darwin", "ok");
		expect(first).toMatchObject({ code: 0, err: "" });
		const token = readHostToken(runEnv);
		expect(first.out).toContain(tokenPath(runEnv));
		const runs = [first, setup("darwin", "ok"), setup("darwin", "fail"), setup("linux", "ok")];
		expect(runs.map((r) => r.code)).toEqual([0, 0, 1, 1]);
		expect(runs[2]?.err).toContain("launchctl could not load");
		for (const r of runs) {
			expect(r.out).not.toContain(token);
			expect(r.err).not.toContain(token);
		}
		chmodSync(tokenPath(runEnv), 0o644);
		const loose = setup("darwin", "ok");
		expect(loose.code).toBe(1);
		expect(loose.err).toContain("group or others");
		expect(loose.out + loose.err).not.toContain(token);
	}, 30_000);
});

// Each sentence that would read, print or show the token or its file and
// does not forbid it. A mention of the file's path, which the setup prints,
// is not the token.
function unforbidden(text: string): string[] {
	return text
		.split(/(?<=[.!?:])\s+|\n+/)
		.map((s) => s.trim())
		.filter((s) => {
			const about = s.replace(/the token file's path|where the token file is/gi, "");
			return /\b(cat|read|reads|print|prints|show|shows|display|displays|contents)\b/i.test(about) && /\btoken\b/i.test(about) && !/\b(never|not|no)\b/i.test(about);
		});
}

describe("the plugin command", () => {
	const command = readFileSync(join(import.meta.dir, "..", "..", "coder-fleet", "commands", "board-host.md"), "utf8");

	it("runs host setup and nothing that would print the token", () => {
		expect(command).toContain('"${CLAUDE_PLUGIN_ROOT}/scripts/boards.sh" host setup');
		// Every command it tells the session to run: the launcher by its path, in backticks.
		const runs = [...command.matchAll(/`([^`]*scripts\/boards\.sh[^`]*)`/g)].map((m) => m[1]);
		expect(runs.length).toBeGreaterThan(0);
		for (const r of runs) expect(r).toMatch(/host setup( --port <port>)?$/);
		expect(command).not.toMatch(/host token/);
		expect(unforbidden(command)).toEqual([]);
	});

	it("has a guard that catches an instruction to show the token", () => {
		for (const bad of ["Read the token file and show it.", "Print the token for the human.", "DISPLAY the token file's contents.", "Then cat the token file."]) {
			expect(unforbidden(bad)).toEqual([bad]);
		}
		expect(unforbidden("Never read the token file. Print the token file's path as it is.")).toEqual([]);
	});
});
