// Messages, dialogs, menus and forms.
import { $, el, icon } from './dom.js';

const toastBox = $('toast');
let timer;

// A short message at the bottom. Errors stay until closed, because a failing hook can say a lot.
export function toast(text, { bad = false, lasting = false, undo, undoLabel = 'Undo' } = {}) {
  clearTimeout(timer);
  ($('confirm').open ? $('confirm') : document.body).append(toastBox); // an open dialog covers everything outside it
  const [first, ...rest] = text.split('\n');
  toastBox.className = bad ? 'bad' : '';
  toastBox.setAttribute('role', bad ? 'alert' : 'status');
  toastBox.replaceChildren(
    el(
      'div',
      { class: 'said' },
      el('strong', {}, first),
      rest.length ? el('pre', { tabindex: '0' }, rest.join('\n')) : '',
    ),
    undo
      ? el(
          'button',
          {
            class: 'act',
            onclick: () => {
              hide();
              undo();
            },
          },
          undoLabel,
        )
      : '',
    el('button', { class: 'act', onclick: hide }, 'Close'),
  );
  toastBox.hidden = false;
  if (!bad && !lasting) timer = setTimeout(hide, undo ? 15_000 : 5000);
}
export const hide = () => {
  clearTimeout(timer);
  toastBox.hidden = true;
};
$('confirm').addEventListener('close', () => document.body.append(toastBox));

// All names, in a box that scrolls
export const nameList = names =>
  el('ul', { class: 'names-list', tabindex: '0', 'aria-label': 'Files' }, ...names.map(n => el('li', {}, n)));

// Asks before something that cannot be taken back. Resolves to the chosen button's value, or null.
export function ask(title, text, choices, extra = '') {
  const dialog = $('confirm');
  let finish;
  const cancel = el('button', { class: 'act', onclick: () => finish(null) }, 'Cancel');
  dialog.replaceChildren(
    el('h2', { id: 'confirm-title' }, title),
    ...[text].flat().map(t => el('p', {}, t)),
    extra,
    el(
      'div',
      { class: 'actions' },
      cancel,
      ...choices.map(c =>
        el('button', { class: `act ${c.danger ? 'danger' : 'main'}`, onclick: () => finish(c.value) }, c.label),
      ),
    ),
  );
  return new Promise(resolve => {
    const escaped = () => resolve(null); // the Escape key closes the dialog by itself
    finish = value => {
      dialog.removeEventListener('close', escaped);
      dialog.close();
      resolve(value);
    };
    dialog.addEventListener('close', escaped, { once: true });
    dialog.showModal();
    cancel.focus();
  });
}

// A button with a small menu. Items: { label, run }, { label, href } or { label, off }.
export const actionButton = (label, onclick, { title, isMain, iconName } = {}) =>
  el('button', { class: isMain ? 'act main' : 'act', title, onclick }, iconName ? icon(iconName) : '', label);

export function menu(label, items, title) {
  // `off` items only say why something isn't possible
  const dropdown = el(
    'details',
    { class: 'menu' },
    el('summary', { class: 'act', title }, label),
    el(
      'div',
      { class: 'items' },
      ...items.map(item =>
        item.href
          ? el(
              'a',
              {
                href: item.href,
                target: '_blank',
                rel: 'noreferrer',
                onclick: () => {
                  dropdown.open = false;
                },
              },
              item.label,
            )
          : el(
              'button',
              {
                disabled: item.off,
                onclick: () => {
                  dropdown.open = false;
                  item.run();
                },
              },
              item.label,
            ),
      ),
    ),
  );
  return dropdown;
}
document.addEventListener('click', e => {
  for (const m of document.querySelectorAll('.menu[open]')) if (!m.contains(e.target)) m.open = false;
});
document.addEventListener(
  'keydown',
  e => {
    const m = e.key === 'Escape' && document.querySelector('.menu[open]');
    if (m) {
      m.open = false;
      m.querySelector('summary').focus();
      e.stopImmediatePropagation();
    }
  },
  true,
);
export const copy = async (value, what) => {
  try {
    await navigator.clipboard.writeText(value);
    toast(`Copied the ${what}`);
  } catch {
    toast(`Couldn't copy the ${what}`, { bad: true });
  }
};

export const field = (label, input, note) => {
  input.id ||= 'f' + Math.random().toString(36).slice(2);
  return el(
    'div',
    { class: 'field' },
    el('label', { for: input.id }, label),
    input,
    note ? el('span', { class: 'none' }, note) : '',
  );
};
// A form in the dialog. `submit` returns true when it worked, and otherwise the form stays open with what was typed.
export function form(title, fields, label, submit) {
  const dialog = $('confirm'),
    submitButton = el('button', { class: 'act main', type: 'submit' }, label);
  const formElement = el(
    'form',
    {
      onsubmit: async e => {
        e.preventDefault();
        submitButton.disabled = true;
        if (await submit()) dialog.close();
        submitButton.disabled = false;
      },
    },
    el('h2', { id: 'confirm-title' }, title),
    ...fields,
    el(
      'div',
      { class: 'actions' },
      el('button', { class: 'act', type: 'button', onclick: () => dialog.close() }, 'Cancel'),
      submitButton,
    ),
  );
  dialog.replaceChildren(formElement);
  dialog.showModal();
  formElement.querySelector('input:not([readonly]), textarea')?.focus();
}
