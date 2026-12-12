# discord-agent-hub

[![test](https://github.com/jewzaam-labs/discord-agent-hub/actions/workflows/test.yml/badge.svg)](https://github.com/jewzaam-labs/discord-agent-hub/actions/workflows/test.yml) [![quality](https://github.com/jewzaam-labs/discord-agent-hub/actions/workflows/quality.yml/badge.svg)](https://github.com/jewzaam-labs/discord-agent-hub/actions/workflows/quality.yml)
[![Node 26](https://img.shields.io/badge/node-26-green.svg)](https://nodejs.org/) [![TypeScript](https://img.shields.io/badge/typescript-7-blue.svg)](https://www.typescriptlang.org/)

The hub for Claude Code agent sessions: a browser board, a state and command service, and the Discord bot that connects them to Discord threads.

## Documentation

- **[Discord bot setup](docs/setup/discord-bot.md)** — create the bot, invite it, store the token, check the setup

## Overview

Early baseline. What exists today:

- Configuration loading (`config.json` and `secrets.env` in the per-user config folder)
- `npm run check:discord`: a read-only check that the bot, server, main channel and permissions are set up correctly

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
```

## Development

```bash
make help       # list targets
make check      # format check, type check, unit tests with 80% line coverage
make format     # rewrite sources with prettier
```

Node runs the TypeScript sources directly (type stripping), so there is no build step; `tsc` only type-checks. Sources may use only erasable TypeScript syntax (no enums or namespaces).
