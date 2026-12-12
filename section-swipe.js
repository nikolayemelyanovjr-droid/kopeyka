// Do not claim OS back gestures, text entry, or embedded controls with their own gestures.
const controls = 'input, select, textarea, label, iframe, video, audio, [contenteditable]:not([contenteditable="false"]), [role="slider"], [data-no-section-swipe]';
const overlays = 'dialog[open], [aria-modal="true"]:not([hidden]), .period-menu';
const capture = { capture: true, passive: true };

function hasHorizontalScroller(target, surface) {
  for (let node = target; node && surface.contains(node); node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth + 2 && /^(auto|scroll|overlay)$/.test(getComputedStyle(node).overflowX)) return true;
    if (node === surface) break;
  }
  return false;
}

export function mountSectionSwipe(surface, { sections, currentSection, navigate, enabled }) {
  const compact = matchMedia('(max-width: 760px), (max-width: 1000px) and (hover: none) and (pointer: coarse)');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const content = surface.querySelector('.workspace-inner');
  const canNavigate = () => compact.matches && enabled() && !document.hidden
    && !(window.visualViewport?.scale > 1.05) && !document.querySelector(overlays)
    && (getSelection()?.isCollapsed ?? true);
  let gesture = null, frame = 0, offset = 0, animation = null, pending = null;

  const transform = x => 'translate3d(' + x + 'px,0,0)';
  function resetVisual() {
    cancelAnimationFrame(frame);
    frame = 0;
    offset = 0;
    animation?.cancel();
    animation = null;
    content.style.removeProperty('transform');
  }
  function moveContent(x) {
    offset = x;
    if (!frame && !reduced.matches) {
      frame = requestAnimationFrame(() => { frame = 0; content.style.transform = transform(offset); });
    }
  }
  function slide(from, to, duration, then, fade = false) {
    resetVisual();
    if (reduced.matches || !content.animate) { then?.(); return; }
    const a = content.animate(
      [{ transform: transform(from), opacity: fade && from !== 0 ? .55 : 1 },
        { transform: transform(to), opacity: to !== 0 ? .55 : 1 }],
      { duration, easing: 'cubic-bezier(.22,.75,.22,1)', fill: 'both' },
    );
    animation = a;
    a.onfinish = () => {
      if (animation !== a) return;
      if (then) then();
      else resetVisual();
    };
  }
  function cancelGesture(animate = false) {
    const dragged = gesture?.horizontal;
    gesture = null;
    if (!dragged) return;
    if (animate && offset) slide(offset, 0, 155);
    else resetVisual();
  }
  const neighbor = (section, dx) => sections[sections.indexOf(section) + (dx < 0 ? 1 : -1)];

  document.addEventListener('touchstart', event => {
    cancelGesture();
    const target = event.target;
    if (pending || event.touches.length !== 1 || !(target instanceof Element) || !surface.contains(target)
      || target.closest(controls) || hasHorizontalScroller(target, surface) || !canNavigate()) return;
    const touch = event.touches[0], width = document.documentElement.clientWidth;
    // Leave a narrow strip at either physical edge for system navigation.
    if (touch.clientX < 24 || touch.clientX > width - 24) return;
    const section = currentSection();
    if (!sections.includes(section)) return;
    resetVisual();
    gesture = { id: touch.identifier, x: touch.clientX, y: touch.clientY, scroll: scrollY,
      section, started: performance.now(), width, horizontal: false };
  }, capture);

  surface.addEventListener('touchmove', event => {
    if (!gesture) return;
    const touch = event.touches[0];
    if (event.touches.length !== 1 || touch.identifier !== gesture.id
      || Math.abs(scrollY - gesture.scroll) > 5) { cancelGesture(); return; }
    const dx = touch.clientX - gesture.x, dy = Math.abs(touch.clientY - gesture.y);
    if (!gesture.horizontal) {
      if (dy > 8 && dy >= Math.abs(dx)) { cancelGesture(); return; }
      if (Math.abs(dx) < 10 || Math.abs(dx) < dy * 1.25) return;
      gesture.horizontal = true;
    }
    // Only claim the horizontal gesture after its direction is clear.
    if (event.cancelable) event.preventDefault();
    const hasNext = neighbor(gesture.section, dx);
    moveContent(Math.sign(dx) * Math.min(hasNext ? 154 : 28, Math.abs(dx) * (hasNext ? .78 : .18)));
  }, { capture: true, passive: false });

  document.addEventListener('touchcancel', () => cancelGesture(), capture);
  document.addEventListener('touchend', event => {
    const start = gesture;
    if (!start) return;
    if (event.touches.length || !canNavigate() || start.section !== currentSection()
      || Math.abs(scrollY - start.scroll) > 5 || document.documentElement.clientWidth !== start.width) {
      cancelGesture(); return;
    }
    const touch = Array.from(event.changedTouches).find(item => item.identifier === start.id);
    if (!touch) { cancelGesture(); return; }
    const dx = touch.clientX - start.x, dy = Math.abs(touch.clientY - start.y);
    const distance = Math.min(84, Math.max(50, start.width * .15));
    const quick = performance.now() - start.started < 220 && Math.abs(dx) >= 34;
    const next = neighbor(start.section, dx);
    if ((!quick && Math.abs(dx) < distance) || Math.abs(dx) < dy * 1.4 || !next) {
      if (start.horizontal && event.cancelable) event.preventDefault();
      cancelGesture(true); return;
    }
    if (event.cancelable) event.preventDefault();
    gesture = null;
    const side = Math.sign(dx);
    if (reduced.matches || !content.animate) { resetVisual(); navigate(next); return; }
    const travel = Math.max(120, Math.min(210, start.width * .48));
    pending = { next, side, travel };
    slide(offset, side * travel, 115, () => {
      if (!pending || !canNavigate() || currentSection() !== start.section) {
        pending = null;
        resetVisual();
        return;
      }
      navigate(next);
    });
  }, { capture: true, passive: false });

  // App routing renders the destination first; only its content slides in.
  window.addEventListener('hashchange', () => {
    gesture = null;
    const transition = pending;
    pending = null;
    if (transition?.next === currentSection() && canNavigate()) {
      slide(-transition.side * transition.travel, 0, 185, null, true);
    } else resetVisual();
  });
  const reset = () => { gesture = null; pending = null; resetVisual(); };
  window.addEventListener('pagehide', reset);
  document.addEventListener('visibilitychange', () => { if (document.hidden) reset(); });
  compact.addEventListener?.('change', reset);
  reduced.addEventListener?.('change', reset);
}
