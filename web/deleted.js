// Recently deleted branches and worktrees, and bringing them back.
import { getJson, perform } from './api.js';
import { $, age, el } from './dom.js';
import { actionButton } from './ui.js';

const MAX_SHOWN = 200;

export function deletedList(entries, { restore, disabled = false }) {
  const row = entry => {
    const more = entry.changes ? ' + changes' : entry.folder ? ' + worktree' : '';
    return el(
      'li',
      {},
      el(
        'span',
        { class: 'name', title: entry.folder ?? entry.branch },
        entry.branch,
        more ? el('span', { class: 'dir' }, more) : '',
      ),
      el('span', { class: 'age' }, age(Date.parse(entry.at) / 1000)[0]),
      el(
        'button',
        { class: 'act', disabled, 'aria-label': `Restore ${entry.branch}`, onclick: () => restore(entry) },
        'Restore',
      ),
    );
  };
  return el('ul', { class: 'deleted' }, ...entries.slice(0, MAX_SHOWN).map(row));
}
export const deletedNote = entries =>
  entries.length > MAX_SHOWN ? el('p', { class: 'none' }, `Showing the latest ${MAX_SHOWN} of ${entries.length}`) : '';

// The list in a dialog, without going to Clean up first.
export async function openDeleted() {
  const dialog = $('confirm'),
    box = el('div', {}, el('p', { class: 'none' }, 'Loading…')),
    closeButton = actionButton('Close', () => dialog.close());
  dialog.replaceChildren(
    el('h2', { id: 'confirm-title' }, 'Recently deleted'),
    box,
    el('div', { class: 'actions' }, closeButton),
  );
  dialog.showModal();
  closeButton.focus();

  const restore = async entry => {
    const ok = await perform(
      'restore',
      { id: entry.id },
      {
        busy: `Restoring ${entry.branch}…`,
        failed: 'Restore failed:',
        done: r => r.note ?? `Restored ${entry.branch}`,
      },
    );
    if (ok) await show();
    closeButton.focus();
  };
  async function show() {
    try {
      const { items } = await getJson('/api/deleted');
      box.replaceChildren(
        items.length ? deletedList(items, { restore }) : el('p', { class: 'none' }, 'None'),
        deletedNote(items),
      );
    } catch (e) {
      box.replaceChildren(el('p', { class: 'warn' }, `Couldn't load the deleted branches: ${e.message}`));
    }
  }
  await show();
}
