// One changed file: its row in the list of files, and its diff, which is only drawn once the file is opened.
import { setViewed } from './api.js';
import { loadPart } from './detail-state.js';
import { endsHere, hiddenAbove, hunkRows, matchesFile, showAbove, showBelow, withoutSpace } from './diff-lines.js';
import { count, el, icon } from './dom.js';
import { settings } from './settings.js';
import { toast } from './ui.js';

const MORE_LINES = 20; // shown at a time around a change
export const wideScreen = matchMedia('(min-width: 900px)');

const hasOneSide = file => file.status === 'added' || file.status === 'deleted';
const usesTwoColumns = file => settings.sideBySide && wideScreen.matches && !hasOneSide(file);

// The lines of the diff, with buttons that show unchanged lines around them.
// `source` is { item, scope }: where the diff came from, to read more lines of the file.
function fileLines(file, lineCount, source) {
  const element = el('div', {
    class: 'lines',
    tabindex: '0',
    role: 'region',
    'aria-label': `Changes in ${file.path}`,
    // Selecting text stays on the side where it began
    onmousedown: e => {
      const side = e.target.closest('code')?.classList;
      element.dataset.select = side?.contains('old') ? 'old' : side?.contains('new') ? 'new' : '';
    },
  });

  // There are two versions: all changes, and those that are more than whitespace. `ended` is set when the last line is shown.
  const all = { hunks: file.hunks, saved: 0, ended: false };
  let trimmed = null;
  const current = () => {
    if (!settings.ignoreSpace || !lineCount) return all;
    if (!trimmed) {
      const { hunks, saved, last } = withoutSpace(file.hunks);
      trimmed = { hunks, saved, ended: last && (all.ended || endsHere(file.hunks.at(-1))) };
    }
    return trimmed;
  };

  const canShowMore = lineCount && !file.cut && !hasOneSide(file);
  let text = null; // the lines of the whole file, once they were needed
  async function showMore(addLines) {
    if (!text) {
      const query = `&scope=${source.scope}&path=${encodeURIComponent(file.path)}`;
      let lines;
      try {
        ({ lines } = await loadPart('lines', source.item, query));
      } catch (e) {
        return toast(`Couldn't load ${file.path}: ${e.message}`, { bad: true });
      }
      if (!matchesFile(file.hunks, lines))
        return toast(`${file.path} has changed. Refresh and try again.`, { bad: true });
      text = lines;
    }
    addLines(current());
    element.replaceChildren();
    draw();
  }
  const moreButton = (label, addLines) =>
    el('button', { class: 'reveal', title: 'Show unchanged lines', onclick: () => showMore(addLines) }, label);
  const moreAbove = (hunks, index) => {
    const n = canShowMore ? hiddenAbove(hunks, index) : 0;
    if (n <= 0) return '';
    const label = n > MORE_LINES ? `Show ${MORE_LINES} more lines` : `Show ${count(n, 'more line')}`;
    return moreButton(label, () => showAbove(hunks, index, text, MORE_LINES));
  };
  const moreBelow = () => {
    const button = moreButton(`Show ${MORE_LINES} more lines`, version => {
      version.ended = showBelow(version.hunks, text, MORE_LINES) <= 0;
    });
    const code = el('code', { class: 'wide' }, button);
    return usesTwoColumns(file)
      ? el('div', { class: 'pair hunk' }, el('i'), code)
      : el('div', { class: 'line hunk' }, el('i'), el('i'), code);
  };

  const note = () => {
    if (lineCount) return current().hunks.length ? '' : 'Only whitespace changes';
    return file.note ?? (file.status === 'renamed' ? 'Renamed, no changes' : 'No text changes');
  };
  function draw() {
    if (element.childNodes.length) return;
    const { hunks, ended } = current(),
      notes = [file.cut ? `${count(file.cut, 'more line')} not shown` : '', note()].filter(Boolean);
    element.append(
      ...hunks.flatMap((hunk, index) => hunkRows(hunk, file, usesTwoColumns(file), moreAbove(hunks, index))),
      canShowMore && hunks.length && !ended && !endsHere(hunks.at(-1)) ? moreBelow() : '',
      ...notes.map(line => el('p', { class: 'none' }, line)),
    );
  }

  return { element, draw, clear: () => element.replaceChildren(), hiddenChanges: () => current().saved };
}

// Returns what the list of files needs of it:
//   path, lineCount, added, deleted, viewed
//   element, row           the file with its diff, and its entry in the list of files
//   lines                  the element that holds the lines
//   matches                whether the filter shows it
//   show(), redraw(), updateCounts()
export function fileView(file, { source, onToggle, onViewed }) {
  const lineCount = file.hunks.reduce((n, hunk) => n + hunk.lines.length, 0),
    lines = fileLines(file, lineCount, source);
  const nameStart = file.path.lastIndexOf('/') + 1,
    folder = file.path.slice(0, nameStart),
    name = file.path.slice(nameStart);
  const counts = [el('span', { class: 'stat' }), el('span', { class: 'stat' })];

  const view = {
    path: file.path,
    lineCount,
    lines: lines.element,
    matches: true,
    show() {
      lines.draw();
      view.element.open = true;
    },
    redraw() {
      lines.clear();
      if (view.element.open) lines.draw();
    },
    updateCounts() {
      view.added = file.add - lines.hiddenChanges();
      view.deleted = file.del - lines.hiddenChanges();
      for (const element of counts)
        element.replaceChildren(
          ...(view.added ? [el('b', { class: 'plus' }, '+' + view.added)] : []),
          ...(view.deleted ? [el('b', { class: 'minus' }, '−' + view.deleted)] : []),
        );
    },
  };

  // A viewed file is closed. That is remembered until its changes are different.
  const viewedButton = file.id
    ? el('button', { class: 'viewed', title: 'Mark as viewed', onclick: toggleViewed }, icon('check', 12), 'Viewed')
    : '';
  function markViewed(on) {
    view.viewed = on;
    if (viewedButton) viewedButton.setAttribute('aria-pressed', on);
    view.row.classList.toggle('seen', on);
  }
  async function toggleViewed() {
    const on = !view.viewed;
    markViewed(on);
    view.element.open = !on;
    if (!on) lines.draw();
    onViewed();
    try {
      await setViewed(file.id, on);
    } catch (e) {
      markViewed(!on);
      onViewed();
      toast(`Couldn't save: ${e.message}`, { bad: true });
    }
  }

  const status = file.from ? `from ${file.from}` : file.status === 'changed' ? '' : file.status;
  view.element = el(
    'details',
    {
      class: 'file',
      ontoggle: () => {
        if (view.element.open) lines.draw();
        onToggle();
      },
    },
    el(
      'summary',
      {},
      el('span', { class: 'path' }, el('span', {}, folder), el('strong', {}, name)),
      status ? el('span', { class: 'from' }, status) : '',
      counts[0],
      viewedButton,
    ),
    lines.element,
  );
  view.row = el(
    'button',
    {
      class: 'scope',
      title: file.path,
      onclick: () => {
        view.show();
        view.element.scrollIntoView({ block: 'start' });
      },
    },
    el(
      'span',
      { class: 'name' },
      el('span', { class: 'base' }, name),
      folder ? el('span', { class: 'dir' }, el('bdi', {}, folder.slice(0, -1))) : '',
    ),
    icon('check', 12),
    counts[1],
  );
  markViewed(Boolean(file.viewed));
  view.updateCounts();
  return view;
}
