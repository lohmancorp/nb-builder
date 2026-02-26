/**
 * link_extractor.js — Content script (v2.0, no backend required)
 *
 * Handles three message types from background.js:
 *   EXTRACT_LINKS         — Opens the link-picker overlay. Sends selected links
 *                           via chrome.runtime.sendMessage (ADD_URLS / ADD_TEXTS).
 *   CREATE_NOTEBOOK_PROMPT — Shows a dialog to name a new notebook; returns the name.
 *   SMART_SEND             — Auto-detects auth and returns page content or URL.
 */

'use strict';

const NB_OVERLAY_ID = 'nb-link-extractor-overlay';
const NB_PROMPT_ID = 'nb-name-prompt';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function getPageLinks() {
    const seen = new Set(), links = [];
    document.querySelectorAll('a[href]').forEach(el => {
        try {
            const url = new URL(el.href, location.href).href;
            if (!url.startsWith('http') || seen.has(url)) return;
            seen.add(url);
            const text = (el.innerText || el.getAttribute('aria-label') || '')
                .trim().replace(/\s+/g, ' ').substring(0, 120);
            links.push({ url, text });
        } catch { /* ignore */ }
    });
    return links;
}

async function fetchCachedNotebooks() {
    try {
        const resp = await chrome.runtime.sendMessage({ type: 'GET_NOTEBOOKS' });
        return Array.isArray(resp?.notebooks) ? resp.notebooks : [];
    } catch { return []; }
}

async function fetchPageContent(url) {
    const res = await fetch(url, { credentials: 'include', signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const html = await res.text();
    const doc = new DOMParser().parseFromString(html, 'text/html');
    doc.querySelectorAll('script,style,noscript,nav,footer,header,aside,[role=navigation]')
        .forEach(el => el.remove());
    return ((doc.body && doc.body.innerText) || doc.documentElement.innerText || '')
        .replace(/\n{3,}/g, '\n\n').trim().substring(0, 60000);
}

function esc(str) {
    return String(str)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;')
        .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function liveTextLength() {
    // innerText on the LIVE document gives visible rendered text (no scripts/styles).
    // Do NOT clone — innerText requires layout and returns '' on detached nodes.
    return (document.body?.innerText || '').trim().length;
}

// Strip trailing slash and hash so canonical redirects (e.g. /news → /news/) don't
// falsely trigger auth detection. Real auth redirects change the path or host.
function normalizeUrl(url) {
    return url.replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase();
}

async function detectAuth() {
    try {
        const res = await fetch(location.href, {
            credentials: 'omit', redirect: 'follow', signal: AbortSignal.timeout(6000)
        });
        // Definitive auth signal 1: server redirected to a different path/host (e.g. /login)
        if (normalizeUrl(res.url) !== normalizeUrl(location.href)) return 'content';
        // Definitive auth signal 2: explicit 401 / 403
        if (res.status === 401 || res.status === 403) return 'content';
        // Definitive auth signal 3: login form present in raw HTML (basic auth pages)
        const html = await res.text();
        if (/type=["']password["']|<form[^>]*login|forgot.?password|sign.?in.{0,30}button/i.test(html))
            return 'content';
        return 'url';
    } catch {
        // On timeout or network error, conservatively assume public (URL mode).
        // The user can manually switch to Content if needed.
        return 'url';
    }
}


// ─── Overlay CSS ──────────────────────────────────────────────────────────────

const OVERLAY_CSS = [
    "#nb-link-extractor-overlay * { box-sizing:border-box; font-family:'Inter',system-ui,sans-serif; margin:0; padding:0; }",
    "#nb-link-extractor-overlay .nb-backdrop { position:fixed; inset:0; background:rgba(0,0,0,.65); backdrop-filter:blur(4px); z-index:2147483646; }",
    "#nb-link-extractor-overlay .nb-panel { position:fixed; top:50%; left:50%; transform:translate(-50%,-50%); width:min(700px,94vw); max-height:82vh; background:#0f0f0f; border:1px solid #2a2a2a; border-radius:16px; box-shadow:0 24px 80px rgba(0,0,0,.8); z-index:2147483647; display:flex; flex-direction:column; overflow:hidden; }",
    "#nb-link-extractor-overlay .nb-header { display:flex; align-items:center; justify-content:space-between; padding:16px 20px; border-bottom:1px solid #1f1f1f; }",
    "#nb-link-extractor-overlay .nb-title { display:flex; align-items:center; gap:12px; }",
    "#nb-link-extractor-overlay .nb-logo { font-size:22px; background:#1d3461; border-radius:10px; width:40px; height:40px; display:flex; align-items:center; justify-content:center; box-shadow:0 0 14px rgba(37,99,235,.4); flex-shrink:0; }",
    "#nb-link-extractor-overlay .nb-heading { font-size:15px; font-weight:700; color:#f5f5f5; }",
    "#nb-link-extractor-overlay .nb-sub { font-size:10px; color:#555; margin-top:2px; text-transform:uppercase; letter-spacing:.07em; }",
    "#nb-link-extractor-overlay .nb-close { background:none; border:none; color:#555; font-size:18px; cursor:pointer; padding:4px 8px; border-radius:6px; }",
    "#nb-link-extractor-overlay .nb-close:hover { color:#ef4444; background:rgba(239,68,68,.1); }",
    "#nb-link-extractor-overlay .nb-toolbar { display:flex; align-items:center; gap:10px; padding:12px 20px; border-bottom:1px solid #1a1a1a; }",
    "#nb-link-extractor-overlay .nb-search { flex:1; background:#161616; border:1px solid #2a2a2a; border-radius:8px; padding:8px 12px; color:#e5e5e5; font-size:12px; outline:none; }",
    "#nb-link-extractor-overlay .nb-search:focus { border-color:#2563eb; }",
    "#nb-link-extractor-overlay .nb-search::placeholder { color:#444; }",
    "#nb-link-extractor-overlay .nb-sel-btns { display:flex; gap:6px; flex-shrink:0; }",
    "#nb-link-extractor-overlay .nb-sel-btn { background:#1a1a1a; border:1px solid #2a2a2a; border-radius:7px; color:#a3a3a3; font-size:10px; font-weight:700; letter-spacing:.07em; text-transform:uppercase; padding:6px 10px; cursor:pointer; }",
    "#nb-link-extractor-overlay .nb-sel-btn:hover { background:#2563eb; border-color:#2563eb; color:#fff; }",
    "#nb-link-extractor-overlay .nb-list { flex:1; overflow-y:auto; padding:8px 12px; scrollbar-width:thin; scrollbar-color:#2a2a2a #0f0f0f; }",
    "#nb-link-extractor-overlay .nb-item { display:flex; align-items:flex-start; gap:10px; padding:8px 10px; border-radius:8px; cursor:pointer; }",
    "#nb-link-extractor-overlay .nb-item:hover { background:#161616; }",
    "#nb-link-extractor-overlay .nb-item.nb-hidden { display:none; }",
    "#nb-link-extractor-overlay .nb-item input[type=checkbox] { width:15px; height:15px; margin-top:2px; flex-shrink:0; accent-color:#2563eb; cursor:pointer; }",
    "#nb-link-extractor-overlay .nb-item-text { flex:1; min-width:0; }",
    "#nb-link-extractor-overlay .nb-item-label { font-size:12px; font-weight:600; color:#d4d4d4; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }",
    "#nb-link-extractor-overlay .nb-item-url { font-size:10px; color:#555; margin-top:2px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }",
    "#nb-link-extractor-overlay .nb-footer { padding:12px 20px; border-top:1px solid #1a1a1a; display:flex; flex-direction:column; gap:8px; }",
    "#nb-link-extractor-overlay .nb-row { display:flex; align-items:center; gap:10px; }",
    "#nb-link-extractor-overlay .nb-lbl { font-size:10px; font-weight:700; color:#555; text-transform:uppercase; letter-spacing:.08em; white-space:nowrap; min-width:52px; }",
    "#nb-link-extractor-overlay .nb-select { flex:1; background:#161616; border:1px solid #2a2a2a; border-radius:8px; color:#e5e5e5; font-size:12px; padding:8px 10px; outline:none; cursor:pointer; }",
    "#nb-link-extractor-overlay .nb-select:focus { border-color:#2563eb; }",
    "#nb-link-extractor-overlay .nb-name-input { flex:1; background:#161616; border:1px solid #2563eb; border-radius:8px; padding:8px 12px; color:#e5e5e5; font-size:12px; outline:none; }",
    "#nb-link-extractor-overlay .nb-name-input::placeholder { color:#444; }",
    "#nb-link-extractor-overlay .nb-mode-toggle { display:flex; border-radius:8px; overflow:hidden; border:1px solid #2a2a2a; flex:1; }",
    "#nb-link-extractor-overlay .nb-mode-btn { flex:1; background:#161616; border:none; color:#666; font-size:11px; font-weight:700; padding:7px 10px; cursor:pointer; text-align:center; }",
    "#nb-link-extractor-overlay .nb-mode-btn+.nb-mode-btn { border-left:1px solid #2a2a2a; }",
    "#nb-link-extractor-overlay .nb-mode-btn.active { background:#1e3a5f; color:#60a5fa; }",
    "#nb-link-extractor-overlay .nb-mode-btn:not(.active):hover { background:#1f1f1f; color:#a3a3a3; }",
    "#nb-link-extractor-overlay .nb-hint { font-size:10px; color:#444; line-height:1.5; }",
    "#nb-link-extractor-overlay .nb-hint strong { color:#60a5fa; }",
    "#nb-link-extractor-overlay .nb-actions { display:flex; align-items:center; justify-content:space-between; }",
    "#nb-link-extractor-overlay .nb-count { font-size:11px; color:#555; }",
    "#nb-link-extractor-overlay .nb-add-btn { background:#2563eb; border:none; border-radius:9px; color:#fff; font-size:12px; font-weight:700; padding:9px 20px; cursor:pointer; opacity:.4; }",
    "#nb-link-extractor-overlay .nb-add-btn:not(:disabled) { opacity:1; }",
    "#nb-link-extractor-overlay .nb-add-btn:not(:disabled):hover { background:#1d4ed8; }",
    "#nb-link-extractor-overlay .nb-add-btn:disabled { cursor:not-allowed; }",
    "#nb-link-extractor-overlay .nb-empty { text-align:center; color:#444; font-size:12px; padding:30px 0; }"
].join('\n');

// ─── Overlay ──────────────────────────────────────────────────────────────────

function createOverlay(links, notebooks, initialMode) {
    initialMode = initialMode || 'url';
    const existing = document.getElementById(NB_OVERLAY_ID);
    if (existing) existing.remove();

    let nbOptions = '<option value="__new__">➕ Create New Notebook…</option>';
    if (!notebooks.length) {
        nbOptions += '<option value="" disabled>— No notebooks cached (Refresh in popup) —</option>';
    } else {
        for (let n = 0; n < notebooks.length; n++) {
            nbOptions += `<option value="${esc(notebooks[n].url)}">${esc(notebooks[n].title)}</option>`;
        }
    }

    const wrap = document.createElement('div');
    wrap.id = NB_OVERLAY_ID;
    wrap.innerHTML = [
        '<div class="nb-backdrop"></div>',
        '<div class="nb-panel">',
        '  <div class="nb-header">',
        '    <div class="nb-title">',
        '      <span class="nb-logo">🔗</span>',
        '      <div>',
        '        <div class="nb-heading">Extract Links</div>',
        `        <div class="nb-sub">${links.length} links found</div>`,
        '      </div>',
        '    </div>',
        '    <button class="nb-close" id="nb-close-btn" title="Close">✕</button>',
        '  </div>',
        '  <div class="nb-toolbar">',
        '    <input class="nb-search" id="nb-search" type="text" placeholder="Filter links…" autocomplete="off">',
        '    <div class="nb-sel-btns">',
        '      <button class="nb-sel-btn" id="nb-sel-all">Select All</button>',
        '      <button class="nb-sel-btn" id="nb-desel-all">Deselect All</button>',
        '    </div>',
        '  </div>',
        '  <div class="nb-list" id="nb-list"></div>',
        '  <div class="nb-footer">',
        '    <div class="nb-row">',
        '      <span class="nb-lbl">Notebook</span>',
        `      <select class="nb-select" id="nb-nb-select">${nbOptions}</select>`,
        '    </div>',
        '    <div class="nb-row" id="nb-name-row" style="display:none">',
        '      <span class="nb-lbl">Name</span>',
        '      <input class="nb-name-input" id="nb-name-input" type="text" placeholder="New notebook name…" autocomplete="off">',
        '    </div>',
        '    <div class="nb-row">',
        '      <span class="nb-lbl">Mode</span>',
        '      <div class="nb-mode-toggle">',
        '        <button class="nb-mode-btn active" id="nb-mode-url" title="NotebookLM fetches the URL directly.">📎 Send as URLs</button>',
        '        <button class="nb-mode-btn" id="nb-mode-content" title="Extension fetches with your session cookies.">📄 Send as Content</button>',
        '      </div>',
        '    </div>',
        '    <div class="nb-hint" id="nb-hint">NotebookLM fetches each URL. Use <strong>Send as Content</strong> for pages behind login.</div>',
        '    <div class="nb-actions">',
        '      <span class="nb-count" id="nb-count">0 selected</span>',
        '      <button class="nb-add-btn" id="nb-add-btn" disabled>Add to Notebook</button>',
        '    </div>',
        '  </div>',
        '</div>'
    ].join('\n');

    const styleEl = document.createElement('style');
    styleEl.textContent = OVERLAY_CSS;
    wrap.appendChild(styleEl);
    document.documentElement.appendChild(wrap);

    const listEl = document.getElementById('nb-list');
    const selectEl = document.getElementById('nb-nb-select');
    const nameRow = document.getElementById('nb-name-row');
    const nameInput = document.getElementById('nb-name-input');
    const hintEl = document.getElementById('nb-hint');
    const countEl = document.getElementById('nb-count');
    const addBtn = document.getElementById('nb-add-btn');
    let mode = 'url';

    const HINTS = {
        url: "NotebookLM fetches each URL. Use <strong>Send as Content</strong> for pages behind login.",
        content: "Extension fetches each page using <strong>your browser session</strong> (cookies included). Works behind login."
    };

    function updateCount() {
        const checked = listEl.querySelectorAll('input[type=checkbox]:checked').length;
        const isNew = selectEl.value === '__new__';
        const nameOk = !isNew || nameInput.value.trim().length > 0;
        countEl.textContent = checked + ' selected';
        addBtn.disabled = (checked === 0) || !selectEl.value || !nameOk;
    }

    function renderItems(filter) {
        filter = (filter || '').toLowerCase();
        listEl.innerHTML = '';
        let visible = 0;
        for (let i = 0; i < links.length; i++) {
            const link = links[i];
            const matches = !filter ||
                link.url.toLowerCase().includes(filter) || link.text.toLowerCase().includes(filter);
            const item = document.createElement('label');
            item.className = 'nb-item' + (matches ? '' : ' nb-hidden');
            item.innerHTML =
                `<input type="checkbox" data-idx="${i}">` +
                '<div class="nb-item-text">' +
                `  <div class="nb-item-label">${esc(link.text || link.url)}</div>` +
                `  <div class="nb-item-url">${esc(link.url)}</div>` +
                '</div>';
            listEl.appendChild(item);
            if (matches) visible++;
        }
        if (visible === 0) listEl.innerHTML = '<div class="nb-empty">No links match your filter</div>';
        updateCount();
    }

    function setMode(m) {
        mode = m;
        document.getElementById('nb-mode-url').classList.toggle('active', m === 'url');
        document.getElementById('nb-mode-content').classList.toggle('active', m === 'content');
        hintEl.innerHTML = HINTS[m];
    }

    renderItems('');
    if (selectEl.value === '__new__') { nameRow.style.display = 'flex'; updateCount(); }
    setMode(initialMode);

    // Auto-detect whether the current page is behind a login and set mode accordingly.
    // The user can still override manually at any time.
    hintEl.innerHTML = '<em style="color:#555">Detecting page access mode…</em>';
    detectAuth().then(detectedMode => {
        setMode(detectedMode);
    }).catch(() => {
        setMode('content'); // default to content on any error
    });


    document.getElementById('nb-search').addEventListener('input', e => renderItems(e.target.value));
    document.getElementById('nb-sel-all').addEventListener('click', () => {
        listEl.querySelectorAll('input[type=checkbox]').forEach(cb => {
            if (!cb.closest('.nb-item').classList.contains('nb-hidden')) cb.checked = true;
        });
        updateCount();
    });
    document.getElementById('nb-desel-all').addEventListener('click', () => {
        listEl.querySelectorAll('input[type=checkbox]').forEach(cb => cb.checked = false);
        updateCount();
    });
    listEl.addEventListener('change', updateCount);

    selectEl.addEventListener('change', () => {
        nameRow.style.display = selectEl.value === '__new__' ? 'flex' : 'none';
        if (selectEl.value === '__new__') nameInput.focus();
        updateCount();
    });
    nameInput.addEventListener('input', updateCount);
    document.getElementById('nb-close-btn').addEventListener('click', () => wrap.remove());
    document.querySelector(`#${NB_OVERLAY_ID} .nb-backdrop`).addEventListener('click', () => wrap.remove());
    document.getElementById('nb-mode-url').addEventListener('click', () => setMode('url'));
    document.getElementById('nb-mode-content').addEventListener('click', () => setMode('content'));

    // ── Submit ─────────────────────────────────────────────────────────────────
    addBtn.addEventListener('click', async () => {
        const selectedLinks = [];
        listEl.querySelectorAll('input[type=checkbox]:checked').forEach(cb => {
            selectedLinks.push(links[parseInt(cb.getAttribute('data-idx'), 10)]);
        });

        const isNew = selectEl.value === '__new__';
        const notebookUrl = isNew ? '' : selectEl.value;
        const newNotebook = isNew ? nameInput.value.trim() : '';

        if (!selectedLinks.length || (!notebookUrl && !newNotebook)) return;
        addBtn.disabled = true;

        if (mode === 'url') {
            addBtn.textContent = `⏳ Sending ${selectedLinks.length} URL(s)…`;
            chrome.runtime.sendMessage({
                type: 'ADD_URLS',
                urls: selectedLinks.map(l => l.url),
                notebook_url: notebookUrl,
                new_notebook_name: newNotebook
            }).catch(e => console.error('[NB Builder] ADD_URLS failed:', e));

        } else {
            const items = [];
            for (let i = 0; i < selectedLinks.length; i++) {
                addBtn.textContent = `⏳ Fetching ${i + 1}/${selectedLinks.length}…`;
                try {
                    const text = await fetchPageContent(selectedLinks[i].url);
                    if (text) items.push({
                        title: selectedLinks[i].text || selectedLinks[i].url,
                        text: `Source: ${selectedLinks[i].url}\n\n${text}`,
                        source_url: selectedLinks[i].url
                    });
                } catch (e) {
                    // Can't fetch (CORS, login wall, network error) — fall back to URL so
                    // the item isn't lost. NotebookLM will fetch it directly.
                    console.warn('[NB Builder] Content fetch failed, falling back to URL:', selectedLinks[i].url, e.message);
                    items.push({
                        title: selectedLinks[i].text || selectedLinks[i].url,
                        text: `Source: ${selectedLinks[i].url}\n\n[Content could not be fetched — see URL above]`,
                        source_url: selectedLinks[i].url
                    });
                }
            }
            if (items.length) {
                addBtn.textContent = `⏳ Sending ${items.length} page(s)…`;
                chrome.runtime.sendMessage({
                    type: 'ADD_TEXTS',
                    items,
                    notebook_url: notebookUrl,
                    new_notebook_name: newNotebook
                }).catch(e => console.error('[NB Builder] ADD_TEXTS failed:', e));
            }
        }

        wrap.remove();
    });
}

// ─── Name-prompt dialog ───────────────────────────────────────────────────────

const PROMPT_CSS = [
    `#${NB_PROMPT_ID} * { box-sizing:border-box; font-family:'Inter',system-ui,sans-serif; margin:0; padding:0; }`,
    `#${NB_PROMPT_ID} .p-backdrop { position:fixed; inset:0; background:rgba(0,0,0,.7); backdrop-filter:blur(4px); z-index:2147483646; }`,
    `#${NB_PROMPT_ID} .p-dialog { position:fixed; top:50%; left:50%; transform:translate(-50%,-50%); width:min(420px,90vw); background:#111; border:1px solid #2a2a2a; border-radius:14px; box-shadow:0 20px 60px rgba(0,0,0,.8); z-index:2147483647; padding:22px 24px; display:flex; flex-direction:column; gap:14px; }`,
    `#${NB_PROMPT_ID} .p-heading { font-size:15px; font-weight:700; color:#f5f5f5; }`,
    `#${NB_PROMPT_ID} .p-hint { font-size:11px; color:#555; line-height:1.5; }`,
    `#${NB_PROMPT_ID} .p-input { width:100%; background:#161616; border:1px solid #2563eb; border-radius:8px; padding:10px 12px; color:#e5e5e5; font-size:13px; outline:none; }`,
    `#${NB_PROMPT_ID} .p-input:focus { border-color:#60a5fa; }`,
    `#${NB_PROMPT_ID} .p-actions { display:flex; justify-content:flex-end; gap:8px; }`,
    `#${NB_PROMPT_ID} .p-btn { border:none; border-radius:8px; font-size:12px; font-weight:700; padding:9px 18px; cursor:pointer; }`,
    `#${NB_PROMPT_ID} .p-cancel { background:#1f1f1f; color:#666; }`,
    `#${NB_PROMPT_ID} .p-cancel:hover { background:#2a2a2a; color:#a3a3a3; }`,
    `#${NB_PROMPT_ID} .p-ok { background:#2563eb; color:#fff; }`,
    `#${NB_PROMPT_ID} .p-ok:hover { background:#1d4ed8; }`
].join('\n');

function showNamePrompt(hint, sendResponse) {
    const existing = document.getElementById(NB_PROMPT_ID);
    if (existing) existing.remove();

    const el = document.createElement('div');
    el.id = NB_PROMPT_ID;
    el.innerHTML = [
        '<div class="p-backdrop"></div>',
        '<div class="p-dialog">',
        '  <div class="p-heading">📓 Create New Notebook</div>',
        `  <div class="p-hint">${esc(hint)}</div>`,
        '  <input class="p-input" id="p-input" type="text" placeholder="Notebook name…" autocomplete="off">',
        '  <div class="p-actions">',
        '    <button class="p-btn p-cancel" id="p-cancel">Cancel</button>',
        '    <button class="p-btn p-ok" id="p-ok">Create &amp; Send</button>',
        '  </div>',
        '</div>'
    ].join('\n');

    const styleEl = document.createElement('style');
    styleEl.textContent = PROMPT_CSS;
    el.appendChild(styleEl);
    document.documentElement.appendChild(el);

    const input = document.getElementById('p-input');
    input.focus();

    function dismiss(value) { el.remove(); sendResponse(value || null); }
    document.getElementById('p-cancel').addEventListener('click', () => dismiss(null));
    el.querySelector('.p-backdrop').addEventListener('click', () => dismiss(null));
    document.getElementById('p-ok').addEventListener('click', () => {
        const v = input.value.trim(); if (v) dismiss(v); else input.focus();
    });
    input.addEventListener('keydown', e => {
        if (e.key === 'Enter') { const v = input.value.trim(); if (v) dismiss(v); }
        if (e.key === 'Escape') dismiss(null);
    });
}

// ─── Message listener ─────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener(function (msg, _sender, sendResponse) {

    if (msg.type === 'EXTRACT_LINKS') {
        const links = getPageLinks();
        Promise.all([fetchCachedNotebooks(), detectAuth()]).then(([notebooks, authMode]) => {
            createOverlay(links, notebooks, authMode);
        });
        return;
    }

    if (msg.type === 'CREATE_NOTEBOOK_PROMPT') {
        showNamePrompt(msg.hint || 'Enter a name for the new notebook', sendResponse);
        return true; // async sendResponse
    }

    if (msg.type === 'SMART_SEND') {
        (async () => {
            const pageUrl = location.href;
            let isAuth = false;

            // Fast DOM check: if the current page already has a password field it's a login page
            if (document.querySelector('input[type="password"]')) {
                isAuth = true;
            } else {
                try {
                    const res = await fetch(pageUrl, {
                        credentials: 'omit', redirect: 'follow', signal: AbortSignal.timeout(4000)
                    });
                    if (normalizeUrl(res.url) !== normalizeUrl(pageUrl) || res.status === 401 || res.status === 403) {
                        isAuth = true;
                    } else {
                        // SPA heuristic: if the live DOM has vastly more content than the
                        // unauth HTML, the extra content is behind a login wall.
                        const html = await res.text();
                        if (/type=["']password["']|<form[^>]*login|forgot.?password/i.test(html)) {
                            isAuth = true;
                        } else {
                            const unauthDoc = new DOMParser().parseFromString(html, 'text/html');
                            unauthDoc.querySelectorAll('script,style,noscript').forEach(el => el.remove());
                            // textContent (not innerText) — DOMParser results aren't rendered
                            const unauthLen = (unauthDoc.body?.textContent || '').trim().length;
                            if (liveTextLength() > unauthLen * 3 + 800) isAuth = true;
                        }
                    }
                } catch { isAuth = true; }
            }

            if (isAuth) {
                // Extract text from the LIVE document — innerText requires layout and
                // returns '' on cloned/detached documents, so we must use the live DOM.
                const text = (document.body?.innerText || document.documentElement?.innerText || '')
                    .replace(/\n{3,}/g, '\n\n').trim().substring(0, 60000);
                sendResponse({ mode: 'text', text: `Source: ${pageUrl}\n\n${text}`, title: document.title || pageUrl, url: pageUrl });
            } else {
                sendResponse({ mode: 'url', url: pageUrl });
            }
        })();
        return true;
    }
});
