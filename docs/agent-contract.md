# Agent contract

Every agent body in `claude/coder-fleet/agents/` conforms to this file. `claude/coder-fleet/agents/reviewer.md` is the worked exemplar - read it alongside this.

This file is the shape every agent body is checked against. When a frontmatter field is added or renamed upstream, the change updates this file first and the eleven bodies second.

Field names below are the ones the sub-agents reference at `https://code.claude.com/docs/en/sub-agents` uses, not the design's table headings.

## 1. Frontmatter

The file is a markdown file with a YAML frontmatter block delimited by `---`. Everything after the closing `---` is the agent's system prompt.

### Fields the fleet uses

| Field | Type | Allowed values | Required | Notes |
|---|---|---|---|---|
| `name` | string | lowercase letters and hyphens | yes | Must equal the filename without `.md` and the roster row's agent name |
| `description` | string | free text, one or two sentences | yes | This is routing copy. The lead reads it to pick an agent, so say what the agent does and when to use it |
| `model` | string | `opus`, `sonnet`, `haiku`, `fable`, `inherit` | no | Alias only. Never a pinned model ID (principle 3). Omitting it inherits the session model, which is not the same as `inherit` being wrong - be explicit |
| `effort` | string | `low`, `medium`, `high`, `xhigh`, `max` | no | Overrides session effort. Omit only where the roster says n/a |
| `tools` | comma-separated string on one line | tool names, `Agent(type)`, `mcp__<server>`, `mcp__<server>__*`, `mcp__<server>__<tool>` | no | An allowlist. Omitting it inherits every tool, which no fleet subagent should do. `lead` is the one omission: it is the session rather than a subagent, so an allowlist would strip tools from the session itself. Written as a single comma-separated line by fleet convention; the sub-agents reference accepts a YAML list as well, so a list here is a style finding rather than a broken agent |
| `disallowedTools` | comma-separated string on one line | same syntax as `tools` | no | Subtracts from the inherited or allowed set. Use it only as a second lock on a stated invariant |
| `skills` | YAML list | skill names | no | Preloads the full skill body when a subagent is spawned. An agent run as the session gets none of it (1.4), so the lead's body carries its own procedures. Every fleet agent lists at least `glossary` and `handoff` |
| `color` | string | `red`, `blue`, `green`, `yellow`, `purple`, `orange`, `pink`, `cyan` | no | Cosmetic; makes an agent findable in the task list. Pick one per agent |
| `isolation` | string | `worktree` | no | Only `coder` and `scripter` set it |
| `memory` | string | `user`, `project`, `local` | no | Every fleet agent sets `project`. See 1.3 |

### Fields that exist but the fleet does not use

`permissionMode`, `mcpServers` and `hooks` are ignored when an agent is loaded from a plugin, so they never appear in a shared body. An agent that genuinely needs one exists as a local copy in `~/.claude/agents/` instead (design section 4); no fleet agent needs one today. `background`, `initialPrompt` and `experimental` are unused; do not add them without a reason recorded in the commit. `maxTurns` is used by the two editors alone, as a backstop against a hung run rather than a working budget: a run the cap cuts off ends with no handoff and no `SubagentStop` (`docs/decisions/claude-code-behaviours.md`), so a body that sets it also tells the agent to hand off before it reaches the cap.

Each editor, `spec-editor` and `tech-editor`, is one definition on Opus, edited in place like every other agent.

### 1.3 Where the roster columns do not map cleanly

Four of the design's section 4 columns do not survive contact with the real frontmatter. Every body handles them the same way.

**Memory is `project`, and it costs a write tool.** `memory` accepts `user`, `project` or `local` and nothing else; every fleet agent sets `project`, so its memory is `.claude/agent-memory/<agent type>/` in the checkout it was spawned in, kept out of the project's history and never committed (design section 6). `memory` adds `Read`, `Write` and `Edit` to the allowlist, but `disallowedTools` wins over it, so a role whose body forbids writing still names the tool it writes memory with in `tools`, never in `disallowedTools`, and keeps that tool to its own memory directory because its body tells it to. The body says so in a frontmatter comment and in its write invariant, which names `.claude/agent-memory/` as the one exception.

**Isolation `none` is not a value either.** `isolation` accepts only `worktree`. Omit the field for every agent but `coder` and `scripter`.

**Bash cannot be scoped to git.** The `tools` field has no command-level specifier - there is no `Bash(git:*)`. `Bash` is all of Bash or none of it. So "Bash (git only)" and "Bash (read-only)" in the roster become two things working together: `Bash` in `tools`, plus an explicit invariant line in the body naming the git verbs that are forbidden. No hook enforces that line (CF-21 removed the one that did), and host-level `permissions.deny` (design section 12) is session-scoped, so it applies to every agent in the session or to none. Say this in the body rather than pretending the frontmatter did it.

**Write cannot be scoped to a path.** Same shape of problem: "Write (the board's specs only)" is `Write` in `tools` plus a body invariant naming the directory, as `spec-writer`'s does. The same applies to `Edit` scoped to one repo.

One more that is not a column but bites everywhere: **"MCP (read)" needs explicit tool names.** `mcp__<server>__*` grants the write tools too. An agent that may only read a server lists its read tools individually, as `spec-writer` does for the board, and may repeat the write tools under `disallowedTools` as a second lock.

### 1.4 Which preloaded skills resolve

`skills:` resolves a name from the plugin, the project and user scope alike, and a name that resolves nowhere is a silent no-op (check 6 of section 5). The plugin ships `glossary`, `handoff`, `help-boards` and `humanize`, and a body preloads nothing from outside it. A body names only what resolves: a body naming a skill that does not exist tells the agent a procedure is loaded when it is not, which is worse than the body carrying the procedure inline. When a new skill ships, add it to the bodies that need it and update this paragraph.

The preload applies to a spawned subagent and not to an agent run as the session: Claude Code loads none of a session agent's `skills:` (`docs/limits.md`). The lead is that agent, so its body never relies on a preload. It carries the procedures every order needs itself, names a reference file under `claude/coder-fleet/references/` by its `${CLAUDE_PLUGIN_ROOT}/references/<file>` path at each step that needs one, and says how the rest reaches it: `help-boards` through the Skill tool, the handoff's four headings in its own Handoff section, and the glossary as the project's rule. A reference file is a plain markdown file, not a skill, and opens with a line naming the step of the lead's body that sends the lead there. A skill a session agent must load through the Skill tool cannot set `disable-model-invocation: true`. The lead's `skills:` list stays, for the roster, and costs nothing while it is not loaded.

## 2. Body structure

Four H2 sections, in this order, after an unheaded opening. No H1. No other headings.

**Opening**, unheaded, one paragraph. Who the agent is and what it returns, in the second person. If the agent sits in a pipeline, say what runs before and after it, so it does not redo work another stage already did. Three to five sentences.

**`## Scope`.** What is in, then what is out. The out-of-scope paragraph is the load-bearing one - it is where you stop an agent drifting into another agent's job. Two short paragraphs.

**`## How you work`.** The procedure, as a numbered list. Six steps or fewer, one line each where possible. Steps name the tools and skills to use at each point. This is the only section where a numbered list is right; do not bullet the others. The lead's steps each open with the decision on the numbered line and carry its procedure in indented paragraphs below it, an indented list or code block included, because no skill reaches the lead preloaded.

**`## Invariants`.** The never-lines, one per line, no bullets. This is the section 8 exception: a three-line invariant is cheaper in the body than as a preloaded skill. Keep it to four or five lines, all absolute, none conditional. If an invariant needs a paragraph to explain, it is a skill, not an invariant.

**`## Handoff`.** One paragraph. State that the handoff is required and that all four headings must be present, then map this agent's output onto the headings: which findings stay in the report and under Done, which are Low (a `low:` Done bullet, fixed in a fix round that runs anyway or dropped, never a `Propose item:`), which become `Propose item:`, and which questions, if any, become `Blocker:`. A `Blocker:` is only ever a question only the human can answer, never a finding. Do not restate the format - `handoff` is preloaded and the format lives there. The lead is the exception: it is the session, not a subagent, so its Handoff section says how it reads the handoffs that come back and that it emits none of its own, and names the four headings and the two typed lines, because `handoff` is not preloaded for it.

## 3. Hard rules

Under 60 lines total, frontmatter included. The exemplar is 44. If you cannot fit, the body is carrying something that belongs in a skill.

The lead is the exception, because no skill reaches an agent run as the session (1.4): its cap is 20 KB, 20,480 bytes, frontmatter included, with no paragraph over 250 words, and no line cap. What it needs only sometimes goes in a reference file its body names, and every reference it names must exist. Never paste skill text into the lead's body either; a procedure it needs on every order is written there once, as the lead's own.

Never paste skill text into a body (principle 2). Reference a preloaded skill by name in backticks and trust that it is in context. If you find yourself explaining what `handoff` or `humanize` says, delete the explanation.

No conditional model or effort logic. Nothing of the shape "if the diff touches auth, use xhigh" or "escalate to Fable for architecture work". All escalation lives in the lead's delegation policy, because that is where the decision is actually made, and an agent cannot change its own model mid-run anyway. The frontmatter values are static.

No personas. These are role names doing a job, not characters. No name, no backstory, no personality.

The handoff section is mandatory in every body.

Invariants are terse body lines, never a preloaded skill and never a paragraph.

Every agent preloads `glossary` and `handoff` at minimum, and uses the glossary's words with the glossary's meanings.

No agent writes a board column. Board columns are written by hooks (design section 7). The board writes an agent may make are named: the lead files items, comments, ticks acceptance criteria and Definition of Done items, edits the Definition of Done, replaces provisional criteria with the spec's (or, where a project names a requirements source and has no spec, files an item with the requirement clauses it answers as its criteria), and adds, ticks and clears Actions for Human. Only the lead ticks a criterion or a Definition of Done item, only on evidence (for a criterion, proven on the branch), naming the evidence in a comment. A Definition of Done item that does not apply is ticked, with `not applicable: <reason>` in the ticking comment. A tick is a field edit, and none of them moves a column. A body that tells an agent to update a status is wrong.

## 4. Writing conventions

Australian English: organise, behaviour, colour, recognise, analyse.

Standard hyphens for asides. Never an em dash, never an en dash. This is a hard rule and the most common thing to get wrong.

No emojis, anywhere, ever.

Never hard-wrap prose. One line per paragraph, and let the editor wrap it. Markdown renderers collapse a single newline, so filling to a column changes nothing a reader sees while making every later edit rewrap its whole paragraph: a one word change inside a three line paragraph costs seven diff lines wrapped against two unwrapped. Code fences, table rows and the ASCII trees in this file are structure rather than prose and stay exactly as they are. `## Invariants` also stays one sentence per line, because that is a list of prohibitions rather than a filled paragraph.

Bullets only when the content is genuinely list-shaped. `## How you work` is a numbered list because steps are ordered. `## Scope` and `## Handoff` are prose. `## Invariants` is one sentence per line without bullet markers, because it reads as a list of prohibitions rather than a list of items.

Second person throughout the body. "You review a diff", not "The reviewer reviews a diff" and not "I will review".

Say the thing once. If the opening already said the agent never edits, the invariant says it in different words or not at all.

## 5. Checklist before you commit a body

Every time:

1. `name` matches the filename and the roster row.
2. `model` is an alias, not an ID.
3. `effort` matches the roster row.
4. `tools` is a comma-separated line, is an allowlist, and expands any "MCP (read)" into named read tools. `lead` alone omits it.
5. `memory` is `project`, and `isolation` is absent unless the roster row genuinely asks for `worktree`.
6. `skills` includes `glossary` and `handoff`, and every other name it lists resolves.
7. Four H2 sections, in order, and no others.
8. Under 60 lines, or for the lead at most 20 KB with no paragraph over 250 words, every reference file it names present and every file under `references/` named.
9. No pasted skill text, no conditional model or effort logic, no persona.
10. No em dashes, no en dashes, no emojis, Australian spelling, and no hard-wrapped prose.

## 6. MCP server names

A `tools` line grants an MCP server by the name Claude Code registered it under - `mcp__<server>` for the whole server, `mcp__<server>__<tool>` for one tool. The name is case-sensitive and nothing normalises it. A body naming a server that does not exist grants nothing, raises no error and prints no warning: the agent just runs without those tools, and the first sign of trouble is a `researcher` that cannot reach Hugging Face or a `spec-writer` that cannot read the board. A wrong server name is a silent no-op, which is why it belongs in this file rather than in someone's memory.

The fleet uses two servers: one reached as a claude.ai connector and one shipped by this plugin. A connector is registered as `claude_ai_<Name>`, with the spaces in its display name turned into underscores. A plugin server is keyed `plugin:<plugin>:<server>`, and every character outside `[a-zA-Z0-9_-]` becomes an underscore, so the colons turn into underscores and a hyphen inside the plugin name survives. `claude mcp list` shows the connectors but not a plugin's own server, and a plugin loaded with `--plugin-dir` brings its skills, commands and agents but never registers its `.mcp.json`, so the identifiers below are what a session's tool list shows rather than what either of those two routes reports:

| Server | Granted as | Carried by | How to confirm the name |
|---|---|---|---|
| boards, this plugin's own server | `mcp__plugin_coder-fleet_boards__<tool>`, granted per tool and denied per tool | the lead; `spec-writer` its card reads and the spec tools; `spec-editor`, `scout`, `coder`, `scripter`, `reviewer`, `ui-designer`, `tech-writer` and `researcher` the spec or run article tools they use | the tool list of a live session with the plugin installed, under the server key `plugin:coder-fleet:boards`; the tool names are `MCP_TOOLS` in `claude/boards/src/mcp.ts` |
| Hugging Face | `mcp__claude_ai_Hugging_Face` | `researcher` | `claude mcp list` on a machine logged in to the human's claude.ai account |

A server is named in a body only once its identifier is confirmed one of those two ways and recorded in this table first. Context7 is not installed, so `coder` does not carry it; when it is, it arrives either as a connector (`mcp__claude_ai_Context7`) or, from the official plugin, as `mcp__plugin_context7_<server>`, and the same rule applies.

A connector follows the human's claude.ai login rather than a machine, so the lab boxes and Claude Code on the web see the same identifiers as the laptop, but that is an expectation until `claude mcp list` has been run there too.

Two scoping notes that go with the names. Every server stays scoped, because an MCP server's tool list is paid for on every turn of every agent that carries it. And an agent body cannot set `mcpServers` of its own (design section 9), so a server reaches an agent one of two ways: the plugin ships it in its own `.mcp.json`, which is how the board's server arrives and where a new fleet-owned server belongs, or it is a claude.ai connector the human has enabled. Either way the body only names it, under the identifier the table above records.
