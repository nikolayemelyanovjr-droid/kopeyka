'use strict';
(() => {
  const button = document.querySelector('#christmas-toggle');
  if (!button) return;
  const key = 'kopeyka.christmas.decorations.v1';
  const root = document.documentElement;
  let enabled = true;
  try { enabled = localStorage.getItem(key) !== 'off'; } catch { /* The preference can be changed for this session. */ }
  function apply() {
    root.classList.toggle('christmas-off', !enabled);
    button.setAttribute('aria-pressed', String(enabled));
    button.querySelector('small').textContent = enabled ? 'вкл.' : 'выкл.';
  }
  function syncMotion() { root.classList.toggle('christmas-paused', document.hidden); }
  apply();
  syncMotion();
  button.hidden = false;
  button.addEventListener('click', () => {
    enabled = !enabled;
    apply();
    try { localStorage.setItem(key, enabled ? 'on' : 'off'); } catch { /* Temporary preference. */ }
  });
  document.addEventListener('visibilitychange', syncMotion);
  window.addEventListener('storage', event => { if (event.key === key) { enabled = event.newValue !== 'off'; apply(); } });
})();
