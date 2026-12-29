/* ============================================================================
 * utils.js  —  Shared helpers used by recorder.js and player.js
 *
 * This file is injected into the page FIRST (before recorder.js / player.js)
 * via chrome.scripting.executeScript, so both scripts can call these globals.
 * It provides:
 *   - MR.selectorFor(element)  -> best unique CSS selector for an element
 *   - MR.findBySelector(sel)   -> resolves a stored selector back to an element
 *   - MR.describeElement(el)   -> human readable label for a step
 * ==========================================================================*/

(function (global) {
  'use strict';
  if (global.MR) return; // already loaded

  const MR = {};

  /* ------------------------------------------------------------------
   * CSS.escape polyfill (older browsers)
   * ----------------------------------------------------------------*/
  const cssEscape = (s) => {
    if (global.CSS && global.CSS.escape) return global.CSS.escape(s);
    return String(s).replace(/([^\w-])/g, '\\$1');
  };

  /* ------------------------------------------------------------------
   * Build a robust list of candidate selectors for an element, ordered
   * from most-preferred (stable, short) to fallback (positional path).
   * ----------------------------------------------------------------*/
  function candidatesFor(el) {
    const cands = [];

    // 1. #id  (if unique on page)
    if (el.id) {
      const sel = '#' + cssEscape(el.id);
      if (document.querySelectorAll(sel).length === 1) cands.push(sel);
    }

    // 2. name attribute for form controls  e.g. input[name="email"]
    const name = el.getAttribute && el.getAttribute('name');
    if (name && ['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)) {
      const sel = `${el.tagName.toLowerCase()}[name="${cssEscape(name)}"]`;
      if (document.querySelectorAll(sel).length === 1) cands.push(sel);
    }

    // 3. data-testid / data-test / data-qa style attributes (very stable)
    for (const attr of ['data-testid', 'data-test', 'data-qa', 'data-cy']) {
      const v = el.getAttribute && el.getAttribute(attr);
      if (v) {
        const sel = `[${attr}="${cssEscape(v)}"]`;
        if (document.querySelectorAll(sel).length === 1) cands.push(sel);
      }
    }

    // 4. aria-label based selector for buttons/links/inputs
    const aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria) {
      const sel = `${el.tagName.toLowerCase()}[aria-label="${cssEscape(aria)}"]`;
      if (document.querySelectorAll(sel).length === 1) cands.push(sel);
    }

    // 5. Short class-based path, e.g. button.btn.btn-primary:nth-of-type(2)
    const tag = el.tagName.toLowerCase();
    const classes = (el.className && typeof el.className === 'string')
      ? el.className.trim().split(/\s+/).filter(c => c.length && c.length < 30).slice(0, 2)
      : [];
    if (classes.length) {
      const sel = tag + '.' + classes.map(cssEscape).join('.');
      if (document.querySelectorAll(sel).length === 1) cands.push(sel);
    }

    return cands;
  }

  /* ------------------------------------------------------------------
   * Positional fallback: nth-child chain from nearest ancestor with an
   * id, or from <body>. Always unique, but more brittle across pages.
   * ----------------------------------------------------------------*/
  function pathSelector(el) {
    const parts = [];
    let node = el;
    while (node && node.nodeType === Node.ELEMENT_NODE && node !== document.body) {
      let part = node.tagName.toLowerCase();
      if (node.id) {
        parts.unshift('#' + cssEscape(node.id));
        break; // stop at first id — good enough anchor
      }
      const parent = node.parentElement;
      if (parent) {
        const sameTagSiblings = Array.from(parent.children).filter(
          c => c.tagName === node.tagName
        );
        if (sameTagSiblings.length > 1) {
          const idx = sameTagSiblings.indexOf(node) + 1;
          part += `:nth-of-type(${idx})`;
        }
      }
      parts.unshift(part);
      node = node.parentElement;
    }
    return 'body' + (parts.length ? ' > ' + parts.join(' > ') : '');
  }

  /* ------------------------------------------------------------------
   * selectorFor(el): returns the best selector we can find.
   * The result is stored inside the macro so the player can re-find
   * the exact element later.
   * ----------------------------------------------------------------*/
  MR.selectorFor = function (el) {
    const cands = candidatesFor(el);
    if (cands.length) return cands[0];
    return pathSelector(el);
  };

  /* ------------------------------------------------------------------
   * findBySelector: try the primary selector, then fall back to
   * alternative strategies stored with the step (text match etc.) so
   * replay survives small DOM changes.
   * ----------------------------------------------------------------*/
  MR.findBySelector = function (step) {
    const tries = [];
    if (step.selector) tries.push(step.selector);
    if (step.altSelectors) tries.push(...step.altSelectors);

    for (const sel of tries) {
      try {
        const el = document.querySelector(sel);
        if (el && isVisible(el)) return el;
      } catch (e) { /* invalid selector, ignore */ }
    }

    // Last resort: match by tag + visible text (helps buttons/links whose
    // generated class paths broke after a site redesign).
    if (step.text) {
      const tag = (step.tag || '*').toLowerCase();
      const nodes = document.querySelectorAll(tag + ', a, button, [role="button"], input[type=submit]');
      const wanted = normalizeText(step.text);
      for (const n of nodes) {
        const t = normalizeText(n.innerText || n.value || n.getAttribute('aria-label') || '');
        if (t && t === wanted && isVisible(n)) return n;
      }
    }
    return null;
  };

  function normalizeText(t) {
    return (t || '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    const style = window.getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
  }

  MR.isVisible = isVisible;
  MR.normalizeText = normalizeText;

  /* ------------------------------------------------------------------
   * describeElement: short label like  Button "Save"  used in the UI.
   * ----------------------------------------------------------------*/
  MR.describeElement = function (el) {
    const tag = el.tagName.toLowerCase();
    let label = '';
    if (tag === 'input') {
      label = '[' + (el.type || 'text') + '] ' + (el.name || el.placeholder || el.id || '');
    } else {
      label = (el.innerText || el.getAttribute('aria-label') || el.title || '')
        .replace(/\s+/g, ' ').trim().slice(0, 40);
    }
    return `${tag} ${label}`.trim();
  };

  /* ------------------------------------------------------------------
   * Highlight an element briefly during playback so the user can watch.
   * ----------------------------------------------------------------*/
  MR.highlight = function (el, ms = 600) {
    if (!el || !el.style) return;
    const prev = el.style.outline;
    el.style.outline = '3px solid #ff5722';
    el.style.outlineOffset = '1px';
    setTimeout(() => { el.style.outline = prev; }, ms);
  };

  global.MR = MR;
})(typeof window !== 'undefined' ? window : globalThis);
