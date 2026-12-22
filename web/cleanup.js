// Clean up: branches and worktrees that are no longer needed, and deleting the ones you tick.
import { getJson, request } from './api.js';
import { deletedList, deletedNote } from './deleted.js';
import { $, age, count, el, setTitle, themeButton } from './dom.js';
import { keysButton } from './keys.js';
import { ask, nameList } from './ui.js';

const PURGE_DAYS = 30;
const REDRAW_EVERY = 200; // milliseconds, while deleting

let page; // { name, done }: the repo, and what to do when this is closed
let items = [];
let ticked = new Set(); // names
let deleted = [];
let results = null; // of the last deletion, while it runs and after
let running = false;
let order = 'touched';
let savedScroll = 0;
let ignoredOpen = false;

const ORDER = {
  touched: ['Last activity', (a, b) => b.touched - a.touched],
  size: ['Size', (a, b) => (b.size ?? -1) - (a.size ?? -1) || b.touched - a.touched],
  name: ['Name', (a, b) => a.name.localeCompare(b.name, 'en', { numeric: true })],
};
const sort = () => items.sort(ORDER[order][1]);

function formatSize(bytes) {
  if (bytes == null) return '';
  return bytes >= 1e9 ? (bytes / 1e9).toFixed(1) + ' GB' : Math.max(1, Math.round(bytes / 1e6)) + ' MB';
}
const selected = () => items.filter(i => ticked.has(i.name));
function describe(selection) {
  const worktrees = selection.filter(item => item.folder).length,
    branches = selection.filter(item => item.branch).length;
  const parts = [worktrees && count(worktrees, 'worktree'), branches && count(branches, 'branch', 'branches')];
  return parts.filter(Boolean).join(' and ') || 'nothing';
}
const showProblem = message => {
  $('error').hidden = !message;
  $('error').textContent = message;
};

export async function openCleanup(context) {
  page = context;
  results = null;
  items = [];
  for (const id of ['top', 'main']) $(id).hidden = true;
  $('cleanup').hidden = false;
  setTitle('Clean up', page.name);
  showProblem('');
  window.scrollTo(0, 0);
  await reload();
  $('back')?.focus();
}
function close() {
  setTitle(page.name);
  for (const id of ['top', 'main']) $(id).hidden = false;
  $('cleanup').hidden = true;
  showProblem('');
  page.done();
}
// The branches as listed, for Previous and Next on the page of one of them.
const groupItems = () => {
  const careful = items.filter(i => i.blocked || i.caution.length),
    ready = items.filter(i => !careful.includes(i));
  return [careful, ready.filter(i => i.folder), ready.filter(i => !i.folder)];
};
export const cleanupNames = () => {
  savedScroll = window.scrollY;
  return groupItems()
    .flat()
    .map(i => i.name);
};
// Back from the page of a branch, with everything still ticked as it was.
export async function backToCleanup(name, changed) {
  $('cleanup').hidden = false;
  setTitle('Clean up', page.name);
  draw();
  window.scrollTo(0, savedScroll);
  const focus = () =>
    [...$('cleanup').querySelectorAll('tbody a[data-name]')]
      .find(a => a.dataset.name === name)
      ?.focus({ preventScroll: true });
  focus();
  if (changed) {
    await reload(true);
    window.scrollTo(0, savedScroll);
    focus();
  }
}
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !$('cleanup').hidden && !running && !$('confirm').open) close();
});

// With `keep`, what was ticked stays ticked, unless it changed. `restored` was just brought back, so it is not ticked again.
async function reload(keep = false, restored = null) {
  const before = new Map(items.map(i => [i.name, { sha: i.sha, on: ticked.has(i.name) }]));
  draw('Checking worktrees and PRs…', keep && !results);
  try {
    let githubError;
    [{ items, githubError }, { items: deleted }] = await Promise.all([
      getJson('/api/cleanup'),
      getJson('/api/deleted'),
    ]);
    if (githubError) showProblem(`Couldn't load PRs, so some merged branches may be missing: ${githubError}`);
    sort();
    const isTicked = item => {
      if (item.blocked || item.name === restored) return false;
      const earlier = keep && before.get(item.name);
      return earlier?.sha === item.sha ? earlier.on : !item.caution.length;
    };
    ticked = new Set(items.filter(isTicked).map(item => item.name));
  } catch (e) {
    showProblem(`Couldn't load the cleanup: ${e.message}`);
  }
  draw();
}

// ---- Drawing

const ignoredList = selection => nameList(selection.flatMap(item => item.ignored.map(file => `${item.name}: ${file}`)));

const setTicked = (names, on) => {
  for (const name of names) on ? ticked.add(name) : ticked.delete(name);
  draw();
};

function itemRow(item, id) {
  const checkbox = el('input', {
    type: 'checkbox',
    id,
    'aria-label': `Select ${item.name}`,
    disabled: running || Boolean(item.blocked),
    onchange: e => {
      setTicked([item.name], e.target.checked);
      $(id)?.focus();
    },
  });
  checkbox.checked = ticked.has(item.name);
  const link = el(
    'a',
    {
      href: '#branch=' + encodeURIComponent(item.name),
      'data-name': item.name,
      title: `View ${item.name}${item.folder ? ` in ${item.folder}` : ''}`,
    },
    item.name,
  );
  const warning = item.blocked ?? item.caution.join('. '),
    warningClass = item.blocked ? 'locked' : warning ? 'caution' : '';
  return el(
    'tr',
    {},
    el('td', { class: 'tick' }, checkbox),
    el('th', { scope: 'row' }, running ? item.name : link),
    el(
      'td',
      { class: 'why', title: warning },
      el('label', { for: id, class: warningClass }, warning || item.reason),
      item.pr ? [' ', el('a', { href: item.pr.url, target: '_blank', rel: 'noreferrer' }, '#' + item.pr.number)] : '',
    ),
    el('td', { class: 'num' }, age(item.touched)[0]),
    el('td', { class: 'num' }, formatSize(item.size)),
  );
}

const TABLE_HEAD = ['Delete', 'Branch', 'Reason', 'Last activity', 'Size'];
function table(title, rows) {
  if (!rows.length) return '';
  const selectable = rows.filter(item => !item.blocked).map(item => item.name),
    selectedCount = selectable.filter(name => ticked.has(name)).length;
  const selectAll = el('input', {
    type: 'checkbox',
    'aria-label': `Select all: ${title}`,
    disabled: running || !selectable.length,
    onchange: e => setTicked(selectable, e.target.checked),
  });
  selectAll.checked = selectedCount > 0 && selectedCount === selectable.length;
  selectAll.indeterminate = selectedCount > 0 && selectedCount < selectable.length;
  const idPrefix = title.replace(/\W/g, '-');
  return el(
    'section',
    { 'data-group': 'done' },
    el('h2', {}, selectAll, el('span', {}, title), el('span', {}, `${selectedCount} of ${rows.length}`)),
    el(
      'div',
      { class: 'scroll' },
      el(
        'table',
        {},
        el('colgroup', {}, ...TABLE_HEAD.map((_, i) => el('col', { class: 'c' + i }))),
        el('thead', { class: 'hidden' }, el('tr', {}, ...TABLE_HEAD.map(label => el('th', { scope: 'col' }, label)))),
        el('tbody', {}, ...rows.map((item, i) => itemRow(item, `${idPrefix}-${i}`))),
      ),
    ),
  );
}

function sortSwitch() {
  const setOrder = id => {
    order = id;
    sort();
    draw();
    $('cleanup').querySelector(`[data-sort="${id}"]`)?.focus();
  };
  return el(
    'div',
    { class: 'sorts' },
    el('span', { id: 'sort-by' }, 'Sort by'),
    el(
      'div',
      { class: 'switch', role: 'group', 'aria-labelledby': 'sort-by' },
      ...Object.entries(ORDER).map(([id, [label]]) =>
        el('button', { 'aria-pressed': order === id, 'data-sort': id, onclick: () => setOrder(id) }, label),
      ),
    ),
  );
}

function resultBox() {
  if (!results) return '';
  const failed = results.filter(result => !result.ok),
    doneCount = results.length - failed.length;
  return el(
    'div',
    { class: failed.length ? 'result bad' : 'result', role: 'status' },
    el('strong', {}, running ? `Deleting, ${results.length} done` : `Deleted ${doneCount} of ${results.length}`),
    failed.length
      ? el('ul', {}, ...failed.map(({ name, error }) => el('li', {}, el('b', {}, name), `: ${error}`)))
      : '',
  );
}

function selectionCard() {
  const selection = selected(),
    withIgnored = selection.filter(item => item.ignored.length),
    bytes = selection.reduce((n, item) => n + (item.size ?? 0), 0);
  const ignored = el(
    'details',
    {
      open: ignoredOpen,
      ontoggle: e => {
        ignoredOpen = e.target.open;
      },
    },
    el('summary', { class: 'warn' }, `Ignored files in ${count(withIgnored.length, 'worktree')} will be lost`),
    ignoredList(withIgnored),
  );
  return el(
    'div',
    { class: 'card' },
    el('h3', {}, selection.length ? `Selected: ${describe(selection)}` : 'Nothing selected'),
    el(
      'ul',
      {},
      bytes ? el('li', {}, `Frees ${formatSize(bytes)}`) : '',
      el('li', {}, 'Branches can be restored'),
      el('li', {}, "Worktrees can't be restored, but have no uncommitted changes"),
      withIgnored.length ? el('li', {}, ignored) : '',
      el('li', {}, 'Remote branches are kept'),
    ),
    el(
      'button',
      { class: 'act danger', disabled: running || !selection.length, onclick: confirmDelete },
      selection.length ? `Delete ${describe(selection)}` : 'Delete',
    ),
  );
}

const oldEntries = () => deleted.filter(entry => Date.now() - Date.parse(entry.at) > PURGE_DAYS * 86400_000);
function deletedCard() {
  if (!deleted.length) return '';
  return el(
    'div',
    { class: 'card' },
    el('h3', {}, 'Recently deleted'),
    deletedList(deleted, { restore: restoreOne, disabled: running }),
    oldEntries().length
      ? el(
          'button',
          { class: 'act center', disabled: running, onclick: purgeOld },
          `Purge older than ${PURGE_DAYS} days`,
        )
      : '',
    deletedNote(deleted),
  );
}

// `loading` says what is being read. The tables stay on screen meanwhile with `keep`.
function draw(loading, keep) {
  const scroll = window.scrollY,
    [careful, worktrees, branches] = groupItems();
  $('cleanup').replaceChildren(
    el(
      'div',
      { class: 'bar' },
      el('button', { id: 'back', class: 'act', disabled: running, onclick: close }, 'Back'),
      el('h1', { id: 'cleanup-title' }, `Clean up ${page.name}`),
      el('span', { role: 'status' }, loading ?? ''),
      items.length > 1 ? sortSwitch() : '',
      el('div', { class: 'tools' }, keysButton(), themeButton()),
    ),
    resultBox(),
  );
  if (!loading || keep)
    $('cleanup').append(
      el(
        'div',
        { class: 'split' },
        el(
          'div',
          { class: 'column' },
          table('Review first', careful),
          table('Worktrees', worktrees),
          table('Branches without a worktree', branches),
          items.length ? '' : el('p', { class: 'none' }, 'Nothing to clean up.'),
        ),
        el('aside', { class: 'column' }, selectionCard(), deletedCard()),
      ),
    );
  window.scrollTo(0, scroll);
}

// ---- Deleting and restoring

async function confirmDelete() {
  const selection = selected(),
    withIgnored = selection.filter(item => item.ignored.length);
  const ok = await ask(
    `Delete ${describe(selection)}?`,
    "Branches can be restored, worktrees can't. Anything that changed in the meantime is skipped." +
      (withIgnored.length ? ' These ignored files will be lost:' : ''),
    [{ label: `Delete ${describe(selection)}`, value: true, danger: true }],
    withIgnored.length ? ignoredList(withIgnored) : '',
  );
  if (ok) deleteSelected(selection);
}

// The server sends a line for each item when it is done with it.
async function* readResults(response) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let partial = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    const lines = (partial + value).split('\n');
    partial = lines.pop();
    yield lines.filter(Boolean).map(line => JSON.parse(line));
  }
}

async function deleteSelected(selection) {
  running = true;
  results = [];
  showProblem('');
  draw();
  const body = { items: selection.map(({ name, sha, folder, ignored }) => ({ name, sha, folder, ignored })) };
  let lastDraw = 0;
  try {
    for await (const batch of readResults(await request('/api/cleanup', body))) {
      for (const result of batch) {
        if (result.name) results.push(result);
        else showProblem(`Cleanup stopped: ${result.error}`);
      }
      if (Date.now() - lastDraw > REDRAW_EVERY) {
        lastDraw = Date.now();
        draw();
      }
    }
  } catch (e) {
    showProblem(`Cleanup stopped: ${e.message}`);
  }
  running = false;
  await reload(true);
  window.scrollTo(0, 0);
}

async function restoreOne(entry) {
  running = true;
  draw();
  let error = '';
  try {
    const { note } = await (await request('/api/do', { action: 'restore', id: entry.id })).json();
    error = note ?? '';
  } catch (e) {
    error = `Couldn't restore ${entry.branch}: ${e.message}`;
  }
  running = false;
  results = null;
  await reload(true, entry.branch);
  showProblem(error);
}
async function purgeOld() {
  const ok = await ask(
    `Purge ${count(oldEntries().length, 'deleted item')}?`,
    `They were deleted over ${PURGE_DAYS} days ago and can't be restored after this.`,
    [{ label: 'Purge', value: true, danger: true }],
  );
  if (!ok) return;
  running = true;
  draw();
  let error = '';
  try {
    await request('/api/do', { action: 'purge', days: PURGE_DAYS });
  } catch (e) {
    error = `Purge failed: ${e.message}`;
  }
  running = false;
  await reload(true);
  showProblem(error);
}
