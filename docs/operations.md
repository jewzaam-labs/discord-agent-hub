# Operations

## Install

Node 26 (`.nvmrc`). `make install` (`npm ci --ignore-scripts`). Create the Discord bot per [discord-bot.md](setup/discord-bot.md) (config in `%APPDATA%\discord-agent-hub\`: `config.json`, `secrets.env`).

## Configuration

`config.json` holds the four Discord ids plus optional keys (all validated at start):

| Key                                             | Default                                                                                                                                                                            |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `board.host` / `board.port`                     | `127.0.0.1` / `8443`                                                                                                                                                               |
| `board.tlsCert`, `board.tlsKey`, `board.origin` | none; cert and key are required unless dev mode; `origin` is required unless dev mode and is the only Origin accepted on POSTs                                                     |
| `runner.url`, `runner.tokenFile`                | `http://127.0.0.1:8420`, the runner's `token` file in its per-user config folder                                                                                                   |
| `drop.url`, `drop.secretFile`                   | none (large files then fall back to gzip or a note)                                                                                                                                |
| `transcribeCommand`                             | `powershell -File <sourceRoot>/_claude/tools/transcribe.ps1 -Path {file}` (argv, `{file}` placeholder)                                                                             |
| `quarantineRoot`, `sourceRoot`, `stateDir`      | `C:quarantine` on Windows (the machine's download quarantine), `~/quarantine` elsewhere; `~/source`; `%LOCALAPPDATA%discord-agent-hub`                                             |
| `fileRoots`                                     | `[<stateDir>/out]` only. `sourceRoot` and the temp folder are not included: list them explicitly to make their files attachable.                                                   |
| `maxLiveSessions`, `quotaFile`                  | 2, none (7-day quota hidden)                                                                                                                                                       |
| `githubUser`, `agentUser`                       | none. The PR feed runs only when both are set (startup prints a warning otherwise); `githubUser` is also the `--on-behalf-of` account for review posts and the `!dump` PR reviewer |
| `prOwners`                                      | `[githubUser, agentUser]`: users or organizations searched for PRs (add organizations such as `jewzaam-labs` here)                                                                 |
| `reviewScriptsDir`                              | the vendored `scripts/` folder (holds `pack-findings.ps1`; `!review` fails with a clear error if it is missing)                                                                    |
| `claudePluginsFile`                             | `~/.claude/plugins/installed_plugins.json` (finds the review poster; missing: falls back to `<sourceRoot>/jewzaam-reviews`)                                                        |
| `memoryScript`, `registryScript`                | `<sourceRoot>/memory/scripts/memory.ps1`, `<sourceRoot>/_claude/tools/registry.ps1` (named in the `!dump` prompt; when set here, `!dump` first checks they exist)                  |

## Run the hub

`node src/main.ts` (HTTPS only; it refuses to start without `board.tlsCert` and `board.tlsKey`). Open the board, press "Request sign-in", pick the matching code in the Discord message. `!signin` (owner) clears a lockout, `!signout-all` ends all board sessions.

### Board uploads

Board uploads are saved under `<quarantineRoot>/hub-upload-<thread>/`. A handle is single-use: it is consumed when the message is sent, and the file stays so the session can read it later. A file whose handle is evicted unused (more than 2000 outstanding handles) is deleted. At hub start, `hub-upload-*` directories untouched for more than 30 days are removed.

### Review checkouts

`!review` clones into `<quarantineRoot>/hub-review-<repo>-<id>/`. The checkout is deleted when its thread is closed (`!close`) or forgotten (thread deleted in Discord), and when a re-run of the same review replaces it. Only direct children of `quarantineRoot` named `hub-review-*` are ever deleted. At hub start, `hub-review-*` directories untouched for more than 30 days are removed too.

## Run the drop endpoint (Pi)

`node src/drop/main.ts [drop.json]` with the root folder (`in\`, `out\`), secret file (same secret as the hub's `drop.secretFile`, at least 32 characters), TLS cert/key and allowed board origin. It refuses plain HTTP unless `devInsecureLoopback` is set. Browser to Pi cookies need the board and the Pi on the same registrable domain (SameSite=Strict); verify in your setup.

## Dev mode

`node testkit/dev-main.ts [--config-dir <dir>] [--port N]` binds 127.0.0.1 over plain HTTP (default port 8443), uses the in-memory fake runner and no Discord. Without `--config-dir` it creates a fresh temp folder for config.json and the state folder, and prints its path. With `--config-dir` it reads that folder's config.json and writes the hub store, rules, chat and sign-in sessions under its `stateDir`: never point it at the live hub's config folder. This is the only plain-HTTP mode. Never expose it.

## Troubleshooting

- 401 on the board: sign in again; sessions last 7 days, 12 hours idle.
- Sign-in locked: send `!signin` in Discord.
- Messages arrive empty in Discord: Message Content intent is off.
- Runner offline chip: check the runner and `runner.url` / token file.
- Run `npm run check:discord` to validate bot setup.
