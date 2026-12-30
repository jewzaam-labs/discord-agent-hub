# discord-agent-hub

[![test](https://github.com/jewzaam-labs/discord-agent-hub/actions/workflows/test.yml/badge.svg)](https://github.com/jewzaam-labs/discord-agent-hub/actions/workflows/test.yml) [![quality](https://github.com/jewzaam-labs/discord-agent-hub/actions/workflows/quality.yml/badge.svg)](https://github.com/jewzaam-labs/discord-agent-hub/actions/workflows/quality.yml)
[![Node 26](https://img.shields.io/badge/node-26-green.svg)](https://nodejs.org/) [![TypeScript](https://img.shields.io/badge/typescript-7-blue.svg)](https://www.typescriptlang.org/)

The hub for Claude Code agent sessions: a browser board, a state and command service, and the Discord bot that connects them to Discord threads.

## Documentation

- **[Discord bot setup](docs/setup/discord-bot.md)** — create the bot, invite it, store the token, check the setup
- **[Architecture](docs/architecture/README.md)** — design, dependencies and rebuild, build readiness, UI mock
- **[Board UI standards](docs/ui-standards.md)** — where actions go on the board and how they look
- **[Operations](docs/operations.md)** — install, configure, run the hub and the drop endpoint, dev mode, troubleshooting

## Overview

v1: Discord adapter (threads, polls, voice, files), command and state service (sessions, schedules, to-dos, PR chips, rules delivery), browser board served over HTTPS on the tailnet (no sign-in), and a separate drop endpoint for large files. The board is the record: messages typed there are not copied to Discord, reminders and final replies do not wait for Discord, and readiness (`/readyz`) reports only the session service and the drop.

File attachments are limited to `fileRoots`, which defaults to `<stateDir>/out`. `sourceRoot` and the temp folder must be listed in `fileRoots` explicitly to be attachable.

The session runtime lives in [discord-agent-runner](https://github.com/jewzaam-labs/discord-agent-runner).

## Installation

Requires Node.js 26 (see `.nvmrc`).

```bash
make install    # npm ci --ignore-scripts
```

Then follow [Discord bot setup](docs/setup/discord-bot.md).

## Usage

```bash
npm run check:discord
node testkit/dev-main.ts   # board on http://127.0.0.1:8443, development only
node src/main.ts [--config-dir <dir>] [--port <n>] [--dev-insecure-loopback] [--dryrun] [--debug] [--quiet|-q] [--log-file <path>]   # production: needs board.tlsCert/tlsKey
node src/drop/main.ts [drop.json] [--dryrun] [--debug] [--quiet|-q] [--log-file <path>]                                              # drop endpoint (Pi)
```

## Development

```bash
make help       # list targets
make check      # format check, lint (oxlint), type check, unit tests with 80% line coverage
make format     # rewrite sources with prettier
```

Node runs the TypeScript sources directly (type stripping), so there is no build step; `tsc` only type-checks. Sources may use only erasable TypeScript syntax (no enums or namespaces).
