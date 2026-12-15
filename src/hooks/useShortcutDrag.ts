import { useEffect, useRef, type PointerEvent } from 'react';

const HOLD_MS = 300;
const MOVE_THRESHOLD = 5;
const EDGE = 24;

// Capture on the strip so a swipe can finish outside the key it started on.
// Translate only the preview during a drag. A cancelled gesture never edits storage.
export function useShortcutDrag(onMove: (from: string, to: string) => void) {
  const cancel = useRef<(() => void) | null>(null);
  useEffect(() => () => cancel.current?.(), []);

  return (event: PointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || event.button !== 0 || cancel.current) return;
    const strip = event.currentTarget;
    if (!(event.target instanceof Element) || event.target.closest('[data-remove-key]')) return;
    const picked = event.target.closest<HTMLElement>('[data-picked-key]');
    if (!picked) return;
    const { pointerId, clientX: startX, clientY: startY } = event;
    try {
      strip.setPointerCapture(pointerId);
    } catch {
      return; // Contact ended before capture.
    }

    const items = Array.from(strip.querySelectorAll<HTMLElement>('[data-picked-key]'));
    const index = items.indexOf(picked);
    const item = items[index];
    const bounds = strip.getBoundingClientRect();
    const start = strip.scrollLeft;
    const maxScroll = strip.scrollWidth - strip.clientWidth;
    const rects = items.map(node => node.getBoundingClientRect());
    const centers = rects.map(rect => rect.left + rect.width / 2);
    let target = index;
    let x = startX;
    let scrolling = false;
    let sorting = false;
    let frame = 0;

    function preview() {
      // A translated key can otherwise grow the scroller while dragging past its end.
      const dx = Math.max(bounds.left - rects[index].left, Math.min(x - startX, bounds.right - rects[index].right));
      const offset = dx + strip.scrollLeft - start;
      const center = centers[index] + offset;
      const next = centers.reduce((best, value, i) =>
        Math.abs(value - center) < Math.abs(centers[best] - center) ? i : best, index);
      item.style.transform = `translateX(${offset}px)`;
      if (next === target) return;
      target = next;
      items.forEach((node, i) => {
        if (i === index) return;
        const shift = i > index && i <= target ? -1 : i < index && i >= target ? 1 : 0;
        node.style.transform = shift ? `translateX(${shift * rects[index].width}px)` : '';
      });
    }

    function scrollEdge() {
      frame = 0;
      const speed = x < bounds.left + EDGE ? -4 : x > bounds.right - EDGE ? 4 : 0;
      if (!speed) return;
      const before = strip.scrollLeft;
      strip.scrollLeft = Math.max(0, Math.min(maxScroll, before + speed));
      if (strip.scrollLeft === before) return;
      preview();
      frame = requestAnimationFrame(scrollEdge);
    }

    const timer = window.setTimeout(() => {
      sorting = true;
      item.dataset.dragging = 'true';
    }, HOLD_MS);

    function move(e: globalThis.PointerEvent) {
      if (e.pointerId !== pointerId) return;
      x = e.clientX;
      if (sorting) {
        preview();
        if (!frame) frame = requestAnimationFrame(scrollEdge);
        return;
      }
      if (!scrolling && Math.hypot(x - startX, e.clientY - startY) < MOVE_THRESHOLD) return;
      clearTimeout(timer);
      scrolling = true;
      strip.scrollLeft = start + startX - x;
    }

    function cleanup() {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      strip.removeEventListener('pointermove', move);
      strip.removeEventListener('pointerup', finish);
      strip.removeEventListener('pointercancel', finish);
      strip.removeEventListener('lostpointercapture', finish);
      window.removeEventListener('blur', cleanup);
      if (strip.hasPointerCapture(pointerId)) strip.releasePointerCapture(pointerId);
      delete item.dataset.dragging;
      for (const node of items) node.style.transform = '';
      cancel.current = null;
    }

    function finish(e: globalThis.PointerEvent) {
      if (e.pointerId !== pointerId) return;
      cleanup();
      if (e.type === 'pointerup' && target !== index) {
        onMove(item.dataset.pickedKey!, items[target].dataset.pickedKey!);
      }
    }

    cancel.current = cleanup;
    strip.addEventListener('pointermove', move);
    strip.addEventListener('pointerup', finish);
    strip.addEventListener('pointercancel', finish);
    strip.addEventListener('lostpointercapture', finish);
    window.addEventListener('blur', cleanup);
  };
}
