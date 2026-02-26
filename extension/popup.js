// popup.js — NotebookLM – Builder v2.0

const STATUS_LABELS = {
    idle: { text: 'Idle', cls: 'ok' },
    busy: { text: 'Working…', cls: 'busy' },
    uploading: { text: 'Uploading…', cls: 'busy' },
    done: { text: 'Done ✓', cls: 'ok' },
    error: { text: 'Error ✗', cls: 'err' },
};

function setVal(id, text, cls) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = text;
    el.className = (cls ? `val ${cls}` : 'nb-info muted');
}

async function pollStatus() {
    try {
        const status = await chrome.runtime.sendMessage({ type: 'GET_STATUS' });
        if (!status) return;

        const s = status.status || 'idle';
        const mapped = STATUS_LABELS[s] || { text: s, cls: 'muted' };
        setVal('status-val', mapped.text, mapped.cls);

        // Message row
        const msgRow = document.getElementById('msg-row');
        const msgVal = document.getElementById('msg-val');
        if (status.message) {
            msgRow.style.display = 'flex';
            msgVal.textContent = status.message.substring(0, 60);
        } else {
            msgRow.style.display = 'none';
        }

        // Batch progress
        const batchRow = document.getElementById('batch-row');
        const batchVal = document.getElementById('batch-val');
        if (status.file_count > 1 && s === 'uploading') {
            batchRow.style.display = 'flex';
            batchVal.textContent = `${status.uploaded ?? 0}/${status.file_count} items`;
        } else {
            batchRow.style.display = 'none';
        }
    } catch { /* service worker may be restarting */ }
}

async function pollConfig() {
    try {
        const cfg = await chrome.runtime.sendMessage({ type: 'GET_CONFIG' });
        const nbVal = document.getElementById('nb-val');
        if (!cfg) return;
        if (cfg.notebookMode === 'create' && cfg.notebookName) {
            nbVal.textContent = 'New: ' + cfg.notebookName.substring(0, 26);
            nbVal.className = 'nb-info busy';
        } else if (cfg.notebookMode === 'existing' && cfg.notebookUrl) {
            nbVal.textContent = cfg.notebookName
                ? cfg.notebookName.substring(0, 26)
                : 'Configured ✓';
            nbVal.className = 'nb-info ok';
        } else {
            nbVal.textContent = 'Not configured';
            nbVal.className = 'nb-info muted';
        }
    } catch { /* ignore */ }
}

// ── Boot ──────────────────────────────────────────────────────────────────────

document.getElementById('btn-notebooklm').addEventListener('click', () => {
    chrome.tabs.create({ url: 'https://notebooklm.google.com', active: true });
});

document.getElementById('btn-refresh').addEventListener('click', async () => {
    const btn = document.getElementById('btn-refresh');
    const original = btn.innerHTML;
    btn.innerHTML = '<span class="icon">⏳</span> Fetching from NotebookLM…';
    btn.disabled = true;
    try {
        const resp = await chrome.runtime.sendMessage({ type: 'REFRESH_NOTEBOOKS' });
        const count = resp?.count ?? 0;
        btn.innerHTML = count > 0
            ? `<span class="icon">✓</span> ${count} notebooks loaded`
            : '<span class="icon">!</span> No notebooks found';
    } catch {
        btn.innerHTML = '<span class="icon">!</span> Error — try again';
    }
    setTimeout(() => { btn.innerHTML = original; btn.disabled = false; }, 4000);
});

document.getElementById('btn-settings').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
});

document.getElementById('footer-settings').addEventListener('click', e => {
    e.preventDefault();
    chrome.runtime.openOptionsPage();
});

// Start polling
pollStatus();
pollConfig();
setInterval(pollStatus, 2000);
setInterval(pollConfig, 5000);
