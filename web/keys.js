// The list of keyboard shortcuts.
import { $, el, icon } from './dom.js';

const KEYS = [
  [
    'List',
    [
      ['↑ ↓ ← →', 'Move'],
      ['Enter', 'Open branch'],
      ['Space', 'Show details'],
      ['D', 'Discard'],
      ['K', 'Keep: hide from Stale until it changes'],
      ['/', 'Search'],
      ['Esc', 'Clear the search, or close the open row'],
    ],
  ],
  [
    'Branch',
    [
      ['Esc', 'Back'],
      ['← →', 'Previous, next branch'],
      ['↑ ↓', 'Previous, next commit, when the commit list has focus'],
      ['S', 'Toggle side-by-side diff'],
      ['W', 'Ignore whitespace'],
      ['E', 'Expand or collapse all files'],
      ['D', 'Discard'],
      ['K', 'Keep: hide from Stale until it changes'],
      ['Ctrl+Enter', 'Commit, or save the commit message'],
    ],
  ],
  [
    'Everywhere',
    [
      ['R', 'Refresh'],
      ['?', 'Keyboard shortcuts'],
    ],
  ],
];
export function showKeys() {
  const dialog = $('confirm');
  if (dialog.open) return;
  const close = el('button', { class: 'act', onclick: () => dialog.close() }, 'Close');
  dialog.replaceChildren(
    el('h2', { id: 'confirm-title' }, 'Keyboard shortcuts'),
    ...KEYS.map(([title, keys]) =>
      el(
        'section',
        { class: 'keys' },
        el('h3', {}, title),
        el('dl', {}, ...keys.flatMap(([k, what]) => [el('dt', {}, el('kbd', {}, k)), el('dd', {}, what)])),
      ),
    ),
    el('div', { class: 'actions' }, close),
  );
  dialog.showModal();
  close.focus();
}
export const keysButton = () =>
  el(
    'button',
    { class: 'act icon-only', title: 'Keyboard shortcuts (?)', 'aria-label': 'Keyboard shortcuts', onclick: showKeys },
    icon('question', 15),
  );
