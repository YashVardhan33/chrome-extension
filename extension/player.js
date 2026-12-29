/* ============================================================================
 * player.js  —  Injected into the page to REPLAY a recorded macro.
 *
 * The background worker calls chrome.scripting.executeScript with
 * func: window.MR_PLAY_STEPS and args: [steps, variables, options].
 *
 * Each step is executed in order with realistic synthetic events so that
 * React/Vue/Angular apps notice the changes (native value setter trick +
 * input/change event dispatch).
 *
 * Variables: any step value containing {{name}} is replaced from the
 * `variables` map before execution — this is the "given input" feature
 * (like Excel macro parameters).
 * ==========================================================================*/

window.MR_PLAY_STEPS = async function (steps, variables, options) {
  'use strict';

  const opts = Object.assign({ speed: 1, stopOnError: true, highlight: true }, options || {});
  const delay = (ms) => new Promise(r => setTimeout(r, ms / opts.speed));
  const log = (msg, level) => {
    try { console.log('%c[MacroPlayer] ' + msg, 'color:' + (level === 'error' ? '#d32f2f' : '#1976d2')); } catch (e) {}
  };

  /* ------------------------------------------------------------------
   * Variable substitution:  "Hello {{name}}" -> "Hello Alice"
   * If a variable is missing, ask the user once (prompt fallback).
   * ----------------------------------------------------------------*/
  function subst(text) {
    if (typeof text !== 'string') return text;
    return text.replace(/\{\{\s*([$\w.-]+)\s*\}\}/g, (_, key) => {
      // Built-in pseudo-variables: {{$timestamp}}, {{$date}}, {{$random}}
      if (key.startsWith('$')) {
        if (key === '$timestamp') return String(Date.now());
        if (key === '$date') return new Date().toISOString().slice(0, 10);
        if (key === '$random') return Math.random().toString(36).slice(2, 10);
      }
      if (variables && Object.prototype.hasOwnProperty.call(variables, key)) {
        return variables[key];
      }
      const asked = window.prompt(`Macro needs a value for "{{${key}}}":`, '');
      if (variables) variables[key] = asked || '';
      return asked || '';
    });
  }

  /* ------------------------------------------------------------------
   * Wait until an element matching the step exists (handles lazy pages).
   * ----------------------------------------------------------------*/
  async function waitForElement(step, timeoutMs = 8000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const el = window.MR.findBySelector(step);
      if (el) return el;
      await delay(250);
    }
    return null;
  }

  /* ------------------------------------------------------------------
   * Scroll element into view & wait for it to settle.
   * ----------------------------------------------------------------*/
  async function reveal(el) {
    el.scrollIntoView({ behavior: 'auto', block: 'center' });
    await delay(150);
  }

  /* ------------------------------------------------------------------
   * Dispatch a full, realistic mouse event sequence on an element.
   * ----------------------------------------------------------------*/
  function fireMouse(el, type, clientX, clientY) {
    const ev = new MouseEvent(type, {
      bubbles: true, cancelable: true, view: window,
      clientX: clientX || 0, clientY: clientY || 0, button: 0,
    });
    el.dispatchEvent(ev);
  }

  function fakeClick(el) {
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    fireMouse(el, 'mousedown', cx, cy);
    fireMouse(el, 'mouseup', cx, cy);
    fireMouse(el, 'click', cx, cy);
  }

  /* ------------------------------------------------------------------
   * Set an input's value in a way frameworks detect:
   * use the native setter to bypass React's value tracking, then fire
   * input+change events.
   * ----------------------------------------------------------------*/
  function setValue(el, value) {
    const proto = el.tagName === 'TEXTAREA'
      ? HTMLTextAreaElement.prototype
      : (el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype);
    const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;

    el.focus();
    if (nativeSetter) nativeSetter.call(el, value); else el.value = value;

    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function fireKey(el, key) {
    const base = { bubbles: true, cancelable: true, key, code: key, keyCode: key === 'Enter' ? 13 : key === 'Tab' ? 9 : 27 };
    el.focus();
    el.dispatchEvent(new KeyboardEvent('keydown', base));
    el.dispatchEvent(new KeyboardEvent('keypress', base));
    el.dispatchEvent(new KeyboardEvent('keyup', base));
  }

  /* ------------------------------------------------------------------
   * Individual step executors
   * ----------------------------------------------------------------*/
  async function runStep(step, index) {
    switch (step.action) {

      case 'navigate': {
        const url = subst(step.url);
        if (!url) break;
        if (location.href !== url) {
          log(`Step ${index + 1}: navigating to ${url}`);
          location.href = url;
          // Page will unload; the background detects load-complete and
          // re-injects the player with the remaining steps.
          throw { __navigation__: true, remainingFrom: index };
        }
        break;
      }

      case 'click': {
        const el = await waitForElement(step);
        if (!el) throw new Error(`Step ${index + 1}: element not found (${step.selector})`);
        await reveal(el);
        if (opts.highlight) window.MR.highlight(el);
        log(`Step ${index + 1}: click <${step.tag}> ${step.text || ''}`);
        // Links: honour them by navigating if href present and no JS handler needed.
        fakeClick(el);
        break;
      }

      case 'input': {
        const el = await waitForElement(step);
        if (!el) throw new Error(`Step ${index + 1}: input not found (${step.selector})`);
        await reveal(el);
        if (opts.highlight) window.MR.highlight(el);
        const value = subst(step.value);
        log(`Step ${index + 1}: type "${value}" into <${step.tag}>`);
        if (el.isContentEditable) {
          el.focus();
          document.execCommand('insertText', false, value);
        } else {
          setValue(el, value);
        }
        break;
      }

      case 'select': {
        const el = await waitForElement(step);
        if (!el) throw new Error(`Step ${index + 1}: select not found (${step.selector})`);
        await reveal(el);
        const value = subst(step.value);
        log(`Step ${index + 1}: select "${step.label || value}"`);
        setValue(el, value);
        break;
      }

      case 'checkbox': {
        const el = await waitForElement(step);
        if (!el) throw new Error(`Step ${index + 1}: checkbox not found (${step.selector})`);
        await reveal(el);
        log(`Step ${index + 1}: set checkbox = ${step.checked}`);
        if (el.checked !== step.checked) fakeClick(el);
        break;
      }

      case 'submit': {
        const el = await waitForElement(step);
        if (!el) throw new Error(`Step ${index + 1}: form not found (${step.selector})`);
        log(`Step ${index + 1}: submit form`);
        if (el.requestSubmit) el.requestSubmit(); else el.submit();
        throw { __navigation__: true, remainingFrom: index + 1 };
      }

      case 'keypress': {
        const el = await waitForElement(step);
        log(`Step ${index + 1}: press ${step.key}`);
        fireKey(el || document.body, step.key);
        break;
      }

      case 'wait': {
        await delay(Number(subst(String(step.ms))) || 1000);
        break;
      }

      default:
        log(`Step ${index + 1}: unknown action "${step.action}" — skipped`, 'warn');
    }
    await delay(opts.baseDelay || 400); // human-like pacing between steps
  }

  /* ------------------------------------------------------------------
   * Main loop
   * ----------------------------------------------------------------*/
  try {
    for (let i = 0; i < steps.length; i++) {
      await runStep(steps[i], i);
    }
    chrome.runtime.sendMessage({ type: 'MR_PLAY_DONE', ok: true });
    return { ok: true };
  } catch (err) {
    if (err && err.__navigation__) {
      // Tell background to continue with remaining steps after load.
      chrome.runtime.sendMessage({
        type: 'MR_NAVIGATION', remainingFrom: err.remainingFrom,
      });
      return { ok: true, navigated: true };
    }
    log('Playback stopped: ' + (err.message || err), 'error');
    if (opts.stopOnError) {
      chrome.runtime.sendMessage({ type: 'MR_PLAY_DONE', ok: false, error: String(err.message || err) });
      return { ok: false, error: String(err.message || err) };
    }
    chrome.runtime.sendMessage({ type: 'MR_PLAY_DONE', ok: true });
    return { ok: true };
  }
};
