'use strict';
(() => {
  const button = document.querySelector('#christmas-toggle');
  const motionButton = document.querySelector('#christmas-motion');
  if (!button || !motionButton) return;
  const key = 'kopeyka.christmas.decorations.v1';
  const motionKey = 'kopeyka.christmas.motion.v1';
  const root = document.documentElement;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  let enabled = true, motion = null;
  try { enabled = localStorage.getItem(key) !== 'off'; motion = localStorage.getItem(motionKey); }
  catch { /* Preferences can still be changed for this session. */ }
  const moving = () => motion === 'on' || (motion !== 'off' && !reduced.matches);
  function paint(button,on) {
    button.setAttribute('aria-pressed',String(on));
    button.querySelector('small').textContent = on ? 'вкл.' : 'выкл.';
  }
  function apply() {
    root.classList.toggle('christmas-off', !enabled);
    root.classList.toggle('christmas-force-motion', motion === 'on');
    root.classList.toggle('christmas-still', !moving());
    paint(button,enabled);paint(motionButton,moving());
    motionButton.hidden = !enabled;
  }
  function save(key,value) { try { localStorage.setItem(key,value); } catch { /* Temporary preference. */ } }
  function syncMotion() { root.classList.toggle('christmas-paused', document.hidden); }
  apply();syncMotion();button.hidden = false;
  button.addEventListener('click', () => { enabled = !enabled; apply(); save(key,enabled ? 'on' : 'off'); });
  motionButton.addEventListener('click', () => { motion = moving() ? 'off' : 'on'; apply(); save(motionKey,motion); });
  document.addEventListener('visibilitychange', syncMotion);
  reduced.addEventListener?.('change',apply);
  window.addEventListener('storage', event => {
    if (event.key === key) { enabled = event.newValue !== 'off'; apply(); }
    else if (event.key === motionKey) { motion = event.newValue; apply(); }
  });
})();
