# yolo-bridge

Attach the coding agent on your own machine — Claude Code, Codex, or another terminal agent — to a [YOLO Studio](https://yolo.studio) workspace as a first-class tile.

`yolo-bridge` is a small local daemon. It runs your agent in a real terminal on your machine. You keep driving that session yourself, and prompts sent from the workspace land in the same session. The agent's screen streams back to the tile, and the agent gets the same workspace-wide YOLO Studio tools a cloud-hosted agent tile has.

```sh
curl -fsSL https://yolobridge.sh | sh   # checks for Node 20+, installs with npm, never uses sudo

yolo-bridge login          # one-time device-authorization sign-in
yolo-bridge attach         # pick a workspace; spawns `claude` and attaches it
```

Requires Node.js 20+. Prefer npm directly? `npm install -g @yolo-labs/yolobridge` installs the same package. The installer and its site live in [`site/`](./site).

## How it works

- **Your agent, your machine.** `attach` spawns your agent in a pseudo-terminal (`node-pty`) and mirrors it into a headless terminal model (`@xterm/headless`). Your own terminal stays connected to that session, so local typing and remote prompts go to the same process. It is not a separate shadow copy.
- **Outbound connections only.** The daemon makes one outbound connection to YOLO Studio and holds it open for events. It sends a heartbeat every ~10s and reconnects with backoff after sleep or network loss. Nothing connects in to your machine.
- **Workspace tools via a local MCP proxy.** On attach the daemon starts an MCP proxy bound to `127.0.0.1`. It mints short-lived, scoped tokens on demand and configures the agent to use them. Claude Code and Codex are wired automatically. Other agents still run, just without the workspace tools.
- **Files only move when you push them.** `share` uploads a file you name. The cloud cannot ask the daemon to read a path. The attached agent can send files only from paths you have approved with `allow`. That approval list prevents accidents and is visible in `status`. It is not a security boundary: the agent runs as your OS user and has a shell.

## Commands

| Command | What it does |
|---|---|
| `login` | Sign in with the device-authorization flow. |
| `logout` | Revoke this machine's login and remove it locally. |
| `workspaces` | List the workspaces you can attach to. |
| `attach [workspace]` | Attach this machine to a workspace (by id or name; omit it to pick interactively) and run the daemon loop. |
| `detach` | End the current attachment. |
| `allow <path>` | Approve a path the attached agent may send files from. Also `--list` and `--remove <path>`. |
| `share <path> [--to <tileId>]` | Upload a local file to the workspace. `--to` also places it in that tile's session. |
| `deliver <assetId> --to <tileId>` | Place an already-shared file into a tile's session without uploading it again. |
| `status` | Show local login, attachment and approved paths. |
| `version` | Print the installed version. |

Run `attach` in separate terminals to keep multiple agents in the same workspace. Each gets its own tile. In a separate shell, `yolo-bridge status` lists tile IDs. Use a tile ID to select the source attachment, for example `yolo-bridge --tile <tileId> detach`. The same selector works with `status`, `allow`, `share` and `deliver`. Commands launched inside an attached agent default to its own tile.

After a daemon exits unexpectedly, a restart can resume its tile if exactly one saved attachment matches the endpoint, machine, workspace and agent binary/identity, and the server still accepts it. Attachments saved by older CLI versions have no process identity, so the upgraded CLI leaves them in place and starts a new tile.

### `attach` options

| Flag | Meaning |
|---|---|
| `--agent <binary>` | Agent to spawn. Default: `$YOLOBRIDGE_AGENT_BIN`, else `claude`. |
| `--agent-id <id>` | The agent's registry id, used for MCP wiring when it differs from the binary name (e.g. `--agent /opt/bin/claude --agent-id claude`). |
| `--label <name>` | Host label shown in the workspace. Defaults to this machine's hostname. |
| `--fresh` | Always create a new attachment and tile, skipping recovery of a previous daemon’s tile. |

## Configuration

| Variable | Default |
|---|---|
| `YOLOBRIDGE_AGENT_BIN` | `claude` |
| `YOLOBRIDGE_API_URL` | `https://api.yolo.studio` |
| `YOLOBRIDGE_AUTH_URL` | `https://auth.yololabs.ai` |
| `YOLOBRIDGE_MCP_URL` | `https://services.yolo.studio` |

Agent arguments go after a literal `--`; Bridge options go before it (requires 0.34.0):

```sh
yolo-bridge attach <workspace> --agent claude -- --model sonnet
yolo-bridge attach <workspace> --agent claude -- --resume "session name"
yolo-bridge attach <workspace> --agent claude -- --dangerously-skip-permissions
yolo-bridge attach <workspace> --agent codex -- resume --last
```

Everything after `--` is forwarded verbatim to the selected local executable as distinct argv entries. Bridge does not parse, filter, expand, log, or run those values through a shell. This supports the agent's current flags, including model, resume, permission, configuration, MCP, prompt, and custom-agent flags. Quote values with spaces as usual. Custom binary paths need the matching `--agent-id` for Bridge's own MCP wiring. Bridge's existing MCP arguments are prepended; repeated or conflicting arguments follow the selected agent's own CLI semantics. These arguments apply when this invocation launches its agent; transport reconnects do not restart or reconfigure it. Installed agent versions must support the requested options.

The separator makes the boundary explicit: Bridge flags must appear before `--`, and agent arguments must appear after it. It does not change the selected agent's permissions or provide OS isolation; it simply preserves the operator's argv. No arguments preserves existing behavior for other agent binaries.

Credentials, the current attachment and approved paths are stored under `~/.config/yolobridge/`.

## Troubleshooting

**`failed to start the local agent (posix_spawnp failed.)` on macOS.** This usually means `node-pty` could not run its own `spawn-helper`; your agent itself is probably fine. Common causes are a lost executable bit after `npm install`, Gatekeeper quarantine on a downloaded prebuild, or a partially restored `node_modules`. `attach` checks for this and reports the helper path it found. Reinstalling the package usually fixes it.

## Development

```sh
npm install
npm run build   # tsc -> dist/
npm test        # build, then node --test dist/*.test.js
```

## Source & contributing

[github.com/yolo-labs-hq/yolobridge](https://github.com/yolo-labs-hq/yolobridge) is a public mirror of `yolobridge/` in YOLO Labs' private monorepo, which stays the source of truth. The mirror is synced automatically on every change. Issues are welcome. Pull requests are welcome too: we apply them in the monorepo, keeping you as the author, and the change then syncs back here.

## License

MIT. See [LICENSE](./LICENSE).
