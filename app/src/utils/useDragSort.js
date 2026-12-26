import { useState, useRef, useEffect, useCallback } from 'react';

const PRESS_MS = 450;      // hold this long to start dragging
const MOVE_TOLERANCE = 10; // moving further than this before that is a scroll
const EDGE = 80;           // px from the top or bottom where the list scrolls
const MAX_SCROLL = 14;     // px per frame, right at the edge
const CLICK_MS = 400;      // a click this soon after a drag belongs to it

// Where the dragged item belongs with the pointer at `y`. `middles` has the
// vertical middle of every other item. Unknown items keep their place.
export function placeAt(order, dragged, middles, y) {
  const others = order.filter(id => id !== dragged);
  let index = others.length;
  for (let i = 0; i < others.length; i++) {
    const middle = middles.get(others[i]);
    if (middle !== undefined && y < middle) { index = i; break; }
  }
  return [...others.slice(0, index), dragged, ...others.slice(index)];
}

function scrollParent(el) {
  for (let node = el?.parentElement; node; node = node.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(node).overflowY)) return node;
  }
  return document.scrollingElement;
}

/**
 * Sorting a list by long press and drag, with touch or mouse.
 *
 * ids         the current order
 * enabled     whether dragging can start now
 * getElement  id -> DOM element
 * onDrop      called with the new order; may be async
 *
 * Everything that changes is read through a ref: rows are memoised and hold on
 * to old handlers, so the handlers given to them must never go out of date.
 * The gesture lives in a ref and not in state, so it cannot get out of step
 * with what the finger is doing.
 */
export function useDragSort({ ids, enabled, getElement, onDrop }) {
  const [draggedId, setDraggedId] = useState(null);
  const [order, setOrder] = useState(null); // ids while dragging, else null

  const latest = useRef({});
  latest.current = { ids, enabled, getElement, onDrop };
  const gesture = useRef(null); // { id, touch, x, y, timer, active, order, frame }
  const droppedAt = useRef(0);

  const end = useCallback(async (save) => {
    const g = gesture.current;
    gesture.current = null;
    if (!g) return;
    clearTimeout(g.timer);
    cancelAnimationFrame(g.frame);
    if (!g.active) return;
    document.body.style.userSelect = '';
    document.body.style.webkitUserSelect = '';
    droppedAt.current = Date.now();
    setDraggedId(null);
    try {
      // Keep showing the new order until it is stored, so nothing jumps back.
      if (save && g.order.join() !== g.start.join()) await latest.current.onDrop(g.order);
    } finally {
      if (!gesture.current?.active) setOrder(null);
    }
  }, []);

  const place = useCallback(() => {
    const g = gesture.current;
    const middles = new Map();
    for (const id of g.order) {
      const rect = id !== g.id && latest.current.getElement(id)?.getBoundingClientRect();
      if (rect) middles.set(id, rect.top + rect.height / 2);
    }
    const next = placeAt(g.order, g.id, middles, g.y);
    if (next.join() === g.order.join()) return;
    g.order = next;
    setOrder(next);
  }, []);

  const start = useCallback(() => {
    const g = gesture.current;
    if (!g) return;
    // Something else may have happened while the finger was held down.
    if (!latest.current.enabled || !latest.current.ids.includes(g.id)) { gesture.current = null; return; }
    g.active = true;
    g.start = g.order = [...latest.current.ids];
    g.scroller = scrollParent(latest.current.getElement(g.id));
    window.getSelection()?.removeAllRanges();
    document.body.style.userSelect = 'none';
    document.body.style.webkitUserSelect = 'none';
    navigator.vibrate?.(10);
    setDraggedId(g.id);
    setOrder(g.order);

    // Scroll the list while the finger is held near its top or bottom.
    const tick = () => {
      if (gesture.current !== g) return;
      const box = g.scroller.getBoundingClientRect();
      const top = Math.max(box.top, 0);
      const bottom = Math.min(box.bottom, window.innerHeight);
      const past = g.y < top + EDGE ? g.y - (top + EDGE) : g.y > bottom - EDGE ? g.y - (bottom - EDGE) : 0;
      // Only once the finger has moved: a press near the edge is not a wish to scroll.
      if (past && g.moved) {
        const before = g.scroller.scrollTop;
        g.scroller.scrollTop += Math.max(-1, Math.min(1, past / EDGE)) * MAX_SCROLL;
        if (g.scroller.scrollTop !== before) place();
      }
      g.frame = requestAnimationFrame(tick);
    };
    g.frame = requestAnimationFrame(tick);
  }, [place]);

  // Given to every row, on touchstart and mousedown.
  const press = useCallback((e, id) => {
    const touch = Boolean(e.touches);
    if (gesture.current) {
      if (touch && e.touches.length > 1) end(false); // a second finger
      return;
    }
    if (!latest.current.enabled || (touch ? e.touches.length > 1 : e.button !== 0)) return;
    const { clientX: x, clientY: y } = touch ? e.touches[0] : e;
    gesture.current = { id, touch, x, y, timer: setTimeout(start, PRESS_MS) };
  }, [start, end]);

  // Attached for good and not per drag: iOS ignores preventDefault from
  // touchmove listeners that are added after the touch has begun.
  useEffect(() => {
    const move = (e, x, y) => {
      const g = gesture.current;
      if (!g) return;
      if (!g.active) {
        if (Math.hypot(x - g.x, y - g.y) > MOVE_TOLERANCE) end(false);
        return;
      }
      if (e.cancelable) e.preventDefault(); // keeps the page from scrolling
      g.moved = true;
      g.y = y;
      place();
    };
    const release = (e) => {
      if (gesture.current?.active && e.cancelable) e.preventDefault(); // no click
      end(true);
    };
    const onTouchMove = (e) => { if (gesture.current?.touch) move(e, e.touches[0].clientX, e.touches[0].clientY); };
    const onTouchEnd = (e) => { if (gesture.current?.touch) release(e); };
    const onMouseMove = (e) => { if (gesture.current && !gesture.current.touch) move(e, e.clientX, e.clientY); };
    const onMouseUp = (e) => { if (gesture.current && !gesture.current.touch) release(e); };
    const abort = () => end(false);
    // Long press also opens a menu on some phones.
    const onContextMenu = (e) => { if (gesture.current?.touch || gesture.current?.active) e.preventDefault(); };
    const onHidden = () => { if (document.hidden) abort(); };
    const onKey = (e) => { if (e.key === 'Escape' && gesture.current?.active) abort(); };

    document.addEventListener('touchmove', onTouchMove, { passive: false });
    document.addEventListener('touchend', onTouchEnd, { passive: false });
    document.addEventListener('touchcancel', abort);
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
    document.addEventListener('contextmenu', onContextMenu);
    document.addEventListener('visibilitychange', onHidden);
    document.addEventListener('keydown', onKey);
    window.addEventListener('blur', abort);
    return () => {
      abort();
      document.removeEventListener('touchmove', onTouchMove);
      document.removeEventListener('touchend', onTouchEnd);
      document.removeEventListener('touchcancel', abort);
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('contextmenu', onContextMenu);
      document.removeEventListener('visibilitychange', onHidden);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('blur', abort);
    };
  }, [end, place]);

  // Whether a click is just the end of a drag.
  const isDragClick = useCallback(() => Boolean(gesture.current?.active) || Date.now() - droppedAt.current < CLICK_MS, []);

  return { draggedId, order, press, isDragClick };
}
