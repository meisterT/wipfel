// What the parts of the branch page share.
import { getJson } from './api.js';
import { $, age, el } from './dom.js';

export const state = {
  repo: null, // what the list last read, also when no branch is open
  page: null, // the open branch: { item, group, list, data, details, limit, filter, go, refresh }
  visit: 0, // counts the branches opened, so that an answer for an earlier one is dropped
  shown: null, // what the page was drawn from, so that a refresh only draws what changed
  picked: null, // the commit or range on screen
  reworded: null, // the commit to show again after its message changed
};

export const drafts = new Map(); // text typed but not sent, so it survives going to another page
export const setRepo = data => {
  state.repo = data;
};

export async function loadPart(what, item, more = '') {
  if (what === 'detail' && state.page?.limit) more += `&limit=${state.page.limit}`;
  return getJson(`/api/${what}?name=${encodeURIComponent(item.name)}${more}`);
}
export const ago = at => el('span', { class: 'age', title: new Date(at * 1000).toLocaleString() }, age(at)[0]);
export const link = (url, text) => (url ? el('a', { href: url, target: '_blank', rel: 'noreferrer' }, text) : text);
export function draftBox(key, props) {
  const box = el('textarea', {
    ...props,
    oninput: () => {
      drafts.set(key, box.value);
    },
  });
  box.value = drafts.get(key) ?? '';
  return box;
}

// `list` is the group as shown, for Previous and Next.
const neighbourOf = offset => state.page.list[state.page.list.findIndex(i => i.name === state.page.item.name) + offset];
export const goToNeighbour = offset => {
  const target = state.page.list.some(i => i.name === state.page.item.name) && neighbourOf(offset);
  if (target) state.page.go(target.name);
};

// Nothing may be redrawn under your hands: while a button is held down, text is selected, or a dialog is open.
let pointerDown = false;
addEventListener(
  'pointerdown',
  () => {
    pointerDown = true;
  },
  true,
);
for (const e of ['pointerup', 'pointercancel', 'blur'])
  addEventListener(
    e,
    () => {
      pointerDown = false;
    },
    true,
  );
const isInteracting = () => {
  const s = getSelection();
  return pointerDown || $('confirm').open || (!s.isCollapsed && $('detail').contains(s.anchorNode));
};
export async function waitUntilIdle(stop) {
  let waited = false;
  while (isInteracting() && !stop()) {
    waited = true;
    await new Promise(r => setTimeout(r, 300));
  }
  return waited;
}
export const describe = element =>
  [element.tagName, element.getAttribute('aria-label') || element.title || element.textContent].join(' ');
export const nextInList = () => (neighbourOf(1) ?? neighbourOf(-1))?.name;
export const goToOrClose = to => {
  if (to) state.page.go(to);
  else location.hash = '';
};
export const openBranch = name => {
  location.hash = 'branch=' + encodeURIComponent(name);
};
