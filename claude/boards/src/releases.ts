import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type Board, boardAt } from "./board.ts";
import { cardExists, idPattern, readCard } from "./cards.ts";
import { addComment } from "./comments.ts";
import { appendEvent, type LoggedEvent, readEvents } from "./events.ts";
import { alive } from "./lock.ts";
import { MoveRefused, moveCard, returnFromBlock } from "./moves.ts";
import { type Env, privateStateDir } from "./paths.ts";
import { selfCommand } from "./self.ts";
import { REMOTE_RELEASES, remoteOf } from "./storage-remote.ts";

// The test gate. A release names its cards on one line of its annotated tag's
// message, `Cards: XY-1, XY-2`. Once the tag is on the origin remote, the
// project's test command, set as `test:` in the board's config.yml, runs
// against the tagged commit, and when it passes the named cards in Done move
// to Released. A failed run moves them to Blocked with the run's output as a
// comment. A card named but not in Done stays where it is, and the release's
// result says so; a card in Blocked returns to the column it was blocked from
// when a later release naming it passes.
//
// Everything a release does is in the event trail:
//   release-started   a tag claimed: its name, tag object, commit, cards, and
//                     the run it waits on (`run`), if any
//   test-run-started  a run's process started, with its pid and log
//   test-run          a run's result, `passed` or `failed`, for its commit
//   release-finished  what the release moved and what stayed, and why
// A tag is processed once: its tag object in a release-started line marks it.
// A run's id is its release's id, and its log is test-runs/<id>.log.

// Repository variables a hook may inherit from git. The run's git commands
// and its test command must never see them, or they would act on another
// repository than the one named.
const REPO_VARS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_PREFIX"];

export function cleanEnv(env: Env): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(env)) if (v !== undefined && !REPO_VARS.includes(k)) out[k] = v;
	return out;
}

function git(cwd: string, env: Env, args: string[], opts: { input?: string; timeout?: number } = {}): { ok: boolean; out: Buffer; err: string } {
	const p = Bun.spawnSync(["git", "-C", cwd, ...args], {
		env: { ...cleanEnv(env), GIT_TERMINAL_PROMPT: "0" },
		stdin: opts.input === undefined ? "ignore" : new TextEncoder().encode(opts.input),
		stdout: "pipe",
		stderr: "pipe",
		...(opts.timeout ? { timeout: opts.timeout } : {}),
	});
	return { ok: p.exitCode === 0, out: p.stdout, err: p.stderr.toString().trim() };
}

// The card ids on a message's `Cards:` line, upper-cased, or null when it has
// no such line.
export function cardsLine(message: string): string[] | null {
	const m = /^Cards:[ \t]*(.*?)[ \t]*$/m.exec(message.replace(/\r/g, ""));
	if (!m) return null;
	return (m[1] ?? "")
		.split(",")
		.map((s) => s.trim().toUpperCase())
		.filter(Boolean);
}

// The project's test command, from config.yml now, so an edit counts at once.
export function testCommand(board: Board): string | null {
	const t = board.store.readConfig().test;
	return typeof t === "string" && t.trim() ? t : null;
}

// The `suite:` line of the first ```gates block in an AGENTS.md's text, or
// null when it has none.
export function suiteLine(agents: string): string | null {
	let inGates = false;
	for (const raw of agents.replace(/\r/g, "").split("\n")) {
		if (!inGates) {
			if (/^```gates[ \t]*$/.test(raw)) inGates = true;
			continue;
		}
		if (/^```[ \t]*$/.test(raw)) return null;
		const m = /^suite:[ \t]*(.*?)[ \t]*$/.exec(raw);
		if (m?.[1]) return m[1];
	}
	return null;
}

// The command a release's test gate runs: the board's `test:` when it sets
// one, else the suite the project declares in AGENTS.md at the tagged commit,
// else null, when the release moves its cards untested rather than waiting.
export function releaseTest(board: Board, gitDir: string, commit: string, env: Env): string | null {
	const set = testCommand(board);
	if (set) return set;
	const shown = git(gitDir, env, ["show", `${commit}:AGENTS.md`]);
	return shown.ok ? suiteLine(shown.out.toString()) : null;
}

// Where a run's log is, as the trail, `runs` and the session name it: a
// string for messages, never opened. The log is read and written only
// through the board's store, and test/storage-boundary.test.ts refuses this
// next to a filesystem call.
function logPath(board: Board, release: string): string {
	return join(board.store.location.testRuns, `${release}.log`);
}

// Where a run's temporary worktree is cut: under the user's private state
// directory (privateStateDir in src/paths.ts, 0700, refused when it is a
// symlink or another user's), never in a shared temporary directory another
// user could plant first, and never in the repo or its .claude/worktrees.
export function runDir(board: Board, release: string, env: Env = process.env): string {
	const runs = join(privateStateDir(env), "runs");
	mkdirSync(runs, { recursive: true, mode: 0o700 });
	return join(runs, `${board.config.prefix}-${release}`);
}

// The local base branch: the branch origin's HEAD names, else main, else
// master. Null when the repo has none of them.
function baseBranch(cwd: string, env: Env): string | null {
	const head = git(cwd, env, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]).out.toString().trim();
	const names = [head.startsWith("refs/remotes/origin/") ? head.slice("refs/remotes/origin/".length) : "", "main", "master"].filter(Boolean);
	return names.find((b) => git(cwd, env, ["rev-parse", "--verify", "--quiet", `refs/heads/${b}`]).ok) ?? null;
}

function onBase(cwd: string, env: Env, commit: string, base: string): boolean {
	return git(cwd, env, ["merge-base", "--is-ancestor", commit, `refs/heads/${base}`]).ok;
}

function newReleaseId(): string {
	const t = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
	return `${t}-${Math.random().toString(36).slice(2, 6)}`;
}

interface PushedTag {
	tag: string; // the name as shown (shownTag)
	ref: string; // the name as git has it: matched against a push command, never shown
	object: string; // the tag object, or the commit for a lightweight tag
	commit: string; // the commit it names
}

// A tag's name as the board shows it: the name itself when it is letters,
// digits, `.`, `_` and `-`, at most 64 characters; otherwise the name is left
// out and the tag is named by its object, so nothing a remote put in a tag's
// name reaches the trail, a log, a comment or a session's context.
const TAG_NAME = /^[A-Za-z0-9._-]{1,64}$/;

export function shownTag(name: string, object: string): string {
	return TAG_NAME.test(name) ? name : `tag object ${object.slice(0, 12)}`;
}

// The annotated tags this repository holds, with the commit each names.
function localTags(cwd: string, env: Env): PushedTag[] {
	const r = git(cwd, env, ["for-each-ref", "refs/tags", "--format=%(objectname)%09%(objecttype)%09%(*objectname)%09%(refname:strip=2)"]);
	if (!r.ok) return [];
	return r.out
		.toString()
		.split("\n")
		.map((l) => l.split("\t"))
		.filter(([object, type, commit, tag]) => object && type === "tag" && commit && tag)
		.map(([object, , commit, tag]) => ({ tag: shownTag(tag as string, object as string), ref: tag as string, object: object as string, commit: commit as string }));
}

// The objects origin's tags point at, by asking it with `git ls-remote
// --tags`. Null when there is no origin or it cannot be reached.
function remoteTagObjects(cwd: string, env: Env): Set<string> | null {
	const r = git(cwd, env, ["ls-remote", "--tags", "origin"], { timeout: 15_000 });
	if (!r.ok) return null;
	return new Set(
		r.out
			.toString()
			.split("\n")
			.map((l) => l.split("\t")[0] ?? "")
			.filter(Boolean),
	);
}

// The messages of the annotated tags among `objects`, by tag object.
function tagMessages(cwd: string, env: Env, objects: string[]): Map<string, string> {
	const out = new Map<string, string>();
	if (!objects.length) return out;
	const r = git(cwd, env, ["cat-file", "--batch"], { input: `${objects.join("\n")}\n` });
	if (!r.ok) return out;
	const buf = r.out;
	let at = 0;
	while (at < buf.length) {
		const nl = buf.indexOf(10, at);
		if (nl < 0) break;
		const [sha, type, size] = buf.subarray(at, nl).toString().split(" ");
		at = nl + 1;
		if (type === "missing" || !sha || !size) continue;
		const body = buf.subarray(at, at + Number(size)).toString();
		at += Number(size) + 1;
		if (type !== "tag") continue;
		const blank = body.indexOf("\n\n");
		out.set(sha, blank < 0 ? "" : body.slice(blank + 2));
	}
	return out;
}

function commonDir(cwd: string, env: Env): string | null {
	const r = git(cwd, env, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	return r.ok ? r.out.toString().trim() || null : null;
}

export type ReleaseEvent = LoggedEvent & { release: string; tag: string; tagObject: string; commit: string; gitDir: string; cards: string[]; run?: string };

export function releases(board: Board): { started: ReleaseEvent[]; finished: Set<string>; events: LoggedEvent[] } {
	const events = readEvents(board);
	return {
		events,
		started: events.filter((e): e is ReleaseEvent => e.event === "release-started"),
		finished: new Set(events.filter((e) => e.event === "release-finished").map((e) => String(e.release))),
	};
}

// The tag objects claimed by a release. A release whose run could not start
// gives its claim back, so a later session start tries the tag again.
export function claimedTags(board: Board): Set<string> {
	const events = readEvents(board);
	const unstarted = new Set(events.filter((e) => e.event === "release-finished" && e.result === "not started").map((e) => String(e.release)));
	return new Set(events.filter((e): e is ReleaseEvent => e.event === "release-started" && !unstarted.has(String(e.release))).map((e) => e.tagObject));
}

function runResult(events: LoggedEvent[], run: string): LoggedEvent | undefined {
	return events.filter((e) => e.event === "test-run" && e.run === run).at(-1);
}

// A green run recorded for the commit, or null.
function greenRun(events: LoggedEvent[], commit: string): string | null {
	const hit = events.filter((e) => e.event === "test-run" && e.commit === commit && e.result === "passed").at(-1);
	return hit ? String(hit.run) : null;
}

// Starts the run's process, detached from this one: it outlives the hook
// and the session, and writes its own result. Returns its pid.
function spawnRunner(board: Board, release: string, env: Env): number {
	const self = selfCommand(["test-runner", board.store.location.dir, release], cleanEnv(env));
	const [program = process.execPath, ...args] = self.argv;
	const child = spawn(program, args, {
		detached: true,
		stdio: "ignore",
		cwd: self.cwd,
		env: self.env as NodeJS.ProcessEnv,
	});
	child.on("error", () => {});
	child.unref();
	return child.pid ?? 0;
}

// Starts a release's run and records it. The board's store calls this,
// holding the releases lock (claimRelease, restartVanishedRuns in
// src/storage-local.ts), so a run claimed is recorded as started before
// anyone looks for a vanished one.
export function startRun(board: Board, rel: ReleaseEvent, env: Env, restart: boolean, actor?: string): void {
	const log = logPath(board, rel.release);
	if (restart) board.store.appendRunLog(rel.release, `\n--- ${new Date().toISOString()}: the run's process had gone without a result, so it starts again\n`);
	const pid = spawnRunner(board, rel.release, env);
	appendEvent(board, { event: "test-run-started", source: "hook", run: rel.release, release: rel.release, commit: rel.commit, pid, log, ...(restart ? { restart: true } : {}), ...(actor ? { actor } : {}) });
}

function list(ids: string[]): string {
	return ids.join(", ");
}

// Applies a release's result to its cards and records it. The board's store
// calls this holding the releases lock (claimRelease, finishRelease in
// src/storage-local.ts). Returns the release's result in a sentence or two.
type Outcome = "passed" | "failed" | "not started";

export function finishReleaseNow(board: Board, rel: ReleaseEvent, outcome: Outcome, output: string, actor?: string, reason?: string, untested = false): string {
	const passed = outcome === "passed";
	const released: string[] = [];
	const blocked: string[] = [];
	const returned: string[] = [];
	const stayed: Record<string, string> = {};
	for (const id of rel.cards) {
		let exists = false;
		try {
			exists = cardExists(board, id);
		} catch {}
		if (!exists) {
			stayed[id] = "it is not a card on this board";
			continue;
		}
		if (outcome === "not started") {
			stayed[id] = `the test run could not start, so nothing moved: ${reason}`;
			continue;
		}
		try {
			let column = readCard(board, id).card.column;
			if (passed && column === "Blocked") {
				returnFromBlock(board, id, "hook", actor);
				returned.push(id);
				column = readCard(board, id).card.column;
			}
			if (column !== "Done") {
				stayed[id] = `it is in ${String(column)}, not Done, so it stays there`;
				continue;
			}
			if (passed) {
				moveCard(board, { card: id, to: "Released", source: "hook", actor });
				if (untested) addComment(board, id, `Release ${rel.tag} moved this card to Released on ${rel.commit} without a test run: the board's config.yml sets no \`test:\` and the project's AGENTS.md declares no \`suite:\` gate.`, "board", actor);
				released.push(id);
			} else {
				moveCard(board, { card: id, to: "Blocked", source: "hook", actor });
				addComment(board, id, `Release ${rel.tag} failed its test run on ${rel.commit}, so this card moved to Blocked. The run's output:\n\n\`\`\`\n${output}\n\`\`\``, "board", actor);
				blocked.push(id);
			}
		} catch (e) {
			if (!(e instanceof MoveRefused)) throw e;
			stayed[id] = e.message;
		}
	}
	const result = rel.run ? outcome : "nothing to move";
	appendEvent(board, { event: "release-finished", source: "hook", release: rel.release, tag: rel.tag, commit: rel.commit, result, ...(reason ? { reason } : {}), released, blocked, returned, stayed, ...(actor ? { actor } : {}) });
	const parts = [`Release ${rel.tag} (${rel.commit.slice(0, 12)})`];
	if (!rel.run) parts.push("names no card in Done or Blocked, so it runs no tests and moves nothing.");
	else if (outcome === "not started") parts.push(`could not start its test run, so it moved nothing: ${reason}.`);
	else parts.push(untested ? "had no test command and no declared suite, so it released its cards untested." : passed ? "passed its test gate." : "failed its test gate.");
	if (released.length) parts.push(`Moved to Released: ${list(released)}.`);
	if (blocked.length) parts.push(`Moved to Blocked, with the run's output as a comment: ${list(blocked)}.`);
	for (const [id, why] of Object.entries(stayed)) parts.push(`${id} stays: ${why}.`);
	return parts.join(" ");
}

// Claims a pushed tag and starts its test gate. The claim, and the finish or
// the run's start that follows it, are one operation of the board's store
// (claimRelease), taken under the board-wide releases lock so two hooks never
// claim the same tag. Returns what it did, or null when another hook had
// already claimed it.
function startRelease(board: Board, t: PushedTag & { cards: string[]; gitDir: string }, env: Env, actor?: string): string | null {
	const { events } = releases(board);
	if (claimedTags(board).has(t.object)) return null;
	const columns = t.cards.map((id) => {
		try {
			return cardExists(board, id) ? readCard(board, id).card.column : null;
		} catch {
			return null;
		}
	});
	const movable = columns.some((c) => c === "Done" || c === "Blocked");
	const green = greenRun(events, t.commit);
	const command = releaseTest(board, t.gitDir, t.commit, env);
	const release = newReleaseId();
	const run = movable ? (green ?? release) : undefined;
	const claimed = board.store.claimRelease(
		{
			event: "release-started",
			source: "hook",
			release,
			tag: t.tag,
			tagObject: t.object,
			commit: t.commit,
			gitDir: t.gitDir,
			cards: t.cards,
			...(run ? { run } : {}),
			...(actor ? { actor } : {}),
		},
		!run ? { finish: "failed" } : green ? { finish: "passed" } : !command ? { finish: "untested" } : { startRun: true },
		actor,
	);
	if (!claimed) return null;
	if (claimed.finished !== undefined) return claimed.finished;
	const stays = t.cards.filter((_, i) => columns[i] !== "Done" && columns[i] !== "Blocked");
	return [
		`Release ${t.tag}: the test gate is running \`${command}\` in the background against ${t.commit.slice(0, 12)}, for ${list(t.cards)}.`,
		`Its log is ${logPath(board, release)}, or \`runs\` and \`run-log ${release}\` in the board's CLI.`,
		stays.length ? `${list(stays)} ${stays.length > 1 ? "are" : "is"} not in Done, so ${stays.length > 1 ? "they stay" : "it stays"} where ${stays.length > 1 ? "they are" : "it is"}.` : "",
	]
		.filter(Boolean)
		.join(" ");
}

// After a push in a session, and at every session start: starts the test gate
// for each annotated tag this repository holds that carries a `Cards:` line,
// that no release has claimed yet, and that origin holds too, asked with
// `git ls-remote --tags`. Origin is asked only when there is such a tag here,
// so a start with nothing to release never reaches the network. Only ids that
// match this board's id pattern are read from a `Cards:` line; anything else
// on it is dropped before it reaches the trail or the session.
//
// `only` says which tags count. At session start it is "on-base": a tag
// whose commit is not on the local base branch starts nothing, so a tag
// fetched from the remote never makes the board run code nobody pulled; it is
// not claimed, so a later start runs it once its commit is on the base
// branch. After a push it is the set of tag names the push command named
// (pushedNames): the session pushed those itself, often from a release branch
// not yet merged, so they skip the base-branch check, and no other tag, a
// collaborator's fetched one included, is started by an unrelated push.
// Returns a line for the session's context per release.
export function releaseCatchUp(board: Board, cwd: string, env: Env, actor: string | undefined, only: "on-base" | ReadonlySet<string>): string[] {
	const onBaseOnly = only === "on-base";
	if (onBaseOnly && remoteOf(board.store) && waitingRuns(board)) return [REMOTE_RELEASES];
	const gitDir = commonDir(cwd, env);
	if (!gitDir) return [];
	const claimed = claimedTags(board);
	const fresh = localTags(cwd, env).filter((t) => !claimed.has(t.object) && (onBaseOnly || (only as ReadonlySet<string>).has(t.ref)));
	const messages = tagMessages(cwd, env, fresh.map((t) => t.object));
	const id = idPattern(board.config.prefix);
	const named = fresh.flatMap((t) => {
		const cards = (cardsLine(messages.get(t.object) ?? "") ?? []).filter((c) => id.test(c));
		return cards.length ? [{ ...t, cards, gitDir }] : [];
	});
	// A board on a boards host: its test runs are CF-51.4's, so nothing is
	// claimed or started from here, and the session is told once.
	if (remoteOf(board.store)) return named.length ? [REMOTE_RELEASES] : [];
	if (!named.length) return [];
	const pushed = remoteTagObjects(cwd, env);
	if (!pushed) return [];
	const base = onBaseOnly ? baseBranch(cwd, env) : null;
	const lines: string[] = [];
	for (const t of named.filter((n) => pushed.has(n.object))) {
		if (onBaseOnly && (!base || !onBase(cwd, env, t.commit, base))) {
			lines.push(`Release ${t.tag} names ${list(t.cards)}, but its commit ${t.commit.slice(0, 12)} is not on the local ${base ?? "base"} branch, so its test gate has not started. It starts at a later session start once that commit is on ${base ?? "the base branch"}.`);
			continue;
		}
		const line = startRelease(board, t, env, actor);
		if (line) lines.push(line);
	}
	return lines;
}

// At every session start: a release still waiting on its run, whose process
// has gone without a result, gets its run started again. Returns a line per
// restart.
// On a board on a boards host, none: a run's process is on whichever machine
// started it, and releaseCatchUp says why.
export function restartVanishedRuns(board: Board, actor?: string): string[] {
	if (remoteOf(board.store)) return [];
	return board.store.restartVanishedRuns(actor);
}

// Whether a release is still waiting on its run.
function waitingRuns(board: Board): boolean {
	const { started, finished } = releases(board);
	return started.some((r) => r.run === r.release && !finished.has(r.release));
}

// The work of restartVanishedRuns, which the board's store does holding the
// releases lock, with the environment the board was opened with.
export function restartVanishedNow(board: Board, env: Env, actor?: string): string[] {
	const { started, finished, events } = releases(board);
	const lines: string[] = [];
	for (const rel of started) {
		if (rel.run !== rel.release || finished.has(rel.release)) continue;
		const last = events.filter((e) => e.event === "test-run-started" && e.run === rel.release).at(-1);
		if (last && typeof last.pid === "number" && last.pid > 0 && alive(last.pid)) continue;
		startRun(board, rel, env, true, actor);
		lines.push(`Release ${rel.tag}'s test run had stopped without a result, so it was started again; its log is ${logPath(board, rel.release)}.`);
	}
	return lines;
}

function removeWorktree(gitDir: string, dir: string, env: Env): void {
	git(gitDir, env, ["worktree", "remove", "--force", dir]);
	rmSync(dir, { recursive: true, force: true });
}

function tail(text: string, lines: number): string {
	const all = text.trimEnd().split("\n");
	return (all.length > lines ? ["...", ...all.slice(-lines)] : all).join("\n");
}

// The background run itself, in its own process (the `test-runner`
// subcommand, src/test-runner.ts): cuts a
// temporary worktree at the tagged commit, runs the test command there with
// its output going to the log, records the result, removes the worktree and
// applies the result to the release's cards. A run whose result is already
// recorded only applies it.
export async function runRelease(boardDir: string, release: string, env: Env = process.env): Promise<void> {
	const board = boardAt(boardDir, env);
	const rel = releases(board).started.find((e) => e.release === release && e.run === release);
	if (!rel) throw new Error(`No release ${release} waiting on a run on ${board.config.prefix}`);
	const log = (data: string | Uint8Array) => board.store.appendRunLog(release, data);
	let result = runResult(readEvents(board), release);
	if (!result) {
		const command = releaseTest(board, rel.gitDir, rel.commit, env);
		const dir = runDir(board, release, env);
		let exit = -1;
		// Why the test command never ran, when it did not: that is no test
		// failure, so the cards stay where they are.
		let notStarted: string | null = null;
		log(`Release ${rel.tag}, commit ${rel.commit}, cards ${list(rel.cards)}\nStarted ${new Date().toISOString()} in ${dir}: ${command ?? "(no test command)"}\n\n`);
		try {
			if (!command) {
				notStarted = `no test command is set as \`test:\` in ${board.store.location.config}`;
				throw new Error(notStarted);
			}
			removeWorktree(rel.gitDir, dir, env);
			mkdirSync(join(dir, ".."), { recursive: true });
			const add = git(rel.gitDir, env, ["worktree", "add", "--force", "--detach", dir, rel.commit]);
			if (!add.ok) {
				notStarted = `the commit could not be checked out in a temporary worktree: ${add.err}`;
				throw new Error(notStarted);
			}
			// Its output goes to the log as it comes, through the board's store.
			// The outer shell points stderr at stdout and then becomes
			// `sh -c <command>`, so both reach the log as one ordered stream, as
			// they did when both were the one log file.
			const p = Bun.spawn(["sh", "-c", 'exec 2>&1; exec sh -c "$1"', "sh", command], { cwd: dir, env: cleanEnv(env), stdin: "ignore", stdout: "pipe", stderr: "ignore" });
			const copy = copyUntilExit(p.stdout, log);
			exit = await p.exited;
			await copy.drain();
		} catch (e) {
			log(`\nThe run could not finish: ${(e as Error).message}\n`);
		} finally {
			removeWorktree(rel.gitDir, dir, env);
		}
		if (notStarted) {
			log(`\nNot started ${new Date().toISOString()}: ${notStarted}\n`);
			result = appendEvent(board, { event: "test-run", source: "hook", run: release, release, commit: rel.commit, result: "not started", reason: notStarted });
		} else {
			log(`\nFinished ${new Date().toISOString()}: exit ${exit}, ${exit === 0 ? "passed" : "failed"}\n`);
			result = appendEvent(board, { event: "test-run", source: "hook", run: release, release, commit: rel.commit, result: exit === 0 ? "passed" : "failed", exit });
		}
	}
	const outcome: Outcome = result.result === "passed" ? "passed" : result.result === "not started" ? "not started" : "failed";
	const reason = typeof result.reason === "string" ? result.reason : undefined;
	const output = tail(board.store.readRunLog(release) ?? "", 200);
	board.store.finishRelease({ release, outcome, output, ...(reason !== undefined ? { reason } : {}) });
}

// How long a run's output is still read once its command has exited.
const DRAIN_MS = 500;

// Copies each chunk of a stream to `write`, byte for byte, as it arrives.
// The run ends on its command's exit, not the stream's end: a background
// child that inherited the output keeps the pipe open as long as it lives,
// so once the command exits, `drain` reads what is left for DRAIN_MS and
// then stops reading.
function copyUntilExit(stream: ReadableStream<Uint8Array>, write: (data: Uint8Array) => void): { drain: () => Promise<void> } {
	const reader = stream.getReader();
	// A write that fails cancels the reader, so the pipe never fills and holds
	// the command up with nobody reading it.
	const copied = (async () => {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) return;
			write(value);
		}
	})().catch(() => reader.cancel().catch(() => {}));
	return {
		drain: async () => {
			await Promise.race([copied, Bun.sleep(DRAIN_MS)]);
			await reader.cancel().catch(() => {});
			await copied;
		},
	};
}

// A `git push` anywhere in a shell command: a simple command holding a `git`
// word with a `push` word after it.
export function isGitPush(command: string): boolean {
	return command.split(/[;&|\n]/).some((seg) => /(?:^|[\s/])git(?:\s.*)?\spush(?:\s|$)/.test(seg));
}

// Options of `git push` that take their value as the next word.
const PUSH_OPTIONS_WITH_VALUE = ["-o", "--push-option", "--receive-pack", "--repo", "--exec"];

// The names a `git push` command could push a tag by, from the refspecs of
// each simple command that runs one: every word after `push` but options, the
// value of an option that takes the next word, and the first other word, the
// repository. Quotes and a leading `+` are dropped, each side of a `src:dst`
// refspec counts, `refs/tags/` is stripped, and `tag v1` names v1. Only the
// ones that are a local tag's name count, in releaseCatchUp.
export function pushedNames(command: string): Set<string> {
	const out = new Set<string>();
	for (const seg of command.split(/[;&|\n]/)) {
		if (!isGitPush(seg)) continue;
		const words = seg.trim().split(/\s+/).map((w) => w.replace(/^["']|["']$/g, ""));
		let repo = false;
		let options = true;
		const rest = words.slice(words.indexOf("push") + 1);
		for (let i = 0; i < rest.length; i++) {
			const w = rest[i] as string;
			if (options && w === "--") {
				options = false;
				continue;
			}
			if (options && w.startsWith("-")) {
				if (PUSH_OPTIONS_WITH_VALUE.includes(w)) i++;
				continue;
			}
			if (!repo) {
				repo = true;
				continue;
			}
			const spec = w === "tag" && i + 1 < rest.length ? (rest[++i] as string) : w;
			for (const side of spec.replace(/^\+/, "").split(":")) if (side) out.add(side.replace(/^refs\/tags\//, ""));
		}
	}
	return out;
}

// What the CLI shows of the board's test runs, oldest first.
export interface RunInfo {
	release: string;
	tag: string;
	commit: string;
	state: "running" | "passed" | "failed" | "not started" | "stopped";
	log: string;
	cards: string[]; // the cards the release named
}

export function testRuns(board: Board): RunInfo[] {
	const { started, events } = releases(board);
	return started
		.filter((rel) => rel.run === rel.release)
		.map((rel) => {
			const result = runResult(events, rel.release);
			const last = events.filter((e) => e.event === "test-run-started" && e.run === rel.release).at(-1);
			const running = last && typeof last.pid === "number" && last.pid > 0 && alive(last.pid);
			const state = result ? (result.result === "passed" ? "passed" : result.result === "not started" ? "not started" : "failed") : running ? "running" : "stopped";
			return { release: rel.release, tag: rel.tag, commit: rel.commit, state, log: logPath(board, rel.release), cards: rel.cards };
		});
}
