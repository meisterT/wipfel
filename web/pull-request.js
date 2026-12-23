// The pull request beside the diff: checks, comments, reviews and merging.
import { perform } from './api.js';
import { ago, describe, draftBox, drafts, link, loadPart, openBranch, state, waitUntilIdle } from './detail-state.js';
import { showInDiff } from './diff.js';
import { $, count, el, icon } from './dom.js';
import { markdown } from './markdown.js';
import { actionButton, ask, hide as hideToast, toast } from './ui.js';

const CHECK_ICONS = { passed: 'check', failed: 'cross', running: 'clock', skipped: 'same' };
const REVIEW_LABELS = {
  APPROVED: ['check', 'Approved'],
  CHANGES_REQUESTED: ['message', 'Changes requested'],
  DISMISSED: ['same', 'Review dismissed'],
  COMMENTED: ['message', 'Reviewed'],
};

// The end of a failed check's log.
async function showLog(item, check) {
  const dialog = $('confirm'),
    close = el('button', { class: 'act', onclick: () => dialog.close() }, 'Close'),
    body = el('div', { class: 'log' }, el('p', { class: 'none', role: 'status' }, 'Loading…'));
  dialog.replaceChildren(
    el('h2', { id: 'confirm-title' }, check.name),
    body,
    el(
      'div',
      { class: 'actions' },
      el('a', { class: 'act', href: check.url, target: '_blank', rel: 'noreferrer' }, 'Full log on GitHub'),
      close,
    ),
  );
  dialog.showModal();
  close.focus();
  try {
    const { lines, cut } = await loadPart('log', item, `&job=${check.job}`),
      text = el(
        'pre',
        { tabindex: '0', 'aria-label': 'Log' },
        ...lines.map(l => el('span', { class: l.startsWith('Error: ') ? 'bad' : '' }, l + '\n')),
      );
    if (!body.isConnected) return;
    body.replaceChildren(cut ? el('p', { class: 'none' }, `Last ${lines.length} lines`) : '', text);
    text.scrollTop = text.scrollHeight;
  } catch (e) {
    body.replaceChildren(el('p', { class: 'warn' }, `Couldn't load the log: ${e.message}`));
  }
}
// Reply and Resolve below a review comment. What you typed is kept until you send or cancel.
function threadActions(item, thread) {
  if (!thread.mayReply && !thread.mayResolve) return '';
  const key = 'reply ' + thread.id,
    box = el('div', { class: 'answer' }),
    location = `${thread.path}${thread.line ? ':' + thread.line : ''}`;
  const resolve = () =>
    perform(
      'resolve',
      { name: item.name, thread: thread.id, on: !thread.resolved },
      {
        busy: thread.resolved ? 'Reopening…' : 'Resolving…',
        done: thread.resolved ? 'Unresolved' : 'Resolved',
        failed: 'Failed:',
      },
    );
  const showButtons = () => {
    const reply = thread.mayReply
      ? el(
          'button',
          { class: 'act small', 'aria-label': `Reply on ${location}`, onclick: () => showReply().focus() },
          'Reply',
        )
      : '';
    box.replaceChildren(
      el(
        'div',
        { class: 'actions' },
        reply,
        thread.mayResolve
          ? el(
              'button',
              {
                class: 'act small',
                'aria-label': `${thread.resolved ? 'Unresolve' : 'Resolve'} ${location}`,
                onclick: resolve,
              },
              thread.resolved ? 'Unresolve' : 'Resolve',
            )
          : '',
      ),
    );
    return reply;
  };
  function showReply() {
    const textarea = draftBox(key, { rows: '3', 'aria-label': `Your reply on ${location}` }),
      sendButton = el('button', { class: 'act main small', 'aria-label': `Send reply on ${location}` }, 'Reply');
    const updateSend = () => {
        sendButton.disabled = !textarea.value.trim();
      },
      cancelReply = () => {
        drafts.delete(key);
        return showButtons();
      };
    const send = async () => {
      // the text is only kept when sending fails
      if (sendButton.disabled) return;
      const body = textarea.value;
      drafts.delete(key);
      if (
        await perform(
          'reply',
          { name: item.name, thread: thread.id, body },
          { busy: 'Sending…', done: 'Reply sent', failed: "Couldn't send:" },
        )
      ) {
        if (textarea.isConnected) showButtons();
      } else drafts.set(key, body);
    };
    textarea.addEventListener('input', updateSend);
    sendButton.addEventListener('click', send);
    textarea.addEventListener('keydown', e => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send();
      else if (e.key === 'Escape') {
        e.stopPropagation();
        cancelReply().focus?.();
      }
    });
    box.replaceChildren(
      textarea,
      el(
        'div',
        { class: 'actions' },
        sendButton,
        el(
          'button',
          { class: 'act small', 'aria-label': `Cancel reply on ${location}`, onclick: () => cancelReply().focus?.() },
          'Cancel',
        ),
      ),
    );
    updateSend();
    return textarea;
  }
  if (drafts.has(key)) showReply();
  else showButtons();
  return box;
}

export async function loadPr(box, item, thisVisit) {
  const first = !state.shown.pr;
  state.shown.prAt = Date.now();
  if (first)
    box.replaceChildren(
      el('h2', {}, link(item.pr.url, `#${item.pr.number}`)),
      el('p', { class: 'title' }, item.pr.title),
      el('p', { class: 'none', role: 'status' }, 'Loading…'),
    );
  const isOutdated = () => thisVisit !== state.visit || !box.isConnected;
  let pr;
  try {
    pr = await loadPart('pr', item);
  } catch (e) {
    if (isOutdated()) return;
    const note = el('p', { class: 'warn failed-note' }, `Couldn't ${first ? 'load' : 'update'} the PR: ${e.message}`);
    if (first) box.lastChild.replaceWith(note);
    else {
      box.querySelector('.failed-note')?.remove();
      box.prepend(note);
    }
    return;
  }
  if (isOutdated()) return;
  box.querySelector('.failed-note')?.remove();
  const current = JSON.stringify(pr);
  if (current === state.shown.pr) return;
  if (!first) {
    await waitUntilIdle(isOutdated);
    if (isOutdated()) return;
  }
  state.shown.pr = current;
  const scrollY = box.scrollTop,
    active = document.activeElement,
    focus = box.contains(active) && describe(active),
    selection = active?.selectionStart != null ? [active.selectionStart, active.selectionEnd] : null,
    openSections = [...box.querySelectorAll('details[open] > summary')].map(e => e.textContent),
    expandedTexts = [...box.querySelectorAll('.clip.all')].map(e => e.textContent);
  drawPr(box, item, pr);
  if (first) return;
  for (const s of box.querySelectorAll('details > summary'))
    if (openSections.includes(s.textContent)) s.parentNode.open = true;
  for (const c of box.querySelectorAll('.clip')) if (expandedTexts.includes(c.textContent)) c.nextSibling?.click();
  box.scrollTop = scrollY;
  const focused = focus && [...box.querySelectorAll('button, textarea, summary, a')].find(e => describe(e) === focus);
  if (focused) {
    focused.focus({ preventScroll: true });
    if (selection && focused.setSelectionRange) focused.setSelectionRange(...selection);
  }
}
// A path that wraps before the file name, so that file:line stays together
const breakablePath = (path, line) => {
  const slash = path.lastIndexOf('/') + 1;
  return [path.slice(0, slash), el('span', { class: 'file-name' }, `${path.slice(slash)}${line ? ':' + line : ''}`)];
};
const moreOnGitHub = (n, one, many, url) =>
  n ? el('p', { class: 'none' }, link(url, `${count(n, one, many)} on GitHub`)) : '';
// A long text starts cut off, with a button below it.
function longText(text, path) {
  if (!text) return '';
  const body = markdown(text, { slug: state.page.data.slug, path });
  if (text.length <= 500 && text.split('\n').length <= 10) return body;
  body.classList.add('clip');
  const toggle = () => {
    const all = body.classList.toggle('all');
    button.textContent = all ? 'Show less' : 'Show more';
    if (!all) body.parentNode.scrollIntoView({ block: 'nearest' });
  };
  const button = el('button', { class: 'act small', onclick: toggle }, 'Show more');
  return el('div', {}, body, button);
}

function commentBox(comment, path) {
  const [iconName, label] = REVIEW_LABELS[comment.review] ?? ['message', comment.review];
  return el(
    'div',
    { class: 'said' },
    el(
      'div',
      { class: 'who' },
      el('strong', {}, comment.author),
      comment.review ? el('span', { class: 'review' }, icon(iconName, 12), label) : '',
      link(comment.url, ago(comment.at)),
    ),
    longText(comment.text, path),
  );
}

const threadBox = (item, pr, thread) =>
  el(
    'div',
    { class: 'thread' },
    el(
      'button',
      {
        class: 'where',
        title: `Show ${thread.path} in the diff`,
        onclick: () => showInDiff(thread.path, thread.outdated ? null : thread.line, thread.side),
      },
      ...breakablePath(thread.path, thread.line),
      thread.outdated ? ' (outdated)' : '',
    ),
    ...thread.comments.map(comment => commentBox(comment, thread.path)),
    moreOnGitHub(thread.left, 'more reply', 'more replies', pr.url),
    threadActions(item, thread),
  );

function conflictSection(pr) {
  if (!pr.conflicts) return '';
  const files = (pr.conflictFiles ?? []).map(path =>
    el(
      'button',
      { class: 'where', title: `Show ${path} in the diff`, onclick: () => showInDiff(path) },
      ...breakablePath(path),
    ),
  );
  const isOutdated = pr.conflictFiles && !files.length;
  return el(
    'section',
    { class: 'conflicts' },
    el('h3', {}, `Conflicts with ${pr.base}`),
    ...files,
    isOutdated ? el('p', { class: 'none' }, `None with ${pr.base} as last fetched. Refresh to see the files.`) : '',
  );
}

const CHECK_ORDER = ['failed', 'running', 'passed', 'skipped'];
const groupChecks = pr =>
  Object.fromEntries(CHECK_ORDER.map(state => [state, pr.checks.filter(check => check.state === state)]));

// Failed and running checks are listed, the others are behind a click.
function checkSection(item, pr, checks) {
  if (!pr.checks.length) return '';
  const row = check =>
    el(
      'li',
      { class: check.state },
      icon(CHECK_ICONS[check.state], 13),
      el('span', { class: 'name', title: check.name }, link(check.url, check.name)),
      check.job
        ? el(
            'button',
            { class: 'act small', 'aria-label': `Log of ${check.name}`, onclick: () => showLog(item, check) },
            'Log',
          )
        : '',
    );
  const listed = [...checks.failed, ...checks.running],
    others = [...checks.passed, ...checks.skipped];
  const summary = CHECK_ORDER.filter(state => checks[state].length).map(state => `${checks[state].length} ${state}`);
  return el(
    'section',
    {},
    el('h3', {}, summary.join(', ')),
    el('ul', { class: 'checks' }, ...listed.map(row)),
    moreOnGitHub(pr.left.checks, 'more check', 'more checks', pr.url),
    others.length
      ? el(
          'details',
          {},
          el('summary', {}, listed.length ? 'Show the other checks' : 'Show checks'),
          el('ul', { class: 'checks' }, ...others.map(row)),
        )
      : '',
  );
}

const MERGE_LABELS = {
  merge: 'Merge',
  squash: 'Squash and merge',
  rebase: 'Rebase and merge',
  queue: 'Add to merge queue',
};
// GitHub may merge right away, or later.
function mergeResult(pr, { merged, queued, autoMerge }) {
  if (merged) return `Merged #${pr.number}`;
  if (queued) return `Added #${pr.number} to the merge queue`;
  if (autoMerge) return `#${pr.number} merges when all requirements are met`;
  return `Asked GitHub to merge #${pr.number}`;
}
async function merge(item, pr) {
  const problems = {
    BLOCKED: 'Merging is blocked, probably by a missing review or check.',
    BEHIND: `This branch is behind ${pr.base}.`,
    UNSTABLE: 'Some checks failed or are still running.',
  };
  const usesQueue = pr.merge.methods.includes('queue'),
    ready = pr.approval === 'CHANGES_REQUESTED' ? 'A reviewer requested changes.' : 'All requirements are met.';
  const method = await ask(
    usesQueue ? `Add #${pr.number} to the merge queue?` : `Merge #${pr.number} into ${pr.base}?`,
    [
      pr.title,
      pr.merge.clean ? ready : (problems[pr.merge.status] ?? 'GitHub is still checking whether this can be merged.'),
      ...(MERGE_LABELS[pr.merge.queueMethod] ? [`The queue uses "${MERGE_LABELS[pr.merge.queueMethod]}".`] : []),
    ],
    pr.merge.methods.map(value => ({ value, label: MERGE_LABELS[value] })),
  );
  if (!method) return;
  perform(
    'merge',
    { name: item.name, head: pr.head, method },
    {
      busy: usesQueue ? 'Adding to the merge queue…' : 'Merging…',
      done: result => mergeResult(pr, result),
      failed: usesQueue ? 'Not added to the merge queue.' : 'Not merged.',
    },
  );
}

// From the list, which may be a little old, so the pull request is read again before asking.
export async function mergeFromList(item) {
  let pr;
  toast(`Checking #${item.pr.number}…`, { lasting: true });
  try {
    pr = await loadPart('pr', item);
  } catch (e) {
    return toast(e.message, { bad: true });
  }
  hideToast();
  if ($('confirm').open) return;
  if (pr.merge) merge(item, pr);
  else openBranch(item.name); // it shows why
}

function queueStatus({ queue, queueUrl }) {
  let detail = queue.checking ? ', checks running' : '';
  if (queue.failed) detail = ', cannot be merged';
  return el(
    'span',
    { class: 'merge-status' },
    icon(queue.failed ? 'cross' : 'clock', 12),
    el('span', {}, link(queueUrl, 'Merge queue'), `, position ${queue.position}${detail}`),
  );
}

// Why it can or can't be merged, before you click.
function mergeStatus(pr, checks) {
  if (pr.queue) return queueStatus(pr);
  if (pr.autoMerge)
    return el('span', { class: 'merge-status' }, icon('clock', 12), 'Merges when all requirements are met');
  if (pr.state !== 'OPEN' || pr.draft || pr.conflicts || !(pr.merge || pr.mine)) return '';
  const isReady = ['CLEAN', 'HAS_HOOKS'].includes(pr.status) && pr.approval !== 'CHANGES_REQUESTED';
  let checkProblem = null;
  if (checks.failed.length) checkProblem = 'Check failed';
  else if (checks.running.length) checkProblem = 'Checks running';
  const approvalProblem = { CHANGES_REQUESTED: 'Changes requested', REVIEW_REQUIRED: 'Needs approval' }[pr.approval];
  const problems = {
    BLOCKED: approvalProblem ?? checkProblem ?? 'Merging is blocked',
    BEHIND: `Behind ${pr.base}`,
    UNSTABLE: checkProblem,
    CLEAN: approvalProblem,
    HAS_HOOKS: approvalProblem,
  };
  const readyText = pr.approval === 'APPROVED' ? 'Approved, ready to merge' : 'Ready to merge';
  const text = isReady ? readyText : problems[pr.status];
  if (!text) return '';
  const isWaiting = checks.running.length && !checks.failed.length;
  return el(
    'span',
    { class: isReady ? 'merge-status ready' : 'merge-status' },
    icon(isReady ? 'check' : isWaiting ? 'clock' : 'message', 12),
    text,
  );
}

function prButtons(item, pr, checks) {
  const { name } = item,
    isOpen = pr.state === 'OPEN',
    hasOpenThreads = pr.threads.some(thread => !thread.resolved);
  const markReady = () =>
    perform('ready', { name }, { busy: 'Updating PR…', done: `#${pr.number} is ready for review`, failed: 'Failed:' });
  const rerunChecks = () =>
    perform(
      'rerun',
      { name, runs: pr.runs },
      { busy: 'Re-running checks…', done: 'Re-running failed checks', failed: "Couldn't re-run the checks:" },
    );
  const buttons = [
    pr.merge &&
      actionButton('Merge', () => merge(item, pr), {
        isMain: pr.merge.clean && pr.mine && !hasOpenThreads && !checks.failed.length,
      }),
    mergeStatus(pr, checks),
    isOpen && pr.mayFinish && actionButton('Ready for review', markReady),
    isOpen && pr.runs.length > 0 && actionButton('Re-run failed checks', rerunChecks),
  ].filter(Boolean);
  return buttons.length ? el('div', { class: 'actions' }, ...buttons) : '';
}

// Comment, or a review on someone else's pull request. The text is kept until it is sent.
function reviewForm(item, pr) {
  if (pr.state !== 'OPEN') return '';
  const key = 'review ' + item.name,
    textarea = draftBox(key, { rows: '4', 'aria-label': 'Your comment' });
  const send = async (kind, done) => {
    const body = textarea.value,
      request = { name: item.name, kind, body };
    drafts.delete(key);
    if (!(await perform('review', request, { busy: 'Sending…', done, failed: "Couldn't send:" }))) {
      drafts.set(key, body);
      return;
    }
    if (textarea.isConnected) {
      textarea.value = '';
      textarea.closest('details').open = false;
    }
  };
  return el(
    'details',
    { class: 'write', open: drafts.has(key) },
    el('summary', {}, pr.mine ? 'Write a comment' : 'Write a review'),
    textarea,
    el(
      'div',
      { class: 'actions' },
      actionButton('Comment', () => send('comment', 'Comment sent')),
      pr.mine ? '' : actionButton('Request changes', () => send('request-changes', 'Changes requested')),
      pr.mine ? '' : actionButton('Approve', () => send('approve', `Approved #${pr.number}`)),
    ),
  );
}

function stateLabel(pr) {
  if (pr.state === 'OPEN') return pr.draft ? 'Draft' : 'Open';
  return pr.state === 'MERGED' ? 'Merged' : 'Closed';
}

function drawPr(box, item, pr) {
  const checks = groupChecks(pr),
    checkList = checkSection(item, pr, checks),
    description = longText(pr.body);
  const threads = pr.threads.filter(thread => !thread.resolved).map(thread => threadBox(item, pr, thread)),
    resolved = pr.threads.filter(thread => thread.resolved).map(thread => threadBox(item, pr, thread));
  const comments = [
    threads.length ? el('section', {}, el('h3', {}, count(threads.length, 'open review comment')), ...threads) : '',
    moreOnGitHub(pr.left.threads, 'older review thread', 'older review threads', pr.url),
  ];
  // On your own PR, what you have to act on comes before the text you wrote yourself
  let main = [description, checkList, ...comments];
  if (pr.mine)
    main = checks.failed.length ? [checkList, ...comments, description] : [...comments, description, checkList];
  const conversation = pr.talk.length
    ? el(
        'section',
        {},
        el('h3', {}, 'Conversation'),
        moreOnGitHub(pr.left.talk, 'older comment', 'older comments', pr.url),
        ...pr.talk.map(comment => commentBox(comment)),
      )
    : '';
  box.replaceChildren(
    el(
      'h2',
      {},
      link(pr.url, `#${pr.number}`),
      el('span', {}, stateLabel(pr)),
      el('span', { class: 'into' }, `into ${pr.base} by ${pr.author}`),
    ),
    el('p', { class: 'title' }, pr.title),
    prButtons(item, pr, checks),
    reviewForm(item, pr),
    conflictSection(pr),
    ...main,
    conversation,
    resolved.length
      ? el('details', {}, el('summary', {}, `Show ${count(resolved.length, 'resolved comment')}`), ...resolved)
      : '',
  );
}
