import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// CF-51.1 criterion 0: outside the storage module, no code in the boards
// package reads or writes a board's directory directly. Everything a board
// keeps goes through src/storage.ts, whose one implementation is
// src/storage-local.ts.
const SRC = join(import.meta.dir, "..", "src");

// The storage module: the interface, its local implementation, the lock and
// atomic-write primitives it uses, and the layout it lays boards out by.
const STORAGE = ["storage.ts", "storage-local.ts", "lock.ts", "paths.ts"];

// The only other files that may touch the filesystem at all, each with what
// it touches. None of it is a board's directory.
const FS_ALLOWED: Record<string, string> = {
	"focus.ts": "each checkout's focus and agent bindings, in the state directory",
	"hook-board.ts": "the once-per-session no-board markers, in the state directory",
	"web.ts": "the web UI's state file and lock, in the state directory, and the built page",
	"web-server.ts": "the web UI's state file, in the state directory",
	"releases.ts": "a release run's temporary worktree, in the state directory",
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

// A filesystem call: an fs import, or Bun's own file I/O.
const FS = /from\s+["'](?:node:)?fs(?:\/promises)?["']|require\(\s*["'](?:node:)?fs|\bBun\.(?:file|write)\s*\(/;

// A way to a board's directory: its local layout, the paths built from it,
// or the boards root itself.
const LAYOUT = /\.paths\b|\bboardPaths\b|\bLAYOUT\b|\bboardsRoot\b/;

function sources(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
		const p = join(dir, e.name);
		if (e.isDirectory()) return sources(p);
		return e.name.endsWith(".ts") ? [relative(SRC, p)] : [];
	});
}

// The file's code, its whole-line comments left out.
function code(file: string): string[] {
	return readFileSync(join(SRC, file), "utf8")
		.split("\n")
		.filter((l) => !/^\s*(?:\/\/|\*|\/\*)/.test(l));
}

describe("the storage boundary", () => {
	const outside = sources(SRC).filter((f) => !STORAGE.includes(f));

	it("keeps every filesystem call on a board's directory inside the storage module", () => {
		for (const f of STORAGE) expect(sources(SRC)).toContain(f);
		const unlisted = outside.filter((f) => code(f).some((l) => FS.test(l)) && !(f in FS_ALLOWED));
		expect(unlisted).toEqual([]);
		const reaching = outside.flatMap((f) =>
			code(f)
				.filter((l) => LAYOUT.test(l))
				.map((l) => `${f}: ${l.trim()}`),
		);
		expect(reaching).toEqual([]);
	});
});
