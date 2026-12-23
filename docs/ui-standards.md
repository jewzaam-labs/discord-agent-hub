# Board UI standards: buttons and actions

Rules for where actions go on the board and how they look. They are drawn from placements the owner already accepted. New UI follows them, and a change to them is an owner decision. Consistency comes first: an action of the same kind looks and sits the same everywhere.

## Placement by context

| Context                                               | Where actions go                                                     | Style                                 | Examples (accepted)                                         |
| ----------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------- | ----------------------------------------------------------- |
| Thread header (the open thread)                       | Right end of the header bar, in a row                                | Bordered buttons (`btn`)              | Compact, Close, Stop                                        |
| Thread list header                                    | Right end, next to the "Threads" label                               | Square icon buttons (`ib`)            | 🔍 find, ✉ unread only, open folder new group, + new thread |
| Thread list, Hub (main) row                           | Right end of the row, directly below the "+" button of the header    | Square icon button (`ib`)             | closed folder collapse all groups                           |
| Thread list row                                       | Not on the row itself: right-click menu (long-press on touch)        | Menu items                            | Rename, Open in Discord, Move to top, Move to bottom, Close |
| Popover rows (top chips: Schedules, To-dos, PR cards) | **Left column** of the row, fixed width (74 px), before the row text | Text action with a leading symbol     | ✕ Cancel, ↺ Restore, ↺ Retry, ▶ Start now                   |
| Composer                                              | Inside the composer box, right side                                  | Icon buttons, then the primary button | 🎙 record, Send                                              |
| Recording bar                                         | Inside the bar, after the timer                                      | Small text buttons (`rb`)             | ⏸ Pause, ✕ Cancel, ✓ Done (sends)                           |
| Message                                               | On hover, top right of the message                                   | Small overlay button                  | Mark unread                                                 |
| Profile menu                                          | Bottom of the menu, full width                                       | Bordered button                       | Sign out                                                    |

## Colour and symbol

- **Stops or removes something:** red (`--bad`). Uses the ✕ symbol in text actions. Examples: Stop, Close, Cancel, Sign out.
- **Starts, restores or retries:** accent blue (`--acc`). Uses ▶ or ↺. Examples: Start now, Restore, Retry.
- **Neutral actions:** the default button colour. Examples: Pause, Compact, Move to top.
- One primary (filled) button per area at most: Send in the composer, Create in the new-thread box.

## Confirmation

- **Irreversible, or kills running work:** two clicks. The first click changes the label to "Click again…" for 4 seconds (the `twoClick` helper). Examples: Close a thread, Cancel a running review, Sign out.
- **Discards recorded input:** a modal with an explicit choice. Example: discarding a voice recording.
- **A voice recording streams in pieces:** the recorder cuts at silence (1 s quiet after at least 10 s of audio, or at 120 s) and sends each piece to the hub while you keep talking; the hub keeps them and, when you press Done, transcribes the whole recording in one pass (so the transcriber keeps its look-back context across pieces). Each piece stays on this device until the hub has it, and the piece being recorded is saved every 5 seconds (a crash or a closed tab loses the last few seconds at most). The hub deletes a recording nobody finished after 6 hours idle (see docs/operations.md). If a piece cannot be sent, nothing is dropped: a dialog offers Send, Save as file (one file per piece) or Discard (two clicks); it also appears on the next page load after a closed tab or crash.
- **Reversible or harmless:** one click, no confirmation. Examples: cancelling a schedule (it can be restored), Start now, Pause, Move to top.

## Results

- The result appears **where the action was**: it replaces the action text in place (e.g. "Review cancelled.", "⚠ No running review for that PR."). It does not go to the chat of whichever thread is open.
- A failure starts with ⚠ and says why in one short line.
- State shown elsewhere (chips, dots, counts) updates when the hub pushes the next state. The one exception is an action whose outcome is certain (Queue, Start now, Dismiss, Restore): the board moves the card at once so the owner sees it worked, and the next push replaces it with the real state.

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

## Top-bar controls on a phone

The thread-list screen shows every top-bar control at once, wrapped into rows with no horizontal scrolling (a control that needs a hidden swipe is not discoverable): Schedules and TODOs with their counts on the first row, then the PR chips (Dismissed, Editing, Pending, Reviewing, Ready), then CPU, MEM and the offline status. Every chip is at least 44px high. The quota stays in the profile bar. Each chip opens its popover as a bottom sheet: full width, at most 75% of the screen height, page dimmed behind it, a 44px close button at the top right, and a tap on the dimmed page also closes it. Rows and actions in a sheet (todo checkbox, Cancel, Restore, PR cards, process rows) are at least 44px high. Nothing depends on hover: on touch devices (`hover: none`) the popovers open by tap only. Desktop keeps the anchored popovers and hover; the close button is hidden there.

Check: `PW_DIR=<dir with node_modules/playwright-core> node scripts/mobile-lists-check.mjs [shotDir]` seeds a throwaway hub on port 18461 (`PORT` overrides), checks every chip is fully on screen and the page does not scroll sideways, taps every chip at 390x844 and 360x800 with touch emulation, and exits 1 if a sheet is missing, off-screen or wider than the viewport, has a touch target under 44px or no working close button (X and tap outside), or if completing/reopening a todo and cancelling/restoring a schedule by tap fails.
