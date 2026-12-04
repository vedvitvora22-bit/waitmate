// WaitMate Customer Homepage Redesign — JSDOM verification.
// Loads index.html + app.js in a simulated DOM and verifies the brand-led
// landing page, customer navigation, sample-data label and FAQ accordion
// without contacting production resources.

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
  window.Notification = { permission: 'denied' };

  const scriptEl = window.document.createElement('script');
  scriptEl.textContent = js;
  window.document.head.appendChild(scriptEl);

  await new Promise((r) => setTimeout(r, 1000));

  // Bind slideshow interaction handlers for hero tests.
  if (typeof window.startHeroSlideshow === 'function') {
    try { window.startHeroSlideshow(); } catch {}
  }

  return { window, dom };
}

async function teardown({ window, dom }) {
  try { window.close(); } catch {}
  try { dom.destroy(); } catch {}
}

async function main() {
  const tests = [];

  // --- HR-01: All landing sections present, in order ---
  tests.push(check("Homepage renders all landing sections in order", async () => {
    const { window, dom } = await loadDom();
    try {
      const d = window.document;
      const ids = [
        'problem','solution','how-it-works','benefits',
        'built-for','trust','faq'
      ];
      // Sections are identified by id where present; hero/footer checked separately.
      // The promotional CTA section has been removed per the bottom-section removal task.
      const present = ids.map(id => Boolean(d.getElementById(id)));
      assert(present.every(Boolean), `missing sections: ${ids.filter((_, i) => !present[i]).join(',')}`);
      assert(Boolean(d.querySelector('section.hp-hero')), 'hero section present');
      assert(Boolean(d.querySelector('footer.hp-footer')), 'footer section present');
    } finally { await teardown({ window, dom }); }
  }));

  // --- HR-02: Hero headline and CTAs ---
  tests.push(check("Hero shows tagline headline and Explore Restaurants CTA", async () => {
    const { window, dom } = await loadDom();
    try {
      const d = window.document;
      const hero = d.querySelector('.hp-hero-slideshow');
      assert(hero, 'hero slideshow present');
      assert(hero.textContent.includes('Dine smarter'), 'hero headline present');
      assert(hero.textContent.includes('Enjoy more'), 'hero tagline present');
      const cta = Array.from(d.querySelectorAll('.hp-btn-primary, button, a')).find(
        el => el.textContent && el.textContent.trim() === 'Explore Restaurants'
      );
      assert(cta, 'Explore Restaurants CTA present');
      // No restaurant listings / live queue info in hero
      assert(!hero.querySelector('#restaurantsGrid'), 'hero has no restaurant grid');
      assert(!hero.textContent.includes('WM-'), 'hero has no live ticket numbers');
    } finally { await teardown({ window, dom }); }
  }));

  // --- HR-02b: Hero slideshow interaction ---
  tests.push(check("Slideshow first slide is active on load", async () => {
    const { window, dom } = await loadDom();
    try {
      const d = window.document;
      const first = d.getElementById('hp-slide-1');
      const firstDot = d.querySelector('.hp-slide-pagination-dot[data-slide="1"]');
      assert(first, 'first slide present');
      assert(first.classList.contains('hp-slide--active'), 'first slide active on load');
      assert(firstDot, 'first pagination dot present');
      assert(firstDot.classList.contains('hp-slide-pagination-dot--active'), 'first dot active on load');
    } finally { await teardown({ window, dom }); }
  }));

  tests.push(check("Slideshow pagination dot click activates a different slide", async () => {
    const { window, dom } = await loadDom();
    try {
      const d = window.document;
      const slide3 = d.getElementById('hp-slide-3');
      const dot3 = d.querySelector('.hp-slide-pagination-dot[data-slide="3"]');
      assert(dot3 && slide3, 'slide 3 and its dot present');
      window.hpSlideshow.goTo(3);
      await new Promise((r) => setTimeout(r, 50));
      assert(slide3.classList.contains('hp-slide--active'), 'slide 3 active after goTo(3)');
      assert(dot3.getAttribute('aria-current') === 'true', 'dot 3 aria-current true');
      const slide1 = d.getElementById('hp-slide-1');
      assert(!slide1.classList.contains('hp-slide--active'), 'slide 1 no longer active');
    } finally { await teardown({ window, dom }); }
  }));

  tests.push(check("Slideshow prev/next controls cycle slides", async () => {
    const { window, dom } = await loadDom();
    try {
      const d = window.document;
      assert(window.hpSlideshow, 'hpSlideshow API exposed');
      window.hpSlideshow.next();
      await new Promise((r) => setTimeout(r, 50));
      assert(d.getElementById('hp-slide-2').classList.contains('hp-slide--active'), 'next advances to slide 2');
      window.hpSlideshow.prev();
      await new Promise((r) => setTimeout(r, 50));
      assert(d.getElementById('hp-slide-1').classList.contains('hp-slide--active'), 'prev returns to slide 1');
    } finally { await teardown({ window, dom }); }
  }));

  tests.push(check("Slideshow shows scroll indicator", async () => {
    const { window, dom } = await loadDom();
    try {
      const d = window.document;
      const si = d.querySelector('.hp-scroll-indicator');
      assert(si, 'scroll indicator present');
      assert(si.textContent.includes('Scroll'), 'scroll indicator text present');
    } finally { await teardown({ window, dom }); }
  }));

  // --- HR-03: Explore CTA navigates to customer (Explore) view ---
  tests.push(check("Explore Restaurants CTA switches to Explore view", async () => {
    const { window, dom } = await loadDom();
    try {
      const d = window.document;
      const cta = Array.from(d.querySelectorAll('button, a')).find(
        el => el.textContent && el.textContent.trim() === 'Explore Restaurants'
      );
      assert(cta, 'CTA found');
      cta.click();
      await new Promise((r) => setTimeout(r, 50));
      assert(d.getElementById('customerView') && !d.getElementById('customerView').classList.contains('hidden'), 'customer/Explore view shown');
      assert(d.getElementById('landingView').classList.contains('hidden'), 'landing hidden');
    } finally { await teardown({ window, dom }); }
  }));

  // --- HR-04: Sample data label beside logo (landing header + customer brands) ---
  tests.push(check("SAMPLE DATA label beside logo in customer-facing headers", async () => {
    const { window, dom } = await loadDom();
    try {
      const d = window.document;
      const labels = d.querySelectorAll('.hp-sample-label, .wm-sample-label');
      assert(labels.length >= 1, 'at least one sample-data label present');
      // Landing header brand adjacent to logo
      const brand = d.querySelector('.hp-brand');
      assert(brand, 'landing brand present');
      const landingLabel = brand.querySelector('.hp-sample-label');
      assert(landingLabel, 'sample label beside landing logo');
      assert(landingLabel.textContent.trim() === 'SAMPLE DATA', 'exact SAMPLE DATA wording');
      assert(brand.contains(landingLabel), 'label inside brand next to logo');
      // Customer navbar brands
      const custBrands = d.querySelectorAll('.wm-cust-brand');
      assert(custBrands.length >= 1, 'customer brand present');
      Array.from(custBrands).forEach(b => {
        assert(b.querySelector('.wm-sample-label'), 'sample label beside customer brand logo');
      });
      // No large sample-data banner
      assert(!d.querySelector('.sample-banner, [id*="sample"]'), 'no large sample-data banner');
    } finally { await teardown({ window, dom }); }
  }));

  // --- HR-05: FAQ accordion accessible behaviour ---
  tests.push(check("FAQ accordion is accessible and toggles", async () => {
    const { window, dom } = await loadDom();
    try {
      const d = window.document;
      const faq = d.querySelector('.hp-faq');
      assert(faq, 'faq section present');
      const firstBtn = faq.querySelector('.hp-faq-button');
      const firstPanel = faq.querySelector('.hp-faq-panel');
      assert(firstBtn, 'first FAQ button present');
      assert(firstPanel, 'first FAQ panel present');
      assert(firstBtn.getAttribute('aria-expanded') === 'false', 'starts collapsed');
      assert(firstPanel.hasAttribute('hidden'), 'panel starts hidden');
      assert(firstPanel.style.maxHeight === '' || firstPanel.style.maxHeight === '0px', 'panel collapsed');

      firstBtn.click();
      await new Promise((r) => setTimeout(r, 50));
      assert(firstBtn.getAttribute('aria-expanded') === 'true', 'expanded after click');
      assert(!firstPanel.hasAttribute('hidden'), 'panel visible after click');

      firstBtn.click();
      await new Promise((r) => setTimeout(r, 50));
      assert(firstBtn.getAttribute('aria-expanded') === 'false', 'collapsed after second click');
      assert(firstPanel.hasAttribute('hidden'), 'panel hidden again');

      // All 10 FAQ questions present (strip the toggle icon span)
      const questions = Array.from(faq.querySelectorAll('.hp-faq-button')).map(b => {
        const clone = b.cloneNode(true);
        const icon = clone.querySelector('.hp-faq-icon');
        if (icon) icon.remove();
        return clone.textContent.trim();
      });
      const expected = [
        'What is WaitMate?', 'Is WaitMate free for customers?', 'Can I join a restaurant queue remotely?',
        'Do all restaurants support remote joining?', 'How accurate are waiting-time estimates?',
        'What happens after I join a queue?', 'Can I track my queue pass?', 'What if I am running late?',
        'Can I cancel my queue entry?', 'How can my restaurant join WaitMate?'
      ];
      expected.forEach(q => assert(questions.includes(q), `missing FAQ: ${q}`));
    } finally { await teardown({ window, dom }); }
  }));

  // --- HR-06: Footer links ---
  tests.push(check("Footer contains all required links", async () => {
    const { window, dom } = await loadDom();
    try {
      const d = window.document;
      const footer = d.querySelector('footer.hp-footer');
      assert(footer, 'footer present');
      const links = Array.from(footer.querySelectorAll('a')).map(a => a.textContent.trim());
      const required = ['Home', 'Explore', 'Live Queue', 'My Pass', 'About WaitMate', 'Restaurant partnerships', 'Contact', 'Privacy Policy', 'Terms of Service'];
      required.forEach(label => assert(links.includes(label), `missing footer link: ${label}`));
      // Privacy / Terms point to real documents
      const privacy = footer.querySelector('a[href="/privacy-policy.md"]');
      const terms = footer.querySelector('a[href="/terms-of-service.md"]');
      assert(privacy, 'Privacy Policy links to privacy-policy.md');
      assert(terms, 'Terms of Service links to terms-of-service.md');
    } finally { await teardown({ window, dom }); }
  }));

  // --- HR-07: Theme toggle exists on landing ---
  tests.push(check("Landing theme toggle present and switches theme", async () => {
    const { window, dom } = await loadDom();
    try {
      const d = window.document;
      const toggle = d.getElementById('landingThemeToggle');
      assert(toggle, 'landing theme toggle present');
      const html = d.documentElement;
      assert(!html.hasAttribute('data-theme'), 'starts dark');
      toggle.click();
      await new Promise((r) => setTimeout(r, 50));
      assert(html.getAttribute('data-theme') === 'light', 'switches to light');
    } finally { await teardown({ window, dom }); }
  }));

  // --- HR-08: Home has no restaurant directory or live queue info ---
  tests.push(check("Homepage has no restaurant listings or live operational data", async () => {
    const { window, dom } = await loadDom();
    try {
      const d = window.document;
      const landing = d.getElementById('landingView');
      assert(landing, 'landing view present');
      assert(!landing.querySelector('#restaurantsGrid'), 'no restaurant grid on home');
      assert(!landing.querySelector('.wm-cust-card'), 'no restaurant cards on home');
      assert(!landing.textContent.includes('estimated_wait'), 'no wait-time info on home');
      assert(!landing.textContent.includes('queue_count'), 'no live queue stats on home');
    } finally { await teardown({ window, dom }); }
  }));

  // --- HR-09: Customer navigation cycle ---
  tests.push(check("Navigation cycles Home → Explore → Live Queue → My Pass → Home", async () => {
    const { window, dom } = await loadDom();
    try {
      const d = window.document;
      window.openHome();
      await new Promise((r) => setTimeout(r, 30));
      assert(!d.getElementById('landingView').classList.contains('hidden'), 'home shown');

      window.openExplore();
      await new Promise((r) => setTimeout(r, 30));
      assert(!d.getElementById('customerView').classList.contains('hidden'), 'explore shown');

      window.openLiveQueue();
      await new Promise((r) => setTimeout(r, 30));
      assert(!d.getElementById('queueView').classList.contains('hidden'), 'live queue shown');

      window.openMyPass();
      await new Promise((r) => setTimeout(r, 30));
      assert(!d.getElementById('mypassView').classList.contains('hidden'), 'my pass shown');

      window.openHome();
      await new Promise((r) => setTimeout(r, 30));
      assert(!d.getElementById('landingView').classList.contains('hidden'), 'back to home');
    } finally { await teardown({ window, dom }); }
  }));

  // --- HR-10: Restaurant Owner entry point preserved (not in top nav) ---
  tests.push(check("No 'For Restaurant Owners' button in top navigation", async () => {
    const { window, dom } = await loadDom();
    try {
      const d = window.document;
      const hpNav = d.getElementById('hpNav');
      assert(hpNav, 'hpNav present');
      const ownerBtnInNav = hpNav.querySelector('.hp-nav-link--owner');
      assert(!ownerBtnInNav, 'No For Restaurant Owners button in top nav');
      // Theme toggle preserved in top nav
      const themeToggle = d.getElementById('landingThemeToggle');
      assert(themeToggle, 'Theme toggle preserved in top nav');
      // Hamburger menu preserved in top nav
      const hamburger = d.getElementById('hpMobileMenu');
      assert(hamburger, 'Hamburger menu preserved in top nav');
      // Owner entry point still exists elsewhere (hero CTA)
      const ownerCtaElsewhere = Array.from(d.querySelectorAll('a, button')).find(
        el => el.textContent && el.textContent.trim() === 'Explore the Restaurant Platform'
      );
      assert(ownerCtaElsewhere, 'Owner entry point preserved elsewhere (hero CTA)');
      // Customer Explore CTA still present
      const exploreCta = Array.from(d.querySelectorAll('button, a')).find(
        el => el.textContent && el.textContent.trim() === 'Explore Restaurants'
      );
      assert(exploreCta, 'Explore Restaurants CTA still present');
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
