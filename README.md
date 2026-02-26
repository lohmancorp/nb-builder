# NB Builder — Chrome Extension

Send any web page, selected text, or batch of links directly to your [NotebookLM](https://notebooklm.google.com) notebooks — right from the context menu. No local server, no API key, no configuration files.

---

## Features

### Context Menu Actions
Right-click anywhere on a page to access:

| Action | What it does |
|---|---|
| **Send Page to NotebookLM** | Sends the current page URL as a source. If the page is behind a login, the extension auto-detects this and sends the page content instead. |
| **Send Selected Text to NotebookLM** | Sends highlighted text as a "Copied text" source, including the source URL as attribution. |
| **Extract Links for NotebookLM** | Opens an overlay listing every link on the page. Select any combination, choose a notebook, and send them as URLs or fetched content. |
| **Send to Notebook ▶** | A submenu listing all your notebooks so you can pick the destination on the fly. Includes a **Create New Notebook…** option. |

### Extract Links Overlay
- Filter links by keyword
- Select All / Deselect All
- **Send as URLs** — NotebookLM fetches each URL directly (works for public pages)
- **Send as Content** — the extension fetches each page using your browser session (works for pages behind login)
- Choose destination notebook or create a new named one inline

### Notebook Management
- **Use Existing Notebook** — always send to the same configured notebook
- **Always Create New Notebook** — creates a fresh notebook (with a fixed name) on every send
- **Pick per-send** — use the context menu submenu to choose or create a notebook each time
- Notebook list is cached locally and auto-refreshes every 5 minutes; manually refresh from the popup

### Smart Page Detection
When sending a page, the extension automatically checks whether the page requires authentication. If it does, it sends the rendered text content (with your cookies) rather than a bare URL that NotebookLM couldn't access.

### No Server Required
Everything runs inside Chrome. The extension opens a background browser window on `notebooklm.google.com`, drives it to add your content, then closes it. Nothing is sent to any third-party server.

---

## Requirements

- **Google Chrome** (Manifest V3 — Chrome 109+)
- **A Google account** signed into Chrome and into NotebookLM
- Access to [notebooklm.google.com](https://notebooklm.google.com)

> **No API keys, no local server, no Python, no Node.js.**

---

## Installation

NB Builder is a local (unpacked) extension — it is not published on the Chrome Web Store.

1. **Download / clone** this repository to your Mac.
2. Open Chrome and go to `chrome://extensions`.
3. Enable **Developer mode** (toggle in the top-right corner).
4. Click **Load unpacked**.
5. Select the `extension/` folder inside this repository.
6. The 🔗 NB Builder icon will appear in your toolbar.

### First-time setup

1. Click the **NB Builder** toolbar icon.
2. Click **⚙ Settings**.
3. Choose a notebook mode:
   - **Use Existing Notebook** → click **🔄 Refresh** to fetch your notebooks, then pick one from the dropdown.
   - **Always Create New** → enter a default notebook name.
4. Click **Save Settings**.

You're done. Right-click any page to start sending.

---

## How It Works

```
Right-click action
      │
      ▼
background.js opens a hidden Chrome popup window → notebooklm.google.com
      │
      ├─ New notebook? → clicks "New notebook" → waits for /notebook/{id}
      │                → renames it via Chrome Debugger API (CDP)
      │
      ├─ Adds source (URL / pasted text) via the NotebookLM UI
      │
      └─ Closes the popup window → sends Chrome notification on success
```

The rename step uses the **Chrome Debugger API** (`Input.insertText`) to produce trusted keyboard events that Angular's data binding responds to — the same mechanism Playwright uses internally. You will briefly see a browser bar saying *"NB Builder started debugging this browser"* during the rename (about 1–2 seconds). This is a Chrome security notice and cannot be suppressed.

---

## Troubleshooting

### "Not signed in" error
Open [notebooklm.google.com](https://notebooklm.google.com) in Chrome and sign in to your Google account. The extension uses your existing browser session — no separate login step is needed.

### Notebook list is empty after clicking Refresh
- Make sure you are signed into NotebookLM in the same Chrome profile.
- NotebookLM may take a few seconds to load. Try clicking **Refresh** again after a moment.
- If you have no notebooks yet, create one on NotebookLM first.

### Source was added but the notebook name is wrong / still "Untitled notebook"
- This can happen if the extension ran the rename step before NotebookLM had finished its own auto-naming.
- The extension renames **before** and **after** adding sources (with a 5-second delay after) to catch both cases. If it still fails, try using a slower machine or check the Chrome DevTools console on the background service worker for errors.

### "NB Builder started debugging this browser" bar keeps appearing
This is expected — it appears for ~1 second each time the extension renames a notebook using the Chrome Debugger API and disappears automatically. It only occurs when creating a new notebook with a custom name.

### Extension stopped working after a Chrome update
Go to `chrome://extensions`, find NB Builder, and click the **🔄 refresh** icon on its card to reload the extension. If the problem persists, try removing and re-loading the unpacked extension.

### Context menu items don't appear
- Check that the extension is enabled at `chrome://extensions`.
- Some Chrome-internal pages (`chrome://`, `chrome-extension://`, the Chrome Web Store) block extensions by design — this is a Chrome restriction.

### Upload seems to hang / status stuck on "Uploading…"
The extension opens a background window and navigates NotebookLM on your behalf. This normally takes 10–30 seconds depending on your connection speed. If it hangs longer than 2 minutes, reload the extension and try again.

---

## Permissions Explained

| Permission | Why it's needed |
|---|---|
| `contextMenus` | Adds the right-click menu items |
| `storage` | Saves your settings and cached notebook list |
| `tabs` / `windows` | Opens and closes the hidden NotebookLM window |
| `scripting` | Injects scripts into the NotebookLM tab to click buttons and fill fields |
| `activeTab` | Reads the current page URL / content when you trigger a send |
| `notifications` | Shows a success/failure notification after each upload |
| `debugger` | Sends trusted keyboard input to rename notebooks (equivalent to Playwright's `.fill()`) |

---

## Project Structure

```
extension/
├── manifest.json        # Extension manifest (MV3)
├── background.js        # Service worker — all upload and notebook logic
├── link_extractor.js    # Content script — link overlay, SMART_SEND, name prompt
├── popup.html / .js     # Toolbar popup — status display and quick actions
├── options.html / .js   # Settings page
├── fonts.css            # Inter font (self-hosted)
└── icons/               # Extension icons (16, 48, 128 px)
```
