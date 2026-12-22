// Reads one branch: its commits, where a push goes, and how it differs from the remote. Nothing here writes.
import { ignoredFiles, unfinishedOperation, whyNotDiscard } from './cleanup.mjs';
import { changedFiles, folderState, isLongLived, run, shortName } from './git.mjs';

const MAX_COMMITS = 200,
  MAX_MAIN_COMMITS = 100,
  COMMIT_LIMIT = 5000;

export async function currentSha(repo, item) {
  if (item.branch)
    return (await run('git', ['rev-parse', '--verify', `refs/heads/${item.branch}`], { cwd: repo.dir })).trim();
  return (await run('git', ['rev-parse', 'HEAD'], { cwd: item.worktree.path })).trim();
}

// The long-lived branch this one is closest to, so a backport is compared with its release and not with main.
export async function closestBase(repo, sha) {
  const candidates = await Promise.all(
    repo.landed.map(async ref => ({
      ref,
      n: Number(await run('git', ['rev-list', '--count', sha, '--not', ref], { cwd: repo.dir })),
    })),
  );
  const { ref } = candidates.reduce((best, c) => (c.n < best.n ? c : best));
  const mergeBase = (await run('git', ['merge-base', ref, sha], { cwd: repo.dir }).catch(() => '')).trim() || null;
  return { ref, name: shortName(ref), sha: mergeBase };
}

// Remotes with the GitHub owner each one belongs to.
async function readRemotes(repo) {
  const out = await run('git', ['remote', '-v'], { cwd: repo.dir });
  return [...out.matchAll(/^(\S+)\t(\S+) \(push\)$/gm)].map(([, name, url]) => ({ name, url, owner: ownerOf(url) }));
}
const ownerOf = url => /github\.com[:/]([^/\s]+)\//.exec(url)?.[1] ?? null;

// Where a push of this branch goes: { remote, owner, branch, track }, or { why } when it cannot be pushed from here.
export async function pushTarget(repo, item) {
  if (!item.branch) return { why: 'detached HEAD' };
  const setting = key =>
    run('git', ['config', '--get', key], { cwd: repo.dir }).then(
      s => s.trim(),
      () => null,
    );
  const [remotes, pushRemote, remote, merge, pushDefault] = await Promise.all([
    readRemotes(repo),
    setting(`branch.${item.branch}.pushRemote`),
    setting(`branch.${item.branch}.remote`),
    setting(`branch.${item.branch}.merge`),
    setting('remote.pushDefault'),
  ]);
  const upstream = merge?.startsWith('refs/heads/') ? merge.slice(11) : null;
  // A new branch often follows the branch it was started from, such as origin/main. That is not where it should go.
  // The remote "." means it follows another local branch, which a push would move.
  const follows = upstream && remote !== '.' && (upstream === item.branch || !isLongLived(repo, upstream)),
    track = !merge || (upstream && !follows);
  const target = (pushRemoteName, branch) => ({
    remote: pushRemoteName,
    owner: remotes.find(r => r.name === pushRemoteName)?.owner ?? ownerOf(pushRemoteName),
    branch,
    track: track && remotes.some(r => r.name === pushRemoteName),
  });
  if (item.pr?.state === 'OPEN') {
    const configured =
      follows &&
      [pushRemote, remote].filter(Boolean).find(n => target(n).owner?.toLowerCase() === item.pr.owner?.toLowerCase());
    const remoteName =
      configured || remotes.find(r => r.owner && r.owner.toLowerCase() === item.pr.owner?.toLowerCase())?.name;
    if (remoteName) return target(remoteName, item.pr.headName);
    return { why: `no remote for ${item.pr.owner ?? 'a deleted account'}` };
  }
  const pushRemoteName =
    pushRemote ??
    (follows ? remote : null) ??
    pushDefault ??
    remotes.find(r => r.owner && r.owner.toLowerCase() === repo.me?.toLowerCase())?.name ??
    (remotes.find(r => r.name === 'origin') ?? remotes[0])?.name;
  return pushRemoteName ? target(pushRemoteName, follows ? upstream : item.branch) : { why: 'no remote' };
}

// The published version of this branch, and how the local one differs from it.
// ahead: commits to push. behind: commits to get. own: commits that moving to the published version would leave behind.
export async function readPublished(repo, item, sha, target) {
  const git = (...args) => run('git', args, { cwd: repo.dir }),
    commit = ref =>
      git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`).then(
        s => s.trim(),
        () => null,
      );
  // Main and release branches follow origin, even when they are set up to follow a fork
  const source =
      item.longLived && item.branch && (await commit(`refs/remotes/origin/${item.branch}`))
        ? { remote: 'origin', branch: item.branch }
        : (target ?? (await pushTarget(repo, item))),
    prHead = item.pr?.state === 'OPEN' ? item.pr.head : null;
  const publishedSha = prHead
    ? await commit(prHead)
    : source.remote
      ? await commit(`refs/remotes/${source.remote}/${source.branch}`)
      : null;
  if (!publishedSha)
    return {
      sha: null,
      from: null,
      unknown: Boolean(prHead),
      ahead: null,
      behind: null,
      own: Number(await git('rev-list', '--count', sha, '--not', ...repo.landed)),
    };
  const countCommits = (...args) => git('rev-list', '--count', ...args).then(Number);
  const [ahead, behind, own] = await Promise.all([
    countCommits(sha, '--not', publishedSha),
    countCommits(publishedSha, '--not', sha),
    countCommits(sha, '--not', publishedSha, ...repo.landed),
  ]);
  return { sha: publishedSha, from: source.remote ? `${source.remote}/${source.branch}` : null, ahead, behind, own };
}

// The branch before its latest change, when that was a changed message. Git keeps this in the history of the branch.
export const EDITED = 'wipfel: change a commit message';
export async function lastEdit(repo, item, sha) {
  if (!item.branch || item.longLived) return null;
  const log = await run(
    'git',
    ['log', '-g', '-2', '--no-show-signature', '--format=%H%x00%T%x00%gs', `refs/heads/${item.branch}`, '--'],
    { cwd: repo.dir },
  ).catch(() => '');
  const [latest, before] = log
    .trim()
    .split('\n')
    .map(l => l.split('\0'));
  return before && latest[0] === sha && latest[2] === EDITED && latest[1] === before[1] ? before[0] : null;
}

const COMMIT_FORMAT = '%H%x00%ct%x00%an%x00%P%x00%s%x00%b%x00%B';
// Seven fields for each commit, separated by null bytes because a message has lines of its own.
function parseCommits(log) {
  const fields = log.split('\0'),
    commits = [];
  for (let i = 0; i + 6 < fields.length; i += 7) {
    const [sha, at, author, parents, subject, body, message] = fields.slice(i, i + 7);
    commits.push({
      sha,
      at: Number(at),
      author,
      subject,
      body: body.trim(),
      message: message.trim(),
      merge: parents.includes(' '),
    });
  }
  return commits;
}

// The commits of a branch whose changes are not in `head`, compared by patch, so a rebased copy counts as the same.
const commitsMissingFrom = (repo, head, sha) =>
  run('git', ['cherry', head, sha], { cwd: repo.dir }).then(
    out =>
      new Set(
        out
          .split('\n')
          .filter(line => line[0] === '+')
          .map(line => line.slice(2)),
      ),
    () => new Set(),
  );

// What the page shows first: the part that most likely needs a look.
function firstToShow(item, commits, hasUncommitted, prDiffers) {
  if (item.longLived && commits.length) return commits[0].sha;
  if (hasUncommitted) return 'uncommitted';
  const extra = commits.find(commit => commit.extra);
  if (extra) return extra.sha;
  return commits.length || !prDiffers ? 'branch' : 'pr';
}

// `limit` is how many commits to list.
export async function readDetail(repo, item, limit) {
  if (item.remoteOnly)
    return { name: item.name, remoteOnly: true, commits: [], total: 0, uncommitted: 0, prDiffers: true, start: 'pr' };
  const git = (...args) => run('git', args, { cwd: repo.dir });
  const sha = await currentSha(repo, item),
    base = await closestBase(repo, sha),
    hasWorktree = item.worktree && !item.worktree.missing;
  // Main and release branches show their history, with what is new on origin at the top. Other branches show what they add to those.
  const pushTo = await pushTarget(repo, item),
    published = await readPublished(repo, item, sha, pushTo);
  const range = item.longLived
      ? [...(published.sha ? [published.sha] : []), sha, '--date-order']
      : [sha, '--not', base.ref],
    maxCount = Math.min(limit || (item.longLived ? MAX_MAIN_COMMITS : MAX_COMMITS), COMMIT_LIMIT);
  const [
    log,
    total,
    localOnly,
    notInPr,
    files,
    state,
    ignored,
    unfinished,
    cannotDiscard,
    baseNews,
    lastBody,
    edited,
    incoming,
  ] = await Promise.all([
    git('log', '-z', '--no-show-signature', `--max-count=${maxCount}`, `--format=${COMMIT_FORMAT}`, ...range),
    git('rev-list', '--count', ...range).then(Number),
    git('rev-list', sha, '--not', '--remotes').then(s => new Set(s.split('\n'))),
    item.pr?.state === 'MERGED' && item.pr.newer ? commitsMissingFrom(repo, item.pr.head, sha) : new Set(),
    hasWorktree ? changedFiles(item.worktree.path) : [],
    hasWorktree ? folderState(item.worktree.path) : null,
    hasWorktree ? ignoredFiles(item.worktree.path) : [],
    hasWorktree ? unfinishedOperation(item.worktree.path) : false,
    whyNotDiscard(item),
    git('rev-list', '--count', base.ref, '--not', sha).then(Number),
    git('log', '-1', '--no-show-signature', '--format=%b', sha),
    lastEdit(repo, item, sha),
    item.longLived && published.behind
      ? git('rev-list', published.sha, '--not', sha).then(s => new Set(s.split('\n')))
      : new Set(),
  ]);
  const commits = parseCommits(log).map(commit => ({
    ...commit,
    local: localOnly.has(commit.sha),
    extra: notInPr.has(commit.sha),
    incoming: incoming.has(commit.sha),
  }));
  // The default title of a pull request. The first commit is not always among those listed.
  const oldestSubject =
    total > commits.length && !item.longLived
      ? (await git('log', '-1', '--no-show-signature', `--skip=${total - 1}`, '--format=%s', ...range)).trim()
      : (commits.at(-1)?.subject ?? '');
  // An open pull request can hold changes this branch does not have, for example in a worktree made only to review it.
  const prDiffers = item.pr?.state === 'OPEN' && item.pr.head !== sha;
  return {
    name: item.name,
    sha,
    base: base.name,
    from: base.sha,
    commits,
    total,
    first: oldestSubject,
    uncommitted: files.length,
    prDiffers,
    state,
    ignored,
    unfinished,
    cannotDiscard,
    push: pushTo,
    published,
    baseNews,
    edited: Boolean(edited),
    message: lastBody.trim(),
    start: firstToShow(item, commits, files.length > 0, prDiffers),
  };
}
