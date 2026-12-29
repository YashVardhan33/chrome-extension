/* ============================================================================
 * recorder.js  —  Content script that captures user actions while recording.
 *
 * How it works:
 *   - The popup/background sends {type:'MR_START_RECORDING'} to this script.
 *   - We attach capture-phase event listeners for click / input / change / key.
 *   - Every action is converted into a "step" object and forwarded to the
 *     background service worker with {type:'MR_STEP'}.
 *   - The background appends steps to the current macro in chrome.storage.
 *
 * Recorded step types:
 *   navigate  : a page load happened (url)
 *   click     : mouse click on an element
 *   input     : text typed into an input/textarea (debounced, final value)
 *   select    : dropdown selection
 *   checkbox  : checkbox/radio toggled
 *   submit    : form submitted
 *   keypress  : special key (Enter, Tab, Escape...) pressed on an element
 * ==========================================================================*/

(function () {
  'use strict';

  // Guard against double-injection (content script + manual executeScript).
  if (window.__MR_RECORDER_ACTIVE__) return;
  window.__MR_RECORDER_ACTIVE__ = true;

  let recording = false;
  let lastInputTarget = null;
  let inputDebounceTimer = null;

  /* ------------------------------------------------------------------
   * Send a captured step to the background worker.
   * ----------------------------------------------------------------*/
  function sendStep(step) {
    if (!recording) return;
    step.url = location.href;
    step.timestamp = Date.now();
    try {
      chrome.runtime.sendMessage({ type: 'MR_STEP', step }).catch(() => {});
    } catch (e) {
      // Extension context may be invalidated after reload; ignore.
    }
  }

  /* ------------------------------------------------------------------
   * Build the serialisable description of an element + its selector.
   * ----------------------------------------------------------------*/
  function elementInfo(el) {
    const MR = window.MR;
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { top: 0, left: 0 };
    return {
      selector: MR.selectorFor(el),
      tag: el.tagName.toLowerCase(),
      text: (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60),
      // relative viewport coords, used as a fallback click position
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + rect.height / 2),
    };
  }

  /* ------------------------------------------------------------------
   * Find the "clickable" ancestor of a target (e.g. <span> inside <a>).
   * ----------------------------------------------------------------*/
  function clickableAncestor(el) {
    let node = el;
    for (let i = 0; i < 5 && node && node !== document.body; i++) {
      const tag = node.tagName;
      if (tag === 'A' || tag === 'BUTTON' || tag === 'LABEL') return node;
      const role = node.getAttribute && node.getAttribute('role');
      if (role === 'button' || role === 'link' || role === 'checkbox') return node;
      if (node.onclick || node.getAttribute?.('onclick')) return node;
      node = node.parentElement;
    }
    return el;
  }

  /* ------------------------------------------------------------------
   * Event handlers
   * ----------------------------------------------------------------*/
  function onClick(e) {
    if (!recording) return;
    const el = clickableAncestor(e.target);
    if (!el || el === document.documentElement) return;
    const info = elementInfo(el);
    sendStep({
      action: 'click',
      ...info,
      button: e.button,
      ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey,
    });
  }

  // Capture the FINAL value of a text field, not every keystroke.
  function onInput(e) {
    if (!recording) return;
    const el = e.target;
    if (!isTextEntry(el)) return;

    lastInputTarget = el;
    clearTimeout(inputDebounceTimer);
    // Debounce: wait until user pauses typing for 700ms, then record once.
    inputDebounceTimer = setTimeout(() => flushInput(), 700);
  }

  function flushInput() {
    const el = lastInputTarget;
    if (!recording || !el) return;
    const value = el.value !== undefined ? el.value : el.textContent;
    if (value === '' && !el.__mr_touched__) return; // don't record empty fields
    const info = elementInfo(el);
    sendStep({ action: 'input', ...info, value: String(value) });
    lastInputTarget = null;
  }

  function onChange(e) {
    if (!recording) return;
    const el = e.target;
    if (el.tagName === 'SELECT') {
      const opt = el.options[el.selectedIndex];
      sendStep({
        action: 'select',
        ...elementInfo(el),
        value: el.value,
        label: opt ? opt.text.trim() : '',
      });
    } else if (el.type === 'checkbox' || el.type === 'radio') {
      sendStep({
        action: 'checkbox',
        ...elementInfo(el),
        checked: el.checked,
      });
    } else if (el.type === 'file') {
      sendStep({ action: 'note', note: 'File upload skipped (browsers block scripted file input).' });
    } else if (isTextEntry(el)) {
      // Blur/Enter commits typing — record the final value immediately.
      flushInput();
    }
  }

  function onSubmit(e) {
    if (!recording) return;
    e.preventDefault(); // stop real navigation so we can replay it ourselves
    const info = elementInfo(e.target);
    sendStep({ action: 'submit', ...info });
  }

  function onKeyUp(e) {
    if (!recording) return;
    const specials = ['Enter', 'Tab', 'Escape'];
    if (!specials.includes(e.key)) return;
    const el = e.target;
    // Enter on a form is handled by submit; only log stray special keys.
    if (e.key === 'Enter' && el.form) return;
    sendStep({ action: 'keypress', ...elementInfo(el), key: e.key });
  }

  function isTextEntry(el) {
    if (!el || !el.tagName) return false;
    if (el.tagName === 'TEXTAREA') return true;
    if (el.tagName === 'INPUT') {
      return !['checkbox', 'radio', 'file', 'submit', 'button', 'hidden', 'range'].includes(el.type);
    }
    return el.isContentEditable === true;
  }

  /* ------------------------------------------------------------------
   * Message API from background/popup
   * ----------------------------------------------------------------*/
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.type === 'MR_START_RECORDING') {
      recording = true;
      // capture phase = true so we see events before the site's own handlers
      document.addEventListener('click', onClick, true);
      document.addEventListener('input', onInput, true);
      document.addEventListener('change', onChange, true);
      document.addEventListener('submit', onSubmit, true);
      document.addEventListener('keyup', onKeyUp, true);
      // Record the page we are on as the first step.
      sendStep({ action: 'navigate', url: location.href });
      sendResponse({ ok: true });
    } else if (msg && msg.type === 'MR_STOP_RECORDING') {
      flushInput();
      recording = false;
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('input', onInput, true);
      document.removeEventListener('change', onChange, true);
      document.removeEventListener('submit', onSubmit, true);
      document.removeEventListener('keyup', onKeyUp, true);
      sendResponse({ ok: true });
    } else if (msg && msg.type === 'MR_PING') {
      sendResponse({ pong: true, recording });
    }
    return true; // keep sendResponse channel open
  });
})();
