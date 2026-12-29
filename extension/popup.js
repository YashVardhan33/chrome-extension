/* ============================================================================
 * popup.js  —  UI logic for the extension popup.
 *
 * Talks to background.js exclusively via chrome.runtime.sendMessage:
 *   MR_START_RECORD / MR_STOP_RECORD  – recording lifecycle
 *   MR_LIST / MR_GET / MR_SAVE_MACRO / MR_DELETE / MR_RENAME – library
 *   MR_PLAY / MR_STOP_PLAY            – playback (with variables map)
 * ==========================================================================*/

const $ = (id) => document.getElementById(id);

const els = {
  statusPill: $('statusPill'),
  macroName: $('macroName'),
  btnStart: $('btnStart'),
  btnStop: $('btnStop'),
  macroList: $('macroList'),
  emptyMsg: $('emptyMsg'),
  btnImport: $('btnImport'),
  btnExportAll: $('btnExportAll'),
  fileImport: $('fileImport'),
  runDialog: $('runDialog'),
  runDialogTitle: $('runDialogTitle'),
  varInputs: $('varInputs'),
  btnRunOk: $('btnRunOk'),
  btnRunCancel: $('btnRunCancel'),
  editDialog: $('editDialog'),
  stepList: $('stepList'),
  btnEditSave: $('btnEditSave'),
  btnEditCancel: $('btnEditCancel'),
};

let macros = [];          // cached list
let editingMacro = null;  // macro currently open in editor
let runningMacroId = null;

/* --------------------------------------------------------------------
 * Small helpers
 * ------------------------------------------------------------------*/
function send(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
      else resolve(resp || { ok: false, error: 'No response' });
    });
  });
}

function toast(text) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = text;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2800);
}

function setMode(mode) {
  els.statusPill.textContent = mode.charAt(0).toUpperCase() + mode.slice(1);
  els.statusPill.className = 'pill ' + mode;
  els.btnStart.classList.toggle('hidden', mode === 'recording');
  els.btnStop.classList.toggle('hidden', mode !== 'recording');
  els.macroName.disabled = mode === 'recording';
}

/* --------------------------------------------------------------------
 * Extract {{variables}} used across all steps of a macro.
 * Returns [{name, defaultValue}]
 * ------------------------------------------------------------------*/
function extractVariables(macro) {
  const found = new Map();
  for (const step of macro.steps) {
    for (const field of ['value', 'url', 'label']) {
      const v = step[field];
      if (typeof v !== 'string') continue;
      for (const m of v.matchAll(/\{\{\s*([$\w.-]+)\s*\}\}/g)) {
        if (m[1].startsWith('$')) continue; // built-in pseudo-variable, no input needed
        if (!found.has(m[1])) found.set(m[1], '');
      }
    }
  }
  return [...found.keys()].map(name => ({ name, defaultValue: '' }));
}

/* --------------------------------------------------------------------
 * Render the macro library
 * ------------------------------------------------------------------*/
async function refresh() {
  const resp = await send({ type: 'MR_LIST' });
  if (!resp.ok) return;
  macros = resp.macros.sort((a, b) => b.createdAt - a.createdAt);
  setMode(resp.state.mode);
  renderList();
}

function describeStep(s) {
  switch (s.action) {
    case 'navigate': return 'Go to ' + s.url;
    case 'click':    return 'Click ' + (s.text || s.selector);
    case 'input':    return 'Type "' + s.value + '" → ' + s.selector;
    case 'select':   return 'Choose "' + (s.label || s.value) + '"';
    case 'checkbox': return (s.checked ? 'Check ' : 'Uncheck ') + s.selector;
    case 'submit':   return 'Submit form';
    case 'keypress': return 'Press ' + s.key;
    case 'wait':     return 'Wait ' + s.ms + 'ms';
    default:         return s.action;
  }
}

function renderList() {
  els.macroList.innerHTML = '';
  els.emptyMsg.classList.toggle('hidden', macros.length > 0);

  for (const m of macros) {
    const item = document.createElement('div');
    item.className = 'macroItem';

    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = m.name;

    const meta = document.createElement('div');
    meta.className = 'meta';
    const vars = extractVariables(m);
    meta.textContent = `${m.steps.length} step${m.steps.length === 1 ? '' : 's'} · ${new Date(m.createdAt).toLocaleString()}` +
      (vars.length ? ` · 🎯 ${vars.length} variable${vars.length === 1 ? '' : 's'}` : '');

    const actions = document.createElement('div');
    actions.className = 'actions';

    const mk = (label, cls, fn) => {
      const b = document.createElement('button');
      b.className = 'small ' + (cls || '');
      b.textContent = label;
      b.onclick = fn;
      return b;
    };

    actions.append(
      mk('▶ Run', 'primary', () => openRunDialog(m)),
      mk('✏ Edit', '', () => openEditor(m)),
      mk('⬇ Export', '', () => exportMacro(m)),
      mk('🏷 Rename', '', async () => {
        const n = prompt('New name:', m.name);
        if (n) { await send({ type: 'MR_RENAME', macroId: m.id, name: n }); refresh(); }
      }),
      mk('🗑 Delete', '', async () => {
        if (confirm(`Delete "${m.name}"?`)) { await send({ type: 'MR_DELETE', macroId: m.id }); refresh(); }
      }),
    );

    item.append(name, meta, actions);
    els.macroList.appendChild(item);
  }
}

/* --------------------------------------------------------------------
 * Recording controls
 * ------------------------------------------------------------------*/
els.btnStart.onclick = async () => {
  const resp = await send({ type: 'MR_START_RECORD', name: els.macroName.value.trim() });
  if (resp.ok) { setMode('recording'); toast('Recording started — interact with the page.'); }
  else toast(resp.error || 'Could not start recording');
};

els.btnStop.onclick = async () => {
  const resp = await send({ type: 'MR_STOP_RECORD' });
  setMode('idle');
  if (resp.ok && resp.macro) toast(`Saved "${resp.macro.name}" (${resp.macro.steps.length} steps)`);
  els.macroName.value = '';
  refresh();
};

/* --------------------------------------------------------------------
 * Run dialog — asks for variable values before playing
 * ------------------------------------------------------------------*/
function openRunDialog(macro) {
  runningMacroId = macro.id;
  const vars = extractVariables(macro);
  els.runDialogTitle.textContent = 'Run: ' + macro.name;
  els.varInputs.innerHTML = '';

  if (!vars.length) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = 'This macro has no variables — it will replay exactly as recorded.';
    els.varInputs.appendChild(p);
  } else {
    for (const v of vars) {
      const row = document.createElement('div');
      row.className = 'varRow';
      const label = document.createElement('label');
      label.textContent = v.name;
      const input = document.createElement('input');
      input.type = 'text';
      input.dataset.var = v.name;
      input.placeholder = 'value for {{' + v.name + '}}';
      row.append(label, input);
      els.varInputs.appendChild(row);
    }
  }
  els.runDialog.showModal();
}

els.btnRunCancel.onclick = () => els.runDialog.close();

els.btnRunOk.onclick = async () => {
  const variables = {};
  els.varInputs.querySelectorAll('input[data-var]').forEach(i => { variables[i.dataset.var] = i.value; });
  els.runDialog.close();
  const resp = await send({ type: 'MR_PLAY', macroId: runningMacroId, variables });
  if (resp.ok) {
    setMode('playing');
    toast('Playing macro… watch the page! You can close this popup.');
  } else {
    toast(resp.error || 'Playback failed');
  }
};

/* --------------------------------------------------------------------
 * Step editor — edit values & turn them into {{variables}}
 * ------------------------------------------------------------------*/
function openEditor(macro) {
  editingMacro = JSON.parse(JSON.stringify(macro)); // deep copy
  els.stepList.innerHTML = '';

  editingMacro.steps.forEach((step, i) => {
    const row = document.createElement('div');
    row.className = 'stepRow';

    const idx = document.createElement('span');
    idx.className = 'idx';
    idx.textContent = i + 1;

    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = step.action;

    row.append(idx, badge);

    // Editable fields depend on action type
    const editableField = step.action === 'input' || step.action === 'select' ? 'value'
      : step.action === 'navigate' ? 'url' : null;

    const desc = document.createElement('span');
    desc.className = 'desc';
    if (editableField && step[editableField] !== undefined) {
      const input = document.createElement('input');
      input.type = 'text';
      input.value = step[editableField];
      input.style.flex = '1';
      input.onchange = () => { step[editableField] = input.value; };
      row.appendChild(input);
    } else {
      desc.textContent = describeStep(step);
      row.appendChild(desc);
    }

    const del = document.createElement('button');
    del.className = 'small';
    del.textContent = '✕';
    del.title = 'Remove this step';
    del.onclick = () => { editingMacro.steps.splice(i, 1); openEditor(editingMacro); };
    row.appendChild(del);

    els.stepList.appendChild(row);
  });

  els.editDialog.showModal();
}

els.btnEditCancel.onclick = () => els.editDialog.close();

els.btnEditSave.onclick = async () => {
  // recompute variable list from edited steps
  editingMacro.variables = extractVariables(editingMacro);
  await send({ type: 'MR_SAVE_MACRO', macro: editingMacro });
  els.editDialog.close();
  toast('Macro saved');
  refresh();
};

/* --------------------------------------------------------------------
 * Import / Export (JSON files, like exporting Excel macros)
 * ------------------------------------------------------------------*/
function exportMacro(m) { downloadJson([m], slug(m.name) + '.macro.json'); }

els.btnExportAll.onclick = async () => {
  const resp = await send({ type: 'MR_LIST' });
  if (resp.ok && resp.macros.length) downloadJson(resp.macros, 'all-macros.json');
  else toast('Nothing to export');
};

function downloadJson(data, filename) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

els.btnImport.onclick = () => els.fileImport.click();
els.fileImport.onchange = async () => {
  const file = els.fileImport.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    const list = Array.isArray(data) ? data : [data];
    for (const m of list) {
      if (!m.id || !Array.isArray(m.steps)) throw new Error('Invalid macro file');
      m.id = 'm_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
      await send({ type: 'MR_SAVE_MACRO', macro: m });
    }
    toast(`Imported ${list.length} macro(s)`);
    refresh();
  } catch (e) {
    toast('Import failed: ' + e.message);
  }
  els.fileImport.value = '';
};

function slug(s) { return (s || 'macro').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); }

/* --------------------------------------------------------------------
 * Keep UI fresh while popup is open (poll state every 1.5s)
 * ------------------------------------------------------------------*/
setInterval(refresh, 1500);
refresh();
