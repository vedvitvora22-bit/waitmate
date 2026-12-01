// Zero-flash theme restore: apply saved app theme before body paint.
// External (parser-blocking, no defer) so it runs immediately during head
// parsing — before any body content paints. Keeps CSP free of 'unsafe-inline'.
//
// Contract (preserved):
//   - Default (no data-theme) = dark theme.
//   - data-theme="light" on <html> = light theme.
//   - wm_landing_theme ('light' / 'dark') persisted in localStorage.
//   - When no explicit preference exists, the operating-system colour-scheme is
//     honoured (light => data-theme="light"; otherwise dark default).
(function(){
  try {
    var html = document.documentElement;
    var saved = localStorage.getItem('wm_landing_theme');

    if (saved === 'light') {
      html.setAttribute('data-theme', 'light');
    } else if (saved === 'dark') {
      html.removeAttribute('data-theme');
    } else if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) {
      html.setAttribute('data-theme', 'light');
    }
    // No saved preference and no system light preference -> dark default
    // (attribute absent). Nothing to do.
  } catch (e) {}
})();
