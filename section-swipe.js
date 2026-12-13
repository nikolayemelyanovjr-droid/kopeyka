// The browser owns vertical scrolling, zooming and input gestures. Only lock onto
// a horizontal drag after it clears the tap threshold.
// Android often retargets touches in the gap between fields to a nearby label.
// Leave taps on labels alone, but let a horizontal drag start there.
const controls = 'input, select, textarea, iframe, video, audio, [contenteditable]:not([contenteditable="false"]), [role="slider"], [data-no-section-swipe]';
const overlays = 'dialog[open], [aria-modal="true"]:not([hidden]), .period-menu';

function hasHorizontalScroller(target, surface) {
  for (let node = target; node && node !== surface; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth + 2 && /^(auto|scroll|overlay)$/.test(getComputedStyle(node).overflowX)) return true;
  }
  return false;
}

export function mountSectionSwipe(surface, { sections, currentSection, navigate, enabled, renderPreview }) {
  const compact = matchMedia('(max-width: 760px), (max-width: 1000px) and (hover: none) and (pointer: coarse)');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const content = surface.querySelector('.workspace-inner');
  const canNavigate = () => compact.matches && enabled() && !document.hidden
    && !(window.visualViewport?.scale > 1.05) && !document.querySelector(overlays)
    && (getSelection()?.isCollapsed ?? true);
  let drag = null;
  let settling = null;
  let preview = null;

  function clearPreview() {
    if (!preview) return;
    // Unmount the panel inside its host so scoped subscriptions are released.
    preview.querySelector('.app-main')?.replaceChildren();
    preview.remove();
    preview = null;
  }

  function reset() {
    if (settling) {
      for (const animation of settling.animations) animation.cancel();
      settling = null;
    }
    const pointer = drag?.id;
    drag = null;
    if (pointer != null && surface.hasPointerCapture(pointer)) surface.releasePointerCapture(pointer);
    surface.classList.remove('is-swiping');
    content.style.removeProperty('transform');
    content.style.removeProperty('opacity');
    clearPreview();
  }

  function drawNeighbor(start, next) {
    clearPreview();
    if (!next || reduced.matches) return;
    preview = document.createElement('div');
    preview.className = 'workspace-inner swipe-preview';
    preview.setAttribute('inert', '');
    preview.setAttribute('aria-hidden', 'true');
    // The destination opens at its top even when the current history is scrolled.
    preview.style.top = start.scroll + 'px';
    preview.style.height = Math.min(innerHeight, surface.clientHeight - start.scroll) + 'px';
    surface.append(preview);
    renderPreview(next, preview);
  }

  // The two pages share a single offset, so their edges meet at every frame.
  function frame(x, width, side, incoming) {
    const progress = Math.abs(x) / width;
    const position = incoming ? x - side * width : x;
    return {
      transform: 'translate3d(' + position + 'px,0,0)',
      opacity: incoming ? .68 + .32 * progress : 1 - .22 * progress,
    };
  }

  function track(start, dx) {
    const side = Math.sign(dx);
    const next = side ? sections[sections.indexOf(start.section) - side] : undefined;
    if (next !== start.next) {
      start.next = next;
      drawNeighbor(start, next);
    }
    start.side = side;
    start.offset = side * Math.min(next ? start.width : 26, Math.abs(dx) * (next ? 1 : .16));
    if (reduced.matches) return;
    Object.assign(content.style, frame(start.offset, start.width, side, false));
    if (preview) Object.assign(preview.style, frame(start.offset, start.width, side, true));
  }

  function finish() {
    if (!settling) return;
    const {section, destination} = settling;
    reset();
    if (destination && currentSection() === section && canNavigate()) navigate(destination);
  }

  function settle(start, destination) {
    drag = null;
    const end = destination ? start.side * start.width : 0;
    const remaining = Math.abs(end - start.offset) / start.width;
    const animations = [];
    settling = {section: start.section, destination, animations};
    if (reduced.matches || !content.animate || remaining < .005) { finish(); return; }
    const options = {
      duration: Math.round(100 + 150 * remaining),
      easing: 'cubic-bezier(.2,.72,.24,1)',
      fill: 'both',
    };
    for (const element of [content, preview]) {
      if (!element) continue;
      const frames = [start.offset, end].map(x => frame(x, start.width, start.side, element === preview));
      animations.push(element.animate(frames, options));
    }
    animations[0].onfinish = () => {
      if (settling?.animations === animations) finish();
    };
  }

  document.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'touch') return;
    if (!event.isPrimary || drag) { reset(); return; }
    const target = event.target;
    if (!surface.contains(target) || !canNavigate()) return;
    // A rapid reverse starts on the destination. Capture on the permanent shell
    // before replacing the old page, so the second pointer is never detached.
    if (settling) {
      surface.setPointerCapture(event.pointerId);
      finish();
    } else if (target.closest(controls) || hasHorizontalScroller(target, surface)) return;
    const section = currentSection();
    if (!sections.includes(section)) return;
    drag = {
      id: event.pointerId, x: event.clientX, y: event.clientY, time: event.timeStamp,
      section, scroll: scrollY, width: surface.clientWidth, horizontal: false, offset: 0,
    };
  }, true);

  surface.addEventListener('pointermove', event => {
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.x, dy = Math.abs(event.clientY - drag.y);
    if (!drag.horizontal) {
      if (dy > 8 && dy >= Math.abs(dx)) { reset(); return; }
      if (Math.abs(dx) < 9 || Math.abs(dx) < dy * 1.2) return;
      if (!canNavigate() || Math.abs(scrollY - drag.scroll) > 5) { reset(); return; }
      surface.setPointerCapture(event.pointerId);
      surface.classList.add('is-swiping');
      drag.horizontal = true;
    }
    track(drag, dx);
  }, true);

  surface.addEventListener('pointerup', event => {
    const start = drag;
    if (!start || start.id !== event.pointerId) return;
    if (!start.horizontal || !canNavigate() || currentSection() !== start.section
      || Math.abs(scrollY - start.scroll) > 5 || surface.clientWidth !== start.width) {
      reset();
      return;
    }
    const dx = event.clientX - start.x, dy = Math.abs(event.clientY - start.y);
    track(start, dx);
    const distance = Math.abs(dx);
    const far = distance >= Math.min(92, start.width * .20);
    const quick = distance >= 34 && event.timeStamp - start.time < 220;
    const commit = (far || quick) && distance > dy * 1.2;
    settle(start, commit ? start.next : null);
  }, true);

  function cancelPointer(event) {
    if (drag?.id === event.pointerId && (event.type === 'pointercancel' || event.target === surface)) reset();
  }
  surface.addEventListener('pointercancel', cancelPointer, true);
  surface.addEventListener('lostpointercapture', cancelPointer, true);
  for (const event of ['hashchange', 'pagehide', 'resize', 'kopeyka:account-auth-changed']) {
    window.addEventListener(event, reset);
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) reset(); });
  compact.addEventListener?.('change', reset);
  reduced.addEventListener?.('change', reset);
}
