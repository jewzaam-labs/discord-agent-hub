# Operations

## Install

Node 26 (`.nvmrc`). `make install` (`npm ci --ignore-scripts`). Create the Discord bot per [discord-bot.md](setup/discord-bot.md) (config in `%APPDATA%\discord-agent-hub\`: `config.json`, `secrets.env`).

## Configuration

`config.json` holds the four Discord ids plus optional keys (all validated at start):

| Key                                              | Default                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `board.host` / `board.port`                      | `127.0.0.1` / `8443`                                                                                                                                                                                                                                                                    |
| `board.tlsCert`, `board.tlsKey`, `board.origin`  | none; cert and key are required unless dev mode; `origin` is required whenever `drop` is configured (in every mode) and otherwise unless dev mode, and is the only Origin accepted on POSTs                                                                                             |
| `runner.url`, `runner.tokenFile`                 | `http://127.0.0.1:8420`, the runner's `token` file in its per-user config folder                                                                                                                                                                                                        |
| `drop.url`, `drop.secretFile`, `drop.folderRoot` | none (large files then fall back to gzip or a note); `folderRoot` is an optional absolute path, unset by default                                                                                                                                                                        |
| `transcribeCommand`                              | `powershell -File <hub repo>/scripts/transcribe.ps1 -Path {file}` (argv, `{file}` placeholder; wraps local-transcribe, takes a file or a recording folder)                                                                                                                              |
| `quarantineRoot`, `sourceRoot`, `stateDir`       | `C:quarantine` on Windows (the machine's download quarantine), `~/quarantine` elsewhere; `~/source`; `%LOCALAPPDATA%discord-agent-hub`                                                                                                                                                  |
| `fileRoots`                                      | `[<stateDir>/out]` only. `sourceRoot` and the temp folder are not included: list them explicitly to make their files attachable.                                                                                                                                                        |
| `maxLiveSessions`, `quotaFile`                   | 2, none (7-day quota hidden)                                                                                                                                                                                                                                                            |
| `githubUser`, `agentUser`                        | none. The PR feed runs only when both are set (startup prints a warning otherwise); `githubUser` is also the `!dump` PR reviewer                                                                                                                                                        |
| `autoReviewOwners`                               | `["jewzaam-labs"]`: repository owners (case-insensitive) whose PRs the automatic review always covers, so one without a state label yet is Pending `queued`, never `manual-review`. For any other owner only a state label (or the legacy `automated-review` label) shows it is covered |
| `bumpSourceOwners`                               | default `autoReviewOwners`: repository owners (case-insensitive) a `Source:` line may name, see "Bump PRs" below; unlike `autoReviewOwners` it does not touch PR classification                                                                                                         |
| `bumpAuthors`                                    | none (off): GitHub logins (case-insensitive; a CI bot looks like `app-name[bot]`) whose PRs may inherit a thread from their `Source:` lines, see "Bump PRs" below                                                                                                                       |
| `prOwners`                                       | `[githubUser, agentUser]`: users or organizations searched for PRs (add organizations such as `jewzaam-labs` here)                                                                                                                                                                      |
| `reviewScriptsDir`                               | the vendored `scripts/` folder (holds `pack-findings.ps1`; `!review` fails with a clear error if it is missing)                                                                                                                                                                         |
| `memoryScript`, `registryScript`                 | `<sourceRoot>/memory/scripts/memory.ps1`, `<sourceRoot>/_claude/tools/registry.ps1` (named in the `!dump` prompt; when set here, `!dump` first checks they exist)                                                                                                                       |
| `handoffDir`                                     | `<sourceRoot>/work/handoff`                                                                                                                                                                                                                                                             | Folder for the handoff notes `!compact` makes (absolute path; named in the prompt, the session writes, commits and pushes the note)                                                                                                                                                                           |
| `autoCompactPct`                                 | `70`                                                                                                                                                                                                                                                                                    | Context percent at which a finished turn starts `!compact` by itself (0 = off); at most once per thread per 30 minutes, only when the session has no background tasks or queued messages. Pair with `disableAutoCompact: true` in the runner's `config.json` so claude's own auto-compaction does not race it |
| `idlePrepMinutes`, `idlePrepMinContextPct`       | `50`, `30`                                                                                                                                                                                                                                                                              | Idle prep (see below): minutes a thread must be idle since its last turn ended before it is dumped and compacted (0 = off), and the minimum context percent                                                                                                                                                   |
| `questionTimeoutMin`                             | `30`                                                                                                                                                                                                                                                                                    | Minutes an agent's question to the owner stays open (integer 1..30; anything above 30 is refused at start). See [Question timeout](#question-timeout)                                                                                                                                                         |

After every `!compact` (manual or auto) the resume message tells the session that compaction removed the detailed rules, lists the rules files that exist (the configured `rulesFiles`, absolute paths), tells it to read them before anything else and says why (they are the owner's standing instructions), then points it at the handoff note.

### Question timeout

Every question an agent asks (AskUserQuestion) expires: the hard cap is 30 minutes (`QUESTION_MAX_MS` in `src/service/types.ts`), the default is 30, and `questionTimeoutMin` (1..30) lowers it. Code that is handed a larger value clamps it to 30 and logs `question timeout above the 30 minute cap, using the cap`. Before this, nothing in the hub or runner closed a question: the runner waits for the control response without a limit, the hub had no timer, and only the Discord adapter had its own timer (1 hour, then it answered `(no answer: the question timed out)`; a Discord poll also ends by itself after its 24 hour duration, answering `(poll ended without a vote)`). The adapter timer is now only a backstop at the same 30 minutes.

When a question arrives the hub stamps `expiresAt` on it, starts a timer keyed by the request id and shows the deadline: on the board card ("Answer within 24 min", updated every minute, amber in the last 5 minutes) and in Discord ("This question expires at 15:42 ET."). At the deadline the hub, in order: marks the board card expired (greyed, "Expired: no answer in 30 min"), removes the thread's waiting state (the thread title icon and the board's asking state return to normal), closes the Discord poll, posts `(question expired: no answer in 30 min)` in the thread, and releases the session by calling the runner's `POST /v1/sessions/{key}/answer` with `{requestId, expired: <message>}`. The runner denies the AskUserQuestion tool request with that message, which the model reads as the tool result: "The owner did not answer within 30 min, so the question expired. Do not wait for an answer and do not ask the same question again; continue with your best judgement, or finish and say what was left undecided." A runner without that route answers 400; the hub then answers the question normally with that same text as the answer to each sub-question. If the runner is unreachable at the deadline, the card still expires and the hub repeats the call when the runner next reports the session (or after a runner re-list).

An answer that arrives after the deadline (board, Discord) is refused, never delivered late; the board shows "This question expired". The deadline is kept in the question's chat card, so after a hub restart the timer is re-armed from the original `expiresAt`, and a question already past the cap is expired when the hub starts. The session prompt (`systemPrompt()`, also used for the compaction re-hand) tells the session: questions expire after N minutes (max 30), ask only when truly blocked, keep working on what does not depend on the answer, never ask twice. Test override: the environment variable `HUB_QUESTION_TIMEOUT_SEC` (seconds, still capped at 30 minutes) is read when the hub starts; `scripts/question-timeout-check.mjs` uses it.

What a new session is handed is the `appendSystemPrompt` of the session PUT (`systemPrompt()`: thread name and id, working folder, the `[[quiet]]` and AskUserQuestion rules, the inlined rules files, the file-sharing hint, the thread folder). A compaction removes it from the context, so at the start of each `!compact` (manual or auto), before the `/compact`, and again before the resume message, the hub rebuilds that exact text with the same builder into `<stateDir>/session-prompts/<thread id>.md` (owner-only, overwritten). The dump prompt makes the handoff note start with `First action after compaction: read <that file>, then the rules files`. The `/compact` focus and the resume message both tell the session to read that file in full first, then the rules files, then the handoff note. A `/compact` typed in the thread (sent as a normal message) starts the same resume step when its turn ends, without a dump or handoff note. Not text, so unaffected by a compaction (same claude process): model, working folder, runner environment. Not covered: a hub restart in the middle of a sequence abandons it (the sequence lives in memory), and claude's own auto-compaction, which the runner does not report as an event; keep `disableAutoCompact: true` in the runner config so the hub's `autoCompactPct` is the only one.

The dump reply is not posted to the thread. It must end with a `PRS:` line (`PRS: none`, or `PRS:` followed by one markdown link per PR the dump opened or changed). The hub relays any PR URL in the dump or compaction reply (anywhere in it, not only after `PRS:`) to the thread as one message `PRs from the compact sequence:` and nothing else of the reply, skipping PRs already on the board. That message registers the thread as the PR's owner; without it dump PRs land in the generic bucket.

## Run the hub

`node src/main.ts` (HTTPS only; it refuses to start without `board.tlsCert` and `board.tlsKey`). Open the board, press "Request sign-in", pick the matching code in the Discord message. `!signin` (owner) clears a sign-in lockout, resets the per-hour request counters and reserves a slot so the next request is accepted even while other requests are open; `!signout-all` ends all board sessions (open event streams close at once).

Flags: `--config-dir <dir>` (config folder, default `%APPDATA%\discord-agent-hub`), `--port <n>` (overrides `board.port`), `--dev-insecure-loopback` (plain HTTP on 127.0.0.1 for development only; never expose it), `--discard-corrupt-sessions` (see below), plus the logging flags below.

Board sign-ins are kept in `sessions.json` in the state folder. At start every valid record is recovered; invalid records are skipped and logged (count and position, never content). If the file cannot be read or parsed as a whole, the hub refuses to start with an error naming the file, and leaves it untouched (no copy or backup is made). Repair or remove the file, or start with `--discard-corrupt-sessions` to continue with no sessions: the file is not touched until the next save, which overwrites it, so copy it first if you want to keep it.

### HTTPS on a private network (tailnet)

The board is HTTPS only. On a tailnet without public certificates, issue one from a private CA:

1. `sh scripts/make-cert.sh <tailnet DNS name> [tailnet IP ...]` (Git Bash on Windows). The first run creates the CA in `<config folder>/tls`; later runs reuse it and reissue only the board certificate (valid 397 days), so re-run before it expires. The CA only covers the parent domain and IPs it was made with: a run with another domain or a new IP stops and says to recreate the CA, so list every IP the first time.
2. Put the printed `board.tlsCert`, `board.tlsKey` and `board.origin` into `config.json`, and set `board.host` to the tailnet IP so only tailnet devices reach it. Do not use `0.0.0.0`: it binds every interface, including the LAN and any public address. Optionally also limit the port to the tailnet range in the host firewall (Windows: an inbound rule for the port with remote address `100.64.0.0/10`).
3. Install `ca.crt` as a trusted root on every device that opens the board (Windows: Trusted Root Certification Authorities; iPhone: install the profile, then enable full trust in Settings > General > About > Certificate Trust Settings; Android: Settings > Security > Encryption & credentials > Install a certificate > CA certificate). Not verified on every platform here.
4. Restart the hub and open `https://<tailnet DNS name>:<board.port>`.

The CA is limited (critical name constraints) to names under the board name's parent domain and the given IPs, valid 5 years. The parent must have at least two labels (`example.ts.net`, not `com`), and a parent outside `.ts.net` gets a warning, since the CA can then sign any name under it; `ca.key` still never leaves the hub machine. A CA made by an earlier version of the script has no constraints: the script refuses to reuse it; delete `ca.crt` and `ca.key`, re-run, and replace the trusted CA on each device.

### Logging flags (hub and drop)

Both processes log one line per event to stderr: `<ISO timestamp> <LEVEL> <logger name>: <message> key=value ...` (levels DEBUG, INFO, WARNING, ERROR, CRITICAL; logger names `hub`, `hub.runner`, `hub.discord`, `hub.web`, `drop`, ...).

- `--debug`: show DEBUG. `--quiet` / `-q`: only WARNING and above. `--debug` wins over `--quiet`.
- `--log-file <path>`: write all log output to this file instead of stderr (appended, owner-only, `~` expanded, made absolute; the file is created on the first line written, so `--dryrun` creates none; on POSIX mode 0600, on Windows a user-only ACL; if the file cannot be secured or written, the line goes to stderr instead and the process keeps running).
- `--dryrun`: read and validate the configuration (and, for the hub, the Discord token file), print `[DRYRUN] ...` and exit 0 without listening, creating folders or writing state. The daemon has no other side effects to preview.
- A crash (uncaught exception or unhandled rejection) is logged with its stack at CRITICAL/ERROR, the hub shuts down, and the process exits 1.
- Runner, drop and Discord up/down transitions are logged once per change (`runner down`, `runner up`, ...); a failing runner probe also logs its error, at most once a minute per distinct failure.

### Board uploads

Board uploads are saved under `<quarantineRoot>/hub-upload-<thread>/`. A handle is single-use: it is consumed when the message is sent, and the file stays so the session can read it later. A file whose handle is evicted unused (more than 2000 outstanding handles) is deleted. The browser sends a file through the hub up to 19 MiB. Above that it gzips the file and uses the hub if the result fits; otherwise it uploads straight to the drop with a short-lived token (an error says so when no drop is configured). At hub start, entries in every `hub-*` directory directly under `quarantineRoot` (uploads, review checkouts, Discord attachments) untouched for more than 30 days are removed, and so are directories left empty and old; the working folder of an open thread (a review checkout) is never touched.

### Files from sessions on the board

A session sends a file with a `[[file:<absolute path>]]` line in its final reply. The hub checks the path against `fileRoots` (default `<stateDir>/out`), the allowed types and the deny list, attaches the file in Discord, and records it on the board message. The file is copied once, at send time, to `<stateDir>/out/chat-files/<thread>/f-<random>/<name>` (owner-only); Discord is sent that copy and the board message records its path, so a session that later overwrites or deletes the original does not change what the board (or Discord) shows for the earlier message. Validation (roots, type, deny list, size) runs on the original before the copy. The board serves a recorded path only if it resolves inside that thread's snapshot folder; any other path (records from before snapshots exist, or a copy that failed and was logged as a warning) goes through the old check against `fileRoots` and the deny list. Snapshots live as long as their chat message: when the 200-message chat ring drops a message, or a thread's history is dropped (thread deleted, review thread closed), its snapshot folders are deleted too (closing or archiving a thread keeps its history and snapshots). Files over 20 MiB still go to the drop (or gzip) and are not snapshotted. The board shows a chip per file: images as thumbnails, everything else as a link that opens the file in a new tab plus a download arrow (`?dl=1`).

`GET /api/file/<threadId>/<messageId>/<n>` serves it (session cookie required; the path is re-checked on every request, never taken from the URL). Types: png jpg gif webp txt md log json pdf mp4 open inline; csv zip gz download. All responses are `Content-Security-Policy: sandbox` and `nosniff`; one byte range is supported (phones need it for video). Files over 20 MiB are not served (they live in the drop).

A 404 carries a JSON `error` saying why: no such message (history trimmed), no file with that number, the file was deleted or moved, it is now outside the allowed folders or on the deny list, its type cannot be served, or it is over 20 MiB. A file refused at send time (outside the roots, wrong type, secret-looking name, empty, over the message total) is named in the reply text as `(not attached: <name>: <reason>)`, on the board and in Discord.

### Board read state and settings

The hub keeps the owner's board settings (chat width, model colours, the scale the image viewer opens at) and read markers in `prefs` inside `<stateDir>/hub.json` (same atomic, owner-only, debounced write as the rest of the state), so they follow the owner across browsers and sign-ins. The browser's localStorage is only a cache; a hub with no saved settings adopts the first browser's. Routes (all need a session; POSTs check the origin): `GET /api/prefs`, `POST /api/prefs` (`{width?, colors?, unreadOnly?, imageScale?}`, known keys only, colours `#rrggbb`, `imageScale` one of `fit`, `actual`, `last`), `POST /api/read` (`{threadId, upTo, force?}`; `upTo` is a message id or null for nothing read; markers only move forward unless `force`). Changes are pushed to every open board as the SSE event `prefs`; unread counts are `unread` in the board state.

Rule: a thread is read while it is open in a visible tab, up to its last message (not when held with "Mark unread from here" on a message, until the owner leaves the thread). Only assistant, question and system messages can be unread. Opening a thread with unread messages puts a "New" line above the first one and scrolls to it. A thread never opened has everything unread. Read markers are board-only: no Discord command. A marker is dropped when its thread closes.

### PR chips: freshness and manual refresh

The hub polls GitHub for the PR chips once a minute (see the PR feed section below: small requests, about 2-3 GraphQL points per steady-state poll) and again right after a board action that changes a PR (dismiss, restore). A PR that merges or closes drops out of the next poll's open list and leaves the chips with it; nothing else keeps it (the `!pr-owner` mapping only decides which thread a listed card belongs to). The hub also tells the authoring thread "PR ... was merged" from that same poll, so there is no separate message to hook a refresh on. A failed poll (gh error, rate limit) keeps the last good chips and turns the refresh button red (see below); `!prs` appends the error.

Refresh now: the circular-arrow button next to the PR chips in the board's top bar (on a phone: "Refresh pull requests" at the top of the Owner menu), or `!prs refresh` in Discord. Both call `POST /api/prs/refresh` (board session required, like the other board actions) or the same hub method, which polls and returns when the poll is done: `{ ok, throttled, updatedAt, error }`. Concurrent requests share one poll; a request that arrives while a poll runs (the timer's too) waits for it, and one within 5 seconds of the last poll's start starts none; both return `throttled: true` with the current state. There is no other rate-limit guard: the 5-second gap and the one-minute timer are the budget. The tooltip shows "Updated hh:mm:ss" (the last successful poll). If a merged PR stays listed right after a refresh, GitHub's search index lagging behind the merge is a possible cause (not verified here); refresh again.

### PR feed: cost model, tiers, retries, error indicator

Why: the first version asked GitHub for everything about 60 PRs in one query (100 check contexts, 30 review bodies, 30 threads, and a timeline per PR). It took 10-11 s when it worked and GitHub answered `502` to it most of the time (measured 2026-12-24: 3 of 3 calls failed with `HTTP 502` after ~11.7 s). Now a poll is several small requests, sent one after the other (`ghFetch` in `src/service/prs.ts`):

| Tier | Request                                                                                                                                                                                                                                   | When                                                                                                                | Fields                                                                                                                                                                     |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | one search per kind (review requested of the owner, authored by the agent), 50 PRs a page, `sort:updated-desc`, `archived:false` (PRs of archived repos never show; one archived while open drops out silently, not as merged), all pages | every poll                                                                                                          | id, number, title, draft, labels, head, updatedAt, reviewDecision, queue/auto-merge, author, requested reviewers, the last commit's check contexts (50)                    |
| 1b   | merge state (`mergeable`, `mergeStateStatus`), 20 PRs per request, by node id                                                                                                                                                             | when head or updatedAt moved, else every 2 min (the base can move alone)                                            | GitHub computes these on demand: ~3 s of a 20-PR page, so they are asked apart                                                                                             |
| 2    | review bodies (last 30), review threads (last 30), review-request timeline, 4 PRs per request, at most 6 requests a poll                                                                                                                  | per PR, only when head or updatedAt moved, or its detail is 15 min old (resolving a thread need not move updatedAt) | what the classifier needs: newest agent review and its commit, findings (headers in the body plus open threads), each author's latest decisive review, everyone ever asked |

The cache (details, merge state, the last list of each search) lives in memory in the hub: a restart reads every open PR's detail again once (about 6 requests for 24 PRs, 40 s). A merged or closed PR leaves the caches with the next poll. A PR whose detail has never been read is left out of the chips until it is (never shown half-classified). Classification is unchanged: `classifyPr` gets the same `RawPr` as before (tests compare the tiered result with `toRawPr` on the full PR; the truth table below is untouched). Measured poll, 24 open PRs: cold 13 requests, 41 s, 120 KB; steady state 2-3 requests, 4-9 s, ~50 KB, 1 GraphQL point per search page (`rateLimit { cost }`).

Retries: each request is retried twice, after 1 s and 3 s (each jittered +-25%), on `HTTP 502/503/504`, a truncated or empty JSON body, `ECONNRESET`/`ETIMEDOUT` and a timeout (30 s a request). Auth errors and other 4xx are not retried. A rate limit (HTTP 403/429 with `retry-after`, `x-ratelimit-remaining: 0`, or a GraphQL `RATE_LIMITED` error) is not retried: the feed stays away for the time GitHub gives (`retry-after`, or until `x-ratelimit-reset`). There is no cap on open PRs: a search follows `hasNextPage` until done (before, 20 x 2 pages = 40 per kind, in no set order). Only a runaway bound of 20 pages (1000 PRs) per kind exists; past it the list is flagged incomplete (a log warning, and `!prs` says so), not an error and no backoff. A cold start with many PRs reads tier 2 at 24 PRs a poll, newest first, so it converges over a few polls (not an error; PRs without detail are not listed until read). A search that fails on any page keeps that kind's previous full list, so a partial list never replaces it and no PR looks merged or closed because of it. `!prs` stays under Discord's 2000 characters and ends with `+N more (see the board)` instead of being cut. A failure after the retries keeps the progress: a failed search keeps that search's last list, a failed detail keeps the old detail; the poll then counts as failed (partial) but the chips are updated with what arrived. Both searches failing fails the poll and keeps the old chips.

Polling: the timer polls every 60 s; after a failed poll the next timer poll waits `60 s * 2^failures` (2, 4, 8 min, at most 10 min), or the rate-limit time if longer, and everything resets on the first complete poll. A manual refresh and a board action poll at once whatever the backoff.

Error indicator: the board state carries `prsError`, `prsFailures` (consecutive failed polls), `prsFailingSince`, `prsNextTryAt` and `prsUpdatedAt`. While `prsError` is set or the last complete poll is over 3 minutes old, the refresh button is tinted muted red (`#d9726b`) and its tooltip says what failed ("GitHub returned 502"), since when and how many polls, which time the chips' data is from, when the next try is, and that a click refreshes now. On a phone the "Refresh pull requests" entry of the Owner menu turns the same red and shows the same text as its second line. A single failure that a retry fixed inside the poll shows nothing. The chips themselves are not dimmed.

Reading the log (`hub.prs`): a failure is logged at warn as `failed 12x in a row since 09:13: <why>; next try 09:23`, the first one at once and then at most once a minute while it repeats (so a long outage shows its length), and `recovered after 12 failed poll(s)` at info. `!prs` also appends the last error. No `failed` lines and no red button = fine.

Check: `PW_DIR=<dir with node_modules/playwright-core> node scripts/pr-stale-check.mjs [shotDir]` (throwaway dev hub with a stub feed on port 18481; not part of `make check`): healthy button, two failed polls turn it red with the full tooltip, one success clears it, the phone Owner entry is red with its explanation and the phone top bar is unchanged.

### Bump PRs: the `Source:` line contract

A CI-opened bump PR (for example `bot/bump-<image>` in `setup-k3s`) puts one line per source commit it carries in its body, exactly `Source: <owner>/<repo>@<40-char lowercase hex sha>`, the newest last. The hub only trusts a PR whose author is listed in `bumpAuthors` (config.json, array of logins compared case-insensitively; CI bots look like `<app-name>[bot]`; default empty = the feature is off; a PR with no author is ignored) and only `Source:` repos whose owner is in `bumpSourceOwners` (default: the value of `autoReviewOwners`; a separate list because `autoReviewOwners` also decides how unlabelled PRs are classified). The hub reads these lines in tier 2 (the PR body), asks `GET /repos/<o>/<r>/commits/<sha>/pulls` through `gh api` (once per commit, cached; an empty answer is asked again after 15 minutes; at most 6 lookups a poll, a failed one is retried by a later poll and is not a poll error) and gives the bump PR to the thread of the newest line whose source PR is registered in `prOrigin`, with the merge/close notice on (`prEnd` = notify). An explicit registration (`pr-create`, `!pr-owner`, first mention) is never overridden; an inferred owner follows body edits (a newer line moves it). Other lines are ignored; no match leaves the PR in the generic bucket. `prOrigin` entries are never pruned (merged or closed PRs keep theirs), so the notice still finds its thread.

### Review checkouts

`!review <PR url>` opens no thread and checks nothing out: it adds the GitHub label `automated-review` to the PR (creating the label in the repo first when missing), which opts the PR in to the machine's automatic review (about 10 minutes, once the PR is not a draft). Remove the label to stop. The rest of this section is about repository and `/tree/<branch>` URLs.

`!review <repo or /tree/<branch> url>` clones into `<quarantineRoot>/hub-review-<repo>-<id>/`. The checkout is deleted when its thread is closed (`!close`) or forgotten (thread deleted in Discord), and when a re-run of the same review replaces it. Only direct children of `quarantineRoot` named `hub-review-*` are ever deleted. They are covered by the same 30-day start-up sweep unless an open thread still uses them.

### Thread list order

The left list is one list in the owner's order (`order` in `hub.json`, set by drag and drop or the row menu: Rename, Open in Discord, Move to top, Move to bottom, Close). Rows never move on their own; a new or reopened thread goes to the top, a closed one leaves, and open threads missing from the stored order are appended newest first. The "show only unread" toggle (`unreadOnly` in the board settings) keeps unread threads and the open one. Open in Discord needs `guildId` in the Discord config.

### Quota hold

A thread with an auto-pause setting (row menu: 5h, 7d, both; `!quota`) is held when a gated quota window is over, that is, more of the quota is used than of the window's time has passed. Messages queue while it is held. A held thread is released only when every gated window has at least 30 minutes of headroom (time elapsed minus quota used, as a share of the window: 10 points for the 5-hour window, about 0.3 points for 7 days). Without the buffer the thread was released at the pace line, started working and was held again within minutes. The held state is stored per thread (`quotaHeld` in `hub.json`), so a restart neither releases early nor holds a running thread; a missing window or unknown reset counts as green. Setting a thread to Never releases it at once.

### Idle prep (compact before the cache expires)

Global switch: board Owner menu ("Idle prep", On/Off, desktop and phone) or `!idleprep on|off`; see the upgrade note below. `idlePrepMinutes: 0` still disables it entirely.

Anthropic's prompt cache keeps a session's context warm for about an hour after its last turn; the first turn after that re-writes the whole context at full price, which is expensive on a large one. So the hub, on its 60 s tick, takes a thread that has been idle for `idlePrepMinutes` (default 50, 0 = off) since its last turn ended, with at least `idlePrepMinContextPct` (default 30) context, and runs the `!compact` sequence while the cache is still warm: a dump (opening with a triage, so a thread with nothing new since `lastDumpAt` writes one line), a handoff note, and `/compact`. The resume message is not sent: it is stored (`pendingHandoff`) and goes in front of the next message of any kind to that session (owner message, held flush, notices, thread messages, PR notices), once. Dump PRs are opened through `scripts/pr-create.mjs --end silent`. The thread shows no context percentage on the board until then (`prepped`); the only trace is a quiet board line (not unread, nothing in Discord).

It does not run for a thread that is running, has background tasks, queued input or an open question, is paused or quota-held, is already compacting, or was prepped since its last activity; nor when the 5-hour quota (the main window if the plan has none) is on course to run out; nor once the cache is gone anyway (idle for more than `idlePrepMinutes` + 10 minutes). A failure or abandon is not retried until the thread has new activity. The end time of the last turn and the flags are persisted, so a restart does not start a burst; a thread with no recorded end time counts as just ended. 50 minutes leaves ten for the sequence itself. `!compact` and `!dump` by hand work as before and also record `lastDumpAt`.

Upgrade note: idle prep is on by default (the owner's choice), so an existing install starts prepping idle threads after the restart that loads this version. Switch it off with the board Owner menu ("Idle prep", On/Off) or `!idleprep off` (`!idleprep` shows it; kept in `hub.json` as `idlePrep`, absent = on): no new run starts, a running one finishes. Set `idlePrepMinutes: 0` in `config.json` to disable the feature entirely.

### Closed threads

`!close` (or Close on the board) ends the session, archives the Discord thread and drops its schedules and to-dos, but keeps the thread record, its board chat history and the Claude session id. Reopen it with the board search (🔍, by thread name; closed threads are listed too) or by posting in the archived thread in Discord: the hub unarchives it and the next message resumes the same Claude session (`--resume`). If the runner refuses the old session (its transcript is gone), a new session starts and the thread says so. Threads closed without ever running a turn, review threads (their checkout is deleted) and threads deleted in Discord cannot be reopened; their records are dropped after 30 days.

## Voice recordings

A board voice recording is sent to the hub in pieces while it is recorded (`POST /api/voice/part`), and `Done` (`/api/voice/finish`) transcribes the whole recording in one `scripts/transcribe.ps1` pass (local-transcribe, look-back context across pieces).

- **On the hub:** the pieces live in `<quarantineRoot>/hub-voice-<thread>/<recording id>/` until the message is delivered, then the folder is deleted. A failed transcription keeps the audio: the board's recovery dialog calls finish again, which retries.
- **Download while it waits:** a voice bubble that is still `transcribing…` (or failed) shows `⬇ audio` (`GET /api/voice/audio?threadId=&rid=`, same session as the board): the recording as it is, with no re-encode. Parts of one container are joined with ffmpeg `-c copy` (cached in the recording folder, rebuilt when more parts arrive); a recording in mixed containers comes as a zip of the parts. The link disappears when the message is delivered or discarded, because the folder is deleted then.
- **Voice chip count:** every thread row (and the Hub (main) row) shows a microphone chip with `voice: n` from the board snapshot (`voice` = n, `voiceRecording` = the part of it being recorded now). n = recordings whose finish was called and that are not yet delivered, failed or discarded (including ones still waiting for parts, and one-shot `POST /api/voice` uploads) + one per recording a browser is making now. A recording counts from its start: the board calls `POST /api/voice/start?threadId=&rid=` when it starts and every 30 s (also while paused), and `POST /api/voice/stop` when it is cancelled or could not be sent; a part upload also counts as a ping. Finish and drop end it at once; with no ping for 90 s it expires (a 15 s timer republishes). The same rid is counted once when it moves from recording to transcribing. A failed recording kept for retry is not counted (its `⬇ audio` link stays); the 6 h sweep removes whatever is left. Pings are limited to 120 per minute per session. State is derived from the hub's live records, so it survives a board reload; it does not survive a hub restart (a recording being transcribed then is lost anyway). Check: `PW_DIR=<dir with playwright-core> node scripts/voice-chip-check.mjs [shotDir]` (throwaway dev hub on port 18464, fake transcriber; not part of `make check`).
- **On the browser:** every piece is also kept in the browser's storage until the hub confirmed it, and the piece being recorded is saved every 5 seconds, so a crash or a closed tab loses at most the last few seconds.
- **Deleted after 6 hours idle:** a recording nobody finished (no new piece and no `Done` for 6 h) is deleted from the hub, and its bubble says `recording abandoned`; leftover folders from an earlier run are swept the same way. The copy in the browser is not touched: its recovery dialog still offers it.
- **Limits:** 25 MiB per piece, 3000 pieces and 2 GiB per recording; 6 new recordings per thread per 10 minutes.

## Run the drop endpoint (Pi)

`node src/drop/main.ts [drop.json] [--dryrun] [--debug] [--quiet|-q] [--log-file <path>]` (see [Logging flags](#logging-flags-hub-and-drop)) with the root folder (`in\`, `out\`), secret file (same secret as the hub's `drop.secretFile`, at least 32 characters), TLS cert/key and allowed board origin. It refuses plain HTTP unless `devInsecureLoopback` is set. The board uploads with a Bearer token from the hub, so it needs no cookie. The cookie-based list and download routes are not used by the board; only they need the board and the Pi on the same registrable domain (SameSite=Strict).

**Upgrade note:** the drop command line is now strict. An unknown flag fails with `unknown argument: <flag>` and a second positional argument fails with `unexpected argument: <arg>` (earlier versions ignored them), and the process exits instead of starting. Before upgrading, check the launcher command line (service definition, scheduled task, systemd unit) and remove anything other than the optional `drop.json` path and the flags above.

The board's large-file upload sends no sha256: the drop hashes the stream while receiving and returns the digest (the single-use, origin-bound, size-bound token still gates the upload; the hub's own `put` tokens carry the hash and the drop verifies it).

`!signout-all` and board sign-out do not reach the drop: a drop session cookie is a signed, stateless token and the drop holds no hub state. Its lifetime is therefore `sessionTtlMs`, default 5 minutes (the read token's lifetime), so a signed-out device keeps read access to listings and downloads for at most that long. Lower `sessionTtlMs` to narrow the window; raising it widens it.

`drop.json` keys (default `%APPDATA%\discord-agent-hub\drop.json`):

| Key                   | Default                                                                           |
| --------------------- | --------------------------------------------------------------------------------- |
| `root`                | required: contains `in` and `out`                                                 |
| `secretFile`          | required: at least 32 characters                                                  |
| `host`                | required unless `devInsecureLoopback` (then `127.0.0.1`)                          |
| `port`                | `8443`                                                                            |
| `tlsCert`, `tlsKey`   | required unless `devInsecureLoopback` (which cannot be combined with TLS)         |
| `allowedOrigins`      | required: non-empty array of board origins                                        |
| `freeFloor`           | `0.1`: refuse an upload that would leave less than this fraction of the disk free |
| `uploadRate`          | `{ "max": 20, "windowMs": 60000 }` per thread                                     |
| `sessionTtlMs`        | `300000` (5 minutes): how long a drop cookie outlives sign-out, see below         |
| `devInsecureLoopback` | `false`: plain HTTP on 127.0.0.1, development only                                |

## Dev mode

`node testkit/dev-main.ts [--config-dir <dir>] [--port N]` binds 127.0.0.1 over plain HTTP (default port 8443), uses the in-memory fake runner and no Discord. Without `--config-dir` it creates a fresh temp folder for config.json and the state folder, and prints its path. With `--config-dir` it reads that folder's config.json and writes the hub store, rules, chat and sign-in sessions under its `stateDir`: never point it at the live hub's config folder. This is the only plain-HTTP mode. Never expose it.

## Troubleshooting

- 401 on the board: sign in again; sessions last 7 days from sign-in, with no idle sign-out.
- Sign-in locked: send `!signin` in Discord.
- Messages arrive empty in Discord: Message Content intent is off.
- Runner offline chip: check the runner and `runner.url` / token file.
- Run `npm run check:discord` to validate bot setup.

## Claude login alerts

The hub posts to the Main thread in these cases. The patterns for session errors are `AUTH_ERROR_PATTERNS` in `src/service/auth-alert.ts`.

- **Login expired:** a session turn failed with a login error ("Failed to authenticate", "Please run /login", "authentication_failed", ...), or the check below says logged out. One message, repeated every 6 hours while it lasts, then "Claude login works again." (a successful turn, or the check seeing a login again after a logged-out result).
- **Heads-up:** one minute after start, then every 6 hours (every hour when logged out, when the check fails or when the login ends in under 2 days), the hub runs `claude auth status --json` (`claude` from PATH; the hub does not know the runner's executable) and reads only `loggedIn` and `loginExpiresAt`; email and organisation are dropped and the output is never logged. When the login ends within 7, 3 or 1 days it says "Your Claude login ends on <date>"; each threshold is sent once per expiry (kept in the hub state file, so a restart does not repeat it).
- **Check failing:** if the check itself fails (timeout, no JSON) 3 times in a row, one message says so; a single failure only goes to the log.

Fix, on the laptop: 1. start a `claude` session in a terminal; 2. run `/login` and choose the subscription; 3. copy the login URL to your own machine and sign in there; 4. paste the code it gives you back into the console. Never post the code anywhere. A one-year token (`claude setup-token`) exists but is not set up: it cannot read usage data, which the quota chip needs.

## Notices the hub sends

From the PR feed (one poll per minute, no extra request per PR), each once, to the session of the thread that opened the PR (`prOrigin`) as `[automated, ...]` raw input. Only PRs the hub tracks (the owner follows them), dismissed ones included (dismiss only keeps the automatic review off). This replaces `pr-review-notify.ps1` on the laptop; switch that task off.

| Notice                                 | Fires                                                                                                                                                                                                                                    | Key (once per)           |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| Automated review found issues          | label `findings` and a review at the head; Discord post plus the session                                                                                                                                                                 | PR and head              |
| Automated review failed                | label `error` with the error status at the head; Discord post plus the session                                                                                                                                                           | PR and head              |
| Draft, no reviewer, idle 15 min to 3 h | the session is told to mark it ready and request the owner                                                                                                                                                                               | PR and head              |
| Draft, no reviewer, idle 3 h or more   | the session and a post with a mention in the owning thread (Main when unknown)                                                                                                                                                           | PR and head              |
| Merge conflict                         | session                                                                                                                                                                                                                                  | PR, head and base commit |
| Behind the base, not conflicting       | session; not when the base branch has a merge queue (looked up once per repo and branch, cached 6 h; unknown = no notice)                                                                                                                | PR and head              |
| Failing CI at the head                 | a check or status that failed, timed out or failed to start; `automated-review*` is ignored; session                                                                                                                                     | PR and head              |
| The owner requested changes            | session, with the review link                                                                                                                                                                                                            | review id                |
| Merged                                 | the PR left the open list and GitHub reports it MERGED; session                                                                                                                                                                          | PR                       |
| Closed without merging                 | the PR left the open list and GitHub reports it CLOSED, not merged (the lookup is the only evidence; a failed lookup retries, a PR missing from a partial list is never read as closed); session: "PR <url> was closed without merging." | PR                       |

A session-only notice is recorded only after the session was told; with no live session, or a failed send, it is retried on later polls. A notice with a user post (the 3 h draft note) is recorded once the user post succeeded (a failed user post is retried); its session copy is best effort and is not retried, so the owner's post is never repeated. The dedupe keys are persisted (`findingsNotified`, `errorNotified`, `healthNotified` in `hub.json`, 500 each). A list that is absent in `hub.json` (first start after an update) only records what matches now, so old conflicts are not announced. Session texts are hub text only: check names and branch names from GitHub never reach the agent session, and the PR link is rebuilt from the repo and number.

## Inject folder (notices from local automation)

Machine tools outside the hub (the PR notifier) deliver a notice to a thread by writing `<stateDir>/inject/<id>.json` (write `<id>.json.tmp`, then rename; `.tmp` files are ignored): `{"threadId": "<thread id>", "text": "<1-8000 chars>", "from": "<short name>", "forUser": false}`. Write only while `<stateDir>/inject-ready` exists; the hub creates it at start and removes it at stop. Files are read at start and every 30 s, then deleted (also when invalid, unknown thread or closed thread; a warning without the text is logged). Default: the text goes to the session as raw input prefixed `[automated, <from>] ` and shows as an `inject` chat entry. `forUser: true`: the text is posted in the thread with a mention and shown as a `system` chat entry; the session does not see it.

### PR creation wrapper and merge notices

Sessions create PRs with `node <hub>/scripts/pr-create.mjs --end notify|silent [--thread <id>] -- <gh pr create args>` instead of `gh pr create`. `--end` is required: `notify` (the default behaviour) tells the owning thread when the PR is merged or closed without merging, `silent` only adds a dim board entry in that thread (`PR <url> was merged (not sent to the thread)`, never sent to the session, no turn, no quota). Other notices (findings, errors, CI, conflicts, changes requested) are unaffected. The thread is `--thread` or `$HUB_THREAD_ID`, which the runner sets for every claude session it starts (the thread id; child processes inherit it). The wrapper runs `gh pr create`, prints its output, then writes `{"op":"pr-register","key":"owner/repo#n","threadId":...,"end":...}` to `<stateDir>/inject/` (`$HUB_STATE_DIR` or the default state dir; same owner-only folder and 30 s poll as below, so only the local user can register). That sets the owner (explicit beats the first-mention rule) and the preference, stored as `prEnd` in `hub.json`. With no thread or no running hub it warns and prints the manual fallback; the exit code is gh's. By hand: `!pr-owner <PR> [here|main|thread id] [silent|notify]`. To change already registered PRs, several at once: `node <hub>/scripts/pr-register.mjs --end notify|silent [--thread <id>] -- <pr url> [<pr url> ...]`. It sends the same `pr-register` op; without `--thread` the current owner is kept (the op may omit `threadId`; the hub refuses it for a PR with no owner), and a PR with no owner and no `--thread` is refused in the script. It reads `hub.json` read-only and prints `PR | owner before | end before | owner after | end after` (unset end shows as `notify (default)`; "after" is what was submitted, applied by the hub on its next poll, ~30 s). Like pr-create, it clears the bump-inferred flag.

### Thread-to-thread messages

A thread's session sends a self-contained brief to another thread; the reply comes back later the same way. Inside a session (`HUB_THREAD_ID` is set by the runner):

- `node scripts/thread-send.mjs --list`: open threads (id, name, folder) from `<stateDir>/threads.json`, which the hub rewrites whenever the list changes (no message content).
- `node scripts/thread-send.mjs --to <id|exact name> --spokesperson me|you|<id> [--reply-to-hop <n>] -- "<message>"`: up to 8000 characters. An unknown or ambiguous name is an error that lists candidates. It writes `{op:'thread-msg', from, to, text, hop, spokesperson}` to the inject folder; the hub delivers it on its 30 s poll as `[thread message from "<name>" (<id>), hop <n>, spokesperson ...] ...` with the reply command (which already carries `--spokesperson <id>` and the next hop).
- Spokesperson: exactly one of the two threads reports to the owner, chosen by the first message: the thread that will do most of the work speaks. The delivered text tells the receiver whether it is the spokesperson (post ONE outcome summary when the exchange concludes, not one per message) or not (end every turn a thread message started with exactly `[[quiet]]`). The hub also enforces it: when a thread message starts a turn in a non-spokesperson thread that was idle, that turn's final reply is not posted to Discord or the board (cleared when the turn ends or the owner writes in the thread; a message arriving during a running turn relies on the instruction alone; a held message is marked and suppresses the turn it releases only when the batch holds nothing but such messages).
- Loop guard: the hub counts deliveries per pair of threads itself (kept in hub.json, so a restart does not reset it); at most 12, then the message is refused, the sender's session is told, and the spokesperson thread gets one visible, mentioning note ("stopped at the 12-message limit"). The count restarts when you write in either thread. The hop in the header is advisory only. There is no rate limit.
- Refusals (switch off, closed or unknown target, self-send, limit) are told to the sender's session, not shown on the board. A paused or quota-held target queues the message like the owner's own, and the sender's session is told it is held. The receiver may do the requested work; outward-facing, irreversible or spending steps still need the owner.
- No mirror: nothing is shown on the board or in Discord per message. Each delivery is logged at info (from, to, hop, length; never the text).
- Switch: global, default on, in the board Owner menu ("Thread messages", On/Off, desktop and phone) or `!threadmsg on|off` (`!threadmsg` shows it); kept in `hub.json` as `interThread`.

Check: `PW_DIR=<dir with node_modules/playwright-core> OUT=<dir> node scripts/thread-msg-check.mjs` (throwaway dev hub on port 18463; screenshots of the Owner menu, desktop and phone).

### Desktop app bridge

When the board runs inside the [discord-agent-hub-app](https://github.com/jewzaam-labs/discord-agent-hub-app) window (WebView2), `board.js` posts `{type:'update', total, asking, notices}` to the host through `window.chrome.webview` whenever the thread list renders (`host.js` builds it). `total` is the unread count, `asking` the threads waiting for an answer, `notices` the threads whose unread count rose or that started asking since the last report (the first report is a baseline, and the open thread of a visible window counts as read, so it never toasts). The host answers a clicked toast with `{type:'open', id}`, which opens that thread if it exists. In a plain browser `window.chrome.webview` is absent and nothing is posted. The Android app does not use the bridge (it reads the event stream itself); it asks the board to open a thread by `window.postMessage({type:'open', id}, location.origin)` from its own page, and a request that arrives before the first state waits for it.

Board answers: the answers object is keyed by the question text, so a question may be up to 2000 characters (an answer up to 5000); longer is refused with `answer key too long (max 2000)`. On Discord a question over 300 characters, with an option label over 55, or with more than 10 options is posted as numbered text, split into several messages when long, never cut.

## Review state labels (k3s orchestrator)

The [k3s review orchestrator](https://github.com/jewzaam-labs/automated-review-agent/blob/main/docs/design-k3s-orchestrator.md) (section "State on GitHub") projects the review state of a PR onto exactly one label. The hub reads them; the laptop's PowerShell tick keeps working in parallel and with no state label nothing changes.

| Label                        | Chip      | Tag                                                                                | Trusted when                                                                              |
| ---------------------------- | --------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `automated-review/pending`   | Pending   | `queued`                                                                           | always (same as no review at the head)                                                    |
| `automated-review/reviewing` | Reviewing | `reviewing` (`running Nm` while the `automated-review/running` status runs)        | no agent review at the head                                                               |
| `automated-review/ready`     | Ready     | `automated-review`                                                                 | only through an agent review at the head with no findings; otherwise stale, shown Pending |
| `automated-review/findings`  | Editing   | `N important/critical`                                                             | only through an agent review at the head with findings; otherwise stale, shown Pending    |
| `automated-review/error`     | Editing   | `review error`, detail "remove the automated-review/error label to retry, or push" | no agent review at the head                                                               |

Rules:

- A label is per PR, a review per head commit. The review at the head (the agent marker, as before) is the source of truth: when one exists, the label is ignored and the review decides. `ready` and `findings` therefore never show without that review, and a push makes every old label stale.
- Precedence is unchanged: dismissed, owner changes requested, draft, owner approval, and a merge conflict all win over a label. The `automated-review/running` status wins over `reviewing` and `error`.

  // P2: an item without stored size (old record) still opens at the owner's scale once the real size is known
  const nosize = () => page.evaluate(() => document.querySelectorAll('#msgs a.thumb').forEach((t) => (delete t.dataset.w, delete t.dataset.h)));
  const setMode = async (label) => {
  await page.locator('#me').click();
  await page.locator('#pmenu .seg').nth(1).locator('button', { hasText: label }).click();
  await page.mouse.click(5, 300);
  await page.waitForTimeout(700);
  };
  await setMode('100%');
  await nosize();
  v = await openViewer(page, 3);
  check(v.read === '100%', `P2 no stored size, 100% setting ends at ${v.read}`);
  near(v.img.w, v.nat[0] / v.dpr, 1, 'P2 no stored size, 100% draws true pixels');
  await closeViewer(page);
  await setMode('Last used');
  v = await openViewer(page, 3);
  await press(page, '+', 2);
  const used2 = (await info(page)).read;
  await closeViewer(page);
  await nosize();
  v = await openViewer(page, 3);
  check(v.read === used2 && used2 !== '100%', `P2 no stored size, Last used ends at ${used2} (got ${v.read})`);
  await closeViewer(page);
  await setMode('Fit');

- **Findings notice:** when a PR (not dismissed) carries `automated-review/findings` at a head commit it has no record for, the hub posts `[repo#n](url): automated review found issues at <sha7>.` with a mention in the thread that owns the PR (Main when none) and sends the same line to that thread's session as `[automated, review] ...`. Once per (PR, head sha), kept in `hub.json` (`findingsNotified`, last 500). The first successful poll with no record only records what is already there, so a restart or upgrade never replays old findings. This reads the label alone (not the review at the head), so a label that lags a push can announce the new head early.
- **Error notice:** same for `automated-review/error` when the PR has no review at its head (the label is valid for the head only then): `[repo#n](url): automated review failed at <sha7>.` plus the reason (the `automated-review/error` commit status description, else the failed running status; one line, 140 chars). Own record `errorNotified` (last 500), same rules as findings.
- The board's **Manual** chip (formerly Dismissed) holds every PR automation is not reviewing: `review-dismissed` PRs (tag `dismissed`, with Restore) and PRs outside automatic review (tag `no auto review`, no action); the latter are not in Ready. Both are internally state `dismissed`; the notices above do not depend on the chip or the label; the findings and error notices skip a dismissed PR. Dismiss is offered on Editing, Pending and Reviewing cards only.
- Coverage by the automatic review is decided by the repository owner: an owner in `autoReviewOwners` (default `jewzaam-labs`) is always covered, so its PR with no state label yet is Pending `queued`. For any other owner only a state label (or the legacy `automated-review` label) counts: without one the PR is shown as `manual-review`. The per-repo workflow-file lookup is gone.
- Several state labels on one PR are a conflict: none is used, the commit statuses and check runs decide, and the hub logs it once per PR (`pr feed`).
- The orchestrator does not retry an `error` head until a person removes the `automated-review/error` label (on GitHub; the hub no longer does it).
- Not read: the `reviewing` lease time (a label event, not in the feed), so the tag has no minutes.

## PR classification truth table

<!-- classify-table:start -->

### Decision order

First match wins. `classifyPr` returns one of the six chips, or nothing (**NONE**: the PR is in no chip).

1. Not requested of the owner (now or ever), no changes-requested by him, no approval of his: **NONE** (not his PR).
2. `review-dismissed` label: dismissed.
3. Owner requested changes and was not re-requested: editing / changes requested.
4. Draft: editing / draft.
5. Owner approved (GitHub says APPROVED, his approval not dismissed; any commit): approved.
6. Not covered by the automatic review (owner not in `autoReviewOwners`, no `automated-review` label, no state label): manual (no auto review) if requested, else **NONE**.
7. Agent review at the head and a merge conflict: editing / conflict.
8. Running status fresh (no review at head) or the check run in progress: reviewing / running.
9. Running status ended with an error (newer than the review): pending / review failed.
10. No review at head and label `error`: editing / review error; label `reviewing`: reviewing / reviewing.
11. No review at head, or the check queued: pending / queued (or conflict, skipped).
12. Review at head with findings: editing / N important/critical.
13. Clean review at head: ready / automated-review if the owner is requested, else **NONE**.

### Label and review at the head

A state label never decides while an agent review exists at the head: the review does. Without one, only `error` and `reviewing` speak for the head; `pending`, `ready` and `findings` are stale and show Pending / queued.
Plain case: owner requested, repository owner in `autoReviewOwners`, no conflict, nothing running, no check.

| state label | agent review at head | result                         | result when the owner is no longer a requested reviewer |
| ----------- | -------------------- | ------------------------------ | ------------------------------------------------------- |
| none        | none                 | pending / queued               | pending / queued                                        |
| none        | clean                | ready / automated-review       | **NONE**                                                |
| none        | findings             | editing / N important/critical | editing / N important/critical                          |
| pending     | none                 | pending / queued               | pending / queued                                        |
| pending     | clean                | ready / automated-review       | **NONE**                                                |
| pending     | findings             | editing / N important/critical | editing / N important/critical                          |
| reviewing   | none                 | reviewing / reviewing          | reviewing / reviewing                                   |
| reviewing   | clean                | ready / automated-review       | **NONE**                                                |
| reviewing   | findings             | editing / N important/critical | editing / N important/critical                          |
| ready       | none                 | pending / queued               | pending / queued                                        |
| ready       | clean                | ready / automated-review       | **NONE**                                                |
| ready       | findings             | editing / N important/critical | editing / N important/critical                          |
| findings    | none                 | pending / queued               | pending / queued                                        |
| findings    | clean                | ready / automated-review       | **NONE**                                                |
| findings    | findings             | editing / N important/critical | editing / N important/critical                          |
| error       | none                 | editing / review error         | editing / review error                                  |
| error       | clean                | ready / automated-review       | **NONE**                                                |
| error       | findings             | editing / N important/critical | editing / N important/critical                          |

### Full enumeration

Columns are the inputs (0/1 unless a name is given); `*` is a don't-care. Generated by `scripts/classify-table.mjs`, which runs the real `classifyPr` over all 331,776 combinations of these inputs and fails if any row disagrees (so every `*` is proven). Rows are first-match, in the order above.
Inputs: `dismissed` label review-dismissed; `changesReq` owner latest review is changes-requested; `draft`; `approvedHead` owner approved (any commit); `requested` owner is a requested reviewer now; `everReq` owner was ever requested; `autoOwner` the repository owner is in `autoReviewOwners`; `autoLabel` PR has the `automated-review` label; `label` the `automated-review/<state>` label (several = ignored = none); `review` agent review at the head (none, clean, findings); `conflict` merge conflict; `running` pending running status (fresh, stale = over 2 h); `rc` the `automated-review` check; `failed` running status ended in error (new/old relative to the review).
Not read by `classifyPr`: author, title, pushedAt for any rule except the check start time, other reviewers, `reviewLabelConflict` (the feed drops the label then, so it equals `label` none).

| #   | dismissed | changesReq | draft | approvedHead | requested | everReq | autoOwner | autoLabel | label     | review          | conflict | running | rc          | failed   | result (chip / tag)            | note                                                                                                                  |
| --- | --------- | ---------- | ----- | ------------ | --------- | ------- | --------- | --------- | --------- | --------------- | -------- | ------- | ----------- | -------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| 1   | *         | 0          | *     | 0            | 0         | 0       | *         | *         | *         | *               | *        | *       | *           | *        | **NONE**                       | legit: never asked for the owner, no changes-requested, no approval of his: not his to review                         |
| 2   | 1         | *          | *     | *            | *         | *       | *         | *         | *         | *               | *        | *       | *           | *        | dismissed / dismissed          | the dismiss label beats everything                                                                                    |
| 3   | *         | 1          | *     | *            | 0         | *       | *         | *         | *         | *               | *        | *       | *           | *        | editing / changes requested    | owner asked for changes and has not been re-requested                                                                 |
| 4   | *         | *          | 1     | *            | *         | *       | *         | *         | *         | *               | *        | *       | *           | *        | editing / draft                |                                                                                                                       |
| 5   | *         | *          | *     | 1            | *         | *       | *         | *         | *         | *               | *        | *       | *           | *        | approved / *                   | tag = blocking reason or "ready to merge"                                                                             |
| 6   | *         | *          | *     | *            | 1         | *       | 0         | 0         | none      | *               | *        | *       | *           | *        | dismissed / no auto review     | not covered (other owner, no label): left to the owner                                                                |
| 7   | *         | *          | *     | *            | 0         | *       | 0         | 0         | none      | *               | *        | *       | *           | *        | **NONE**                       | legit (pre-existing): known only from the timeline, request dropped, automatic review not shown to cover it           |
| 8   | *         | *          | *     | *            | *         | *       | *         | *         | *         | clean\|findings | 1        | *       | *           | *        | editing / conflict             | reviewed head, base moved                                                                                             |
| 9   | *         | *          | *     | *            | *         | *       | *         | *         | *         | none            | *        | fresh   | *           | *        | reviewing / running Nm         | running status fresh (<2h), no review at head                                                                         |
| 10  | *         | *          | *     | *            | *         | *       | *         | *         | *         | *               | *        | *       | in_progress | *        | reviewing / running Nm         | the check run is in progress                                                                                          |
| 11  | *         | *          | *     | *            | *         | *       | *         | *         | *         | none            | *        | *       | *           | new\|old | pending / review failed        |                                                                                                                       |
| 12  | *         | *          | *     | *            | *         | *       | *         | *         | *         | clean\|findings | *        | *       | *           | new      | pending / review failed        | newer than the review                                                                                                 |
| 13  | *         | *          | *     | *            | *         | *       | *         | *         | error     | none            | *        | *       | *           | *        | editing / review error         | label only counts without a review at head                                                                            |
| 14  | *         | *          | *     | *            | *         | *       | *         | *         | reviewing | none            | *        | *       | *           | *        | reviewing / reviewing          | label only counts without a review at head                                                                            |
| 15  | *         | *          | *     | *            | *         | *       | *         | *         | *         | none            | 1        | *       | *           | *        | pending / conflict, skipped    |                                                                                                                       |
| 16  | *         | *          | *     | *            | *         | *       | *         | *         | *         | none            | 0        | *       | *           | *        | pending / queued               | includes labels pending / ready / findings (stale without a review at head)                                           |
| 17  | *         | *          | *     | *            | *         | *       | *         | *         | *         | clean\|findings | *        | *       | queued      | *        | pending / queued               | check queued                                                                                                          |
| 18  | *         | *          | *     | *            | *         | *       | *         | *         | *         | findings        | *        | *       | *           | *        | editing / N important/critical | labels ignored: the review decides                                                                                    |
| 19  | *         | *          | *     | *            | 0         | *       | *         | *         | *         | clean           | *        | *       | *           | *        | **NONE**                       | legit by owner rule (pre-existing): clean review, owner not currently asked (known from timeline / changes-requested) |
| 20  | *         | *          | *     | *            | 1         | *       | *         | *         | *         | clean           | *        | *       | *           | *        | ready / automated-review       | labels ignored: the review decides                                                                                    |

<!-- classify-table:end -->
