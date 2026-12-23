import test from 'node:test';
import assert from 'node:assert/strict';
import { classify } from './classify.mjs';
import { parseStatus, parseWorktrees, LONG_LIVED } from './git.mjs';
import { pickPr, guessPrNumber, nameReviewRequests, reviewState } from './github.mjs';

const now = 1_800_000_000,
  day = 86400,
  ctx = { me: 'me', now };
const pr = o => ({
  number: 1,
  state: 'OPEN',
  author: 'me',
  newer: 0,
  behind: 0,
  checks: 'SUCCESS',
  review: null,
  draft: false,
  ...o,
});
const item = o => ({ ahead: 2, unpushed: 0, touched: now - day, worktree: null, pr: null, ...o });
const group = (o, c = {}) => classify(item(o), { ...ctx, ...c }).group;
const dirty = { changed: 3 },
  clean = { changed: 0 };

test('finished only when nothing would be lost', () => {
  assert.equal(group({ pr: pr({ state: 'MERGED' }), worktree: clean }), 'done');
  assert.equal(group({ ahead: 0, worktree: clean }), 'done');
  assert.notEqual(group({ pr: pr({ state: 'MERGED' }), worktree: dirty }), 'done');
  assert.notEqual(group({ ahead: 0, worktree: dirty }), 'done');
  assert.equal(group({ pr: pr({ state: 'MERGED', newer: 1 }) }), 'stale');
  assert.equal(group({ pr: pr({ state: 'MERGED', newer: null }) }), 'stale');
  assert.equal(group({ pr: pr({ state: 'CLOSED' }) }), 'stale');
  assert.equal(group({ ahead: 0, worktree: { error: 'x' } }), 'stale');
  assert.equal(group({ touched: now - 90 * day }), 'stale');
  assert.equal(group({}, { githubOk: false }), 'stale');
});
test('open pull requests go to whoever must act', () => {
  assert.equal(group({ pr: pr({ review: 'CHANGES_REQUESTED' }) }), 'attention');
  assert.equal(group({ pr: pr({ checks: 'FAILURE' }) }), 'attention');
  assert.equal(group({ pr: pr({ review: 'APPROVED' }) }), 'attention');
  assert.equal(group({ pr: pr({ conflicts: true, base: 'main' }) }), 'attention');
  assert.equal(group({ pr: pr({ author: 'you', conflicts: true }) }), 'review');
  assert.equal(group({ pr: pr({ replies: 2 }) }), 'attention');
  assert.equal(classify(item({ pr: pr({ replies: 1 }) }), ctx).next, 'Answer 1 review comment.');
  assert.equal(group({ pr: pr({ author: 'you', reviewRequested: true }) }), 'attention');
  assert.equal(group({ pr: pr({ author: 'you', checks: 'FAILURE' }) }), 'review');
  assert.equal(group({ pr: pr({ checks: 'PENDING', review: 'APPROVED' }) }), 'review');
  assert.equal(group({ pr: pr({}) }), 'review');
  assert.equal(group({ pr: pr({ newer: 2 }) }), 'progress');
  assert.equal(group({ pr: pr({}), worktree: dirty }), 'progress');
});
test('the merge queue comes before everything else', () => {
  const queue = o => ({ position: 3, checking: false, failed: false, ...o });
  const queued = classify(item({ pr: pr({ review: 'APPROVED', queue: queue({ checking: true }) }) }), ctx);
  assert.equal(queued.group, 'review');
  assert.equal(queued.reason, 'Queued, position 3');
  assert.equal(queued.next, 'In the merge queue at position 3, checks running.');
  assert.equal(group({ pr: pr({ queue: queue() }), worktree: dirty }), 'review');
  assert.equal(group({ pr: pr({ author: 'you', reviewRequested: true, queue: queue() }) }), 'review');
  assert.equal(group({ pr: pr({ queue: queue({ failed: true }) }) }), 'attention');
  assert.equal(group({ pr: pr({ author: 'you', queue: queue({ failed: true }) }) }), 'review');
  assert.equal(group({ pr: pr({ review: 'APPROVED', autoMerge: true }) }), 'review');
  assert.equal(group({ pr: pr({ checks: 'FAILURE', autoMerge: true }) }), 'attention');
});
test('reviews count where the branch does not require them', () => {
  const state = (reviews, { decision = null, asked = [] } = {}) =>
    reviewState({
      reviewDecision: decision,
      latestOpinionatedReviews: { nodes: reviews.map(([login, state]) => ({ state, author: login && { login } })) },
      reviewRequests: { nodes: asked.map(login => ({ requestedReviewer: login ? { login } : {} })) },
    });
  assert.equal(state([]), null);
  assert.equal(state([['ann', 'APPROVED']]), 'APPROVED');
  assert.equal(
    state([
      ['ann', 'APPROVED'],
      ['bob', 'CHANGES_REQUESTED'],
    ]),
    'CHANGES_REQUESTED',
  );
  assert.equal(state([['ann', 'DISMISSED']]), null);
  assert.equal(state([['ann', 'CHANGES_REQUESTED']], { asked: ['ann'] }), null);
  assert.equal(state([['ann', 'APPROVED']], { asked: ['bob', null] }), 'APPROVED');
  assert.equal(state([[null, 'APPROVED']], { asked: [null] }), 'APPROVED');
  assert.equal(state([['ann', 'APPROVED']], { decision: 'REVIEW_REQUIRED' }), 'REVIEW_REQUIRED');
});
test('work without a pull request', () => {
  assert.equal(group({ unpushed: 2 }), 'progress');
  assert.equal(group({}), 'progress');
  assert.equal(group({ worktree: dirty, touched: now - 60 * day }), 'stale');
  const fresh = { branch: 'x', ahead: 0, worktree: clean, touched: now - day };
  assert.equal(group(fresh), 'progress');
  assert.equal(group({ ...fresh, touched: now - 5 * day }), 'done');
  assert.equal(group({ ...fresh, worktree: null }), 'done');
  assert.equal(group({ ...fresh, worktree: { ...clean, missing: true } }), 'done');
});
test('review requests never share a name with something else', () => {
  const from = (number, owner, headName) => ({ number, owner, headName, author: 'ann' });
  assert.deepEqual(
    nameReviewRequests(
      [
        from(1, 'bob', 'master'),
        from(2, 'bob', 'fix'),
        from(3, 'bob', 'patch-1'),
        from(4, 'eve', 'patch-1'),
        from(5, null, 'patch-1'),
        from(6, 'eve', 'dev'),
        from(7, 'eve', 'dev'),
      ],
      ['master', 'x'],
    ),
    ['bob:master', 'fix', 'bob:patch-1', 'eve:patch-1', 'ann:patch-1', 'eve:dev#6', 'eve:dev#7'],
  );
});
test('parses git output', () => {
  assert.deepEqual(parseStatus(' M a b.txt\0R  new\0old\0?? c\0'), ['a b.txt', 'new', 'c']);
  const [a, b] = parseWorktrees(
    'worktree /x y\0HEAD 1\0branch refs/heads/a/b\0\0worktree /z\0HEAD 2\0detached\0prunable gone\0\0',
  );
  assert.deepEqual([a.path, a.branch, b.branch, b.missing], ['/x y', 'a/b', null, true]);
});
test('matches pull requests to branches', () => {
  const c = o => ({ head: 'h', owner: 'stranger', state: 'MERGED', created: '2026-01-01', ...o }),
    owners = new Set(['mine']);
  assert.equal(pickPr({ sha: 'x' }, [c({})], owners), null);
  assert.equal(pickPr({ sha: 'h' }, [c({ number: 7 })], owners).number, 7);
  assert.equal(
    pickPr(
      { sha: 'x' },
      [c({ owner: 'Mine', number: 1, created: '2026-05-01' }), c({ owner: 'mine', number: 2, state: 'OPEN' })],
      owners,
    ).number,
    2,
  );
  assert.equal(guessPrNumber({ name: 'pr4020_review' }), 4020);
  assert.equal(guessPrNumber({ name: 'print_command' }), null);
});
test('only real release branches are left out', () => {
  for (const n of ['main', '8.3', 'release/9.0', 'release-v2']) assert.ok(LONG_LIVED.test(n), n);
  for (const n of ['release-session-lock-polls', 'fix-8.3', 'main-menu']) assert.ok(!LONG_LIVED.test(n), n);
});
