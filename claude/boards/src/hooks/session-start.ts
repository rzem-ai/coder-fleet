#!/usr/bin/env bun
// The SessionStart hook: reads Claude Code's hook JSON on stdin and, in a repo
// with a board, adds both board reminders to the agent's context. SessionStart
// fires on startup, resume, clear and compact alike, so the reminders come back
// after every compaction.
//
// The reminder to reconcile before stopping is delivered here rather than from
// a Stop hook: any Stop output that reaches the agent, additionalContext
// included, continues the turn instead of letting it end, and this reminder
// must never hold up a stop.
//
// With a board it also names the board's directory, where specs live, so the
// lead can name their paths in a brief; for a board on a boards host, it names
// the host instead, and says when what it read was the last copy fetched.
//
// It also clears the checkout's focus on a new, cleared or resumed session,
// and keeps it on a compaction (focusOnSessionStart in src/hook-moves.ts), and
// on every start but a compaction returns cards stranded in Blocked by Human
// with every action ticked (returnStranded there).
import type { Board } from "../board.ts";
import { boardForHook } from "../hook-board.ts";
import { focusOnSessionStart, returnStranded } from "../hook-moves.ts";
import { StateDirRefused } from "../paths.ts";
import { releaseCatchUp, restartVanishedRuns } from "../releases.ts";
import { RemoteRefused } from "../remote-setting.ts";
import { remoteOf, RemoteUnreachable, takeLastCopyNotice } from "../storage-remote.ts";

const CHECK_FIRST =
	"This repo has a board. Before starting work, check it: take the top card in Next, or the card this checkout is bound to.";
const RECONCILE =
	"Before you stop, reconcile the board: tick what you finished, comment on what you didn't, and raise a `Blocker:` line for anything only the human can decide.";

const PAPERS_LINE = "Read and write its specs with the board's spec_read and spec_write tools, and run articles and progress logs with its run_article_* tools, never by editing files in its directory.";

function whereLine(board: Board): string {
	const host = remoteOf(board.store);
	if (host) return `The board is on the boards host ${host.host} (${host.url}), not on this machine. ${PAPERS_LINE}`;
	return `The board's directory is ${board.store.location.dir}. ${PAPERS_LINE}`;
}

// Any unexpected error ends it with nothing printed; it never fails a session.
try {
	const raw = await Bun.stdin.text();
	let input: { cwd?: string; session_id?: string; source?: string } = {};
	try {
		input = JSON.parse(raw);
	} catch {}

	const cwd = input.cwd || process.cwd();
	// A refused state directory is named here, once per session start, and
	// every other hook keeps quiet about it.
	let focusLine: string | null = null;
	try {
		focusLine = focusOnSessionStart(cwd, input.source);
	} catch (e) {
		// Any other failure to clear (EACCES, EROFS) is logged and the
		// reminders below still go out.
		if (e instanceof StateDirRefused) focusLine = e.message;
		else process.stderr.write(`board: could not clear the focus: ${(e as Error).message}\n`);
	}
	// A boards host that can't be reached, with no last copy to resolve the
	// board from, or one that refuses the token, is said plainly.
	let board: Board | null = null;
	let message: string | null = null;
	try {
		({ board, message } = boardForHook({ cwd, sessionId: input.session_id }));
	} catch (e) {
		if (!(e instanceof RemoteUnreachable || e instanceof RemoteRefused)) throw e;
		message = `${e.message} The board's hooks can't reach the board in this session until it does.`;
	}
	// The test gate's catch-up, on every start but a compaction: a release run
	// whose process vanished starts again, and a release tag pushed outside any
	// session starts its gate now (src/releases.ts).
	const releaseLines: string[] = [];
	if (board && input.source !== "compact") {
		try {
			releaseLines.push(...restartVanishedRuns(board, input.session_id, cwd, process.env), ...releaseCatchUp(board, cwd, process.env, input.session_id, "on-base"));
		} catch (e) {
			process.stderr.write(`board: the release catch-up failed: ${(e as Error).message}\n`);
		}
		// Cards left in Blocked by Human with every action ticked, from before
		// the last tick returned them (returnStranded in src/hook-moves.ts).
		try {
			releaseLines.push(...returnStranded(board, input.session_id));
		} catch (e) {
			process.stderr.write(`board: the stranded-card sweep failed: ${(e as Error).message}\n`);
		}
	}
	let where = "";
	try {
		where = board ? whereLine(board) : "";
	} catch (e) {
		process.stderr.write(`board: could not say where the board is: ${(e as Error).message}\n`);
	}
	const context = [board ? `${CHECK_FIRST}\n${RECONCILE}${where ? `\n${where}` : ""}` : message, focusLine, ...releaseLines, takeLastCopyNotice()].filter(Boolean).join("\n");
	if (context) {
		process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } })}\n`);
	}
} catch {}
