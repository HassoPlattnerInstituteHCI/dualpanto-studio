// In-app replacements for the browser's confirm() and prompt(): they look like the other
// dialogs of the studio and return a promise instead of blocking the page.

import { h } from './dom.js';

/** await ask('Delete level "A"?', { ok: 'Delete', danger: true }) → true, or false when cancelled */
export function ask(message, { ok = 'OK', cancel = 'Cancel', danger = false } = {}) {
  return open({ message, ok, cancel, danger, input: null });
}

/** await askText('Value for target:', { value: 'door' }) → the text, or null when cancelled */
export function askText(message, { value = '', ok = 'OK', cancel = 'Cancel' } = {}) {
  return open({ message, ok, cancel, danger: false, input: value });
}

function open({ message, ok, cancel, danger, input }) {
  return new Promise((resolve) => {
    const field = input == null ? null : h('input', { type: 'text', class: 'ask-input', value: input, 'aria-label': message });
    const okBtn = h('button', { class: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, type: 'submit' }, ok);
    const cancelBtn = h('button', { class: 'btn btn-secondary', type: 'button', onclick: () => dlg.close() }, cancel);
    let answer = input == null ? false : null;
    const form = h('form', {
      onsubmit: (e) => {
        e.preventDefault();
        answer = field ? field.value : true;
        dlg.close();
      },
    }, h('p', { class: 'ask-message' }, message), field, h('div', { class: 'dialog-actions ask-actions' }, cancelBtn, okBtn));
    const dlg = h('dialog', { class: 'dialog dialog-narrow ask-dialog' }, form);
    // Esc closes the dialog by itself; a click on the backdrop cancels too
    dlg.addEventListener('click', (e) => e.target === dlg && dlg.close());
    dlg.addEventListener('close', () => {
      dlg.remove();
      resolve(answer);
    });
    document.body.append(dlg);
    dlg.showModal();
    if (field) field.select();
    else okBtn.focus();
  });
}
