# Browser: how Snaprun drives Chrome, and what it costs

## Which browser (2026-12-02)

People need their own profile and sign-ins, so the `web_*` tools and `web_do` take a `browser`:

| `browser` | What | How Snaprun reaches it | One action (click or type, then settle and read) |
|---|---|---|---|
| `chrome` | The person's own Chrome, with their profile and logins | **Directly** over the DevTools protocol, when they have turned on remote debugging (`chrome://inspect/#remote-debugging`; off by default, so rare). Otherwise **through the Claude in Chrome extension**'s tools | direct: the same as `own`; extension: 377 ms to type into a field, 0.9 s to jump to text, 1.7 s for a click that loads an HN page |
| `pane` | The desktop app's browser pane (its own profile) | Its `mcp__Claude_Browser__*` tools | ~10 ms per call; 0.86 s for a click that loads an HN page |
| `own` | Snaprun's separate Chrome | The helper, over `--remote-debugging-pipe` | 102–114 ms in-page; server time + ~110 ms when it navigates |

- **Default when no browser is named:** the plugin option `browser` (`auto`). Under `auto`:
  1. the person's Chrome, if its remote debugging is on or the extension is connected;
  2. else the pane, when running in the desktop app;
  3. else Snaprun's own Chrome.

  A call that names a browser sets it for the calls after it. The listing's header says which browser it came from (`[your Chrome]`, `[browser pane]`, `[Snaprun's Chrome]`).
- **The same page script runs in all of them**, so listings, refs and `web_do` behave the same everywhere. Through the extension and the pane it runs in the page's own world, so the page could see `window.__snaprun`, and it is installed again on each new document. A `VERSION` in the script replaces an older copy left on a page.
- **Through the extension or the pane, each action is one `browser_batch` call:** the input, then a page-script call that waits in the page for quiet and reads it. Neither gives page events, so settle runs in the page: DOM and scroll quiet, finished downloads (`performance` resource entries), no finite animation. The Navigation API says when a click starts loading another document, and the mod then reads again on the new page.
- **Extension limits:**
  - **Results are cut at 1,000 characters**, per batch item. The read stays in the page (`__snaprun.out`), and the same batch fetches it in 900-character pieces, each closed by a marker. In the mod's copy of a batch's output, items are separated by a character the extension's display doesn't show.
  - **It withholds any result that looks like query-string or cookie data**, returning "[BLOCKED: Cookie/query string data]" in its place. A Meta Business Suite address with `?asset_id=…&business_id=…` blocked the first piece of every read there.
    - Reads through the extension carry the address without its query (`composer?…`).
    - A withheld piece becomes a gap: lines touching it are dropped and counted, the rest are listed.
  - **Reads are packed as ASCII, one element per line** (`pack()` in WebScript.js), so lengths count the same on both sides, and a read cut short still yields its whole lines (marked "partial").
  - **Its tools act only in the session's own tab group.** Snaprun opens its tab there and never touches the person's other tabs.
  - **Page dialogs** (alert, confirm) can't be answered through it.
- **Clicks through the extension and the pane are real clicks** (`isTrusted` true). They are given in the tool's screenshot coordinate frame, not page pixels:
  - The extension takes page pixels in a tab where no screenshot has been taken yet. After any screenshot it uses a scaled frame: 1568×764 for a 1920×936 page.
  - The pane always uses a scaled frame: 800×600 for a 1024×768 page.
  - So every click batch starts with a 0.1-scale screenshot, the frame is learned per page size, and clicks are scaled to it.
  - The first version passed page pixels to the extension. A real social-media scheduling run caught it: clicks landed 1.22× too far right and down.
- **Before each click by ref, the element's position is read again** (scrolled into view if needed). A target that is covered or gone is refused before any mouse event. A LinkedIn dialog that moved up 16 px had made a stale click open "Save this post as a draft?".
- **When a modal dialog is open** (`aria-modal="true"` or a modal `<dialog>`), only it is listed, with its own text. Text covered by something else is left out everywhere.
- **Navigation runs by script** (`location.assign`, `history.back`), and the reply names the address actually loaded. A page that stayed put (an upload in progress, a "Leave site?" prompt) is reported as not navigated. The extension's own navigate is used only from browser pages such as the new-tab page, where scripts can't run. It waits for the load event, and one LinkedIn wait took 62.8 s.
- **Every wait through the extension or the pane is capped at 8 s.** After that, the page is read as it is, with a "still loading or changing" note.
- **Every click by ref is checked.** The page script watches where the press lands (`expect()`). If it reaches another element, the call fails with what it hit, and typing or uploading after it stops. A click into a moved element fails as "landed on html … at 633,292".
- **A hidden pane has a 0×0 page,** and the listing says so.
- **Measured costs from the mod, through the extension:**
  - Any call: ~160 ms; the first of a session, ~700 ms.
  - A click: 262 ms.
  - The first injection of the page script: ~1.2 s.
- **Measured cost from the mod, through the pane:** 9–16 ms per call.
- **The direct connection to the person's Chrome:**
  - It uses the helper's WebSocket transport, with the port read from `DevToolsActivePort` in Chrome's profile folder.
  - Chrome asks the person to allow the connection.
  - The helper opens and drives only its own tabs there (and tabs those open), and disconnects at exit without quitting Chrome.
  - Tested against a Chrome started with `--remote-debugging-port`; the person's own Chrome has the setting off.

## Snaprun's own Chrome

2026-12-02. Chrome 158 on an M4 MacBook (16 GB), headed window, Snaprun's own profile. Times are the helper's own (`X-Snaprun-Ms` and the times in its replies); a call from the mod adds the socket round trip (~10–15 ms with `curl`).

## The design

- The helper starts the installed Chrome (or Chromium, Chrome for Testing, Canary) with `--remote-debugging-pipe`: DevTools protocol messages over fds 3 and 4, NUL-separated JSON. No TCP port is opened, so no other local process can attach.
- **Profile:** `~/Library/Application Support/Snaprun/Chrome` (mode 700). Chrome 136+ refuses remote debugging on the default profile, and a separate one keeps the person's everyday browser untouched. Sign-ins made in Snaprun's window persist there.
- **Window:** headed by default, so the person can watch and sign in; plugin option `browser_headless` (or `SNAPRUN_HEADLESS=1`) starts it without one. Flags keep an occluded window's timers and frames unthrottled, since settle waits on them.
- **Stale browsers:** a Chrome left on the profile by a helper that died (parent pid 1) is quit at launch. One owned by another live helper (another Claude session) is reported, not killed.
- **The page script:** `helper/Sources/snaprun-helper/WebScript.js` runs in an isolated JS world named `snaprun`. That world shares the DOM but not globals, so the page can't see or tamper with it. `Page.addScriptToEvaluateOnNewDocument` installs it as each document starts, so its DOM-change clock covers the load. The build embeds the file into the binary as a Swift string (`helper/Plugins/EmbedJS`), so the helper stays one file.
- **The listing:** what a person can act on (links, buttons, fields, checkboxes, radios, switches, dropdowns, tabs, options, menu items, focusable custom controls, pointer-cursor divs with no role), headings, dialogs and alerts, and visible text blocks.
  - Only elements on screen are listed, and an element is dropped when a hit test at its center lands on something else (a cookie banner, a modal). A closing line counts what is above, below or covered.
  - Walks open shadow roots and same-origin frames; cross-origin frames are counted, not listed.
  - Password values are masked.
  - It uses the iOS grammar, so `parseElements` and the deciders carry over:

```
news.ycombinator.com/ "Hacker News": 163 elements, read in 5 ms
e9 link "Hacker News" @130,12 98x17
e10 link "new" @233,12 27x17
e334 field "Email" = "ann@example.com" #email @71,86 147x22 required
e337 checkbox "I agree to the terms" #agree @34,151 13x13 checked
(12 above, 1 covered by something on top)
```

- **Refs:** the same RefTable as iOS (role, name, id/testid/name attribute, and which of its kind). Refs are mapped to the page script's element list each read, and a ref never given out is refused. Every input reads the page first and refuses a ref no longer on screen.
- **Input:**
  - Clicks are real mouse events (`Input.dispatchMouseEvent`) at the center of the element's visible part, after scrolling it into view. They are refused with what covers the element.
  - Typing clicks the field, then selects its text with `clear`, then `Input.insertText`, then Enter with `submit`.
  - A native `<select>` can't be clicked (its menu is the OS's), so typing into a dropdown chooses the matching option and fires `input` and `change`.
  - Keys, wheel scrolling, back, forward and reload, tabs, and JS dialogs (`Page.handleJavaScriptDialog`) are also supported.
  - A link that opens a new tab switches to it.

## Settle

After each input the helper waits until all three hold, capped at 3 s:
1. A main-frame navigation the input started has reached DOMContentLoaded.
2. No document, XHR, fetch or script request has been in flight for 100 ms. Images, fonts, media and beacons don't change the listing, and ads keep them going. A request older than 2 s is ignored (long polls, streams).
3. No DOM mutation or scroll for 100 ms, and no finite animation running. Infinite ones (spinners) are ignored.

A JS dialog ends the wait at once: the page is blocked until it is answered, and the listing says so. A click whose handler opens `alert()` gets no reply from Chrome until the alert closes, so input calls stop waiting when a dialog opens.

Chrome's own `networkIdle` lifecycle event was not used: it came 0.5–0.9 s after the page was usable (the research run in `browser-approach.md`).

## Measurements

| What | Time |
|---|---|
| Chrome cold start to the first read (headed, about:blank) | 690 ms |
| Read, example.com / HN front page / local form | 2 / 5–15 / 1–3 ms |
| Open example.com (navigate + settle) | 108 + 239 ms |
| Open news.ycombinator.com | 873–1492 + 140–249 ms |
| Click a link that navigates (HN "past" ↔ "comments", 6 runs) | dispatch 5–9 ms; settle 466–1173 ms, of which the network was 454–1164 ms |
| In-page click: checkbox, ARIA switch, pointer-cursor div, submit (local form) | dispatch 2–4 ms, settle 102–114 ms |
| Type 15 chars into a field / choose a dropdown option | 3–5 ms / 2 ms, settle ~105 ms |
| Click that opens `alert()` | 23 ms to the listing showing the dialog |
| Answer a dialog | 1–2 ms, settle ~111 ms |
| `scroll until` text far below | 110 ms, one jump |
| Link with `target=_blank` | 28 ms + 223 ms settle across both tabs |

- **The script at document start saved ~100 ms per navigation.** Before, the DOM clock started at the first call after the load, so every navigation paid another full 100 ms of quiet: DOM quiet came 105 ms after network quiet. It now comes 2 ms after.
- **In-page actions cost ~100 ms, almost all of it the quiet window.** `SNAPRUN_WEB_QUIET_MS` sets the window, for tuning. A shorter one would speed every action up and miss slower re-renders.
- **Known gap: changes on a timer.** A change a page makes 600 ms after a click, with no request, arrives after settle ends. Seeing page timers would mean hooking `setTimeout` in the page's own world, where the page could see it. `web_do` has a `wait` action for this case.

## Uploads (`web_upload`)

- **Snaprun's own Chrome:** `Page.setInterceptFileChooserDialog` catches the picker the upload button's click opens, then `DOM.setFileInputFiles` fills it.
- **The extension:**
  - The page script patches `HTMLInputElement.prototype.click` and `showPicker`, so the file input the page creates and opens is caught and labelled `snaprun-upload`.
  - The extension's `find` gives that input's ref, and its `file_upload` fills it (10 MB per call).
- **Both page styles work:** an input the page creates on click (Meta) and a hidden input behind a button (TikTok). Uploads take 0.15 s in Snaprun's Chrome and ~1.1 s through the extension.
- **The pane can't upload.**

## Many actions per call: `web_pick` and `web_steps` (2026-12-02)

A real run through the extension showed where the time goes. Each Snaprun action took ~1 s, but Claude's own turn between actions took 5–6 s. Picking 28 audience countries one call at a time took about 5 minutes, and `web_do` went astray on 3 of its 4 goals. So:

- **`web_pick(into, items)`** types each item into a typeahead, waits until its option appears (exact name or id first, so "Lithuania" beats "Vilnius, Lithuania"), clicks it, and moves on. On a test typeahead that answers in 400 ms: 6 countries in 3.8 s in Snaprun's Chrome, and ~2.8 s per item through the extension.
- **`web_steps(steps)`** runs a written list back to back. Targets are found by role and name, like `button "Next"` or `field "Locations"`, since refs change as the page does. Each step waits up to 3 s for its target and checks its result, and the run stops at the first failure. `save_as` keeps the steps, with `{{name}}` placeholders, in the plugin's store; `flow` plus `vars` replays them.

  A 9-step test post (custom dropdown, typeahead, a spin field, schedule, check) took:
  - **Snaprun's Chrome:** 1.5 s.
  - **Your Chrome through the extension:** 9.5 s.
  - **Replayed with new vars:** the same times, with no model call.
- **`web_do`'s model** got `pick` and `dismiss` actions. "Facebook only plus three countries" took 3 actions in 5.9 s.

Other fixes from the same run:
- **Settle waits for busy states:** `aria-busy`, a progress bar, or a short "Loading…" or "Searching…" text on screen.
- **Spin fields show their ARIA value,** for example `field "hours" = "3"`. The option a typeahead highlights is marked `active`.
- **Two kinds of dropdown.** A native `<select>` is role `select` (choose by typing its text); a custom one is `popup` (click it open, then click the option).
- **Clicks on `heading`, `text`, `alert` and `dialog` lines are refused** unless `force: true`, because they are content, not controls. `web_type` key `"dismiss"` closes an open dropdown: Escape, then focus moved away.
- **`web_do` runs within a time budget** (`max_seconds`, default 150). It returns with the steps done so far, and stops when its call is cancelled.
- **Reads through the extension ask for about as many pieces as the last read needed,** not always 14. A browser page such as the new-tab page fails at once instead of waiting 8 s.

## Faster through the extension: steps inside the page (2026-12-02)

Each round trip through Claude in Chrome costs ~160 ms, and an action that clicks and reads back costs ~1 s. So runs of steps that need no real input now run inside the page, in one extension call per run (`run()` in WebScript.js, called by `viaRun` in the mod):
- **Clicks** are a synthetic pointer and mouse sequence at the element's visible center, then `click()`. The step checks that something changed: the DOM, the address, focus, or the element's checked, expanded or selected state.
- **Typing** uses the browser's `insertText` command, which editors take as typing.
- **Keys** are synthetic key events on the focused element.
- **Typeahead picks** type, wait for the option, and click it.
- **Waits and checks** look for text on the page.

A step that has no effect falls back to real input for that one step. Uploads, and any click whose target is named like a final action (Schedule, Post, Publish, Share, Send, Submit, Pay, Buy, Delete, Confirm), always use real input. A step that loads another page ends the call and counts as done, from the progress the page script keeps in `sessionStorage`. `web_steps` reads the whole page only before a real-input step that needs a target, and once at the end.

Single actions also got cheaper:
- **The screenshot** that sets the click frame (and that the extension needs before it delivers clicks in a tab) is taken once per page load or size change, not before every click.
- **The position check** runs in the same batch as the click (`guard()`), and stops the batch if the element moved or is covered. Only then is the element placed again and the click retried.

Measured in the person's Chrome through the extension, on a local test page with a 400 ms typeahead:

| | Before | After |
|---|---|---|
| 9-step test post (saved flow) | 9.5 s | 4.6 s; in-page steps ~0.1 s each, the final "Schedule post" click 0.8 s |
| `web_pick`, 9 countries | ~2.8 s each | 5.8 s total, ~0.65 s each (0.4 s of it the page's own search) |
| `web_click`, one control | ~1 s | 0.39 s with the page's first screenshot, 0.22 s after |
| `web_click` on an element that moved since the read | a missed click | caught by the guard, placed again, clicked: 1.3 s |

Unknown so far: whether Meta, LinkedIn, TikTok or YouTube ignore synthetic clicks in places. The fallback to real input covers a step that does nothing, but not a step that does something wrong.

## Settle on the step's effect; a faster picker (2026-12-02)

From a code audit and settle research (notes `speed-code-audit.md`, `speed-settle.md`):

**Waits react to changes instead of polling.**
- `waitFor()` and `settle()` wake on the next DOM change (at most once per 16 ms), not on 25–80 ms timers.
- Changes that change nothing don't count: an attribute rewritten with the value it had, and `style` churn such as tickers and JS animations.
- Between steps inside the page, a step first checks its own effect (the DOM, focus, state or address changed; the typed text landed; the option appeared). Then come two animation frames (with a 34 ms timer standing in when a covered window pauses frames) and 40 ms of quiet instead of 100 ms. Reads that go back to Claude keep 100 ms.

**The network signal no longer goes blind on long-lived apps.**
- Finished downloads are observed with a `PerformanceObserver`.
- `getEntriesByType('resource')` stops at 250 entries, so on long-lived apps like Meta Business Suite settle had stopped seeing requests finish.

**Busy means blocking.**
- Only `aria-busy`, an indeterminate progress bar, or a short "Loading…" text counts.
- It must be on screen, not covered, and inside the open modal when there is one.
- An upload's progress bar with a percentage no longer holds every step for up to 3 s.

**The picker searches the field's own list.**
- That's the list in `aria-controls`/`aria-owns`, or the one visible listbox, instead of reading the whole page several times per item. The field is kept between items.
- An item with no option is given up once fresh results have stood still for 300 ms, or after 1.5 s with no change, instead of 5 s. The reply lists the options shown.
- Picks run in chunks of 10 per call.

**A real click that lands on the wrong element is stopped.** Its pointer, mouse and click events are cancelled before the page sees them, and the reply says so. Tested: a click on a "Schedule post" button while the target was another field did nothing.

**Uploads wait for the caught file input** instead of sleeping 400 ms.

Measured in the person's Chrome through the extension (local test page, 400 ms typeahead):

| | Before | After |
|---|---|---|
| 9-step test post (saved flow) | 4.6 s | 3.5 s; in-page steps ~45 ms each |
| `web_pick`, 14 countries, one with no match | ~0.65 s each, a miss 5 s | 8.1 s in all: ~0.5 s each (0.4 s of it the page's search), the miss ~1.5 s |

## One call per post: recorded flows with repair (2026-12-02)

Claude's own turns (~5–6 s each, ~20 per post) now cost more than the browser. So a recurring task becomes one call:

- **`web_record start <name>`** keeps every successful browser action as a flow step, targeted by role and name taken from the page it was done on. That covers single tools, `web_pick`, `web_steps` and `web_do`'s own actions.
- **`web_record save`** with `vars` turns the day's values into `{{placeholders}}` and stores the flow in the plugin's store. A list var (`"countries": [...]`) replaces a pick of exactly those items. `list`, `show`, `delete` and `discard` manage flows.
- **`web_steps flow <name>` with new `vars`** replays it in one call. A whole `"{{name}}"` takes a list as it is.
- **Repair.** A replayed step that can't find its target (renamed, moved, missing) goes to the decision model (`decision_model`, then `fallback_model`) as a goal for that step alone: at most 4 actions and 45 s. The saved flow is then patched with what worked, values turned back into placeholders. Final actions (Schedule, Post, Publish, Share, Send, Submit, Pay, Buy, Delete, Confirm) are never repaired, so they come back to Claude. `repair: false` turns repair off.

Tested in the person's Chrome through the extension, on the local test page:

| | Time |
|---|---|
| Recording the post by hand (7 actions, one Claude turn each) | 7 calls |
| Replay with 3 new countries | 1 call, 3.9 s |
| Replay after a "redesign" renamed "Facebook only" to "Only Facebook" | 1 call, 11.2 s; Opus repaired the step in 4.7 s, and the flow was patched |
| The next replay | 1 call, 2.5 s, no model call |

## Fixes from the Dec 3–5 field report (2026-12-02)

From the scheduling session's report (8 real posts a day on Meta Business Suite, LinkedIn, TikTok Studio, YouTube Studio), each reproduced on a local page and tested through the extension:

1. **Typing that silently failed.**
   - In-page typing no longer goes into rich editors (contenteditable, Lexical, Draft) or spin fields; it falls back to real typing.
   - Everything typed, in the page or for real, is read back. A field that doesn't show what was typed is an error, never success.
   - Meta's editor had kept only the last paragraph of a caption, and the tool reported success.
   - Tested: a two-paragraph caption went in with real typing and was confirmed.
2. **Name matching.**
   - A choice's name includes its icons' alt text: `option "Facebook Acme"` against `option "Instagram acme"`.
   - Matching tries exact case first, then ignores case, then a prefix, then a part. Two different names that match only by ignoring case are refused with both listed, not guessed.
   - `expect` and `wait_for` are case-sensitive.
   - Lookups no longer overwrite the element list that refs point at. The old behaviour made a ref after an in-page step point at another element, the likely cause of `web_click` and `web_type` sending each other back on Meta's "Post to".
3. **Panels that scroll on their own.**
   - A target that isn't on screen is searched for in the whole document (inside the open modal) and scrolled into view inside its panel.
   - "In view" now means inside every clipping panel, not only the window.
   - Plain scrolling moves the open dialog's own scroller.
   - Tested: a button low in a scrolling dialog was clicked in one step.
4. **Uploads go to the input whose `accept` fits the file:** a video into the video input, an image into the cover input. Old marks are cleared before and after each upload. Tested with both on one page.
5. **Spin fields** (`spin` in the listing) are set by stepping with Up or Down from their value, for example "3 → 1: 2 × ArrowDown"; AM/PM toggles. The value is read back.
6. **`web_record`.**
   - A step after which the page shows nothing different isn't recorded.
   - `steps` lists the recording, and `save` with `drop` leaves steps out by number.
   - Save suggests variables for long texts and for dates and times left fixed, including inside `wait_for`.
   - Save can run again on the same recording.
7. **Smaller fixes.**
   - **`web_drag`:** a real press, move and release, through the extension or over the DevTools protocol.
   - **Unnamed toggles** take the text of the row they sit in.
   - **Hidden 0×0 checkbox and switch inputs** are listed and clicked through their drawn track.
   - **Busy text** ("Loading…") is checked at most every 100 ms instead of every third call, and up to 20 characters.
   - **A click or drag by position right after a reload** reads the page once first, so it is scaled to the click frame.

Left as they are:
- **A slow first navigation from the new-tab page.** It uses the extension's own navigate, which waits for the page's load event (45 s once on LinkedIn); the extension refuses `about:blank` as a starting point.
- **An app that shows a typed value but keeps another** (LinkedIn's time field against its summary line). A field read-back can't see that; an `expect` on the summary does.
- **Spin-field stepping** is in the extension route only, not yet in Snaprun's own Chrome or the direct connection.

## Background tabs and changed captions (Dec 6 field report, 2026-12-02)

**Background tabs.**
- Tabs opened through Claude in Chrome (`web_tabs new`) stay in the background, and the extension has no way to bring a tab to the front.
- Real clicks don't land in a background tab, scaled or not; tested.
- The page can't tell: the extension makes every tab report `visibilityState: "visible"` and `hasFocus: true`.
- So before a real-input action (click, type, key, upload, drag), Snaprun asks the extension which tab Chrome shows (`selectedTabId`, rechecked at most every 3 s). On a background tab it then:
  - clicks, types plain fields and presses keys inside the page;
  - uploads by pressing the upload button inside the page, which also works in front tabs and now comes first;
  - refuses, with the reason, final actions (Schedule, Post…), typing into rich editors or spin fields, and drags.
- The listing says when a tab is in the background, and Claude's guidance says to do one post at a time in the front tab.
- Tested in a background tab: an in-page click opened a dialog, an upload through its button went to the right input, and typing into a rich editor was refused with the reason.

**A caption the page replaces later.**
- TikTok put the video's filename over the caption when the upload finished.
- At the end of a `web_steps` run, every field it typed into is read again. One that no longer shows its text fails the run and says what it shows now.
- A repaired typing step counts only if the field shows the text after the repair.
- Tested with a page that replaces the caption after a click: the run failed with "the field now shows NailsNative".

**Errors** show the failing batch item's own message, not the other items' output (an "armed" from an earlier item had appeared as the error).

## Native pickers, front tabs, uploads that don't block (Dec 7 field report, 2026-12-02)

1. **No OS file picker opens.**
   - On LinkedIn, an upload had caught the file input with the in-page press, which turned the catch off. A real-click fallback in the same batch then made the page open Finder's dialog.
   - Now the real click runs only when the in-page press caught nothing, and with the catch armed.
   - `armUpload()` catches the picker every way a page can open one:
     - `input.click()` and `showPicker()`;
     - a click that a `<label>` passes to its input (cancelled at capture);
     - the File System Access `showOpenFilePicker()`, answered with a stand-in input whose files become file handles.
   - A `<label>` that opens a file picker is listed as a button.
   - Tested: an FSA picker, a hidden input clicked from a button, and a label all took the file, and no OS dialog opened.
2. **Bringing Snaprun's tab to the front.**
   - The extension has no tool for it. So Snaprun sets the page title to a one-time marker, and AppleScript selects the Chrome tab that shows it.
   - This happens on `web_tabs select`, and before a real-input step that a background tab needs: a final action, typing into a rich editor or a spin field, a drag, or a click the page ignored inside it.
   - It needs macOS permission for the Claude app to control Google Chrome (System Settings > Privacy & Security > Automation). Without it, Snaprun stays inside the page on background tabs and says how to enable it. Not yet tested: on this Mac, AppleScript got "Not authorized to send Apple events to Google Chrome" (-1743).
3. **Final actions.** Only a button, link or menu item whose whole name is a commit word (Schedule, Post, Publish, Share, Send, Submit, Pay, Buy, Place order, Delete, Confirm, optionally with "now") counts. "Schedule post" (LinkedIn's clock icon), "Post to" and a "Schedule" tab no longer do.
4. **Uploads don't block.** `web_upload` returns once the file is in the input, without waiting for the site to process it. `{"await": "<done text>"}` waits up to 90 s, so it can come just before the cover and the final Schedule while the caption, audience and schedule are filled meanwhile. The end-of-run read-back still catches a caption the site replaces when the upload finishes.
5. **Repairs are judged by the effect.**
   - A click repair succeeds when the control (or its renamed version) was clicked, or what it opens or toggles is already shown. YouTube's "Show more" became "Hide advanced settings" after it was opened.
   - A typing repair succeeds when the field shows the text.
6. **`wait_for` and `expect` also match element names,** not only page text (a button named "Uploaded cover image").
7. **`scroll_to` searches open shadow roots,** which YouTube Studio's upload dialog is built from.
8. **Icon text is added to every choice,** whatever its name came from (also `aria-labelledby` and `aria-label`, `svg title`, `data-icon-name`).
9. **Refs belong to the tab they were read in.** After switching tabs, read the page again, or target by role and name.

## Review and test rounds (2026-12-02)

Two reviewers read the code, and a tester drove the tools through the extension on local pages that copy the hard patterns: a Lexical-style editor, a React-tracked field, a typeahead whose options come 300 ms late, a virtualised list, a shadow-root dialog, a toast over a button, and a date field that shows one value and holds another. After the fixes, a second tester and a fresh reviewer checked them, and their findings were fixed too.

- **Speed.** The 13-step test post through the extension went from 11.4–13.1 s to 8.0–8.2 s.
  - Waiting for the page no longer runs to its 3 s cap because of a spinner, an upload bar or an animation that was already there before the step, or that is off screen. Animations alone hold a step for at most 700 ms.
  - `web_steps` and `web_pick` no longer read the page before running in it.
  - A target off screen inside a panel is brought into view first, not after 3 s of polling.
  - Picks run 30 to a call.
  - The tab check before each click is gone: a click that never reaches the page (Chrome shows another tab) is detected where it lands, and is then done inside the page. A refused AppleScript is remembered for a minute.
  - The typed text is rechecked once for all fields.
  - What no model can fix (a tab in the background) fails at once, without a repair.
- **Wrong results that were reported as success.**
  - Typing into a `<select>` in steps sent the text to the field focused before. It now chooses the option.
  - An in-page run that lost its answer (a page change, or a long wait that timed out in the extension) counted the step under way as done. Runs now carry an id and store their result in the page; a step that left the page counts, a wait runs again, and a run still going is waited for.
  - A click's effect is judged after the focus it gives, and field values count as an effect (a calendar day sets a date field without changing the DOM). Keys are judged after the page reacted, so a key that worked is never sent twice.
  - `dismiss` says whether something closed. Popups that close on a press elsewhere get one, and a modal `<dialog>` gets `requestClose()`.
  - Scrolling moves the panel that actually scrolls (app shells scroll a panel, not the page), and says when nothing moved. `scroll_to` goes through virtualised lists in both directions.
  - Rows clipped away by a scrolled box are no longer listed.
  - A covered target says what covers it ("covered by alert \"Your draft was saved…\"").
- **Safety.**
  - A ref in steps is checked against the final-action rule by its role and name, and saved or recorded as role and name; flows never keep refs.
  - Repairs that click a final action stop the run, and only a repair the model saw succeed rewrites a saved flow.
  - `expect()` blocks a press that lands on a sibling.
- **Names and values.**
  - A dropdown named by aria shows its choice as its value (`popup "Select date" = "Dec 3, 2026"`).
  - An unnamed switch takes its own row's text, never a row shared with another toggle.
  - Text styled uppercase still matches `expect` and `wait_for`.
  - Picks clear a leftover item that had no option.

Not done:
- the 45 s first navigation from the new-tab page;
- Snaprun's own Chrome sends multi-line text into rich editors as one insert;
- a role=dialog without aria-modal is not treated as modal;
- recorded flows don't suggest vars for `expect` texts that hold a var's value.

## One tab, schedule as you go (Dec 8 field report)

Dec 8 with Snaprun took 14.5 min and about 45 calls for 8 posts. Dec 9 with the extension alone took 14.3 min and about 75 calls. Fixes:

- **Spin fields are checked by the value they keep in ARIA.** Meta's hours, minutes and AM/PM fields hold their value in `aria-valuenow`/`aria-valuetext`. The end-of-run check had read the input's text and failed runs whose values were right, which also blocked `save_as`.
- **Upload buttons are never clicked for real.** A real click on a picker opener can open Finder's file dialog. Snaprun now finds the file input without one, in this order:
  - the button itself, its label, or an input inside it or laid over it (TikTok's "Upload cover" is a transparent input over the button, now listed under the button's name);
  - then the button pressed inside the page, with the catch armed;
  - then the one input in the box around the button that fits the file.
- **A ref gone stale in steps** (the page was read again after a `scroll_to`) is looked up by the role and name it had.
- **Two elements with the same exact name are refused, not guessed.** For example, the day "8" of two months in a calendar. The error asks for a ref.
- **`web_tabs new` makes a new Snaprun tab group** when the old one was closed.
- **`dismiss` closes popups only:** lists, menus, popovers and small non-modal dialogs. With none open it sends no Escape, because Escape would close the dialog it is in (YouTube's upload dialog closes into a draft). `web_type`'s description now says so.

## web_do runs (Opus deciding)

- **The person's Chrome, through the extension:** two goals (open HN "new", then the first story's comments), 2 actions and 4 decisions, 6.4 s in all.
- **Snaprun's own Chrome:** one goal (open "past"), 1 action, 2.1 s; the click and settle took 367 ms.

## Not done yet

- **File choosers and downloads.**
- **Cross-origin iframes:** they need `Target.setAutoAttach` per frame.
- **A live view in the desktop pane:** screencast through the `Client` element.
