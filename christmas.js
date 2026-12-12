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
    const heading = random(0, Math.PI / 3);
    const axes = Array.from({ length: 3 }, (_, i) => {
      const angle = heading + i * Math.PI / 3;
      return [Math.cos(angle), Math.sin(angle)];
    });
    return { x: random(0, w), y: initial ? random(0, h) : -7,
      size: random(1.05, 4.65), axes, fall: random(24, 78), sway: random(12, 27),
      phase: random(0, Math.PI * 2), pace: random(.46, .74) };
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
  function line(x1, y1, x2, y2) {
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
  }
  function draw() {
    ctx.clearRect(0, 0, w, h);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    for (const { x, y, size, axes } of particles) {
      // Tiny flakes keep a readable asterisk; larger ones get forks on all six arms.
      for (const [ux, uy] of axes) {
        const dx = ux * size, dy = uy * size;
        line(x + dx, y + dy, x - dx, y - dy);
        if (size < 2.85) continue;
        for (const sign of [-1, 1]) {
          const fx = dx * sign, fy = dy * sign;
          const ox = x + fx * .54, oy = y + fy * .54;
          line(ox - fy * .25 + fx * .27, oy + fx * .25 + fy * .27, ox, oy);
          line(ox, oy, ox + fy * .25 + fx * .27, oy - fx * .25 + fy * .27);
        }
      }
    }
    ctx.lineWidth = 1.65;
    ctx.strokeStyle = 'rgba(63, 117, 165, .62)';
    ctx.stroke();
    ctx.lineWidth = .62;
    ctx.strokeStyle = 'rgba(249, 253, 255, .87)';
    ctx.stroke();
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
      if (p.y > h + 7) particles[i] = seed(false);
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
  window.addEventListener('pageshow', syncMotion);
  window.addEventListener('pagehide', stop);
  reduced.addEventListener?.('change',apply);
  window.addEventListener('storage', event => {
    if (event.key === key) { enabled = event.newValue !== 'off'; apply(); }
    else if (event.key === motionKey) { motion = event.newValue; apply(); }
  });
})();
