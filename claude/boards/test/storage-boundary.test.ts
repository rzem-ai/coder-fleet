import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// CF-51.1 criterion 0: outside the storage module, no code in the boards
// package reads or writes a board's directory directly. Everything a board
// keeps goes through src/storage.ts, whose one implementation is
// src/storage-local.ts.
const SRC = join(import.meta.dir, "..", "src");

// The storage module: the interface, its local implementation, the lock and
// atomic-write primitives it uses, and the layout it lays boards out by; and
// the remote implementation, whose only files are its last copies, in the
// state directory.
const STORAGE = ["storage.ts", "storage-local.ts", "storage-remote.ts", "lock.ts", "paths.ts"];

// The only other files that may touch the filesystem at all, each with what
// it touches. None of it is a board's directory.
const FS_ALLOWED: Record<string, string> = {
	"focus.ts": "each checkout's focus and agent bindings, in the state directory",
	"host.ts": "the board service's token, beside the boards root, its launcher and log in the state directory, and its launchd agent",
	"remote-setting.ts": "the boards host setting, the address and the token, beside the boards root",
	"private-files.ts": "the checks on the token's file and directory, on the host and on a client",
	"hook-board.ts":"the once-per-session no-board markers, in the state directory",
	"web.ts": "the web UI's state file and lock, in the state directory, and the built page",
	"web-server.ts": "the web UI's state file, in the state directory",
	"releases.ts": "a release run's temporary worktree, in the state directory",
	"machine.ts": "this machine's id, in the state directory",
	"resolve.ts": "the checkout's own git directory",
	"handoff.ts": "a subagent's transcript",
	"hooks/subagent-stop.ts": "a subagent's transcript and the re-emit counters, in the state directory",
	"fleet/agents.ts": "the repo's agent files",
	"fleet/challenge-gate.ts": "a spec named on its command line (the board's specs go through the store)",
	"fleet/config.ts": "the project's fleet config",
	"fleet/editor-leftovers.ts": "editor leftovers in the repo",
	"fleet/exclude.ts": "the repo's .git/info/exclude",
	"fleet/fast-forward.ts": "the repo's git directory",
	"fleet/hook.ts": "the fleet hooks' state directory and log",
	"fleet/proc.ts": "the process's own working directory",
	"fleet/prune-worktrees.ts": "the repo's .claude/worktrees",
	"fleet/remote-guard.ts": "the repo's git directory",
	"fleet/status-lines.ts": "the web UI's state file, in the state directory",
};

// Filesystem use: an fs import, or Bun's own file I/O.
const FS = /from\s+["'](?:node:)?fs(?:\/promises)?["']|require\(\s*["'](?:node:)?fs|\bBun\.(?:file|write)\s*\(/;

// A way to a board's directory: its local layout, the paths built from it,
// or the boards root itself. Refused anywhere outside the storage module.
const LAYOUT = /\.paths\b|\bboardPaths\b|\bLAYOUT\b|\bboardsRoot\b|\bcardPath\b/;

// Where a board's parts are, as strings for messages: refused as an argument
// to a filesystem call, directly or through a variable set from one.
const WHERE = /\blocation\b|\blogPath\b|\bcardPath\b/;

// The file's code, its whole-line comments left out.
function code(text: string): string[] {
	return text.split("\n").filter((l) => !/^\s*(?:\/\/|\*|\/\*)/.test(l));
}

// The names a file's code calls the filesystem by: what it imports from fs,
// the lock module's file writers, and Bun's file I/O.
function fsCall(lines: string[]): RegExp {
	const names = ["writeAtomic", "withLock"];
	for (const m of lines.join("\n").matchAll(/import\s*\{([^}]*)\}\s*from\s*["'](?:node:)?fs(?:\/promises)?["']/g)) {
		names.push(...(m[1] ?? "").split(",").map((s) => s.trim().split(/\s+as\s+/).at(-1) ?? "").filter(Boolean));
	}
	return new RegExp(`\\b(?:${names.join("|")})\\s*\\(|\\bBun\\.(?:file|write)\\s*\\(|\\bfs\\.\\w+\\s*\\(`);
}

function violations(files: { name: string; text: string }[]): string[] {
	const out: string[] = [];
	for (const { name, text } of files) {
		if (STORAGE.includes(name)) continue;
		const lines = code(text);
		const usesFs = lines.some((l) => FS.test(l));
		if (usesFs && !(name in FS_ALLOWED)) out.push(`${name}: touches the filesystem and is not in FS_ALLOWED`);
		for (const l of lines) if (LAYOUT.test(l)) out.push(`${name}: reaches a board's layout: ${l.trim()}`);
		if (!usesFs) continue;
		const tainted = lines.flatMap((l) => {
			const m = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=(.*)$/.exec(l);
			return m?.[1] && WHERE.test(m[2] ?? "") ? [m[1]] : [];
		});
		const where = tainted.length ? new RegExp(`${WHERE.source}|\\b(?:${tainted.join("|")})\\b`) : WHERE;
		const call = fsCall(lines);
		for (const l of lines) if (call.test(l) && where.test(l)) out.push(`${name}: a filesystem call on a board's location: ${l.trim()}`);
	}
	return out;
}

function sources(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
		const p = join(dir, e.name);
		if (e.isDirectory()) return sources(p);
		return e.name.endsWith(".ts") ? [relative(SRC, p)] : [];
	});
}

const files = () => sources(SRC).map((name) => ({ name, text: readFileSync(join(SRC, name), "utf8") }));

describe("the storage boundary", () => {
	it("keeps every filesystem call on a board's directory inside the storage module", () => {
		for (const f of STORAGE) expect(sources(SRC)).toContain(f);
		expect(violations(files())).toEqual([]);
	});

	it("refuses a direct read of a board's file in a file allowed the filesystem, by logPath or by location", () => {
		const web = readFileSync(join(SRC, "web.ts"), "utf8");
		const now = /\t+const text = board\.store\.readRunLog\(log\[1\] \?\? ""\);\n\t+if \(text === null\)/;
		expect(web).toMatch(now);
		const restore = (path: string) =>
			web.replace(now, `\t\t\t\tconst path = ${path};\n\t\t\t\tif (!existsSync(path))`).replace("return new Response(text, {", 'return new Response(readFileSync(path, "utf8"), {');
		for (const path of ['logPath(board, log[1] ?? "")', 'join(board.store.location.testRuns, `${log[1]}.log`)']) {
			const found = violations([{ name: "web.ts", text: restore(path) }]);
			expect(found.some((v) => v.includes("existsSync(path)"))).toBe(true);
		}
	});
});
