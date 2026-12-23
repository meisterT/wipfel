// The list of branches: what is in it, its rows, and discarding from it.
import { discardQuietly, perform, restoreQuietly } from './api.js';
import { openMenu } from './branch-forms.js';
import { nextStep } from './detail-actions.js';
import { $, age, count, el, icon } from './dom.js';
import { actionButton, toast } from './ui.js';

// Title, and how many are shown before "Show more".
export const GROUPS = {
  attention: ['Needs attention', Infinity],
  review: ['In review', 50],
  progress: ['In progress', 50],
  stale: ['Stale', 50],
  done: ['Done', 0],
};
// Why a branch is stale, so the long list can be worked through one kind at a time. The first that fits counts.
const STALE_KINDS = [
  ['changed', 'pen', 'Uncommitted', i => i.changed, 'Uncommitted changes'],
  ['merged', 'merge', 'Merged', i => i.pr?.state === 'MERGED', 'PR merged, but the branch has other commits'],
  ['closed', 'cross', 'Closed', i => i.pr?.state === 'CLOSED', 'PR closed without merging'],
  ['open', 'eye', 'Open', i => i.pr, 'PR open'],
  ['local', 'up', 'Unpushed', i => i.unpushed, 'Commits not pushed, no PR'],
  ['pushed', 'branch', 'No PR', () => true, 'Pushed, no PR'],
];
const KEPT = ['kept', 'check', 'Kept', null, 'Hidden from Stale until they change'];
const kindOf = item => (item.kept ? 'kept' : STALE_KINDS.find(([, , , fits]) => fits(item))[0]);

export const list = {
  data: null, // as the server sent it
  query: '',
  worktreesOnly: false,
  staleKind: null, // the one of STALE_KINDS that is shown, or null for all
  open: null, // the name of the row that is unfolded
  opening: null, // the same, while it unfolds
  expanded: new Set(), // the groups shown in full
  // Discarded branches keep their place, with Undo, so nothing moves while you go down the list.
  // They go away when you refresh, open something, or come back to the window.
  // By name: { item, id, at, undoing }, with an id once it is discarded.
  discarded: new Map(),
};
let reload, cleanUp;
export const connectList = actions => ({ reload, cleanUp } = actions);

export const goTo = name => {
  location.hash = 'branch=' + encodeURIComponent(name);
};
export const rowOf = name => document.querySelector(`#main .row[data-name="${CSS.escape(name ?? '')}"]`);

// ---- Which branches are shown

const wordsOf = text => text.toLowerCase().split(/\s+/).filter(Boolean);
const searchText = ({ name, pr, subject }) =>
  `${name} ${pr ? `#${pr.number} ${pr.title} ${pr.author}` : (subject ?? '')}`.toLowerCase();
export function matchingItems() {
  const words = wordsOf(list.query);
  return list.data.items.filter(
    item => (!list.worktreesOnly || item.folder) && words.every(word => searchText(item).includes(word)),
  );
}

export const newest = (a, b) => b.touched - a.touched || (a.name < b.name ? -1 : 1); // never equal, so rows keep their place
export function itemsInGroup(group, items) {
  const isShown = item => (list.staleKind ? kindOf(item) === list.staleKind : !item.kept);
  return items.filter(item => item.group === group && (group !== 'stale' || isShown(item))).sort(newest);
}

// ---- Discard and keep

export const canDiscard = item => !item.remoteOnly && !item.primary;

let pendingJobs = 0;
async function inBackground(work) {
  pendingJobs++;
  drawList();
  try {
    await work();
  } catch (e) {
    toast(e.message, { bad: true });
  }
  pendingJobs--;
  drawList();
  if (!pendingJobs) reload();
}

export function discard(item) {
  if (list.discarded.has(item.name) || !canDiscard(item)) return;
  const entry = { item, id: null, at: 0, undoing: false };
  list.discarded.set(item.name, entry);
  if (list.open === item.name) list.open = null;
  inBackground(async () => {
    try {
      const result = await discardQuietly(item);
      if (result) Object.assign(entry, { id: result.id, at: Date.now() });
    } finally {
      if (!entry.id) list.discarded.delete(item.name);
    }
  });
}

function undoDiscard(entry) {
  entry.undoing = true;
  inBackground(async () => {
    try {
      const { note } = await restoreQuietly(entry.id);
      list.discarded.delete(entry.item.name);
      if (note) toast(note, { bad: true });
    } finally {
      entry.undoing = false;
    }
  });
}

export function forgetDiscarded() {
  if (list.data) list.data.items = list.data.items.filter(item => !list.discarded.get(item.name)?.id);
  for (const [name, entry] of list.discarded) if (entry.id && !entry.undoing) list.discarded.delete(name);
}

export function keep(item) {
  const on = !item.kept;
  perform(
    'keep',
    { name: item.name, on },
    {
      done: on ? `Kept ${item.name} until it changes` : `${item.name} no longer kept`,
      undo: () => perform('keep', { name: item.name, on: !on }, { done: 'Undone' }),
    },
  );
}

// ---- Rows

export const badge = (iconName, text, label) =>
  el('span', { class: 'sig', title: label }, icon(iconName, 12), text, el('span', { class: 'hidden' }, label));

// Without commits of its own, a branch has the subject of someone else's work.
const summaryOf = item => item.pr?.title ?? (item.ahead ? item.subject : null);

function discardedRow(entry) {
  const { item, id, undoing } = entry;
  let status = 'Discarded';
  if (undoing) status = 'Restoring';
  else if (!id) status = 'Discarding';
  else if (item.pr?.state === 'OPEN') status = `Discarded, #${item.pr.number} still open`;
  return el(
    'div',
    { class: 'gone' },
    el('span', { class: 'name', title: item.name }, item.name),
    el('span', {}, status),
    id && !undoing
      ? el('button', { 'aria-label': `Undo discarding ${item.name}`, onclick: () => undoDiscard(entry) }, 'Undo')
      : '',
  );
}

function badges(item) {
  const { pr } = item,
    unpushed = pr ? pr.newer : item.unpushed;
  return [
    item.changed ? badge('pen', String(item.changed), count(item.changed, 'changed file')) : '',
    unpushed && item.group !== 'done'
      ? badge('up', String(unpushed), count(unpushed, 'commit') + (pr ? ' not in the PR' : ' not pushed'))
      : '',
    pr?.behind && pr.state === 'OPEN' ? badge('down', String(pr.behind), count(pr.behind, 'commit') + ' behind') : '',
    pr ? el('span', { class: 'pr' }, '#' + pr.number) : '',
    item.folder ? badge('folder', '', 'Checked out in a worktree') : '',
  ];
}

function toggleRow(item) {
  list.open = list.opening = list.open === item.name ? null : item.name;
  drawList();
  list.opening = null;
}

const RECENCY_CLASSES = { 4: ' today', 1: ' old' };
function rowsFor(item) {
  if (list.discarded.has(item.name)) return [discardedRow(list.discarded.get(item.name))];
  const [ageText, recency] = age(item.touched),
    summary = summaryOf(item),
    isOpen = list.open === item.name;
  const row = el(
    'button',
    {
      class: 'row' + (RECENCY_CLASSES[recency] ?? '') + (item.icon === 'check' ? ' approved' : ''),
      'aria-expanded': isOpen,
      'data-name': item.name,
      title: [item.name, summary].filter(Boolean).join('\n'),
      onclick: () => toggleRow(item),
      ondblclick: () => goTo(item.name),
    },
    el('span', { class: 'tile', title: item.next }, icon(item.icon), el('span', { class: 'hidden' }, item.next)),
    el(
      'span',
      { class: 'what' },
      el('span', { class: 'name' }, item.name),
      summary && !isOpen ? el('span', { class: 'about-it' }, summary) : '',
    ),
    el('span', { class: 'reason' }, item.reason),
    ...badges(item),
    el('span', { class: 'age' }, ageText),
  );
  const discardButton = el(
    'button',
    {
      class: 'toss',
      tabindex: '-1',
      'aria-label': `Discard ${item.name}`,
      title: 'Discard (D)',
      onclick: () => discard(item),
    },
    icon('cross', 13),
  );
  const entry = el('div', { class: 'entry' }, row, canDiscard(item) ? discardButton : '');
  return isOpen ? [entry, rowDetails(item)] : [entry];
}

function rowDetails(item) {
  const { pr } = item,
    isStale = item.group === 'stale';
  const next = nextStep(item),
    nextIsMain = Boolean(next) && !isStale; // it comes first when it can be done from here
  const nextButton = next && actionButton(next.label, next.run, { title: next.title, isMain: nextIsMain }),
    link = el(
      'a',
      { class: nextIsMain ? 'act' : 'act main', href: '#branch=' + encodeURIComponent(item.name) },
      'View diff',
    );
  let folder = item.remoteOnly ? 'Remote only' : 'No worktree';
  if (item.folder) folder = item.folder + (item.missing ? ' (missing)' : '');
  return el(
    'div',
    { class: list.opening === item.name ? 'detail opening' : 'detail' },
    el('p', { class: 'next' }, item.next),
    el('p', {}, pr ? pr.title + (pr.author ? `, by ${pr.author}` : '') : (summaryOf(item) ?? '')),
    el('p', { class: 'path' }, folder),
    el(
      'div',
      { class: 'actions' },
      ...(nextIsMain ? [nextButton, link] : [link, nextButton]),
      pr ? el('a', { class: 'act', href: pr.url, target: '_blank', rel: 'noreferrer' }, 'View PR') : '',
      openMenu(item, list.data.tools),
      isStale
        ? actionButton(item.kept ? 'Unkeep' : 'Keep', () => keep(item), {
            title: item.kept ? 'Show in Stale again (K)' : 'Hide from Stale until it changes (K)',
          })
        : '',
      canDiscard(item) ? actionButton('Discard', () => discard(item), { title: 'Discard (D)', iconName: 'cross' }) : '',
    ),
  );
}

// ---- Groups

export function drawList() {
  if (!list.data) return;
  const focused = document.activeElement?.dataset?.name,
    items = matchingItems();
  for (const section of document.querySelectorAll('#main [data-group]')) drawGroup(section, items);
  if (focused) rowOf(focused)?.focus();
}

function drawGroup(section, matching) {
  const { group } = section.dataset,
    [title, limit] = GROUPS[group],
    items = itemsInGroup(group, matching),
    isExpanded = list.expanded.has(group);
  // A filtered list is shown in full
  const isSearching = wordsOf(list.query).length > 0,
    isFiltered = isSearching || list.worktreesOnly || Boolean(group === 'stale' && list.staleKind);
  const total = items.filter(item => !list.discarded.has(item.name)).length;
  const toggle = label =>
    el(
      'button',
      {
        class: 'more',
        onclick: () => {
          if (isExpanded) list.expanded.delete(group);
          else list.expanded.add(group);
          drawList();
        },
      },
      label,
    );

  if (group === 'done') {
    const showsAll = isExpanded || isSearching,
      rows = showsAll ? items.flatMap(rowsFor) : [];
    section.replaceChildren(
      el(
        'div',
        { class: 'finished' },
        el('h2', { class: 'hidden' }, title),
        icon('merge', 16),
        el('strong', {}, `Done ${total}`),
        el('span', {}, 'Merged or no commits'),
        items.length && !isSearching ? toggle(showsAll ? 'Hide' : 'Show') : '',
        actionButton('Clean up', cleanUp, { isMain: true }),
      ),
      ...rows,
    );
    return;
  }

  const shown = isExpanded || isFiltered ? items : items.slice(0, limit),
    hiddenCount = items.length - shown.length;
  let footer = '';
  if (hiddenCount) footer = toggle(`Show ${hiddenCount} more`);
  else if (isExpanded && !isFiltered && items.length > limit) footer = toggle('Show fewer');
  section.replaceChildren(
    el('h2', {}, el('span', {}, title), el('span', {}, String(total))),
    group === 'stale' ? staleFilter(matching) : '',
    ...shown.flatMap(rowsFor),
    items.length ? '' : el('p', { class: 'none' }, isSearching ? 'No matches' : 'None'),
    footer,
  );
}

function staleFilter(matching) {
  const stale = matching.filter(item => item.group === 'stale' && !list.discarded.has(item.name));
  const kinds = [...STALE_KINDS, KEPT]
    .map(([id, iconName, label, , title]) => {
      const n = stale.filter(item => kindOf(item) === id).length;
      return { id, iconName, label, title, n };
    })
    .filter(kind => kind.n || list.staleKind === kind.id);
  if (kinds.length < 2 && !list.staleKind) return '';
  const select = id => {
    list.staleKind = list.staleKind === id ? null : id;
    drawList();
    document.querySelector(`[data-chip="${id}"]`)?.focus();
  };
  return el(
    'div',
    { class: 'chips', role: 'group', 'aria-label': 'Filter stale branches' },
    ...kinds.map(({ id, iconName, label, title, n }) =>
      el(
        'button',
        {
          class: id === 'kept' ? 'chip apart' : 'chip',
          title,
          'aria-pressed': list.staleKind === id,
          'data-chip': id,
          onclick: () => select(id),
        },
        icon(iconName, 12),
        label,
        el('b', {}, String(n)),
      ),
    ),
  );
}

$('search').addEventListener('input', e => {
  list.query = e.target.value;
  drawList();
});
for (const id of ['all', 'folders'])
  $(id).addEventListener('click', () => {
    list.worktreesOnly = id === 'folders';
    $('all').setAttribute('aria-pressed', !list.worktreesOnly);
    $('folders').setAttribute('aria-pressed', list.worktreesOnly);
    drawList();
  });
