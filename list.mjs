// The list of branches: reads the repo and its pull requests, and sorts them into groups.
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { defaultFolder } from './actions.mjs';
import { classify } from './classify.mjs';
import { listDeleted } from './cleanup.mjs';
import { comparePrs, isLongLived, readRepo, run, shortName } from './git.mjs';
import { nameReviewRequests } from './github.mjs';
import { isKept, readKept } from './marks.mjs';

// Reads everything and sorts it into groups.
// How: shown (known pull requests, perhaps old), settled (after a running update), recent, fresh, or safe (recent, or none at all).
export async function readAll(dir, cache, freshness) {
  const started = Date.now(),
    repo = await readRepo(dir),
    localMs = Date.now() - started;
  const github =
      freshness === 'settled'
        ? await cache.settled(repo)
        : await cache.get(repo, freshness === 'safe' ? 'recent' : freshness),
    githubError = github.error;
  if (freshness === 'safe' && !github.recent) github.data = null;
  const githubData = github.data,
    requested = new Map((githubData?.requested ?? []).map(p => [p.number, p]));
  const isMainOrRelease = item => item.branch && isLongLived(repo, item.branch);
  const items = repo.items.filter(item => !isMainOrRelease(item));
  for (const item of items) {
    const pr = githubData?.byItem.get(item.name);
    item.pr = pr ? { ...pr, reviewRequested: requested.has(pr.number) } : null;
  }
  await comparePrs(repo, items);
  repo.me = githubData?.me ?? null;
  repo.slug = githubData?.slug ?? null;
  repo.remote = githubData?.remote ?? 'origin';
  const knownNumbers = new Set(items.map(item => item.pr?.number));
  const otherRequests = [...requested.values()].filter(pr => !knownNumbers.has(pr.number)),
    names = nameReviewRequests(
      otherRequests,
      repo.items.map(item => item.name),
    );
  for (const [index, pr] of otherRequests.entries())
    items.push({
      name: names[index],
      branch: null,
      remoteOnly: true,
      touched: Date.parse(pr.created) / 1000,
      ahead: 1,
      unpushed: 0,
      worktree: null,
      pr: { ...pr, reviewRequested: true, newer: 0, behind: 0 },
    });

  const ctx = { me: githubData?.me, now: Date.now() / 1000, githubOk: Boolean(githubData) };
  for (const item of items) Object.assign(item, classify(item, ctx));
  const kept = await readKept(repo);
  for (const item of items) item.kept = item.group === 'stale' && isKept(kept, item);
  const longLived = await Promise.all(repo.items.filter(isMainOrRelease).map(item => describeLongLived(repo, item)));
  longLived.sort(
    (a, b) =>
      (b.name === repo.mainName) - (a.name === repo.mainName) || b.name.localeCompare(a.name, 'en', { numeric: true }),
  );
  const byName = new Map([...items, ...longLived].map(item => [item.name, item]));
  return { repo, byName, items, longLived, githubData, github, githubError, localMs, started };
}

// Main and release branches are not part of the list, but have pages of their own.
async function describeLongLived(repo, item) {
  const originRef = `refs/remotes/origin/${item.name}`,
    onOrigin = repo.landed.includes(originRef),
    changed = item.worktree?.changed;
  const behind = onOrigin
    ? Number(await run('git', ['rev-list', '--count', originRef, '--not', item.sha], { cwd: repo.dir }))
    : 0;
  let next = onOrigin ? 'Up to date with origin' : '';
  if (behind) next = `${behind} commit${behind === 1 ? '' : 's'} behind origin`;
  if (changed) next = 'Commit to a new branch.';
  return Object.assign(item, {
    longLived: true,
    pr: null,
    group: 'progress',
    icon: changed ? 'pen' : behind ? 'down' : 'branch',
    reason: 'Main or release branch',
    behindOrigin: behind,
    next,
  });
}

const toPageItem = (item, id) => ({
  id,
  name: item.name,
  branch: item.branch,
  subject: item.subject ?? null,
  touched: item.touched,
  ahead: item.ahead ?? 0,
  unpushed: item.unpushed,
  remoteOnly: !!item.remoteOnly,
  longLived: !!item.longLived,
  behindOrigin: item.behindOrigin ?? 0,
  kept: !!item.kept,
  folder: item.worktree?.path ?? null,
  primary: !!item.worktree?.primary,
  missing: !!item.worktree?.missing,
  changed: item.worktree?.changed ?? 0,
  pr: item.pr && {
    number: item.pr.number,
    title: item.pr.title,
    url: item.pr.url,
    state: item.pr.state,
    author: item.pr.author,
    newer: item.pr.newer,
    behind: item.pr.behind,
    queued: Boolean(item.pr.queue),
  },
  group: item.group,
  icon: item.icon,
  reason: item.reason,
  next: item.next,
});

export async function listBranches(dir, { read, token, tools }) {
  const { repo, items, longLived, githubData, github, githubError, localMs, started } = read;
  return {
    token,
    name: repo.name,
    dir,
    slug: githubData?.slug ?? null,
    githubAt: github.at,
    updating: github.updating,
    githubError,
    githubMissing: githubData?.missing ?? null,
    localMs,
    totalMs: Date.now() - started,
    me: repo.me,
    mayWrite: githubData?.mayWrite ?? false,
    tools: tools.map(({ id, label }) => ({ id, label })),
    newFolders: await defaultFolder(repo),
    bases: repo.landed.map(shortName),
    fetchedAt: await stat(path.join(repo.common, 'FETCH_HEAD')).then(
      s => s.mtimeMs,
      () => null,
    ),
    longLived: longLived.map((item, index) => toPageItem(item, `l${index}`)),
    deleted: (await listDeleted(repo)).length,
    items: items.map(toPageItem),
  };
}
