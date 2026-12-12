// Keep the gesture on the main content, outside Android/iOS edge gestures.
const controls = 'a, button, input, select, textarea, label, summary, iframe, video, audio, [contenteditable]:not([contenteditable="false"]), [role="button"], [role="slider"], [role="tab"], [data-no-section-swipe]';
const overlays = 'dialog[open], [aria-modal="true"]:not([hidden]), .period-menu';

function hasHorizontalScroller(target, surface) {
  for (let node = target; node && surface.contains(node); node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth + 2 && /^(auto|scroll|overlay)$/.test(getComputedStyle(node).overflowX)) return true;
    if (node === surface) break;
  }
  return false;
}

export function mountSectionSwipe(surface, { sections, currentSection, navigate, enabled }) {
  const phoneLayout = matchMedia('(max-width: 760px)');
  const passiveCapture = { capture: true, passive: true };
  const cancel = () => { gesture = null; };
  const canNavigate = () => phoneLayout.matches && enabled()
    && !(window.visualViewport?.scale > 1.05) && !document.querySelector(overlays)
    && (window.getSelection()?.isCollapsed ?? true);
  let gesture = null;

  document.addEventListener('touchstart', event => {
    cancel();
    const target = event.target;
    if (event.touches.length !== 1 || !(target instanceof Element) || !surface.contains(target)
      || target.closest(controls) || hasHorizontalScroller(target, surface) || !canNavigate()) return;
    const touch = event.touches[0];
    const width = document.documentElement.clientWidth;
    const edge = 28;
    if (touch.clientX < edge || touch.clientX > width - edge) return;
    const section = currentSection();
    if (!sections.includes(section)) return;
    gesture = {
      id: touch.identifier, x: touch.clientX, y: touch.clientY, scroll: window.scrollY,
      section, started: performance.now(), width,
    };
  }, passiveCapture);

  document.addEventListener('touchmove', event => {
    if (!gesture) return;
    const touch = event.touches[0];
    if (event.touches.length !== 1 || touch.identifier !== gesture.id) return cancel();
    const dx = Math.abs(touch.clientX - gesture.x), dy = Math.abs(touch.clientY - gesture.y);
    if ((dy > 12 && dy >= dx) || Math.abs(window.scrollY - gesture.scroll) > 5) cancel();
  }, passiveCapture);

  document.addEventListener('touchcancel', cancel, passiveCapture);
  window.addEventListener('hashchange', cancel);
  document.addEventListener('touchend', event => {
    const start = gesture;
    cancel();
    if (!start || event.touches.length || !canNavigate() || start.section !== currentSection()
      || performance.now() - start.started > 850 || Math.abs(window.scrollY - start.scroll) > 5
      || document.documentElement.clientWidth !== start.width) return;
    const touch = Array.from(event.changedTouches).find(item => item.identifier === start.id);
    if (!touch) return;
    const dx = touch.clientX - start.x, dy = Math.abs(touch.clientY - start.y);
    const distance = Math.min(92, Math.max(54, start.width * .18));
    if (Math.abs(dx) < distance || Math.abs(dx) < dy * 1.6) return;
    const next = sections[sections.indexOf(start.section) + (dx < 0 ? 1 : -1)];
    if (!next) return;
    if (event.cancelable) event.preventDefault();
    navigate(next);
  }, { capture: true, passive: false });
}
