// Reads pull requests through the gh command, so its login is used and no token is handled here.
import { run, mapConcurrently } from './git.mjs';

const PR_FIELDS = `number title url state isDraft headRefName headRefOid createdAt
  headRepositoryOwner { login } author { login }`;
export const REVIEW_FIELDS = `reviewDecision
  latestOpinionatedReviews(first: 50, writersOnly: true) { nodes { state author { login } } }
  reviewRequests(first: 50) { nodes { requestedReviewer { ... on User { login } } } }`;
// How far a merge has got that GitHub does later: in the merge queue, or when all requirements are met.
export const LATER_FIELDS = 'mergeQueueEntry { state position } autoMergeRequest { enabledAt }';
export const mergeLater = node => ({
  queue: node.mergeQueueEntry && {
    position: node.mergeQueueEntry.position,
    checking: node.mergeQueueEntry.state === 'AWAITING_CHECKS',
    failed: node.mergeQueueEntry.state === 'UNMERGEABLE',
  },
  autoMerge: Boolean(node.autoMergeRequest),
});

// GitHub only decides this where the base branch requires reviews. Elsewhere the latest reviews by people with write access
// count, except from those who were asked to review again.
export function reviewState(node) {
  if (node.reviewDecision) return node.reviewDecision;
  const askedAgain = new Set(
      node.reviewRequests.nodes.map(request => request.requestedReviewer?.login).filter(Boolean),
    ),
    states = node.latestOpinionatedReviews.nodes.filter(r => !askedAgain.has(r.author?.login)).map(r => r.state);
  return ['CHANGES_REQUESTED', 'APPROVED'].find(s => states.includes(s)) ?? null;
}

// What decides whether an open pull request needs something from you
const STATUS_FIELDS = `${REVIEW_FIELDS} ${LATER_FIELDS} baseRefName mergeable
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
  reviewThreads(last: 60) { nodes { isResolved comments(last: 1) { nodes { author { login } } } } }`;
// replies: open review comments where someone else had the last word
const toStatus = (node, me) => ({
  review: reviewState(node),
  ...mergeLater(node),
  checks: node.commits.nodes[0]?.commit.statusCheckRollup?.state ?? null,
  base: node.baseRefName,
  conflicts: node.mergeable === 'CONFLICTING',
  replies: node.reviewThreads.nodes.filter(
    thread => !thread.isResolved && thread.comments.nodes.length && thread.comments.nodes[0].author?.login !== me,
  ).length,
});

// GitHub can answer a query in part. That is fine for a pull request number that doesn't exist, and `onMissing` is told about
// what the login may not read. Anything else, such as a timeout, counts as a failure, so it never replaces complete data.
export async function graphql(dir, query, variables, onMissing = () => {}) {
  let out;
  try {
    out = await run('gh', ['api', 'graphql', '--input', '-'], {
      cwd: dir,
      input: JSON.stringify({ query, variables }),
    });
  } catch (e) {
    let answer;
    try {
      answer = JSON.parse(e.cause.stdout);
    } catch {
      throw e;
    }
    const errors = answer.errors ?? [],
      failure = errors.find(x => !['NOT_FOUND', 'FORBIDDEN'].includes(x.type)),
      denied = errors.find(x => x.type === 'FORBIDDEN');
    if (!answer.data?.repository || failure) throw new Error((failure ?? errors[0])?.message ?? e.message);
    if (denied) onMissing(denied.message);
    return answer.data;
  }
  return JSON.parse(out).data;
}

export const mayWrite = repository => ['ADMIN', 'MAINTAIN', 'WRITE'].includes(repository.viewerPermission);

const toPr = node => ({
  number: node.number,
  title: node.title,
  url: node.url,
  state: node.state,
  draft: node.isDraft,
  head: node.headRefOid,
  headName: node.headRefName,
  created: node.createdAt,
  owner: node.headRepositoryOwner?.login ?? null,
  author: node.author?.login ?? 'ghost',
  review: null,
  checks: null,
});

// Names for pull requests that are not checked out. Everything is looked up by name, and forks often use one that exists
// here too, such as master or patch-1. Those get GitHub's owner:branch, and the number if even that is not enough.
export function nameReviewRequests(prs, taken) {
  const count = names => names.reduce((m, n) => m.set(n, (m.get(n) ?? 0) + 1), new Map()),
    ownerAndBranch = p => `${p.owner ?? p.author}:${p.headName}`;
  const shortCounts = count([...taken, ...prs.map(p => p.headName)]),
    longCounts = count(prs.map(ownerAndBranch));
  return prs.map(p =>
    shortCounts.get(p.headName) === 1
      ? p.headName
      : longCounts.get(ownerAndBranch(p)) === 1
        ? ownerAndBranch(p)
        : `${ownerAndBranch(p)}#${p.number}`,
  );
}

export const guessPrNumber = item =>
  item.prNumber ?? (Number(/^(?:pr|pull)[-_/]?(\d+)(?!\d)/i.exec(item.name ?? '')?.[1]) || null);

export function pickPr(item, candidates, owners) {
  const matching = candidates.filter(p => p.head === item.sha || owners.has(p.owner?.toLowerCase()));
  matching.sort((a, b) => (b.state === 'OPEN') - (a.state === 'OPEN') || b.created.localeCompare(a.created));
  return matching[0] ?? null;
}

export async function readGithub(repo) {
  const remotes = await run('git', ['remote', '-v'], { cwd: repo.dir });
  const slugs = [...remotes.matchAll(/^(\S+)\t\S*github\.com[:/]([^/\s]+)\/(\S+?)(?:\.git)? \(fetch\)$/gm)];
  const origin = slugs.find(match => match[1] === 'origin') ?? slugs[0];
  if (!origin) return { remote: null, slug: null, me: null, mayWrite: false, byItem: new Map(), requested: [] }; // not on GitHub, so there are no pull requests
  const [, , owner, name] = origin,
    variables = { owner, name };
  const owners = new Set(slugs.map(match => match[2].toLowerCase()));
  const items = repo.items.filter(item => item.name !== repo.mainName);

  const chunks = [];
  for (let item = 0; item < items.length; item += 40) chunks.push(items.slice(item, item + 40));
  const byItem = new Map();
  let missing = null;
  const onMissing = match => {
    missing ??= match;
  };
  const [viewerData] = await Promise.all([
    graphql(
      repo.dir,
      `query($q: String!, $owner: String!, $name: String!) { viewer { login } repository(owner: $owner, name: $name) { viewerPermission }
      search(query: $q, type: ISSUE, first: 100) { issueCount nodes { ... on PullRequest { ${PR_FIELDS} } } } }`,
      { ...variables, q: `repo:${owner}/${name} is:pr is:open review-requested:@me` },
      onMissing,
    ),
    mapConcurrently(chunks, 5, async chunk => {
      const queries = chunk
        .map((item, k) => {
          const n = guessPrNumber(item);
          return (
            (item.branch
              ? `b${k}: pullRequests(headRefName: ${JSON.stringify(item.branch)}, first: 5, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { ${PR_FIELDS} } }\n`
              : '') + (n ? `n${k}: pullRequest(number: ${n}) { ${PR_FIELDS} }\n` : '')
          );
        })
        .join('');
      if (!queries) return;
      const data = await graphql(
        repo.dir,
        `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${queries} } }`,
        variables,
        onMissing,
      );
      chunk.forEach((item, k) => {
        const named = pickPr(item, (data.repository[`b${k}`]?.nodes ?? []).map(toPr), owners),
          numbered = data.repository[`n${k}`];
        const pr = named ?? (numbered ? toPr(numbered) : null);
        if (pr) byItem.set(item.name, pr);
      });
    }),
  ]);
  const requested = (viewerData.search?.nodes ?? []).filter(Boolean).map(toPr);
  if (viewerData.search?.issueCount > 100)
    missing ??= `only 100 of ${viewerData.search.issueCount} review requests are shown`;
  // These are slow to fetch, and only matter while a pull request is open.
  const open = [...byItem.values(), ...requested].filter(p => p.state === 'OPEN');
  const numbers = [...new Set(open.map(p => p.number))],
    groups = [];
  for (let item = 0; item < numbers.length; item += 20) groups.push(numbers.slice(item, item + 20));
  await mapConcurrently(groups, 5, async group => {
    const queries = group.map(n => `n${n}: pullRequest(number: ${n}) { ${STATUS_FIELDS} }`).join('\n');
    const { repository } = await graphql(
      repo.dir,
      `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${queries} } }`,
      variables,
      onMissing,
    );
    for (const p of open)
      if (repository[`n${p.number}`]) Object.assign(p, toStatus(repository[`n${p.number}`], viewerData.viewer.login));
  });
  return {
    remote: origin[1],
    slug: `${owner}/${name}`,
    me: viewerData.viewer.login,
    mayWrite: mayWrite(viewerData.repository),
    byItem,
    requested,
    missing,
  };
}

// One pull request, for updating the list right after something was done to it.
export async function readOnePr(repo, slug, number) {
  const [owner, name] = slug.split('/');
  const {
    repository: { pullRequest: node },
  } = await graphql(
    repo.dir,
    `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { ${PR_FIELDS} ${STATUS_FIELDS} } } }`,
    { owner, name, number },
  );
  return { ...toPr(node), ...toStatus(node, repo.me) };
}
