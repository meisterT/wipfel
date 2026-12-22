// Dialogs that create branches and worktrees, and the Open menu.
import { getJson, openTool, perform } from './api.js';
import { $, age, el } from './dom.js';
import { copy, field, form, menu } from './ui.js';

export function openMenu(item, tools) {
  const hasWorktree = item.folder && !item.missing;
  return menu('Open', [
    ...(hasWorktree ? tools.map(t => ({ label: t.label, run: () => openTool(item.name, t) })) : []),
    ...(item.pr ? [{ label: `#${item.pr.number} on GitHub`, href: item.pr.url }] : []),
    ...(item.folder ? [{ label: 'Copy path', run: () => copy(item.folder, 'path') }] : []),
    { label: 'Copy branch name', run: () => copy(item.name, 'branch name') },
    ...(item.pr ? [{ label: 'Copy PR link', run: () => copy(item.pr.url, 'PR link') }] : []),
  ]);
}
const folderName = branch => branch.trim().replace(/[^\w.-]+/g, '-');
export function newBranchForm(data, go) {
  const branch = el('input', { required: true, autocomplete: 'off', spellcheck: 'false' }),
    base = el('select', {}, ...data.bases.map(b => el('option', {}, b))),
    folder = el('input', { required: true, value: data.newFolders + '/', spellcheck: 'false' });
  let pathEdited = false;
  folder.addEventListener('input', () => {
    pathEdited = true;
  });
  branch.addEventListener('input', () => {
    if (!pathEdited) folder.value = `${data.newFolders}/${folderName(branch.value)}`;
  });
  form(
    'New branch',
    [field('Branch name', branch), field('Based on', base, 'Fetches the latest first'), field('Worktree path', folder)],
    'Create',
    () =>
      perform(
        'create-branch',
        { branch: branch.value.trim(), base: base.value, folder: folder.value },
        {
          busy: 'Creating worktree…',
          failed: "Couldn't create the branch:",
          done: result =>
            result.old
              ? `Created ${result.name}, but the fetch failed, so it may be based on an old commit`
              : `Created ${result.name}`,
          after: result => go(result.name),
        },
      ),
  );
}
export function newWorktreeForm(item, data, go) {
  const folder = el('input', {
    required: true,
    value: `${data.newFolders}/${folderName(item.branch ?? `pr-${item.pr.number}`)}`,
    spellcheck: 'false',
  });
  form(`Create worktree for ${item.name}`, [field('Worktree path', folder)], 'Create', () =>
    perform(
      'add-worktree',
      { name: item.name, folder: folder.value },
      {
        busy: 'Creating worktree…',
        failed: "Couldn't create the worktree:",
        done: 'Worktree created',
        after: result => go(result.name),
      },
    ),
  );
}

// Branches that only exist on a remote, to check out here.
export async function remoteBranchDialog(data, go) {
  const dialog = $('confirm'),
    list = el('ul', { class: 'remote-list' }, el('li', { class: 'none' }, 'Loading…')),
    search = el('input', {
      type: 'search',
      placeholder: 'Search',
      'aria-label': 'Search remote branches',
      autocomplete: 'off',
    }),
    remoteSelect = el('select', { 'aria-label': 'Remote' });
  dialog.replaceChildren(
    el('h2', { id: 'confirm-title' }, 'Check out remote branch'),
    el('div', { class: 'side-by-side' }, remoteSelect, search),
    list,
    el('div', { class: 'actions' }, el('button', { class: 'act', onclick: () => dialog.close() }, 'Close')),
  );
  dialog.showModal();
  search.focus();
  let items;
  try {
    ({ items } = await getJson('/api/remotes'));
  } catch (e) {
    list.replaceChildren(el('li', { class: 'warn' }, `Couldn't load the branches: ${e.message}`));
    return;
  }
  if (!list.isConnected) return;
  const remotes = [...new Set(items.map(item => item.remote))].sort(
    (a, b) => (b === 'origin') - (a === 'origin') || a.localeCompare(b),
  );
  remoteSelect.replaceChildren(...remotes.map(result => el('option', {}, result)));
  remoteSelect.hidden = remotes.length < 2;
  const drawList = () => {
    const words = search.value.toLowerCase().split(/\s+/).filter(Boolean),
      found = items.filter(
        item =>
          item.remote === remoteSelect.value &&
          words.every(w => `${item.branch} ${item.author} ${item.subject}`.toLowerCase().includes(w)),
      );
    list.replaceChildren(
      ...found
        .slice(0, 100)
        .map(item =>
          el(
            'li',
            {},
            el('span', { class: 'name', title: item.subject }, item.branch),
            el('span', { class: 'side' }, item.author),
            el('span', { class: 'age' }, age(item.at)[0]),
            el(
              'button',
              { class: 'act small', 'aria-label': `Check out ${item.branch}`, onclick: () => checkOutForm(item) },
              'Check out',
            ),
          ),
        ),
      found.length > 100
        ? el('li', { class: 'none' }, `Showing the latest 100 of ${found.length}`)
        : !found.length
          ? el('li', { class: 'none' }, words.length ? 'No matches' : 'None')
          : '',
    );
  };
  const checkOutForm = item => {
    const folder = el('input', {
      required: true,
      value: `${data.newFolders}/${folderName(item.branch)}`,
      spellcheck: 'false',
    });
    dialog.close();
    form(
      `Check out ${item.remote}/${item.branch}`,
      [field('Worktree path', folder, 'Fetches the latest first')],
      'Check out',
      () =>
        perform(
          'checkout',
          { remote: item.remote, branch: item.branch, folder: folder.value },
          {
            busy: `Checking out ${item.branch}…`,
            failed: 'Checkout failed:',
            done: result => `Checked out ${item.branch}${result.old ? ', but the fetch failed, so it may be old' : ''}`,
            after: result => go(result.name),
          },
        ),
    );
  };
  search.addEventListener('input', drawList);
  remoteSelect.addEventListener('change', drawList);
  drawList();
}
