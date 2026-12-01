// WaitMate boot script — external so it is allowed by CSP
// (script-src 'self'; no 'unsafe-inline'). Runs after app.js/qrcode.js and
// dismisses the logo splash after 500ms, then opens the landing page or
// resolves a deep link (founder / ticket / venue).
(function () {
  var params = new URLSearchParams(window.location.search);
  var hash = (window.location.hash || '').toLowerCase();
  var path = (window.location.pathname || '/').toLowerCase();
  var isFounderLink = params.get('founder') === '1' || path === '/founder' || path.endsWith('/founder') || hash === '#founder';
  var ticketId = params.get('ticket') || params.get('passId');
  var venueId = params.get('venue');
  var hasDeepLink = Boolean(isFounderLink || ticketId || venueId);

  function hideSplash() {
    var splash = document.getElementById('splashScreen');
    if (splash) {
      splash.style.setProperty('display', 'none', 'important');
      splash.setAttribute('aria-hidden', 'true');
    }
  }

  function enterCustomerView() {
    if (typeof window.switchInterface === 'function') {
      window.switchInterface('customer');
    } else if (typeof window.renderRestaurantsGrid === 'function') {
      window.renderRestaurantsGrid();
    }
  }

  function handleDeepLink() {
    enterCustomerView();
    if (isFounderLink && typeof window.triggerFounderAccess === 'function') {
      window.triggerFounderAccess();
    } else if (ticketId && typeof window.openFriendPassTracker === 'function') {
      window.openFriendPassTracker(ticketId);
    } else if (venueId && typeof window.openJoinModal === 'function') {
      window.openJoinModal(venueId, 'walk_in');
    }
  }

  window.WaitMateBoot = {
    hasDeepLink: hasDeepLink,
    hideSplash: hideSplash,
    enterCustomerView: enterCustomerView
  };

  // Logo splash holds for 500ms (fast brand load), then visitors land directly
  // on the Rich SaaS Landing Page (View 1) — no blocking onboarding modal.
  // A #live-queue hash opens the dedicated Live Queue page instead, so direct
  // URL navigation and refresh land on the right view.
  setTimeout(function () {
    hideSplash();
    if (hasDeepLink) {
      handleDeepLink();
    } else if (typeof window.switchView === 'function') {
      const hash = (window.location.hash || '').toLowerCase();
      if (hash === '#live-queue' || hash === '#livequeue') {
        window.switchView('queue');
      } else if (hash === '#explore') {
        window.switchView('customer');
      } else if (hash === '#mypass') {
        window.switchView('mypass');
      } else {
        window.switchView('landing');
      }
    } else {
      enterCustomerView();
    }
  }, 500);

  // Lightweight scroll-reveal (IntersectionObserver): fade-up cards with a
  // subtle emerald border glow on hover across the stats strip, feature grid,
  // and 5-step timeline. Respects prefers-reduced-motion.
  function initScrollReveal() {
    var els = document.querySelectorAll('.reveal');
    if (!window.IntersectionObserver || !els.length) {
      els.forEach(function (el) { el.classList.add('revealed'); });
      return;
    }
    var observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) {
          entry.target.classList.add('revealed');
          observer.unobserve(entry.target);
        }
      });
    }, { threshold: 0.08, rootMargin: '0px 0px -7% 0px' });
    els.forEach(function (el) { observer.observe(el); });
  }
  initScrollReveal();
})();
