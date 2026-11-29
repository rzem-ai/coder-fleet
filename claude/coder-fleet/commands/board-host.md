---
description: Make this Mac the board host - generate the shared token, set the board service to start at login and stay running, and print the addresses and token to copy to the other machines
---

Set this machine up as the board host, once. It serves every board under its `~/.config/boards` over HTTP on its LAN and tailnet addresses, behind a shared token, so sessions on the human's other machines can use them. The setup generates the token the first time and reuses it on every rerun, writes a launchd agent that starts `boards serve` at login and restarts it when it stops, and loads it. A rerun replaces the agent cleanly. Only macOS hosts are supported for now. `claude/boards/README.md` in the coder-fleet repo, under The board service, has the protocol and the files it writes.

## Procedure

1. Run `"${CLAUDE_PLUGIN_ROOT}/scripts/boards.sh" host setup` with Bash. When the human gave a port as this command's argument, add `--port <port>`; otherwise the default port 4580 is used. Run nothing else.
2. If it exits with anything but 0, print its output and stop. A machine that is not macOS gets a plain refusal, and nothing was set up.
3. Otherwise print its output to the human exactly as it is: the agent it loaded, its log, the addresses with LAN or tailnet beside each, the token, and the line saying where each client machine takes them. Tell the human to copy one address and the token to each other machine.

The token is a secret that allows every write on every board this host serves. Show it to the human only in the reply to this command. Never write it into a card, a comment, an Action for Human, a commit, a file, a memory or any other tool call, and never repeat it later in the session. To change it, the human deletes the token file the setup names in `claude/boards/README.md` and runs this command again; there is no other rotation.

If `boards.sh` exits 127, the boards binary is not on this machine yet: say so, and that a session start fetches it.
