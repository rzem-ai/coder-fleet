import { afterAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createBoard } from "../src/board.ts";
import { readCard } from "../src/cards.ts";
import { cardPath } from "../src/storage-local.ts";
import { readEvents } from "../src/events.ts";
import { readFocus } from "../src/focus.ts";
import { callTool, MCP_TOOLS } from "../src/mcp.ts";
import { moveCard } from "../src/moves.ts";
import { readWebState, webStatePaths } from "../src/web.ts";
import { World } from "./fixtures.ts";

// CF-1.1, spec criterion 49: the MCP tools over the board's functions. They
// pass on only the arguments each names, so a caller's extra fields never
// reach a card, and the only column move a tool makes is Draft to Backlog,
// besides the move into Blocked by Human that adding an action makes.
const w = new World("mcp");
const env = { ...w.env, XDG_STATE_HOME: join(w.root, "state") };
const repo = w.repo("mcp", "https://example.com/o/mcp.git");
const board = createBoard(repo, "MC", env);
const holder = Bun.spawn(["sleep", "60"]);
const ctx = { cwd: repo, env, holder: holder.pid };
afterAll(() => {
	const s = readWebState(webStatePaths("MC", env).state);
	if (s) process.kill(s.pid);
	holder.kill();
	w.dispose();
});

function call(name: string, args: Record<string, unknown> = {}): string {
	const r = callTool(name, args, ctx);
	if (r.isError) throw new Error(r.content[0]?.text);
	return r.content[0]?.text ?? "";
}

function refused(name: string, args: Record<string, unknown>): string {
	const r = callTool(name, args, ctx);
	expect(r.isError).toBe(true);
	return r.content[0]?.text ?? "";
}

const columnOf = (id: string) => readCard(board, id).card.column;

describe("the MCP tools", () => {
	it("file a card with only its title, parent and description, whatever else the caller sends", () => {
		const extra = { column: "Done", rank: 1, fields: { column: "Next", milestone: "M1" }, milestone: "M1", criteria: [{ text: "x", ticked: true }], id: "MC-99" };
		const parent = JSON.parse(call("card_file", { title: "Parent", ...extra }));
		expect(parent).toMatchObject({ id: "MC-1", column: "Draft", criteria: [], dod: [] });
		const child = JSON.parse(call("card_file", { title: "Child", parent: "MC-1", body: "Why", ...extra }));
		expect(child).toMatchObject({ id: "MC-1.1", parent: "MC-1", column: "Draft", body: "Why\n" });
		for (const id of ["MC-1", "MC-1.1"]) {
			expect(Object.keys(readCard(board, id).card).sort()).toEqual(["column", "created", "id", "title", "updated", ...(id === "MC-1.1" ? ["parent"] : [])].sort());
		}
		expect(readFileSync(cardPath(board, "MC-1"), "utf8")).not.toContain("M1");
	});

	it("move a card only out of Draft into Backlog, besides the moves Actions for Human make", () => {
		expect(JSON.parse(call("card_to_backlog", { id: "MC-1" })).column).toBe("Backlog");
		expect(refused("card_to_backlog", { id: "MC-1" })).toContain("Backlog");
		moveCard(board, { card: "MC-1", to: "In Progress", source: "web" });
		refused("card_to_backlog", { id: "MC-1" });
		expect(columnOf("MC-1")).toBe("In Progress");

		call("card_add", { id: "MC-1", list: "criteria", text: "It works" });
		call("card_add", { id: "MC-1", list: "dod", text: "Docs" });
		call("card_tick", { id: "MC-1", list: "criteria", n: 0 });
		call("card_tick", { id: "MC-1", list: "dod", n: 0 });
		expect(columnOf("MC-1")).toBe("In Progress");
		call("card_untick", { id: "MC-1", list: "dod", n: 0 });
		call("card_edit_item", { id: "MC-1", list: "criteria", n: 0, text: "It still works" });
		call("card_add", { id: "MC-1", list: "dod", text: "Gone soon" });
		call("card_remove_item", { id: "MC-1", list: "dod", n: 1 });
		expect(JSON.parse(call("card_read", { id: "MC-1" }))).toMatchObject({
			column: "In Progress",
			criteria: [{ n: 0, text: "It still works", ticked: true }],
			dod: [{ n: 0, text: "Docs", ticked: false }],
		});

		// Adding an Action for Human moves the card into Blocked by Human, and
		// ticking the last one returns it, shown in the tick's result (CF-25).
		call("card_add", { id: "MC-1", list: "actions", text: "Pick a name" });
		call("card_add", { id: "MC-1", list: "actions", text: "Pick a colour" });
		expect(columnOf("MC-1")).toBe("Blocked by Human");
		expect(JSON.parse(call("card_tick", { id: "MC-1", list: "actions", n: 0 })).column).toBe("Blocked by Human");
		expect(JSON.parse(call("card_tick", { id: "MC-1", list: "actions", n: 1 })).column).toBe("In Progress");
		expect(columnOf("MC-1")).toBe("In Progress");

		const sources = readEvents(board.paths)
			.filter((e) => e.event === "card-moved" && e.source === "mcp")
			.map((e) => `${e.from} -> ${e.to}`);
		expect(sources).toEqual(["Draft -> Backlog", "In Progress -> Blocked by Human", "Blocked by Human -> In Progress"]);
	});

	it("read, list, filter, edit, comment, depend and focus through the board's functions", () => {
		call("card_edit", { id: "MC-1.1", title: "Child, renamed", column: "Next" });
		call("card_comment", { id: "MC-1.1", text: "Noted" });
		call("card_depend", { id: "MC-1.1", on: "MC-1" });
		expect(JSON.parse(call("card_read", { id: "MC-1.1" }))).toMatchObject({ title: "Child, renamed", column: "Draft", dependencies: ["MC-1"], comments: [{ by: "agent", text: "Noted" }] });
		expect(JSON.parse(call("card_list", { parent: "MC-1" })).map((c: { id: string }) => c.id)).toEqual(["MC-1.1"]);
		expect(JSON.parse(call("card_list", { column: "In Progress" })).map((c: { id: string }) => c.id)).toEqual(["MC-1"]);
		expect(JSON.parse(call("card_list", { ready: true })).map((c: { id: string }) => c.id)).toEqual(["MC-1"]);
		call("card_undepend", { id: "MC-1.1", on: "MC-1" });
		expect(JSON.parse(call("card_list", { ready: true })).map((c: { id: string }) => c.id)).toEqual(["MC-1", "MC-1.1"]);
		expect(refused("card_list", { column: "Someday" })).toContain("not a column");
		expect(call("card_next")).toContain("Nothing to take");

		call("card_focus", { id: "MC-1.1" });
		expect(readFocus(repo, env)).toBe("MC-1.1");
		expect(refused("card_focus", { id: "MC-404" })).toContain("No card MC-404");
		expect(call("card_focus")).toBe("Cleared the focus on MC-1.1.");
		expect(readFocus(repo, env)).toBeNull();
	});

	it("start the web UI for the session that started the MCP server", () => {
		expect(call("board_web")).toMatch(/^Started the board's web UI: http:\/\/127\.0\.0\.1:\d+\/$/);
		expect(call("board_web")).toMatch(/^The board's web UI is running: /);
		expect(readWebState(webStatePaths("MC", env).state)?.holders).toEqual([holder.pid]);
	});

	// CF-51.4 criterion 0: specs and run articles go through the board's store.
	it("write, read and list specs and run articles in the board's own directory", () => {
		expect(call("spec_list")).toBe("The board has no specs.");
		expect(refused("spec_read", { issue: "MC-1" })).toContain(`No spec MC-1.md on the board MC, in ${board.paths?.specs}`);
		expect(call("spec_write", { issue: "MC-1", text: "# Spec\n\nWhy.\n" })).toBe(`Wrote the spec MC-1.md on the board MC, in ${board.paths?.specs}.`);
		expect(readFileSync(join(board.paths?.specs ?? "", "MC-1.md"), "utf8")).toBe("# Spec\n\nWhy.\n");
		expect(call("spec_read", { issue: "MC-1" })).toBe("# Spec\n\nWhy.\n");
		expect(call("spec_read", { issue: "MC-1.md" })).toBe("# Spec\n\nWhy.\n");
		expect(call("spec_list")).toBe("MC-1.md");
		expect(call("run_article_write", { name: "2026-11-30-coder-MC-1.md", text: "# Run\n" })).toContain("Wrote the run article 2026-11-30-coder-MC-1.md");
		expect(call("run_article_append", { name: "2026-11-30-reviewer-MC-1-progress.log", line: "gates start" })).toContain("Added a line");
		expect(call("run_article_append", { name: "2026-11-30-reviewer-MC-1-progress.log", line: "gates finish\n12s pass" })).toContain("Added a line");
		expect(call("run_article_read", { name: "2026-11-30-reviewer-MC-1-progress.log" })).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ gates start\n\S+Z gates finish 12s pass\n$/);
		expect(call("run_article_list")).toBe("2026-11-30-coder-MC-1.md\n2026-11-30-reviewer-MC-1-progress.log");
		expect(refused("run_article_write", { name: "../cards/MC-1.md", text: "x" })).toContain("is not a document name");
		expect(refused("spec_write", { issue: ".hidden", text: "x" })).toContain("is not a document name");
	});

	it("name every tool it serves", () => {
		expect(refused("card_move", { id: "MC-1", to: "Next" })).toBe("No tool card_move");
		expect(MCP_TOOLS.map((t) => t.name)).toEqual([
			"card_file",
			"card_read",
			"card_list",
			"card_next",
			"card_edit",
			"card_to_backlog",
			"card_add",
			"card_tick",
			"card_untick",
			"card_edit_item",
			"card_remove_item",
			"card_comment",
			"card_depend",
			"card_undepend",
			"card_focus",
			"spec_list",
			"spec_read",
			"spec_write",
			"run_article_list",
			"run_article_read",
			"run_article_write",
			"run_article_append",
			"board_web",
		]);
	});
});
