# Better user experience: desktop board, voice, and the architecture behind it

Date: 2026-12-11. Status: design notes from the "better UX vs stock discord application" thread. Nothing here is built except a static mock (`mock.html`) and a read-only dashboard proof of concept.

## 1. What the user wants

- Discord stays the backbone for user communication (reachable from any device, voice recording, file transfer, push notifications, no reliability burden).
- A desktop-first board on top of it, session-centric, always current, replacing the manual `!prs`, `!reviews` and `!sessions` commands. A phone layout comes after the desktop layout is settled.
- Design for the ideal future state. Do not design a migration from the current router; current implementation limits are lessons, not constraints.

## 2. Settled desktop design (from the static mock)

Layout: left = session list (Discord-style thread list) with a pinned Main entry; centre = chat for the selected session; top = summary chips.

- **Session states, only three:** Running (green; includes a session that has an open question, marked with an hourglass prefix on the thread name, nothing else), Pending (yellow; waiting for a free slot, no user action possible), Stopped (grey; no process, so by definition no work; includes sessions that are alive but idle).
- **Order inside a group:** the last time the user submitted text. Agent replies, review injections and rule updates never reorder the list.
- **Left list shows only:** thread name, model, schedule count, to-do count, background-task count (always the right-most label). Never: question preview, current tool, timers, review label.
- **Group headers** show the thread count plus the aggregate schedule and to-do counts, so a to-do hiding in a stopped thread is visible.
- **Top strip:** pull request chips Ready, Pending, Reviewing, Editing (findings sent back to the authoring agent), plus Approved (approved but not yet merged, with the blocking reason; see section 12). Each opens a dropdown of cards; a card opens the PR on GitHub. "Ready" means review requested, PR not draft, no review pending or running. Finished reviews are not shown.
- **Top right:** Schedules and TODOs are separate chips plus the 7-day quota (the 5-hour window does not matter on the current plan).
- **Schedules and TODOs popovers:** both anchor to the right edge of the TODOs chip so switching does not shift them; rows grouped by thread in the left-list order (Main first); thread headings use the exact thread name (case kept, ellipsis when long) and are clickable.
  - Schedule row, pending: Cancel (left), alarm-clock icon, countdown, message text only (no `!in`/`!remind`). Countdown shows the two largest units, right-aligned per segment, no zero padding (`1d 3h`, `7h 1m`, `59m 2s`, `0m 45s`). Long text truncates with an ellipsis.
  - Schedule row, fired: no action on the left, a check-mark icon in place of the alarm clock, then the time since it fired. Cancelled: Restore on the left, the same red X as Cancel in place of the alarm clock, then the time since cancellation; the word "cancelled" is not shown.
  - TODO row: empty square to mark done, checked square when done (click again to undo). Completed items stay in place until the list is re-rendered.
  - "Show last hour" checkbox (fixed one-hour window, deliberately not configurable) lists completed to-dos, fired schedules and cancelled schedules. A cancelled schedule offers Restore; a fired one offers nothing.
- **Chat pane:** the title bar, input box and Send button keep identical height and position on every screen. Stop appears only for running sessions. No hint text, no resume button or banner for stopped sessions: typing resumes.
- **Voice recording in the composer (browser):** click to start (never hold). A recording bar appears above the input with a timer and waveform. Controls: Pause/Resume toggle (the recorder's own pause), Stop, Cancel (asks "Discard this recording?"). Stop submits the clip as its own message; a pending voice bubble ("transcribing") appears in the chat until the transcript arrives. Send keeps its position and meaning for typed text. The router's thread pause/resume (hold messages, send them as one prompt) is not used and is a candidate for removal.
- **Deferred:** combining one voice recording with typed text and attached files in a single message (needs local transcription) is a future capability (section 9). The first version sends voice as its own message.

## 3. Discord constraints (verified 2026-12-11)

Sources: Discord developer docs, Message resource (`discord.com/developers/docs/resources/message`), and Discord support, File Attachments FAQ.

| Fact                                    | Detail                                                                                                                                                                                                                                                         |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Max request size when sending a message | 25 MiB (developer docs, Message resource)                                                                                                                                                                                                                      |
| Per-file upload limit for API uploads   | 20 MiB per file by default for all users; may be higher with Nitro or the server's Boost tier; interactions report the effective value as `attachment_size_limit` (developer docs, Reference, "Uploading Files")                                               |
| User upload limit                       | Free 20 MB as of August 2026 (was 10 MB); Nitro Basic 50 MB; Nitro up to 1 GB (support FAQ). The FAQ says the check now happens before compression.                                                                                                            |
| Voice message                           | A message with flag `IS_VOICE_MESSAGE` (`1 << 13`). Exactly one audio attachment, no text content, no stickers, cannot be edited. Attachment `Content-Type` must start with `audio/` and carries `duration_secs` and `waveform` (base64, at most 256 samples). |
| Voice message encoding                  | Discord clients upload 1 channel, 48 kHz, 32 kbps Opus in an OGG container (documented as an implementation detail that may change).                                                                                                                           |
| Streaming                               | The docs describe voice messages as an uploaded file. Nothing in them describes streaming audio into a message.                                                                                                                                                |
| Consequence                             | "Voice plus text plus screenshot" cannot be one flagged voice message. It can be one ordinary message that carries an `.ogg` attachment next to text and other files.                                                                                          |

The design never sends voice-flagged messages (voice is mirrored as an ordinary `.ogg` attachment), so the voice-flag permission does not matter. The Boost tier of the user's server was not checked; the design assumes the 20 MiB default.

Size maths at 32 kbps (about 4 KB per second): a 10-minute recording is about 2.4 MB; the 25 MiB request cap is about 100 minutes. Voice files are small; no special large-attachment path is needed for them.

## 4. Voice today (current router)

Flow, from the current router's audio handling and its transcription script:

1. The user records a voice message in any Discord client. Discord stores it as an OGG/Opus attachment on a voice-flagged message.
2. The router receives the message over the gateway, sees an attachment that is audio (content type `audio/*` or `.ogg/.mp3/.m4a/.wav`).
3. It downloads the file from the Discord CDN URL (25 MB cap counted on streamed bytes, 60 s timeout) into the router's inbox folder.
4. The transcription script: ffmpeg converts to 16 kHz mono WAV, then whisper.cpp (`whisper-cli`, model `ggml-base.en.bin`, English only, 4 threads, CPU) writes the text. Timeouts: ffmpeg 60 s, whisper 30 min, router wrapper 1900 s.
5. The temp file is deleted. The text goes to the session as `[voice message transcript] <text>`, merged with any other text or attachments in the same message (`_prepare`).
6. While an AskUserQuestion poll is open, voice is not read; the router asks for a text answer instead.

Properties and gaps:

- Transcription is already server-side (the laptop), so the result does not depend on the user's device. Good, keep.
- The original audio is deleted after transcription. This is intended and stays: there is no case for re-transcribing old audio.
- No progress or "transcribing" state beyond typing indication; long recordings take minutes.
- Discord's flagged voice message cannot carry extra text or files, so combining them requires a normal message with an ogg attachment, which the current router would also transcribe (it matches on audio type, not on the voice flag).
- One model, one language, no confidence output, no speaker or punctuation control beyond what whisper does.

## 5. Benchmark (2026-12-11, this laptop)

Hardware: Intel Core i5-5200U, 2 cores / 4 threads, no usable GPU (HD Graphics 5500). Tool: whisper.cpp b5907, model `ggml-base.en`. Machine was also running live sessions.

Method: one 33.75 s clip synthesised with Windows text-to-speech (112 words), encoded to 48 kHz mono 32 kbps Opus/OGG (the Discord format), converted to 16 kHz WAV, transcribed once per thread setting.

| Measure                   | Result                                     |
| ------------------------- | ------------------------------------------ |
| Opus/OGG size             | 130,951 bytes for 33.75 s (about 3.9 KB/s) |
| ffmpeg encode             | 0.9 s                                      |
| whisper, 4 threads        | 11.3 s, real-time factor 0.34              |
| whisper, 2 threads        | 13.9 s, real-time factor 0.41              |
| Word error rate vs script | 0.9 percent (one word wrong)               |

Caveats: synthetic clean speech overstates accuracy; real accented, noisy or fast speech will score worse. One run per setting, so no variance estimate. The script's own header documents about 15 s for 23 s of speech (factor 0.65), so plan on 0.35 to 0.65 depending on load. A 10-minute recording would take roughly 3.5 to 6.5 minutes. Larger models (small, medium) were not run: only `base.en` is installed and others need a hash-verified download; on this CPU they would likely be slower than real time.

The user's own desktop has a strong GPU and many threads; whisper there should be far faster and could run a much larger model. That was not measured here (this session has no such hardware).

Implication: the always-on router box is a weak transcription host, so it should be the fallback, not the primary engine. For better accuracy the practical levers are a better model on a machine with a GPU, or a hosted transcription service (not evaluated; sends audio off-site).

## 6. Voice in a future architecture (browser first; Discord stays the backbone)

Decisions from the user's review (2026-12-11):

- Voice is a separate submission in the browser UI and in every Discord client. Bundling voice with typed text and attached files (local transcription) is a future capability (section 9), not part of the first version.
- No server-side pause/resume of the thread to coordinate voice, text and files. It is brittle (a thread could stay paused after an error) and is no longer needed for voice. The existing `!pause`/`!resume` feature itself is kept if it can be carried over unchanged; if it would need rebuilding, it is dropped (user, 2026-12-12).
- No audio retention by the platform and no re-transcription. The gateway discards audio as soon as it is transcribed. Discord keeps whatever is posted to it, so by default only the transcript is mirrored (see below).

**Voice flow (browser, phone, plain Discord alike).** The user records (in the browser with the page's recorder: start, pause, resume, stop, cancel). Stop submits the clip as its own message. It is transcribed on a server and the agent receives the text (`[voice message transcript] ...`). Typed text and attachments are sent as a separate message. This is exactly what Discord's own voice message allows (one audio attachment, nothing else), so the browser and Discord clients behave the same.

**Browser recorder.** The page records with the browser's MediaRecorder API and uploads the finished file to the gateway. There is no single format across browsers: the page probes `MediaRecorder.isTypeSupported()` in the order `audio/webm;codecs=opus`, `audio/mp4;codecs=mp4a.40.2`, `audio/mp4`, `audio/ogg;codecs=opus` and uses the first that passes (MDN documents the probe; per a vendor guide and a Mozilla forum thread, Chromium records WebM/Opus, Firefox has recorded Ogg/Opus, Safari before 18.4 records MP4/AAC only and 18.4 added WebM/Opus and Ogg; those per-browser details are secondary sources). The gateway sniffs the real container rather than trusting the label (a Firefox bug showed Ogg data under a WebM request). ffmpeg on the router host decodes all of these, so transcription is unaffected; for the Discord mirror the gateway remuxes Opus into `.ogg` (no re-encode) and transcodes AAC to Opus. Not tested end to end in each browser yet. The UI shows state (recording, paused, uploading, transcribing) in the chat as a pending voice bubble until the transcript arrives. Nothing is streamed live; the file is uploaded when the user stops.

**Limits on recorded audio.** Uploaded recordings are untrusted media. The gateway accepts at most 25 MiB and 30 minutes per recording (well above a long voice message at about 4 KB per second), at most 6 recordings per session per 10 minutes, decodes with the existing timeouts (ffmpeg 60 s, whisper 30 min) and runs ffmpeg and whisper as a low-privilege process with no access to secrets or the network.

**Server transcription.** The router host keeps the CPU `base.en` setup (section 4). Output is consistent for every client because one engine does all of it. If a stronger machine becomes available (the user's GPU desktop), the same engine can run there and the router can send audio to it; a calibration step can pick the model (section 9).

**Mirror to Discord.** The gateway posts the transcript of the user's voice message to the thread, so Discord remains a complete record and phones still get notifications. Attaching the audio itself (as an ordinary `.ogg` attachment, not the voice-flagged type) is an opt-in setting, off by default, because Discord then stores the recording indefinitely. Voice files are small (about 4 KB per second), far below Discord's 25 MiB request cap.

Things this design does not depend on: live streaming into Discord (not supported), the voice-message flag, pausing a thread, stored audio, or a fast server.

Large non-voice attachments stay under Discord's cap (25 MiB per request for bots; 20 MB for free users' own uploads); above it, store the file in the drop and post only its folder path and file name (never a URL that carries a token).

## 7. Overall architecture (future, ideal state)

```
 browser board  ---ws/sse--->  state + command service  <---gateway--->  Discord (threads, phone, push)
        |                       |        ^        |
        | upload audio/files    |        |        +-- session hosts (one per thread)
        +---------------------->|  server transcription (fallback, Discord voice)
                                |        ^
                                +--- event feeds: PR/review pipeline, schedules, todos, quota
```

- **Access control:** the board and every command (send a message, answer a question, stop, cancel a schedule, tick a to-do) require a signed-in session even on the home network and private VPN, because they control agents that run with full rights on the host. Transport is always TLS: the board, the gateway and the Pi upload endpoint serve HTTPS only, with a certificate the user's devices trust (for example from a private CA installed on those devices); plain HTTP is not offered, not even on the LAN. Sign-in is tied to the one allowlisted user: the board shows a short pairing code, and Discord shows the user a sign-in request with three candidate codes as buttons (the right one plus two decoys) and a Deny button. The pairing code is not a secret: its only purpose is a human match check, and approving requires picking the code that matches the board on the user's own screen, so approval cannot be a blind click. No link, token or other secret is posted to Discord, so link previews and chat history expose nothing usable. The browser description in the request comes from the requesting browser and is labelled as unverified. Approval binds the session to a nonce that only the requesting browser holds; the request expires after 5 minutes and its message is deleted when used or expired. A wrong pick, Deny or expiry ends the request; it cannot be retried. Limits: one outstanding request per source address and at most three in total, 5 requests per source address per hour and 10 in total per hour; a wrong pick locks sign-in for everyone for one hour and the bot tells the user. The owner can always recover out of band: a Discord command from the allowlisted user (`!signin`) clears the lockout and the hourly counters and opens a fresh request slot reserved for the next request, so no LAN client can keep the owner out. When all three slots are taken, a new request from another address replaces the oldest unanswered one only after it has waited 60 seconds, so one LAN client cannot hold sign-in hostage. A board session lasts at most 7 days and ends after 12 hours without use; the board has a sign-out button, and a Discord command from the allowlisted user (`!signout-all`) invalidates every board session at once. The session cookie is always `Secure`, `HttpOnly` and `SameSite=Strict`; state-changing requests are checked for the board's `Origin`; sign-in and uploads are rate-limited.
- **Hub to runner:** the runner API is the agent-control surface, so it is protected the same way: every request carries a bearer token (32 random bytes, stored in a file readable only by the account that runs the hub and runner services), the runner listens on loopback by default and refuses a non-loopback address without TLS, and it accepts only paths inside configured roots. Details are in the runner's API contract (`discord-agent-runner`, `docs/architecture/api.md`).
- **Agent sessions cannot reach the control plane:** sessions run with full rights and read untrusted input, so they must not be able to read the runner token, the hub's secrets or the bot token. The hub and runner services run under one OS account that owns those files; agent sessions are started under a second, separate account that has no access to them. How the runner starts a process as the second account on Windows and Linux is decided with the runner implementation (open item).
- **One state and command service** owns session state (running / pending / stopped, open question, last user-submitted time, background count), schedules, to-dos, the PR and review pipeline states, and quota. Everything else subscribes: the board (server-sent events), Discord status posts, and later the phone view. The board never reads files; it never talks to Discord directly except through the service.
- **Discord adapter** is one client of the service: thread per session, messages both ways, mentions for things that need the user. Because the service owns state, Discord can fail or rate-limit without taking the board down, and a web-only action still reaches the thread.
- **Message bus:** a plain internal event log with subscribers is sufficient for the board. A broker is warranted only when a second independent process must send commands (for example a review runner), not before.
- **Write paths** (chat, answer a question, stop, cancel a schedule, tick a to-do, restore) are commands to the service, which applies them and emits the resulting events. The board shows the new state only when the event returns, so every screen agrees.

## 8. Code review in this picture

Today (host-side scheduled scripts, described from their own documentation, not independently re-verified end to end):

- A snapshot task (every minute) writes a snapshot file: PRs requesting the user's review, the agents' own PRs, per-PR agent review verdicts, conflict flag, the code owner's latest verdict, origin thread, and the reviews report text. The router's `!prs` and `!reviews` read that file.
- An automatic review task (every 10 minutes, one PR per tick, lock file) finds ready PRs (review requested from the user, authored by the agent account, or dependabot), checks out the head in a worktree, runs the review recipe (the jewzaam-reviews plugin), and posts a GitHub review that must show at the PR head. Failures back off 15 min, 1 h, 4 h, 24 h.
- A watcher starts a fix session when a PR gets failing checks or new non-self feedback (per its description in the process notes).
- Router `!review <url>` threads run an agent review in a Discord thread.
- Result: review state is spread over scheduled tasks, files and the router's memory; a "pending" or "reviewing" state exists only as text in a report.

Future, assuming reviews move to GitHub Actions runners:

- The runner produces the review and posts it as a GitHub review plus a check run. GitHub becomes the source of truth for "pending", "reviewing", "findings", "clean".
- A small poller or webhook receiver in the state service turns GitHub events (review requested, check run queued/in progress/completed, review submitted, PR ready/draft, push) into the four board states: Ready (with debounce), Pending, Reviewing, Editing. "Editing" is the PR where the latest agent review had findings and the authoring session has since been told to fix them.
- The local scheduled tasks for review run, snapshot and the host-side reports can be retired; only the thread routing of findings back to the authoring session remains local, as a command from the service.
- Reviews of other owners' code still need a sandbox policy decision (the existing rule: allowlisted owners only).

Open risk the user flagged: the review workflow is an implicit part of the system today (scheduled tasks plus files). If the board launches before this is made a first-class feed, the Ready/Pending/Reviewing/Editing chips will be approximations.

## 9. Future capabilities (wanted later, not required now)

### Bundled voice with typed text and files (local transcription)

Why it is deferred: Discord's voice message cannot carry text or files, so combining them needs the client to transcribe locally and send one text bundle. That only works in an installed client, which is out of scope until the browser experience is settled.

Shape of it when built: The client transcribes on the user's own machine. Stop in the recorder puts the transcript text into the composer, next to anything typed and any attached files. Send submits one message: text, transcript and attachments together. The router never sees audio, so there is nothing to wait for. Rule for the user: to combine voice with text or files, transcribe locally. The recorder bar stays above the normal input so typing and attaching stay available while recording; Stop turns the clip into transcript text in the composer, and Send submits everything together. If nothing else is attached, Stop may submit directly. The router's thread pause/resume is not used.

**Local engine for path A: `local-transcribe`** (`github.com/jewzaam-labs/local-transcribe`, read from its README and docs; the source code was not read). It is a Python library plus a tkinter recorder built on faster-whisper:

- Silence detection with chunked background transcription: when the speaker pauses (default 1.0 s of silence after at least 10 s of audio, both tunable) the finished chunk is transcribed while the user keeps talking. Total wait after Stop is roughly the last chunk only, so a slower, more accurate model becomes practical.
- Configurable model (tiny to large), device (cpu, cuda), compute type (int8, float16, float32), beam size; model cache with background preload; NVIDIA CUDA libraries supported on Windows.
- An embeddable controller (`RecordingController`, callback `on_done(text)`) and an engine library with no GUI dependency, so it can sit behind the custom client's record button.
- A documented manual benchmark loop (`docs/performance-testing.md`): record a WAV, run every model, device and compute type, compare the logged realtime factor.
- Fit: the engine is a Python library, so the browser cannot call it. The installed shell runs it as a helper process and the web UI talks to it locally; no tkinter window is shown (only the engine, `local_transcribe`, is used). See the client-form table below.

**Client form: browser or installed app (Linux and Windows both required).** One web UI codebase, two ways to run it. The board itself (lists, popovers, chat) works in any browser; only local transcription decides which form a user needs.

| Option                                                                                                                        | Local transcription                               | Notes (sources in section 11)                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Plain browser, server transcription only                                                                                      | No (Path B)                                       | Works everywhere, including phone. No bundling of voice with text and files.                                                                                                                                                                                                                                                                                                                                                                                             |
| Browser with in-browser Whisper (Transformers.js, WebGPU, falls back to WASM)                                                 | Yes, small models only                            | Whisper expects fixed-length buffers, so the page must chunk the microphone stream; guides recommend tiny or base for latency; the Transformers.js WebGPU guide says Firefox and Safari still need flags. WebGPU on Linux was "in progress" for Chrome and Firefox in the web.dev article of 2025-11-25; current Linux status not confirmed. Browser voice-activity detection exists (`@ricky0123/vad-web`: Silero VAD on ONNX Runtime Web) to find pauses for chunking. |
| Installed app (Tauri or Electron shell around the same web UI) plus the `local-transcribe` engine as a bundled helper process | Yes, any model the machine can run (GPU via CUDA) | Tauri can ship a helper binary ("sidecar", one file per platform target, listed under `bundle.externalBin`) and uses the system webview (WebKitGTK on Linux, WebView2 on Windows), which may lag Chromium features. Electron ships one Chromium everywhere (consistent rendering) but has no built-in sidecar support; the app would spawn and supervise the helper itself.                                                                                              |

Recommendation: build one web UI. Serve it from the gateway so any browser works for everything except bundled voice. Offer the installed shell for users who want bundled voice: it adds the helper process and nothing else. Do not make the board depend on in-browser Whisper; it is a possible later experiment (small models, WebGPU only, unproven on Linux). Reuse `local-transcribe`'s engine as the helper (it already does recording, silence chunking and GPU/CPU configuration) before writing our own; write our own thin helper (faster-whisper plus a voice-activity detector, same chunking idea) only if packaging the Python engine for both platforms turns out to be painful. How the Python helper is packaged for Windows and Linux was not investigated.

**Calibration step (setup, run once per machine, rerun on request):**

1. Show the user a short canned text to read aloud (known reference; the user may stumble, which is accepted).
2. Run that one recording through every combination the tool supports.
3. Drop combinations that cannot run on this machine (for example CUDA without a GPU or libraries, models that fail to load).
4. For the rest, measure speed (realtime factor) and accuracy (word error rate against the canned text).
5. Present the results with our own recommendation (the fastest option under an accuracy bar), and offer to hand the reference text plus every candidate's output to an agent that judges which is close enough for this kind of work; the prompt must state the task (dictating instructions to coding agents, where proper nouns and commands matter more than punctuation).
6. The user picks; the choice is saved as the client's engine configuration.

### Other future capabilities

- **Installed client shell** (Tauri or Electron) and packaging the `local-transcribe` helper for Linux and Windows; read the `local-transcribe` source (only its README and docs were read) before embedding it.
- **Internet-reachable hosting for the server side** (board and upload endpoint), which would remove the home-network and VPN limit for the board and large files. Needs its own security design (authentication, exposure of an agent control surface).
- **Per-session isolation of inbox folders** (one OS account or one mounted folder per session), so a session can read only its own thread's uploads.
- **5-hour usage window** next to the 7-day quota, for the Pro and Max plans where it matters.
- **Phone layout** of the same board, after the desktop design is accepted.
- **Transcription on the user's GPU desktop** as an optional server for path B, with the calibration step run there.
- **Calibration UI** (a screen instead of a script) and an agent-assisted accuracy check.
- **Review pipeline as a first-class feed** (see section 8) once reviews run on GitHub Actions.

## 10. Open items (current architecture only)

- Separate OS account for agent sessions: how the runner starts a session under the second account on Windows and on Linux, and what that account needs (Claude Code login, source folders).
- Browser recorder: test the format probe and the gateway's remux/transcode in Chrome, Firefox and Safari once the page exists.

Decided 2026-12-12: repository name `discord-agent-hub`; Ready has no debounce (removed 2026-12-16: the review is tied to the head commit); `!pause`/`!resume` kept only if carried over unchanged, else dropped; code ownership B (section 12); large files go to the Pi with no size cap and no retention (section 13).

## 11. Sources (beyond those named inline)

- Transformers.js WebGPU guide: https://huggingface.co/docs/transformers.js/en/guides/webgpu
- Whisper Web demo (Transformers.js): https://github.com/xenova/whisper-web
- WebGPU support status (web.dev, 2025-11-25): https://web.dev/blog/webgpu-supported-major-browsers
- Browser VAD (Silero on ONNX Runtime Web): https://github.com/ricky0123/vad
- Tauri sidecar documentation: https://v2.tauri.app/develop/sidecar
- Tauri versus Electron comparison (community article, weaker source): https://dev.to/gethopp/tauri-vs-electron-performance-bundle-size-and-the-real-trade-offs-1el4

- MediaRecorder.isTypeSupported (MDN): https://developer.mozilla.org/en-US/docs/Web/API/MediaRecorder/isTypeSupported_static
- Firefox recorded-type probe (Mozilla Discourse): https://discourse.mozilla.org/t/how-to-figure-out-supported-mediarecorder-audio-mimetypes/29422
- Compression Streams (MDN): https://developer.mozilla.org/en-US/docs/Web/API/CompressionStream
- File URL restrictions in Chromium browsers: https://textslashplain.com/2019/10/09/navigating-to-file-urls/
- Firefox, links to local or network pages: https://support.mozilla.org/kb/Links+to+local+or+network+pages+do+not+work
- Discord Reference, Uploading Files (20 MiB per-file default): https://discord.com/developers/docs/reference

## 12. Repositories, ownership and the review-to-merge process

User direction (2026-12-12): build this in the `jewzaam-labs` organization, with Claude (account `thelenorith`) as code owner and the user (`jewzaam`) as owner of the architecture documents; the org's branch protection applies; someone else approves, Claude merges; Claude needs a clear "approved and all checks pass" signal.

### Verified facts this rests on (2026-12-12)

- Org ruleset template (`jewzaam-labs/main-branch-protection`, `main-branch-protection.json`): default branch only; no deletion, no force push; pull request required with 1 approval, `require_code_owner_review: true`, `dismiss_stale_reviews_on_push: true`, merge method `rebase` only; required status checks with `strict_required_status_checks_policy: true` (branch must be up to date with the base), the check list derived from the repo's `pull_request` workflows; org admins can bypass in pull-request mode.
- `thelenorith` is an org member with `write` on org repos; `jewzaam` is admin. Members can create public and private repositories. The org is on the Free plan; the tool's README notes rulesets fail on private repos on a plan without rulesets, so the protection only holds on public repos unless the plan changes.
- GitHub docs: "Pull request authors cannot approve their own pull requests." Code owners must have write permission. A path with several owners (`/scripts/ @doctocat @octocat`) needs approval from any one of them.

### The catch: Claude cannot be the only code owner of code it writes

Every PR Claude opens is authored by `thelenorith`. With `require_code_owner_review` on, a file owned only by `@thelenorith` needs an approval from `thelenorith`, which GitHub refuses because it is the author. Only an admin bypass would get it merged. So "Claude as code owner" works for PRs written by someone else (the user, Dependabot), but not for Claude's own PRs, which are almost all of them.

Options:

| Option                                      | CODEOWNERS                                                | Who approves Claude's PRs                                                                                               | User's load                                                       |
| ------------------------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| A. Claude sole owner of code                | `* @thelenorith`, `/docs/architecture/ @jewzaam`          | Nobody can (author cannot approve)                                                                                      | Not workable                                                      |
| B. Shared ownership                         | `* @thelenorith @jewzaam`, `/docs/architecture/ @jewzaam` | The user, on every PR                                                                                                   | Reviews every PR; Claude approves the user's and Dependabot's PRs |
| C. Separate reviewer identity (recommended) | `* @<reviewer-account>`, `/docs/architecture/ @jewzaam`   | A second machine account that only reviews: the automated review approves when it finds no critical or important issues | Only architecture changes and escalations                         |

**Decision (user, 2026-12-12): B, shared ownership.** `* @thelenorith @jewzaam`, `/docs/architecture/ @jewzaam`. The user approves Claude's PRs; Claude approves the user's and Dependabot's. C stays the path to fewer user reviews if wanted later.

Original recommendation: C, because it is the only option where Claude owns the code and still someone other than the author approves. The authoring identity (`thelenorith`) writes and merges; the reviewer identity approves or requests changes; the user owns `docs/architecture/` and is the tie-breaker. Until a reviewer account exists, run B.

### Proposed repository layout

- One public repository in `jewzaam-labs` for this product (name `discord-agent-hub` (user, 2026-12-12)): browser UI, state and command service, Discord adapter, transcription worker. Split later only if deployment demands it.
- `CODEOWNERS`: everything owned by the reviewer identity (or B's pair); `docs/architecture/` (C4 views, the design in this document, decisions) owned by `@jewzaam` only, so architecture changes always need the user.
- Ruleset applied with `main-branch-protection --repo jewzaam-labs/discord-agent-hub` (needs an admin, so the user runs it or grants it).
- Work happens on branches in Claude's fork (`thelenorith/discord-agent-hub`), per the standing rule never to create branches in `jewzaam-labs` repositories; PRs go from the fork to the org repository. Merging a fork PR needs only write on the base repository, which Claude has.
- Required checks: the repository's `pull_request` workflows (tests, lint) plus the automated review.

### Review-to-merge flow and the signals it needs

1. Claude opens the PR ready, from the fork. Board state: **Pending** (automated review queued).
2. Automated review runs. Board: **Reviewing**.
3. Findings: sent back to the authoring session. Board: **Editing**. The session pushes fixes; back to 2.
4. Clean: the reviewer identity approves (C), or the PR waits for the user (B). Board: **Ready** (needs the user) only under B or for `docs/architecture/` changes.
5. **Approved and all required checks green and branch up to date**: this is the new signal. The state service emits it once per head commit to the authoring session ("PR approved, all checks pass, merge it") and Claude merges with rebase. If the authoring session is stopped, a small merge worker does it.
6. Merged: a one-line notice in the PR's thread and in Main ("merged after approval by X").
7. Approved but not mergeable: the board shows it on an **Approved** chip with the reason (checks failing, behind base, conflict) and the authoring session is told what to fix.

Board change: add a fifth PR chip **Approved** (approved, not yet merged, with the blocking reason). A fully green PR passes through it in seconds because Claude merges on the event.

### Approvals after a rebase (by design)

The org ruleset sets `dismiss_stale_reviews_on_push: true`, strict required checks (branch up to date) and rebase-only merges. When another PR merges first, the next PR is rebased and pushed, its approval is dismissed, and it needs approving again. That is the intended behaviour of the org rules, not something to work around; the board shows such a PR back under Ready.

## 13. Files too large for Discord (user request 2026-12-12)

Trigger: a 140 MB log file could not be uploaded through Discord (20 MiB per file by default, section 3).

Design:

- The browser composer accepts any file. At or under Discord's per-file limit it travels as a normal attachment. Above it, the UI sends the file to the drop automatically and the message carries a reference instead of the file: path, size, SHA-256, original name. The agent receives the path; the thread shows a "file in drop" chip.
- One inbox and one outbox folder per thread, named after the thread so the user recognises it at a glance: `in\<thread folder>\` (user to agent, uploads land here) and `out\<thread folder>\` (agent to user). Main uses `Main`.
- Thread folder name = the current thread name normalised to Unicode NFC, with emoji prefixes removed (hourglass and the like), control characters (U+0000 to U+001F and U+007F) removed, characters Windows and Linux reject (`\ / : * ? " < > |`) replaced, trimmed, capped at 80 characters, then trailing dots and spaces stripped. A result that is empty, only dots (`.`, `..`), or a reserved Windows device name (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`, with or without an extension) is replaced by the thread id. Uniqueness is checked on the final folder name, compared case-insensitively after NFC normalisation and Unicode default lower-casing (JavaScript `toLowerCase()`; Windows and the SMB share are case-insensitive), at creation and at every rename; on a collision the folder name gets the full thread id appended (` - <thread id>`), which is unique by construction. The state service keeps the thread-to-folder map and never lets two threads share a folder. Inside the folder, files keep their original names after the same sanitising; a name clash gets a time suffix.
- Containment: before any write, rename, listing or download, the endpoint and the state service resolve the target to its canonical absolute path and refuse it unless it lies inside the folder that belongs to that thread under the drop root's `in\` or `out\`. Only the state service maps a thread to its folder name (derived from data the service owns, never from a client-supplied path); every request names the thread by id. Symbolic links, junctions and other reparse points inside drop folders are never followed: listing skips them and downloads refuse them, so an agent cannot use `out\` to expose a file from outside the thread's folder.
- Renames: when a thread is renamed, the state service renames both folders and sends the agent one line ("your inbox is now `in\<new>\`, outbox `out\<new>\`"). Agents never store the path: they derive it from the current thread name through the service, so a missed notice cannot point them at a stale folder.
- Opening the folder: browsers do not let a web page open Explorer or follow `file://`/UNC links (Chrome, Edge and Firefox block navigation from http(s) pages to `file://`). So the UI offers (a) a "copy path" button with the UNC path (`\\<drop-host>\in\<thread folder>`) and the `smb://` form for Linux, and (b) a read-only folder listing served by the Pi endpoint, with download links, which works in the browser on the home network. A Windows-only custom URL handler that opens Explorer would need a small install on the PC; not planned.
- Serving files safely: the Pi endpoint is on its own host, so it is a different origin from the board and never sees the board's cookie; it authenticates by token only. Every file it serves (listing downloads, uploaded or agent-written) is sent with `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox`, so an uploaded HTML or SVG file cannot run in the browser.
- Where the upload goes: straight from the browser to a small upload endpoint on the Pi, not through the laptop (the path through the laptop from outside the home network is much slower). The endpoint streams to disk and returns the reference. No per-file size cap and no retention period (user, 2026-12-12); the endpoint does refuse an upload that would leave less than 10% of the disk free, so a large or repeated upload cannot fill the Pi.
- Permissions: the agent account stays read-only on `in\` and writes `out\`; only the upload endpoint writes into `in\<thread folder>\`. Trust boundary: every session on the runner host runs as the same agent account, so every session can read every thread's inbox; an uploaded file is only as private as the runner host. Per-session isolation (one OS account or one mounted folder per session) is listed under future capabilities.
- Authentication (also on the home network and private VPN): the upload endpoint accepts a file only with an upload token that the hub issues to the signed-in board for one thread and one file. The token is single-use, expires after a few minutes, and carries the declared size and SHA-256; the endpoint stops writing at the declared size, rejects a mismatched hash, and deletes the partial file on any failure. So another device on the network cannot write into an inbox, a token for one thread cannot write into another, and a leaked token is worth at most one file of the size the user chose. The folder listing and downloads need a read token of the same kind (read-only, one thread, short-lived). Tokens never appear in URLs: the board sends the token to the Pi endpoint in a POST and receives a short-lived, thread-scoped cookie for the Pi's own origin (`HttpOnly`, `Secure`, `SameSite=Strict`), so listing and download links are plain tokenless URLs that work only in that browser. Discord posts about drop files contain only the folder path and file name. Requests must come from the board's own origin (`Origin` header checked); the endpoint also rate-limits uploads per thread.
- Safety: uploaded files are untrusted data, same as Discord attachments today: never executed, read from the share or copied to quarantine.
- Reachability (user, 2026-12-12): the Pi is reachable only from the user's home network, not from a phone on mobile data or from the work network. Fallback ladder, tried in this order by the UI:
  1. Compress in the browser first (gzip via the built-in Compression Streams API, Baseline across major browsers since 2023 per MDN). Logs usually shrink a lot; if the result fits Discord's limit it goes as a normal attachment from anywhere. Compression ratio for the user's logs not measured.
  2. On the home network: upload to the Pi endpoint.
  3. Away from home, over the private VPN to the laptop: upload to the laptop gateway; the gateway writes it to the same thread folder on the Pi (the laptop can reach the Pi). Slower than the home network.
  4. Nothing reachable: accepted limitation (user, 2026-12-12). The VPN will not run on the work network; on the phone the native Discord app is the fallback. Files over Discord's limit wait until the user is home. This changes only if the server-side component moves to hosting reachable from anywhere (listed under future capabilities).
- The board itself is also only reachable where the laptop gateway is (home network or private VPN); on a network with neither, Discord remains the fallback for everything except big files.
- The reverse direction (agent to user, large results) uses the thread's `out\<thread folder>\`; the UI lists those files as download links.

**Decision (user, 2026-12-12): upload endpoint on the Pi, per-thread folders named after the thread, no size cap, no retention.** Not measured: free space on the Pi and upload speed from the user's PC to the Pi.

## Artifacts

- [mock/mock.html](mock/mock.html): static desktop mock with invented data (query parameters `s`, `pop`, `hist`, `rec` select the screen). Screenshots in [mock/](mock/).
