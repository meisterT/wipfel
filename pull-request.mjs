// Reads one pull request: checks, comments, reviews and conflicts. Nothing here writes to the repo.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { run } from './git.mjs';
import { graphql, LATER_FIELDS, mayWrite as mayWriteTo, mergeLater, REVIEW_FIELDS, reviewState } from './github.mjs';

// Which files a merge into the target branch would conflict in, as of the last fetch. Null when that can't be told.
// git writes the merged files while finding out, so those go to a folder of their own and not into the repository.
export async function conflictFiles(repo, base, head) {
  const target = `refs/remotes/${repo.remote ?? 'origin'}/${base}`,
    temp = await mkdtemp(path.join(tmpdir(), 'wipfel-'));
  try {
    const objects = path.resolve(
      repo.dir,
      (await run('git', ['rev-parse', '--git-path', 'objects'], { cwd: repo.dir })).trim(),
    );
    const out = await run('git', ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', target, head], {
      cwd: repo.dir,
      env: { GIT_OBJECT_DIRECTORY: temp, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects },
    }).catch(e => {
      if (e.cause?.stdout) return e.cause.stdout; // exit code 1 means there are conflicts
      throw e;
    });
    return out.split('\0').slice(1).filter(Boolean);
  } catch {
    return null;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const httpsUrl = url => (/^https:\/\//.test(url ?? '') ? url : null);
const loginOf = a => a?.login ?? 'ghost';

const QUERY = `
  query ($owner: String!, $name: String!, $number: Int!) {
    viewer {
      login
    }
    repository(owner: $owner, name: $name) {
      viewerPermission
      mergeCommitAllowed
      squashMergeAllowed
      rebaseMergeAllowed
      viewerDefaultMergeMethod
      pullRequest(number: $number) {
        title
        url
        state
        isDraft
        body
        baseRefName
        mergeable
        mergeStateStatus
        ${REVIEW_FIELDS}
        ${LATER_FIELDS}
        isMergeQueueEnabled
        mergeQueue {
          url
          configuration {
            mergeMethod
          }
        }
        headRefOid
        createdAt
        mergedAt
        author {
          login
        }
        comments(last: 30) {
          totalCount
          nodes {
            author {
              login
            }
            body
            createdAt
            url
          }
        }
        reviews(last: 30) {
          totalCount
          nodes {
            author {
              login
            }
            state
            body
            submittedAt
            url
          }
        }
        reviewThreads(last: 60) {
          totalCount
          nodes {
            id
            viewerCanReply
            viewerCanResolve
            viewerCanUnresolve
            isResolved
            isOutdated
            path
            line
            originalLine
            diffSide
            comments(first: 20) {
              totalCount
              nodes {
                author {
                  login
                }
                body
                createdAt
                url
              }
            }
          }
        }
        commits(last: 1) {
          nodes {
            commit {
              statusCheckRollup {
                contexts(first: 100) {
                  totalCount
                  nodes {
                    __typename
                    ... on CheckRun {
                      name
                      status
                      conclusion
                      detailsUrl
                    }
                    ... on StatusContext {
                      context
                      state
                      targetUrl
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

const RUNNING = ['PENDING', 'EXPECTED'],
  SKIPPED = ['NEUTRAL', 'SKIPPED', 'STALE'];
// GitHub has two kinds of checks: check runs, such as GitHub Actions, and statuses set by other services.
function toCheck(node) {
  const isRun = node.__typename === 'CheckRun',
    url = httpsUrl(isRun ? node.detailsUrl : node.targetUrl);
  const result = !isRun ? node.state : node.status === 'COMPLETED' ? node.conclusion : 'PENDING';
  let state = 'failed';
  if (result === 'SUCCESS') state = 'passed';
  else if (RUNNING.includes(result)) state = 'running';
  else if (SKIPPED.includes(result)) state = 'skipped';
  const [, run, job] = /\/actions\/runs\/(\d+)(?:\/job\/(\d+))?/.exec(url ?? '') ?? [];
  return {
    name: isRun ? node.name : node.context,
    state,
    url,
    run: (state === 'failed' && run) || null,
    job: (state === 'failed' && job) || null,
  };
}

const toComment = node => ({
  author: loginOf(node.author),
  text: (node.body ?? '').trim(),
  at: Date.parse(node.createdAt ?? node.submittedAt) / 1000,
  url: httpsUrl(node.url),
});

// How many entries GitHub left out of a list
const countLeft = list => Math.max(0, (list?.totalCount ?? 0) - (list?.nodes.length ?? 0));

const toThread = node => ({
  id: node.id,
  mayReply: Boolean(node.viewerCanReply),
  mayResolve: Boolean(node.isResolved ? node.viewerCanUnresolve : node.viewerCanResolve),
  path: node.path,
  line: node.line ?? node.originalLine,
  side: node.diffSide === 'LEFT' ? 'old' : 'new',
  resolved: node.isResolved,
  outdated: node.isOutdated,
  left: countLeft(node.comments),
  comments: node.comments.nodes.map(toComment),
});

// Comments and reviews in one list. A review without a text only counts when it approves or asks for changes.
function toConversation(pr) {
  const reviews = pr.reviews.nodes.filter(
    review => review.submittedAt && (review.state !== 'COMMENTED' || review.body?.trim()),
  );
  return [
    ...pr.comments.nodes.map(toComment),
    ...reviews.map(review => ({ ...toComment(review), review: review.state })),
  ].sort((a, b) => a.at - b.at);
}

// The ways this repo allows to merge, the preferred one first.
function mergeMethods(repository) {
  const preferred = repository.viewerDefaultMergeMethod?.toLowerCase();
  return [
    repository.mergeCommitAllowed && 'merge',
    repository.squashMergeAllowed && 'squash',
    repository.rebaseMergeAllowed && 'rebase',
  ]
    .filter(Boolean)
    .sort((a, b) => (b === preferred) - (a === preferred));
}

export async function readPr(repo, number) {
  const [owner, name] = repo.slug.split('/'),
    { viewer, repository } = await graphql(repo.dir, QUERY, { owner, name, number }),
    pr = repository.pullRequest;
  const contexts = pr.commits.nodes[0]?.commit.statusCheckRollup?.contexts,
    checks = (contexts?.nodes ?? []).filter(Boolean).map(toCheck);
  const isOpen = pr.state === 'OPEN',
    isMine = loginOf(pr.author) === viewer.login,
    mayWrite = mayWriteTo(repository),
    conflicts = isOpen && pr.mergeable === 'CONFLICTING';
  const later = mergeLater(pr),
    usesQueue = pr.isMergeQueueEnabled;
  const mayMerge =
    isOpen && !later.queue && !later.autoMerge && !pr.isDraft && mayWrite && pr.mergeable !== 'CONFLICTING';
  return {
    number,
    title: pr.title,
    url: httpsUrl(pr.url),
    state: pr.state,
    draft: pr.isDraft,
    author: loginOf(pr.author),
    mine: isMine,
    base: pr.baseRefName,
    head: pr.headRefOid,
    body: (pr.body ?? '').trim(),
    mayFinish: pr.isDraft && (isMine || mayWrite),
    merge: mayMerge
      ? {
          methods: usesQueue ? ['queue'] : mergeMethods(repository),
          queueMethod: usesQueue ? (pr.mergeQueue?.configuration?.mergeMethod.toLowerCase() ?? null) : null,
          clean: ['CLEAN', 'HAS_HOOKS'].includes(pr.mergeStateStatus),
          status: pr.mergeStateStatus,
        }
      : null,
    status: pr.mergeStateStatus,
    approval: reviewState(pr),
    ...later,
    queueUrl: httpsUrl(pr.mergeQueue?.url),
    conflicts,
    conflictFiles: conflicts ? await conflictFiles(repo, pr.baseRefName, pr.headRefOid) : null,
    checks,
    runs: mayWrite || isMine ? [...new Set(checks.map(check => check.run).filter(Boolean))] : [], // to run again
    threads: pr.reviewThreads.nodes.filter(thread => thread.comments.nodes.length).map(toThread),
    talk: toConversation(pr),
    left: {
      checks: countLeft(contexts),
      threads: countLeft(pr.reviewThreads),
      talk: countLeft(pr.comments) + countLeft(pr.reviews),
    },
  };
}

const LOG_LINES = 300;
// The end of a failed job's log up to its last error, without the columns and timestamps in front of each line.
export function trimLog(text) {
  const lines = text
    .replace(/\r/g, '')
    .trimEnd()
    .split('\n')
    .map(line =>
      line
        .replace(/^[^\t]*\t[^\t]*\t/, '')
        .replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, '')
        .replace(/\x1b\[[\d;]*[A-Za-z]/g, ''),
    );
  const lastError = lines.findLastIndex(line => line.startsWith('##[error]')),
    relevant = lastError < 0 ? lines : lines.slice(0, lastError + 1);
  return {
    cut: Math.max(0, relevant.length - LOG_LINES),
    lines: relevant
      .slice(-LOG_LINES)
      .filter(line => line !== '##[endgroup]')
      .map(line => line.replace(/^##\[error\]/, 'Error: ').replace(/^##\[\w+\]/, '')),
  };
}
export async function readLog(repo, job) {
  if (!/^\d+$/.test(job)) throw new Error('Unexpected request');
  return trimLog(
    await run('gh', ['run', 'view', `--job=${job}`, `--repo=${repo.slug}`, '--log-failed'], { cwd: repo.dir }),
  );
}
