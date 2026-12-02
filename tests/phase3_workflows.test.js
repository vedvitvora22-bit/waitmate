// WaitMate Phase 3 — Owner & Founder Workflow Tests
// Tests DOM tab navigation and key API workflows.
// Uses in-memory Firestore stub via api/_auth.
// No production resources accessed.

const { JSDOM } = require('jsdom');
const fs = require('fs');
const auth = require('../api/_auth');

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

async function loadDom() {
  const html = fs.readFileSync(HTML_PATH, 'utf8');
  const js = fs.readFileSync(JS_PATH, 'utf8');
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/',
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
  window.history.pushState = () => {};
  window.lucide = { createIcons() {} };
  const scriptEl = window.document.createElement('script');
  scriptEl.textContent = js;
  window.document.head.appendChild(scriptEl);
  await new Promise((r) => setTimeout(r, 1200));
  return { window, dom, intervals, timeouts, observers };
}

async function teardown({ window, dom, intervals, timeouts, observers }) {
  if (Array.isArray(observers)) {
    for (const obs of observers) { try { obs.disconnect(); } catch {} }
  }
  if (Array.isArray(intervals)) {
    for (const id of intervals) { try { window.clearInterval(id); } catch {} }
  }
  if (Array.isArray(timeouts)) {
    for (const id of timeouts) { try { window.clearTimeout(id); } catch {} }
  }
  try { window.close(); } catch {}
  try { dom.destroy(); } catch {}
}

const tests = [];

// ============ OWNER: Tab Navigation (DOM) ============
tests.push(check("Owner Overview tab shows correct title", async () => {
  const { window, dom } = await loadDom();
  try {
    // Switch to owner interface
    window.switchInterface('owner');
    await new Promise((r) => setTimeout(r, 100));
    const title = window.document.getElementById('ownerPageTitle');
    assert(title, 'owner page title exists');
    assert(title.textContent === 'Overview', `expected Overview, got "${title.textContent}"`);
  } finally { await teardown({ window, dom }); }
}));

tests.push(check("Owner can switch to Live Queue tab", async () => {
  const { window, dom } = await loadDom();
  try {
    window.switchInterface('owner');
    await new Promise((r) => setTimeout(r, 100));
    window.switchOwnerTab('livequeue');
    await new Promise((r) => setTimeout(r, 100));
    const section = window.document.getElementById('ownerSectionLiveQueue');
    assert(section && !section.classList.contains('hidden'), 'live queue section visible');
    const nav = window.document.getElementById('ownerNavLiveQueue');
    assert(nav && nav.getAttribute('aria-current') === 'page', 'live queue nav active');
  } finally { await teardown({ window, dom }); }
}));

tests.push(check("Owner can switch to Walk-in section", async () => {
  const { window, dom } = await loadDom();
  try {
    window.switchInterface('owner');
    await new Promise((r) => setTimeout(r, 100));
    window.switchOwnerTab('walkin');
    await new Promise((r) => setTimeout(r, 100));
    const section = window.document.getElementById('ownerSectionWalkin');
    assert(section && !section.classList.contains('hidden'), 'walk-in section visible');
  } finally { await teardown({ window, dom }); }
}));

tests.push(check("Owner can switch to Announcements section", async () => {
  const { window, dom } = await loadDom();
  try {
    window.switchInterface('owner');
    await new Promise((r) => setTimeout(r, 100));
    window.switchOwnerTab('announcements');
    await new Promise((r) => setTimeout(r, 100));
    const section = window.document.getElementById('ownerSectionAnnouncements');
    assert(section && !section.classList.contains('hidden'), 'announcements section visible');
  } finally { await teardown({ window, dom }); }
}));

tests.push(check("Owner can switch to Wait Time section", async () => {
  const { window, dom } = await loadDom();
  try {
    window.switchInterface('owner');
    await new Promise((r) => setTimeout(r, 100));
    window.switchOwnerTab('waittime');
    await new Promise((r) => setTimeout(r, 100));
    const section = window.document.getElementById('ownerSectionWaitTime');
    assert(section && !section.classList.contains('hidden'), 'wait time section visible');
  } finally { await teardown({ window, dom }); }
}));

tests.push(check("Owner can switch to QR section", async () => {
  const { window, dom } = await loadDom();
  try {
    window.switchInterface('owner');
    await new Promise((r) => setTimeout(r, 100));
    window.switchOwnerTab('qr');
    await new Promise((r) => setTimeout(r, 100));
    const section = window.document.getElementById('ownerSectionQR');
    assert(section && !section.classList.contains('hidden'), 'QR section visible');
  } finally { await teardown({ window, dom }); }
}));

tests.push(check("Owner can switch to Settings section", async () => {
  const { window, dom } = await loadDom();
  try {
    window.switchInterface('owner');
    await new Promise((r) => setTimeout(r, 100));
    window.switchOwnerTab('settings');
    await new Promise((r) => setTimeout(r, 100));
    const section = window.document.getElementById('ownerSectionSettings');
    assert(section && !section.classList.contains('hidden'), 'settings section visible');
  } finally { await teardown({ window, dom }); }
}));

tests.push(check("Owner can switch to Account section", async () => {
  const { window, dom } = await loadDom();
  try {
    window.switchInterface('owner');
    await new Promise((r) => setTimeout(r, 100));
    window.switchOwnerTab('account');
    await new Promise((r) => setTimeout(r, 100));
    const section = window.document.getElementById('ownerSectionAccount');
    assert(section && !section.classList.contains('hidden'), 'account section visible');
  } finally { await teardown({ window, dom }); }
}));

tests.push(check("Owner sidebar toggle works", async () => {
  const { window, dom } = await loadDom();
  try {
    window.switchInterface('owner');
    await new Promise((r) => setTimeout(r, 100));
    const sidebar = window.document.getElementById('ownerSidebar');
    assert(sidebar, 'owner sidebar exists');
    window.toggleOwnerSidebar();
    assert(sidebar.classList.contains('wm-owner-sidebar--open'), 'sidebar open after toggle');
    window.toggleOwnerSidebar();
    assert(!sidebar.classList.contains('wm-owner-sidebar--open'), 'sidebar closed after second toggle');
  } finally { await teardown({ window, dom }); }
}));

// ============ FOUNDER: Tab Navigation (DOM) ============
tests.push(check("Founder Overview tab shows correct title", async () => {
  const { window, dom } = await loadDom();
  try {
    window.switchInterface('founder');
    await new Promise((r) => setTimeout(r, 100));
    const title = window.document.getElementById('fndPageTitle');
    assert(title, 'founder page title exists');
    assert(title.textContent === 'Platform Overview', `expected Platform Overview, got "${title.textContent}"`);
  } finally { await teardown({ window, dom }); }
}));

tests.push(check("Founder can switch to Restaurants tab", async () => {
  const { window, dom } = await loadDom();
  try {
    window.switchInterface('founder');
    await new Promise((r) => setTimeout(r, 100));
    window.switchFounderTab('restaurants');
    await new Promise((r) => setTimeout(r, 100));
    const section = window.document.getElementById('fndSectionRestaurants');
    assert(section && !section.classList.contains('hidden'), 'restaurants section visible');
    const nav = window.document.getElementById('fndNavRestaurants');
    assert(nav && nav.getAttribute('aria-current') === 'page', 'restaurants nav active');
  } finally { await teardown({ window, dom }); }
}));

tests.push(check("Founder can switch to Queues tab", async () => {
  const { window, dom } = await loadDom();
  try {
    window.switchInterface('founder');
    await new Promise((r) => setTimeout(r, 100));
    window.switchFounderTab('queues');
    await new Promise((r) => setTimeout(r, 100));
    const section = window.document.getElementById('fndSectionQueues');
    assert(section && !section.classList.contains('hidden'), 'queues section visible');
  } finally { await teardown({ window, dom }); }
}));

tests.push(check("Founder can switch to Reviews tab", async () => {
  const { window, dom } = await loadDom();
  try {
    window.switchInterface('founder');
    await new Promise((r) => setTimeout(r, 100));
    window.switchFounderTab('reviews');
    await new Promise((r) => setTimeout(r, 100));
    const section = window.document.getElementById('fndSectionReviews');
    assert(section && !section.classList.contains('hidden'), 'reviews section visible');
  } finally { await teardown({ window, dom }); }
}));

tests.push(check("Founder can switch to Announcements tab", async () => {
  const { window, dom } = await loadDom();
  try {
    window.switchInterface('founder');
    await new Promise((r) => setTimeout(r, 100));
    window.switchFounderTab('announcements');
    await new Promise((r) => setTimeout(r, 100));
    const section = window.document.getElementById('fndSectionAnnouncements');
    assert(section && !section.classList.contains('hidden'), 'announcements section visible');
  } finally { await teardown({ window, dom }); }
}));

tests.push(check("Founder can switch to Export tab", async () => {
  const { window, dom } = await loadDom();
  try {
    window.switchInterface('founder');
    await new Promise((r) => setTimeout(r, 100));
    window.switchFounderTab('export');
    await new Promise((r) => setTimeout(r, 100));
    const section = window.document.getElementById('fndSectionExport');
    assert(section && !section.classList.contains('hidden'), 'export section visible');
  } finally { await teardown({ window, dom }); }
}));

tests.push(check("Founder can switch to Account tab", async () => {
  const { window, dom } = await loadDom();
  try {
    window.switchInterface('founder');
    await new Promise((r) => setTimeout(r, 100));
    window.switchFounderTab('account');
    await new Promise((r) => setTimeout(r, 100));
    const section = window.document.getElementById('fndSectionAccount');
    assert(section && !section.classList.contains('hidden'), 'account section visible');
  } finally { await teardown({ window, dom }); }
}));

tests.push(check("Founder sidebar toggle works", async () => {
  const { window, dom } = await loadDom();
  try {
    window.switchInterface('founder');
    await new Promise((r) => setTimeout(r, 100));
    const sidebar = window.document.getElementById('fndSidebar');
    assert(sidebar, 'founder sidebar exists');
    window.toggleFounderSidebar();
    assert(sidebar.classList.contains('wm-fnd-sidebar--open'), 'sidebar open after toggle');
    window.toggleFounderSidebar();
    assert(!sidebar.classList.contains('wm-fnd-sidebar--open'), 'sidebar closed after second toggle');
  } finally { await teardown({ window, dom }); }
}));
function hexToRgb(hex) {
  const c = hex.replace('#', '');
  return { r: parseInt(c.substr(0, 2), 16), g: parseInt(c.substr(2, 2), 16), b: parseInt(c.substr(4, 2), 16) };
}

async function run() {
  console.log('WaitMate Phase 3 — Owner & Founder Workflow Tests\n');
  console.log('Using JSDOM + in-memory Firestore stub. No production resources accessed.\n');
  for (const t of tests) { if (t) await t(); }
  console.log(`\n${passes} passed, ${failures} failed out of ${tests.length} checks`);
  process.exit(failures === 0 ? 0 : 1);
}
run().catch((err) => {
  console.error("SCRIPT ERROR:", err.message);
  process.exit(1);
});
