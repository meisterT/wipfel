// Starts the page: loads the list, shows the branch in the address, and handles the buttons at the top.
import { connect, getJson, perform } from './api.js';
import { newBranchForm, remoteBranchDialog } from './branch-forms.js';
import { backToCleanup, cleanupNames, openCleanup } from './cleanup.js';
import { openDeleted } from './deleted.js';
import { setRepo } from './detail-state.js';
import { closeDetail, openDetail, refreshDetail, updatePosition } from './detail.js';
import { $, age, count, el, icon, setTitle, themeButton } from './dom.js';
import { keysButton, showKeys } from './keys.js';
import './list-keys.js';
import {
  badge,
  connectList,
  drawList,
  forgetDiscarded,
  goTo,
  GROUPS,
  itemsInGroup,
  list,
  matchingItems,
  newest,
  rowOf,
} from './list.js';
import { toast } from './ui.js';

const DAY = 24 * 3600_000;
const RELOAD_AFTER = 20_000; // coming back to the window reads everything again after this long

// ---- The address says which branch is open, so Back, reload and links work.

let listScroll = 0;
let cleanupList = null; // the names in Clean up, when the open branch was opened from there
let repoChanged = false; // since then

// Null on the list. A broken address is kept as it is, so it can be named as not found.
function branchInHash() {
  if (!location.hash.startsWith('#branch=')) return null;
  const name = location.hash.slice('#branch='.length);
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}
const findItem = (data, name) => [...data.items, ...data.longLived].find(item => item.name === name);

// The branches that Previous and Next go through.
function listAround(item) {
  const { items, longLived } = list.data;
  if (item.longLived) return longLived;
  if (cleanupList) {
    const inCleanup = cleanupList.map(name => items.find(i => i.name === name)).filter(Boolean);
    if (inCleanup.includes(item)) return inCleanup;
  }
  const isThere = i => !list.discarded.has(i.name),
    shown = itemsInGroup(item.group, matchingItems()).filter(isThere);
  if (shown.includes(item)) return shown;
  return items.filter(i => isThere(i) && i.group === item.group && i.kept === item.kept).sort(newest);
}

function route() {
  if (!list.data) return;
  if (location.hash) forgetDiscarded();
  const name = branchInHash(),
    item = name && findItem(list.data, name),
    wasOpen = !$('detail').hidden;
  if (name && !item) {
    toast(`Branch ${name} not found`);
    history.replaceState(null, '', location.pathname);
  }
  if (!item && !wasOpen) return;
  if (item && !wasOpen) {
    listScroll = window.scrollY;
    cleanupList = $('cleanup').hidden ? null : cleanupNames();
    repoChanged = false;
  }
  for (const id of ['top', 'main']) $(id).hidden = Boolean(item || cleanupList);
  $('detail').hidden = !item;
  $('cleanup').hidden = true;

  if (item) {
    list.open = item.name;
    openDetail({
      item,
      group: item.longLived ? '' : GROUPS[item.group][0],
      list: listAround(item),
      data: list.data,
      go: goTo,
      refresh,
    });
    return;
  }
  closeDetail();
  if (cleanupList) {
    cleanupList = null;
    backToCleanup(list.open, repoChanged);
    return;
  }
  setTitle(list.data.name);
  drawList();
  window.scrollTo(0, listScroll);
  rowOf(list.open)?.focus({ preventScroll: true });
}
window.addEventListener('hashchange', route);

// ---- The top of the list

function clockOrAge(at) {
  if (Date.now() - at >= DAY / 2) return `${age(at / 1000)[0]} ago`;
  return `at ${new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

function drawFetched(data) {
  const ago = data.fetchedAt ? age(data.fetchedAt / 1000)[0] : null;
  let text = '';
  if (data.updating) text = 'Updating PRs…';
  else if (ago) text = ago === 'now' ? 'Just fetched' : `Fetched ${ago} ago`;
  const lines = [count(data.items.filter(item => item.branch).length, 'branch', 'branches')];
  if (data.githubAt) lines.push(`PRs updated ${clockOrAge(data.githubAt)}`);
  $('info').textContent = text;
  $('info').title = lines.join('\n');
  $('info').classList.toggle('old', Boolean(ago) && !data.updating && Date.now() - data.fetchedAt > DAY);
}

function longLivedLink({ name, changed, behindOrigin, next }) {
  const title = ['Main or release branch'];
  if (changed) title.push(count(changed, 'changed file'));
  else if (next) title.push(next.toLowerCase());
  return el(
    'a',
    { class: 'chip', href: '#branch=' + encodeURIComponent(name), title: title.join(', ') },
    icon('branch', 12),
    name,
    behindOrigin ? badge('down', String(behindOrigin), count(behindOrigin, 'commit') + ' behind origin') : '',
    changed ? badge('pen', String(changed), count(changed, 'changed file')) : '',
  );
}

function drawTop(data) {
  let error = '';
  if (data.githubError) error = `Couldn't ${data.githubAt ? 'update' : 'load'} PRs: ${data.githubError}`;
  else if (data.githubMissing) error = `Some PR data is missing: ${data.githubMissing}`;
  $('error').hidden = !error;
  $('error').textContent = error;
  $('repo').textContent = data.name;
  $('folders').textContent = `Worktrees ${data.items.filter(item => item.folder).length}`;
  $('kept').replaceChildren(...data.longLived.map(longLivedLink));
  $('deleted').hidden = !data.deleted;
  $('deleted').textContent = `Recently deleted (${data.deleted})`;
  drawFetched(data);
}

// ---- Loading

let loadCount = 0;
let loadedAt = 0;
let isFetching = false;
const isEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Discarded branches stay in the list until they are forgotten.
function addDiscarded(data, startedAt) {
  for (const [name, entry] of list.discarded) {
    if (!data.items.some(item => item.name === name)) data.items.push(entry.item);
    else if (entry.id && !entry.undoing && entry.at < startedAt) list.discarded.delete(name); // made again somewhere else
  }
}

function showLoaded(data, before, { reopen, settled }) {
  // When nothing is new, an open menu survives
  if (!before || !settled || !isEqual([before.items, before.longLived], [data.items, data.longLived])) drawList();
  const wasOpen = !$('detail').hidden,
    open = wasOpen && findItem(data, branchInHash());
  // An open branch is only read again when its own pull request changed
  const relevant = item => item && [item.pr, item.group, item.next, item.kept];
  if (open && settled) reopen = !isEqual(relevant(findItem(before, branchInHash())), relevant(open));
  if (open && !reopen) updatePosition(listAround(open), data, open);
  else if (location.hash || wasOpen) route();
}

// The server answers with the pull requests it knows, and `settled` then waits for newer ones.
async function load(refresh, { quiet = false, reopen = true, settled = false } = {}) {
  const thisLoad = ++loadCount,
    startedAt = Date.now();
  if (!quiet) {
    $('main').setAttribute('aria-busy', 'true');
    $('refresh').disabled = true;
  }
  const query = refresh ? '?refresh=1' : settled ? '?settled=1' : '';
  try {
    const data = await getJson('/api/branches' + query);
    if (thisLoad !== loadCount) return;
    const before = list.data;
    list.data = data;
    loadedAt = Date.now();
    connect({ token: data.token, reload });
    setRepo(data);
    if ($('detail').hidden) setTitle(data.name);
    drawTop(data);
    addDiscarded(data, startedAt);
    showLoaded(data, before, { reopen, settled });
  } catch (e) {
    $('error').hidden = false;
    $('error').textContent = `Couldn't load the repo: ${e.message}`;
  }
  if (thisLoad !== loadCount) return;
  $('main').setAttribute('aria-busy', 'false');
  if (!isFetching) $('refresh').disabled = false;
  if (!settled && list.data?.updating) load(false, { quiet: true, settled: true });
}

function reload(reopen) {
  repoChanged = true;
  return load(isFetching, { quiet: true, reopen });
}

async function refresh() {
  if (isFetching || !list.data) return;
  forgetDiscarded();
  isFetching = true;
  $('refresh').disabled = true;
  if (!(await perform('fetch', {}, { busy: 'Fetching…', done: 'Up to date', failed: 'Fetch failed:' })))
    await load(true);
  isFetching = false;
  $('refresh').disabled = false;
}

// Other programs change the repo too, so it is read again when you come back.
let lastLook = 0;
window.addEventListener('focus', () => {
  if (!list.data || !$('cleanup').hidden || document.body.classList.contains('working')) return;
  const isOpen = !$('detail').hidden;
  if (!isOpen && $('confirm').open) return;
  if (Date.now() - loadedAt > RELOAD_AFTER) {
    if (!isOpen) forgetDiscarded();
    load(false, { quiet: true });
  } else if (isOpen && Date.now() - lastLook > 2000) {
    lastLook = Date.now();
    refreshDetail({ local: true });
  }
});

// ---- Buttons and keys

connectList({
  reload: () => load(false, { quiet: true, reopen: false }),
  cleanUp: () => {
    forgetDiscarded();
    openCleanup({ name: list.data.name, done: () => load() });
  },
});
$('refresh').addEventListener('click', refresh);
$('deleted').addEventListener('click', openDeleted);
$('remote').addEventListener('click', () => list.data && remoteBranchDialog(list.data, goTo));
$('new').addEventListener('click', () => list.data && newBranchForm(list.data, goTo));
$('keys').replaceWith(keysButton());
$('theme').replaceWith(themeButton());

document.addEventListener('keydown', e => {
  if (e.ctrlKey || e.metaKey || e.altKey || $('confirm').open || !list.data) return;
  if (/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) return;
  if (e.key === '?') {
    e.preventDefault();
    showKeys();
  } else if (e.key.toLowerCase() === 'r' && !e.repeat && $('cleanup').hidden) refresh();
});

// While this is connected, wipfel knows that the page is open. It stops when its last window is closed.
(function stayConnected() {
  const isApp = matchMedia('(display-mode: standalone)').matches,
    socket = new WebSocket(`ws://${location.host}/api/page${isApp ? '?window' : ''}`);
  const tellVisibility = () => {
    if (socket.readyState === WebSocket.OPEN) socket.send(document.hidden ? 'h' : 'v');
  };
  socket.addEventListener('open', tellVisibility);
  document.addEventListener('visibilitychange', tellVisibility);
  socket.addEventListener('close', () => {
    document.removeEventListener('visibilitychange', tellVisibility);
    setTimeout(stayConnected, 2000); // wipfel may be started again
  });
})();

load();
