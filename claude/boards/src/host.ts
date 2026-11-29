import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, fchmodSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { basename, dirname, join } from "node:path";
import { shellQuote } from "./board.ts";
import { type Env, hostConfigDir, privateStateDir } from "./paths.ts";
import { COMPILED } from "./self.ts";
import { DEFAULT_PORT } from "./service-protocol.ts";

// The board service's host side: the shared token, and on macOS the launchd
// user agent that starts `boards serve` at login and keeps it running.
//
// The token is 32 bytes from the CSPRNG, base64url, in
// <hostConfigDir>/token, made 0600 in a 0700 directory, outside the boards
// root and so outside anything the service serves. It is made once and kept:
// a rerun of the setup reuses it. A token file or directory that is a
// symlink, is another user's or is open to group or others is refused, and no
// message ever carries the token's text. The setup prints the file's path,
// never the token: it runs in a Claude session, and the token must never enter
// one, so the human reads the file in his own terminal.

export const LABEL = "ai.rzem.coder-fleet.boards-serve";

// Where the client setting CF-51.3 builds is planned to live. Nothing reads
// it yet; the setup names it so the human knows where the values will go.
export const CLIENT_SETTING_PLACEHOLDER = "~/.config/boards-remote.json";

export class HostRefused extends Error {}

export function tokenPath(env: Env = process.env): string {
	return join(hostConfigDir(env), "token");
}

function refuse(path: string, why: string): never {
	throw new HostRefused(`${path} ${why}, so the board service will not use it. Remove it and run the setup again.`);
}

// How the checks look at a path: lstat, which a test replaces to show a path
// another user owns, since only root can make one.
export type Lstat = (path: string) => ReturnType<typeof lstatSync>;

// A path that is this user's own and closed to group and others.
function checkPrivate(path: string, kind: "directory" | "file", lstat: Lstat = lstatSync): void {
	const st = lstat(path);
	const uid = process.getuid?.();
	if (st.isSymbolicLink()) refuse(path, "is a symlink");
	if (kind === "directory" ? !st.isDirectory() : !st.isFile()) refuse(path, `is not a ${kind}`);
	if (uid !== undefined && st.uid !== uid) refuse(path, "belongs to another user");
	if (st.mode & 0o077) refuse(path, "can be read or written by group or others");
}

function privateDir(dir: string): string {
	mkdirSync(dirname(dir), { recursive: true });
	try {
		mkdirSync(dir, { mode: 0o700 });
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
	}
	checkPrivate(dir, "directory");
	return dir;
}

const TOKEN = /^[A-Za-z0-9_-]{43,}$/;

// The token, as the service reads it at start.
export function readHostToken(env: Env = process.env, lstat: Lstat = lstatSync): string {
	const path = tokenPath(env);
	try {
		checkPrivate(dirname(path), "directory", lstat);
		checkPrivate(path, "file", lstat);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new HostRefused(`There is no board service token at ${path}: run the setup on this machine first (/coder-fleet:board-host).`);
		throw e;
	}
	const token = readFileSync(path, "utf8").trim();
	if (!TOKEN.test(token)) refuse(path, "does not hold a token the setup made");
	return token;
}

// The token, made now when there is none. Exclusive, so two setups at once
// never write two tokens.
export function ensureHostToken(env: Env = process.env): { token: string; created: boolean } {
	const path = tokenPath(env);
	privateDir(dirname(path));
	let fd: number;
	try {
		fd = openSync(path, "wx", 0o600);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
		return { token: readHostToken(env), created: false };
	}
	const token = randomBytes(32).toString("base64url");
	try {
		fchmodSync(fd, 0o600);
		writeSync(fd, `${token}\n`);
	} finally {
		closeSync(fd);
	}
	return { token, created: true };
}

// What the launchd agent runs. `dir`: the newest boards-<version> in the
// plugin's data directory, chosen at each start, since a plugin update puts
// a new version there and removes the old ones. `binary`: that one file, for
// a binary not named by version (a build in a checkout).
export type Target = { dir: string } | { binary: string };

export function launcherScript(target: Target, port: number): string {
	const head = [
		"#!/bin/bash",
		"# The board service's launcher, written by `boards host setup` and replaced",
		"# by each rerun. The launchd agent runs it; it starts `boards serve`.",
		`port=${shellQuote(String(port))}`,
	];
	if ("binary" in target) return [...head, `exec ${shellQuote(target.binary)} serve --port "$port"`, ""].join("\n");
	return [
		...head,
		`bin_dir=${shellQuote(target.dir)}`,
		"# newer <a> <b>: success when version a is newer than b.",
		"newer() {",
		'  local a="$1" b="$2" x y',
		'  while [ -n "$a" ] || [ -n "$b" ]; do',
		'    case "$a" in *.*) x="${a%%.*}"; a="${a#*.}" ;; *) x="$a"; a="" ;; esac',
		'    case "$b" in *.*) y="${b%%.*}"; b="${b#*.}" ;; *) y="$b"; b="" ;; esac',
		"    x=$((10#${x:-0})); y=$((10#${y:-0}))",
		'    [ "$x" -gt "$y" ] && return 0',
		'    [ "$x" -lt "$y" ] && return 1',
		"  done",
		"  return 1",
		"}",
		'best=""',
		'pick=""',
		'for f in "$bin_dir"/boards-*; do',
		'  [ -f "$f" ] && [ -x "$f" ] || continue',
		'  v="${f##*/boards-}"',
		"  case \"$v\" in ''|*[!0-9.]*|.*|*.|*..*) continue ;; esac",
		'  if [ -z "$best" ] || newer "$v" "$best"; then best="$v"; pick="$f"; fi',
		"done",
		'if [ -z "$pick" ]; then',
		"  printf '%s boards-serve: no boards-<version> binary in %s yet; launchd starts this again shortly\\n' \"$(date -u +%Y-%m-%dT%H:%M:%SZ)\" \"$bin_dir\" >&2",
		"  exit 1",
		"fi",
		'exec "$pick" serve --port "$port"',
		"",
	].join("\n");
}

function xml(s: string): string {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// The agent: RunAtLoad and KeepAlive, its output to a log in the state
// directory, and only the variables the service needs to find the same
// boards, the same state directory and the same tools: never the setup's
// whole environment, which may hold secrets.
export function plist(launcher: string, log: string, env: Env): string {
	const vars: [string, string][] = [];
	for (const k of ["PATH", "XDG_CONFIG_HOME", "XDG_STATE_HOME"]) {
		const v = env[k];
		if (v && (k === "PATH" || v.startsWith("/"))) vars.push([k, v]);
	}
	const lines = [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
		'<plist version="1.0">',
		"<dict>",
		"\t<key>Label</key>",
		`\t<string>${LABEL}</string>`,
		"\t<key>ProgramArguments</key>",
		"\t<array>",
		"\t\t<string>/bin/bash</string>",
		`\t\t<string>${xml(launcher)}</string>`,
		"\t</array>",
		"\t<key>RunAtLoad</key>",
		"\t<true/>",
		"\t<key>KeepAlive</key>",
		"\t<true/>",
		"\t<key>StandardOutPath</key>",
		`\t<string>${xml(log)}</string>`,
		"\t<key>StandardErrorPath</key>",
		`\t<string>${xml(log)}</string>`,
	];
	if (vars.length) {
		lines.push("\t<key>EnvironmentVariables</key>", "\t<dict>");
		for (const [k, v] of vars) lines.push(`\t\t<key>${k}</key>`, `\t\t<string>${xml(v)}</string>`);
		lines.push("\t</dict>");
	}
	lines.push("</dict>", "</plist>", "");
	return lines.join("\n");
}

// Replaced whole, so launchd never reads half a file.
function writeWhole(path: string, text: string, mode: number): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
	try {
		writeFileSync(tmp, text, { mode });
		chmodSync(tmp, mode);
		renameSync(tmp, path);
	} catch (e) {
		try {
			unlinkSync(tmp);
		} catch {}
		throw e;
	}
}

export interface Address {
	url: string;
	kind: "LAN" | "tailnet";
	iface: string;
}

// This machine's IPv4 addresses but loopback, a tailnet's (100.64.0.0/10)
// told apart from the LAN's.
export function hostAddresses(port: number, ifaces = networkInterfaces()): Address[] {
	const out: Address[] = [];
	for (const [iface, list] of Object.entries(ifaces)) {
		for (const a of list ?? []) {
			if (a.family !== "IPv4" || a.internal) continue;
			const [first, second] = a.address.split(".").map(Number);
			const tailnet = first === 100 && (second ?? 0) >= 64 && (second ?? 0) <= 127;
			out.push({ url: `http://${a.address}:${port}`, kind: tailnet ? "tailnet" : "LAN", iface });
		}
	}
	return out.sort((a, b) => (a.kind === b.kind ? a.url.localeCompare(b.url) : a.kind === "LAN" ? -1 : 1));
}

export type Run = (argv: string[]) => { code: number; err: string };

function launchctl(argv: string[]): { code: number; err: string } {
	const p = Bun.spawnSync(["launchctl", ...argv], { stdout: "pipe", stderr: "pipe" });
	return { code: p.exitCode ?? -1, err: p.stderr.toString().trim() };
}

export interface SetupOptions {
	env: Env;
	binary: string; // the boards binary the setup runs from
	port?: number;
	platform?: string;
	launchctl?: Run; // tests give their own, so nothing is loaded
	uid?: number;
	addresses?: Address[];
}

// The binary's version from its name, boards-<version>, when it has one.
function versioned(binary: string): boolean {
	return /^boards-[0-9]+(\.[0-9]+)*$/.test(basename(binary));
}

export interface SetupResult {
	message: string;
	launcher: string;
	plist: string;
	log: string;
}

const NOT_MACOS = "The board service is set up on macOS hosts only for now; this machine is not macOS, so nothing was set up.";

export function setupHost(opts: SetupOptions): SetupResult {
	if ((opts.platform ?? process.platform) !== "darwin") throw new HostRefused(NOT_MACOS);
	const { env } = opts;
	const port = opts.port ?? DEFAULT_PORT;
	const home = env.HOME;
	if (!home?.startsWith("/")) throw new HostRefused("HOME is not set to an absolute path, so there is nowhere to put the launchd agent.");
	// The token itself never leaves this call: the setup runs inside a Claude
	// session, so its output names only the file the human reads it from.
	const { created } = ensureHostToken(env);
	const tokenFile = tokenPath(env);
	const dir = privateDir(join(privateStateDir(env), "host"));
	const launcher = join(dir, "boards-serve.sh");
	const log = join(dir, "serve.log");
	const target: Target = versioned(opts.binary) ? { dir: dirname(opts.binary) } : { binary: opts.binary };
	writeWhole(launcher, launcherScript(target, port), 0o700);
	const plistPath = join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
	writeWhole(plistPath, plist(launcher, log, env), 0o644);

	const run = opts.launchctl ?? launchctl;
	const uid = opts.uid ?? process.getuid?.() ?? 0;
	// A rerun replaces the agent: out with the old one, whatever state it is
	// in, then in with the new. bootout returns before the old one has quite
	// gone, so bootstrap is tried a few times.
	run(["bootout", `gui/${uid}/${LABEL}`]);
	run(["enable", `gui/${uid}/${LABEL}`]);
	let loaded = run(["bootstrap", `gui/${uid}`, plistPath]);
	for (let i = 0; loaded.code !== 0 && i < 10; i++) {
		Bun.sleepSync(500);
		loaded = run(["bootstrap", `gui/${uid}`, plistPath]);
	}
	if (loaded.code !== 0) throw new HostRefused(`launchctl could not load ${plistPath} (exit ${loaded.code}): ${loaded.err}`);

	const addresses = opts.addresses ?? hostAddresses(port);
	const message = [
		`The board service is set up: launchd starts it at login and keeps it running (agent ${LABEL}, ${plistPath}).`,
		"binary" in target
			? `It runs ${opts.binary}, which is not a release binary named by version, so a plugin update does not move it on; run the setup from the installed plugin to follow updates.`
			: `It runs the newest boards binary in ${target.dir}, so it follows plugin updates.`,
		`Its log is ${log}.`,
		"",
		"Addresses:",
		...(addresses.length ? addresses.map((a) => `  ${a.url}  (${a.kind}, ${a.iface})`) : ["  none found: this machine has no network address but loopback right now"]),
		"",
		`Token file${created ? " (a new token)" : " (the token made before)"}: ${tokenFile}`,
		`To copy the token, run this in your own terminal, not in a Claude session: cat ${shellQuote(tokenFile)}`,
		"",
		`On each other machine, put one address and the token in the boards host setting, planned for ${CLIENT_SETTING_PLACEHOLDER}; CF-51.3 builds it, and nothing reads it yet.`,
	].join("\n");
	return { message, launcher, plist: plistPath, log };
}

const HOST_USAGE = "Usage: boards host setup [--port <port>]";

// What a test puts in place of the machine: the binary, the platform and
// launchctl, so the command runs whole without loading anything.
export type HostMachine = Partial<Pick<SetupOptions, "binary" | "platform" | "launchctl" | "uid" | "addresses">>;

export function hostMain(argv: string[], env: Env = process.env, machine: HostMachine = {}): number {
	const [sub, ...rest] = argv;
	if (sub !== "setup") throw new Error(HOST_USAGE);
	let port = DEFAULT_PORT;
	for (let i = 0; i < rest.length; i += 2) {
		const v = rest[i + 1];
		if (rest[i] !== "--port" || v === undefined || !/^[0-9]+$/.test(v) || Number(v) < 1 || Number(v) > 65535) throw new Error(HOST_USAGE);
		port = Number(v);
	}
	if ((machine.platform ?? process.platform) !== "darwin") throw new HostRefused(NOT_MACOS);
	const binary = machine.binary ?? (COMPILED ? process.execPath : undefined);
	if (!binary) throw new HostRefused("Run the setup from the boards binary (scripts/boards.sh host setup in the plugin), not from source: the launchd agent needs a binary to start.");
	console.log(setupHost({ ...machine, env, binary, port }).message);
	return 0;
}
