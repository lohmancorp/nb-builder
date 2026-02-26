/**
 * background.js — NotebookLM – Builder v2.0 (Pure Extension, No Server)
 *
 * Replaces the Flask + Playwright backend by driving NotebookLM directly
 * via hidden Chrome popup windows and chrome.scripting.executeScript.
 *
 * Architecture:
 *   - Opens a 1×1 minimized popup window off-screen on notebooklm.google.com
 *   - User sees no tab appear in their browser — fully headless
 *   - Injects self-contained async scripts that click buttons / fill fields
 *   - Closes the window when done
 *   - Persists state in chrome.storage (local = notebook cache, sync = config)
 */

const NOTEBOOKLM_URL = 'https://notebooklm.google.com';

// ─── Utilities ────────────────────────────────────────────────────────────────

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ─── Status Management (popup reads chrome.storage.session) ──────────────────

async function updateStatus(status, message = '', extra = {}) {
    try {
        await chrome.storage.session.set({
            uploadStatus: { status, message, ...extra, updatedAt: Date.now() }
        });
    } catch { /* session storage unavailable during SW startup */ }
}

// ─── Storage Helpers ──────────────────────────────────────────────────────────

async function getConfig() {
    return chrome.storage.sync.get({
        notebookMode: 'existing',
        notebookUrl: '',
        notebookName: ''
    });
}

async function getCachedNotebooks() {
    const { notebooks } = await chrome.storage.local.get({ notebooks: [] });
    return Array.isArray(notebooks) ? notebooks : [];
}

async function saveNotebooks(notebooks) {
    await chrome.storage.local.set({ notebooks });
}

// ─── Tab Helpers ──────────────────────────────────────────────────────────────

/**
 * Open a headless popup window: 1×1, minimized, positioned off-screen.
 * Nothing appears in the user's tab bar.
 * Returns { tabId, windowId } — use tabId for scripting, windowId to close.
 */
async function openHiddenWindow(url) {
    // Use a real viewport (1280×720 — same as Playwright headless default) so Angular's
    // virtual scroller actually renders notebook cards into the DOM.
    // A 1×1 window produces an empty DOM — nothing to click or scrape.
    // type:'popup' keeps it out of the user's tab bar; focused:false keeps it behind
    // existing windows and doesn't interrupt the user.
    const win = await chrome.windows.create({
        url,
        type: 'popup',
        focused: false,
        width: 1280,
        height: 720,
    });
    return { tabId: win.tabs[0].id, windowId: win.id };
}

async function waitForTabLoad(tabId, timeout = 60000) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error('Tab not found');
    if (tab.status === 'complete') return tab.url;

    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            chrome.tabs.onUpdated.removeListener(listener);
            reject(new Error('Tab load timeout'));
        }, timeout);
        function listener(id, info, updatedTab) {
            if (id === tabId && info.status === 'complete') {
                clearTimeout(timer);
                chrome.tabs.onUpdated.removeListener(listener);
                resolve(updatedTab.url);
            }
        }
        chrome.tabs.onUpdated.addListener(listener);
    });
}

async function waitForTabUrl(tabId, urlSubstring, timeout = 30000) {
    const current = await chrome.tabs.get(tabId).catch(() => ({ url: '' }));
    if (current.url?.includes(urlSubstring)) return current.url;

    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            chrome.tabs.onUpdated.removeListener(listener);
            reject(new Error(`Timeout waiting for URL containing: ${urlSubstring}`));
        }, timeout);
        function listener(id, info) {
            if (id === tabId && info.url?.includes(urlSubstring)) {
                clearTimeout(timer);
                chrome.tabs.onUpdated.removeListener(listener);
                resolve(info.url);
            }
        }
        chrome.tabs.onUpdated.addListener(listener);
    });
}

async function closeWindow(windowId) {
    try { await chrome.windows.remove(windowId); } catch { /* already closed */ }
}

async function execInTab(tabId, func, args = []) {
    const results = await chrome.scripting.executeScript({ target: { tabId }, func, args });
    return results?.[0]?.result;
}

// ─── NotebookLM: Get Notebook List ───────────────────────────────────────────

/** Self-contained DOM scraper. Injected into the NotebookLM tab. */
function _scrapeNotebooks() {
    const results = [], seen = new Set();
    const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

    // Strategy 1: legacy project-{uuid}-title ID pattern
    document.querySelectorAll('[id^="project-"][id$="-title"]').forEach(el => {
        const m = el.id.match(/^project-([0-9a-f-]{36})-title$/i);
        if (!m || seen.has(m[1])) return;
        seen.add(m[1]);
        const title = el.textContent.trim().replace(/\s+/g, ' ');
        if (title) results.push({ title, url: `https://notebooklm.google.com/notebook/${m[1]}` });
    });

    // Strategy 2: anchor links with /notebook/{uuid}
    if (!results.length) {
        document.querySelectorAll('a[href*="/notebook/"]').forEach(el => {
            const m = (el.href || '').match(/\/notebook\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
            if (!m || seen.has(m[1])) return;
            seen.add(m[1]);
            const heading = el.querySelector('h1,h2,h3');
            const titleEl = el.querySelector('[class*="title"],[id*="title"]');
            const title = (
                (heading?.textContent) || (titleEl?.textContent) ||
                el.getAttribute('aria-label') || el.textContent || ''
            ).trim().split('\n')[0].replace(/\s+/g, ' ').substring(0, 120);
            if (title) results.push({ title, url: `https://notebooklm.google.com/notebook/${m[1]}` });
        });
    }

    return results;
}

async function fetchNotebooks() {
    let win;
    try {
        await updateStatus('busy', 'Fetching notebooks from NotebookLM…');
        win = await openHiddenWindow(NOTEBOOKLM_URL);
        const landedUrl = await waitForTabLoad(win.tabId);

        if (!landedUrl || landedUrl.includes('accounts.google.com')) {
            throw new Error('Not signed into Google. Open NotebookLM in Chrome and sign in first.');
        }

        await sleep(5000); // let Angular fully render the notebook list

        let notebooks = await execInTab(win.tabId, _scrapeNotebooks);

        // Scroll to trigger lazy-loading and retry if empty
        if (!notebooks?.length) {
            await execInTab(win.tabId, () => window.scrollTo(0, document.body.scrollHeight));
            await sleep(2000);
            notebooks = await execInTab(win.tabId, _scrapeNotebooks);
        }

        return notebooks || [];
    } finally {
        if (win) await closeWindow(win.windowId);
        await updateStatus('idle', '');
    }
}

// ─── NotebookLM: Add Single Source ───────────────────────────────────────────

/**
 * Self-contained source-adding script. Injected into a NotebookLM notebook tab.
 * args: [sourceType, content, title, notebookName]
 *   sourceType: 'url' | 'text'
 *   content: the URL string or text body
 *   title: source title (text mode only)
 *   notebookName: if set, rename the notebook after adding
 */
async function _nbAddSource(sourceType, content, title, notebookName) {
    const sleep = ms => new Promise(r => setTimeout(r, ms));

    function clickButton(label, maxMs = 12000) {
        return new Promise(resolve => {
            const end = Date.now() + maxMs;
            const id = setInterval(() => {
                const btn = Array.from(document.querySelectorAll('button'))
                    .find(b => b.textContent.includes(label));
                if (btn) { clearInterval(id); btn.click(); resolve(true); }
                else if (Date.now() > end) { clearInterval(id); resolve(false); }
            }, 300);
        });
    }

    function fillField(ariaLabel, placeholder, value, maxMs = 10000) {
        return new Promise(resolve => {
            const end = Date.now() + maxMs;
            const id = setInterval(() => {
                const el = document.querySelector(`[aria-label="${ariaLabel}"]`) ||
                    document.querySelector(`[placeholder="${placeholder}"]`);
                if (el) {
                    clearInterval(id);
                    const proto = el instanceof HTMLTextAreaElement
                        ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                    const setter = Object.getOwnPropertyDescriptor(proto, 'value');
                    if (setter?.set) setter.set.call(el, value); else el.value = value;
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                    resolve(true);
                } else if (Date.now() > end) { clearInterval(id); resolve(false); }
            }, 300);
        });
    }

    function waitDialogClose(maxMs = 15000) {
        return new Promise(resolve => {
            const end = Date.now() + maxMs;
            const id = setInterval(() => {
                if (!document.querySelector('.cdk-overlay-backdrop-showing')) { clearInterval(id); resolve(true); }
                else if (Date.now() > end) { clearInterval(id); resolve(false); }
            }, 300);
        });
    }

    // Open Add sources if dialog not already open
    const dialogOpen = !!document.querySelector('.cdk-overlay-backdrop-showing');
    if (!dialogOpen) {
        if (!await clickButton('Add sources', 15000))
            return { ok: false, error: 'Could not find Add sources button' };
        await sleep(2000);
    }

    if (sourceType === 'url') {
        if (!await clickButton('Websites', 10000))
            return { ok: false, error: 'Websites button not found' };
        await sleep(1500);
        if (!await fillField('Enter URLs', 'Paste any links', content, 10000))
            return { ok: false, error: 'URL field not found' };
        await sleep(500);
        if (!await clickButton('Insert', 8000))
            return { ok: false, error: 'Insert button not found' };

    } else { // text
        if (!await clickButton('Copied text', 10000))
            return { ok: false, error: 'Copied text button not found' };
        await sleep(1500);
        if (title) await fillField('Title', 'Source title', title.substring(0, 200), 5000);
        const filled = await fillField('Paste your text', 'Paste your text', content, 8000);
        if (!filled) {
            // Fallback: fill last textarea in overlay
            const areas = document.querySelectorAll(
                '.cdk-overlay-container textarea, mat-dialog-container textarea');
            const last = areas[areas.length - 1];
            if (last) {
                const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
                if (setter?.set) setter.set.call(last, content); else last.value = content;
                last.dispatchEvent(new Event('input', { bubbles: true }));
                last.dispatchEvent(new Event('change', { bubbles: true }));
            }
        }
        await sleep(500);
        if (!await clickButton('Insert', 8000))
            return { ok: false, error: 'Insert button not found' };
    }

    await waitDialogClose(15000);
    await sleep(2000);

    // Rename notebook if requested — simulate real typing so Angular's ngModel picks it up
    if (notebookName) {
        await new Promise(resolve => {
            const end = Date.now() + 8000;
            const id = setInterval(async () => {
                const input = document.querySelector('input.title-input');
                if (input) {
                    clearInterval(id);
                    input.click();
                    input.focus();
                    await sleep(300);
                    // Clear existing value by selecting all and firing input with empty string
                    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
                    nativeSetter.set.call(input, '');
                    input.dispatchEvent(new Event('input', { bubbles: true }));
                    await sleep(100);
                    // Type each character individually so Angular's (input) handler sees each keystroke
                    for (const char of notebookName) {
                        const current = input.value;
                        nativeSetter.set.call(input, current + char);
                        input.dispatchEvent(new Event('input', { bubbles: true }));
                        await sleep(30);
                    }
                    await sleep(200);
                    // Press Enter to confirm / blur to trigger save
                    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true }));
                    input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', keyCode: 13, bubbles: true }));
                    input.blur();
                    await sleep(1000);
                    resolve(true);
                } else if (Date.now() > end) { clearInterval(id); resolve(false); }
            }, 300);
        });
    }

    return { ok: true };
}

// ─── NotebookLM: Batch Add URLs ───────────────────────────────────────────────

/** Self-contained batch URL adder. Injected into an already-loaded notebook tab. */
async function _nbBatchAddUrls(urls, notebookName) {
    const sleep = ms => new Promise(r => setTimeout(r, ms));

    function clickButton(label, maxMs = 12000) {
        return new Promise(resolve => {
            const end = Date.now() + maxMs;
            const id = setInterval(() => {
                const btn = Array.from(document.querySelectorAll('button'))
                    .find(b => b.textContent.includes(label));
                if (btn) { clearInterval(id); btn.click(); resolve(true); }
                else if (Date.now() > end) { clearInterval(id); resolve(false); }
            }, 300);
        });
    }
    function fillField(ariaLabel, placeholder, value, maxMs = 10000) {
        return new Promise(resolve => {
            const end = Date.now() + maxMs;
            const id = setInterval(() => {
                const el = document.querySelector(`[aria-label="${ariaLabel}"]`) ||
                    document.querySelector(`[placeholder="${placeholder}"]`);
                if (el) {
                    clearInterval(id);
                    const proto = el instanceof HTMLTextAreaElement
                        ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                    const setter = Object.getOwnPropertyDescriptor(proto, 'value');
                    if (setter?.set) setter.set.call(el, value); else el.value = value;
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                    resolve(true);
                } else if (Date.now() > end) { clearInterval(id); resolve(false); }
            }, 300);
        });
    }
    function waitDialogClose(maxMs = 15000) {
        return new Promise(resolve => {
            const end = Date.now() + maxMs;
            const id = setInterval(() => {
                if (!document.querySelector('.cdk-overlay-backdrop-showing')) { clearInterval(id); resolve(true); }
                else if (Date.now() > end) { clearInterval(id); resolve(false); }
            }, 300);
        });
    }

    let added = 0;
    for (let i = 0; i < urls.length; i++) {
        const url = urls[i];
        const dialogOpen = !!document.querySelector('.cdk-overlay-backdrop-showing');
        if (!dialogOpen) {
            if (!await clickButton('Add sources', 15000)) continue;
            await sleep(2000);
        }
        if (!await clickButton('Websites', 10000)) {
            await sleep(500);
            continue;
        }
        await sleep(1500);
        await fillField('Enter URLs', 'Paste any links', url, 10000);
        await sleep(500);
        await clickButton('Insert', 8000);
        await waitDialogClose(15000);
        await sleep(1500);
        added++;
    }

    // Rename after all URLs added — simulate real typing so Angular's ngModel picks it up
    if (notebookName) {
        await sleep(500);
        const input = document.querySelector('input.title-input');
        if (input) {
            input.click();
            input.focus();
            await sleep(300);
            const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
            nativeSetter.set.call(input, '');
            input.dispatchEvent(new Event('input', { bubbles: true }));
            await sleep(100);
            for (const char of notebookName) {
                nativeSetter.set.call(input, input.value + char);
                input.dispatchEvent(new Event('input', { bubbles: true }));
                await sleep(30);
            }
            await sleep(200);
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true }));
            input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', keyCode: 13, bubbles: true }));
            input.blur();
            await sleep(1000);
        }
    }

    return { ok: true, added };
}

// ─── NotebookLM: Batch Add Texts ─────────────────────────────────────────────

/** Self-contained batch text (copied content) adder. */
async function _nbBatchAddTexts(items, notebookName) {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    function clickButton(label, maxMs = 12000) {
        return new Promise(resolve => {
            const end = Date.now() + maxMs;
            const id = setInterval(() => {
                const btn = Array.from(document.querySelectorAll('button'))
                    .find(b => b.textContent.includes(label));
                if (btn) { clearInterval(id); btn.click(); resolve(true); }
                else if (Date.now() > end) { clearInterval(id); resolve(false); }
            }, 300);
        });
    }
    function fillField(ariaLabel, placeholder, value, maxMs = 10000) {
        return new Promise(resolve => {
            const end = Date.now() + maxMs;
            const id = setInterval(() => {
                const el = document.querySelector(`[aria-label="${ariaLabel}"]`) ||
                    document.querySelector(`[placeholder="${placeholder}"]`);
                if (el) {
                    clearInterval(id);
                    const proto = el instanceof HTMLTextAreaElement
                        ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                    const setter = Object.getOwnPropertyDescriptor(proto, 'value');
                    if (setter?.set) setter.set.call(el, value); else el.value = value;
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                    resolve(true);
                } else if (Date.now() > end) { clearInterval(id); resolve(false); }
            }, 300);
        });
    }
    function waitDialogClose(maxMs = 15000) {
        return new Promise(resolve => {
            const end = Date.now() + maxMs;
            const id = setInterval(() => {
                if (!document.querySelector('.cdk-overlay-backdrop-showing')) { clearInterval(id); resolve(true); }
                else if (Date.now() > end) { clearInterval(id); resolve(false); }
            }, 300);
        });
    }

    let added = 0;
    for (let i = 0; i < items.length; i++) {
        const { title, text } = items[i];
        if (!text?.trim()) continue;
        const dialogOpen = !!document.querySelector('.cdk-overlay-backdrop-showing');
        if (!dialogOpen) {
            if (!await clickButton('Add sources', 15000)) continue;
            await sleep(2000);
        }
        if (!await clickButton('Copied text', 10000)) { await sleep(500); continue; }
        await sleep(1500);
        if (title) await fillField('Title', 'Source title', title.substring(0, 200), 5000);
        const filled = await fillField('Paste your text', 'Paste your text', text, 8000);
        if (!filled) {
            const areas = document.querySelectorAll(
                '.cdk-overlay-container textarea, mat-dialog-container textarea');
            const last = areas[areas.length - 1];
            if (last) {
                const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
                if (setter?.set) setter.set.call(last, text); else last.value = text;
                last.dispatchEvent(new Event('input', { bubbles: true }));
                last.dispatchEvent(new Event('change', { bubbles: true }));
            }
        }
        await sleep(500);
        await clickButton('Insert', 8000);
        await waitDialogClose(15000);
        await sleep(1500);
        added++;
    }

    // Rename — simulate real typing so Angular's ngModel picks it up
    if (notebookName) {
        await sleep(500);
        const input = document.querySelector('input.title-input');
        if (input) {
            input.click();
            input.focus();
            await sleep(300);
            const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
            nativeSetter.set.call(input, '');
            input.dispatchEvent(new Event('input', { bubbles: true }));
            await sleep(100);
            for (const char of notebookName) {
                nativeSetter.set.call(input, input.value + char);
                input.dispatchEvent(new Event('input', { bubbles: true }));
                await sleep(30);
            }
            await sleep(200);
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true }));
            input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', keyCode: 13, bubbles: true }));
            input.blur();
            await sleep(1000);
        }
    }

    return { ok: true, added };
}


// ─── High-Level Operation Orchestrators ──────────────────────────────────────

/**
 * Self-contained: polls for and clicks the "New notebook" button.
 * Injected into the NotebookLM home tab. Waits up to 20s for Angular to render.
 */
async function _clickNewNotebook() {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const end = Date.now() + 20000;
    while (Date.now() < end) {
        const btn = Array.from(document.querySelectorAll('button, a'))
            .find(b => {
                const txt = b.textContent.trim();
                const aria = (b.getAttribute('aria-label') || '').trim();
                return /new notebook/i.test(txt) || /new notebook/i.test(aria) || /^create$/i.test(aria);
            });
        if (btn) { btn.click(); return true; }
        await sleep(400);
    }
    return false; // timed out
}


/**
 * Renames a NotebookLM notebook using the Chrome Debugger (CDP) API.
 * This dispatches isTrusted=true events — identical to Playwright's .fill() —
 * which is the only reliable way to update Angular's [(ngModel)]-bound inputs.
 *
 * Must run in the background script context (not injected into the tab).
 * Requires the "debugger" permission in manifest.json.
 */
async function renameNotebookViaDebugger(tabId, notebookName) {
    const target = { tabId };

    try {
        // Attach the debugger
        await chrome.debugger.attach(target, '1.3');
        await sleep(300);

        // Poll for the title input — Angular may not have rendered it yet.
        // Equivalent to Playwright's title_input.wait_for(state="visible", timeout=8000)
        const deadline = Date.now() + 10000;
        let nodeId = 0;
        while (Date.now() < deadline) {
            const { root } = await chrome.debugger.sendCommand(target, 'DOM.getDocument', { depth: 0 });
            const result = await chrome.debugger.sendCommand(target, 'DOM.querySelector', {
                nodeId: root.nodeId,
                selector: 'input.title-input'
            });
            if (result.nodeId) { nodeId = result.nodeId; break; }
            await sleep(400);
        }

        if (!nodeId) {
            console.warn('[NB Builder] renameNotebookViaDebugger: title-input not found after 10s');
            return false;
        }

        // Focus the input element
        await chrome.debugger.sendCommand(target, 'DOM.focus', { nodeId });
        await sleep(200);

        // Clear any existing value (e.g. "Untitled notebook") via the native setter.
        // Runtime.evaluate executes in the page context via the debugger — reliable even
        // when Ctrl+A dispatched through CDP doesn't select text in an Angular input.
        await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
            expression: `(function() {
                const input = document.querySelector('input.title-input');
                if (!input) return;
                const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
                setter.set.call(input, '');
                input.dispatchEvent(new Event('input', { bubbles: true }));
            })()`
        });
        await sleep(100);

        // Insert the new name — trusted browser-level insertion, identical to Playwright's .fill()
        await chrome.debugger.sendCommand(target, 'Input.insertText', { text: notebookName });
        await sleep(300);

        // Press Enter to confirm/save the title
        await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
            type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13
        });
        await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
            type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13
        });
        await sleep(800);

        return true;
    } catch (err) {
        console.error('[NB Builder] renameNotebookViaDebugger error:', err);
        return false;
    } finally {
        try { await chrome.debugger.detach(target); } catch { /* already detached */ }
    }
}



// ─── Auto-Refresh Helper ─────────────────────────────────────────────────────

/**
 * After a successful upload or notebook creation, wait a few seconds for
 * NotebookLM to index the change, then refresh the cached notebook list
 * and rebuild the context menu. Fire-and-forget — callers do not await this.
 */
function scheduleNotebookRefresh(delayMs = 4000) {
    setTimeout(async () => {
        try {
            const notebooks = await fetchNotebooks();
            await saveNotebooks(notebooks);
            await refreshNotebookSubmenu();
            console.log(`[NB Builder] Auto-refreshed notebook list (${notebooks.length} notebooks)`);
        } catch (e) {
            console.warn('[NB Builder] scheduleNotebookRefresh failed:', e.message);
        }
    }, delayMs);
}

// ─── High-Level Operation Orchestrators ──────────────────────────────────────

/**
 * Add a single source (URL or text) to NotebookLM.
 * If newNotebookName is set, creates a new notebook first.
 * Otherwise uses the configured target notebook.
 */
async function addSource(sourceType, content, title = '', newNotebookName = '') {
    let win;
    try {
        let notebookUrl = '';
        let createNew = !!newNotebookName;

        if (!createNew) {
            const cfg = await getConfig();
            if (cfg.notebookMode === 'existing') {
                notebookUrl = cfg.notebookUrl;
                if (!notebookUrl)
                    throw new Error('No notebook configured. Open Settings and set a target notebook.');
            } else {
                createNew = true;
                newNotebookName = cfg.notebookName || 'New Notebook';
            }
        }

        await updateStatus('uploading', `Opening NotebookLM…`);

        if (createNew) {
            win = await openHiddenWindow(NOTEBOOKLM_URL);
            const landedUrl = await waitForTabLoad(win.tabId);
            if (landedUrl?.includes('accounts.google.com'))
                throw new Error('Not signed in. Open NotebookLM and sign in first.');
            await sleep(4000);

            await updateStatus('uploading', `Creating notebook "${newNotebookName}"…`);
            const clicked = await execInTab(win.tabId, _clickNewNotebook);
            if (!clicked)
                throw new Error('Could not find "New notebook" button — is NotebookLM loaded?');

            await waitForTabUrl(win.tabId, '/notebook/', 30000);
            await waitForTabLoad(win.tabId);
            await sleep(3000);

            await updateStatus('uploading', `Setting notebook name…`);
            await renameNotebookViaDebugger(win.tabId, newNotebookName);

        } else {
            win = await openHiddenWindow(notebookUrl);
            await waitForTabLoad(win.tabId);
            await sleep(3000);
        }

        await updateStatus('uploading', `Adding ${sourceType === 'url' ? 'URL' : 'text'} source…`);
        const result = await execInTab(win.tabId, _nbAddSource, [sourceType, content, title, '']);
        if (!result?.ok) throw new Error(result?.error || 'Unknown upload error');

        if (createNew && newNotebookName) {
            await updateStatus('uploading', `Finalising notebook name…`);
            await sleep(5000);
            await renameNotebookViaDebugger(win.tabId, newNotebookName);
        }

        // Capture the final notebook URL before the window is closed
        const finalUrl = createNew
            ? (await chrome.tabs.get(win.tabId).catch(() => null))?.url || ''
            : notebookUrl;

        await updateStatus('done', `✅ ${sourceType === 'url' ? 'URL' : 'Text'} added to NotebookLM.`);
        chrome.notifications.create({
            type: 'basic', iconUrl: 'icons/icon48.png',
            title: 'NB Builder',
            message: `✅ ${sourceType === 'url' ? 'Page URL' : 'Text'} added to notebook!`
        });
        scheduleNotebookRefresh();
        return { ok: true, notebookUrl: finalUrl, notebookName: createNew ? newNotebookName : '' };

    } catch (err) {
        console.error('[NB Builder] addSource failed:', err);
        await updateStatus('error', `❌ ${err.message}`);
        chrome.notifications.create({
            type: 'basic', iconUrl: 'icons/icon48.png',
            title: 'NB Builder',
            message: `❌ ${err.message}`
        });
        return { ok: false };
    } finally {
        if (win) await closeWindow(win.windowId);
    }
}

async function batchAddUrls(urls, notebookUrl, newNotebookName = '') {
    let win;
    try {
        await updateStatus('uploading', `Opening NotebookLM…`, { file_count: urls.length, uploaded: 0 });
        const createNew = !!newNotebookName;

        if (createNew) {
            win = await openHiddenWindow(NOTEBOOKLM_URL);
            const landedUrl = await waitForTabLoad(win.tabId);
            if (landedUrl?.includes('accounts.google.com'))
                throw new Error('Not signed in. Open NotebookLM and sign in first.');
            await sleep(4000);
            await updateStatus('uploading', `Creating notebook "${newNotebookName}"…`, { file_count: urls.length, uploaded: 0 });
            const clicked1 = await execInTab(win.tabId, _clickNewNotebook);
            if (!clicked1)
                throw new Error('Could not find "New notebook" button — is NotebookLM loaded?');
            await waitForTabUrl(win.tabId, '/notebook/', 30000);
            await waitForTabLoad(win.tabId);
            await sleep(3000);
            await renameNotebookViaDebugger(win.tabId, newNotebookName);
        } else {
            win = await openHiddenWindow(notebookUrl);
            await waitForTabLoad(win.tabId);
            await sleep(3000);
        }

        // Process each URL individually so the popup counter updates per item
        let added = 0;
        for (let i = 0; i < urls.length; i++) {
            await updateStatus('uploading', `Adding URL ${i + 1}/${urls.length}…`,
                { file_count: urls.length, uploaded: i });
            const r = await execInTab(win.tabId, _nbAddSource, ['url', urls[i], '', '']);
            if (r?.ok) added++;
        }

        if (createNew && newNotebookName) {
            await updateStatus('uploading', `Finalising notebook name…`, { file_count: urls.length, uploaded: added });
            await sleep(5000);
            await renameNotebookViaDebugger(win.tabId, newNotebookName);
        }

        await updateStatus('done', `✅ Batch complete — ${added} of ${urls.length} URL(s) added.`,
            { file_count: urls.length, uploaded: added });
        scheduleNotebookRefresh();
        return true;
    } catch (err) {
        console.error('[NB Builder] batchAddUrls failed:', err);
        await updateStatus('error', `❌ ${err.message}`);
        return false;
    } finally {
        if (win) await closeWindow(win.windowId);
    }
}

async function batchAddTexts(items, notebookUrl, newNotebookName = '') {
    let win;
    try {
        await updateStatus('uploading', `Opening NotebookLM…`, { file_count: items.length, uploaded: 0 });
        const createNew = !!newNotebookName;

        if (createNew) {
            win = await openHiddenWindow(NOTEBOOKLM_URL);
            const landedUrl = await waitForTabLoad(win.tabId);
            if (landedUrl?.includes('accounts.google.com'))
                throw new Error('Not signed in. Open NotebookLM and sign in first.');
            await sleep(4000);
            await updateStatus('uploading', `Creating notebook "${newNotebookName}"…`, { file_count: items.length, uploaded: 0 });
            const clicked2 = await execInTab(win.tabId, _clickNewNotebook);
            if (!clicked2)
                throw new Error('Could not find "New notebook" button — is NotebookLM loaded?');
            await waitForTabUrl(win.tabId, '/notebook/', 30000);
            await waitForTabLoad(win.tabId);
            await sleep(3000);
            await renameNotebookViaDebugger(win.tabId, newNotebookName);
        } else {
            win = await openHiddenWindow(notebookUrl);
            await waitForTabLoad(win.tabId);
            await sleep(3000);
        }

        // Process each item individually so the popup counter updates per item
        let added = 0;
        for (let i = 0; i < items.length; i++) {
            const label = (items[i].title || `item ${i + 1}`).substring(0, 40);
            await updateStatus('uploading', `Adding ${i + 1}/${items.length}: ${label}…`,
                { file_count: items.length, uploaded: i });
            const r = await execInTab(win.tabId, _nbAddSource, ['text', items[i].text, items[i].title || '', '']);
            if (r?.ok) added++;
        }

        if (createNew && newNotebookName) {
            await updateStatus('uploading', `Finalising notebook name…`, { file_count: items.length, uploaded: added });
            await sleep(5000);
            await renameNotebookViaDebugger(win.tabId, newNotebookName);
        }

        await updateStatus('done', `✅ Batch complete — ${added} of ${items.length} page(s) added.`,
            { file_count: items.length, uploaded: added });
        scheduleNotebookRefresh();
        return true;
    } catch (err) {
        console.error('[NB Builder] batchAddTexts failed:', err);
        await updateStatus('error', `❌ ${err.message}`);
        return false;
    } finally {
        if (win) await closeWindow(win.windowId);
    }
}

// ─── Smart Page Sender ────────────────────────────────────────────────────────

async function smartSendPage(tabId, { notebookUrl = '', newNotebookName = '' } = {}) {
    let result;
    try {
        result = await chrome.tabs.sendMessage(tabId, { type: 'SMART_SEND' });
    } catch (e) {
        console.warn('[NB Builder] SMART_SEND content script not reachable:', e.message);
        // Fallback: send the raw URL
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (tab?.url) result = { mode: 'url', url: tab.url };
        else return false;
    }
    if (!result) return false;

    return addSource(
        result.mode,
        result.mode === 'text' ? result.text : result.url,
        result.title || '',
        newNotebookName
    );
}

// ─── Badge Helper ─────────────────────────────────────────────────────────────

async function flashBadge(tabId, success) {
    const text = success ? '✓' : '!';
    const color = success ? '#22c55e' : '#ef4444';
    await chrome.action.setBadgeText({ text, tabId }).catch(() => { });
    await chrome.action.setBadgeBackgroundColor({ color, tabId }).catch(() => { });
    setTimeout(() => chrome.action.setBadgeText({ text: '', tabId }).catch(() => { }), 3000);
}

// ─── Context Menu Management ──────────────────────────────────────────────────

let _notebookMenuIds = [];
let _pollIntervalId = null;
let _initInProgress = false;

const safeCreate = opts => new Promise(res =>
    chrome.contextMenus.create(opts, () => { chrome.runtime.lastError; res(); })
);

async function refreshNotebookSubmenu() {
    await new Promise(res => chrome.contextMenus.removeAll(res));

    await safeCreate({ id: 'send_page', title: 'Send Page to NotebookLM', contexts: ['page', 'frame', 'link'] });
    await safeCreate({ id: 'send_text', title: 'Send Selected Text to NotebookLM', contexts: ['selection'] });
    await safeCreate({ id: 'extract_links', title: 'Extract Links for NotebookLM', contexts: ['page', 'frame', 'link', 'selection'] });
    await safeCreate({ id: 'nb_picker', title: 'Send to Notebook ▶', contexts: ['page', 'frame', 'link', 'selection'] });

    _notebookMenuIds = [];

    const notebooks = await getCachedNotebooks();

    await safeCreate({
        id: 'nb_create_new', parentId: 'nb_picker',
        title: '➕ Create New Notebook…',
        contexts: ['page', 'frame', 'link', 'selection'],
    });
    _notebookMenuIds = ['nb_create_new'];

    if (!notebooks.length) {
        await safeCreate({
            id: 'nb_placeholder', parentId: 'nb_picker',
            title: '(No notebooks — click Refresh in popup)',
            contexts: ['page', 'frame', 'link', 'selection'], enabled: false,
        });
        _notebookMenuIds.push('nb_placeholder');
        return 0;
    }

    for (let i = 0; i < notebooks.length; i++) {
        const id = `nb_pick_${i}`;
        await safeCreate({
            id, parentId: 'nb_picker',
            title: notebooks[i].title || `Notebook ${i + 1}`,
            contexts: ['page', 'frame', 'link', 'selection'],
        });
        _notebookMenuIds.push(id);
    }
    return notebooks.length;
}

function startPolling() {
    if (_pollIntervalId !== null) return;
    _pollIntervalId = setInterval(async () => {
        const count = await refreshNotebookSubmenu();
        if (count > 0) {
            clearInterval(_pollIntervalId);
            _pollIntervalId = null;
            setInterval(() => refreshNotebookSubmenu(), 5 * 60 * 1000);
        }
    }, 10_000);
}

async function initMenus() {
    if (_initInProgress) return;
    _initInProgress = true;
    try {
        const count = await refreshNotebookSubmenu();
        if (count === 0) startPolling();
        else setInterval(() => refreshNotebookSubmenu(), 5 * 60 * 1000);
    } finally {
        _initInProgress = false;
    }
}

// ─── Event: Install / Startup ─────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(() => initMenus());
chrome.runtime.onStartup.addListener(() => initMenus());

// ─── Event: Context Menu Click ────────────────────────────────────────────────

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    const tabId = tab?.id;

    if (info.menuItemId === 'send_page') {
        const pageUrl = info.linkUrl || info.frameUrl || info.pageUrl || tab?.url;
        if (!pageUrl?.startsWith('http') || !tabId) { if (tabId) flashBadge(tabId, false); return; }
        const ok = await smartSendPage(tabId);
        if (tabId) flashBadge(tabId, ok);
        return;
    }

    if (info.menuItemId === 'send_text') {
        const text = info.selectionText || '';
        if (!text.trim()) { if (tabId) flashBadge(tabId, false); return; }
        const body = tab?.url ? `Source: ${tab.url}\n\n${text}` : text;
        const ok = await addSource('text', body, tab?.title || 'Untitled');
        if (tabId) flashBadge(tabId, ok);
        return;
    }

    if (info.menuItemId === 'extract_links') {
        if (!tabId) return;
        try {
            await chrome.tabs.sendMessage(tabId, { type: 'EXTRACT_LINKS' });
        } catch {
            // Content script not present in this tab (opened before extension loaded).
            // Inject it programmatically, then retry.
            try {
                await chrome.scripting.executeScript({ target: { tabId }, files: ['link_extractor.js'] });
                await sleep(300);
                await chrome.tabs.sendMessage(tabId, { type: 'EXTRACT_LINKS' });
            } catch (e2) {
                console.warn('[NB Builder] Could not inject link_extractor:', e2.message);
                flashBadge(tabId, false);
            }
        }
        return;
    }

    if (info.menuItemId === 'nb_create_new') {
        if (!tabId) return;
        const pageUrl = info.linkUrl || info.frameUrl || info.pageUrl || tab?.url;
        const selText = info.selectionText || '';
        let newName;
        try {
            newName = await chrome.tabs.sendMessage(tabId, {
                type: 'CREATE_NOTEBOOK_PROMPT',
                hint: selText
                    ? 'Name for new notebook (sending selected text)'
                    : `Name for new notebook (sending: ${pageUrl?.substring(0, 60)})`,
            });
        } catch (e) {
            console.warn('[NB Builder] Could not show notebook prompt:', e.message);
            flashBadge(tabId, false);
            return;
        }
        if (!newName) return;

        let result;
        if (selText) {
            const body = tab?.url ? `Source: ${tab.url}\n\n${selText}` : selText;
            result = await addSource('text', body, tab?.title || 'Untitled', newName);
        } else if (pageUrl?.startsWith('http')) {
            result = await smartSendPage(tabId, { newNotebookName: newName });
        }
        const ok = result?.ok ?? result ?? false;

        // Save the newly-created notebook as the default so options.html auto-updates
        if (ok && result?.notebookUrl) {
            await chrome.storage.sync.set({
                notebookMode: 'existing',
                notebookUrl: result.notebookUrl,
                notebookName: newName
            });
        }

        if (tabId) flashBadge(tabId, ok);
        return;
    }

    if (info.menuItemId.startsWith('nb_pick_')) {
        const idx = parseInt(info.menuItemId.replace('nb_pick_', ''), 10);
        const notebooks = await getCachedNotebooks();
        const nb = notebooks[idx];
        if (!nb) { if (tabId) flashBadge(tabId, false); return; }

        // Set as default notebook
        await chrome.storage.sync.set({
            notebookMode: 'existing', notebookUrl: nb.url, notebookName: nb.title
        });

        let ok = false;
        if (info.selectionText) {
            const body = tab?.url ? `Source: ${tab.url}\n\n${info.selectionText}` : info.selectionText;
            ok = await addSource('text', body, tab?.title || 'Untitled');
        } else {
            ok = await smartSendPage(tabId, { notebookUrl: nb.url });
        }
        if (tabId) flashBadge(tabId, ok);
    }
});

// ─── Event: Messages from content scripts / popup ─────────────────────────────

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {

    if (msg.type === 'REFRESH_NOTEBOOKS') {
        fetchNotebooks()
            .then(async (notebooks) => {
                await saveNotebooks(notebooks);
                await refreshNotebookSubmenu();
                sendResponse({ count: notebooks.length, notebooks });
            })
            .catch(err => {
                console.error('[NB Builder] REFRESH_NOTEBOOKS error:', err);
                sendResponse({ count: 0, error: err.message });
            });
        return true; // async
    }

    if (msg.type === 'GET_NOTEBOOKS') {
        getCachedNotebooks().then(notebooks => sendResponse({ notebooks }));
        return true;
    }

    if (msg.type === 'GET_STATUS') {
        chrome.storage.session.get('uploadStatus').then(({ uploadStatus }) =>
            sendResponse(uploadStatus || { status: 'idle', message: '' })
        );
        return true;
    }

    if (msg.type === 'GET_CONFIG') {
        getConfig().then(cfg => sendResponse(cfg));
        return true;
    }

    if (msg.type === 'SET_CONFIG') {
        chrome.storage.sync.set(msg.config).then(() => sendResponse({ ok: true }));
        return true;
    }

    if (msg.type === 'ADD_URL') {
        // Fire-and-forget: MV3 service workers are killed after ~30 s, which closes
        // the message channel before a long upload finishes. Ack immediately and let
        // the caller track progress via GET_STATUS / chrome.storage.session polling.
        sendResponse({ ok: true, queued: true });
        addSource('url', msg.url, '', msg.new_notebook_name || '');
        return false;
    }

    if (msg.type === 'ADD_TEXT') {
        sendResponse({ ok: true, queued: true });
        const body = msg.source_url ? `Source: ${msg.source_url}\n\n${msg.text}` : msg.text;
        addSource('text', body, msg.title || 'Untitled', msg.new_notebook_name || '');
        return false;
    }

    if (msg.type === 'ADD_URLS') {
        sendResponse({ ok: true, queued: true });
        batchAddUrls(msg.urls, msg.notebook_url || '', msg.new_notebook_name || '');
        return false;
    }

    if (msg.type === 'ADD_TEXTS') {
        sendResponse({ ok: true, queued: true });
        batchAddTexts(msg.items, msg.notebook_url || '', msg.new_notebook_name || '');
        return false;
    }
});
