const { JSDOM } = require('jsdom');
const fs = require('fs');

// WaitMate SPA smoke test (JSDOM).
// Loads index.html + app.js in a simulated DOM, stubs outbound API calls,
// and verifies the founder login modal renders for founder routes.
//
// Test-harness shims (test infrastructure only; no application source changed):
//   - Element.innerText: JSDOM does not implement innerText; shim it so
//     app code such as checkRatingUI() can run without TypeError.
//   - window.tailwind: Tailwind CDN script is not fetched by JSDOM; shim the
//     global so the inline `tailwind.config = { ... }` in index.html does not
//     throw ReferenceError.
//   - Timer / MutationObserver lifecycle: tracked and cleaned up after each
//     URL so the Node event loop drains and the process exits naturally
//     (no process.exit(), no forced termination).

async function test(url) {
  const html = fs.readFileSync('/Users/vedvitvora/Downloads/waitmate final/waitmate/index.html','utf8');
  const js = fs.readFileSync('/Users/vedvitvora/Downloads/waitmate final/waitmate/app.js','utf8');
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url,
    pretendToBeVisual: true,
    // Shims must be in place BEFORE the HTML's inline scripts parse
    // (tailwind.config at index.html:18 runs during parsing).
    beforeParse(window) {
      // --- Shim: Element.innerText (missing in JSDOM) ---
      if (!Object.getOwnPropertyDescriptor(window.Element.prototype, 'innerText')) {
        Object.defineProperty(window.Element.prototype, 'innerText', {
          get() { return this.textContent || ''; },
          set(v) { this.textContent = v; },
          configurable: true,
        });
      }
      // --- Shim: window.tailwind (Tailwind CDN not fetched by JSDOM) ---
      window.tailwind = window.tailwind || {};
    },
  });
  const { window } = dom;

  // --- Track timers so the event loop can be drained at teardown ---
  const intervals = [];
  const timeouts = [];
  const origSetInterval = window.setInterval.bind(window);
  const origSetTimeout = window.setTimeout.bind(window);
  window.setInterval = function (...args) {
    const id = origSetInterval(...args);
    intervals.push(id);
    return id;
  };
  window.setTimeout = function (...args) {
    const id = origSetTimeout(...args);
    timeouts.push(id);
    return id;
  };

  // --- Track MutationObserver instances so they can be disconnected ---
  const observers = [];
  const RealMutationObserver = window.MutationObserver;
  window.MutationObserver = function (callback) {
    const obs = new RealMutationObserver(callback);
    observers.push(obs);
    return obs;
  };
  window.MutationObserver.prototype = RealMutationObserver.prototype;

  window.fetch = async (u) => {
    const uStr = String(u);
    if (uStr.includes('/api/restaurants')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({restaurants:[], global_announcement:''}), json: async () => ({restaurants:[], global_announcement:''}) };
    }
    if (uStr.includes('/api/founder/login')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ok: true, success: true, message: 'Founder session created.'}), json: async () => ({ok: true, success: true, message: 'Founder session created.'}) };
    }
    if (uStr.includes('/api/founder/session')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ok: true, authenticated: true, principal: 'founder', role: 'founder'}), json: async () => ({ok: true, authenticated: true, principal: 'founder', role: 'founder'}) };
    }
    return { ok: true, status: 200, text: async () => '{}', json: async () => ({}) };
  };

  window.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  window.sessionStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  window.history.replaceState = () => {};
  window.lucide = { createIcons() {} };
  // expose debug
  window.__dbg = { url, path: window.location.pathname, search: window.location.search };
  // inject app.js as inline script so DOMContentLoaded fires naturally
  const scriptEl = window.document.createElement('script');
  scriptEl.textContent = js;
  window.document.head.appendChild(scriptEl);
  await new Promise(r => setTimeout(r, 1500));
  const modal = window.document.getElementById('founderLoginModal');
  const visible = modal && !modal.classList.contains('hidden');
  console.log(url, '-> path:', window.location.pathname, '| modal visible:', visible);

  // --- Teardown: disconnect observers, clear timers, close/destroy DOM ---
  for (const obs of observers) { try { obs.disconnect(); } catch {} }
  for (const id of intervals) { try { window.clearInterval(id); } catch {} }
  for (const id of timeouts) { try { window.clearTimeout(id); } catch {} }
  try { window.close(); } catch {}
  try { dom.destroy(); } catch {}
}

(async () => {
  await test('http://localhost:8080/founder');
  await test('http://localhost:8080/?founder=1');
  await test('http://localhost:8080/');
})();
