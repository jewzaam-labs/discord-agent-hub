# Board UI standards: buttons and actions

Rules for where actions go on the board and how they look. They are drawn from placements the owner already accepted. New UI follows them, and a change to them is an owner decision. Consistency comes first: an action of the same kind looks and sits the same everywhere.

## Placement by context

| Context                                               | Where actions go                                                     | Style                                 | Examples (accepted)                                         |
| ----------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------- | ----------------------------------------------------------- |
| Thread header (the open thread)                       | Right end of the header bar, in a row                                | Bordered buttons (`btn`)              | Compact, Close, Stop                                        |
| Thread list header                                    | Right end, next to the "Threads" label                               | Square icon buttons (`ib`)            | 🔍 find, ✉ unread only, open folder new group, + new thread |
| Thread list, Hub (main) row                           | Right end of the row, directly below the "+" button of the header    | Square icon button (`ib`)             | closed folder collapse all groups                           |
| Thread list row                                       | Not on the row itself: right-click menu (long-press on touch)        | Menu items                            | Rename, Open in Discord, Move to top, Move to bottom, Close |
| Popover rows (top chips: Schedules, To-dos, PR cards) | **Left column** of the row, fixed width (74 px), before the row text | Text action with a leading symbol     | ✕ Cancel, ↺ Restore, ↺ Retry                                |
| Composer                                              | Inside the composer box, right side                                  | Icon buttons, then the primary button | 🎙 record, Send                                              |
| Recording bar                                         | Inside the bar, after the timer                                      | Small text buttons (`rb`)             | ⏸ Pause, ✕ Cancel, ✓ Done (sends)                           |
| Message                                               | On hover, top right of the message                                   | Small overlay buttons                 | Pin (Unpin when pinned), Mark unread                        |
| Pinned section, each pin                              | Right end of the pin header row                                      | Small text actions (`pa`)             | ↗ Jump, ✕ Unpin                                             |
| Profile menu                                          | Bottom of the menu, full width                                       | Bordered button                       | Sign out                                                    |

## Colour and symbol

- **Stops or removes something:** red (`--bad`). Uses the ✕ symbol in text actions. Examples: Stop, Close, Cancel, Sign out.
- **Starts, restores or retries:** accent blue (`--acc`). Uses ▶ or ↺. Examples: Restore, Retry.
- **Neutral actions:** the default button colour. Examples: Pause, Compact, Move to top.
- One primary (filled) button per area at most: Send in the composer, Create in the new-thread box.

## Confirmation

- **Irreversible, or kills running work:** two clicks. The first click changes the label to "Click again…" for 4 seconds (the `twoClick` helper). Examples: Close a thread, Dismiss a PR, Sign out.
- **Discards recorded input:** a modal with an explicit choice. Example: discarding a voice recording.
- **A voice recording streams in pieces:** the recorder cuts at silence (1 s quiet after at least 10 s of audio, or at 120 s) and sends each piece to the hub while you keep talking; the hub keeps them and, when you press Done, transcribes the whole recording in one pass (so the transcriber keeps its look-back context across pieces). Each piece stays on this device until the hub has it, and the piece being recorded is saved every 5 seconds (a crash or a closed tab loses the last few seconds at most). The hub deletes a recording nobody finished after 6 hours idle (see docs/operations.md). If a piece cannot be sent, nothing is dropped: a dialog offers Send, Save as file (one file per piece) or Discard (two clicks); it also appears on the next page load after a closed tab or crash.
- **Reversible or harmless:** one click, no confirmation. Examples: cancelling a schedule (it can be restored), Restore, Pause, Move to top.

## Results

- The result appears **where the action was**: it replaces the action text in place (e.g. "Dismissed.", "⚠ Dismiss failed: ..."). It does not go to the chat of whichever thread is open.
- A failure starts with ⚠ and says why in one short line.
- State shown elsewhere (chips, dots, counts) updates when the hub pushes the next state. The one exception is an action whose outcome is certain (Dismiss, Restore): the board moves the card at once so the owner sees it worked, and the next push replaces it with the real state.

## Links

- A card that links somewhere (PR cards open the PR) keeps its whole surface as the link. A row action inside it stops the click from opening the link.
- Links to other sites open in a new tab (`rel="noopener noreferrer"`).

## PR card labels

Top right of a PR card, in this order (all in the Ready list unless noted):

| Label    | Tone   | Meaning                                                                                                                                 |
| -------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| approved | purple | The owner approved the current head; the reason follows when something blocks the merge (`approved · checks failing`).                  |
| queued   | teal   | Queued to merge: in GitHub's merge queue or auto-merge enabled. Shown with or without `approved`; never moves the card out of its list. |

## Phone width

The page must never scroll sideways. A wide child (file chip, code, table, long URL) shrinks, wraps or scrolls inside its own box; it never widens `#chat`. Do not hide the symptom with `overflow-x: hidden` on `html` or `body`.

Check after any change to message, chip or composer CSS: `PW_DIR=<dir with node_modules/playwright-core> node scripts/mobile-width-check.mjs [shotDir] [tag]`. It starts a throwaway dev hub on port 18460 (`PORT` overrides), seeds a thread with a long URL, a long unbroken string, a code block, a table and long file chips, opens it in headless Chrome at 360x800, 412x915, two keyboard-height viewports and desktop, and exits 1 if `scrollWidth` exceeds the viewport or any element extends past it. It needs Chrome and playwright-core, so it is not part of `make check`.

## Chat layout

`#chat` is a four-row grid (header, pins, messages, composer) and `#msgs` and `#comp` have explicit `grid-row`s: a hidden `#pins` is not a grid item, and auto-placement would pull the composer up under the last message. The composer stays at the bottom of the pane for every thread. Check: `PW_DIR=<dir with node_modules/playwright-core> node scripts/composer-bottom-check.mjs [shotDir] [tag]` (port 18481, not part of `make check`).

## Chat scroll and images

An image arriving after a thread is opened must not push the end of the chat out of view, and must never move a chat the owner has scrolled up.

- **Reserve the space.** The hub reads an image's pixel size (`w`, `h` on the chat file record, `imageSize` in `src/service/media.ts`) when the message is recorded. The board sets the thumbnail's `width` (already scaled to the 260x180 box) and `aspect-ratio` from it, so the layout is final before the first byte arrives. Records from before this change have no size; the next rule covers them.
- **Stay anchored.** A `ResizeObserver` watches every message element. While the chat is stuck to the bottom (within 80 px) any growth re-applies `scrollTop = scrollHeight`; a chat scrolled up further is left alone. When a thread opens on its "New" line, growth re-aligns that line until the owner scrolls, touches or presses a key in the chat. `overflow-anchor` alone is not enough: it does not act on the first programmatic scroll.
- New content that shifts layout (late fonts, embeds) follows the same rule; do not add per-element scroll fixes.

Check after any change to chat scrolling or message CSS: `PW_DIR=<dir with node_modules/playwright-core> node scripts/image-scroll-check.mjs [shotDir] [tag]`. It starts a throwaway dev hub on port 18470 (`PORT` overrides), seeds threads with six images of different sizes served 0.5 to 1.5 s late, and exits 1 if the last message is not fully visible after the images load, the view moves when scrolled up, the "New" line leaves the view, or a window resize loses the bottom. Not part of `make check`.

## Image viewer

A plain left click on a chat image thumbnail opens the in-app viewer (`viewer.js`, a dialog over the board) instead of a new tab. A tab opened by the browser inherits the owner's per-site page zoom (the owner runs the hub tab at 150%), so every image came up enlarged and could not be scaled on its own. Middle click, Ctrl/Cmd/Shift/Alt click and "open in new tab" from the context menu are untouched: the thumbnail is still a link with `target="_blank"`, and only an unmodified left click is taken. Non-image file chips are unchanged (new tab).

- **Scale is in device pixels.** `imageview.js` (pure maths, unit-tested) draws an image at `natural size x scale / window.devicePixelRatio` CSS px. 100% therefore is one image pixel on one screen pixel at any page zoom (Chrome sets `devicePixelRatio` = OS scale x page zoom, so the zoom cancels). `outerWidth / innerWidth` was rejected: it is off by the window frame and docked DevTools. Limits: `devicePixelRatio` does not tell OS scaling from page zoom, so on a 125% display at page zoom 100% "100%" is true device pixels (smaller than a 1:1 CSS image); browser pinch zoom (`visualViewport.scale`) does not change it and is not compensated; changing the zoom while the viewer is open re-lays it out (Fit refits, other scales keep their value).
- **Fit** is the whole image inside the stage and never above 100%: a small image is not enlarged. Zoom range: Fit up to 800% (less for a huge image so the layout stays under 30000 CSS px). Above 200% the image is drawn with `image-rendering: pixelated` so pixels stay crisp.
- **Toolbar**: file name and "3 / 5", previous and next, Fit, -, scale readout, +, 100%, **Open in new tab** (labelled, blue, opens the raw image outside the hub, where the browser's own zoom applies), Download (`?dl=1`), close. On a phone every button is at least 44 px.
- **Keys**: Esc close, `+` / `-` zoom, `0` Fit, `1` 100%, Left/Right previous/next image of the thread, Tab stays inside the dialog. **Mouse**: wheel (with or without Ctrl) zooms around the cursor, drag pans when the image is larger than the window, double click toggles Fit and 100%. **Touch**: pinch zooms, one finger pans, double tap toggles Fit and 100%, a tap outside the image or the X closes.
- **Dialog**: `role="dialog"`, `aria-modal`, `aria-label` "Image viewer: <name>"; the board behind is `inert` while it is open; focus starts on Fit and returns to the thumbnail of the image shown last; the chat is never scrolled and nothing is marked read by opening or closing it.
- **Requests**: only the full image (the thumbnail already loaded the same URL); neighbours are not preloaded. The stored `w` and `h` of the file record size the box before the bytes arrive; the real natural size replaces them on load (older records have none).
- **Setting**: Owner popup, "Image scale": Fit (default), 100%, Last used. It is `imageScale` in the board settings (`fit`, `actual`, `last`), kept like Chat width. The last scale itself (`fit` or a number) stays in this browser's `localStorage` (`board.imageLast`), since it depends on the device.

Check: `PW_DIR=<dir with node_modules/playwright-core> node scripts/image-viewer-check.mjs [shotDir]` (throwaway dev hub on port 18490; not part of `make check`) seeds five patterned images (64x64, 300x200, 2400x1400, 8000x6000, 1200x12000) and fails if 100% is not natural size / dpr at emulated zoom 100/150/200%, Fit does not contain the image or enlarges a small one, a 64x64 does not reach 800% with only its two source colours on screen, a large image cannot be panned to each edge or freezes the page (frame over 1 s), a plain click does not open the dialog or a Ctrl/middle click does, Esc does not return focus, the chat scroll or read markers change, any key, wheel, double-click or Settings option fails, the Open in new tab button is missing or too small, or on a 390 px phone with touch the tap, pinch, drag, double tap, tap outside, 44 px buttons or no-sideways-scroll checks fail. Zoom is emulated (viewport size and `deviceScaleFactor`), not real browser zoom.

## Thread-list chips

Every chip in a thread row (model, alarm/todo count, bg, edit/review/ready) is one `.tag` box, and the unread pill is a fixed 14px-high `.upill`: same font size, padding and height, never a class name that another rule also uses (the group box was `.g`, which is also the green `.tag.g`, and its margin stretched the neighbours). Check: `PW_DIR=<dir with node_modules/playwright-core> node scripts/chip-height-check.mjs [shotDir] [tag]` seeds a dev hub on port 18463 with the row variants (model only, + ready, + bg + review, + alarm/todo/edit/pending/ready/unread, grouped, selected, a truncated long name, Hub row), opens the list on desktop and at 390 px and exits 1 if a chip is more than 1px taller or shorter than the first chip of its row or not vertically centred on it (a chip on a wrapped line is exempt), if the alarm/todo chips are not on the title row at its right edge or overlap the name, the unread pill is not directly after the name on the title row or moves the right chips when it appears, a long name is not truncated before the pill (also at 360 px), a green label is not "+N ready", the pending label is missing or the page scrolls sideways. With shotDir it also writes one crop per row kind. Not part of `make check`.

## Quota

One element for every width: the list footer, to the right of the Owner control (not in the top bar). One thin row per quota window, label then bar, no percentage text: `5h` over `7d` when the plan has a 5-hour window (Max; the writer adds `fiveHour` to the quota file only then), just `7d` otherwise. Bars: orange = used from the left, green = time left from the right, muted red where used is ahead of the clock; the whole element is dimmed when the quota file is stale. Percentages and reset times are in the tooltip and `aria-label` ("5-hour: 38% left, resets in 2h 10m · 7-day: 81% left, resets Sat 14:00"). The footer is never taller than the Owner button and does not push the thread list.

## Top-bar controls on a phone

The phone top bar is deliberate and stays as it is: at max-width 760px it hides Manual (the former Dismissed chip), Schedules/TODOs and CPU/MEM to save space, and the remaining PR chips (Editing, Pending, Reviewing, Ready) stay in one row at their normal size with their normal popover placement. Do not re-show, wrap or enlarge them.

Schedules and TODOs are reached from the Owner popup (profile bar at the bottom of the thread-list screen). At phone width it has two extra entries at the top, "Schedules" and "TODOs", each with its open count (the same counts as the desktop chips); on desktop the popup is unchanged. Tapping an entry closes the popup and opens the existing popover as a bottom sheet: full width, at most 75% of the screen height, page dimmed behind it, a 44px close button at the top right, and a tap on the dimmed page also closes it. Rows and actions in the sheet (todo checkbox, Cancel, Restore) are at least 44px high and need no hover. The sheet is attached to `#top` on a phone, not to the hidden `.sg` chips, so it does not depend on them being visible. No CPU/MEM or Dismissed on a phone.

Check: `PW_DIR=<dir with node_modules/playwright-core> node scripts/mobile-lists-check.mjs [shotDir]` seeds throwaway hubs on port 18461 (this checkout) and 18462 (the main checkout, `MAIN_DIR`, default the repo root above `.worktrees`), fails if the phone top bar differs from main (height, chips, Dismissed/Schedules/TODOs/CPU/MEM visible), then at 390x844 and 360x800 with touch emulation opens the Owner popup, taps both entries and fails if a sheet is missing, off-screen, wider than the viewport, has a touch target under 44px or no working close button (X and tap outside), or if completing/reopening a todo and cancelling/restoring a schedule by tap fails.

## Reload chip

When the hub restarts on a new version, the open board offers a reload. The hub reads its git HEAD sha and commit subject once at start-up (`git rev-parse` and `git log -1`, 3 s timeout each; fallback: package version plus start time, so every restart then counts as new) and sends it as `version: {id, short, subject}` in every state snapshot (`/api/state` and the SSE `state` event). The page remembers the first version it sees (`loadedVersion`); when a later snapshot, after the reconnect, carries a different `id`, a red chip "↻ Reload" appears in the THREADS header row, left of the search/mail/folder/+ icons. It is the unread pill's red (`var(--bad)`, white bold text) at the icons' 28px height. Tooltip: "New board version <sha7>: <subject>". A click runs `location.reload()`. No chip on first load or while the version is unchanged. On a phone (no hover) the short version also shows in small monospace beside the "Threads" label. Pure logic: `outdated` and `reloadTitle` in `version.js`.

Check: `PW_DIR=<dir with node_modules/playwright-core> node scripts/reload-chip-check.mjs [shotDir]` (dev hub on port 18487; not part of `make check`) restarts the dev hub with another `HUB_DEV_VERSION` (dev testkit only), and fails unless the chip is absent at first, appears with the tooltip, fits at 360px, and a click reloads the page.

## Refresh pull requests

A small circular icon-only button (the recycle arrow, `ib rfb`: 34px, chip border and background) sits in the top bar right after the PR chips. Tooltip: "Refresh pull requests" and, on the next line, "Updated hh:mm:ss" (last successful poll). When the PR feed is failing or its data is over 3 minutes old the button is tinted muted red (colour #d9726b, border rgba(217,114,107,.35), background rgba(217,114,107,.08) over #181c24; owner choice, variant B) and the tooltip explains what failed, since when, how old the chips are, when the hub retries and that a click refreshes now; the Owner-menu entry on a phone gets the same red and the same text as a second line. A click calls `POST /api/prs/refresh`; while it runs the arrow spins and the button is disabled, then the chips are fresh (the hub pushes the new state) and it re-enables. The result is not a message: the chips and the tooltip are the result; a failed request shows in the tooltip.

On a phone the button is hidden: the four PR chips already overflow a 390px bar, and the top bar stays as it is (same height, no new row). The Owner menu has "Refresh pull requests" as its first entry instead (above Schedules and TODOs); tapping it closes the menu and starts the refresh.

Check: `PW_DIR=<dir with node_modules/playwright-core> node scripts/pr-refresh-check.mjs [shotDir]` (throwaway dev hub with a stub feed on port 18480; not part of `make check`) seeds stale PRs, merges one in the stub, clicks the button and fails unless it spins and is disabled in flight, the Ready count drops, a click within 5 s starts no new poll, the desktop top bar height is unchanged, and the phone top bar is unchanged (or the Owner entry exists).

Check of the error state: `node scripts/pr-stale-check.mjs [shotDir]` (same PW_DIR; port 18481).

## Tab icon dot

While at least one thread has unread messages (any thread the hub counts, closed-looking ones included; the open thread only while it is not being read) the browser tab icon gets a red dot in its upper right corner, 40% of the icon wide with a thin dark ring. It clears when nothing is unread. `tabdot.js` draws `/favicon.svg` on a canvas and sets the result as a data URL on `link[rel=icon]`; the pure decision is `anyUnread` in `unread.js`. `renderSide` drives it and the icon is redrawn only when the yes/no changes. The document title is not changed and nothing is notified.

Check: `PW_DIR=<dir with node_modules/playwright-core> node scripts/tab-dot-check.mjs` (throwaway dev hub on port 18461; not part of `make check`). Headless Chrome has no tab strip, so it checks the link element and its pixels, not the tab itself.

## Middle click on a PR chip

Middle click on a top-bar PR chip (Manual, Editing, Pending, Reviewing, Ready) or a thread row's PR label (`+N edit/pending/review/ready`) opens every PR it counts in a new tab (https GitHub PR links only; tooltip "Middle click: open all in tabs"); left click still toggles the popup. The browser must allow popups for the site, else only the first tab opens: the top bar then shows a red "N of M tabs blocked: allow popups for this site" chip for 8 seconds. On a row label it does not select the thread. Schedule, todo and voice chips and the other top-bar chips are unchanged. Check: `scripts/chip-middle-check.mjs`.

## Question card in the PR list

A PR with `agent/question` is listed under Ready with the red tag `question` and a red card (red tint and left border instead of the green Ready look): the owner must act beyond a review. On thread rows, the Hub row and group headers it counts in `+N ready` like any Ready PR; there is no separate chip. Check: `scripts/pr-question-check.mjs`.

## Row chips in the thread list

The chips of a thread row (and of the Hub (main) row) are buttons. Second line, under the name: model, then the green background-task chip (`⚙ n`, dark green background, green text, tag height; hidden at zero; tooltip and aria-label "2 background tasks"; the status dot carries no number), then the PR labels in the top bar's order: `+N` purple (edit), yellow (pending, the Pending chip's colour), blue (review), colour and count only, and green (ready) with the word, `+N ready`; each carries the full words in its tooltip and aria-label ("2 ready pull requests in skyfolio"); dismissed has no label; the background-task count is the `⚙ n` chip after the model, not a PR label. Right-justified at the end of the line, in this order: the red ringing bell chip (`🔔 n`, fired alarms not yet cleared, see "Fired alarms"), then the pinned-count chip (pin icon and the number of pins of the thread; a click opens the thread, no popup; aria-label "3 pinned messages in <thread>"); both chips are hidden at zero, also on the Hub (main) row; a long line wraps rather than cutting labels. Title row (first line, after the status dot): the name, bold and bright while the thread has unread messages (read names keep the muted weight), then IMMEDIATELY after the name the unread pill (a small red pill with the number only, no word, `flex: none`; tooltip and aria-label "N unread messages"; hidden at zero; also on the Hub (main) row), then right-justified a microphone chip (`🎙 n`, voice messages being transcribed plus a recording being made now; hidden at zero on every row including Hub (main); a click opens the thread, no popup; tooltip and aria-label "2 voice messages transcribing, 1 recording now"), then the alarm-clock (schedules) and checkbox (todos) counts, all right-justified; the name is the only part that shrinks (ellipsis, `min-width: 0`), so the pill is never cut off and these chips never wrap, shrink or move whether or not the pill shows; they are hidden at zero on thread rows and always shown on the Hub row, which keeps the collapse-all folder button to their right. A click or tap opens a popup under the chip with ONLY that thread's items of that kind, headed "<thread>: Ready (6)". It is the same popover renderer as the top bar (`prPop`, `schedPop`, `todoPop`; the schedule and todo ones take an optional thread id, the pure filter is `ofThread` in `format.js`), so cards, approved/queued labels, Cancel/Restore and the todo toggle behave exactly as there. The click does not select the thread. A second click on the chip, a click outside, or Escape closes it; no hover-open. The popup is rebuilt on every feed update and follows its chip when the list scrolls. Chips keep the 18px tag height, show a pointer and a hover highlight, are keyboard focusable and carry an aria-label. On a phone the popup is the same top-anchored fixed panel the top-bar PR popovers use, with the X button. The top-bar chips are unchanged.

Check: `VIEW=desktop|phone PW_DIR=<dir with node_modules/playwright-core> node scripts/row-popups-check.mjs [shotDir]` (run once per view, port 18463) seeds a throwaway hub and fails if a popup lists another thread's items, its count differs from the chip, a click changes the selected thread, outside click or Escape does not close it, a feed update is not picked up, or a card action or todo toggle does not work.

## Collapsed group header chips

A COLLAPSED thread group's header adds up its members' row chips, right-justified, same components, order and colours as a row: first line the arrow, name, neutral total, then the same small red unread pill (number only, tooltip "N threads with unread messages", hidden at zero), then right-justified `🎙 n`, `⏰ n`, `☑ n`; second line the `+N` PR labels (green `+N ready`) with the summed `🔔 n` and pin-count chips right-justified at its end (the bell opens the group popup of its members' alarms, the pin chip does not toggle the collapse); all hidden at zero; an expanded header shows none. A click opens the same popover as a row chip but with ALL members' items of that kind, grouped by thread and headed "<group>: Ready (6)" (`ofThread` in `format.js` takes one id or a Set of ids); middle click on a PR chip opens all its PRs. The click does not toggle the collapse. Check: `scripts/group-agg-check.mjs`.

## Voice chip and the row dot

While a thread has a voice recording in flight (a recording being made in any browser, or finished and waiting or being transcribed) its row shows the microphone chip described under "Row chips" and its dot is green ("working", the same colour as a running turn) even when the session is idle or stopped; a thread that is waiting for a slot stays yellow. The dot title then reads "Green: a voice message is being recorded or transcribed". The rule is `rowState` in `voice.js`. A failed recording kept for retry is not counted. The recorder pings the hub on start, every 30 s and on cancel (best effort; see docs/operations.md, Voice recordings).

Check: `PW_DIR=<dir with node_modules/playwright-core> node scripts/voice-chip-check.mjs [shotDir]` (throwaway dev hub on port 18464 with a gated fake transcriber; not part of `make check`) fails if the chip count is wrong at any step (start 1, transcribing 1, second recording 2, delivered 1, stopped 0, same on the Hub row), the dot does not follow, a chip is more than 1px different in height from the alarm/checkbox chips, is not the first title chip, overlaps the name, or the page scrolls sideways, on desktop and at 390 px.

## Pinned messages

Any user, assistant or voice message can be pinned from its hover Pin button (a voice message only once its transcript is in). Pins are stored by the hub per thread (`prefs.pins` in `hub.json`, a snapshot of id, role, time and text, at most 50 per thread) and reach every open board through the `prefs` event. When a thread has pins, a "Pinned (N)" section sits sticky at the top of the chat: its header looks like a sidebar group header and collapses the whole section. The section has a fixed maximum height (300 px) and all pins scroll together inside it; a single pin never scrolls on its own. Each pin collapses on its own to one row (caret, author, time, first-line preview); expanded, it shows the whole message through the normal markdown renderer. Only a click on the pin's header row (caret, author, time) toggles it; a click in the expanded body does nothing, so its text can be selected and copied. Check: `PW_DIR=<dir with node_modules/playwright-core> node scripts/pin-select-check.mjs [shotDir]` (dev hub on port 18479; not part of `make check`). Jump scrolls the chat to the message and highlights it (it shows "Not loaded" when the message is outside the loaded history); Unpin removes it. A pinned message in the stream has an accent left border and a "pinned" tag. Collapse state is per browser (localStorage `board.pins`): section open, newest pin open.

## Fired alarms

An owner reminder (a schedule of kind `remind`: `!remind`, or a board-created reminder) still posts into the thread chat when it fires, and in addition becomes a fired alarm of that thread that stays until the owner clears it. Schedules with an `origin` (`agent`, `limit`) are the sessions' own and never appear in any schedule chip, count or popup (owner 2026-12-29). Assumption: only `remind` schedules are alarms; session wake-ups (`!in`, `!at`, thread-scheduled and limit-continue items, kind `session`) are not.

- **Storage.** `prefs.alarms` in `hub.json`: thread id (or `main`) to `[{id, t, text}]`, oldest first; `id` is the schedule id (a retried delivery adds no second alarm), `t` the fire time, text cut to 4000 chars, at most 50 per thread (the oldest drops). Optional, validated on load, survives restart, reaches every open board through the `prefs` event. Closing a thread without keeping its history drops its alarms.
- **Clear.** `POST /api/alarm/clear` with `{threadId, id}` (400 invalid, 404 unknown thread or alarm) removes one alarm everywhere. Nothing else removes it.
- **Pinned section.** Shown when the thread has alarms or pins; the header count is alarms plus pins, with a red "N alarm(s)" bubble when there are alarms. Alarms are always listed first, above every pin whatever the time: red left border and tint, bell, "Alarm", "fired hh:mm", the text through the normal markdown renderer, and one action, "✓ Clear" (no Jump, no Unpin). An alarm is not collapsible (always in full). Height cap and scrolling are the pinned section's own (300 px). The pure ordering is `pinnedList` in `pins.js`. Clicking a thread row's 📌 chip opens the thread and unfolds its Pinned section if folded (per-pin choices stay); a plain row click leaves the fold as is. Check: `scripts/pin-chip-check.mjs` (port 18485).
- **Thread list.** The red ringing chip (`🔔 n`, same 18px tag height) sits on the second line, right-justified, before the pinned-count chip (the right group is the bell, then the pin chip) (see "Row chips in the thread list"); hidden at zero on every row including Hub (main), summed in a collapsed group header. A click opens the same row popup as the other chips (`rowChip`, kind `alarm`; the pure helpers are `alarmCount` and `alarmItems` in `pins.js`) listing that thread's (or group's) fired alarms, each with "✓ Clear". The chip counts come from the prefs, not the board state. Owner spec change in the same build: `+N bg` became the `⚙ n` chip after the model chip, green PR labels show `+N ready`, the others `+N`.

Check: `PW_DIR=<dir with node_modules/playwright-core> node scripts/alarm-check.mjs [shotDir]` (throwaway dev hub on port 18477; not part of `make check`) fires reminders and a session item, then fails if a session item became an alarm, the bell or pin chip is not on the second line (bell, then pin, no unread bubble in the group), the unread pill is not directly after the name on line 1 (or the right chips move without it, or a collapsed group header lacks it), the green PR label is not `+N ready` with the full-word aria-label, the background count is not the `⚙ n` chip after the model chip, a collapsed group does not sum the alarms, the pinned section does not list alarms first (above newer pins), Clear does not remove the alarm and chip, or the page scrolls sideways, on desktop and at 390 px.
