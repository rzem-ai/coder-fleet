import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// CF-51.4 criterion 0: specs and run articles are read and written through
// the board's tools (spec_*, run_article_* in src/mcp.ts), which reach a
// board on a boards host as well as one on this machine. So no agent body,
// skill, command, reference, template or workflow the plugin ships names a
// board's specs or runs directory as a place to read or edit a file: such a
// line would send an agent to a directory a client machine does not have.
const PLUGIN = join(import.meta.dir, "..", "..", "coder-fleet");
const PARTS = ["agents", "skills", "commands", "references", "templates", "workflows", "hooks"];

// A board's spec or run directory, as a path: under ~/.config/boards or
// $XDG_CONFIG_HOME/boards, `<board>/specs/`, the board's `specs/` or
// `runs/`, or a permission rule on either.
const PATHS = [
	/(?:~|\$XDG_CONFIG_HOME|\.config)\/boards\/[^\s`'")]*\/(?:specs|runs)\b/,
	/board's (?:directory, )?`?(?:specs|runs)\//,
	/`(?:specs|runs)\/[^`]*`,? in the board's directory/,
	/<board>\/(?:specs|runs)\//,
	/(?:Edit|Write|Read)\([^)]*boards[^)]*\/(?:specs|runs)/,
	/'\/specs\/'/,
	// A bare spec or run file, `specs/<id>.md`, not under another directory
	// (a repo's old `docs/specs/` is a different thing) and not test-runs/.
	/(?<![\w./-])(?:specs|runs)\/[^\s`'")]*\.(?:md|log)\b/,
];

function files(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
		const p = join(dir, e.name);
		return e.isDirectory() ? files(p) : [p];
	});
}

export function offenders(text: string): string[] {
	return text.split("\n").filter((l) => PATHS.some((re) => re.test(l)));
}

describe("the plugin's instructions", () => {
	it("send every read and write of a spec or a run article through the board's tools, never a path in the board's directory", () => {
		const found: string[] = [];
		for (const part of PARTS) {
			for (const f of files(join(PLUGIN, part))) {
				for (const line of offenders(readFileSync(f, "utf8"))) found.push(`${relative(PLUGIN, f)}: ${line.trim().slice(0, 160)}`);
			}
		}
		expect(found).toEqual([]);
	});

	it("catch each way the old instructions named those paths", () => {
		for (const old of [
			"the draft is one file, `specs/<issue>.md` in the board's directory under `~/.config/boards`, which the brief names",
			"where the log is `<board>/runs/<YYYY-MM-DD>-reviewer-<issue>-progress.log` in the directory of the repo's board",
			'      "Edit(~/.config/boards/*/specs/**)",',
			"Specs and the reviewer's progress logs are not in the project at all: they live in the board's `specs/` and `runs/` under `~/.config/boards`",
			"const specPath = '~/.config/boards/' + issue.split('-')[0] + '/specs/' + issue + '.md'",
			"In scope: the one spec the brief names in the board's `specs/` directory",
			"- Read main...feature/refresh against the spec, specs/AUTH-3.md, and the card's criteria.",
		]) {
			expect(offenders(old)).toEqual([old]);
		}
		expect(offenders("Read the spec the brief names with `spec_read`, by its issue.")).toEqual([]);
		expect(offenders("A `.boards/`, `docs/specs/` or `docs/runs/` the old board left there, and test-runs/<run>.log.")).toEqual([]);
	});
});
