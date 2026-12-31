# Architecture

Design of the discord-agent-hub platform (hub plus [discord-agent-runner](https://github.com/jewzaam-labs/discord-agent-runner)). Owned by the repository owner (see `.github/CODEOWNERS`).

- **[Design](design.md)** — desktop board, session states, PR and review flow, schedules and to-dos, voice, large files, repositories and review-to-merge
- **[Dependencies and rebuild](dependencies-and-rebuild.md)** — hub versus runner split, dependency direction, what a rebuild needs
- **[Build readiness and migration](build-readiness-and-migration.md)** — decisions before building, parallel platform instead of migration, parity checklist
- **[Claude sessions on k3s](k3s-sessions.md)** — phase 3 design: where the runner lives, reach, credentials, rules, storage, open decisions
- **[Mock](mock/mock.html)** — static desktop mock with invented data; screenshots in [mock/](mock/)
