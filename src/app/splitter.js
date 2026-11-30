// A divider between two panes that can be dragged, or moved with the arrow keys when it has focus.

import { h } from './dom.js';

const KEY_STEP = 24;

/**
 * Creates the divider element (role="separator"). It resizes the pane that comes after it.
 * @param {object} options
 * @param {string} options.label what it resizes, for assistive technology and the tooltip
 * @param {() => boolean} [options.isVertical] true when the panes are side by side (the default)
 * @param {() => number} options.getSize the current size in pixels of the pane after the divider
 * @param {(size: number) => void} options.setSize called while dragging; clamp the size there
 * @param {() => void} [options.onDone] called when a drag or key press is over (store the size)
 * @returns {HTMLElement}
 */
export function createSplitter({ label, isVertical = () => true, getSize, setSize, onDone }) {
  const el = h('div', { class: 'splitter', role: 'separator', tabIndex: 0, 'aria-label': label, title: `${label} (drag, or use the arrow keys)` });
  const sync = () => el.setAttribute('aria-orientation', isVertical() ? 'vertical' : 'horizontal');
  sync();
  let drag = null;
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    sync();
    el.setPointerCapture(e.pointerId);
    drag = { vertical: isVertical(), at: isVertical() ? e.clientX : e.clientY, size: getSize() };
    el.classList.add('dragging');
  });
  el.addEventListener('pointermove', (e) => {
    if (!drag) return;
    setSize(drag.size + drag.at - (drag.vertical ? e.clientX : e.clientY));
  });
  const end = () => {
    if (!drag) return;
    drag = null;
    el.classList.remove('dragging');
    onDone?.();
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('keydown', (e) => {
    const grow = isVertical() ? 'ArrowLeft' : 'ArrowUp';
    const shrink = isVertical() ? 'ArrowRight' : 'ArrowDown';
    if (e.key !== grow && e.key !== shrink) return;
    e.preventDefault();
    e.stopPropagation();
    sync();
    setSize(getSize() + (e.key === grow ? KEY_STEP : -KEY_STEP));
    onDone?.();
  });
  return el;
}
