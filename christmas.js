'use strict';
(() => {
  const button = document.querySelector('#christmas-toggle');
  const motionButton = document.querySelector('#christmas-motion');
  const canvas = document.querySelector('.christmas-snow');
  if (!button || !motionButton || !canvas) return;

  const key = 'kopeyka.christmas.decorations.v1';
  const motionKey = 'kopeyka.christmas.motion.v1';
  const root = document.documentElement;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const ctx = canvas.getContext('2d');
  let enabled = true, motion = null, frame = 0, last = null, w = 0, h = 0;
  let particles = [];
  try { enabled = localStorage.getItem(key) !== 'off'; motion = localStorage.getItem(motionKey); }
  catch { /* Preferences can still be changed for this session. */ }

  const moving = () => motion === 'on' || (motion !== 'off' && !reduced.matches);
  const random = (lo, hi) => lo + Math.random() * (hi - lo);
  const canDraw = () => !!ctx && enabled && !document.hidden;
  function seed(initial) {
    return { x: random(0, w), y: initial ? random(0, h) : -6, size: random(1.3, 4),
      fall: random(24, 78), sway: random(12, 27), phase: random(0, Math.PI * 2), pace: random(.46, .74) };
  }
  function resize() {
    if (!ctx || !enabled) return;
    const rect = canvas.getBoundingClientRect();
    const nextW = Math.round(rect.width), nextH = Math.round(rect.height);
    if (!nextW || !nextH) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const pixelsW = Math.round(nextW * ratio), pixelsH = Math.round(nextH * ratio);
    if (canvas.width !== pixelsW || canvas.height !== pixelsH) {
      canvas.width = pixelsW; canvas.height = pixelsH;
    }
    ctx.setTransform(pixelsW / nextW, 0, 0, pixelsH / nextH, 0, 0);
    if (nextW === w && nextH === h && particles.length) return;
    for (const p of particles) {
      p.x = p.x * nextW / w;
      p.y = p.y * nextH / h;
    }
    w = nextW; h = nextH;
    const count = w < 700 ? 60 : 110;
    if (particles.length > count) particles.length = count;
    while (particles.length < count) particles.push(seed(true));
  }
  function layer(fill, edge) {
    ctx.fillStyle = fill;
    ctx.beginPath();
    for (const p of particles) {
      ctx.moveTo(p.x + p.size + edge, p.y);
      ctx.arc(p.x, p.y, p.size + edge, 0, Math.PI * 2);
    }
    ctx.fill();
  }
  function draw() {
    ctx.clearRect(0, 0, w, h);
    // White flecks stay visible on a light background thanks to the icy blue rim.
    layer('rgba(67, 117, 164, .40)', 1.05);
    layer('#fff', 0);
  }
  function stop() {
    cancelAnimationFrame(frame); frame = 0; last = null;
  }
  function step(now) {
    frame = 0;
    if (!canDraw() || !moving()) return;
    const dt = last === null ? 0 : Math.min((now - last) / 1000, .05);
    last = now;
    for (let i = 0; i < particles.length; i++) {
      const p = particles[i];
      p.y += p.fall * dt;
      p.phase += p.pace * dt;
      p.x += Math.sin(p.phase) * p.sway * dt;
      if (p.y > h + 6) particles[i] = seed(false);
      else if (p.x < -12) p.x = w + 10;
      else if (p.x > w + 12) p.x = -10;
    }
    draw(); frame = requestAnimationFrame(step);
  }
  function syncMotion() {
    stop();
    if (!canDraw()) return;
    resize();
    draw();
    if (moving()) frame = requestAnimationFrame(step);
  }
  function paint(button,on) {
    button.setAttribute('aria-pressed',String(on));
    button.querySelector('small').textContent = on ? 'вкл.' : 'выкл.';
  }
  function apply() {
    root.classList.toggle('christmas-off', !enabled);
    root.classList.toggle('christmas-still', !moving());
    paint(button,enabled); paint(motionButton,moving());
    motionButton.hidden = !enabled || !ctx;
    syncMotion();
  }
  function save(key,value) { try { localStorage.setItem(key,value); } catch { /* Temporary preference. */ } }

  apply(); button.hidden = false;
  button.addEventListener('click', () => { enabled = !enabled; apply(); save(key,enabled ? 'on' : 'off'); });
  motionButton.addEventListener('click', () => { motion = moving() ? 'off' : 'on'; apply(); save(motionKey,motion); });
  document.addEventListener('visibilitychange', syncMotion);
  window.addEventListener('resize', syncMotion);
  reduced.addEventListener?.('change',apply);
  window.addEventListener('storage', event => {
    if (event.key === key) { enabled = event.newValue !== 'off'; apply(); }
    else if (event.key === motionKey) { motion = event.newValue; apply(); }
  });
})();
