# 🎞️ Macro Recorder & Player — Chrome Extension

A Chrome extension that works like **Excel macros for websites**: record the steps you
perform on any page (clicks, typing, dropdowns, form submits, navigation) and replay
them later — either exactly as recorded, or **with inputs you provide at run time**
(parameterized macros using `{{variables}}`).

---

## Table of Contents

1. [Features](#features)
2. [Installation (Load Unpacked)](#installation-load-unpacked)
3. [Quick Start — Record & Replay in 60 Seconds](#quick-start--record--replay-in-60-seconds)
4. [Using Variables ("Given Input" / Excel-style Parameters)](#using-variables-given-input--excel-style-parameters)
5. [Editing, Exporting & Importing Macros](#editing-exporting--importing-macros)
6. [How It Works — Architecture Deep Dive](#how-it-works--architecture-deep-dive)
7. [File-by-File Reference](#file-by-file-reference)
8. [The Macro JSON Format](#the-macro-json-format)
9. [Limitations & Troubleshooting](#limitations--troubleshooting)
10. [Security & Privacy Notes](#security--privacy-notes)
11. [Ideas to Extend](#ideas-to-extend)

---

## Features

| Feature | Description |
|---|---|
| ⏺ **Recording** | Captures clicks, text input, dropdowns, checkboxes/radios, form submits, special keys (Enter/Tab/Esc), and page navigations. |
| ▶ **Playback** | Replays every step with realistic synthetic events; highlights each element so you can watch it work. |
| 🎯 **Variables** | Replace any recorded value with `{{name}}`; the popup asks for values before each run — just like macro parameters. |
| 🧠 **Smart selectors** | Prefers stable selectors (`#id`, `[name=…]`, `[data-testid]`, `[aria-label]`), falls back to CSS paths and even *text matching* if the DOM changed. |
| ⏳ **Auto-waiting** | Each step waits up to 8 s for its element to appear — no brittle fixed sleeps. |
| 🌐 **Cross-navigation** | When a click/form-submit loads a new page, playback resumes automatically after the page finishes loading. |
| ✏️ **Step editor** | Delete unwanted steps, change typed values, convert values into variables. |
| 💾 **Library** | Macros persist in `chrome.storage.local`; rename, delete, export/import as JSON files. |

---

## Installation (Load Unpacked)

1. Open Chrome and go to `chrome://extensions`.
2. Toggle **Developer mode** (top-right corner).
3. Click **Load unpacked**.
4. Select the **`extension/`** folder of this repository (the one containing `manifest.json`).
5. Pin the 🎞️ icon to your toolbar via the puzzle-piece menu.

> No build step, no dependencies — plain Manifest V3 JavaScript.

---

## Quick Start — Record & Replay in 60 Seconds

Example: record a login flow.

1. Navigate to the login page (e.g. `https://example.com/login`).
2. Click the extension icon, type a name like **"Login"**, then press **⏺ Start Recording**.
   The icon shows a red **●REC** badge.
3. On the page:
   - Type your username → **pause ~1 second** (each field is captured as one "type" step when you pause).
   - Type your password → pause.
   - Click **Sign in**.
4. Click the icon again → **⏹ Stop**. Your macro appears in **My Macros**.
5. Log out, then press **▶ Run** on the macro — Chrome fills the form and signs you in by itself.

### What gets recorded

| You do… | Recorded step |
|---|---|
| Load/open a page | `navigate` |
| Click any element | `click` (stored with a smart selector) |
| Type into a text field (then pause ≈0.7 s) | `input` with the final value |
| Pick from a `<select>` | `select` |
| Tick a checkbox / radio | `checkbox` |
| Submit a form | `submit` |
| Press Enter / Tab / Escape outside a form | `keypress` |

Deliberately **not** recorded: mouse movement/hover, scrolling, file uploads
(browsers forbid scripted file selection), right-click context menus.

---

## Using Variables ("Given Input" / Excel-style Parameters)

This is the feature that turns a dumb recording into a reusable macro.

### Method A — Convert while editing (recommended)

1. Record the flow once (e.g. a search where you typed `apple`).
2. Open **✏ Edit** on the macro.
3. In the step's value field, replace the literal text with a placeholder:
   ```
   {{searchTerm}}
   ```
4. Save. Now press **▶ Run** — the popup shows an input box labeled `searchTerm`.
   Whatever you type is used for that run. Run it again with `banana` and it searches for bananas.

You can mix literals and variables inside one value: `Hello {{name}}, order {{orderId}}`.

### Method B — Prompt at play-time automatically

If a step references `{{someVar}}` but you didn't fill it in the dialog, the player pops a
browser prompt on the page asking for the missing value.

### Built-in pseudo-variables

Available in any step value without defining anything:

| Token | Expands to |
|---|---|
| `{{$timestamp}}` | current epoch ms |
| `{{$date}}` | today, e.g. `2026-12-29` |
| `{{$random}}` | random alphanumeric string (useful for unique usernames/emails while testing) |

*(Implemented in `subst()` inside `player.js` — add more there easily.)*

---

## Editing, Exporting & Importing Macros

- **✏ Edit** — per-step list; edit values/URLs inline, remove steps with ✕, turn values into `{{vars}}`.
- **🏷 Rename / 🗑 Delete** — manage the library.
- **⬇ Export** — downloads the macro (or *all* macros) as a human-readable JSON file. Great for
  version control or sharing with teammates.
- **⬆ Import** — load a previously exported JSON file (single macro or array). IDs are regenerated
  on import so you never clobber an existing macro.

---

## How It Works — Architecture Deep Dive

Manifest V3 splits the extension into four cooperating parts:

```
┌───────────────────────────────  Chrome  ───────────────────────────────┐
│                                                                        │
│  popup.html/js            background.js (service worker)               │
│  ─ UI, dialogs,           ─ owns recording state                       │
│    import/export    ───►  ─ stores macros in chrome.storage.local      │
│                           ─ injects scripts, resumes after navigation  │
│                                    │                                   │
│                                    ▼                                   │
│                          web page (content world)                      │
│   ┌───────────────────────────────────────────────────────────────┐    │
│   │ utils.js     selector builder + resolver + highlighter        │    │
│   │ recorder.js  listens to real user events → sends MR_STEP      │    │
│   │ player.js    receives steps → dispatches synthetic events     │    │
│   └───────────────────────────────────────────────────────────────┘    │
└────────────────────────────────────────────────────────────────────────┘
```

### 1. Recording pipeline

1. Popup sends `MR_START_RECORD` → background creates an empty macro object
   `{id, name, steps: []}` in storage and tells the tab's `recorder.js` to start.
2. `recorder.js` attaches **capture-phase** listeners (`document.addEventListener(..., true)`)
   so it sees events *before* the website's own handlers can stop them.
3. For each event it builds a **step**: the action type plus a selector produced by
   `utils.js → MR.selectorFor(el)`:
   - tries `#id` → `tag[name=…]` → `[data-testid]` → `[aria-label]` → short class path,
     keeping only selectors that match **exactly one** element;
   - otherwise falls back to a positional `body > div:nth-of-type(…) …` chain.
4. Text typing is **debounced 700 ms** so one field = one step holding the final value
   (instead of 40 keystroke steps).
5. Every step is messaged to the background (`MR_STEP`), which appends it to the macro
   (with duplicate-click de-bouncing).

### 2. Playback pipeline

1. Popup collects variable values → sends `MR_PLAY {macroId, variables}`.
2. Background injects `utils.js` + `player.js` into the tab, then executes
   `window.MR_PLAY_STEPS(steps, variables, options)`.
3. For each step, `player.js`:
   - substitutes `{{variables}}` in values,
   - **waits** (polling up to 8 s) until `MR.findBySelector(step)` finds the element —
     falling back to alternative selectors and finally to visible-text matching,
   - scrolls it into view and briefly outlines it in orange,
   - fires the action:
     - **click** → full `mousedown → mouseup → click` MouseEvent sequence,
     - **input** → sets `.value` via the **native property setter** then dispatches
       `input` + `change` events. This is essential: React tracks values through its own
       descriptor, and plain `el.value = x` would be silently reverted by React.
     - **select/checkbox** → same value-setter technique / synthetic click,
     - **keypress** → `keydown/keypress/keyup` KeyboardEvents.
4. **Navigation handling:** if a step causes the page to unload (link click, form submit,
   `navigate` step), the player messages the background (`MR_NAVIGATION, remainingFrom`),
   the background waits for `tabs.onUpdated status === 'complete'`, re-injects the player,
   and continues with the remaining steps. This makes multi-page flows work.

### 3. Persistence

Everything lives under two keys in `chrome.storage.local`:

- `macros` — array of macro objects (see format below). Survives browser restarts.
- `__mr_state__` — current session (`idle | recording | playing`, tab id, resume index),
  so playback can survive even if the MV3 service worker is recycled mid-run.

---

## File-by-File Reference

| File | Role | Key functions to read |
|---|---|---|
| `manifest.json` | MV3 declaration: permissions, content script, popup, service worker | — |
| `background.js` | Orchestrator & storage | message router `chrome.runtime.onMessage`, `playSlice()`, `waitForTabComplete()` |
| `recorder.js` | Captures user events → steps | `onClick/onInput/onChange`, `elementInfo()`, `clickableAncestor()` |
| `player.js` | Executes steps synthetically | `MR_PLAY_STEPS()`, `runStep()`, `setValue()` (React-safe), `subst()` (variables) |
| `utils.js` | Selector intelligence shared by both sides | `MR.selectorFor()`, `MR.findBySelector()`, `MR.highlight()` |
| `popup.html/css/js` | The UI: record controls, library, run dialog, step editor, import/export | `extractVariables()`, `openRunDialog()`, `openEditor()` |
| `icons/*` | Toolbar/store icons | — |

---

## The Macro JSON Format

```jsonc
{
  "id": "m_lz3k9_ab12",
  "name": "Login to site X",
  "createdAt": 1735459200000,
  "startUrl": "https://example.com/login",
  "speed": 1,
  "steps": [
    { "action": "navigate", "url": "https://example.com/login" },
    { "action": "input",  "selector": "#email", "tag": "input",
      "value": "{{userEmail}}" },
    { "action": "input",  "selector": "input[name='pass']", "tag": "input",
      "value": "{{password}}" },
    { "action": "click",  "selector": "button.submit", "tag": "button", "text": "sign in" }
  ]
}
```

Every step also carries `text`, `x`, `y`, `timestamp` recorded at capture time (used for
fallback matching and display). Because the format is plain JSON, you can hand-edit macros,
keep them in Git, or generate them programmatically and **import** them.

---

## Limitations & Troubleshooting

| Symptom | Cause / Fix |
|---|---|
| Can't record/play | Chrome forbids extensions on `chrome://`, Web Store, and other extension pages. Use normal `http(s)://` sites. |
| "Recorder failed to attach" | Page was open before install/update → reload the tab once, then start again. |
| Element not found during run | Site redesigned or content is lazy-loaded. Open **✏ Edit** and check the step's selector; the player already retries by text. Adding a `wait` isn't needed — it auto-waits 8 s. |
| Runs too fast for the site | Increase pacing by editing `baseDelay` in `background.js → DEFAULTS` (ms between steps). |
| Iframes | Recording captures actions inside iframes; playback targets the top frame only. Extend `target: {allFrames:true}` in `injectPlayerFiles()` if you need cross-frame replay. |
| Password managers autofill | Autofill happens after playback reads the field; pass passwords as run-time variables instead of relying on the recorded value. |
| CAPTCHAs / 2FA | Cannot (and should not) be automated — insert a manual pause by splitting the flow into two macros. |

---

## Security & Privacy Notes

- **All data stays local.** Macros are stored in `chrome.storage.local` on your machine; nothing is transmitted anywhere.
- `host_permissions: <all_urls>` is required because a general-purpose recorder must work on any site you choose. If you prefer, narrow it in `manifest.json` to the sites you actually automate.
- Be careful storing real passwords in macros — they sit unencrypted in your profile. Prefer `{{password}}` variables entered at run time.
- Only import macro JSON from sources you trust (a malicious macro could point steps at unexpected sites, though it cannot escape the browser sandbox).

---

## Ideas to Extend

- **Loop / repeat N times** — wrap `steps.slice(a,b)` in a loop in `player.js`.
- **CSV-driven runs** — import a CSV and execute the macro once per row (true Excel-macro parity).
- **Conditional steps** — add `{"action":"ifExists","selector":…,"skip":n}` handled in `runStep()`.
- **Keyboard shortcut** — `commands` key in the manifest to start/stop recording.
- **Drag & hover actions** — extend `recorder.js` listeners; dispatch `dragstart/drag/drop` sequences.
- **Export as Playwright/Puppeteer script** — walk `steps[]` and emit code; great for CI.

---

*Built with plain Manifest V3 — no frameworks, no build tools. Read the heavily-commented
source files alongside this document for full implementation detail.*
