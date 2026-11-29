import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type Board, boardAt } from "./board.ts";
import { cardExists, idPattern, readCard } from "./cards.ts";
import { addComment } from "./comments.ts";
import { appendEvent, type BoardEvent, type LoggedEvent, readEvents } from "./events.ts";
import { alive } from "./lock.ts";
import { type Machine, thisMachine } from "./machine.ts";
import { MoveRefused, moveCard, returnFromBlock } from "./moves.ts";
import { type Env, privateStateDir } from "./paths.ts";
import { selfCommand } from "./self.ts";
import { boardsStore, type RunHolder, type RunLease } from "./storage.ts";
import { boardOf } from "./storage-local.ts";
import { formatAge, remoteOf, RemoteUnreachable } from "./storage-remote.ts";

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
//
// On a board on this machine, the claim starts the run's process here and a
// vanished run is judged by its pid. On a board on a boards host, the test
// run runs on the machine that claimed the release, which has the checkout:
// it starts the runner, then claims the release on the host with the runner
// as its holder (ReleaseNext's runOn), atomically there, so of two machines
// that see one tag only one claims it. The holder renews a lease on the host
// while it runs (leaseMs, renewMs); its run is judged by its pid only on its
// own machine, and another machine may take the run over once the lease has
// run out by the host's clock. Its log, its result and the card moves land on
// the host through the store.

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

// How long a held run's lease lasts without a renewal before another machine
// may take the run over: ten minutes, unless BOARDS_RELEASE_LEASE_MS says
// otherwise. Its holder renews it every minute, or every quarter of a shorter
// lease, so a machine asleep or cut off for longer loses its claim.
export const DEFAULT_LEASE_MS = 10 * 60_000;

export function leaseMs(env: Env): number {
	const v = env.BOARDS_RELEASE_LEASE_MS;
	return v && /^[1-9][0-9]{2,8}$/.test(v) ? Number(v) : DEFAULT_LEASE_MS;
}

export function renewMs(lease: number): number {
	return Math.max(100, Math.min(60_000, Math.floor(lease / 4)));
}

function holderOf(m: Machine, pid: number): RunHolder {
	return { machine: m.id, name: m.name, pid };
}

// The test-run-started line of a held run: the claim's (from claimRelease)
// or a take's (holdRun), carrying the machine it runs on.
export function heldRunStarted(board: Board, rel: ReleaseEvent, holder: RunHolder, actor?: string, extra: Record<string, unknown> = {}): BoardEvent {
	return { event: "test-run-started", source: "hook", run: rel.release, release: rel.release, commit: rel.commit, pid: holder.pid, machine: holder.machine, machineName: holder.name, log: logPath(board, rel.release), ...extra, ...(actor ? { actor } : {}) };
}

// Starts this program's runner for a held run, detached, in its own session,
// with this checkout's git directory: it waits until the host names it the
// run's holder, and exits when it is not named within HOLD_WAIT_MS.
function spawnHeldRunner(board: Board, release: string, gitDir: string, env: Env): number {
	const self = selfCommand(["test-runner", "--held", board.config.prefix, release, gitDir], cleanEnv(env));
	const [program = process.execPath, ...args] = self.argv;
	const child = spawn(program, args, { detached: true, stdio: "ignore", cwd: self.cwd, env: self.env as NodeJS.ProcessEnv });
	child.on("error", () => {});
	child.unref();
	return child.pid ?? 0;
}

function stopRunner(pid: number): void {
	if (pid <= 0) return;
	try {
		process.kill(-pid, "SIGTERM");
	} catch {
		try {
			process.kill(pid, "SIGTERM");
		} catch {}
	}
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
	const started: BoardEvent = {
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
	};
	const finish = !run ? ({ finish: "failed" } as const) : green ? ({ finish: "passed" } as const) : !command ? ({ finish: "untested" } as const) : null;
	let claimed: ReturnType<typeof board.store.claimRelease>;
	let where = "";
	if (!finish && remoteOf(board.store)) {
		// A board on a boards host: the run is this machine's, started before
		// the claim so the claim can name it, and stopped when the claim fails.
		const me = thisMachine(env);
		const pid = spawnHeldRunner(board, release, t.gitDir, env);
		try {
			claimed = board.store.claimRelease({ ...started, machine: me.id, machineName: me.name }, { runOn: holderOf(me, pid), leaseMs: leaseMs(env) }, actor);
		} catch (e) {
			stopRunner(pid);
			throw e;
		}
		if (!claimed) stopRunner(pid);
		where = ` on this machine, ${me.name},`;
	} else {
		claimed = board.store.claimRelease(started, finish ?? { startRun: true }, actor);
	}
	if (!claimed) return null;
	if (claimed.finished !== undefined) return claimed.finished;
	const stays = t.cards.filter((_, i) => columns[i] !== "Done" && columns[i] !== "Blocked");
	return [
		`Release ${t.tag}: the test gate is running \`${command}\` in the background${where} against ${t.commit.slice(0, 12)}, for ${list(t.cards)}.`,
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
// restart. On a board on a boards host that is restartHeldRuns, from the
// checkout at `cwd`.
export function restartVanishedRuns(board: Board, actor?: string, cwd: string = process.cwd(), env: Env = process.env): string[] {
	if (remoteOf(board.store)) return restartHeldRuns(board, cwd, env);
	return board.store.restartVanishedRuns(actor);
}

// The held runs of a board on a boards host that this machine starts again:
// its own runs whose process has gone, judged by pid here and nowhere else,
// and another machine's whose lease has run out on the host, when this
// checkout has the run's commit on its base branch. Each restart is a take on
// the host (holdRun), so two sessions, or two machines, never both restart
// one run: the one whose take fails stops the runner it started.
function restartHeldRuns(board: Board, cwd: string, env: Env): string[] {
	const leases = board.store.runLeases();
	if (!leases.length) return [];
	const me = thisMachine(env);
	const gitDir = commonDir(cwd, env);
	if (!gitDir) return [];
	const { started } = releases(board);
	const lines: string[] = [];
	for (const l of leases) {
		const rel = started.find((e) => e.release === l.release && e.run === l.release);
		if (!rel) continue;
		const mine = l.machine === me.id;
		if (mine ? l.pid > 0 && alive(l.pid) : !l.expired) continue;
		if (!mine) {
			const base = baseBranch(cwd, env);
			if (!base || !onBase(cwd, env, rel.commit, base)) {
				lines.push(`Release ${rel.tag}'s test run on ${l.name} has not renewed its claim for ${formatAge(l.renewedMsAgo)}, but its commit ${rel.commit.slice(0, 12)} is not on this checkout's ${base ?? "base"} branch, so this machine does not take it over.`);
				continue;
			}
		}
		const pid = spawnHeldRunner(board, l.release, gitDir, env);
		let taken = false;
		try {
			taken = board.store.holdRun(l.release, holderOf(me, pid), leaseMs(env), { machine: l.machine, name: l.name, pid: l.pid });
		} catch (e) {
			stopRunner(pid);
			throw e;
		}
		if (!taken) {
			stopRunner(pid);
			continue;
		}
		lines.push(
			mine
				? `Release ${rel.tag}'s test run had stopped without a result, so it was started again on this machine; \`runs\` and \`run-log ${rel.release}\` in the board's CLI show it.`
				: `Release ${rel.tag}'s test run on ${l.name} had not renewed its claim for ${formatAge(l.renewedMsAgo)}, so this machine, ${me.name}, took it over; \`runs\` and \`run-log ${rel.release}\` in the board's CLI show it.`,
		);
	}
	return lines;
}

// The work of restartVanishedRuns, which the board's store does holding the
// releases lock, with the environment the board was opened with.
export function restartVanishedNow(board: Board, env: Env, actor?: string): string[] {
	const { started, finished, events } = releases(board);
	const lines: string[] = [];
	for (const rel of started) {
		if (rel.run !== rel.release || finished.has(rel.release)) continue;
		const last = events.filter((e) => e.event === "test-run-started" && e.run === rel.release).at(-1);
		// A run held on a machine is that machine's to judge (restartHeldRuns).
		if (last && typeof last.machine === "string") continue;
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
	if (!result) result = appendEvent(board, (await executeRun(board, rel, rel.gitDir, env, log)).result);
	board.store.finishRelease(releaseResult(board, release, result));
}

function releaseResult(board: Board, release: string, result: LoggedEvent): { release: string; outcome: Outcome; output: string; reason?: string } {
	const outcome: Outcome = result.result === "passed" ? "passed" : result.result === "not started" ? "not started" : "failed";
	const reason = typeof result.reason === "string" ? result.reason : undefined;
	const output = tail(board.store.readRunLog(release) ?? "", 200);
	return { release, outcome, output, ...(reason !== undefined ? { reason } : {}) };
}

// Runs a release's test command at its commit in a temporary worktree cut
// from `gitDir`, its output to `log`, and returns the test-run line to
// record. `stop`, when given, is called with a function that stops the
// command, for a held run that loses its claim.
async function executeRun(board: Board, rel: ReleaseEvent, gitDir: string, env: Env, log: (data: string | Uint8Array) => void, header = "", watch?: (stop: () => void) => void): Promise<{ result: BoardEvent }> {
	const release = rel.release;
	const command = releaseTest(board, gitDir, rel.commit, env);
	const dir = runDir(board, release, env);
	let exit = -1;
	// Why the test command never ran, when it did not: that is no test
	// failure, so the cards stay where they are.
	let notStarted: string | null = null;
	log(`Release ${rel.tag}, commit ${rel.commit}, cards ${list(rel.cards)}\n${header}Started ${new Date().toISOString()} in ${dir}: ${command ?? "(no test command)"}\n\n`);
	try {
		if (!command) {
			notStarted = `no test command is set as \`test:\` in ${board.store.location.config}`;
			throw new Error(notStarted);
		}
		removeWorktree(gitDir, dir, env);
		mkdirSync(join(dir, ".."), { recursive: true });
		const add = git(gitDir, env, ["worktree", "add", "--force", "--detach", dir, rel.commit]);
		if (!add.ok) {
			notStarted = `the commit could not be checked out in a temporary worktree: ${add.err}`;
			throw new Error(notStarted);
		}
		// Its output goes to the log as it comes, through the board's store.
		// The outer shell points stderr at stdout and then becomes
		// `sh -c <command>`, so both reach the log as one ordered stream, as
		// they did when both were the one log file.
		const p = Bun.spawn(["sh", "-c", 'exec 2>&1; exec sh -c "$1"', "sh", command], { cwd: dir, env: cleanEnv(env), stdin: "ignore", stdout: "pipe", stderr: "ignore" });
		watch?.(() => p.kill());
		const copy = copyUntilExit(p.stdout, log);
		exit = await p.exited;
		await copy.drain();
	} catch (e) {
		log(`\nThe run could not finish: ${(e as Error).message}\n`);
	} finally {
		removeWorktree(gitDir, dir, env);
	}
	if (notStarted) {
		log(`\nNot started ${new Date().toISOString()}: ${notStarted}\n`);
		return { result: { event: "test-run", source: "hook", run: release, release, commit: rel.commit, result: "not started", reason: notStarted } };
	}
	log(`\nFinished ${new Date().toISOString()}: exit ${exit}, ${exit === 0 ? "passed" : "failed"}\n`);
	return { result: { event: "test-run", source: "hook", run: release, release, commit: rel.commit, result: exit === 0 ? "passed" : "failed", exit } };
}

// How long a held runner waits for the host to name it the run's holder,
// and keeps trying to record its result and finish while the host can't be
// reached.
const HOLD_WAIT_MS = 30_000;

// A store call that waits out a host that can't be reached, trying again
// every second until `ms` have passed, then throws its last error. Any other
// error, a write that may have been made (RemoteWriteUnknown) included, is
// thrown at once and never tried again.
async function persist<T>(ms: number, call: () => T): Promise<T> {
	const until = Date.now() + ms;
	for (;;) {
		try {
			return call();
		} catch (e) {
			if (!(e instanceof RemoteUnreachable) || Date.now() > until) throw e;
			await Bun.sleep(1_000);
		}
	}
}

// A held run's log on the host, sent a second's output at a time, so a busy
// suite makes few requests; output the host could not be sent is kept and
// sent with the next.
function heldLog(board: Board, release: string): { write: (data: string | Uint8Array) => void; flush: () => boolean; stop: () => void } {
	let pending: Uint8Array[] = [];
	const enc = new TextEncoder();
	const flush = (): boolean => {
		if (!pending.length) return true;
		const all = Buffer.concat(pending);
		try {
			board.store.appendRunLog(release, new Uint8Array(all));
			pending = [];
			return true;
		} catch (e) {
			// Kept for the next try only when it was surely not sent; anything
			// else, a write that may have been made included, is dropped rather
			// than sent twice.
			if (!(e instanceof RemoteUnreachable)) pending = [];
			return false;
		}
	};
	const timer = setInterval(flush, 1_000);
	return {
		write: (data) => {
			pending.push(typeof data === "string" ? enc.encode(data) : data);
		},
		flush,
		stop: () => clearInterval(timer),
	};
}

// The board a held runner opens: the one with `prefix` among the boards this
// machine reaches, the boards host's.
function boardByPrefix(prefix: string, env: Env): Board {
	const root = boardsStore(env);
	const config = root.listBoards().find((c) => c.prefix === prefix);
	if (!config) throw new Error(`No board ${prefix} among the boards this machine reaches`);
	return boardOf(root.board(config), config);
}

// A held run itself, in its own process (`test-runner --held <PREFIX>
// <release> <git dir>`, src/test-runner.ts), on the machine that claimed the
// release or took it over: waits until the host names this process the
// run's holder, renews the lease while it runs, runs the test command from
// this machine's checkout, records the result only while it still holds the
// run, and applies it. One that loses its claim, to a machine that took the
// run over while this one was asleep or cut off, stops its command and
// records nothing.
export async function runHeldRelease(prefix: string, release: string, gitDir: string, env: Env = process.env): Promise<void> {
	const board = boardByPrefix(prefix, env);
	const me = holderOf(thisMachine(env), process.pid);
	const lease = leaseMs(env);
	const named = Date.now() + HOLD_WAIT_MS;
	for (;;) {
		let held = false;
		try {
			held = board.store.holdRun(release, me, lease);
		} catch {}
		if (held) break;
		if (Date.now() > named) return;
		await Bun.sleep(200);
	}
	let lost = false;
	let stop = () => {};
	const renew = setInterval(() => {
		try {
			if (!board.store.holdRun(release, me, lease)) {
				lost = true;
				stop();
			}
		} catch {
			// The host can't be reached: nobody else can take the run meanwhile.
		}
	}, renewMs(lease));
	const out = heldLog(board, release);
	// The log sent whole before the result is recorded, since the release's
	// comment on a failure is its tail.
	const sent = () =>
		persist(lease, () => {
			if (!out.flush()) throw new RemoteUnreachable("the log could not be sent");
		}).catch(() => {});
	try {
		const events = readEvents(board);
		const rel = releases(board).started.find((e) => e.release === release && e.run === release);
		if (!rel) return;
		const start = events.filter((e) => e.event === "test-run-started" && e.run === release && e.pid === process.pid && e.machine === me.machine).at(-1);
		if (start?.restart) {
			out.write(
				`\n--- ${new Date().toISOString()}: ${typeof start.takenFrom === "string" ? `${start.takenFrom} stopped renewing its claim on this run, so ${me.name} takes it over` : `the run's process had gone without a result, so it starts again on ${me.name}`}\n`,
			);
		}
		let result: LoggedEvent | null | undefined = runResult(events, release);
		if (!result) {
			const ran = await executeRun(board, rel, gitDir, env, out.write, `Running on ${me.name}\n`, (s) => {
				stop = s;
			});
			if (lost) {
				out.write(`\n--- ${new Date().toISOString()}: another machine took this run over while it ran, so ${me.name} records no result\n`);
				return;
			}
			await sent();
			result = await persist(lease, () => board.store.recordRun(release, me, ran.result));
			if (!result) return;
		}
		const done = result;
		await sent();
		await persist(lease, () => board.store.finishRelease(releaseResult(board, release, done)));
	} finally {
		clearInterval(renew);
		out.stop();
		out.flush();
	}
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
	// The machine a held run runs, or last ran, on (a board on a boards
	// host), and whether it is this one; absent for a run started by a board
	// on its own machine.
	machine?: { name: string; here: boolean };
}

// A held run on this machine is judged by its process; on another, by its
// lease on the host, since its pid means nothing here.
export function testRuns(board: Board, env: Env = process.env): RunInfo[] {
	const { started, events } = releases(board);
	const held = started.some((rel) => events.some((e) => e.event === "test-run-started" && e.run === rel.release && typeof e.machine === "string"));
	let leases = new Map<string, RunLease>();
	let me: string | null = null;
	if (held) {
		leases = new Map(board.store.runLeases().map((l) => [l.release, l]));
		try {
			me = thisMachine(env).id;
		} catch {}
	}
	return started
		.filter((rel) => rel.run === rel.release)
		.map((rel) => {
			const result = runResult(events, rel.release);
			const last = events.filter((e) => e.event === "test-run-started" && e.run === rel.release).at(-1);
			const pidAlive = !!last && typeof last.pid === "number" && last.pid > 0 && alive(last.pid);
			const machine = last && typeof last.machine === "string" ? { name: typeof last.machineName === "string" ? last.machineName : "unnamed", here: last.machine === me } : undefined;
			const lease = leases.get(rel.release);
			const running = machine ? (machine.here ? pidAlive : !!lease && !lease.expired) : pidAlive;
			const state = result ? (result.result === "passed" ? "passed" : result.result === "not started" ? "not started" : "failed") : running ? "running" : "stopped";
			return { release: rel.release, tag: rel.tag, commit: rel.commit, state, log: logPath(board, rel.release), cards: rel.cards, ...(machine ? { machine } : {}) };
		});
}

// Where a run runs, as `runs` and `run-log` show it.
export function runMachine(r: RunInfo): string {
	return r.machine ? `on ${r.machine.name}${r.machine.here ? " (this machine)" : ""}` : "";
}
