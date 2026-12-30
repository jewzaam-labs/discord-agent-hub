# discord-agent-hub and discord-agent-runner: before building, and migration

> Update 2026-12-29: Discord is removed from the hub (owner decision). Mentions of the Discord bot below are historical.

Date: 2026-12-12. Companion to `design.md` and `dependencies-and-rebuild.md`.

Hard constraint (user, 2026-12-12): nothing that is running today is changed while the new system is built and tested. That covers the current router (code, state and its scheduled tasks), the live Discord bot and its token, the host-side tooling and scheduled tasks, and the Claude Code configuration. The new system is built beside it and replaces it only at an explicit cutover.

## 1. To settle before building

| #   | Item                                          | Why it blocks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Who                                  |
| --- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| 1   | Language and stack for hub and runner         | Recommendation (2026-12-12): TypeScript on Node for both. The board runs in the browser, so JavaScript is required there anyway, and one language covers board, hub and runner; the router already proves Node plus discord.js on this laptop (gateway, threads, polls, Components V2, detached hosts, stream-json), so its behaviour and test approach carry over. Python's advantage (existing standards) is offset by the user's offer to build Node/TypeScript standards from this project as a baseline (proposed on a branch in `standards`, never merged silently). | Decided (user, 2026-12-12)           |
| 2   | A second Discord bot and its own main channel | Decided (user, 2026-12-12): a new bot application and a new main channel; the live bot and its channel are never touched. The user creates the bot and invites it; the token is entered on the laptop, never pasted in chat.                                                                                                                                                                                                                                                                                                                                               | User (agreed)                        |
| 3   | Shadow board on live data                     | Dropped (user, 2026-12-12): the new system is a parallel platform from the start, so it never reads the router's state.                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Closed                               |
| 4   | Runner API contract                           | Hub and runner are separate repos; the contract (start, stop, send, answer question, interrupt, event stream, session list) is written first in `discord-agent-runner/docs/` so both sides build against it.                                                                                                                                                                                                                                                                                                                                                               | Claude, first PR                     |
| 5   | Architecture documents in the hub repo        | Move the design docs into `discord-agent-hub/docs/architecture/` (owned by the user per CODEOWNERS), so they are reviewed like code.                                                                                                                                                                                                                                                                                                                                                                                                                                       | Claude, first PR; user approves      |
| 6   | Repository baseline                           | Both repos need CODEOWNERS (`* @thelenorith @jewzaam`, `/docs/architecture/ @jewzaam`), `pull_request` workflows (tests, lint) so the ruleset has required checks to derive, Makefile with `make check`, README. The ruleset's check list is derived from the workflows, so it must be re-applied after the first workflow lands (`main-branch-protection --repo ...`, needs admin).                                                                                                                                                                                       | Claude (PR), user (re-apply ruleset) |
| 7   | Forks                                         | Work happens on `thelenorith` forks of both repos, never on branches in `jewzaam-labs` (standing rule).                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Claude                               |
| 8   | Isolated runtime footprint on the laptop      | Separate state directories, a different port, a separate cap on live Claude processes, 2 to start (the laptop has about 12 GB of RAM and the router may already run 3 at the same time), test sessions on the cheapest model. No scheduled tasks are registered until cutover; dev instances are started by hand or by the test suite.                                                                                                                                                                                                                                     | Claude                               |
| 9   | Pi access for the upload endpoint             | The endpoint runs on the Pi. Deploying it needs a way in (SSH or a deploy user) that the agent does not have today. Not needed for the first milestones.                                                                                                                                                                                                                                                                                                                                                                                                                   | User, later                          |

## 2. Migration from current to new

Decided (user, 2026-12-12): no state migration and no cutover window. The new platform runs in parallel with its own bot and main channel; the user moves to it by simply using it once it is ready.

### Phase 0: build

- Runner and hub as described above, developed and tested against the new bot and its main channel. Unit tests use a fake Discord and a fake Claude (the router's `testkit` shows the approach).
- Exit: parity checklist (section 3) passes on the new bot.

### Phase 1: parallel use

- New work starts in the new main channel; old threads keep running on the router until they finish. Both systems live side by side; nothing on the router changes.
- Shared resources to watch: total live Claude processes (router cap 3 plus runner cap) against RAM and the usage quota; the host-side PR review tasks keep running for both, since the hub only reads GitHub.
- Exit: the user no longer starts work on the router.

### Phase 2: retire the router (user decides when)

- When no router thread is still needed: disable the router's scheduled tasks (a user-approved action at that time), archive the router repository, retire scripts the hub replaced. Nothing is imported; old threads stay readable in Discord. If an old thread must continue, the user starts a new thread on the new platform and points it at the old one.
- Terminal sessions' Discord notices use the old bot's REST API, not the gateway; decide then whether they move to the new bot.

## 3. Parity checklist (from the router's documented features)

The hub plus runner must cover, or the user explicitly drops, each of these before cutover:

- Commands: `!new <title> [in <folder>]`, `!review <url> [text]`, `!rule <text>`, `!sessions`, `!prs`, `!reviews`, `!help`, `!stop`, `!model`, `!close`, `!dump`, `!pause`/`!resume`/`!peek`/`!discard` (keep only if carried over unchanged), `!in`, `!at`, `!remind`, `!schedules`, `!cancel`, `!todo`.
- Behaviour: one session per thread, main channel commands only, allowlisted user only, `allowed_mentions` limited to the user, no messages between receipt and final reply (reactions and typing only), AskUserQuestion as polls, voice transcription, attachment quarantine, rules-change delivery to live and stopped sessions, idle exit after 30 minutes, at most 3 live sessions, reattach after restart, thread status icons, usage-limit notices.
- Board-only additions (new, not parity): live board, PR chips, schedules and to-dos popovers, upload endpoint.

## 4. Open decisions for the user

- None. Next: the user creates the new bot and main channel; Claude opens the first PRs (repository baseline, runner API contract, architecture docs) from forks.
