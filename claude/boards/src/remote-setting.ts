import { closeSync, fchmodSync, lstatSync, openSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { basename, join } from "node:path";
import { type Env, remoteConfigDir } from "./paths.ts";
import { checkPrivate, type Lstat, privateDir } from "./private-files.ts";
import { DEFAULT_PORT } from "./service-protocol.ts";

// The boards host setting: one per machine, for every board on it. Two files
// in <remoteConfigDir>, a 0700 directory beside the boards root: `url`, the
// host's address, and `token`, the shared token, each 0600. The setting is
// there when `url` is; while it is, every board this machine reaches is the
// host's (boardsStore in src/storage.ts) and ~/.config/boards is neither read
// nor written. A directory or file that is a symlink, another user's or open
// to group or others is refused, and so is the whole setting with it: a
// machine never falls back to its own boards because its setting is broken.
//
// The token is read from that file alone, never from the command line or the
// environment, and no message, log or cache ever carries it.

// `reason` is the refusal in a few words, for the lines under the prompt; it
// names a file by its name alone and never carries what a file holds.
export class RemoteRefused extends Error {
	constructor(
		message: string,
		readonly reason: string = "the boards host setting is refused",
	) {
		super(message);
	}
}

export interface RemoteSetting {
	url: string; // http(s)://host:port, no path, query, user or fragment
	host: string; // the URL's host, as messages name it
	token: string;
}

function refuse(path: string, why: string): never {
	throw new RemoteRefused(
		`${path} ${why}, so the boards host setting is not used and no board is reached. Remove it and run \`boards remote set <url>\` again in your own terminal.`,
		`${basename(path)} ${why}`,
	);
}

export function urlPath(env: Env = process.env): string {
	return join(remoteConfigDir(env), "url");
}

export function remoteTokenPath(env: Env = process.env): string {
	return join(remoteConfigDir(env), "token");
}

const TOKEN = /^[A-Za-z0-9_-]{43,}$/;

export function isTokenShaped(token: string): boolean {
	return TOKEN.test(token);
}

// The host's address as the setting keeps it: http or https, a host, a port
// (4580, the service's own, when none is given), and nothing else. A user or
// password, a path, a query or a fragment is refused, so a token can never be
// put in the address.
export function normaliseUrl(input: string): { url: string; host: string } {
	let u: URL;
	try {
		u = new URL(input.trim());
	} catch {
		throw new Error(`"${input.trim()}" is not an address: give the host's, as its setup printed it, for example http://192.168.1.20:${DEFAULT_PORT}`);
	}
	if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`The boards host's address starts http:// or https://, not ${u.protocol}//`);
	if (u.username || u.password) throw new Error("The boards host's address carries no user or password: the token is read apart from it, never in the address");
	if ((u.pathname !== "/" && u.pathname !== "") || u.search || u.hash) throw new Error("The boards host's address is the host and port alone, with no path, query or fragment");
	if (!u.hostname) throw new Error("The boards host's address names no host");
	const port = u.port || String(DEFAULT_PORT);
	// hostname keeps an IPv6 address's brackets.
	return { url: `${u.protocol}//${u.hostname}:${port}`, host: u.hostname };
}

// The setting, or null when none is set: no setting directory, or a real one
// with no `url` in it (a half-removed setting). Throws RemoteRefused when it
// is there and fails a check, or holds something no setup wrote; a setting
// path that is a file or a symlink in place of the directory is refused, not
// read as no setting.
export function readRemoteSetting(env: Env = process.env, lstat: Lstat = lstatSync): RemoteSetting | null {
	const dir = remoteConfigDir(env);
	const url = urlPath(env);
	try {
		lstat(url);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException).code;
		if (code !== "ENOENT" && code !== "ENOTDIR") throw e;
		try {
			const st = lstat(dir);
			if (!st.isDirectory() || st.isSymbolicLink()) checkPrivate(dir, "directory", refuse, lstat);
		} catch (d) {
			if ((d as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw d;
		}
		return null;
	}
	const token = remoteTokenPath(env);
	checkPrivate(dir, "directory", refuse, lstat);
	checkPrivate(url, "file", refuse, lstat);
	try {
		checkPrivate(token, "file", refuse, lstat);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") refuse(token, "is missing");
		throw e;
	}
	let parsed: { url: string; host: string };
	try {
		parsed = normaliseUrl(readFileSync(url, "utf8"));
	} catch {
		refuse(url, "does not hold an address `boards remote set` wrote");
	}
	const text = readFileSync(token, "utf8").trim();
	if (!isTokenShaped(text)) refuse(token, "does not hold a token the host's setup made");
	return { ...parsed, token: text };
}

// One file in the setting's directory, replaced whole and made 0600 before
// anything is written to it.
function writePrivate(path: string, text: string): void {
	const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	const fd = openSync(tmp, "wx", 0o600);
	try {
		fchmodSync(fd, 0o600);
		writeSync(fd, text);
	} finally {
		closeSync(fd);
	}
	try {
		renameSync(tmp, path);
	} catch (e) {
		try {
			unlinkSync(tmp);
		} catch {}
		throw e;
	}
}

// Stores the setting: the token first, then the address, whose presence is
// what makes the setting exist.
export function writeRemoteSetting(env: Env, url: string, token: string): void {
	if (!isTokenShaped(token)) throw new RemoteRefused("That is not a token the host's setup made: copy the whole of its token file");
	const dir = privateDir(remoteConfigDir(env), refuse);
	for (const f of ["url", "token"]) {
		try {
			checkPrivate(join(dir, f), "file", refuse);
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
		}
	}
	writePrivate(remoteTokenPath(env), `${token}\n`);
	writePrivate(urlPath(env), `${normaliseUrl(url).url}\n`);
}

// Removes the setting: the address first, so a half-removed one is no
// setting at all. True when there was one.
export function clearRemoteSetting(env: Env = process.env): boolean {
	const dir = remoteConfigDir(env);
	let had = false;
	try {
		lstatSync(urlPath(env));
		had = true;
	} catch {}
	rmSync(urlPath(env), { force: true });
	rmSync(remoteTokenPath(env), { force: true });
	try {
		rmdirSync(dir);
	} catch {}
	return had;
}
