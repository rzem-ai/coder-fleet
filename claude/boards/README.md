# boards

The fleet's board: markdown cards kept under the home directory, one board per repo. It is the plugin's only board: its storage, board keying, card ids, locks and atomic writes, the event trail, the eight columns and their rules, focus binding, the hook-owned moves, a card's checklists, Actions for Human, sub-issues and dependencies, the two gates: the card gate into Done and the test gate into Released, the web UI, the MCP tools, the fleet's own rules and helper scripts, and the one compiled binary that carries them all. This package sits beside the plugin, not in it, so no install receives it: an install has only the launcher, `claude/coder-fleet/scripts/boards.sh`, and the release binary. The plugin's `hooks.json` runs every hook but `human-name.sh` on it, its `.mcp.json` serves its MCP tools, and the fleet's own rules reach it through shims (The fleet's tools below). From source the board needs Bun and one locked package, the MCP SDK (`bun install --frozen-lockfile` here); the compiled binary needs nothing. The web UI's page, under `web/`, has its own packages, needed only to build it (The web UI below).

## Where a board lives

Every board is one directory under `$XDG_CONFIG_HOME/boards/` when `XDG_CONFIG_HOME` is set to an absolute path, else under `~/.config/boards/`. Nothing the board writes goes anywhere else, so `git status` in a repo and its worktrees never shows a board file.

A board's directory is named by its id prefix, which the human chooses when the board is made, so `~/.config/boards/FTH/` is the board whose cards are `FTH-1`, `FTH-2` and so on.

```
<boards root>/<PREFIX>/
  config.yml    the board's prefix and key, its project-wide checklist defaults, its test command, where its web UI listens and whether the Stop hook sends the lead back (`docs/board-config.md` lists every key)
  ids.json      the highest number ever handed out, top level and per parent
  events.log    the append-only event log, one JSON object per line
  cards/        one <ID>.md per card: YAML frontmatter, then the markdown body
  specs/        one <issue>.md per spec
  runs/         run articles and the reviewer's progress logs
  locks/        lock files
  test-runs/    one <run>.log per release test run, and a <run>.lease while a machine holds it
```

Agent memory is not here. It stays in each checkout's `.claude/agent-memory`, as Claude Code keeps it.

Every read and write of a board's directory goes through one storage interface, `BoardStore` in `src/storage.ts`, and every listing of the boards root through `BoardsStore` beside it; the board's code reaches a board only through `board.store`. It has two implementations. The local filesystem, `src/storage-local.ts`, keeps the locks, `ids.json` numbering, the card-before-event write order and the `events.log` append exactly as the sections below describe. The remote one, `src/storage-remote.ts`, reaches a boards host's boards through its service, and `boardsStore` in `src/storage.ts` returns it while the machine's boards host setting is there (A client, under The board service below). Every method takes and returns plain data, so it can be served across a network: a card changes by a named `CardMutation` applied under the card's lock on the implementation's side, never by a closure, and the releases lock is held only inside `claimRelease`, `finishRelease`, `restartVanishedRuns`, `holdRun` and `recordRun`. Specs, run articles and test-run logs have their own read, write and append operations, and agents reach the first two only through the MCP tools and CLI commands below, never as files. `test/storage-boundary.test.ts` fails when code outside the storage module touches the filesystem without a listed reason, or reaches for a board's layout.

A card's frontmatter carries only the fields `CARD_FIELDS` in `src/cards.ts` names. A write that adds any other field to a card is refused; a field already on a card, written by hand, is kept by every write.

## Which board a checkout reaches

Each board records its key in `config.yml`. A repo with an `origin` remote is keyed by that remote's URL, normalised: host in lower case, no user, password or port, no trailing slash or `.git`, so `git@github.com:o/r.git`, `ssh://git@github.com/o/r` and `https://github.com/o/r` are one board. A host is keyed as written: an ssh alias from `~/.ssh/config` (`git@github-work:o/r.git`) is keyed `github-work/o/r`, so a clone made through an alias gets its own board, apart from the real host's. That cost is accepted; the board never runs ssh. Moving or re-cloning the repo reaches the same board; a fork, whose origin is its own URL, has a different key and needs its own board with its own prefix. A local-path or `file://` origin is keyed by that path.

A repo with no origin is keyed by the real path of its shared git directory (`git rev-parse --git-common-dir`), so its main checkout and every linked worktree share one board. That board stays the repo's for good: when the repo later gains an origin, it still resolves to its path-keyed board, and no config is ever rewritten. A checkout's board is the one under its URL key, else the one under its path key; if both somehow exist, the URL-keyed one wins.

Finding a checkout's board reads every `config.yml` under the boards root and picks the one whose key matches. There is no index to go stale. A directory counts as a board only when its config's prefix is the directory's own name.

## Prefixes and ids

A board's prefix is a letter, then up to nine letters or digits, asked of the human when the board is made, and kept in upper case. It is unique on the machine: creating a board with a prefix another board holds is refused, as is a second board for a repo that has one. It never changes once the board exists. Cards are `PREFIX-n` from 1; a sub-issue is its parent's id, a dot and a number (`XY-12.1`). `ids.json` keeps the highest number ever handed out, so a deleted card's number never comes back.

## Locks and atomic writes

Every writer of a card holds that card's lock, `locks/<ID>.lock`, and every new number is handed out under the board-wide `locks/ids.lock`. A lock file is created exclusively and holds its holder's pid, the time it was taken and, where known, the session or agent. A writer that finds a lock held waits 5 seconds, then fails with an error naming the card and the holder. A lock whose holder's process no longer runs, or which is older than 30 seconds, is broken and the writer proceeds. `src/lock.ts` has the numbers.

Cards and `ids.json` are written to a temporary file in the same directory, then renamed over the old file, so a reader sees the old file or the new one, never part of either. The card file is the source of truth: every card change (`update` in `src/storage-local.ts`, under each `mutateCard`) writes the card first and appends its event line after, so a crash between the two leaves the card changed and the log without that line.

## The event trail

`events.log` is one JSON object per line, appended with a single append-mode write and never rewritten, removed or rotated: it is kept forever. Every line has `time`, `event` and `source` (`hook`, `mcp`, `cli` or `web`); `actor` names the session or agent where known. The board logs `board-created`, `card-deleted`, `card-moved` and `move-skipped`, and the test gate's `release-started`, `test-run-started`, `test-run` and `release-finished` (The gates below). A move line carries `card`, `from` and `to`, `gate` (`card` or `test`) when the move bypassed one, and `forAction: true` on the move into Blocked by Human that adding an Action for Human makes. A `move-skipped` line is a move that did not happen - an agent's start, the card gate, the SessionStart sweep, or a last tick's refused return, which carries the ticker's source: it carries `card`, the `column` the card stayed in, `to` and the `reason`.

`moveCard` in `src/moves.ts` writes every move, as the next section says. It writes the card first, with its new `column` and the move as `lastEvent`, the same object as the log line, then appends the line. The card file is the source of truth, so after a crash between the two the card is moved and the log lacks that line; otherwise a card's `lastEvent` is always the log's last move line for it.

`cardHistory(board, id)` in `src/events.ts` returns a card's move lines, oldest first, and `history <ID>` prints them.

## Columns and moves

A board has eight columns, in this order: Draft, Backlog, Next, In Progress, Done, Released, Blocked, Blocked by Human (`src/columns.ts`). A card's column is the `column` field of its frontmatter, and every card is filed into Draft.

Every column change goes through one function, `moveCard(board, { card, to, source, actor? })` in `src/moves.ts`. Under the card's lock it reads the card's current column from the card itself, never from the caller, checks the move against the rules below, writes the card and appends the move to the trail, so the trail never names a column the card was not in. A column name outside the eight, or a move the rules refuse, throws `MoveRefused` with the reason and leaves the card and the log as they were. Any other write that would change a card's column is refused.

The rules, by `source`:

| Source | May move a card |
|---|---|
| any | out of Draft only into Backlog, and never out of Draft anywhere else |
| `mcp`, `cli` | from Draft to Backlog, and nothing else but the last tick's return below; filling Next is refused with "only the human fills Next, in the web UI" |
| `hook` | anywhere out of any column but Draft and Released, except: into Next only when returning a card to Next from Blocked or Blocked by Human that the trail shows was blocked from Next, out of Blocked by Human only once every Action for Human is ticked, into Done only with every checklist item ticked (the card gate), and into Released only from Done |
| `web` | anywhere out of any column but Draft, overriding the gates; a move into Done with any checklist item unticked logs `gate: card`, and every move into Released logs `gate: test` |

Adding an Action for Human moves the card into Blocked by Human whatever the source, except from Draft or Released, where the card keeps its action and stays. Ticking the last unticked Action for Human on a card in Blocked by Human returns it to the column it was blocked from, or Backlog, whatever the source, Next included; the card gate still holds a return to Done, and a return to Released is refused. Those are the only moves the MCP tools make besides Draft to Backlog. Released is the final column: only the human, in the web UI, moves a card out of it.

`blockedFrom(board, id)` reads the column a card was in when it last went into Blocked or Blocked by Human from the trail, and `returnFromBlock(board, id, source)` moves it back there, or to Backlog when the trail has no such move. A card leaves Blocked when the human moves it in the web UI, or when a later release naming it passes (The gates below).

### Next

Next is the human's ordered queue. `orderNext(board, ids, "web")` sets its order, top first, naming every card in it once; any other source is refused. Each ordered card carries `rank`; any move drops it, so a card coming into Next joins the bottom until the human orders it. `nextQueue(board)` returns Next in order, and `takeNext(board)` returns the card an agent asking for work is given: the top of Next, else the first card in Backlog, else none, skipping any card with an unticked Action for Human.

### Actions for Human

A card's `actions` field is a list of `{ text, ticked }`, numbered from 0 by its place in the list. `addAction` in `src/actions.ts` adds an unticked one and moves the card to Blocked by Human; `tickAction` ticks one by its number, and the tick that leaves none unticked on a card in Blocked by Human returns the card in the same call, with the caller's source; a tick that leaves one open, of an action already ticked, or on a card in any other column moves nothing, and a refused return keeps the tick and logs a `move-skipped` line. There is no remove: an action is cleared only by ticking it, so a card leaves Blocked by Human only once the human has ticked every action, or when the human moves it in the web UI.

## Checklists

A card carries two checklists, its acceptance criteria and its Definition of Done (`src/checklists.ts`). Each shows the card's own items first, as the card file lists them in `criteria` and `dod`, each a list of `{ text, ticked }`, then the board's defaults for that list. One number counts the whole list from 0, so a card's own item n is item n of its list in the card file, and the first default comes after the card's last own item. Every numbered list on a card, Actions for Human included, counts from 0 in the card file, the CLI and every later interface, and tick, untick, edit and remove take that number. `checklist(board, card, list)` returns a list as it shows; `addItem`, `tickItem`, `untickItem`, `editItem` and `removeItem` change it. An edit changes an own item's text and keeps its tick. Ticking, unticking and editing never move a column. Actions for Human only tick.

The defaults are set by hand in `config.yml`, read each time a list is shown, so a change shows on every card at once with no edit to any card file:

```yaml
defaults:
  criteria:
    - The docs say what changed
  dod:
    - The suite passes
```

A default item is never copied onto a card. Its tick is kept on the card by its text, in `defaultsTicked` (`{ criteria: [...], dod: [...] }`), so a default whose text is edited, or a new one, shows unticked on every card. Unticking a default drops its text from `defaultsTicked`. A default item cannot be removed from one card or have its text edited there; it changes in `config.yml`. A defaults change moves no card, so a card in Done or Released stays there.

## Sub-issues and dependencies

A sub-issue is filed under its parent and carries a dotted id and a `parent` field (Prefixes and ids above). A card's `dependencies` field lists the ids of cards on the same board that it depends on; `addDependency` and `removeDependency` in `src/dependencies.ts` change it, refusing a card that does not exist or the card itself. `dependenciesDone(board)` returns exactly the cards whose dependencies are all in Done or Released, a card with none included; a dependency on a deleted card never counts as finished.

## Focus binding

Each checkout, the main one and each linked worktree, has one focus file naming the card its sessions are working on, kept in the user's private state directory, never in the repo or the board's directory (`src/focus.ts`). The lead sets it, or a `Board-Item: XY-12` line in a spawn prompt does. A new, cleared or resumed session clears it and a compaction keeps it. Every hook sets, reads and clears the focus of one checkout, `focusBase` in `src/focus.ts`: the session's own, `CLAUDE_PROJECT_DIR`, when it is set and is a git checkout, else the event's cwd, because a `cd` moves the cwd but not `CLAUDE_PROJECT_DIR`, and an agent spawned into its own worktree starts with that worktree as its cwd. A spawn is bound to its card when it is sent, at PreToolUse on the Agent tool: the card its `Board-Item:` line names, else the focus at that moment, recorded under the call's `tool_use_id`. The binding is found again at the agent's first stop through the `toolUseId` Claude Code writes beside its transcript, and kept for the rest of its run; a workflow lane, sent by no Agent call, binds to the focus noted at its start. Its later hooks reach the card by its agent id, and a resume keeps the card it started on. A focus naming a card in Done or Released is left over and binds nothing.

The state directory is `$XDG_STATE_HOME/coder-fleet-boards`, or `~/.local/state/coder-fleet-boards`, made 0700. One that is a symlink, belongs to another user or is writable by group or others is refused: the hooks keep no focus or binding, and SessionStart says so. Every file in it is written to a temporary file and renamed into place, and a focus or binding that is not a card id of at most 64 characters is read as none, so nothing else in the file reaches a hook's output. The hooks move only an agent's bound card, so a checkout focused on one card never moves another's, and a start in a checkout with no focus binds and moves nothing.

## The gates

Two gates: ticks in, tests out.

### The card gate, into Done

A card goes into Done only when every acceptance criterion and Definition of Done item on it is ticked, the board's live defaults included: `untickedItems` in `src/checklists.ts` reads both lists through `checklist()`, so an unticked default holds the card. The rule is in `moveCard`, so no route into Done gets past it but the human's web UI override, and a refusal names each unticked item by its list, its number from 0 and its text. A card with no items at all has nothing unticked and passes.

`cardGate` in `src/gates.ts` is what triggers it: the SubagentStop of a `coder` or `scripter` bound to the card (with or without the plugin's `coder-fleet:` prefix), and the TaskCompleted of a task whose subject carries `[board:<id>]`. No other agent's stop runs it. It moves a card into Done only from Backlog, Next or In Progress; a card anywhere else stays, and a card the gate holds stays where it is, each with a `move-skipped` line in the trail giving the reason. Neither hook blocks the stop or the task.

### The test gate, into Released

The project's test command is set by hand in the board's `config.yml`, never in the repo, and read each time a run starts:

```yaml
test: bash claude/evals/lib/check-all.sh
```

Without one, the gate runs the `suite:` line of the first `gates` code block in the project's `AGENTS.md` at the tagged commit. With neither, a release moves its named Done cards to Released at once and comments on each that no test ran, so a release never waits on a setting nobody made.

A release names its cards on one line of its annotated tag's message, `Cards: XY-1, XY-2`. Only the ids on it that match this board's id pattern are read; anything else on the line is dropped before it reaches the trail or a session's context. A tag's name is shown only when it is letters, digits, `.`, `_` and `-`, at most 64 characters; any other name is left out everywhere, and the tag is named `tag object <first 12 of its sha>` instead. A lightweight tag, or a tag with no such line or no id on it, moves nothing. `releaseCatchUp` in `src/releases.ts` runs after every successful Bash call that runs `git push` in a session, where it considers only the tags the command names among its refspecs (`git push origin v1.2.0`, `+v1.2.0`, `refs/tags/v1.2.0`, either side of `src:dst`, or `tag v1.2.0`; never the repository argument or the value of `-o`, `--push-option`, `--receive-pack`, `--repo` or `--exec`; a push naming no tag, `--tags` included, starts nothing), and at every session start but a compaction, where it considers every tag. It looks for annotated tags in the repo with a `Cards:` line that no release has claimed yet, and only when it finds one asks origin which tags it holds, with `git ls-remote --tags origin`, so a start with nothing to release never reaches the network. Each such tag that origin holds is claimed once, by its tag object, under the board-wide `locks/releases.lock`, so a push in a session and a session start never claim the same tag twice. A tag the repo does not hold locally, one made on another machine and never fetched, is not seen until it is fetched. At session start a tag also needs its commit on the local base branch (the branch origin's HEAD names, else `main`, else `master`): otherwise its gate does not start, the session is told so, and the tag stays unclaimed until a later start finds the commit there, so a tag fetched from the remote never makes the board run code nobody pulled. A tag a push in the session names is the session's own release, often a release branch's head before it merges, so the post-push hook skips this check; because it considers only the tags the push names, an unrelated push never starts a fetched tag the session start held back.

Then, for the release's named cards:

- When none is in Done or Blocked, nothing runs and nothing moves, and the result names each card and its column.
- When a green run is recorded in the trail for the tagged commit, the cards move at once.
- Otherwise the test command runs in the background against the tagged commit and the cards move when it finishes. The hook returns at once, so the push and the session's turn never wait for the suite.

On a pass, each named card in Done moves to Released, and each in Blocked goes back to the column it was blocked from, through the card gate, then on to Released if that is Done. On a failure, each named card in Done moves to Blocked, with a comment carrying the run's output, its last 200 lines. When the run cannot start at all, because no test command is set when the runner starts or the tagged commit cannot be checked out in the temporary worktree, that is no test failure: the run is recorded as `not started` with the reason, every named card stays where it is, and the release's result gives the reason. Such a release gives its claim on the tag back, so a later session start tries the tag again. A named card in any other column, or not on the board, stays where it is, and the release's result says so: in the hook's line in the session's context and in the `stayed` field of `release-finished`.

The background run, the hidden `test-runner` subcommand (`src/test-runner.ts`), is started detached as this program again, the binary or Bun on `cli.ts` (`src/self.ts`), in its own session, so it outlives the hook and the session that started it. It cuts a temporary worktree at the tagged commit in the user's private state directory, `<state directory>/runs/<PREFIX>-<run>` (Focus binding above names the state directory: 0700, refused when it is a symlink or another user's), never in a shared temporary directory another user could create first, and never in the repo or its `.claude/worktrees`, runs the test command there with `sh -c`, and removes the worktree when it finishes, pass or fail. Its git commands and the test command never see a `GIT_DIR` or other repository variable the hook inherited. Its output goes to `test-runs/<run>.log` beside the board, which stays after the run and the session end; `runs` and `run-log <run>` in the CLI read it while it runs and after. It records its result in the trail, then applies it to the cards, holding each card's lock for each write.

A run whose process has gone without a result, killed or lost to a reboot, is started again at the next session start: `restartVanishedRuns` finds a release still waiting on its run whose last recorded pid no longer runs, and starts a new process for the same run, which appends to the same log. A run that recorded its result but stopped before moving the cards only applies the result.

### On a board on a boards host

A release's test run needs the checkout, so on a board on a host (A client, under The board service) it runs on the machine that pushes or finds the tag, and only its log, its result and the card moves go to the host. `releaseCatchUp` there starts the runner first, `test-runner --held <PREFIX> <release> <git dir>`, detached as above, and then claims the release on the host with `claimRelease(started, { runOn: holder, leaseMs })`: under the host's releases lock it checks the tag is unclaimed, appends `release-started`, writes the run's lease, `test-runs/<run>.lease`, and appends `test-run-started` naming the holder, all in one step, so of two machines that see one tag only one claims it, and the other's runner, never named, gives up within 30 seconds. A refused claim stops the runner at once. The holder is the runner's pid and its machine: a random id made once in the private state directory (`machine-id`, `src/machine.ts`), never the hostname, and the hostname beside it for people to read.

The runner waits until the host names it the holder, then renews the lease with `holdRun` every minute while it runs, cuts its temporary worktree from this machine's checkout in this machine's state directory, sends its output to the host's log a second at a time, and records its result with `recordRun`, which the host takes only while that runner still holds the run. Then `finishRelease` applies it to the cards on the host, as above. A lease is ten minutes without a renewal, by the host's clock, so machines whose clocks differ agree on it; `BOARDS_RELEASE_LEASE_MS` sets it for a test.

At session start, `restartVanishedRuns` asks the host for its leases (`runLeases`). A run held by this machine whose pid no longer runs here is started again; another machine's run is never judged by a pid, since its pid means nothing here, and is taken over only once its lease has run out, and only by a checkout with the run's commit on its base branch. Either is a take on the host, `holdRun(release, holder, leaseMs, from)`, which succeeds only while `from` still holds the run and, for another machine's, only once its lease has run out, and appends `test-run-started` with `restart` and, for a takeover, `takenFrom`; so two sessions or two machines never both restart a run, and the one whose take fails stops the runner it started. The new run starts from the top and appends to the same log. A runner that loses its claim while it runs, to a takeover while its machine slept, stops its command and records nothing. `runs` shows each held run's machine, `(this machine)` beside its own, and a run elsewhere is `running` while its lease is fresh and `stopped` once it has run out; `run-log` says the same on stderr. The board service itself never starts or restarts a run: it refuses `claimRelease` with `startRun` and `restartVanishedRuns` from a client. A host whose own setting points at itself runs its releases like any client. On a board on this machine nothing of this applies: the claim starts the run here and a vanished run is judged by its pid, as above.

Every release and run is in the trail:

| Event | Carries |
|---|---|
| `release-started` | `release` (its id), `tag`, `tagObject`, `commit`, `gitDir`, `cards`, and `run`, the run it waits on: its own id, or a recorded green run's; absent when nothing could move |
| `test-run-started` | `run`, `commit`, `pid`, `log`, and `restart` when it is a restart; for a held run, `machine` and `machineName`, and `takenFrom` on a takeover |
| `test-run` | `run`, `commit`, `result` (`passed` or `failed`, with `exit`; or `not started`, with `reason`); for a held run, `machine` and `machineName` |
| `release-finished` | `release`, `tag`, `commit`, `result` (`passed`, `failed`, `not started`, with `reason`, or `nothing to move`), `released`, `blocked`, `returned` and `stayed`, each card that stayed with why |

### Comments

A card's `comments` field is a list of `{ time, by, text }`, oldest first (`src/comments.ts`). The test gate adds one when a run fails, the web UI adds the human's, by `human`, and the MCP tools add an agent's, by `agent`.

## The hook events

`src/hook-moves.ts` holds what each hook does; `src/hooks/` holds one entry point per event, each reading Claude Code's hook JSON on stdin. Each is registered in the plugin's `hooks.json` as `boards hook <event>`, SessionStart through `hooks/boards-session-start.sh`, which fetches the binary first; none blocks anything but the Stop hook's one send-back and SubagentStop's request to re-emit a malformed handoff, which exits 2 (For hooks below, and `src/hooks/subagent-stop.ts`), and none prints anything but SessionStart's and the post-push hook's context, the PreToolUse hook's warning on a builder spawned on a Draft card, that send-back and the reasons the re-emit request carries. `test/hooks.test.ts`, `test/gates.test.ts` and `test/releases.test.ts` drive each row through its entry point and check the column.

| Event | Entry point | Card in | Card goes to |
|---|---|---|---|
| SessionStart, startup, clear or resume | `session-start.ts` | any | stays; the checkout's focus is cleared |
| SessionStart, compact | `session-start.ts` | any | stays; the focus is kept |
| SessionStart but compact | `session-start.ts` | Blocked by Human, every action ticked, its latest move there an added action's | the column it was blocked from, or Backlog; a refused return logs `move-skipped`, once while it stays refused, and the card stays |
| SessionStart but compact | `session-start.ts` | Blocked by Human, dragged there in the web UI, or with no actions or one open | stays |
| PreToolUse on Agent, with a `Board-Item:` line naming a card on the board | `pre-agent.ts` | any | the spawning checkout is focused on that card, then the rows below apply to it |
| PreToolUse on Agent, the card its `Board-Item:` line names, else the checkout's focus | `pre-agent.ts` | Done or Released | stays; the spawn binds to no card, and a `move-skipped` line says why |
| the same | `pre-agent.ts` | any, with an unticked Action for Human | stays; a `move-skipped` line says why |
| the same | `pre-agent.ts` | Backlog or Next | In Progress |
| the same | `pre-agent.ts` | Blocked by Human, every action ticked | the column it was blocked from, then In Progress if that is Backlog or Next |
| the same | `pre-agent.ts` | Draft, In Progress or Blocked | stays; a `move-skipped` line says why |
| the same, spawning a coder or scripter | `pre-agent.ts` | Draft | stays, with no Action for Human added; the hook returns `additionalContext` to the lead saying the card is in Draft and needs `card_to_backlog` if the human ordered it, else the spawn should stop. Any other agent type gets no warning, and SubagentStart prints nothing for it |
| SubagentStart of a new agent | `subagent-start.ts` | any | stays; the start is noted with the checkout's focus, the binding a workflow lane falls back to |
| SubagentStart of a resumed agent | `subagent-start.ts` | the card it is bound to | as the PreToolUse rows above, since a resume starts work on its card again |
| SubagentStop, with `Blocker:` lines under Decisions needed | `subagent-stop.ts` | any but Draft or Released | Blocked by Human, with an unticked action per Blocker line, all added before the one move |
| SubagentStop, with `Blocker:` lines under Decisions needed | `subagent-stop.ts` | Draft or Released | stays, with an unticked action per Blocker line |
| SubagentStop, with no `Blocker:` line, of any agent but a coder or scripter | `subagent-stop.ts` | any | stays; a `Propose item:` line never moves a card |
| SubagentStop of a coder or scripter, after any `Blocker:` lines | `subagent-stop.ts` | Backlog, Next or In Progress, every checklist item ticked | Done |
| SubagentStop of a coder or scripter | `subagent-stop.ts` | Backlog, Next or In Progress with an item unticked, or any other column but Done | stays; a `move-skipped` line names the unticked items or the column |
| TaskCompleted, the subject carrying `[board:<id>]` | `task-completed.ts` | Backlog, Next or In Progress, every checklist item ticked | Done |
| TaskCompleted, the subject carrying `[board:<id>]` | `task-completed.ts` | Backlog, Next or In Progress with an item unticked, or any other column but Done | stays; a `move-skipped` line names the unticked items or the column |
| PostToolUse on Bash running `git push` that names a new release tag now on origin, or SessionStart but compact finding one | `post-push.ts`, `session-start.ts` | Done, a green run recorded for the tagged commit | Released at once |
| the same, with no green run recorded | `post-push.ts`, `session-start.ts` | Done | stays until the background run finishes |
| the release's background run passes | `test-runner.ts` | Done | Released |
| the release's background run passes | `test-runner.ts` | Blocked | the column it was blocked from, then Released if that is Done |
| the release's background run fails | `test-runner.ts` | Done | Blocked, with the run's output as a comment |
| any of the release rows above | | any other column, or not on the board | stays, and the release's result says so |
| SessionStart but compact, a release's run gone without a result | `session-start.ts` | any | stays; the run starts again |

## CLI

Run the compiled binary as `boards <command>` from inside the repo (The binary below), or from source as `bun '<this directory>/src/cli.ts' <command>`, with this package's absolute path in single quotes. The no-board message names whichever of the two is running, by its quoted absolute path, so it pastes even from a path with a space.

| Command | What it does |
|---|---|
| `init` | creates this repo's board; asks for its id prefix |
| `where` | prints the repo's key and, when it has a board, its prefix and directory |
| `new <title> [--parent <ID>]` | files a card or a sub-issue and prints its id |
| `list [--ready]` | prints every card's id and title; with `--ready`, only the cards whose dependencies are all in Done or Released |
| `show <ID>` | prints a card: its column, parent, dependencies, its acceptance criteria and Definition of Done with the board's defaults, and its Actions for Human, each numbered from 0 |
| `move <ID> <column>` | moves a card; the CLI moves a card only from Draft to Backlog and says why it refuses anything else |
| `next` | prints the card to take: the top of Next, else the first card in Backlog |
| `delete <ID>` | deletes a card and logs the deletion |
| `history <ID>` | prints the card's column moves, oldest first: time, from and to, source, actor, and any gate bypassed |
| `add <list> <ID> <text>` | adds an item to `criteria`, `dod` or `actions`; an action moves the card to Blocked by Human |
| `tick <list> <ID> <n>` | ticks item n of `criteria`, `dod` or `actions`, counted from 0 |
| `untick <list> <ID> <n>` | unticks item n of `criteria` or `dod`, counted from 0 |
| `edit <list> <ID> <n> <text>` | changes the text of the card's own item n of `criteria` or `dod`, counted from 0 |
| `remove <list> <ID> <n>` | removes the card's own item n of `criteria` or `dod`, counted from 0 |
| `depend <ID> <on>` | records that the card depends on card `<on>` |
| `undepend <ID> <on>` | drops that dependency |
| `runs` | prints each release test run: its id, tag, commit, state (`running`, `passed`, `failed`, `not started` or `stopped`) and log, and for a run on a board on a boards host the machine it runs on |
| `run-log <run>` | prints a test run's log, while it runs or after; for a held run, its machine and state on stderr |
| `spec list`, `spec read <issue>`, `spec write <issue>` | lists the board's specs, prints one, or writes one whole from stdin, through the store |
| `article list`, `article read <name>`, `article write <name>`, `article append <name> <line>` | the same for run articles and progress logs; `append` adds one line stamped with the UTC time |
| `web` | starts the board's web UI on this machine, or reuses the one running, and prints its address, for a board on a boards host too |
| `mcp` | serves the MCP tools over stdio, for Claude Code |
| `serve [--port <port>] [--listen <address>]` | serves every board on this machine over HTTP behind the host's token (The board service below) |
| `host setup [--port <port>]` | on macOS, makes this machine the board host: the token, and a launchd agent that runs `serve` from login (The board service below) |
| `remote set <url>` | makes every board this machine reaches the boards host's; reads the token from a hidden prompt, or stdin, never the command line (A client below) |
| `remote status` | prints the boards host, whether it answers and takes the token, and the age of the newest last copy kept here |
| `remote clear` | removes the setting, so the machine's boards are its own again |

`COMMANDS` in `src/cli.ts` also lists four the usage leaves out. `fleet <tool> ...` runs the fleet's tools (The fleet's tools below), and `hook <event>` runs one of the board's hooks (The hook events below). `test-runner <board directory> <release>` (or `--held <PREFIX> <release> <git dir>`, for a board on a boards host) and `web-server <board directory> <holder pid>` (or `--board=<PREFIX>`) are the board's own background processes, which it starts as this program again (`selfCommand` in `src/self.ts`): the compiled binary with the subcommand, or from source Bun on `cli.ts` with it, so both work from the binary, where no `.ts` file exists on disk. From source the child runs from this directory with `.env` loading off and is handed the caller's directory in `BOARDS_CALLER_CWD`, so a `bunfig.toml` or `.env` in the repository a hook runs in is never loaded; the binary is compiled with both autoloads off.

## MCP tools

Agents use the MCP tools for every card operation a session needs. `boards mcp` serves them over stdio with the MCP SDK, against the board of the checkout the server starts in. They are `MCP_TOOLS` in `src/mcp.ts`, each a thin call into the functions above:

| Tool | Calls |
|---|---|
| `card_file` `{title, parent?, body?}` | `createCard`, into Draft |
| `card_read` `{id}` | `readCard`, `checklist`, `actionsOf`, `commentsOf`, `dependenciesOf` |
| `card_list` `{column?, parent?, ready?}` | `listCards`, filtered by column and parent; `ready` lists only `dependenciesDone` |
| `card_next` `{}` | `takeNext` |
| `card_edit` `{id, title?, body?}` | `editCard` |
| `card_to_backlog` `{id}` | `moveCard`, source `mcp`, to Backlog |
| `card_add` `{id, list, text}` | `addItem`, or `addAction` for `actions`, which moves the card to Blocked by Human |
| `card_tick` `{id, list, n}` | `tickItem` or `tickAction`, `n` counted from 0 |
| `card_untick` `{id, list, n}` | `untickItem`, criteria and Definition of Done only |
| `card_edit_item` `{id, list, n, text}` | `editItem` |
| `card_remove_item` `{id, list, n}` | `removeItem` |
| `card_comment` `{id, text}` | `addComment`, by `agent` |
| `card_depend`, `card_undepend` `{id, on}` | `addDependency`, `removeDependency` |
| `card_focus` `{id?}` | `setFocus` on the checkout `focusBase` names, or `clearFocus` with no id |
| `spec_list` `{}`, `spec_read` `{issue}`, `spec_write` `{issue, text}` | `listDocs`, `readDoc` and `writeDoc` on `specs`, the file being `<issue>.md` (`src/papers.ts`) |
| `run_article_list` `{}`, `run_article_read` `{name}`, `run_article_write` `{name, text}` | the same on `runs`, by file name |
| `run_article_append` `{name, line}` | `appendDoc` on `runs`: one line, stamped with the UTC time, for a progress log |
| `board_web` `{}` | `startWebUI`, held open by the Claude Code process that started the server |

The spec and run article tools are how agents read and write those files: they work the same on a board on this machine and on a boards host's, a write reaching the host and a read while it is down answering from the last copy with its age, and a name is one file name, so no tool reaches outside the board's `specs/` or `runs/`. The server's instructions, and session start, tell the session to use them and never to edit the files; for a board on a host they name the host rather than a path, from the machine's setting alone, so the server never waits on the network to start.

A tool reads each argument it names and passes nothing else on, so a caller's extra fields never reach `createCard` or any other write. Every move a tool makes has source `mcp`, so the column rules allow only a move out of Draft into Backlog, and adding an Action for Human; filling Next stays the web UI's. A refused call answers as a tool error with the board's reason.

## The binary

`bun scripts/build.ts [<out dir>] [<platform>... | all]` builds the board into one file per platform, `<out dir>/boards-<platform>` (default `bin/`, kept out of git, and this machine's platform), for darwin-arm64, linux-x64 and linux-arm64 (Intel macOS is not supported), any of them cross-compiled from any machine. It installs this package's and `web/`'s locked packages, with install scripts off and only where `node_modules` does not already match `bun.lock` (`scripts/installed.ts`), so a build with both installed uses no network, then builds the page into `web/dist`, then compiles `src/main.ts`, the binary's entry point, with every file of `web/dist` embedded, so an install serves the page with nothing beside it. `src/main.ts` hands the embedded page to `usePage` in `src/web.ts` and runs the CLI; from source the CLI starts at `cli.ts` and the page is read from `web/dist`.

`.github/workflows/boards-binaries.yml` builds all three on a pull request that touches this package, as a check, and on every pushed `vX.Y.Z` tag, where it attaches them to that release gzipped, as `boards-<platform>.gz`, beside `boards-SHA256SUMS`. Between the build and the release a macOS job signs the darwin build, as below, and the release gzips and checksums what it signed. The suite builds only this machine's binary.

### Signing the darwin binary

The macOS job signs `boards-darwin-arm64` with the Developer ID Application certificate, under the hardened runtime with a secure timestamp and the entitlements in `scripts/entitlements.plist`, checks it with `codesign --verify --strict`, runs it, and on a pushed tag or a manual run notarises it with `notarytool`. A bare binary cannot be stapled, so Gatekeeper checks the notarisation online the first time a quarantined copy runs. It reads five repository secrets:

| Secret | Holds |
|---|---|
| `MACOS_SIGN_P12` | the Developer ID Application certificate and its private key, exported as a `.p12`, base64 |
| `MACOS_SIGN_P12_PASSWORD` | the password the `.p12` was exported with |
| `APPLE_NOTARY_KEY` | an App Store Connect API key, the `AuthKey_<id>.p8` file, base64 |
| `APPLE_NOTARY_KEY_ID` | that key's id, the ten characters in its file name |
| `APPLE_NOTARY_ISSUER_ID` | the issuer id shown above the key list, a UUID |

The certificate is made by the developer account's holder under Certificates, Identifiers & Profiles on developer.apple.com, as a Developer ID Application certificate. Once it is in the login keychain, export it with its private key from Keychain Access (My Certificates, the certificate, Export) as a `.p12` with a password. The API key is made in App Store Connect under Users and Access, Integrations, App Store Connect API, Team Keys, with the Developer role; its `.p8` downloads once only, and the page shows its key id and the issuer id. Then, from a checkout of the repo:

```sh
base64 -i cert.p12 | gh secret set MACOS_SIGN_P12
gh secret set MACOS_SIGN_P12_PASSWORD          # prompts for the value
base64 -i AuthKey_ABC123DEFG.p8 | gh secret set APPLE_NOTARY_KEY
gh secret set APPLE_NOTARY_KEY_ID --body ABC123DEFG
gh secret set APPLE_NOTARY_ISSUER_ID --body <issuer id>
```

Delete the `.p12` and `.p8` once they are set. Only a pushed `vX.Y.Z` tag, the one run that releases, fails when a secret is missing, naming the ones it lacks; a manual run on a tag ref releases nothing and is treated like any other manual run. A pull request, a fork's included, or a manual run without the certificate's two skips signing, says so in its log and passes the binaries on unsigned; one with the certificate but not the API key signs and skips notarisation. The certificate goes into a keychain of the job's own under `$RUNNER_TEMP`, with a random password, which is deleted as soon as the darwin binary is signed and verified, before the signed binary runs or anything is notarised; a last step that runs even on failure deletes it and both key files again.

## The fleet's tools

`boards fleet <tool> ...` runs the fleet's own rules and helper scripts, which were bash and Python under the plugin's `hooks/` and `scripts/`. They sit in `src/fleet/`, apart from the board's code, and `src/main.ts` dispatches `fleet` before it loads anything of the board, so a hook's call needs none of the board's packages.

| Tool | Source | Was |
|---|---|---|
| `config root`, `read`, `trunk`, `parse`, `roster`, `normalise`, `agent-disabled` | `config.ts` | `hooks/lib/fleet-config.sh` and `.py` |
| `trunk [dir]` | `config.ts` | `scripts/fleet-trunk.sh` |
| `challenge-gate run`, `check`, `close`, `lint` | `challenge-gate.ts` | `scripts/challenge-gate.py` |
| `agents ...` | `agents.ts` | `scripts/fleet-agents.sh` |
| `prune-worktrees [--dry-run]` | `prune-worktrees.ts` | `scripts/prune-worktrees.sh` |
| `exclude status`, `write`, `migrate` | `exclude.ts` | `scripts/fleet-exclude.py` |
| `editor-leftovers status`, `remove` | `editor-leftovers.ts` | `scripts/editor-leftovers.py` |
| `disabled-agents`, `disabled-agents --check [dir]` | `disabled-agents.ts` | `hooks/enforce-disabled-agents.sh` |
| `fast-forward` | `fast-forward.ts` | `hooks/main-fast-forward.sh` |
| `status-lines [dir]` | `status-lines.ts` | no old file: prints as one line of JSON what the two lines under the prompt need from the board (whether it exists, the card `takeNext` would hand out, how many cards wait in Blocked by Human, the checkout's focus and the web UI's address), which `hooks/boards-status.ts` reads |

Each old file (all but `status-lines`, which had none) is now a shim that passes its arguments here, so every hook that sources it, every command that runs it and every contract test under `claude/evals/lib/` reaches the same code unchanged. The sourced ones keep their bash functions and variables and eval the `NAME='value'` lines the tool prints. `/init`, `/kickoff` and the lead's `references/checkouts.md` call the tools directly; `/coder-fleet:agents`, `/coder-fleet:prune-worktrees` and `lead.md` step 3 still name the scripts, which their contracts pin.

Every shim reaches the binary through the plugin's launcher, `claude/coder-fleet/scripts/boards.sh`, which in a checkout of the coder-fleet repo runs this package's `bin/boards-<platform>` when it is built, else the release build the session-start fetch put in place, and exits 127 otherwise; in a checkout its one line says to run `bun run build` here. It never runs Bun on `src/`, even in a checkout with Bun on PATH (CF-18), so a shim run by hand in a checkout, or a contract under `claude/evals/lib/`, needs that build first, and `check-all.sh` makes it afresh before its other sections. An install has no package beside the plugin, so it runs only the release build. It finds that build in `${CLAUDE_PLUGIN_DATA}`, which Claude Code sets for hooks and the MCP server; run from the human's own terminal, where nothing sets it, it works the data directory out from its own install path, `plugins/cache/<marketplace>/coder-fleet/<version>/` mapping to `plugins/data/coder-fleet-<marketplace>/`, so `boards.sh init` and `boards.sh web` run the downloaded build there too. A hook runs with its cwd in whatever repository the human opened, so the binary is compiled with both autoloads off: a `bunfig.toml` or `.env` there is never loaded. `boards.sh` also sets `CODER_FLEET_PLUGIN_ROOT`, from which the tools find the plugin's agents, rule templates and hook files.

When the binary will not run, every shim gives its refusing answer: no main checkout, a config that honours nothing, the phase harden, push base-only, release off and no trunk; the test gate failed and the card unread; and every script exits 127 having changed nothing. Of the hooks, the disabled-agents hook refuses the spawn, and the session-start fast-forward lets the session go on and says why on stderr. A hook that must fail closed prints the word allow or its JSON, never nothing, so its shim refuses on anything else. A yes-or-no answer is printed as a word with exit 0, so a crash is never read as the permissive one.

`fleet config read` still parses the file as its own process, `python3 -I hooks/lib/fleet-config.py`, now a shim back onto `config parse`, so a python3 that is missing or cannot run reads as it did, which `disabled-agents-contract.sh` pins. `config parse` gives the same answers as `review-round.js`'s own copy of the reading (`asciiJson`, `phaseOf`, `fleetConfigFrom`), which `claude/evals/lib/workflow-logic.mjs` checks fixture by fixture.

## The web UI

`web` in the CLI calls `startWebUI(cwd, holder)` in `src/web.ts`, and the `board_web` MCP tool calls the same function. It serves the board on `127.0.0.1` only, on a free port, and prints `http://127.0.0.1:<port>/`, unless the board's `config.yml` says otherwise (below). A board has one server: a second session's request finds it through its state file, `<state directory>/web/<PREFIX>.json` (Focus binding names the state directory), and gets the same address. The file names the server's pid, its port, the address it listens on, the port `config.yml` asked for and its holders, each the pid of a process that lives as long as the session that asked: the CLI gives the Claude Code process it runs under (`CLAUDE_PID`), else the shell it was typed in, and the MCP tool gives the Claude Code process that started the MCP server. Once a second the server drops each holder whose process has ended, and it stops, removing the file, when none is left. It stops too when its state directory has gone, holders or not, since nothing can find it there again, and when another server has taken over its state file. The hidden `web-server` subcommand (`src/web-server.ts`) is that process, started detached as this program again.

The server trusts the local machine and nothing more: it answers only a request whose `Host` names its own loopback address and port, so a page that rebinds a domain name to it is refused, and it takes a write only as JSON from its own origin, so another site's page cannot post a form to it.

Two keys in the board's `config.yml`, set by hand like the test command, say where it listens:

```yaml
listen: 0.0.0.0
port: 4577
```

`listen:` is `127.0.0.1`, the default, or `0.0.0.0`, every IPv4 address of this machine; `port:` is a port from 1 to 65535, and left out the server takes a free one each time it starts. Any other value is refused with a message naming its key, and with neither set the server is as above. On `0.0.0.0` anyone on the network can read and change the board, by the human's choice (`docs/limits.md`), and `web` and `board_web` print the network addresses, one for each of this machine's IPv4 addresses that is not its loopback, after the loopback one. The rebinding guard stays on both: the `Host` must be an IPv4 literal in its plain dotted form, a bracketed IPv6 literal with no zone, or `localhost`, on the server's own port, so a domain name, a trailing dot, a capitalised `localhost` and a missing or other port are refused with 403. On port 80 alone the port may be left out of both `Host` and `Origin`, as browsers and curl do for the default port. On `0.0.0.0` a write's `Origin` must be exactly `http://` and the request's own `Host`, and one without an `Origin` is refused; a browser sets `Origin` itself, so another site's page still cannot post to it. `src/web.ts` (`hostAllowed`, `originAllowed`) holds both rules.

`listen:` and `port:` are read at each `web` and `board_web`. When the running server's address or asked-for port no longer matches them, the start retires it by removing its state file, which it stops on seeing within a second, waits until its port is free, and starts a new one held by the old one's sessions as well, and the message names the old address. A fixed port already in use fails with a message naming the port; on `0.0.0.0` that includes a port another program holds on `127.0.0.1` alone, which macOS would otherwise let the new server share while the other program answers the loopback address. With a fixed port shared by every session, the new server needs the old one's port, so a restart waits for the old server to notice its state file has gone, once a second, and free the port. A server that has not stopped within five seconds of being retired is reported with its pid rather than signalled, since a pid in a state file may by then be another process's.

On a machine with the boards host setting (A client, under The board service), `web` and `board_web` start the server on this machine all the same, always on its loopback address, `127.0.0.1`, whatever `listen:` the host's `config.yml` sets (its `port:` still counts), since the server writes with the host's token and a laptop may be on any network; the server opens the host's board by its prefix (`web-server --board=<PREFIX>`), so every call its API makes goes through this machine's store and the token stays in that one process: no answer, page, address or state file carries it, and the state file, and so `fleet status-lines`'s `web`, are this machine's. While the host can't be reached, every read answers from the last copy, `/api/board` and each `/api/columns/<column>` carry `notice`, the last copy's notice with its age, which the page shows as a banner, and every write answers 503 with the reason the CLI gives.

Its API is a thin layer over the board's own functions, and every move it makes has source `web`: that is what lets the human fill and order Next and override the gates, which the MCP tools and the CLI are refused.

| Request | Calls |
|---|---|
| `GET /api/board` | the board's name, prefix and columns, and `load`, the order the page loads the columns' cards in (`LOAD_ORDER`); no card, so it answers at once |
| `GET /api/columns/<column>` | one column's cards: `listCards` once, `nextQueue` (Next in the human's order), `checklist` with the defaults read once, `openActions`, `dependenciesDone` |
| `GET /api/cards/<ID>` | `readCard`, `checklist`, `actionsOf`, `commentsOf`, `cardHistory`, `testRuns` (the runs whose release named the card), `moveTargets` |
| `POST /api/cards` `{title}` | `createCard`, into Draft |
| `POST /api/cards/<ID>/edit` `{title?, body?}` | `editCard` |
| `POST /api/cards/<ID>/move` `{to, index?}` | `moveCard`, then `orderNext` when it lands at a place in Next |
| `POST /api/cards/<ID>/order` `{index}` | `orderNext`, for a card already in Next |
| `POST /api/cards/<ID>/add` `{list, text}` | `addItem`, or `addAction` for `actions`, which moves the card to Blocked by Human |
| `POST /api/cards/<ID>/tick` `{list, n}` | `tickItem` or `tickAction`, `n` counted from 0 |
| `POST /api/cards/<ID>/untick` `{list, n}` | `untickItem`, criteria and Definition of Done only |
| `POST /api/cards/<ID>/edititem` `{list, n, text}` | `editItem`, the card's own criteria and Definition of Done items only |
| `POST /api/cards/<ID>/remove` `{list, n}` | `removeItem`, the card's own criteria and Definition of Done items only |
| `POST /api/cards/<ID>/delete` `{}` | `deleteCard`, source `web`, so the event log keeps a `card-deleted` line |
| `POST /api/cards/<ID>/comment` `{text}` | `addComment`, by `human` |
| `GET /api/runs/<run>/log` | the run's log, `logPath` |

A refused move answers 409 with the column rules' reason. `moveTargets(board, id, source)` in `src/moves.ts` asks the same check `moveCard` makes of every column and moves nothing, so a dragged card's open and locked lanes, and the gate a drop would bypass, are the board's own rules.

The page is a separate package, `web/`, set up as the human's Fathom client is: Vue 3, Vite, shadcn-vue on reka-ui, Tailwind 4 and `@lucide/vue`, each pinned. Its look is the human's Ledger design: the laptop board (below 1100 pixels wide), the desktop board with its navigation rail, the ultrawide board (2000 and wider) with every column and the open card beside it, the card detail, dark mode following the system's setting, and the empty, dragging and loading states. The design's six columns become the board's eight, in the board's order. At every width a column can show as the narrow rail the design draws for Done: Draft, Done and Released start as rails, and so does any column with no card. Clicking a rail expands it, and an expanded column's header collapses it. The human's choice for a column wins over both defaults, so a column he expands stays expanded while empty, and it is kept in the page's `localStorage` (`web/src/folds.ts`), never on the board. Unless `config.yml` fixes its port, the server takes a free one each time it starts, so the choices last as long as its address does. A dragged card drops on a rail under the same column rules as on a lane. What the design draws and the board has no data for (milestones, documents, decisions, a card's type, priority and agent) is left out. A card's detail shows its move history from the trail beside its comments and test runs, and there is no board-wide feed. A ticked criterion or Definition of Done item unticks from its box, and a click on a card's own item edits its text in place. A card's detail deletes the card after a confirm step. The page shows its header and all eight columns at once, each marked as loading, then loads the cards one column at a time, most important first: In Progress, Next, Blocked by Human, Blocked, Backlog, Draft, Done, Released. Each column shows its cards as soon as they come, and one that fails to load says so in its lane while the rest still load. Each column's load reads the board's store twice, its cards and `config.yml`, whatever the number of cards, so a board on a boards host shows In Progress in well under a second. The page loads the board again every 5 seconds, so a hook's moves show; a load never starts while another runs, and a column keeps the cards it showed until its next load answers. The browser tab is titled `<prefix> - <repository name> - boards`, the repository name being the last part of the board's key (`web/src/App.vue`), and the page carries a favicon of three white columns of different heights on a blue square (`web/public/favicon.svg`).

The built page, `web/dist`, is kept out of git like `web/node_modules`, and the compiled binary carries its own copy (The binary above). From source, build it with `bun install --frozen-lockfile && bun run build` in `web/`; until then the server answers the page with those steps, and `web` says so. vue-tsc runs under Node, since it cannot hook TypeScript under Bun.

To edit the page with hot reload, run `bun run dev` in `web/`. It seeds a throwaway sandbox board, `DEV`, in a private directory under `~/.cache` (`$XDG_CACHE_HOME`), serves it from source on `127.0.0.1:4577` and starts Vite on `127.0.0.1:5173`, which proxies `/api` to it; `--reseed` starts the sandbox fresh. It never touches the real boards, since a web write can override a gate and reorder Next. `scripts/web-dev.ts` says the rest.

Without a board, every card command fails with a message telling an agent to ask the human to create one, while `mcp` still serves and each tool call answers with that message, and `hook` and `fleet` need no board; `where` prints the repo's key first.

## The board service

`boards serve` (`src/service.ts`) serves every board under this machine's boards root, and every operation of the storage interface, over HTTP, so sessions on other machines can use the boards of one host. It is its own process, apart from the web UI's server, and it reaches the boards only through `LocalBoards`, so every client's write is made on the host under the same locks and numbering as a local one. It listens on `0.0.0.0`, every IPv4 address, LAN and tailnet alike, on port 4580 unless `--port` says otherwise; `--listen` takes one IPv4 address instead.

### The protocol

Version 1, in `src/service-protocol.ts`, which holds what a client needs too. One route per operation, every one a POST:

| Route | Runs |
|---|---|
| `POST /v1/store/<op>` | a `BoardsStore` operation on the host's root: `location`, `listBoards`, `createBoard` |
| `POST /v1/boards/<PREFIX>/<op>` | a `BoardStore` operation on that board: every one in `BOARD_OPERATIONS`, `location` included |

`board(config)` is not served: a client's handle on a board is its prefix in the route, and the host reads the board's config afresh from its own disk for every request, so a client never supplies one. The body is JSON, `{"args": [...]}`, the operation's arguments in the interface's order, each checked against `BOARD_OPERATIONS` or `STORE_OPERATIONS` before the store is called (400 when one is malformed). The answer is `{"result": ...}`, null for a void operation, or `{"error": {"name", "message"}}`. The error's name is `MoveRefused` or `StateDirRefused` for those two errors, matched by class since the binary's minifier renames classes, and `Error` for anything else, so a client rebuilds each with `rebuildError`; a missing card keeps its message, `No card <id> on this board`. Statuses are 401 without the token, 404 for a route, operation or board that is not there, 405 for a method other than POST, 400 for a malformed request, 409 for `MoveRefused`, 422 for any other error the store raised and 500 for a failure of the service itself. Bytes travel as `{"base64": "..."}`, only where the interface has them: the data of `appendRunLog`, `writeDoc` and `appendDoc`, which may also be a plain string, and the result of `readDoc`. A body may be up to 64 MiB.

The release operations are served for a client's held runs (On a board on a boards host, under The gates): `claimRelease` with `runOn` or a `finish`, `finishRelease`, `holdRun`, `recordRun` and `runLeases`. The service never starts or judges a run on the host for a client, so it refuses `claimRelease` with `startRun` and `restartVanishedRuns` with 422.

### The token

Every request carries `Authorization: Bearer <token>`. One without exactly that, a missing header, another scheme, a wrong token or one of another length, is refused with 401 before its route, its method or its body is looked at, so it reads and changes nothing. The comparison is of two HMACs under a key made at each start, with `timingSafeEqual`, so it takes the same time whatever was sent. The service logs one line per request, its time, method, path, status and duration, and its start; never a header, a query string or a body, so neither the token nor the `Authorization` header reaches its log, an answer, an event or a card.

The token is 32 bytes from the CSPRNG, base64url, in `$XDG_CONFIG_HOME/boards-host/token`, else `~/.config/boards-host/token`: beside the boards root, outside every board's directory and so outside anything the service serves. The file is 0600 in a 0700 directory, and one that is a symlink, another user's or open to group or others is refused, by the service and the setup alike. `serve` reads it there, never from its command line or environment, and will not start without one. The setup makes it once and reuses it after. There is no rotation: delete the file and run the setup again, which makes a new one and restarts the service, then copy the new token to every client.

### Setting a host up

`/coder-fleet:board-host`, the plugin command, runs `boards.sh host setup` once on the host (`src/host.ts`). On a machine that is not macOS it refuses and sets nothing up. On macOS it makes or reuses the token, writes the launcher and the launchd user agent, loads the agent with `launchctl bootout`, `enable` and `bootstrap` in the user's `gui/<uid>` domain, so a rerun replaces the old agent, and prints the host's addresses, each marked LAN or tailnet (100.64.0.0/10), the token file's path, a line telling the human to run `cat <path>` in his own terminal to copy the token, and how each client machine takes the address and token: `boards remote set <address>`, run there in the human's own terminal (A client below). The setup never prints the token, on success or in any error: it runs inside a Claude session, and the token never enters one. The plugin command tells the session never to read the token file.

| File | What it is |
|---|---|
| `~/Library/LaunchAgents/ai.rzem.coder-fleet.boards-serve.plist` | the agent: RunAtLoad and KeepAlive, its output to the log, and only `PATH`, `XDG_CONFIG_HOME` and `XDG_STATE_HOME` from the setup's environment |
| `<state directory>/host/boards-serve.sh` | the launcher the agent runs |
| `<state directory>/host/serve.log` | the service's log |

The state directory is the one Focus binding names. The agent never names a versioned path: a release binary is `<plugin data>/bin/boards-<version>` and a plugin update removes the old versions (`hooks/boards-binary.sh`), and the plugin cache's path is versioned too. So the launcher picks the newest `boards-<version>` in the data directory at each start and runs `serve` on it; when there is none, between a pruning and a fetch, it exits 1 and launchd starts it again shortly. A service already running keeps the binary it started on until it restarts. A setup run from a binary not named by version, a build in a checkout, makes a launcher that runs that one file, and says so. The setup refuses to run from source, which has no binary to start.

### A client

One setting per machine names the boards host, for every board on it; there is no per-board choice. The human runs `boards remote set <url>` in his own terminal, never in a Claude session. The address is `http://` or `https://`, a host and a port (4580 when none is given), and nothing else: a user, a password, a path, a query or a fragment is refused, so the token can never ride in it. The token is read from a hidden prompt, nothing echoed, or from stdin when stdin is not a terminal, and never from the command line or the environment; `set` with a second word refuses. Before keeping anything, `set` asks the host for its boards with the token, and keeps nothing when the host refuses the token or can't be reached. It then writes `$XDG_CONFIG_HOME/boards-remote/token` (else `~/.config/boards-remote/`) and then `url` beside it, each 0600 in a 0700 directory (`src/remote-setting.ts`), beside the boards root and outside every board's directory. The setting is there while `url` is. A directory or file that is a symlink, another user's or open to group or others is refused with the same checks the host's token gets (`src/private-files.ts`), and so is the whole setting with it, a `token` missing beside `url` and a `boards-remote` that is a file included: a machine whose setting is refused reaches no board at all rather than falling back to its own, and its status lines say the setting is refused and why (`remote: {refused: true, reason}` from `fleet status-lines`). `remote status` says the host, whether it answers and takes the token, and how old the newest last copy is; `remote clear` removes the setting. No output of any of them carries the token.

While the setting is there, `boardsStore` returns `RemoteBoards` (`src/storage-remote.ts`), so the MCP tools, the CLI, the hooks, the card gate and `fleet status-lines` all reach the host's boards with no change of their own, and a checkout's key resolves against the host's boards. The service itself always serves the local store (`localBoardsStore`), so a host whose own setting points at itself still serves its disk. A board on a host has no `paths` on its `Board`, and `MoveRefused` and `StateDirRefused` come back as their own classes, so the gates and hooks behave as they do locally. Focus, agent bindings, the no-board markers and the web UI's state stay per machine, in the state directory.

The storage interface is synchronous, so each call is one HTTP request made by a worker thread, run from source text inside `src/storage-remote.ts` so the binary needs no file for it, while the calling thread waits on a `SharedArrayBuffer` with `Atomics.wait` and takes the answer with `receiveMessageOnPort`. A request carries the token in its `Authorization: Bearer` header only, never in its URL. Each request opens its own connection. The first request a process makes, and every write, connects first and alone, in up to 2 seconds, so a request that could not connect is known to have sent nothing; the request then has 8 seconds in all to be answered. `BOARDS_REMOTE_CONNECT_TIMEOUT_MS` sets the 2, and `BOARDS_REMOTE_TIMEOUT_MS` the 6 the answer gets beyond it. A refused connection is tried twice more. A redirect is a failure and is never followed, so the token goes to no other origin. A caller gives up on a worker that never answers at all after the longest a request can rightly take, and never past 15 seconds whatever the timeouts are set to (`backstopMs`), inside the 20 seconds of the shortest hook limit. A board prefix the host names is checked against the board's own pattern before it goes into a URL or a cache path. Once the host has failed to answer, the process treats it as unreachable for 15 seconds without asking again, so a hook that makes many calls waits once, at most about 10 seconds, inside every hook's timeout.

Every read the host answers is kept, with its time, as the last copy, under `remote-cache/<host>/<prefix>/` in the state directory, 0600 in 0700 directories. While the host can't be reached, a read is answered from it (a card's read from the newer of its own copy and the last list of cards), and the CLI says so on stderr, the MCP tools at the end of their text, session start in the session's context, and `fleet status-lines` in its `remote` field, each with the copy's age. A read with no last copy fails, naming the host and the address. Every write is refused with `RemoteUnreachable`, naming the host and the address tried, and nothing is written anywhere on the machine. A write whose connection failed after it was sent is `RemoteWriteUnknown`: the host may have made it, so it is never tried again and the message says so. The cache is never written back and never opened as a board, and no board directory is made under `~/.config/boards` while the setting is there.

Everything else works the same on a board on a host. A release's test run runs on the machine that claims it (On a board on a boards host, under The gates). `boards web` and `board_web` serve the host's board from this machine (The web UI). Specs and run articles are read and written through the MCP tools and the `spec` and `article` commands, which reach the host, and session start names the host and those tools.

### Limits

Plain HTTP: the LAN carries the token in clear (`docs/limits.md`). The store's operations are synchronous, so the service answers one request at a time, and a lock a local hook holds keeps every client waiting for up to the lock's 5 seconds. macOS keeps at most 128 connections waiting to be accepted (`kern.ipc.somaxconn`), so a burst of more than that at once has the rest reset by the system before the service sees them; a client should open few connections at a time, and cannot tell whether a write on a reset connection was made.

## For hooks

`boardForHook({ cwd, sessionId })` in `src/hook-board.ts` is where every board hook starts. It returns the board, or no board and a message the first time in a session and none after, so a hook in a repo without a board, or in a session with no `~/.config/boards` at all, does nothing and says so once.

`src/hooks/session-start.ts` is the SessionStart hook. It clears the checkout's focus as the table above says, and in a repo with a board it adds two reminders to the agent's context: check the board first, and reconcile it before stopping, and a third line naming where the board is, its directory or its boards host, and that its specs and run articles are read and written with its spec and run article tools. SessionStart fires again after every compaction, so both come back. On every start but a compaction it also runs the test gate's catch-up, as The gates says, and adds a line per release it started or restarted, then sweeps Blocked by Human for cards stranded there with every action ticked, from before the last tick returned them (`returnStranded` in `src/hook-moves.ts`), and adds a line per card it returned. A stranded card is one whose latest move into Blocked by Human was an added action's: a newer trail line marks that move `forAction`, and an older one is read from its source, `hook`, `mcp` or `cli`. The column rules let `mcp` and `cli` into Blocked by Human by no other route; they let a hook move a card there freely, so the `hook` case rests on the callers, and today only `addActions` moves a card there. A future hook that parks a card directly must set `forAction` on its move, or the sweep would take that card out. An older `web` line may be a drag, so that card stays. The reconcile reminder is given there, not at a stop, because anything a Stop hook says to the agent continues the turn and the reminder must never hold up a stop.

`src/hooks/stop.ts` is the Stop hook, registered under `Stop`, which takes no matcher. It is the one exception to that rule, overridden for it alone by the human (CF-4): when the main session stops with the checkout focused on a card that has an unticked acceptance criterion, it sends the lead back once with `decision: "block"` and a reason naming the card and each open criterion, telling it to finish them or reconcile the board as the SessionStart reminder says. It lets the stop through, printing nothing, when `stop_hook_active` is true, so one stop costs at most one extra turn; when there is no board or no focus; when every criterion is ticked; when the card has an unticked Action for Human or is in Blocked or Blocked by Human; when a line of the lead's last message ends in a question mark; and when `background_tasks` holds any task, a subagent or a background command. It reads the focus and the card through the same reader as SessionStart, `boardForHook`, `readFocus`, `readCard`, `checklist` and `openActions`, and writes nothing to the board. An error reading either lets the stop through and is logged on stderr. Set `sendBackAtStop: false` in the board's `config.yml` to switch it off for that board's repo; nothing sets it on or off for you.

## Tests

`bun install --frozen-lockfile`, then `bun test`, in this directory. Every test runs in a temporary `XDG_CONFIG_HOME`, `HOME` and `TMPDIR` with throwaway git repos; the release tests also set `XDG_STATE_HOME` and push to a throwaway bare remote, and so do the web UI's, which start real servers on loopback and one on `0.0.0.0`, driven through loopback with a forged `Host` and through this machine's own network addresses. The web UI's tests drive its API and need no built page. `test/binary.test.ts` compiles this machine's binary with a stand-in page and starts the CLI, the MCP tools, the web server and the test runner from it; `test/mcp.test.ts` drives every MCP tool.

`test/service.test.ts` drives the board service on loopback: every operation through a running server, each kind of refused token against a store that counts every touch, and five client processes filing cards and commenting on one card at once against the service in its own process. `test/remote.test.ts` starts `boards serve` in its own process on a temporary host and sets up client machines, each its own `HOME`, config and state, through `boards remote set`: it drives the CLI, the MCP tools, the hooks with the card gate and `fleet status-lines` through the client, two client processes writing at once, and the host stopped and a host that never answers, and greps everything the clients printed and wrote for the token. `test/remote-releases.test.ts` sets up two client machines and a host the same way, with one origin: a tag pushed from one runs there, its log and its card moves land on the host, two session starts on two machines claim one tag once, a killed run is started again by its own machine and not the other's, and a run whose lease ran out is taken over by the other. `test/remote-web.test.ts` serves the web UI on a client against a running service, reads and writes through it, stops the host and reads the last copy, and greps every answer for the token. `test/papers-paths.test.ts` fails when an agent body, skill, command, reference, template or workflow names a board's `specs/` or `runs/` directory again. `test/remote-setting.test.ts` breaks a good setting each way its checks refuse and drives the CLI, session start and the status lines over it, and `test/remote-transport.test.ts` points a client at fake hosts in its own process: one that resets a write it has read, one that redirects to another origin, one that names a board `../x`, and one that never answers. `test/host.test.ts` sets a host up in a temporary `HOME` with `launchctl` replaced by a recorder, so nothing is loaded, and runs the launcher across a plugin update.

`test/scope.test.ts` is the scope guard: it keeps the board from growing what it was built without. It reads the CLI's commands (`COMMANDS` in `src/cli.ts`, the only words the CLI runs), the web API's operations (`WEB_OPERATIONS` in `src/web.ts`, the only ones it takes) and the paths `src/web.ts` writes, the card fields (`CARD_FIELDS`) and the columns, and fails on any name with a part that is one of `NON_GOALS` in the test: milestone, document, attachment, link, claim, submit, oracle, import, export or backup. It reads the MCP tools' names from `MCP_TOOLS` in `src/mcp.ts` too.
