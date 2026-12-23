// Decides which group a branch or worktree belongs to. Pure: no git, no network.
// Groups: attention (your move), review (waiting on others), progress, stale (old or left over) and done.
const DAY = 86400;
export const STALE_DAYS = 30,
  NEW_DAYS = 3;

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function classify(item, { me, now, githubOk = true }) {
  const { pr, worktree, ahead, unpushed } = item;
  const changed = worktree?.changed ?? 0;
  const statusUnknown = Boolean(worktree?.error);
  const stale = now - item.touched > STALE_DAYS * DAY;
  const result = (group, icon, reason, next) => ({ group, icon, reason, next });

  if (statusUnknown) return result('stale', 'question', 'Worktree unreadable', 'git status failed.');

  if (pr?.state === 'OPEN') {
    if (pr.queue?.failed && pr.author === me)
      return result('attention', 'cross', 'Failed in queue', "The merge queue can't merge this.");
    if (pr.queue) {
      const { position, checking } = pr.queue;
      return result(
        'review',
        'clock',
        `Queued, position ${position}`,
        `In the merge queue at position ${position}${checking ? ', checks running' : ''}.`,
      );
    }
    if (changed) return result(stale ? 'stale' : 'progress', 'pen', '', `Commit ${plural(changed, 'changed file')}.`);
    if (pr.reviewRequested) return result('attention', 'eye', 'Review requested', 'Review this PR.');
    if (pr.author !== me) return result('review', 'eye', `By ${pr.author}`, 'No action needed.');
    if (pr.newer)
      return result(stale ? 'stale' : 'progress', 'up', '', `Push ${plural(pr.newer, 'commit')} to the PR.`);
    if (pr.review === 'CHANGES_REQUESTED')
      return result('attention', 'message', 'Changes requested', 'Address the review.');
    if (pr.checks === 'FAILURE' || pr.checks === 'ERROR')
      return result('attention', 'cross', 'Check failed', 'Fix the failed check.');
    if (pr.conflicts) return result('attention', 'merge', 'Conflicts', `Resolve the conflicts with ${pr.base}.`);
    if (pr.replies)
      return result(
        'attention',
        'message',
        plural(pr.replies, 'comment'),
        `Answer ${plural(pr.replies, 'review comment')}.`,
      );
    if (pr.draft) return result(stale ? 'stale' : 'progress', 'pen', 'Draft', 'Draft PR.');
    if (pr.autoMerge) return result('review', 'clock', 'Auto-merge', 'Merges when all requirements are met.');
    if (pr.checks === 'PENDING' || pr.checks === 'EXPECTED')
      return result('review', 'clock', 'Checks running', 'Waiting for checks.');
    if (pr.review === 'APPROVED') return result('attention', 'check', 'Approved', 'Approved, ready to merge.');
    return result('review', 'eye', '', 'Waiting for review.');
  }

  if (changed && !stale) return result('progress', 'pen', '', `Commit ${plural(changed, 'changed file')}.`);
  if (changed) return result('stale', 'question', '', `${plural(changed, 'changed file')}, no recent activity.`);

  // Nothing beyond main, and no changed files: there is nothing to lose.
  if (ahead === 0 && !pr && item.branch && worktree && !worktree.missing && now - item.touched < NEW_DAYS * DAY)
    return result('progress', 'branch', 'New', 'No commits yet.');
  if (ahead === 0) return result('done', 'same', 'No commits', 'Safe to delete.');

  if (pr?.state === 'MERGED') {
    if (pr.newer === 0) return result('done', 'merge', 'Merged', 'Safe to delete.');
    if (pr.newer == null)
      return result('stale', 'question', 'Merged, may differ', "Couldn't compare with the merged PR.");
    return result('stale', 'question', 'Merged', `${plural(pr.newer, 'commit')} not in the merged PR.`);
  }
  if (pr?.state === 'CLOSED') return result('stale', 'question', 'PR closed', 'Closed without merging.');

  if (!githubOk) return result('stale', 'question', 'PR unknown', 'GitHub is unavailable.');
  if (stale) return result('stale', 'question', unpushed ? '' : 'No PR', 'No activity in over 30 days.');
  return unpushed
    ? result('progress', 'up', '', `Push ${plural(unpushed, 'commit')} and create a PR.`)
    : result('progress', 'branch', 'No PR', 'Create a PR.');
}
