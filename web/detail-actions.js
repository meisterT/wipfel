// The buttons at the top of the branch page: push, pull, pull requests, keep, discard.
import { discardBody, perform } from './api.js';
import { newWorktreeForm } from './branch-forms.js';
import { draftBox, drafts, goToOrClose, loadPart, nextInList, openBranch, state } from './detail-state.js';
import { count, el } from './dom.js';
import { mergeFromList } from './pull-request.js';
import { actionButton, ask, field, form, menu, nameList, toast } from './ui.js';

export const canDiscard = item => !item.longLived && !item.remoteOnly;

// How many commits a push would publish, and whether it would replace published ones.
function planPush(item, details) {
  if (!item.branch || item.longLived || !details.push?.remote) return null;
  const isForeign = item.pr?.state === 'OPEN' && item.pr.author !== state.repo.me;
  if (isForeign && details.published.behind) return null; // never offer to overwrite someone else's commits
  const ahead = details.published.ahead ?? (details.published.unknown ? 0 : details.total);
  // An upstream with another name is easily missed, so the button names it
  return ahead
    ? {
        n: ahead,
        onto: item.pr?.state !== 'OPEN' && details.push.branch !== item.branch ? ` to ${details.push.branch}` : '',
        to: `${details.push.remote}/${details.push.branch}`,
        replace: details.published.behind ? details.published.sha : null,
      }
    : null;
}
const pushRequest = (item, details, more) => ({
  name: item.name,
  sha: details.sha,
  remote: details.push.remote,
  target: details.push.branch,
  ...more,
});
export async function push(item, details, beforePr) {
  const plan = planPush(item, details);
  if (
    plan.replace &&
    !(await ask(
      beforePr ? `Force-push to ${plan.to} first?` : `Force-push to ${plan.to}?`,
      [
        `${plan.to} has ${count(details.published.behind, 'commit')} not in your local branch. That's normal after a rebase or amend.`,
        'If someone else pushed them, pull first. This uses --force-with-lease, so it fails if the remote has moved.',
      ],
      [{ label: 'Force-push', value: true, danger: true }],
    ))
  )
    return false;
  return perform('push', pushRequest(item, details, { replace: plan.replace }), {
    busy: `Pushing to ${plan.to}…`,
    done: `Pushed ${count(plan.n, 'commit')} to ${plan.to}`,
    failed: 'Push failed:',
  });
}
async function openPrForm(item, details) {
  if (planPush(item, details)?.replace) {
    // asked before you write anything
    if (!(await push(item, details, true))) return;
    try {
      details = await loadPart('detail', item);
    } catch (e) {
      return toast(e.message, { bad: true });
    }
    if (planPush(item, details)?.replace) return toast('The remote has moved. Refresh and try again.', { bad: true });
  }
  const key = 'pr ' + item.name,
    plan = planPush(item, details);
  const title = el('input', {
    required: true,
    value: drafts.get(key + ' title') ?? details.first,
    oninput: () => drafts.set(key + ' title', title.value),
  });
  if (!drafts.has(key) && details.commits.length === 1) drafts.set(key, details.message);
  const body = draftBox(key, { rows: '9' }),
    draft = el('input', { type: 'checkbox', id: 'draft' });
  const base = el('select', {}, ...state.repo.bases.map(b => el('option', { selected: b === details.base }, b)));
  form(
    'Create pull request',
    [
      field('Title', title),
      field('Description', body),
      field('Into', base),
      el('label', { class: 'check', for: 'draft' }, draft, 'Draft'),
      plan ? el('p', { class: 'none' }, `Pushes ${count(plan.n, 'commit')} to ${plan.to} first.`) : '',
    ],
    plan ? 'Push and create' : 'Create',
    async () => {
      // After a push that worked, trying again must not push a second time
      if (plan && !plan.done) {
        if (
          !(await perform('push', pushRequest(item, details), {
            busy: `Pushing to ${plan.to}…`,
            done: 'Pushed',
            failed: 'Push failed:',
          }))
        )
          return false;
        plan.done = true;
      }
      const created = await perform(
        'create-pr',
        {
          name: item.name,
          sha: details.sha,
          title: title.value,
          body: body.value,
          base: base.value,
          draft: draft.checked,
        },
        { busy: 'Creating PR…', done: r => `Created #${r.number}`, failed: "Couldn't create the PR:" },
      );
      if (created) {
        drafts.delete(key);
        drafts.delete(key + ' title');
      }
      return created;
    },
  );
}
// What the list offers as a button: { label, title, run }, or null when the next step needs the branch page.
export function nextStep(item) {
  const isOpen = item.pr?.state === 'OPEN';
  if (!item.branch || item.changed || item.group === 'done' || !state.repo.slug) return null;
  if (item.pr?.queued) return null; // a push would take it out of the merge queue
  if (item.icon === 'check') return state.repo.mayWrite ? { label: 'Merge', run: () => mergeFromList(item) } : null;
  if (isOpen ? item.pr.author !== state.repo.me || !item.pr.newer : item.pr || !item.ahead) return null;
  return {
    label: isOpen ? `Push ${count(item.pr.newer, 'commit')}` : 'Create PR',
    title: !isOpen && item.unpushed ? `Pushes ${count(item.unpushed, 'commit')} first` : null,
    run: async () => {
      let details;
      try {
        details = await loadPart('detail', item);
      } catch (e) {
        return toast(e.message, { bad: true });
      }
      // Anything unusual is better decided with the commits in view
      if (
        details.unfinished ||
        !details.push?.remote ||
        !details.commits.length ||
        (details.published.behind && !details.published.own) ||
        (isOpen && !planPush(item, details))
      )
        return openBranch(item.name);
      return isOpen ? push(item, details) : openPrForm(item, details);
    },
  };
}
export function keep() {
  const { item } = state.page,
    on = !item.kept,
    to = nextInList();
  return perform(
    'keep',
    { name: item.name, on },
    {
      busy: 'Saving…',
      done: on ? `Kept ${item.name} until it changes` : `${item.name} no longer kept`,
      then: () => goToOrClose(to),
      undo: () => perform('keep', { name: item.name, on: !on }, { done: 'Undone', after: () => openBranch(item.name) }),
    },
  );
}
export async function discard() {
  const { item, details } = state.page,
    to = nextInList();
  let body;
  try {
    body = await discardBody(item, details);
  } catch (e) {
    return toast(e.message, { bad: true });
  }
  if (!body) return;
  return perform('discard', body, {
    busy: `Discarding ${item.name}…`,
    failed: 'Discard failed:',
    done: `Discarded ${item.name}${item.pr?.state === 'OPEN' ? `, #${item.pr.number} still open` : ''}`,
    then: () => goToOrClose(to),
    undo: ({ id }) =>
      perform(
        'restore',
        { id },
        {
          busy: 'Restoring…',
          failed: 'Restore failed:',
          done: r => r.note ?? `Restored ${item.name}`,
          after: () => openBranch(item.name),
        },
      ),
  });
}

// Pull, or why that is not possible: { label, run, title } or { warning }.
function pullAction(item, details) {
  const { published } = details,
    isOpen = item.pr?.state === 'OPEN';
  if (!item.branch || details.unfinished) return null;
  if (item.longLived) {
    if (!published.sha) return null;
    if (published.own) {
      const own = count(published.own, 'commit');
      return { warning: `${own} not on ${published.from}, so it can't be fast-forwarded` };
    }
  } else if (published.own || !(published.behind || (published.unknown && isOpen))) return null;
  let label = item.longLived ? 'Pull' : `Pull #${item.pr?.number}`;
  if (published.behind) label = `Pull ${count(published.behind, 'commit')}`;
  return {
    label,
    title: `Fetch and fast-forward to ${published.from ?? 'the PR'}`,
    run: () =>
      perform(
        'pull',
        { name: item.name, sha: details.sha },
        {
          busy: 'Pulling…',
          done: r => (r.count ? `Pulled ${count(r.count, 'commit')}` : 'Already up to date'),
          failed: 'Pull failed:',
        },
      ),
  };
}

// Push, Create PR and Create worktree, as far as they apply.
function publishActions(item, details) {
  const { published } = details,
    plan = planPush(item, details),
    isOpen = item.pr?.state === 'OPEN',
    actions = [];
  if (plan && !(published.behind && !published.own))
    actions.push({
      label: (plan.replace ? 'Force-push' : `Push ${count(plan.n, 'commit')}`) + plan.onto,
      title: `To ${plan.to}`,
      run: () => push(item, details),
    });
  if (item.branch && !item.longLived && !isOpen && details.commits.length && details.push?.remote && state.repo.slug)
    actions.push({ label: 'Create PR', run: () => openPrForm(item, details) });
  if (isOpen && details.push?.why && published.ahead) actions.push({ note: `Can't push: ${details.push.why}` });
  if (item.branch && !item.folder)
    actions.push({
      label: 'Create worktree',
      title: 'Check out this branch in a new worktree',
      run: () => newWorktreeForm(item, state.page.data, state.page.go),
    });
  return actions;
}

function canRebase(item, details) {
  const isForeign = item.pr?.state === 'OPEN' && item.pr.author !== state.page.data.me,
    hasWorktree = item.folder && !item.missing;
  return (
    hasWorktree &&
    item.branch &&
    !item.longLived &&
    !details.unfinished &&
    !isForeign &&
    item.pr?.state !== 'MERGED' &&
    details.baseNews &&
    details.commits.length &&
    !details.commits.some(commit => commit.merge)
  );
}

async function removeWorktree(item, details) {
  const { ignored } = details;
  if (ignored.length) {
    const ok = await ask(
      'Remove worktree?',
      `${count(ignored.length, 'ignored file or folder', 'ignored files or folders')} will be lost:`,
      [{ label: 'Remove worktree', value: true, danger: true }],
      nameList(ignored),
    );
    if (!ok) return;
  }
  perform(
    'remove-worktree',
    { name: item.name, ignored },
    { busy: 'Removing worktree…', done: 'Worktree removed, branch kept', failed: "Couldn't remove the worktree:" },
  );
}

// What is only in the More menu.
function menuActions(item, details) {
  const request = { name: item.name, sha: details.sha },
    actions = [];
  if (canRebase(item, details))
    actions.push({
      label: `Rebase onto ${details.base} (${count(details.baseNews, 'new commit')})`,
      run: () =>
        perform('rebase', request, {
          busy: `Rebasing onto ${details.base}…`,
          done: `Rebased onto ${details.base}`,
          failed: '',
        }),
    });
  if (details.edited)
    actions.push({
      label: 'Undo message edit',
      run: () =>
        perform('undo-reword', request, { busy: 'Undoing…', failed: 'Undo failed:', done: 'Message restored' }),
    });
  if (item.folder && item.branch && !item.primary && !item.missing && !details.uncommitted && !item.longLived)
    actions.push({ label: 'Remove worktree, keep branch', run: () => removeWorktree(item, details) });
  if (!item.longLived && details.cannotDiscard) {
    const why = details.cannotDiscard;
    actions.push({ label: `Can't discard: ${why[0].toLowerCase()}${why.slice(1)}`, off: true });
  }
  return actions;
}

// The buttons that make sense for this branch right now. The most likely one comes first.
export function actionButtons(item, details) {
  if (item.remoteOnly) {
    const create = () => newWorktreeForm(item, state.page.data, state.page.go);
    return [actionButton('Create worktree', create, { isMain: true })];
  }
  const buttons = [],
    menuItems = [],
    isStale = item.group === 'stale',
    isFinished = item.pr?.state === 'MERGED' || item.group === 'done';
  const add = ({ label, run, title }) =>
    buttons.push(actionButton(label, run, { title, isMain: !buttons.length && !isStale && item.group !== 'done' }));

  if (details.unfinished)
    buttons.push(
      el('span', { class: 'warn' }, 'Rebase, merge or bisect in progress. Finish or abort it in a terminal.'),
    );
  const pull = pullAction(item, details);
  if (pull?.warning) buttons.push(el('span', { class: 'warn' }, pull.warning));
  else if (pull) add(pull);
  for (const action of publishActions(item, details)) {
    if (action.note) buttons.push(el('span', { class: 'none' }, action.note));
    else if (isFinished)
      menuItems.push(action); // finished work rarely needs these
    else add(action);
  }
  menuItems.push(...menuActions(item, details));

  if (isStale)
    buttons.push(
      actionButton(item.kept ? 'Unkeep' : 'Keep', keep, {
        title: item.kept ? 'Show in Stale again (K)' : 'Hide from Stale until it changes (K)',
        iconName: 'check',
      }),
    );
  if (!item.longLived && !details.cannotDiscard)
    buttons.push(actionButton('Discard', discard, { title: 'Discard (D)', iconName: 'cross' }));
  if (menuItems.length) buttons.push(menu('More', menuItems));
  return buttons;
}
