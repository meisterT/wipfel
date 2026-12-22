// The changed files: the list on the left with its buttons, and the diffs.
import { commitForm } from './commit-form.js';
import { state } from './detail-state.js';
import { fileView, wideScreen } from './diff-file.js';
import { findLine } from './diff-lines.js';
import { count, el, icon } from './dom.js';
import { saveSetting, settings } from './settings.js';
import { toast } from './ui.js';

const MAX_FILES = 300; // a longer list is shown on request
const MAX_OPEN_LINES = 2500; // open files until this many lines are on screen, the rest open on click
const LINES_AT_ONCE = 2000; // drawn in one go when all files are opened
const READING_LINE = 40; // a file counts as being read when it reaches below this, in pixels from the top

// Draws the diff on screen again, after a setting changed.
export let redrawDiff = () => {};
wideScreen.addEventListener('change', () => redrawDiff());
export function setSideBySide(on) {
  saveSetting('sideBySide', on);
  redrawDiff();
}

// Goes to a line in the changes of the pull request.
export async function showInDiff(path, line, side) {
  const { details } = state.page;
  if (!details) return;
  const scope = details.prDiffers ? 'pr' : 'branch';
  if (state.picked !== scope && !(await state.shown.pick?.(scope)))
    return toast("This branch doesn't have the PR's changes", { bad: true });
  const file = state.shown.files?.find(f => f.path === path);
  if (!file) return toast(`${path} isn't in the diff`, { bad: true });
  if (!file.element.isConnected) state.shown.files.showAll();
  file.show();
  const row = line && findLine(file.lines, line, side);
  (row ?? file.element).scrollIntoView({ block: row ? 'center' : 'start' });
  if (!row) {
    if (line) toast(`Line ${line} isn't in the diff`);
    return;
  }
  for (const other of document.querySelectorAll('.found')) other.classList.remove('found');
  row.classList.add('found');
}

// The pull request takes room that side by side can use.
function prToggle() {
  const button = el('button', {
    class: 'act small',
    onclick: () => {
      saveSetting('prHidden', !settings.prHidden);
      update();
    },
  });
  const update = () => {
    button.textContent = settings.prHidden ? 'Show PR' : 'Hide PR';
    button.title = `#${state.page.item.pr.number}: description, checks and comments`;
    document.querySelector('.panes').classList.toggle('no-pr', settings.prHidden);
  };
  update();
  return button;
}

// Opens or closes all files. Many files are drawn bit by bit, so the page stays usable.
function expandButton(files) {
  let runs = 0; // a second click stops the first
  const button = el('button', { class: 'act small unfold', onclick: toggleAll }),
    onScreen = () => files.filter(file => file.element.isConnected);
  async function toggleAll() {
    const run = ++runs,
      closed = onScreen().filter(file => !file.element.open);
    if (!closed.length) {
      for (const file of onScreen()) file.element.open = false;
      return;
    }
    let drawn = 0;
    for (const file of closed) {
      if (file.element.open) continue;
      file.show();
      drawn += file.lineCount;
      if (drawn > LINES_AT_ONCE) {
        drawn = 0;
        await new Promise(resolve => setTimeout(resolve));
        if (run !== runs || !button.isConnected) return;
      }
    }
  }
  const update = () => {
    const text = onScreen().some(file => !file.element.open) ? 'Expand all' : 'Collapse all';
    if (button.textContent === text) return;
    button.textContent = text;
    button.title = `${text} files (E)`;
  };
  return { button, update };
}

function layoutSwitch() {
  const options = [
    [false, 'rows', 'Unified'],
    [true, 'columns', 'Side by side'],
  ];
  const buttons = options.map(([on, iconName, label]) =>
    el('button', { onclick: () => setSideBySide(on) }, icon(iconName), label),
  );
  const update = () =>
    buttons.forEach((button, i) => button.setAttribute('aria-pressed', options[i][0] === settings.sideBySide));
  const element = el(
    'div',
    { class: 'switch', role: 'group', 'aria-label': 'Diff layout', title: 'Toggle (S)' },
    ...buttons,
  );
  return { element, update };
}

// Fills `listBox` with the names of the files and `diffBox` with their diffs, and returns the views of the files.
// `commit` is { item, details } when these files can be committed. `source` says where the diff came from.
export function showDiff(files, { listBox, diffBox, commit, source }) {
  if (!files.length) {
    diffBox.replaceChildren(el('p', { class: 'none' }, 'No changes.'));
    return [];
  }
  const views = files.map(file =>
    fileView(file, { source, onToggle: () => expand?.update(), onViewed: updateViewedCount }),
  );
  const expand = files.length > 1 ? expandButton(views) : null,
    layout = layoutSwitch();

  let openLines = 0;
  for (const view of views) {
    if (view.viewed || openLines + view.lineCount > MAX_OPEN_LINES) continue;
    openLines += view.lineCount;
    view.show();
  }

  const selectAll = commit && el('input', { type: 'checkbox', 'aria-label': 'Commit all files' });
  if (commit) files.forEach((file, i) => addCheckbox(views[i], file, commit.item));

  const spaceButton = el(
    'button',
    {
      class: 'act small',
      title: 'Hide changes that only differ in whitespace (W)',
      id: 'space',
      onclick: () => {
        saveSetting('ignoreSpace', !settings.ignoreSpace);
        for (const view of views) view.updateCounts();
        redrawDiff();
      },
    },
    'Ignore whitespace',
  );
  const totals = el('span', { class: 'stat' }),
    viewedCount = el('span', { class: 'none' });
  function updateBar() {
    const sum = key => views.reduce((n, view) => n + view[key], 0);
    layout.update();
    spaceButton.setAttribute('aria-pressed', settings.ignoreSpace);
    totals.replaceChildren(
      el('b', { class: 'plus' }, '+' + sum('added')),
      el('b', { class: 'minus' }, '−' + sum('deleted')),
    );
  }
  function updateViewedCount() {
    const n = views.filter(view => view.viewed).length;
    viewedCount.textContent = n ? `${n} viewed` : '';
  }
  updateBar();
  updateViewedCount();

  redrawDiff = () => {
    if (!diffBox.isConnected) return;
    const box = view => view.element.getBoundingClientRect(),
      reading = views.find(view => view.element.isConnected && box(view).bottom > READING_LINE),
      top = reading && box(reading).top;
    updateBar();
    for (const view of views) view.redraw();
    // Keep the file you were reading where it is
    if (reading && top < 0) window.scrollBy(0, box(reading).top - Math.max(top, READING_LINE - box(reading).height));
  };

  // The files on screen: those that match the filter, and at first not more than MAX_FILES of them.
  const names = el('div', { class: 'names' }),
    remaining = el('p', { class: 'none older rest' });
  const setFilter = text => {
    state.page.filter = text;
    placeFiles();
  };
  const filter = files.length > 8 ? filterInput(setFilter) : null;
  function placeFiles() {
    const words = (filter?.value ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    for (const view of views) view.matches = words.every(word => view.path.toLowerCase().includes(word));
    const found = views.filter(view => view.matches),
      placed = views.showsAll ? found : found.slice(0, MAX_FILES);
    names.replaceChildren(...placed.map(view => view.row));
    diffBox.replaceChildren(
      ...(placed.length ? placed.map(view => view.element) : [el('p', { class: 'none' }, 'No matches')]),
    );
    remaining.hidden = placed.length === found.length;
    remaining.replaceChildren(
      `Showing ${placed.length} of ${found.length} files`,
      el('button', { class: 'act small', onclick: () => views.showAll(true) }, 'Show all'),
    );
    views.updateForm?.();
    expand?.update();
  }
  views.showsAll = false;
  views.showAll = keepFilter => {
    views.showsAll = true;
    if (filter && !keepFilter) filter.value = state.page.filter = '';
    placeFiles();
  };

  listBox.replaceChildren(
    commit ? commitForm(commit, views, selectAll) : '',
    el(
      'div',
      { class: 'filebar' },
      el('h2', {}, selectAll, el('span', {}, count(files.length, 'file')), totals, viewedCount),
      filter,
      expand?.button,
      spaceButton,
      wideScreen.matches ? layout.element : '',
      state.page.item.pr ? prToggle() : '',
    ),
    names,
    remaining,
  );
  placeFiles();
  return views;
}

function addCheckbox(view, file, item) {
  view.checkbox = el('input', { type: 'checkbox', 'aria-label': `Commit ${file.path}` });
  view.checkbox.checked = !(item.longLived && file.untracked); // main often has files lying around that nobody means to commit
  view.row = el('div', { class: 'pick' }, view.checkbox, view.row);
  view.paths = file.from ? [file.path, file.from] : [file.path];
}

function filterInput(onChange) {
  const input = el('input', {
    type: 'search',
    class: 'filter',
    placeholder: 'Filter files',
    'aria-label': 'Filter files',
    autocomplete: 'off',
    value: state.page.filter,
    oninput: () => onChange(input.value),
    onkeydown: e => {
      if (e.key !== 'Escape' || !input.value) return;
      e.preventDefault();
      e.stopPropagation();
      input.value = '';
      onChange('');
    },
  });
  return input;
}
