// Everything the buttons do besides deleting: commit, push, pull requests, worktrees.
// Each action checks again what the page showed, and refuses when that is out of date.
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { REFUSE_UNTRACKED, ignoredFiles, submoduleProblem, submodules, unfinishedOperation } from './cleanup.mjs';
import { EDITED, closestBase, currentSha, lastEdit, pushTarget, readPublished } from './detail.mjs';
import { changedFiles, folderState, isLongLived, remoteBranches, run, shortName } from './git.mjs';
import { graphql } from './github.mjs';

const SLOW = 10 * 60_000; // hooks can run a whole test suite
// Hooks and programs get the user's own language settings, and nothing may wait for typed input.
const env = { LC_ALL: process.env.LC_ALL, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GH_PROMPT_DISABLED: '1' };
const exists = p =>
  stat(p).then(
    () => true,
    () => false,
  );

// Runs a command and, when it fails, keeps all it said: a failing hook explains itself over many lines.
async function runOrExplain(cmd, args, options) {
  try {
    return await run(cmd, args, { timeout: SLOW, ...options, env: { ...env, ...options.env } });
  } catch (e) {
    const output = `${e.cause?.stderr ?? ''}\n${e.cause?.stdout ?? ''}`.trim();
    throw new Error(e.cause?.killed ? 'Timed out' : output.slice(-4000) || e.message);
  }
}

async function usableWorktree(item) {
  const worktree = item.worktree;
  if (!worktree || worktree.missing) throw new Error('No worktree for this branch');
  if (await unfinishedOperation(worktree.path))
    throw new Error('Rebase, merge or bisect in progress. Finish or abort it first.');
  return worktree.path;
}
async function assertUnmoved(repo, item, sha) {
  if ((await currentSha(repo, item)) !== sha) throw new Error('The branch has moved. Reload the page.');
}
async function assertNewBranchName(repo, name, { release = false } = {}) {
  await run('git', ['check-ref-format', '--branch', name], { cwd: repo.dir }).catch(() => {
    throw new Error(`"${name}" is not a valid branch name`);
  });
  if (!release && isLongLived(repo, name)) throw new Error(`"${name}" is a main or release branch name`);
  if (
    await run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`], { cwd: repo.dir }).then(
      () => true,
      () => false,
    )
  )
    throw new Error(`Branch ${name} already exists`);
}

// Commits whole files. Anything else that was staged stays staged.
// `amend` adds them to the last commit instead of making a new one.
export async function commit(repo, item, { paths, message, state, sha, branch, amend = false }) {
  if (!message.trim()) throw new Error('Commit message is empty');
  if (!paths.length) throw new Error('Select at least one file');
  const cwd = await usableWorktree(item);
  await assertUnmoved(repo, item, sha);
  if ((await folderState(cwd)) !== state) throw new Error('Files have changed since. Reload the page.');
  const files = new Map((await changedFiles(cwd)).map(file => [file.path, file]));
  if ([...files.values()].some(file => /U|AA|DD/.test(file.code))) throw new Error('There are unresolved conflicts');
  for (const file of [...files.values()]) if (file.from && !files.has(file.from)) files.set(file.from, file); // either half of a rename stands for both
  const chosen = [
    ...new Set(
      paths.map(wantedPath => {
        if (!files.has(wantedPath)) throw new Error(`${wantedPath} no longer has changes`);
        return files.get(wantedPath);
      }),
    ),
  ];
  if (amend) await assertCanAmend(repo, item, sha);
  if (!item.branch || item.longLived) {
    if (!branch) throw new Error('Enter a branch name');
    await assertNewBranchName(repo, branch);
  } else branch = null;

  const index = path.resolve(cwd, (await run('git', ['rev-parse', '--git-path', 'index'], { cwd })).trim()),
    backup = `${index}.wipfel`;
  const stdinPaths = l => ({ cwd, input: l.join('\0'), env: { GIT_LITERAL_PATHSPECS: '1' } }),
    PATHSPEC_ARGS = ['--pathspec-from-file=-', '--pathspec-file-nul'];
  await copyFile(index, backup);
  try {
    if (branch) await runOrExplain('git', ['switch', '--no-track', '-c', branch], { cwd });
    const toAdd = chosen.filter(file => file.code !== 'D ').map(file => file.path); // staged deletions have nothing left to add
    if (toAdd.length) await runOrExplain('git', ['add', '-A', ...PATHSPEC_ARGS], stdinPaths(toAdd));
    await runOrExplain(
      'git',
      ['commit', ...(amend ? ['--amend'] : []), '--only', '-m', message.trim(), ...PATHSPEC_ARGS],
      stdinPaths(chosen.flatMap(file => (file.from ? [file.path, file.from] : [file.path]))),
    );
  } catch (e) {
    await rename(backup, index);
    if (branch && (await run('git', ['branch', '--show-current'], { cwd })).trim() === branch) {
      await runOrExplain('git', item.branch ? ['switch', item.branch] : ['switch', '--detach', sha], { cwd });
      await run('git', ['branch', '-D', '--', branch], { cwd });
    }
    throw e;
  }
  await rm(backup, { force: true });
  return branch ?? item.branch;
}

async function assertCanAmend(repo, item, sha) {
  if (!item.branch || item.longLived) throw new Error("Can't amend commits on this branch");
  if (item.pr?.state === 'OPEN' && item.pr.author !== repo.me)
    throw new Error(`Won't amend commits in ${item.pr.author}'s PR`);
  if (item.pr?.state === 'MERGED') throw new Error('Already merged');
  const base = await closestBase(repo, sha),
    [own, parents] = await Promise.all([
      run('git', ['rev-list', '--count', sha, '--not', base.ref], { cwd: repo.dir }),
      run('git', ['log', '-1', '--no-show-signature', '--format=%P', sha], { cwd: repo.dir }),
    ]);
  if (!Number(own)) throw new Error('This branch has no commit of its own yet');
  if (parents.includes(' ')) throw new Error("Can't amend a merge commit");
}
// Goes back to the commit before an amend. The files stay as they are, so what was added shows up as uncommitted again.
export async function undoAmend(repo, item, { sha, before }) {
  if (!item.branch || item.longLived) throw new Error("Can't undo on this branch");
  const cwd = await usableWorktree(item);
  await assertUnmoved(repo, item, sha);
  const [latest, previous] = (
    await run('git', ['log', '-g', '-2', '--no-show-signature', '--format=%H %gs', `refs/heads/${item.branch}`, '--'], {
      cwd,
    })
  ).split('\n');
  if (!latest.startsWith(`${sha} commit (amend)`) || !previous?.startsWith(`${before} `))
    throw new Error("Can't undo: the branch has moved");
  await runOrExplain('git', ['reset', '--soft', before], { cwd });
}

// `replace` is the published commit the page showed. It is only overwritten while it is still that one.
export async function push(repo, item, { sha, remote, target: expectedBranch, replace }) {
  await assertUnmoved(repo, item, sha);
  const target = await pushTarget(repo, item);
  if (!target.remote) throw new Error(target.why);
  if (target.remote !== remote || target.branch !== expectedBranch)
    throw new Error('The push target has changed. Reload the page.');
  if (replace && item.pr?.state === 'OPEN' && item.pr.author !== repo.me)
    throw new Error(`Won't force-push to ${item.pr.author}'s PR`);
  if (isLongLived(repo, target.branch)) throw new Error(`Won't push directly to ${target.branch}`);
  await runOrExplain(
    'git',
    [
      'push',
      ...(target.track ? ['-u'] : []),
      ...(replace ? [`--force-with-lease=refs/heads/${target.branch}:${replace}`] : []),
      '--',
      target.remote,
      `refs/heads/${item.branch}:refs/heads/${target.branch}`,
    ],
    { cwd: repo.dir },
  );
}

// Moves the branch to what is published. Only when no commit of its own would be left behind. Returns how many commits that added.
export async function pull(repo, item, { sha }) {
  await assertUnmoved(repo, item, sha);
  const git = (...args) => run('git', args, { cwd: repo.dir });
  if (
    item.pr?.state === 'OPEN' &&
    !(await git('cat-file', '-e', `${item.pr.head}^{commit}`).then(
      () => true,
      () => false,
    ))
  )
    await runOrExplain('git', ['fetch', '--no-tags', '--', repo.remote, `refs/pull/${item.pr.number}/head`], {
      cwd: repo.dir,
    });
  let { sha: publishedSha, own, behind, from } = await readPublished(repo, item, sha),
    fetchError = null;
  if (from && item.pr?.state !== 'OPEN') {
    // get the newest version first
    const remote = (await git('remote'))
        .split('\n')
        .filter(name => name && from.startsWith(name + '/'))
        .sort((a, b) => b.length - a.length)[0],
      branch = from.slice(remote.length + 1);
    await runOrExplain('git', ['fetch', '--no-tags', '--', remote, `+refs/heads/${branch}:refs/remotes/${from}`], {
      cwd: repo.dir,
      timeout: 120_000,
    }).catch(e => {
      fetchError = e;
    });
    ({ sha: publishedSha, own, behind } = await readPublished(repo, item, sha));
  }
  if (!publishedSha) throw new Error('No remote branch to pull from');
  if (!behind) {
    if (fetchError) throw fetchError;
    return 0;
  }
  if (own) throw new Error("Can't fast-forward: the branch has diverged");
  if (item.worktree && !item.worktree.missing)
    await runOrExplain('git', ['reset', '--keep', publishedSha], { cwd: await usableWorktree(item) });
  else await git('update-ref', '-m', 'wipfel: pull', `refs/heads/${item.branch}`, publishedSha, sha);
  return behind;
}

export async function rebase(repo, item, { sha }) {
  const cwd = await usableWorktree(item);
  await assertUnmoved(repo, item, sha);
  if ((await changedFiles(cwd)).some(f => f.code !== '??')) throw new Error('Commit your changes first');
  const base = await closestBase(repo, sha);
  if (Number(await run('git', ['rev-list', '--count', '--merges', sha, '--not', base.ref], { cwd })))
    throw new Error('Branch contains merge commits, rebase would flatten them');
  try {
    await runOrExplain('git', ['rebase', base.ref], { cwd });
  } catch (e) {
    if (!(await unfinishedOperation(cwd))) throw e;
    const files = (await run('git', ['diff', '--name-only', '--diff-filter=U'], { cwd }))
      .trim()
      .split('\n')
      .filter(Boolean);
    await runOrExplain('git', ['rebase', '--abort'], { cwd });
    throw new Error(
      files.length
        ? `Rebase aborted, conflicts with ${base.name}:\n${files.join('\n')}`
        : `Rebase aborted.\n${e.message}`,
    );
  }
  return base.name;
}

// Changes the message of one commit. That commit and those after it are made again with the same files, author and parents,
// so no file changes, also when there are uncommitted ones. Returns the new tip of the branch.
export async function reword(repo, item, { sha, commit, message }) {
  if (!item.branch || item.longLived) throw new Error("Can't reword commits on this branch");
  if (item.pr?.state === 'OPEN' && item.pr.author !== repo.me)
    throw new Error(`Won't reword commits in ${item.pr.author}'s PR`);
  if (item.pr?.state === 'MERGED') throw new Error('Already merged');
  if (!message.trim()) throw new Error('Commit message is empty');
  const cwd = item.worktree && !item.worktree.missing ? await usableWorktree(item) : repo.dir,
    git = (...args) => run('git', args, { cwd });
  await assertUnmoved(repo, item, sha);
  const base = await closestBase(repo, sha),
    toLines = s => s.trim().split('\n').filter(Boolean);
  if (!toLines(await git('rev-list', sha, '--not', base.ref)).includes(commit))
    throw new Error('That commit is not on this branch');

  let text = await run('git', ['stripspace'], { cwd, input: message });
  const temp = await mkdtemp(path.join(tmpdir(), 'wipfel-')),
    file = path.join(temp, 'COMMIT_EDITMSG');
  try {
    // the same check as for a new commit, and it may change the message
    await writeFile(file, text);
    await runOrExplain('git', ['hook', 'run', '--ignore-missing', 'commit-msg', '--', file], { cwd });
    text = await readFile(file, 'utf8');
  } finally {
    await rm(temp, { recursive: true, force: true });
  }

  const signArgs =
      (await git('config', '--type=bool', '--get', 'commit.gpgSign').catch(() => '')).trim() === 'true' ? ['-S'] : [],
    rewritten = new Map();
  for (const id of [
    commit,
    ...toLines(await git('rev-list', '--topo-order', '--reverse', '--ancestry-path', `${commit}..${sha}`)),
  ]) {
    const [tree, parents, name, email, date, ...old] = (
      await git('log', '-1', '--no-show-signature', '--date=raw', '--format=%T%x00%P%x00%an%x00%ae%x00%ad%x00%B', id)
    ).split('\0');
    const args = parents
      .split(' ')
      .filter(Boolean)
      .flatMap(p => ['-p', rewritten.get(p) ?? p]);
    rewritten.set(
      id,
      (
        await runOrExplain('git', ['commit-tree', ...signArgs, ...args, '-F', '-', tree], {
          cwd,
          input: id === commit ? text : old.join('\0').replace(/\n$/, ''),
          env: { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: `@${date}` },
        })
      ).trim(),
    );
  }
  await git('update-ref', '--create-reflog', '-m', EDITED, `refs/heads/${item.branch}`, rewritten.get(sha), sha);
  return rewritten.get(sha);
}

// Only while the branch has not moved since the message was changed.
export async function undoReword(repo, item, { sha }) {
  const cwd = item.worktree && !item.worktree.missing ? await usableWorktree(item) : repo.dir;
  await assertUnmoved(repo, item, sha);
  const before = await lastEdit(repo, item, sha);
  if (!before) throw new Error("Can't undo: the branch has moved");
  await run('git', ['update-ref', '-m', 'wipfel: undo message change', `refs/heads/${item.branch}`, before, sha], {
    cwd,
  });
}

const gh = (repo, args, input) => runOrExplain('gh', args, { cwd: repo.dir, input: input ?? '' });

export async function createPr(repo, item, { sha, title, body, base, draft }) {
  if (!title.trim()) throw new Error('Title is empty');
  if (!repo.landed.some(r => shortName(r) === base)) throw new Error(`Unknown target branch ${base}`);
  await assertUnmoved(repo, item, sha);
  const target = await pushTarget(repo, item);
  if (!target.owner) throw new Error('The branch is not pushed to GitHub');
  const head =
    target.owner.toLowerCase() === repo.slug.split('/')[0].toLowerCase()
      ? target.branch
      : `${target.owner}:${target.branch}`;
  const output = await gh(
    repo,
    [
      'pr',
      'create',
      `--repo=${repo.slug}`,
      `--head=${head}`,
      `--base=${base}`,
      `--title=${title.trim()}`,
      '--body-file=-',
      ...(draft ? ['--draft'] : []),
    ],
    body,
  );
  const number = Number(/\/pull\/(\d+)/.exec(output)?.[1]);
  if (!number) throw new Error(`Unexpected answer from GitHub: ${output.trim()}`);
  return number;
}

const openPrNumber = item => {
  if (item.pr?.state !== 'OPEN') throw new Error('No open PR');
  return String(item.pr.number);
};
export async function mergePr(repo, item, { head, method }) {
  // The merge queue has its own method
  if (!['merge', 'squash', 'rebase', 'queue'].includes(method)) throw new Error('Unknown merge method');
  if (!/^[0-9a-f]{40,64}$/.test(head)) throw new Error('Unexpected request');
  await gh(repo, [
    'pr',
    'merge',
    openPrNumber(item),
    `--repo=${repo.slug}`,
    ...(method === 'queue' ? [] : [`--${method}`]),
    `--match-head-commit=${head}`,
  ]);
}
export const readyPr = (repo, item) => gh(repo, ['pr', 'ready', openPrNumber(item), `--repo=${repo.slug}`]);
export async function reviewPr(repo, item, { kind, body }) {
  if (kind !== 'approve' && !body.trim()) throw new Error('Comment is empty');
  if (kind === 'comment')
    return gh(repo, ['pr', 'comment', openPrNumber(item), `--repo=${repo.slug}`, '--body-file=-'], body);
  if (!['approve', 'request-changes'].includes(kind)) throw new Error('Unknown review type');
  return gh(
    repo,
    ['pr', 'review', openPrNumber(item), `--repo=${repo.slug}`, `--${kind}`, ...(body.trim() ? ['--body-file=-'] : [])],
    body,
  );
}
// A thread is the review comment on a line, with its answers.
// Reviewers also comment after a merge, so the pull request does not have to be open.
const assertPr = item => {
  if (!item.pr) throw new Error('No PR');
};
const threadId = id => {
  if (!/^[\w=-]{1,200}$/.test(id)) throw new Error('Unexpected request');
  return id;
};
export async function replyToThread(repo, item, { thread, body }) {
  assertPr(item);
  if (!body.trim()) throw new Error('Comment is empty');
  await graphql(
    repo.dir,
    'mutation($thread: ID!, $body: String!) { addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $thread, body: $body }) { comment { id } } }',
    { thread: threadId(thread), body },
  );
}
export async function resolveThread(repo, item, { thread, on }) {
  assertPr(item);
  await graphql(
    repo.dir,
    `mutation($thread: ID!) { ${on ? 'resolveReviewThread' : 'unresolveReviewThread'}(input: { threadId: $thread }) { thread { id } } }`,
    { thread: threadId(thread) },
  );
}
export async function rerunChecks(repo, item, { runs }) {
  openPrNumber(item);
  if (!runs.length || !runs.every(r => /^\d+$/.test(r))) throw new Error("Can't re-run these checks");
  for (const id of runs) await gh(repo, ['run', 'rerun', id, `--repo=${repo.slug}`, '--failed']);
}

export const fetchAll = repo => runOrExplain('git', ['fetch', '--all'], { cwd: repo.dir, timeout: 120_000 });

export async function defaultFolder(repo) {
  const set = (
    await run('git', ['config', '--get', '--type=path', 'wipfel.folder'], { cwd: repo.dir }).catch(() => '')
  ).trim();
  return set || path.join(path.dirname(repo.primary), `${path.basename(repo.primary)}-work`);
}
async function prepareFolder(folder) {
  const full = folder.trim().replace(/^~(?=\/)/, homedir());
  if (!path.isAbsolute(full)) throw new Error('Enter an absolute path');
  if (await exists(full)) throw new Error(`${full} already exists`);
  await mkdir(path.dirname(full), { recursive: true });
  return full;
}
export async function createBranch(repo, { branch, base, folder }) {
  await assertNewBranchName(repo, branch);
  const ref = repo.landed.find(r => shortName(r) === base);
  if (!ref) throw new Error(`Unknown base branch ${base}`);
  const fullPath = await prepareFolder(folder);
  // Start from the newest version when origin can be reached
  const fetchFailed =
    ref.startsWith('refs/remotes/') &&
    (await runOrExplain('git', ['fetch', '--no-tags', '--', 'origin', `+refs/heads/${base}:${ref}`], {
      cwd: repo.dir,
      timeout: 30_000,
    }).then(
      () => false,
      () => true,
    ));
  await runOrExplain('git', ['worktree', 'add', '--no-track', '-b', branch, '--', fullPath, ref], { cwd: repo.dir });
  return { folder: fullPath, old: fetchFailed };
}
// Makes a local branch for one that is only on a remote, in a worktree of its own.
export async function checkout(repo, { remote, branch, folder }) {
  if (!(await remoteBranches(repo)).some(r => r.remote === remote && r.branch === branch))
    throw new Error(`${remote}/${branch} no longer exists`);
  await assertNewBranchName(repo, branch, { release: remote === 'origin' });
  const fullPath = await prepareFolder(folder),
    ref = `refs/remotes/${remote}/${branch}`;
  const fetchFailed = await runOrExplain('git', ['fetch', '--no-tags', '--', remote, `+refs/heads/${branch}:${ref}`], {
    cwd: repo.dir,
    timeout: 60_000,
  }).then(
    () => false,
    () => true,
  );
  await runOrExplain('git', ['worktree', 'add', '--track', '-b', branch, '--', fullPath, ref], { cwd: repo.dir });
  return { old: fetchFailed };
}
export async function addWorktree(repo, item, { folder }) {
  if (item.worktree) throw new Error('Already checked out in a worktree');
  const fullPath = await prepareFolder(folder);
  let branch = item.branch;
  if (!branch) {
    // a pull request that is not on this computer yet
    branch = `pr-${item.pr.number}`;
    await assertNewBranchName(repo, branch);
    await runOrExplain(
      'git',
      ['fetch', '--no-tags', '--', repo.remote, `refs/pull/${item.pr.number}/head:refs/heads/${branch}`],
      { cwd: repo.dir },
    );
  }
  await runOrExplain('git', ['worktree', 'add', '--', fullPath, branch], { cwd: repo.dir });
  return branch;
}
// Removes only the worktree. git itself refuses when it holds changed or untracked files.
export async function removeWorktree(repo, item, { ignored }) {
  if (!item.branch) throw new Error('Detached HEAD: use Discard instead');
  if (item.worktree?.primary) throw new Error('This is the main worktree');
  const cwd = await usableWorktree(item),
    newIgnored = (await ignoredFiles(cwd)).filter(f => !ignored.includes(f));
  if (newIgnored.length) throw new Error(`New ignored files: ${newIgnored.slice(0, 3).join(', ')}`);
  const hasSubmodules = (await submodules(cwd)).length > 0; // git only removes these with --force, and then no longer checks for changes itself
  if (hasSubmodules) {
    const problem =
      (await submoduleProblem(cwd)) ?? ((await changedFiles(cwd)).length ? 'Has uncommitted changes' : null);
    if (problem) throw new Error(problem);
  }
  await runOrExplain(
    'git',
    [...REFUSE_UNTRACKED, 'worktree', 'remove', ...(hasSubmodules ? ['--force'] : []), '--', cwd],
    { cwd: repo.dir },
  );
}
