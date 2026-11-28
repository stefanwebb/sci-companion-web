// Promise-based modal dialogs, toasts and popover menus built on <dialog> and the Popover API.

import { h, icon, append } from './dom.js';

/**
 * Shows a modal dialog and resolves with the submitted value (or null when cancelled).
 * @param {object} options
 * @param {string} options.title
 * @param {(Node|string)[]} [options.body]
 * @param {string} [options.okLabel]
 * @param {string|null} [options.cancelLabel] null hides the cancel button
 * @param {boolean} [options.danger]
 * @param {(form: HTMLFormElement) => any} [options.getValue] may throw Error to show a validation message
 */
export function showDialog({ title, body = [], okLabel = 'OK', cancelLabel = 'Cancel', danger = false, getValue = () => true, wide = false }) {
  return new Promise((resolve) => {
    const error = h('div', { class: 'error', role: 'alert' });
    const form = h('form', { method: 'dialog' },
      h('header', null, h('h2', null, title)),
      h('div', { class: 'dialog-body' }, body, error),
      h('footer', null,
        cancelLabel !== null && h('button', { type: 'button', class: 'btn', onclick: () => dialog.close('cancel') }, cancelLabel),
        h('button', { type: 'submit', class: `btn primary${danger ? ' danger-primary' : ''}`, value: 'ok' }, okLabel)));
    const dialog = h('dialog', { class: 'dialog' }, form);
    if (wide) dialog.style.minWidth = 'min(640px, 94vw)';
    let result = null;
    form.addEventListener('submit', (event) => {
      try {
        result = getValue(form);
      } catch (e) {
        event.preventDefault();
        error.textContent = e.message;
        return;
      }
      if (result instanceof Promise) {
        event.preventDefault();
        result.then((value) => { result = value; dialog.close('ok'); }, (e) => { error.textContent = e.message; });
      }
    });
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(dialog.returnValue === 'cancel' || dialog.returnValue === '' ? null : result);
    });
    document.body.append(dialog);
    dialog.showModal();
    const first = form.querySelector('.dialog-body input, .dialog-body select, .dialog-body textarea');
    if (first) {
      first.focus();
      first.select?.();
    }
  });
}

export function confirmDialog(title, message, { okLabel = 'OK', danger = false } = {}) {
  return showDialog({ title, body: [h('p', null, message)], okLabel, danger }).then(Boolean);
}

export function alertDialog(title, message) {
  const body = typeof message === 'string' ? [h('p', { style: { whiteSpace: 'pre-wrap' } }, message)] : [message];
  return showDialog({ title, body, cancelLabel: null });
}

/**
 * A small form dialog. `fields`: [{ name, label, type: 'text'|'number'|'select'|'checkbox', value, options, min, max, hint }]
 * Resolves to an object of values or null.
 */
export function formDialog(title, fields, { okLabel = 'OK', validate, intro } = {}) {
  const rows = fields.map((f) => {
    let input;
    if (f.type === 'select') {
      input = h('select', { name: f.name }, f.options.map((o) => {
        const [value, label] = Array.isArray(o) ? o : [o, o];
        return h('option', { value, selected: String(value) === String(f.value) }, label);
      }));
    } else if (f.type === 'checkbox') {
      input = h('input', { type: 'checkbox', name: f.name, checked: Boolean(f.value) });
      return h('label', { class: 'field' }, input, f.label);
    } else {
      input = h('input', { type: f.type ?? 'text', name: f.name, value: f.value ?? '', min: f.min, max: f.max, step: f.step, required: f.required, placeholder: f.placeholder, autocomplete: 'off', spellcheck: false });
    }
    return h('label', { class: 'form-row' }, h('span', null, f.label), input, f.hint && h('span', { class: 'hint' }, f.hint));
  });
  return showDialog({
    title,
    body: [intro && h('p', { class: 'hint' }, intro), ...rows],
    okLabel,
    getValue: (form) => {
      const values = {};
      for (const f of fields) {
        const el = form.elements[f.name];
        if (f.type === 'checkbox') values[f.name] = el.checked;
        else if (f.type === 'number') {
          const n = Number(el.value);
          if (el.value.trim() === '' || !Number.isFinite(n)) throw new Error(`${f.label} must be a number`);
          if (f.min !== undefined && n < f.min) throw new Error(`${f.label} must be at least ${f.min}`);
          if (f.max !== undefined && n > f.max) throw new Error(`${f.label} must be at most ${f.max}`);
          values[f.name] = n;
        } else values[f.name] = el.value;
      }
      const problem = validate?.(values);
      if (problem) throw new Error(problem);
      return values;
    },
  });
}

let toastStack;
export function toast(message, kind = 'info', ms = 4000) {
  toastStack ??= document.body.appendChild(h('div', { class: 'toast-stack', role: 'status', 'aria-live': 'polite' }));
  const el = h('div', { class: `toast ${kind}` }, message);
  toastStack.append(el);
  setTimeout(() => el.remove(), kind === 'error' ? Math.max(ms, 7000) : ms);
}

/**
 * Opens a popover menu anchored to an element.
 * `items`: [{ label, icon, shortcut, disabled, onclick } | '-' | { heading }]
 */
export function showMenu(anchor, items) {
  document.querySelector('.menu[popover]')?.remove();
  const menu = h('div', { class: 'menu', popover: 'auto', role: 'menu' });
  for (const item of items) {
    if (!item) continue;
    if (item === '-') menu.append(h('hr'));
    else if (item.heading) menu.append(h('div', { class: 'menu-label' }, item.heading));
    else {
      menu.append(h('button', {
        type: 'button',
        role: 'menuitem',
        disabled: item.disabled,
        onclick: () => { menu.hidePopover(); item.onclick?.(); },
      }, item.icon ? icon(item.icon) : null, h('span', null, item.label), item.shortcut && h('kbd', null, item.shortcut)));
    }
  }
  document.body.append(menu);
  menu.addEventListener('toggle', (e) => { if (e.newState === 'closed') menu.remove(); });
  menu.showPopover();
  const rect = anchor instanceof Element ? anchor.getBoundingClientRect() : { left: anchor.x, bottom: anchor.y, top: anchor.y, right: anchor.x };
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  let left = rect.left;
  let top = rect.bottom + 4;
  if (left + mw > innerWidth - 8) left = Math.max(8, innerWidth - mw - 8);
  if (top + mh > innerHeight - 8) top = Math.max(8, rect.top - mh - 4);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.querySelector('button:not(:disabled)')?.focus();
  menu.addEventListener('keydown', (e) => {
    const buttons = [...menu.querySelectorAll('button:not(:disabled)')];
    const i = buttons.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { buttons[(i + 1) % buttons.length]?.focus(); e.preventDefault(); }
    if (e.key === 'ArrowUp') { buttons[(i - 1 + buttons.length) % buttons.length]?.focus(); e.preventDefault(); }
  });
  return menu;
}

export { append };
