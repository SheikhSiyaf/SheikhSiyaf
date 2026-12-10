/* After a new version goes live, a page that was already open (or a saved copy of the old front page) can ask for script or style files that
 * no longer exist. Instead of a blank page that only clearing the browser cache fixes, load the page again once, with a fresh address. */
(function () {
  var KEY = 'nb.healed';
  function heal() {
    try { if (sessionStorage.getItem(KEY)) return; sessionStorage.setItem(KEY, '1'); } catch (e) { return; }
    var q = location.search ? location.search + '&' : '?';
    location.replace(location.pathname + q + '_r=' + Date.now() + location.hash);
  }
  addEventListener('error', function (e) {
    var t = e.target;
    if (t && (t.tagName === 'SCRIPT' || t.tagName === 'LINK') && String(t.src || t.href || '').indexOf('/assets/') > -1) heal();
  }, true);
  addEventListener('vite:preloadError', heal);
  addEventListener('unhandledrejection', function (e) {
    var m = String((e.reason && e.reason.message) || e.reason || '');
    if (/dynamically imported module|Importing a module script failed|Loading chunk/i.test(m)) heal();
  });
})();
