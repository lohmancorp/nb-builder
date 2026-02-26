// options.js — NotebookLM Builder v2.0

const modeRadios = document.querySelectorAll('input[name="nb-mode"]');
const optExisting = document.getElementById('opt-existing');
const optCreate = document.getElementById('opt-create');
const fieldNbUrl = document.getElementById('field-notebook-url');
const fieldNbName = document.getElementById('field-notebook-name-create');
const nbSelect = document.getElementById('nb-select');
const nbNameCreate = document.getElementById('nb-name-create');
const btnSave = document.getElementById('btn-save');
const btnFetch = document.getElementById('btn-fetch-nbs');
const statusEl = document.getElementById('status-msg');

// ── Load & render cached notebooks into the select ───────────────────────────

async function loadNotebooks(selectValue) {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_NOTEBOOKS' });
    const notebooks = resp?.notebooks || [];
    nbSelect.innerHTML = '';

    if (!notebooks.length) {
        nbSelect.innerHTML = '<option value="">— No notebooks cached. Click Refresh —</option>';
        return;
    }

    notebooks.forEach(nb => {
        const opt = document.createElement('option');
        opt.value = nb.url;
        opt.textContent = nb.title;
        if (nb.url === selectValue) opt.selected = true;
        nbSelect.appendChild(opt);
    });
}

// ── Toggle visibility based on mode ──────────────────────────────────────────

function applyMode(mode) {
    if (mode === 'existing') {
        fieldNbUrl.style.display = 'block';
        fieldNbName.style.display = 'none';
        optExisting.classList.add('selected');
        optCreate.classList.remove('selected');
    } else {
        fieldNbUrl.style.display = 'none';
        fieldNbName.style.display = 'block';
        optExisting.classList.remove('selected');
        optCreate.classList.add('selected');
    }
}

modeRadios.forEach(radio => {
    radio.addEventListener('change', () => applyMode(radio.value));
});

// Also toggle when clicking the whole label
optExisting.addEventListener('click', () => {
    document.querySelector('input[value="existing"]').checked = true;
    applyMode('existing');
});
optCreate.addEventListener('click', () => {
    document.querySelector('input[value="create"]').checked = true;
    applyMode('create');
});

// ── Boot: load saved config ───────────────────────────────────────────────────

(async () => {
    const cfg = await chrome.storage.sync.get({
        notebookMode: 'existing', notebookUrl: '', notebookName: ''
    });

    // Set mode radio
    const matchingRadio = document.querySelector(`input[value="${cfg.notebookMode}"]`);
    if (matchingRadio) matchingRadio.checked = true;
    applyMode(cfg.notebookMode);

    // Populate notebook select
    await loadNotebooks(cfg.notebookUrl);

    // Notebook name for create mode
    nbNameCreate.value = cfg.notebookName || '';
})();

// ── Refresh notebooks button ──────────────────────────────────────────────────

btnFetch.addEventListener('click', async () => {
    btnFetch.disabled = true;
    btnFetch.textContent = '⏳ Fetching…';
    try {
        const currentUrl = nbSelect.value;
        const resp = await chrome.runtime.sendMessage({ type: 'REFRESH_NOTEBOOKS' });
        await loadNotebooks(currentUrl || '');
        showStatus(`✓ ${resp?.count ?? 0} notebooks loaded`, '#22c55e');
    } catch (err) {
        showStatus('⚠ Could not fetch notebooks: ' + err.message, '#ef4444');
    }
    btnFetch.disabled = false;
    btnFetch.textContent = '🔄 Refresh';
});

// ── Auto-update when background refreshes notebooks or changes config ─────────
// chrome.storage.onChanged fires in every extension page including options.html,
// so this is the most reliable way to keep the UI in sync without polling.

chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area === 'local' && changes.notebooks) {
        // Notebook cache was updated (by scheduleNotebookRefresh or manual Refresh)
        const currentUrl = nbSelect.value;
        await loadNotebooks(currentUrl);
        showStatus('✓ Notebook list updated', '#22c55e');
    }
    if (area === 'sync' && (changes.notebookUrl || changes.notebookMode || changes.notebookName)) {
        // Config changed (e.g. user picked a notebook from the context menu submenu,
        // or a new notebook was created and set as default)
        const newUrl = changes.notebookUrl?.newValue ?? nbSelect.value;
        const newMode = changes.notebookMode?.newValue;
        const newName = changes.notebookName?.newValue;

        if (newMode) {
            const radio = document.querySelector(`input[value="${newMode}"]`);
            if (radio) { radio.checked = true; applyMode(newMode); }
        }
        if (newUrl) await loadNotebooks(newUrl);
        if (newName && newMode !== 'create') { /* name shown via select label */ }
        if (newName && document.querySelector('input[value="create"]:checked')) {
            nbNameCreate.value = newName;
        }
    }
});

// ── Save ──────────────────────────────────────────────────────────────────────

btnSave.addEventListener('click', async () => {
    const mode = document.querySelector('input[name="nb-mode"]:checked')?.value || 'existing';

    let notebookUrl = '';
    let notebookName = '';

    if (mode === 'existing') {
        notebookUrl = nbSelect.value || '';
        if (!notebookUrl) {
            showStatus('⚠ Please select a notebook (or click Refresh first)', '#ef4444');
            return;
        }
        // Grab name from selected option
        const selectedOpt = nbSelect.options[nbSelect.selectedIndex];
        notebookName = selectedOpt ? selectedOpt.textContent : '';
    } else {
        notebookName = nbNameCreate.value.trim();
        if (!notebookName) {
            showStatus('⚠ Please enter a notebook name', '#ef4444');
            return;
        }
    }

    await chrome.storage.sync.set({ notebookMode: mode, notebookUrl, notebookName });
    // Also save to the background for context menu label (fire-and-forget)
    chrome.runtime.sendMessage({
        type: 'SET_CONFIG', config: { notebookMode: mode, notebookUrl, notebookName }
    }).catch(() => { });

    showStatus('✓ Saved!', '#22c55e');
});

// ── Helper ────────────────────────────────────────────────────────────────────

function showStatus(msg, color = '#22c55e') {
    statusEl.textContent = msg;
    statusEl.style.color = color;
    statusEl.style.opacity = '1';
    setTimeout(() => { statusEl.style.opacity = '0'; }, 3500);
}
