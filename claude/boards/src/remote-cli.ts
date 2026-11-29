import { type Env } from "./paths.ts";
import { clearRemoteSetting, isTokenShaped, normaliseUrl, readRemoteSetting, RemoteRefused, remoteTokenPath, writeRemoteSetting } from "./remote-setting.ts";
import { localBoardsStore } from "./storage.ts";
import { formatAge, RemoteClient } from "./storage-remote.ts";

// `boards remote set|status|clear`: the boards host setting, run by the human
// in his own terminal. `set` takes the host's address alone on its command
// line and reads the token from a hidden prompt, or from stdin when stdin is
// not a terminal, never from the command line or the environment. It checks
// the token against the host before keeping anything, and nothing it prints,
// on success or in any error, carries the token.

export const REMOTE_USAGE = `Usage: boards remote set <url>     make every board on this machine the boards host's; reads the token from a hidden prompt, or stdin
       boards remote status        the host, whether it answers, and the age of the last copy kept
       boards remote clear         go back to this machine's own boards`;

export interface RemoteIo {
	stdin: NodeJS.ReadStream & { fd: 0 };
	out: (text: string) => void;
	err: (text: string) => void;
}

const defaultIo = (): RemoteIo => ({ stdin: process.stdin, out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) });

// The token as typed, nothing echoed: raw mode, each key read and dropped
// from the screen, Enter ending it, Ctrl-C or Ctrl-D giving up.
function hiddenPrompt(io: RemoteIo, question: string): Promise<string> {
	io.err(question);
	const stdin = io.stdin;
	return new Promise((resolve, reject) => {
		let text = "";
		const done = (fn: () => void) => {
			stdin.setRawMode(false);
			stdin.pause();
			stdin.removeListener("data", onData);
			io.err("\n");
			fn();
		};
		const onData = (buf: Buffer) => {
			for (const ch of buf.toString("utf8")) {
				if (ch === "\r" || ch === "\n") return done(() => resolve(text));
				if (ch === "\u0003" || ch === "\u0004") return done(() => reject(new Error("No token given, so nothing was set")));
				if (ch === "\u007f" || ch === "\b") text = text.slice(0, -1);
				else if (ch >= " ") text += ch;
			}
		};
		stdin.setRawMode(true);
		stdin.resume();
		stdin.on("data", onData);
	});
}

async function readAll(stdin: NodeJS.ReadStream): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const c of stdin) chunks.push(typeof c === "string" ? Buffer.from(c) : (c as Buffer));
	return Buffer.concat(chunks).toString("utf8");
}

function localBoardsLine(env: Env): string | null {
	const local = localBoardsStore(env);
	let prefixes: string[] = [];
	try {
		prefixes = local.listBoards().map((b) => b.prefix);
	} catch {}
	return prefixes.length
		? `This machine's own boards under ${local.location} (${prefixes.join(", ")}) are left as they are and neither read nor written while the host is set.`
		: null;
}

async function set(argv: string[], env: Env, io: RemoteIo): Promise<number> {
	if (argv.length !== 1 || !argv[0]) {
		throw new Error(`remote set takes the host's address alone. The token is read from a hidden prompt, or from stdin when that is not a terminal, never from the command line.\n\n${REMOTE_USAGE}`);
	}
	const { url, host } = normaliseUrl(argv[0]);
	const typed = io.stdin.isTTY ? await hiddenPrompt(io, `Token for the boards host ${host} (from its token file; nothing is shown as you type): `) : await readAll(io.stdin);
	const token = typed.trim();
	if (!token) throw new Error("No token given, so nothing was set");
	if (!isTokenShaped(token)) throw new RemoteRefused("That is not a token the host's setup made: copy the whole of its token file. Nothing was set.");
	const checked = new RemoteClient({ url, host, token }, env).check();
	if (!checked.ok) {
		if (checked.refused) throw new RemoteRefused(`The boards host ${host} at ${url} refused that token, so nothing was set. Copy the token again from the host's token file.`);
		throw new RemoteRefused(`The boards host ${host} can't be reached at ${url} (${checked.why}), so the token could not be checked and nothing was set.`);
	}
	writeRemoteSetting(env, url, token);
	const lines = [
		`The boards host is set: ${host}, at ${url}. It took the token, and serves ${checked.boards.length ? checked.boards.join(", ") : "no board yet"}.`,
		`Every board this machine's sessions reach is now the host's. The token is kept in ${remoteTokenPath(env)}, readable by you alone, and is never shown.`,
		localBoardsLine(env),
	];
	io.out(`${lines.filter(Boolean).join("\n")}\n`);
	return 0;
}

function status(env: Env, io: RemoteIo): number {
	let setting: ReturnType<typeof readRemoteSetting>;
	try {
		setting = readRemoteSetting(env);
	} catch (e) {
		if (e instanceof RemoteRefused) {
			io.out(`${e.message}\n`);
			return 1;
		}
		throw e;
	}
	if (!setting) {
		io.out(`No boards host is set: this machine's boards are its own, under ${localBoardsStore(env).location}.\n`);
		return 0;
	}
	const client = new RemoteClient(setting, env);
	const checked = client.check();
	const newest = client.newestCopy();
	const lines = [
		`Boards host: ${setting.host}, at ${setting.url}.`,
		checked.ok
			? `It answers, and serves ${checked.boards.length ? checked.boards.join(", ") : "no board yet"}.`
			: checked.refused
				? `It answers but refuses this machine's token: run \`boards remote set ${setting.url}\` again with the host's current token.`
				: `It can't be reached (${checked.why}).`,
		newest === null ? "No last copy of its boards is kept on this machine yet." : `The newest last copy kept here was fetched ${formatAge(Date.now() - newest)} ago.`,
	];
	io.out(`${lines.join("\n")}\n`);
	return checked.ok ? 0 : 1;
}

function clear(env: Env, io: RemoteIo): number {
	const had = clearRemoteSetting(env);
	io.out(
		had
			? `The boards host setting is cleared: this machine's boards are its own again, under ${localBoardsStore(env).location}. The last copies kept of the host's boards stay in the state directory until you remove them.\n`
			: "No boards host was set; nothing changed.\n",
	);
	return 0;
}

export async function remoteMain(argv: string[], env: Env = process.env, io: RemoteIo = defaultIo()): Promise<number> {
	const [sub, ...rest] = argv;
	if (sub === "set") return set(rest, env, io);
	if (sub === "status" && !rest.length) return status(env, io);
	if (sub === "clear" && !rest.length) return clear(env, io);
	throw new Error(REMOTE_USAGE);
}
