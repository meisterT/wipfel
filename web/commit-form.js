// Writing a commit message and committing the ticked files.
import { perform } from './api.js';
import { push } from './detail-actions.js';
import { draftBox, drafts, loadPart, openBranch, state } from './detail-state.js';
import { count, el } from './dom.js';
import { toast } from './ui.js';

// The commit that Amend adds to, or null when that makes no sense.
function amendableCommit(item, details) {
  const last = details.commits[0],
    isForeign = item.pr?.state === 'OPEN' && item.pr.author !== state.page.data.me;
  if (!item.branch || item.longLived || isForeign || item.pr?.state === 'MERGED') return null;
  return last && !last.merge ? last : null;
}

function amendMessages(item, details, { local }) {
  const undo = ({ sha }) =>
    perform(
      'undo-amend',
      { name: item.name, sha, before: details.sha },
      { busy: 'Undoing…', failed: 'Undo failed:', done: 'Amend undone' },
    );
  return {
    busy: 'Amending…',
    done: local ? 'Commit amended' : 'Commit amended. Force-push to update the remote.',
    failed: 'Amend failed:',
    undo,
  };
}

// `files` are the views from showDiff. Without a branch to commit to, or on main, a new one is named here.
export function commitForm({ item, details }, files, selectAll) {
  const key = 'commit ' + item.name,
    branchKey = key + ' branch',
    amendKey = key + ' amend';
  const needsBranch = !item.branch || item.longLived,
    lastCommit = amendableCommit(item, details),
    pushTarget = details.push?.remote && !needsBranch ? details.push : null,
    canPush = pushTarget && !details.published.behind && !details.published.unknown;

  const message = draftBox(key, { rows: '2', placeholder: 'Commit message', 'aria-label': 'Commit message' });
  const branch = el('input', {
    value: drafts.get(branchKey),
    oninput: () => drafts.set(branchKey, branch.value),
    placeholder: 'New branch name',
    'aria-label': 'New branch name',
    spellcheck: 'false',
    autocomplete: 'off',
  });
  const amend = el('input', { type: 'checkbox', checked: Boolean(lastCommit) && drafts.has(amendKey) }),
    warning = el('p', { class: 'warn' }, 'Already pushed. After amending, you need to force-push.');
  const commitButton = el('button', { class: 'act main' }),
    pushButton = el('button', {
      class: 'act',
      title: pushTarget ? `To ${pushTarget.remote}/${pushTarget.branch}` : null,
    });

  const selected = () => files.filter(file => file.checkbox.checked);
  function update() {
    const selectedCount = selected().length,
      otherName = item.pr?.state !== 'OPEN' && details.push?.branch !== item.branch;
    commitButton.textContent = `${amend.checked ? 'Amend with' : 'Commit'} ${count(selectedCount, 'file')}`;
    pushButton.textContent =
      (amend.checked ? 'Amend and push' : 'Commit and push') + (otherName ? ` to ${details.push?.branch}` : '');
    warning.hidden = !amend.checked || lastCommit.local;
    commitButton.disabled = pushButton.disabled =
      !selectedCount || !message.value.trim() || (needsBranch && !branch.value.trim());
    // "All" means the files that the filter shows
    const shown = files.filter(file => file.matches),
      ticked = shown.filter(file => file.checkbox.checked).length;
    selectAll.checked = ticked > 0 && ticked === shown.length;
    selectAll.indeterminate = ticked > 0 && ticked < shown.length;
  }

  // Amending starts with the message of the last commit
  function toggleAmend() {
    if (amend.checked) {
      drafts.set(amendKey, 'yes');
      if (!message.value.trim()) message.value = lastCommit.message;
    } else {
      drafts.delete(amendKey);
      if (message.value === lastCommit.message) message.value = '';
    }
    drafts.set(key, message.value);
    update();
  }

  async function submit({ andPush }) {
    const newBranch = needsBranch ? branch.value.trim() : null;
    const request = {
      name: item.name,
      paths: selected().flatMap(file => file.paths),
      message: message.value,
      state: details.state,
      sha: details.sha,
      branch: newBranch,
      amend: amend.checked,
    };
    const commitMessages = {
      busy: 'Committing…',
      done: newBranch ? `Committed to ${newBranch}` : 'Committed',
      failed: 'Commit failed:',
    };
    if (!(await perform('commit', request, amend.checked ? amendMessages(item, details, lastCommit) : commitMessages)))
      return;
    for (const draft of [key, branchKey, amendKey]) drafts.delete(draft);
    if (!andPush) return openBranch(newBranch ?? item.name);
    try {
      await push(item, await loadPart('detail', item));
    } catch (e) {
      toast(`Committed, but the push failed: ${e.message}`, { bad: true });
    }
  }

  commitButton.addEventListener('click', () => submit({ andPush: false }));
  pushButton.addEventListener('click', () => submit({ andPush: true }));
  message.addEventListener('input', update);
  message.addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !commitButton.disabled) submit({ andPush: false });
  });
  branch.addEventListener('input', update);
  amend.addEventListener('change', toggleAmend);
  for (const file of files) file.checkbox.addEventListener('change', update);
  selectAll.addEventListener('change', () => {
    for (const file of files) if (file.matches) file.checkbox.checked = selectAll.checked;
    update();
  });
  files.updateForm = update;

  return el(
    'div',
    { class: 'commit-form' },
    message,
    el(
      'div',
      { class: 'side-by-side' },
      needsBranch ? branch : '',
      lastCommit ? el('label', { class: 'check', title: lastCommit.subject }, amend, 'Amend last commit') : '',
      commitButton,
      canPush ? pushButton : '',
    ),
    lastCommit ? warning : '',
  );
}
