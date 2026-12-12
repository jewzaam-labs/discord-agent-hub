# discord-agent-hub: relation to the router, dependencies, and rebuilding the laptop

Date: 2026-12-12. Companion to `design.md`.

## 1. Does the hub consume the router, or is it separate?

Separate, with a clean split of responsibilities. Today `discord-router` does two jobs in one process: it is the Discord bot (the single gateway connection, commands, threads, polls, voice) and it is the session runtime (one Claude Code process per thread, detached hosts, idle exit, at most 3 live). The future design (section 7 of the architecture doc) separates them:

| Component       | Repository                                                                                                            | Owns                                                                                                                                                               | Runs where                                                                      |
| --------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| Hub             | `jewzaam-labs/discord-agent-hub`                                                                                      | State and command service, browser board, Discord adapter (the bot's one gateway connection), PR/review feed, schedules and to-dos, the large-file upload endpoint | Anywhere reachable on the home network (laptop now; the Pi or hosted later)     |
| Session runtime | `jewzaam-labs/discord-agent-runner` (name decided 2026-12-12; source is today's `discord-router` reduced to this job) | Starting, stopping and talking to Claude Code processes; streaming their events; nothing about Discord                                                             | Must run on the machine where Claude Code and the source tree live (the laptop) |

Why two projects:

- The Discord bot may hold only one gateway connection in this setup (the router's notes record that a second connection, from the Discord plugin, caused trouble), so exactly one component may be the Discord adapter. That is the hub.
- The runtime is tied to the laptop (Claude Code, credentials, source folders, hooks); the hub is not, and may move to the Pi or to hosting later. Keeping them apart makes that move possible.
- The runtime has a narrow API (start, stop, send message, answer question, interrupt, event stream), so it can be tested and replaced on its own.

Dependency direction (arrows = "calls"):

```
browser board --> hub --> Discord (bot)
                  hub --> GitHub (PRs, reviews, checks)
                  hub --> Pi drop (uploads, in/out folders)
                  hub --> session runtime --> Claude Code CLI --> Anthropic
                                          --> source repos, _claude rules and hooks
```

The hub never runs Claude itself; the runtime never talks to Discord.

## 2. What the current machine needs today

The inventory of the current laptop (accounts, remote access, tools, logins, repositories, scheduled tasks, and the runtime state that is not in git) is kept privately, not in this public repository. Its conclusion drives section 3: rebuilding today is a manual walk through about a dozen steps, most scheduled tasks have no script that recreates them, and runtime state (thread-to-session map, schedules, to-dos, session transcripts) has no backup.

## 3. Rebuild requirements for the future design

What `discord-agent-hub` (and the runtime repository) should provide so a wiped laptop comes back with one script plus the manual logins:

1. **One bootstrap script per machine role** (Windows and Linux): installs or checks the tool list, clones the repositories, restores the `~\.claude` configuration, installs dependencies, registers every service or scheduled task from files kept in git. Safe to run twice.
2. **A secrets checklist, not secrets in git:** the script stops at each missing login (GitHub, Claude, Discord token, drop credential) and says which one; it never prints or stores them.
3. **One state directory** for the hub and one for the runtime, backed up to the Pi on a schedule, restored by the bootstrap. Contents: thread-to-session map, schedules, to-dos, PR pipeline state. Session transcripts belong in the runtime's state and are backed up the same way, so threads can resume after a rebuild.
4. **Health check** that reports each dependency (Discord connected, GitHub reachable, drop mounted, runtime reachable, Claude login valid) and is shown on the board.
5. **Pi side** (upload endpoint and drop shares) has its own setup in `drop-nas` (`setup.sh` exists today); the hub's bootstrap only checks it is reachable.

Order on a wiped machine: OS and accounts, remote access (so the user can reach it), tools, logins, bootstrap script, health check green, then the runtime and the hub start.
