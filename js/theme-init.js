// Zero-flash theme restore: apply saved app theme before body paint.
// External (parser-blocking, no defer) so it runs immediately during head
// parsing — before any body content paints. Keeps CSP free of 'unsafe-inline'.
(function(){
  try {
    if (localStorage.getItem('wm_landing_theme') === 'light') {
      document.documentElement.setAttribute('data-theme', 'light');
    }
  } catch (e) {}
})();
