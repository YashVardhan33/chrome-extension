/* ============================================================================
 * background.js  —  MV3 service worker: the "brain" of the extension.
 *
 * Responsibilities:
 *   1. Own the recording session state (which tab, current macro steps).
 *   2. Persist macros in chrome.storage.local.
 *   3. Orchestrate playback across page navigations:
 *        - inject utils.js + player.js into the active tab
 *        - when the page navigates mid-macro, wait for 'complete' and
 *          resume with the remaining steps.
 *   4. Answer all popup requests (start/stop record, play, list, delete,
 *      export/import, edit step values / convert to variables).
 * ==========================================================================*/

const DEFAULTS = { speed: 1, baseDelay: 400, stopOnError: true };

/* --------------------------------------------------------------------
 * In-memory session state (service workers can be killed & restarted,
 * so everything important is mirrored to chrome.storage.session-safe
 * area via storage.local under key __mr_state__).
 * ------------------------------------------------------------------*/
let state = {
  mode: 'idle',            // idle | recording | playing
  tabId: null,
  recordingMacroId: null,
  playMacro: null,         // full macro object during playback
  playIndex: 0,            // next step index to run
  playVariables: {},       // variable map for this run
};

async function saveState() {
  await chrome.storage.local.set({ __mr_state__: state });
}
async function loadState() {
  const obj = await chrome.storage.local.get('__mr_state__');
  if (obj.__mr_state__) state = Object.assign(state, obj.__mr_state__);
}

/* --------------------------------------------------------------------
 * Macro persistence helpers
 * ------------------------------------------------------------------*/
async function getMacros() {
  const obj = await chrome.storage.local.get('macros');
  return obj.macros || [];
}
async function setMacros(macros) {
  await chrome.storage.local.set({ macros });
}
async function getMacro(id) {
  const macros = await getMacros();
  return macros.find(m => m.id === id) || null;
}
async function upsertMacro(macro) {
  const macros = await getMacros();
  const i = macros.findIndex(m => m.id === macro.id);
  if (i >= 0) macros[i] = macro; else macros.push(macro);
  await setMacros(macros);
}

function newId() {
  return 'm_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
}

function updateBadge(tabId) {
  const text = state.mode === 'recording' ? '●REC' : state.mode === 'playing' ? '▶' : '';
  chrome.action.setBadgeText({ tabId, text });
  chrome.action.setBadgeBackgroundColor({ tabId, color: state.mode === 'recording' ? '#d32f2f' : '#1976d2' });
}

/* --------------------------------------------------------------------
 * Inject utils.js + player.js into a tab (player defines MR_PLAY_STEPS)
 * ------------------------------------------------------------------*/
async function injectPlayerFiles(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: false },
    files: ['utils.js', 'player.js'],
  });
}

/* --------------------------------------------------------------------
 * Run `steps` (a slice of the macro) in the tab. The player reports back
 * via MR_NAVIGATION / MR_PLAY_DONE messages.
 * ------------------------------------------------------------------*/
async function playSlice(tabId, steps, variables) {
  await injectPlayerFiles(tabId);
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: false },
    func: (s, v, o) => window.MR_PLAY_STEPS(s, v, o),
    args: [steps, variables, { ...DEFAULTS, speed: state.playMacro?.speed || 1 }],
  }).catch(err => {
    notify(tabId, 'Playback could not start on this page: ' + err.message);
    finishPlayback(false, String(err.message));
  });
}

function notify(tabId, message) {
  chrome.notifications?.create?.({ type: 'basic', iconUrl: 'icons/icon128.png', title: 'Macro Recorder', message });
  console.log('[MR]', message, 'tab', tabId);
}

function finishPlayback(ok, error) {
  state.mode = 'idle';
  state.playMacro = null;
  state.playIndex = 0;
  saveState();
  if (state.tabId != null) updateBadge(state.tabId);
}

/* --------------------------------------------------------------------
 * Message router from popup + content scripts
 * ------------------------------------------------------------------*/
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    switch (msg.type) {

      /* ================= RECORDING ================= */

      case 'MR_START_RECORD': {
        const tab = await getActiveTab();
        if (!canInject(tab)) { sendResponse({ ok: false, error: 'Cannot record on this page.' }); break; }

        const macro = {
          id: newId(),
          name: msg.name || 'Macro ' + new Date().toLocaleString(),
          createdAt: Date.now(),
          startUrl: tab.url,
          steps: [],
          variables: [],   // [{name, defaultValue}]
          speed: 1,
        };
        await upsertMacro(macro);

        state = { ...state, mode: 'recording', tabId: tab.id, recordingMacroId: macro.id };
        await saveState();
        updateBadge(tab.id);

        // Make sure utils.js is present (selector builder), then start capture.
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['utils.js'] }).catch(() => {});
        const resp = await chrome.tabs.sendMessage(tab.id, { type: 'MR_START_RECORDING' }).catch(() => null);
        sendResponse(resp ? { ok: true, macroId: macro.id } : { ok: false, error: 'Recorder failed to attach. Reload the page and try again.' });
        break;
      }

      case 'MR_STEP': {
        if (state.mode !== 'recording' || !state.recordingMacroId) { sendResponse({ ok: true }); break; }
        const macro = await getMacro(state.recordingMacroId);
        if (!macro) { sendResponse({ ok: true }); break; }
        // De-duplicate rapid identical clicks (double event firing).
        const last = macro.steps[macro.steps.length - 1];
        const dup = last && last.action === msg.step.action && last.selector === msg.step.selector &&
          (last.value === undefined || last.value === msg.step.value) &&
          (Date.now() - (last.timestamp || 0) < 500);
        if (!dup) {
          macro.steps.push(msg.step);
          await upsertMacro(macro);
        }
        sendResponse({ ok: true });
        break;
      }

      case 'MR_STOP_RECORD': {
        if (state.tabId != null) {
          await chrome.tabs.sendMessage(state.tabId, { type: 'MR_STOP_RECORDING' }).catch(() => {});
        }
        state.mode = 'idle';
        const id = state.recordingMacroId;
        state.recordingMacroId = null;
        await saveState();
        if (state.tabId != null) updateBadge(state.tabId);
        const macro = id ? await getMacro(id) : null;
        sendResponse({ ok: true, macro });
        break;
      }

      /* ================= PLAYBACK ================= */

      case 'MR_PLAY': {
        const tab = await getActiveTab();
        if (!canInject(tab)) { sendResponse({ ok: false, error: 'Cannot run on this page.' }); break; }
        const macro = await getMacro(msg.macroId);
        if (!macro || !macro.steps.length) { sendResponse({ ok: false, error: 'Macro is empty.' }); break; }

        state = {
          ...state, mode: 'playing', tabId: tab.id,
          playMacro: macro, playIndex: 0,
          playVariables: msg.variables || {},
        };
        await saveState();
        updateBadge(tab.id);
        sendResponse({ ok: true });

        await playSlice(tab.id, macro.steps.slice(state.playIndex), state.playVariables);
        break;
      }

      // Player hit a navigation; resume remaining steps once the page loads.
      case 'MR_NAVIGATION': {
        state.playIndex = msg.remainingFrom;
        await saveState();
        const tabId = sender.tab?.id ?? state.tabId;
        waitForTabComplete(tabId).then(async () => {
          if (state.mode !== 'playing' || !state.playMacro) return;
          // Skip a duplicate leading navigate step if present.
          let steps = state.playMacro.steps.slice(state.playIndex);
          if (steps[0]?.action === 'navigate') steps = steps.slice(1);
          if (!steps.length) { finishPlayback(true); return; }
          await playSlice(tabId, steps, state.playVariables);
        });
        sendResponse({ ok: true });
        break;
      }

      case 'MR_PLAY_DONE': {
        finishPlayback(msg.ok, msg.error);
        sendResponse({ ok: true });
        break;
      }

      case 'MR_STOP_PLAY': {
        finishPlayback(true);
        sendResponse({ ok: true });
        break;
      }

      /* ================= LIBRARY / EDITING ================= */

      case 'MR_LIST': {
        sendResponse({ ok: true, macros: await getMacros(), state: { mode: state.mode } });
        break;
      }

      case 'MR_GET': {
        sendResponse({ ok: true, macro: await getMacro(msg.macroId) });
        break;
      }

      case 'MR_SAVE_MACRO': {   // full replace (used by editor & import)
        await upsertMacro(msg.macro);
        sendResponse({ ok: true });
        break;
      }

      case 'MR_DELETE': {
        const macros = (await getMacros()).filter(m => m.id !== msg.macroId);
        await setMacros(macros);
        sendResponse({ ok: true });
        break;
      }

      case 'MR_RENAME': {
        const macro = await getMacro(msg.macroId);
        if (macro) { macro.name = msg.name; await upsertMacro(macro); }
        sendResponse({ ok: !!macro });
        break;
      }

      default:
        sendResponse({ ok: false, error: 'Unknown message: ' + msg.type });
    }
  })();
  return true; // async response
});

/* --------------------------------------------------------------------
 * Helpers
 * ------------------------------------------------------------------*/
async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function canInject(tab) {
  return !!tab && !!tab.id && /^https?:|^file:/.test(tab.url || '');
}

function waitForTabComplete(tabId) {
  return new Promise((resolve) => {
    const timer = setTimeout(cleanup, 20000); // safety cap
    function listener(id, changeInfo) {
      if (id === tabId && changeInfo.status === 'complete') cleanup();
    }
    function cleanup() {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

// If the user closes the recording tab, stop gracefully.
chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === state.tabId && state.mode !== 'idle') {
    state.mode = 'idle';
    saveState();
  }
});

// Restore state after service worker restart.
chrome.runtime.onStartup.addListener(loadState);
chrome.runtime.onInstalled.addListener(loadState);
loadState();
