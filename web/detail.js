// The page of one branch: opens it, reads it again, and keeps your place while it does.
import { openMenu } from './branch-forms.js';
import { canDiscard, discard, keep } from './detail-actions.js';
import { fillView } from './detail-commits.js';
import { ago, describe, goToNeighbour, loadPart, state, waitUntilIdle } from './detail-state.js';
import { redrawDiff, setSideBySide } from './diff.js';
import { $, el, icon, setTitle, themeButton } from './dom.js';
import { keysButton } from './keys.js';
import { loadPr } from './pull-request.js';
import { settings } from './settings.js';
import { toast } from './ui.js';

export function updatePosition(list, data, item) {
  Object.assign(state.page, { list, data, item });
  const at = list.findIndex(i => i.name === item.name);
  $('place').textContent = `${at + 1} of ${list.length}`;
  $('previous').disabled = at <= 0;
  $('next').disabled = at < 0 || at >= list.length - 1;
}

const READING_LINE = 40; // a file counts as being read when it reaches below this, in pixels from the top
const FOCUSABLE = '.bar :is(button, summary, a), .work :is(button, input, textarea, summary, a, [tabindex])';

let refreshes = 0;
const fingerprint = (item, details) =>
  JSON.stringify([details, item.pr, item.group, item.icon, item.next, item.kept, item.folder, item.missing]);

// The top bar and the left side, still empty.
function createView(item) {
  const buttons = el('div', { class: 'acts' }),
    changes = el('div', { class: 'changes' }, el('p', { class: 'none' }, 'Loading…')),
    files = el('div', { class: 'files' }),
    diff = el('div', { class: 'diff', 'aria-live': 'off' });
  const bar = el(
    'div',
    { class: 'bar' },
    el(
      'button',
      {
        class: 'act',
        title: 'Back (Esc)',
        onclick: () => {
          location.hash = '';
        },
      },
      'Back',
    ),
    el('span', { class: 'tile', title: item.next }, icon(item.icon)),
    el('h1', { class: item.name.length > 12 ? 'long' : '', title: item.name }, item.name),
    el('span', { class: 'reason' }, item.kept ? 'Kept' : state.page.group),
    ago(item.touched),
    buttons,
    el(
      'div',
      { class: 'tools' },
      openMenu(item, state.page.data.tools),
      el(
        'button',
        { class: 'act', title: 'Fetch all remotes and update the PR (R)', onclick: () => state.page.refresh() },
        'Refresh',
      ),
      el(
        'button',
        {
          id: 'previous',
          class: 'act icon-only',
          title: 'Previous branch (←)',
          'aria-label': 'Previous branch',
          onclick: () => goToNeighbour(-1),
        },
        icon('left', 15),
      ),
      el('span', { id: 'place', class: 'place' }),
      el(
        'button',
        {
          id: 'next',
          class: 'act icon-only',
          title: 'Next branch (→)',
          'aria-label': 'Next branch',
          onclick: () => goToNeighbour(1),
        },
        icon('right', 15),
      ),
      keysButton(),
      themeButton(),
    ),
  );
  return {
    bar,
    work: el('div', { class: 'work' }, changes, files, diff),
    boxes: { buttons, changes, files, diff },
    picked: null, // the commit or range it shows
    files: [], // its files, as fileView returns them
    pick: null, // shows another commit or range
    isReady: false,
  };
}

// context: { item, group, list, data, go, refresh }
export function openDetail(context) {
  if (state.shown && state.page?.item.name === context.item.name) {
    Object.assign(state.page, context);
    return refreshDetail();
  }
  return openPage(context);
}
async function openPage(context) {
  state.page = { ...context, details: null, limit: 0, filter: '' };
  const thisVisit = ++state.visit,
    { item } = state.page,
    box = $('detail'),
    view = createView(item);
  state.shown = { work: null, pr: null, prAt: 0 };
  state.picked = null;
  box.dataset.group = item.group;
  box.replaceChildren(view.bar, el('div', { class: 'panes' }, view.work));
  updatePosition(state.page.list, state.page.data, item);
  setTitle(item.name, state.page.data.name);
  window.scrollTo(0, 0);
  showPrPane(item);
  try {
    const details = await loadPart('detail', item);
    if (thisVisit !== state.visit) return;
    state.page.details = details;
    if ((await fillView(view, item, details, showOlder)) && thisVisit === state.visit)
      state.shown.work = fingerprint(item, details);
  } catch (e) {
    if (thisVisit === state.visit)
      view.changes.replaceChildren(el('p', { class: 'warn' }, `Couldn't load this branch: ${e.message}`));
  }
}
export function closeDetail() {
  state.visit++;
  state.page = state.shown = null;
  $('detail').replaceChildren();
}

function showPrPane(item) {
  const panes = document.querySelector('#detail .panes');
  let pane = panes.querySelector('.talk');
  panes.classList.toggle('with-pr', Boolean(item.pr));
  if (pane && pane.dataset.pr !== String(item.pr?.number)) {
    pane.remove();
    pane = null;
    state.shown.pr = null;
  }
  if (!item.pr) return;
  if (!pane) panes.append((pane = el('aside', { class: 'talk', 'data-pr': item.pr.number })));
  loadPr(pane, item, state.visit);
}

const showOlder = limit => {
  state.page.limit = limit;
  refreshDetail({ local: true });
};

// Reads the open branch again, and draws what changed while keeping your place, what you typed and what you ticked.
export async function refreshDetail({ local = false } = {}) {
  const thisRefresh = ++refreshes,
    thisVisit = state.visit,
    { item } = state.page,
    isOutdated = () => thisVisit !== state.visit || thisRefresh !== refreshes;
  if (!local || Date.now() - state.shown.prAt > 15_000) showPrPane(item);
  let details;
  try {
    details = await loadPart('detail', item);
  } catch (e) {
    if (!isOutdated()) toast(`Couldn't refresh ${item.name}: ${e.message}`, { bad: true });
    return;
  }
  if (isOutdated()) return;
  const current = fingerprint(item, details);
  if (current === state.shown.work) {
    state.page.details = details;
    return;
  }
  const view = createView(item),
    pickedBefore = state.picked,
    layoutBefore = settings.sideBySide,
    ok = await fillView(view, item, details, showOlder);
  if (await waitUntilIdle(isOutdated)) return isOutdated() ? undefined : refreshDetail({ local: true });
  if (isOutdated()) return;
  const box = $('detail'),
    position = savePosition(box),
    pickedMeanwhile = state.picked !== pickedBefore && state.picked !== view.picked && state.picked;
  box.dataset.group = item.group;
  box.querySelector('.bar').replaceWith(view.bar);
  box.querySelector('.work').replaceWith(view.work);
  state.page.details = details;
  state.shown.work = ok ? current : null;
  state.shown.files = view.files;
  state.picked = view.picked;
  state.shown.pick = view.pick;
  updatePosition(state.page.list, state.page.data, item);
  if (settings.sideBySide !== layoutBefore) redrawDiff();
  restorePosition(box, position);
  if (pickedMeanwhile) view.pick?.(pickedMeanwhile); // you chose another commit meanwhile
}
const topOf = element => element?.getBoundingClientRect().top;

// What a refresh must not lose: scrolling, open files and menus, checkboxes, and where you were typing.
function savePosition(box) {
  const files = state.shown.files ?? [],
    reading = files.find(file => file.element.getBoundingClientRect().bottom > READING_LINE);
  const active = document.activeElement,
    isTyping = active?.selectionStart != null && active.type !== 'checkbox';
  return {
    picked: state.picked,
    focus: box.contains(active) && !active.closest('.talk') && describe(active),
    selection: isTyping ? [active.selectionStart, active.selectionEnd] : null,
    menus: [...box.querySelectorAll('.bar .menu[open] summary')].map(summary => summary.textContent),
    open: new Map(files.map(file => [file.path, file.element.open])),
    unchecked: new Set(files.filter(file => file.checkbox && !file.checkbox.checked).map(file => file.path)),
    hasCheckboxes: files.some(file => file.checkbox),
    showsAll: files.showsAll,
    scrollY: window.scrollY,
    path: reading?.path,
    top: topOf(reading?.element),
    inner: ['.scopes', '.names', '.about'].map(name => [name, box.querySelector(name)?.scrollTop ?? 0]),
  };
}

function restoreFiles(files, saved) {
  for (const file of files) {
    const open = saved.open.get(file.path);
    if (open === true) file.show();
    else if (open === false) file.element.open = false;
    if (!file.checkbox || !saved.hasCheckboxes) continue;
    // A file that is new since you started choosing is not ticked for you
    if (saved.open.has(file.path)) file.checkbox.checked = !saved.unchecked.has(file.path);
    else if (saved.unchecked.size) file.checkbox.checked = false;
  }
  if (saved.showsAll) files.showAll?.(true);
  files.find(file => file.checkbox)?.checkbox.dispatchEvent(new Event('change'));
}

function restoreScrolling(box, files, saved) {
  for (const [name, top] of saved.inner) {
    const scroller = box.querySelector(name);
    if (scroller) scroller.scrollTop = top;
  }
  window.scrollTo(0, saved.scrollY);
  const reading = saved.scrollY > 0 && files.find(file => file.path === saved.path)?.element.getBoundingClientRect();
  if (!reading) return;
  const top = saved.top < 0 ? Math.max(saved.top, READING_LINE - reading.height) : saved.top;
  window.scrollBy(0, reading.top - top);
}

function restorePosition(box, saved) {
  const files = state.shown.files ?? [];
  if (state.picked === saved.picked) {
    restoreFiles(files, saved);
    restoreScrolling(box, files, saved);
  } else window.scrollTo(0, 0);
  for (const dropdown of box.querySelectorAll('.bar .menu'))
    if (saved.menus.includes(dropdown.querySelector('summary').textContent)) dropdown.open = true;
  if (!saved.focus) return;
  const target = [...box.querySelectorAll(FOCUSABLE)].find(element => describe(element) === saved.focus);
  target?.focus({ preventScroll: true });
  if (saved.selection) target?.setSelectionRange?.(...saved.selection);
}

document.addEventListener('keydown', e => {
  if (
    !state.page ||
    $('confirm').open ||
    e.altKey ||
    e.ctrlKey ||
    e.metaKey ||
    e.shiftKey ||
    /INPUT|TEXTAREA|SELECT/.test(e.target.tagName) ||
    document.querySelector('.menu[open]')
  )
    return;
  const { item, details } = state.page,
    key = e.key.toLowerCase();
  if (/^Arrow(Left|Right)$/.test(e.key) && scrollsSideways(e.target)) return;
  if (e.key === 'ArrowLeft') goToNeighbour(-1);
  else if (e.key === 'ArrowRight') goToNeighbour(1);
  else if (e.key === 'Escape') location.hash = '';
  else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && e.target.closest('.scopes')) {
    const to = e.target[e.key === 'ArrowUp' ? 'previousElementSibling' : 'nextElementSibling'];
    e.preventDefault();
    if (to) {
      to.focus({ preventScroll: true });
      to.scrollIntoView({ block: 'nearest' });
      to.click();
    }
  } else if (e.repeat) return;
  else if (key === 's') setSideBySide(!settings.sideBySide);
  else if (key === 'w') document.querySelector('#space')?.click();
  else if (key === 'e') document.querySelector('#detail .unfold')?.click();
  else if (details && item.group === 'stale' && key === 'k') keep();
  else if (details && canDiscard(item) && key === 'd') discard();
});
// Then ← and → scroll instead of changing the branch.
const scrollsSideways = from => {
  const e = from.closest('.lines, .md pre');
  return e && e.scrollWidth > e.clientWidth;
};
