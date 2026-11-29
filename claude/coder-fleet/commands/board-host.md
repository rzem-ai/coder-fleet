---
description: Make this Mac the board host - generate the shared token, set the board service to start at login and stay running, and print its addresses and where the token file is, never the token itself, which the human copies in his own terminal
---

Set this machine up as the board host, once. It serves every board under its `~/.config/boards` over HTTP on its LAN and tailnet addresses, behind a shared token, so sessions on the human's other machines can use them. The setup generates the token the first time and reuses it on every rerun, writes a launchd agent that starts `boards serve` at login and restarts it when it stops, and loads it. A rerun replaces the agent cleanly. Only macOS hosts are supported for now. `claude/boards/README.md` in the coder-fleet repo, under The board service, has the protocol and the files it writes.

The token must never enter this session. The setup prints where the token file is, never the token, and the human reads it in his own terminal. You never see the token: do not read the token file, do not run `cat` or anything else on it, and do not ask the human to paste the token here. If the token appears in this session anyway, for example because the human pastes it, do not repeat it or store it, do not write it into a card, a comment, a file, a memory or a commit, and do not pass it to any tool.

## Procedure

1. Run `"${CLAUDE_PLUGIN_ROOT}/scripts/boards.sh" host setup` with Bash. When the human gave a port as this command's argument, add `--port <port>`; otherwise the default port 4580 is used. Run nothing else.
2. If it exits with anything but 0, print its output and stop. A machine that is not macOS gets a plain refusal, and nothing was set up.
3. Otherwise print its output to the human exactly as it is: the agent it loaded, its log, the addresses with LAN or tailnet beside each, the token file's path, and the line telling him which command to run in his own terminal to copy the token. Relay that line as it is and run nothing it names. Tell the human that on each other machine he runs the boards CLI's `remote set <address>` in his own terminal, with one of the addresses, and gives it the token at its hidden prompt. Never run `remote set` yourself, on this machine or any other: it takes the token.

To change the token, the human deletes the token file and runs this command again; there is no other rotation.

If `boards.sh` exits 127, the boards binary is not on this machine yet: say so, and that a session start fetches it.
