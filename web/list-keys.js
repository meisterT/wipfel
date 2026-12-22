// The keyboard on the list. It moves through the rows as they are on screen: up and down in reading order,
// left and right to the row beside it.
import { $ } from './dom.js';
import { canDiscard, discard, drawList, goTo, keep, list, rowOf } from './list.js';

const rowsIn = container => [...container.querySelectorAll('.row')];
const topOf = element => element.getBoundingClientRect().top;

function moveTo(row) {
  row?.focus({ preventScroll: true });
  row?.scrollIntoView({ block: 'nearest' });
}

function rowBeside(row, direction) {
  const columns = [...document.querySelectorAll('#main > .column')].filter(column => rowsIn(column).length),
    target = columns[columns.indexOf(row.closest('.column')) + direction],
    distance = other => Math.abs(topOf(other) - topOf(row));
  return target && rowsIn(target).reduce((best, other) => (distance(other) < distance(best) ? other : best));
}

// The row that has the focus, or the one whose details have it.
const currentRow = focused =>
  focused?.classList.contains('row')
    ? focused
    : focused?.closest?.('.detail')?.previousElementSibling?.querySelector('.row');

function closeOrClear(isTyping) {
  if (list.query) {
    list.query = $('search').value = '';
    drawList();
  } else if (list.open && !isTyping) {
    const name = list.open;
    list.open = null;
    drawList();
    rowOf(name)?.focus({ preventScroll: true });
  }
}

function onRowKey(e, row, rows) {
  const item = list.data.items.find(i => i.name === row.dataset.name),
    key = e.key.toLowerCase(),
    index = rows.indexOf(row);
  const moveOn = () => moveTo(rows[index + 1] ?? rows[index - 1]); // ready for the next one
  if (!item) return;
  if (key === 'enter') {
    e.preventDefault();
    goTo(item.name);
  } else if (key === 'd' && canDiscard(item)) {
    moveOn();
    discard(item);
  } else if (key === 'k' && item.group === 'stale') {
    moveOn();
    keep(item);
  }
}

document.addEventListener('keydown', e => {
  if (e.ctrlKey || e.metaKey || e.altKey || $('confirm').open || !list.data || $('main').hidden) return;
  const focused = document.activeElement,
    isTyping = /INPUT|TEXTAREA|SELECT/.test(focused?.tagName),
    hasMenu = Boolean(document.querySelector('.menu[open]'));
  if (e.key === '/' && !isTyping) {
    e.preventDefault();
    $('search').focus();
    return;
  }
  if (focused === $('search') && (e.key === 'ArrowDown' || e.key === 'Enter')) {
    e.preventDefault();
    moveTo(rowsIn($('main'))[0]);
    return;
  }
  if (e.key === 'Escape' && !hasMenu) return closeOrClear(isTyping);
  if (isTyping || hasMenu) return;

  const row = currentRow(focused),
    rows = rowsIn($('main'));
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (row) moveTo(rows[rows.indexOf(row) + (e.key === 'ArrowDown' ? 1 : -1)]);
    else moveTo(rowOf(list.open) ?? rows.find(r => topOf(r) >= 0));
  } else if (row && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    e.preventDefault();
    moveTo(rowBeside(row, e.key === 'ArrowRight' ? 1 : -1));
  } else if (row && focused === row && !e.repeat) onRowKey(e, row, rows);
});
