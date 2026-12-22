// The list of commits, and the message of the one on screen.
import { perform } from './api.js';
import { actionButtons } from './detail-actions.js';
import { ago, drafts, loadPart, state } from './detail-state.js';
import { showDiff } from './diff.js';
import { count, el, icon } from './dom.js';
import { copy } from './ui.js';

const LONG_LIST = 7; // more commits than this are listed below each other
const OLDER_STEP = 100; // commits added by "Show more"
const MAX_COMMITS = 5000; // the server lists no more than this

// What can be shown on the left: uncommitted changes, everything on the branch, the pull request, and each commit.
function scopesOf(item, details) {
  const scopes = [];
  if (details.uncommitted)
    scopes.push({
      id: 'uncommitted',
      icon: 'pen',
      text: 'Uncommitted changes',
      side: count(details.uncommitted, 'file'),
      hot: true,
    });
  if (details.commits.length && !item.longLived)
    scopes.push({
      id: 'branch',
      icon: 'branch',
      text: `All changes vs ${details.base}`,
      side: count(details.total, 'commit'),
      commit: details.total === 1 ? details.commits[0] : null,
    });
  if (details.prDiffers) scopes.push({ id: 'pr', icon: 'merge', text: `PR #${item.pr.number}` });
  for (const commit of details.commits)
    scopes.push({
      id: commit.sha,
      icon: commit.merge ? 'merge' : 'same',
      text: commit.subject,
      title: `${commit.sha.slice(0, 10)} by ${commit.author}: ${commit.subject}`,
      hot: commit.extra || commit.incoming,
      tag: tagOf(commit, item),
      isCommit: true,
      commit,
    });
  return scopes;
}

function tagOf(commit, item) {
  if (commit.incoming) return { icon: 'down', text: 'Not pulled' };
  if (commit.extra) return { icon: 'question', text: 'Not in the merged PR' };
  if (commit.local && !item.pr) return { icon: 'up', text: 'Not pushed' };
  return null;
}

function scopeButton(scope, { showAuthor, onclick }) {
  const { tag, commit, isCommit } = scope;
  return el(
    'button',
    {
      class: 'scope' + (isCommit ? ' commit' : '') + (scope.hot ? ' hot' : ''),
      title: scope.title ?? scope.text,
      onclick,
    },
    icon(scope.icon, 13),
    el('span', { class: 'name' }, scope.text),
    tag
      ? el('span', { class: 'tag', title: tag.text }, icon(tag.icon, 12), el('span', { class: 'hidden' }, tag.text))
      : '',
    scope.side ? el('span', { class: 'side' }, scope.side) : '',
    showAuthor && isCommit ? el('span', { class: 'side author' }, commit.author) : '',
    isCommit ? ago(commit.at) : '',
  );
}

function olderCommits({ commits, total }, showOlder) {
  const older = total - commits.length;
  if (older <= 0) return '';
  return el(
    'p',
    { class: 'none older' },
    `Showing the latest ${commits.length} of ${total} commits`,
    commits.length < MAX_COMMITS
      ? el(
          'button',
          { class: 'act small', onclick: () => showOlder(commits.length + OLDER_STEP) },
          `Show ${Math.min(OLDER_STEP, older)} more`,
        )
      : '',
  );
}

// Fills the top bar and the left side. Says whether everything could be loaded.
export async function fillView(view, item, details, showOlder) {
  const { buttons, changes, files, diff } = view.boxes,
    scopes = scopesOf(item, details);
  buttons.replaceChildren(...actionButtons(item, details));
  if (!scopes.length) {
    changes.replaceChildren(el('p', { class: 'none' }, 'No changes.'));
    files.replaceChildren();
    diff.replaceChildren();
    view.picked = null;
    view.files = [];
    return true;
  }

  let picks = 0;
  async function show(scope) {
    const thisPick = ++picks,
      isCurrent = () => thisPick === picks && (view.work.isConnected || !view.isReady);
    scopeButtons.forEach((button, i) => button.setAttribute('aria-pressed', scopes[i] === scope));
    view.picked = scope.id;
    view.files = [];
    messageBox.hidden = !scope.commit;
    if (scope.commit) {
      showCommitMessage(messageBox, scope.commit, item, details);
      messageBox.scrollTop = 0;
    }
    diff.replaceChildren(el('p', { class: 'none', role: 'status' }, 'Loading…'));
    files.replaceChildren();
    try {
      const changed = (await loadPart('diff', item, '&scope=' + scope.id)).files;
      if (!isCurrent()) return true;
      view.files = showDiff(changed, {
        listBox: files,
        diffBox: diff,
        commit: scope.id === 'uncommitted' && !details.unfinished ? { item, details } : null,
        source: { item, scope: scope.id },
      });
      if (view.work.isConnected) state.shown.files = view.files;
      return true;
    } catch (e) {
      if (isCurrent()) diff.replaceChildren(el('p', { class: 'warn' }, `Couldn't load the diff: ${e.message}`));
      return false;
    }
  }
  const pick = scope => {
    state.picked = scope.id;
    return show(scope);
  };
  view.pick = async id => {
    const scope = scopes.find(s => s.id === id);
    if (scope) await pick(scope);
    return Boolean(scope);
  };
  if (view.work.isConnected) state.shown.pick = view.pick;

  const isLong = details.commits.length > LONG_LIST,
    scopeButtons = scopes.map(scope => scopeButton(scope, { showAuthor: isLong, onclick: () => pick(scope) }));
  const messageBox = el('div', { class: 'about', tabindex: '0', role: 'region', 'aria-label': 'Commit message' });
  const extra = details.commits.filter(commit => commit.extra).length;
  changes.replaceChildren(
    ...(extra ? [el('p', { class: 'warn' }, `${count(extra, 'commit')} not in the merged PR (marked ?)`)] : []),
    el('div', { class: isLong ? 'scopes tall' : 'scopes' }, ...scopeButtons),
    olderCommits(details, showOlder),
    messageBox,
  );

  // A changed message gives the commit another SHA, so it is found by its place
  const reworded = state.reworded?.name === item.name && details.commits[state.reworded.at]?.sha;
  if (reworded) state.picked = reworded;
  state.reworded = null;
  const byId = id => scopes.find(scope => scope.id === id),
    start = byId(reworded || state.picked) ?? byId(details.start) ?? scopes[0];
  if (view.work.isConnected) state.picked = start.id;
  const ok = await show(start);
  view.isReady = true;
  return ok;
}

// The whole message of one commit, which can be changed in place. What you typed is kept until you save or cancel.
function showCommitMessage(container, commit, item, details) {
  const key = 'message ' + commit.sha,
    canEdit =
      item.branch &&
      !item.longLived &&
      !details.unfinished &&
      item.pr?.state !== 'MERGED' &&
      (item.pr?.state !== 'OPEN' || item.pr.author === state.page.data.me);
  const author = [
    el('span', {}, commit.author),
    el(
      'button',
      {
        class: 'sha',
        title: `Copy ${commit.sha}`,
        'aria-label': 'Copy commit SHA',
        onclick: () => copy(commit.sha, 'commit SHA'),
      },
      commit.sha.slice(0, 10),
    ),
    ago(commit.at),
  ];
  const showText = () => {
    const editButton = canEdit
      ? el('button', { class: 'act small', onclick: () => showEditor() }, icon('pen', 12), 'Edit')
      : '';
    container.replaceChildren(
      el('div', { class: 'who' }, el('strong', {}, commit.subject), ...author, editButton),
      commit.body ? el('p', { class: 'words' }, commit.body) : '',
    );
    return editButton;
  };
  function showEditor() {
    const box = el('textarea', {
        'aria-label': 'Commit message',
        rows: String(Math.min(16, Math.max(3, commit.message.split('\n').length + 1))),
      }),
      save = el('button', { class: 'act main small' }, 'Save'),
      cancel = el('button', { class: 'act small' }, 'Cancel');
    box.value = drafts.get(key) ?? commit.message;
    const updateSave = () => {
        save.disabled = !box.value.trim() || box.value.trim() === commit.message;
      },
      cancelEdit = () => {
        drafts.delete(key);
        showText().focus?.();
      };
    const send = async () => {
      if (save.disabled) return;
      state.reworded = { name: item.name, at: details.commits.indexOf(commit) };
      const ok = await perform(
        'reword',
        { name: item.name, sha: details.sha, commit: commit.sha, message: box.value },
        {
          busy: 'Rewording…',
          failed: 'Reword failed:',
          done: commit.local ? 'Message updated' : 'Message updated. Force-push to update the remote.',
          undo: ({ sha }) => {
            state.reworded = { name: item.name, at: details.commits.indexOf(commit) };
            return perform(
              'undo-reword',
              { name: item.name, sha },
              { busy: 'Undoing…', failed: 'Undo failed:', done: 'Message restored' },
            );
          },
        },
      );
      if (ok) drafts.delete(key);
      else state.reworded = null;
    };
    box.addEventListener('input', () => {
      drafts.set(key, box.value);
      updateSave();
    });
    save.addEventListener('click', send);
    cancel.addEventListener('click', cancelEdit);
    box.addEventListener('keydown', e => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send();
      else if (e.key === 'Escape') {
        e.stopPropagation();
        cancelEdit();
      }
    });
    container.replaceChildren(
      box,
      commit.local ? '' : el('p', { class: 'warn' }, 'Already pushed. After saving, you need to force-push.'),
      el('div', { class: 'who' }, ...author, cancel, save),
    );
    updateSave();
    box.focus();
  }
  if (canEdit && drafts.has(key)) showEditor();
  else showText();
}
