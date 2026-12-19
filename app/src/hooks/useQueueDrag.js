import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { groupSpans, moveCardTo } from '../domain/queue.js';

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const slop = 3;
const scrollMargin = 44;

function positions(list) {
  const top = list.getBoundingClientRect().top;
  return new Map([...list.children].map(row => [row, row.getBoundingClientRect().top - top]));
}

// Keep the real rows in place until release. Only the neighbours' translations
// and displayed ranks change when the pointer crosses a drop boundary.
function previewOrder(next, bounds, dragged, group) {
  let top = 0;
  const preview = new Map();
  const members = group && new Set(group);
  next.forEach((card, index) => {
    const box = bounds.get(card);
    if (card === dragged || index !== box.index || top !== box.top || members?.has(card)) {
      preview.set(card, {
        index, shift: top - box.top,
        dragging: !group && card === dragged,
        grouped: members?.has(card),
      });
    }
    top += box.height;
  });
  return preview;
}

export function useQueueDrag(listRef, order, commit) {
  const [preview, setPreview] = useState(null);
  const cancelDrag = useRef(null);
  const before = useRef(null);
  const animations = useRef([]);

  function stopAnimations() {
    for (const animation of animations.current) animation.cancel();
    animations.current = [];
  }

  // Measure only immediately around a committed move, relative to the list.
  // This includes any unfinished slide on a quick second keyboard move.
  const move = useCallback((next, card) => {
    if (next.every((card, index) => card === order[index])) return;
    if (!reducedMotion.matches) before.current = positions(listRef.current);
    commit(next, card);
  }, [order, listRef, commit]);

  useLayoutEffect(() => {
    if (before.current && listRef.current) {
      for (const [row, top] of positions(listRef.current)) {
        const delta = before.current.get(row) - top;
        if (!delta) continue;
        animations.current.push(row.animate(
          [{ transform: `translateY(${delta}px)` }, { transform: 'none' }],
          { duration: 150, easing: 'cubic-bezier(.2, .8, .2, 1)' },
        ));
      }
    }
    before.current = null;
    return () => {
      cancelDrag.current?.();
      stopAnimations();
    };
  }, [order]);

  const grab = useCallback((event) => {
    if (event.button !== 0 || !event.isPrimary || cancelDrag.current) return;
    event.preventDefault();
    const { currentTarget: grip, pointerId, clientY: startY } = event;
    grip.focus({ preventScroll: true });
    grip.setPointerCapture(pointerId);
    stopAnimations();

    const list = listRef.current;
    const scroller = list.closest('.sa-main');
    const offsetInGrip = startY - grip.getBoundingClientRect().top;
    const row = grip.closest('[data-card]');
    const rows = [...list.children];
    const from = rows.indexOf(row);
    const dragged = order[from];
    const span = groupSpans(order).find(group => group.start <= from && from <= group.end);
    const accounts = order.slice(span.start, span.end + 1);
    const bounds = new Map();
    const tops = [];
    let start, maxShift;
    const controller = new AbortController();
    const { signal } = controller;
    let clientY = startY;
    let target = null;
    let next = order;
    let frame;

    // A narrower window stacks the quota and status below each name.
    // Rebuild layout from heights, which are unaffected by the drag animation.
    function measure() {
      let top = 0;
      rows.forEach((element, index) => {
        const { height } = element.getBoundingClientRect();
        tops[index] = top;
        bounds.set(order[index], { index, top, height });
        top += height;
      });
      const own = bounds.get(dragged);
      maxShift = top - own.top - own.height;
      start = own.top + grip.getBoundingClientRect().top - row.getBoundingClientRect().top + offsetInGrip;
      if (target !== null) update(true);
    }

    function update(resized = false) {
      const y = clientY - list.getBoundingClientRect().top;

      // Cross the original row edge before swapping. Leave a small dead band
      // on reversal so a hand resting on the boundary cannot flip the order.
      let index = target ?? from;
      while (index > 0 && y < tops[index] - slop) index--;
      while (index + 1 < tops.length && y > tops[index + 1] + slop) index++;

      // Outside its own group the whole block moves. Show its exact landing
      // positions together so the grabbed row never hides another account.
      const block = accounts.length > 1 && (index < span.start || index > span.end);
      if (!block) {
        const shift = Math.max(-tops[from], Math.min(y - start, maxShift));
        row.style.setProperty('--drag-y', `${shift}px`);
      }
      if (index === target && !resized) return;
      target = index;
      next = moveCardTo(order, dragged, target > from ? target + 1 : target);
      setPreview(previewOrder(next, bounds, dragged, block ? accounts : null));
    }

    function scrollAtEdge() {
      frame = null;
      const area = scroller.getBoundingClientRect();
      // Grabbing a partially visible row and moving away from the edge
      // should not scroll the list in the opposite direction.
      const bottom = Math.max(startY, area.bottom - scrollMargin);
      const top = Math.min(startY, area.top + scrollMargin);
      const distance = Math.max(0, clientY - bottom) - Math.max(0, top - clientY);
      if (!distance) return;
      const box = list.getBoundingClientRect();
      const room = distance < 0 ? area.top - box.top : box.bottom - area.bottom;
      if (room < 1) return;
      const previous = scroller.scrollTop;
      scroller.scrollTop += Math.sign(distance) * Math.min(room, 12, Math.ceil(Math.abs(distance) / 4));
      if (scroller.scrollTop === previous) return;
      update();
      frame = requestAnimationFrame(scrollAtEdge);
    }

    function track(e) {
      if (e.pointerId !== pointerId) return;
      clientY = e.clientY;
      if (target === null && Math.abs(clientY - startY) < slop) return;
      update();
      if (!frame) frame = requestAnimationFrame(scrollAtEdge);
    }

    function cancel() {
      controller.abort();
      resize.disconnect();
      cancelAnimationFrame(frame);
      cancelDrag.current = null;
      if (grip.hasPointerCapture(pointerId)) grip.releasePointerCapture(pointerId);
      row.style.removeProperty('--drag-y');
      setPreview(null);
    }

    measure();
    const resize = new ResizeObserver(measure);
    for (const element of rows) resize.observe(element, { box: 'border-box' });
    cancelDrag.current = cancel;
    grip.addEventListener('pointermove', track, { signal });
    grip.addEventListener('pointerup', e => {
      if (e.pointerId !== pointerId) return;
      track(e);
      move(next, dragged);
      cancel();
    }, { signal });
    for (const type of ['pointercancel', 'lostpointercapture']) {
      grip.addEventListener(type, e => { if (e.pointerId === pointerId) cancel(); }, { signal });
    }
    scroller.addEventListener('scroll', () => { if (target !== null) update(); }, { signal });
    window.addEventListener('blur', cancel, { signal });
    window.addEventListener('keydown', e => {
      // A shortcut must not move focus or change the list geometry during capture.
      if ((e.ctrlKey || e.metaKey) && e.code === 'KeyF') e.preventDefault();
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cancel();
      }
    }, { capture: true, signal });
  }, [order, listRef, move]);

  return { preview, grab, move };
}
