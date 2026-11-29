# <FILL: project name>

<FILL: one sentence saying what this project is and who it serves.>

Every `<FILL: ...>` marker below is a placeholder. Replace it or delete the line. A marker left in place is a line Claude reads literally on every turn.

This file holds only what must be true on every turn and fits in a sentence: stack, conventions, the glossary pointer, and where work lives. It stays under 200 lines. Procedures are skills, not entries here. Conventions that apply only to some files belong in `.claude/rules/<name>.md` with a `paths:` header, so they load when those files are open rather than always.

## Stack

- Language and runtime: <FILL: e.g. TypeScript on Node 22>
- Framework: <FILL: e.g. Electron plus React 19>
- Data: <FILL: e.g. Drizzle over SQLite>
- API: <FILL: e.g. Fastify>
- Styling: <FILL: e.g. Tailwind>
- Tests: <FILL: e.g. Vitest, run with npm test>
- Build and run: <FILL: the one command that builds and the one that runs>

## Gates

The checks that prove a change, one `name: command` per line in the `gates` block below. The coder runs them before its handoff, and the reviewer may run them and nothing else that executes code, so write each exactly as it should run: from the repository root, calling the binary directly as `./node_modules/.bin/<tool>`, never through `npm`, `pnpm`, `yarn` or `npx`, since a package manager may install first. A bun project, which has no binary there to call, declares its test gate as `test: bun --no-install test`, the one bun form the reviewer runs: it fails to resolve a missing dependency rather than fetch it. A review worktree is cut fresh with no node_modules, so before the gates the reviewer runs the one install the lockfile at its top names, frozen and with install scripts off - `bun install --frozen-lockfile --ignore-scripts --no-env-file`, `npm ci --ignore-scripts` (for `package-lock.json` or `npm-shrinkwrap.json`), `pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile`, or for `yarn.lock` `yarn install --frozen-lockfile --ignore-scripts` (yarn 1) or `yarn install --immutable --mode=skip-build` (berry) - so keep exactly one kind of lockfile at the root; with none, a gate that needs dependencies is reported as not run. The reviewer skips the install when the diff under review adds, removes or changes any top-level dotfile or dot directory other than `.gitignore`, `.gitattributes`, `.editorconfig`, `.github/`, `.vscode/` and prettier or eslint config, or `bunfig.toml` or `pnpm-workspace.yaml`, or any `package.json` field other than the ordinary ones (name, version, description, keywords, author, contributors, license, homepage, repository, bugs, private, type, main, module, types, typings, exports, imports, bin, files, browser, sideEffects, engines, os, cpu, the dependency maps and scripts), since a yarnPath, plugin or pnpmfile is code, an `.npmrc`, `.env` or `bunfig.toml` registry decides what is fetched, and `packageManager` or `devEngines` picks the tool: only the config already on main's history is used, read from the merge base of the main checkout's HEAD and the branch under review, so a later commit on main changes nothing. `.tool-versions`, `.nvmrc` and `.node-version` count as config, because version-manager shims read them to pick the binary. The check stops at the config: a file that unchanged config names, such as a `yarnPath`, a yarn plugin or a bunfig `preload`, is run as the diff has it, the way a gate runs the diff's own code, so keep such a file inside a dot directory such as `.yarn/` if a diff should never change what the install runs. Commit no config file as a symlink. Whatever this block says, the reviewer runs no other package manager command, no other install, no snapshot update, no `--fix` or `--write`, no watch mode, no build output inside the repository (a typecheck passes `--noEmit`, or an `--outDir` under the scratchpad or `TMPDIR`), no network tool, and nothing in the main checkout rather than a linked worktree. The gate named `test` is the test runner, and the only one the reviewer may also run with one relative path, one test name (`-t` for vitest, jest and bun, `--test-name-pattern` for `node --test`), or both, after it. No `$`, quotes, globs, braces or variable assignments, except a literal `CI=true` as a gate's first word. Make every gate write nothing. Outside CI, vitest and jest write any snapshot that does not exist yet, so start the test gate with `CI=true`: vitest 3 resolves `updateSnapshot: isCI && !UPDATE_SNAPSHOT ? 'none' : ...` (v3.2.4, `packages/vitest/src/node/config/resolveConfig.ts`), vitest 4 treats an unset `update` as `'none'` in CI (vitest.dev/config/update), and jest defaults `ci: isCI` (v29.7.0, `packages/jest-config/src/Defaults.ts`), under which "it will fail the test" rather than store a new snapshot (jestjs.io/docs/cli). Do not use vitest's `--update=none`: vitest 4.x reads the value (checked in 4.1.10; 4.0 was not checked), but vitest 3.x declares `--update` with no value, reads `none` as a file filter and rewrites every snapshot. A typecheck with `incremental` set writes its `tsBuildInfoFile` even under `--noEmit`. The reviewer reads this block from the main checkout's working tree, so an edit to it takes effect for reviews as soon as it is there, committed or not. Go, Rust, Deno and uv projects cannot declare gates, because the reviewer runs no package manager, and `go`, `cargo`, `deno` and `uv` are package managers. A script or task runner as a gate (`make check`, `bash scripts/check.sh`) runs a recipe the diff under review can rewrite, so prefer the tool itself. Delete the block if the project has no gates, and the reviewer runs nothing.

```gates
<FILL: e.g. typecheck: ./node_modules/.bin/tsc --noEmit>
<FILL: e.g. test: CI=true ./node_modules/.bin/vitest run>
<FILL: e.g. lint: ./node_modules/.bin/eslint src>
```

## Conventions

<FILL: the handful of rules that must hold on every turn. One sentence each, no procedures. Examples of the shape: tests go beside the code they cover; no default exports; every database change ships with a migration; never edit generated files.>

Never edit `.env` or any file holding a credential.

## Glossary

The project glossary is `.claude/rules/glossary.md` and loads on every turn. Use its words with its meanings, and if a term you need is missing, say so rather than inventing one. That file is generated from the `glossary` skill in `coder-fleet`, so never edit it here - change the skill and regenerate.

## Where work lives

The board lives outside the repository, in `~/.config/boards/<PREFIX>/` on this machine, or on the boards host when this machine is set to one. It keeps the specs, one per issue, written by `spec-writer`, and the reviewer's progress logs, which agents read and write only through the board's `spec_*` and `run_article_*` tools, so every checkout, worktree and machine reads the same ones. A spec's acceptance criteria go on the board card.

Requirements source: <FILL: the path to the project's approved requirements, e.g. docs/requirements.md; delete this line if there are none>

With that line, no spec is written: an item's acceptance criteria are the requirement clauses it answers, in clause order, and each decision they leave open is a question on the card, answered before building starts. When the path is a directory, clause order is its files sorted by path, then each clause's place in its file. A path that does not exist stops intake until the line is fixed or deleted. Without the line, specs apply as above.

App start: <FILL: the command that starts the product for a user to drive, run from the repository root, e.g. node server.js or ./node_modules/.bin/vite --port 5173; for a CLI, the command a user runs; delete this line and the next if nothing in the project is driven by a user>
App url: <FILL: where the running product answers, e.g. http://localhost:5173; none for a CLI>

With an `App start:` line, the `reviewer` in use mode checks every item's acceptance criteria by running the product and using it as a user would. Without one, use mode never runs and the criteria rest on the tests and the review.

Work is built from the board card: the human's words, its acceptance criteria and the decisions recorded as comments. The human's order on an item is the approval to build it. The fleet takes cards from the top of Next, then Backlog; a card waiting on the human carries an Action for Human; a task closes a card only when its subject carries the `[board:<id>]` marker; and a release names the cards it ships on its annotated tag's `Cards:` line.

An issue number in a branch name, a commit or a handoff refers to the same issue as its spec and its card. If the card has no acceptance criteria, say so rather than proceeding from a guess.

Shipping: <FILL: the steps the lead takes without asking once a change is built - commit and push, open the pull request as a draft, merge it on GitHub once its review approved it, CI is green and GitHub reports it mergeable, tag the merge commit and push the tag, deploy that release with the command named here, remove the worktree and its branch - or none>

That line is the lead's whole authority to ship. It takes each step named, in that order, without asking, and stops before the first one not named; with none, no line or a placeholder, it pushes and opens the pull request and the merge is the human's. A merge that changes nothing the product runs is neither tagged nor deployed.

The base branch, the push policy and the release setting are `baseBranch`, `push` and `release` in `.claude/coder-fleet.json`, kept out of the project's history and set with `/coder-fleet:agents base`, `push` or `release`; nothing in this file sets them, so a project whose `AGENTS.md` is not the human's to edit needs nothing here for them. Under `push: base-only` the lead never pushes an item branch or opens a pull request: it lands each card on the base branch as one squashed commit, and with no `Shipping:` grant the landing is the human's. `release` is `off`, `tag` or `github`; unset leaves releasing to the `Shipping:` line, except under `push: base-only`, where unset is `off`. The two never contradict: `release` decides whether a release is cut, and the `Shipping:` line how far the lead goes.

Paid runs: <FILL: the paid models or metered services agents may run without asking, and at what settings, e.g. one named image model at its default resolutions; or none>

Every paid run that line does not name needs the human's word first.

<FILL: anything else with a fixed home, e.g. ADRs in docs/adr/, runbooks in docs/runbooks/.>

## Worktree setup

Agent worktrees hold only tracked files, so a fresh one has no dependencies. Coders and scripters follow this section before building.

<FILL: how a fresh worktree gets its dependencies - the command or the symlinks, run from the worktree root; or "none needed". Example: `pnpm install --frozen-lockfile`.>

## Writing conventions

Australian English: organise, behaviour, colour, recognise, analyse.

Standard hyphens for asides - like this. Never an em dash, never an en dash. This is a hard rule and the most common thing to get wrong.

No emojis, anywhere, in code, comments, commits or prose.

Never hard-wrap prose. One line per paragraph: markdown renderers collapse a single newline, so filling to a column changes nothing a reader sees while making every later edit rewrap the whole paragraph. Code fences, tables and ASCII trees are structure rather than prose and stay as they are.

Say the thing once. Prefer the shorter sentence.

<FILL: project-specific writing rules, e.g. commit message format, changelog style.>
