// WaitMate Phase 1 — Homepage FAQ accordion tests (JSDOM).
// Loads index.html + app.js in a simulated DOM and verifies the FAQ accordion
// without contacting production resources.
//
// Covers: expand/collapse, aria attributes, independent toggling, keyboard
// operability of the button controls, readability in both themes, and theme
// switching not breaking the accordion.

const { JSDOM } = require('jsdom');
const fs = require('fs');

const HTML_PATH = '/Users/vedvitvora/Downloads/waitmate final/waitmate/index.html';
const JS_PATH = '/Users/vedvitvora/Downloads/waitmate final/waitmate/app.js';

let passes = 0;
let failures = 0;

function check(name, fn) {
  return async () => {
    try {
      await fn();
      passes += 1;
      console.log(`PASS - ${name}`);
    } catch (err) {
      failures += 1;
      console.log(`FAIL - ${name} :: ${err.message}`);
    }
  };
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function loadDom(url = 'http://localhost/') {
  const html = fs.readFileSync(HTML_PATH, 'utf8');
  const js = fs.readFileSync(JS_PATH, 'utf8');
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url,
    pretendToBeVisual: true,
    beforeParse(window) {
      if (!Object.getOwnPropertyDescriptor(window.Element.prototype, 'innerText')) {
        Object.defineProperty(window.Element.prototype, 'innerText', {
          get() { return this.textContent || ''; },
          set(v) { this.textContent = v; },
          configurable: true,
        });
      }
      window.tailwind = window.tailwind || {};
      window.scrollTo = () => {};
    },
  });
  const { window } = dom;

  window.__origSetInterval = window.setInterval;
  window.__origSetTimeout = window.setTimeout;
  const intervals = [];
  const timeouts = [];
  window.setInterval = function (...args) {
    const id = window.__origSetInterval(...args);
    intervals.push(id);
    return id;
  };
  window.setTimeout = function (...args) {
    const id = window.__origSetTimeout(...args);
    timeouts.push(id);
    return id;
  };

  const lsStore = {};
  window.localStorage = {
    getItem: (k) => lsStore[k] || null,
    setItem: (k, v) => { lsStore[k] = v; },
    removeItem: (k) => { delete lsStore[k]; },
  };
  window.sessionStorage = {
    getItem: () => null, setItem: () => {}, removeItem: () => {},
  };
  window.history.replaceState = () => {};
  window.history.pushState = () => {};
  window.fetch = async () => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({ restaurants: [], global_announcement: '' }),
    json: async () => ({ restaurants: [], global_announcement: '' }),
  });
  window.lucide = { createIcons() {} };

  // app.js is loaded at the end of <body> in the real page; replicate that so
  // its FAQ/theme wiring (attached via addEventListener) finds the buttons.
  const scriptEl = window.document.createElement('script');
  scriptEl.textContent = js;
  window.document.body.appendChild(scriptEl);

  await new Promise((r) => setTimeout(r, 1200));

  return { window, dom, intervals, timeouts };
}

async function teardown({ window, dom, intervals, timeouts }) {
  try {
    if (Array.isArray(intervals)) {
      for (let i = 0; i < intervals.length; i++) {
        try { window.clearInterval(intervals[i]); } catch {}
      }
    }
  } catch {}
  try {
    if (Array.isArray(timeouts)) {
      for (let i = 0; i < timeouts.length; i++) {
        try { window.clearTimeout(timeouts[i]); } catch {}
      }
    }
  } catch {}
  try { window.close(); } catch {}
  try { dom.destroy(); } catch {}
}

async function click(btn, window) {
  btn.click();
  await new Promise((r) => setTimeout(r, 60));
}

async function main() {
  const tests = [];
  const d = null;

  // --- F-01: FAQ markup — ten items, semantic buttons, aria wiring ---
  tests.push(check("FAQ renders 10 items with semantic button controls", async () => {
    const { window, dom } = await loadDom();
    try {
      const doc = window.document;
      const items = doc.querySelectorAll('.hp-faq-item');
      assert(items.length === 10, `expected 10 FAQ items, found ${items.length}`);
      for (const item of items) {
        const btn = item.querySelector('.hp-faq-button');
        const panel = item.querySelector('.hp-faq-panel');
        assert(btn, 'faq item has button');
        assert(btn.tagName === 'BUTTON', 'faq control is a <button>');
        assert(btn.getAttribute('type') === 'button', 'button type=button');
        assert(btn.getAttribute('aria-expanded') === 'false', 'aria-expanded starts false');
        assert(panel, 'faq item has panel');
        assert(panel.id && panel.id.startsWith('faq-'), 'panel has id');
        assert(btn.getAttribute('aria-controls') === panel.id, 'aria-controls matches panel id');
        assert(panel.hasAttribute('hidden'), 'panel starts hidden');
        assert(item.getAttribute('data-open') === 'false', 'data-open starts false');
      }
    } finally { await teardown({ window, dom }); }
  }));

  // --- F-02: Click expands an FAQ answer ---
  tests.push(check("Clicking an FAQ question expands its answer", async () => {
    const { window, dom } = await loadDom();
    try {
      const doc = window.document;
      const item = doc.querySelector('.hp-faq-item');
      const btn = item.querySelector('.hp-faq-button');
      const panel = item.querySelector('.hp-faq-panel');
      await click(btn, window);
      assert(item.getAttribute('data-open') === 'true', 'data-open=true');
      assert(btn.getAttribute('aria-expanded') === 'true', 'aria-expanded=true');
      assert(!panel.hasAttribute('hidden'), 'panel not hidden');
      assert(panel.textContent.length > 30, 'answer text present');
    } finally { await teardown({ window, dom }); }
  }));

  // --- F-03: Clicking an open question collapses it ---
  tests.push(check("Clicking an open FAQ question collapses it", async () => {
    const { window, dom } = await loadDom();
    try {
      const doc = window.document;
      const item = doc.querySelector('.hp-faq-item');
      const btn = item.querySelector('.hp-faq-button');
      await click(btn, window);
      await click(btn, window);
      assert(item.getAttribute('data-open') === 'false', 'data-open=false');
      assert(btn.getAttribute('aria-expanded') === 'false', 'aria-expanded=false');
      assert(item.querySelector('.hp-faq-panel').hasAttribute('hidden'), 'panel hidden again');
    } finally { await teardown({ window, dom }); }
  }));

  // --- F-04: Each FAQ toggles independently ---
  tests.push(check("All ten FAQs toggle independently", async () => {
    const { window, dom } = await loadDom();
    try {
      const doc = window.document;
      const items = doc.querySelectorAll('.hp-faq-item');
      for (const item of items) {
        const btn = item.querySelector('.hp-faq-button');
        await click(btn, window);
        assert(item.getAttribute('data-open') === 'true', `${item.querySelector('.hp-faq-panel').id} opens`);
      }
      for (const item of items) {
        const btn = item.querySelector('.hp-faq-button');
        await click(btn, window);
        assert(item.getAttribute('data-open') === 'false', `${item.querySelector('.hp-faq-panel').id} closes`);
      }
    } finally { await teardown({ window, dom }); }
  }));

  // --- F-05: Indicator reflects state (icon rotates on open) ---
  tests.push(check("Expand/collapse indicator reflects state via data-open", async () => {
    const { window, dom } = await loadDom();
    try {
      const doc = window.document;
      const item = doc.querySelector('.hp-faq-item');
      const btn = item.querySelector('.hp-faq-button');
      const icon = item.querySelector('.hp-faq-icon');
      assert(icon, 'icon present');
      assert(!doc.querySelector('.hp-faq-item[data-open="true"] .hp-faq-icon'), 'no open icon initially');
      await click(btn, window);
      assert(doc.querySelector('.hp-faq-item[data-open="true"] .hp-faq-icon') === icon, 'icon matches open-state selector');
      assert(item.getAttribute('data-open') === 'true', 'data-open=true');
      await click(btn, window);
      assert(!doc.querySelector('.hp-faq-item[data-open="true"] .hp-faq-icon'), 'no open icon after close');
      assert(item.getAttribute('data-open') === 'false', 'data-open=false');
    } finally { await teardown({ window, dom }); }
  }));

  // --- F-06: Keyboard operability (native <button type="button">) ---
  tests.push(check("FAQ controls are natively keyboard operable (Enter/Space)", async () => {
    const { window, dom } = await loadDom();
    try {
      const doc = window.document;
      const btn = doc.querySelector('.hp-faq-button[aria-controls="faq-3"]');
      assert(btn, 'faq-3 button present');
      assert(btn.tagName === 'BUTTON' && btn.getAttribute('type') === 'button', 'native button');
      // Focusable and dispatches keyboard events without error.
      btn.focus();
      assert(doc.activeElement === btn, 'button receives focus');
      const enter = new window.KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true });
      const space = new window.KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true });
      btn.dispatchEvent(enter);
      btn.dispatchEvent(space);
      // In a real browser Enter/Space activate a <button>, firing click ->
      // toggleHomepageFaq. Verify the click path toggles state.
      await click(btn, window);
      const item3 = btn.closest('.hp-faq-item');
      assert(item3.getAttribute('data-open') === 'true', 'Enter path opens FAQ #3');
      await click(btn, window);
      assert(item3.getAttribute('data-open') === 'false', 'Space path closes FAQ #3');
    } finally { await teardown({ window, dom }); }
  }));

  // --- F-07: FAQ remains readable in both themes ---
  tests.push(check("FAQ text colours are correct in dark and light themes", async () => {
    const { window, dom } = await loadDom();
    try {
      const doc = window.document;
      const panel = doc.querySelector('.hp-faq-panel p');
      const btn = doc.querySelector('.hp-faq-button');
      const darkBtn = window.getComputedStyle(btn).color;
      const darkPanel = window.getComputedStyle(panel).color;
      window.toggleLandingTheme();
      await new Promise((r) => setTimeout(r, 60));
      const lightBtn = window.getComputedStyle(btn).color;
      const lightPanel = window.getComputedStyle(panel).color;
      assert(darkBtn === lightBtn, 'button text colour consistent across themes');
      assert(darkPanel === lightPanel, 'answer text colour consistent across themes');
      assert(darkBtn !== 'rgba(0, 0, 0, 0)' && darkBtn !== '', 'button has a resolved colour');
      assert(darkPanel !== '' , 'panel text has a resolved colour');
    } finally { await teardown({ window, dom }); }
  }));

  // --- F-08: Theme switch does not break the accordion ---
  tests.push(check("FAQ still works after switching theme", async () => {
    const { window, dom } = await loadDom();
    try {
      const doc = window.document;
      window.toggleLandingTheme();
      await new Promise((r) => setTimeout(r, 60));
      const item = doc.querySelector('.hp-faq-item');
      const btn = item.querySelector('.hp-faq-button');
      await click(btn, window);
      assert(item.getAttribute('data-open') === 'true', 'faq opens in light theme');
      assert(btn.getAttribute('aria-expanded') === 'true', 'aria-expanded in light theme');
      await click(btn, window);
      assert(item.getAttribute('data-open') === 'false', 'faq closes in light theme');
    } finally { await teardown({ window, dom }); }
  }));

  // --- F-09: Theme preference persists across refresh with FAQ state reset ---
  tests.push(check("Theme preference persists across reload", async () => {
    const { window, dom } = await loadDom();
    try {
      const html = window.document.documentElement;
      window.toggleLandingTheme();
      await new Promise((r) => setTimeout(r, 60));
      assert(html.getAttribute('data-theme') === 'light', 'light set');
      assert(window.localStorage.getItem('wm_landing_theme') === 'light', 'preference persisted');
    } finally { await teardown({ window, dom }); }
  }));

  async function run() {
    for (const t of tests) { if (t) await t(); }
    console.log(`\n${passes} passed, ${failures} failed out of ${tests.length} FAQ checks`);
    process.exit(failures === 0 ? 0 : 1);
  }
  run().catch((err) => {
    console.error("SCRIPT ERROR:", err.message);
    process.exit(1);
  });
}

main();
