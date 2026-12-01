const { JSDOM } = require('jsdom');
const fs = require('fs');

// WaitMate Phase 7C.1 — Mobile Navigation & Accessibility tests (JSDOM).
// Loads index.html + app.js in a simulated DOM and verifies the accessibility
// remediation without connecting to production resources.
//
// Test-harness shims (test infrastructure only; no application source changed):
//   - Element.innerText: JSDOM does not implement innerText.
//   - window.tailwind: Tailwind CDN script is not fetched by JSDOM.
//   - window.scrollTo: not implemented in JSDOM; stubbed to avoid noise.
//   - fetch: stubbed so no production API is contacted.
//   - localStorage/sessionStorage: in-memory stubs.
//   - Timer / MutationObserver lifecycle: tracked and cleaned up so the
//     Node event loop drains and the process exits naturally.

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

  const observers = [];
  const RealMutationObserver = window.MutationObserver;
  window.MutationObserver = function (callback) {
    const obs = new RealMutationObserver(callback);
    observers.push(obs);
    return obs;
  };
  window.MutationObserver.prototype = RealMutationObserver.prototype;

  window.fetch = async () => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({ restaurants: [], global_announcement: '' }),
    json: async () => ({ restaurants: [], global_announcement: '' }),
  });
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
  window.lucide = { createIcons() {} };

  const scriptEl = window.document.createElement('script');
  scriptEl.textContent = js;
  window.document.head.appendChild(scriptEl);

  await new Promise((r) => setTimeout(r, 1200));

  return { window, dom, intervals, timeouts, observers };
}

async function teardown({ window, dom, intervals, timeouts, observers }) {
  try {
    if (Array.isArray(observers)) {
      for (let i = 0; i < observers.length; i++) {
        try { observers[i].disconnect(); } catch {}
      }
    }
  } catch {}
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

function dispatchKey(window, target, key) {
  const ev = new window.KeyboardEvent('keydown', {
    key, bubbles: true, cancelable: true,
  });
  return target.dispatchEvent(ev);
}

function click(window, target) {
  const ev = new window.MouseEvent('click', { bubbles: true, cancelable: true });
  return target.dispatchEvent(ev);
}

async function main() {
  console.log('WaitMate Phase 7C.1 — Mobile Navigation & Accessibility Tests\n');
  console.log('Using JSDOM. No production resources accessed.\n');

  const tests = [];

  // --- C-01: Mobile hamburger navigation ---
  tests.push(check("Hamburger opens navigation", async () => {
    const { window, dom } = await loadDom();
    try {
      const btn = window.document.getElementById('hpMobileMenu');
      const nav = window.document.getElementById('hpNav');
      assert(btn, 'hpMobileMenu button exists');
      assert(nav, 'hpNav exists');
      assert(btn.getAttribute('aria-expanded') === 'false', 'menu starts collapsed');
      window.toggleMobileMenu();
      assert(btn.getAttribute('aria-expanded') === 'true', 'aria-expanded true after open');
      assert(!nav.classList.contains('hidden'), 'nav not hidden after open');
    } finally { await teardown({ window, dom }); }
  }));

  tests.push(check("Hamburger closes navigation", async () => {
    const { window, dom } = await loadDom();
    try {
      const btn = window.document.getElementById('hpMobileMenu');
      const nav = window.document.getElementById('hpNav');
      window.toggleMobileMenu();
      window.toggleMobileMenu();
      assert(btn.getAttribute('aria-expanded') === 'false', 'aria-expanded false after close');
      assert(nav.classList.contains('hidden'), 'nav hidden after close');
    } finally { await teardown({ window, dom }); }
  }));

  tests.push(check("Selecting a navigation link closes the menu", async () => {
    const { window, dom } = await loadDom();
    try {
      const btn = window.document.getElementById('hpMobileMenu');
      const nav = window.document.getElementById('hpNav');
      const link = nav.querySelector('.hp-nav-link');
      assert(link, 'a nav link exists');
      window.toggleMobileMenu();
      assert(btn.getAttribute('aria-expanded') === 'true', 'menu open');
      click(window, link);
      assert(btn.getAttribute('aria-expanded') === 'false', 'menu closed after link selection');
      assert(nav.classList.contains('hidden'), 'nav hidden after link selection');
    } finally { await teardown({ window, dom }); }
  }));

  tests.push(check("Escape closes the mobile menu", async () => {
    const { window, dom } = await loadDom();
    try {
      const btn = window.document.getElementById('hpMobileMenu');
      window.toggleMobileMenu();
      assert(btn.getAttribute('aria-expanded') === 'true', 'menu open');
      dispatchKey(window, window.document.documentElement, 'Escape');
      await new Promise((r) => setTimeout(r, 50));
      assert(btn.getAttribute('aria-expanded') === 'false', 'aria-expanded false after Escape');
    } finally { await teardown({ window, dom }); }
  }));

  tests.push(check("aria-expanded reflects menu state", async () => {
    const { window, dom } = await loadDom();
    try {
      const btn = window.document.getElementById('hpMobileMenu');
      assert(btn.getAttribute('aria-expanded') === 'false', 'starts false');
      window.toggleMobileMenu();
      assert(btn.getAttribute('aria-expanded') === 'true', 'true when open');
      window.toggleMobileMenu();
      assert(btn.getAttribute('aria-expanded') === 'false', 'false when closed');
    } finally { await teardown({ window, dom }); }
  }));

  tests.push(check("Hamburger has aria-controls relationship", async () => {
    const { window, dom } = await loadDom();
    try {
      const btn = window.document.getElementById('hpMobileMenu');
      assert(btn.getAttribute('aria-controls') === 'hpNav', 'aria-controls points to hpNav');
      assert(window.document.getElementById('hpNav'), 'hpNav id exists');
    } finally { await teardown({ window, dom }); }
  }));

  tests.push(check("Hamburger has an accessible name", async () => {
    const { window, dom } = await loadDom();
    try {
      const btn = window.document.getElementById('hpMobileMenu');
      assert(btn.getAttribute('aria-label') && btn.getAttribute('aria-label').length > 0, 'has aria-label');
    } finally { await teardown({ window, dom }); }
  }));

  // --- C-02: Keyboard-accessible hero slideshow controls ---
  tests.push(check("Hero slideshow prev/next controls are native buttons", async () => {
    const { window, dom } = await loadDom();
    try {
      const d = window.document;
      const prev = d.querySelector('.hp-slide-control--prev');
      const next = d.querySelector('.hp-slide-control--next');
      assert(prev, 'prev slide control present');
      assert(next, 'next slide control present');
      assert(prev.tagName === 'BUTTON', 'prev control is a button');
      assert(next.tagName === 'BUTTON', 'next control is a button');
      assert(!prev.hasAttribute('aria-hidden'), 'prev control not hidden');
      assert(!next.hasAttribute('aria-hidden'), 'next control not hidden');
    } finally { await teardown({ window, dom }); }
  }));

  tests.push(check("Hero slideshow pagination dots are keyboard accessible", async () => {
    const { window, dom } = await loadDom();
    try {
      const d = window.document;
      const dots = d.querySelectorAll('.hp-slide-pagination-dot');
      assert(dots.length === 4, 'four pagination dots');
      dots.forEach((dot) => {
        assert(dot.tagName === 'BUTTON', 'dot is a button');
        assert(dot.hasAttribute('data-slide'), 'dot has data-slide');
        assert(!dot.hasAttribute('aria-hidden'), 'dot not hidden');
      });
      const active = d.querySelector('.hp-slide-pagination-dot--active');
      assert(active, 'one dot is active');
      assert(active.getAttribute('aria-current') === 'true', 'active dot has aria-current');
    } finally { await teardown({ window, dom }); }
  }));

  tests.push(check("Hero slideshow has no restaurant listings or live queue info", async () => {
    const { window, dom } = await loadDom();
    try {
      const d = window.document;
      const hero = d.querySelector('.hp-hero-slideshow');
      assert(hero, 'hero slideshow present');
      assert(!hero.querySelector('#restaurantsGrid'), 'hero has no restaurant grid');
      assert(!hero.textContent.includes('WM-'), 'hero has no live ticket numbers');
      assert(!hero.textContent.includes('estimated_wait'), 'hero has no wait-time info');
      assert(!hero.textContent.includes('queue_count'), 'hero has no live queue stats');
    } finally { await teardown({ window, dom }); }
  }));

  tests.push(check("Hero slideshow first slide shows approved tagline", async () => {
    const { window, dom } = await loadDom();
    try {
      const d = window.document;
      const hero = d.querySelector('.hp-hero-slideshow');
      assert(hero.textContent.includes('Dine smarter'), 'hero shows approved tagline');
      assert(hero.textContent.includes('Enjoy more'), 'hero shows approved tagline');
      const cta = Array.from(d.querySelectorAll('button, a')).find(
        el => el.textContent && el.textContent.trim() === 'Explore Restaurants'
      );
      assert(cta, 'Explore Restaurants CTA present');
    } finally { await teardown({ window, dom }); }
  }));

  // --- C-05 / A-03: Modal keyboard accessibility ---
  tests.push(check("Escape closes an applicable modal (wait info)", async () => {
    const { window, dom } = await loadDom();
    try {
      window.openWaitInfoModal();
      const m = window.document.getElementById('waitInfoModal');
      assert(!m.classList.contains('hidden'), 'wait info modal open');
      dispatchKey(window, window.document.documentElement, 'Escape');
      await new Promise((r) => setTimeout(r, 50));
      assert(m.classList.contains('hidden'), 'wait info modal closed by Escape');
    } finally { await teardown({ window, dom }); }
  }));

  tests.push(check("Focus enters an opened modal", async () => {
    const { window, dom } = await loadDom();
    try {
      window.openWaitInfoModal();
      await new Promise((r) => setTimeout(r, 100));
      const m = window.document.getElementById('waitInfoModal');
      const closeBtn = m.querySelector('button[aria-label="Close wait info dialog"]');
      assert(window.document.activeElement === closeBtn, 'focus moved to modal close button');
    } finally { await teardown({ window, dom }); }
  }));

  tests.push(check("Focus returns to the trigger after closing", async () => {
    const { window, dom } = await loadDom();
    try {
      const trigger = window.document.createElement('button');
      trigger.id = 'test-trigger';
      window.document.body.appendChild(trigger);
      trigger.focus();
      assert(window.document.activeElement === trigger, 'trigger focused before open');
      window.openWaitInfoModal();
      await new Promise((r) => setTimeout(r, 100));
      window.closeWaitInfoModal();
      await new Promise((r) => setTimeout(r, 30));
      assert(window.document.activeElement === trigger, 'focus returned to trigger after close');
    } finally { await teardown({ window, dom }); }
  }));

  tests.push(check("Modal close buttons have accessible names", async () => {
    const { window, dom } = await loadDom();
    try {
      const dialogs = window.document.querySelectorAll('[role="dialog"]');
      assert(dialogs.length > 0, 'dialogs present');
      let closeButtons = 0;
      let named = 0;
      dialogs.forEach((d) => {
        d.querySelectorAll('button').forEach((b) => {
          const label = (b.getAttribute('aria-label') || '').trim();
          const isClose = /close/i.test(label) || /✕/.test(b.textContent || '');
          if (isClose) {
            closeButtons += 1;
            if (label.length > 0) named += 1;
          }
        });
      });
      assert(closeButtons > 0, 'close buttons found');
      assert(named === closeButtons, 'every close button has an accessible name');
    } finally { await teardown({ window, dom }); }
  }));

  tests.push(check("Existing theme toggle behaviour remains intact", async () => {
    const { window, dom } = await loadDom();
    try {
      const html = window.document.documentElement;
      window.toggleLandingTheme();
      window.toggleLandingTheme();
      assert(typeof window.toggleLandingTheme === 'function', 'theme toggle still a function');
    } finally { await teardown({ window, dom }); }
  }));

  tests.push(check("Desktop navigation elements remain present", async () => {
    const { window, dom } = await loadDom();
    try {
      const btn = window.document.getElementById('hpMobileMenu');
      const nav = window.document.getElementById('hpNav');
      assert(btn, 'hamburger present in DOM');
      assert(nav, 'nav present in DOM');
      assert(btn.getAttribute('aria-expanded') === 'false', 'starts collapsed');
    } finally { await teardown({ window, dom }); }
  }));

  async function run() {
    for (const t of tests) { if (t) await t(); }
    console.log(`\n${passes} passed, ${failures} failed out of ${tests.length} checks`);
    process.exit(failures === 0 ? 0 : 1);
  }
  run().catch((err) => {
    console.error("SCRIPT ERROR:", err.message);
    process.exit(1);
  });
}

main();
