// Reads a repository through the real git command. Nothing here writes: see cleanup.mjs and actions.mjs for that.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, lstat } from 'node:fs/promises';
import path from 'node:path';

// Main and release branches. A commit on one of these on origin has landed.
export const LONG_LIVED = /^(main|master|develop|\d+(\.\d+)+|release[-/]v?\d.*)$/;

// The default branch can have any name, so the pattern alone is not enough.
export const isLongLived = (repo, name) => name === repo.mainName || LONG_LIVED.test(name);

const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' };

export function run(cmd, args, { cwd, input, env: extra, timeout = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      cmd,
      args,
      { cwd, env: extra ? { ...env, ...extra } : env, maxBuffer: 256 * 1024 * 1024, timeout },
      (err, stdout, stderr) => {
        if (err)
          reject(
            new Error(`${cmd} ${args[0]}: ${(stderr || err.message).trim().split('\n')[0]}`, {
              cause: { stdout, stderr, killed: err.killed },
            }),
          );
        else resolve(stdout);
      },
    );
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

export async function mapConcurrently(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

async function lastReflogTime(file) {
  try {
    const last = (await readFile(file, 'utf8')).trimEnd().split('\n').pop();
    return Number(/> (\d+) [+-]\d{4}(\t|$)/.exec(last)?.[1] ?? 0);
  } catch {
    return 0;
  }
}

export function parseStatus(out) {
  const files = [],
    parts = out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].length < 4) continue;
    files.push(parts[i].slice(3));
    if (/[RC]/.test(parts[i].slice(0, 2))) i++; // a rename is followed by its old path
  }
  return files;
}

export function parseWorktrees(out) {
  return out
    .split('\0\0')
    .filter(Boolean)
    .map((block, index) => {
      const fields = {};
      for (const line of block.split('\0')) {
        const [key, ...rest] = line.split(' ');
        if (key) fields[key] = rest.join(' ') || true;
      }
      return {
        primary: index === 0,
        path: fields.worktree,
        sha: fields.HEAD,
        branch: fields.branch?.replace('refs/heads/', '') ?? null,
        bare: !!fields.bare,
        missing: !!fields.prunable,
        locked: !!fields.locked,
      };
    });
}

// Changed files with their two-letter status. Untracked folders are listed file by file.
export async function changedFiles(folder) {
  const parts = (await run('git', ['status', '--porcelain', '-z', '--untracked-files=all'], { cwd: folder })).split(
      '\0',
    ),
    files = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].length < 4) continue;
    const file = { code: parts[i].slice(0, 2), path: parts[i].slice(3) };
    if (/[RC]/.test(file.code)) file.from = parts[++i];
    files.push(file);
  }
  return files;
}

// Changes whenever a changed file is edited, so an action can tell that the page it came from is out of date.
export async function folderState(folder) {
  const files = await changedFiles(folder),
    hash = createHash('sha256');
  const stats = await mapConcurrently(files, 16, f =>
    lstat(path.join(folder, f.path)).then(
      s => `${s.mtimeMs} ${s.size}`,
      () => 'gone',
    ),
  );
  files.forEach((f, i) => hash.update(`${f.code}\0${f.path}\0${stats[i]}\0`));
  return hash.digest('hex');
}

// Branches on any remote, newest first.
export async function remoteBranches(repo) {
  const git = (...args) => run('git', args, { cwd: repo.dir }),
    remotes = (await git('remote'))
      .split('\n')
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
  const out = await git(
    'for-each-ref',
    'refs/remotes',
    '--sort=-committerdate',
    '--format=%(refname:lstrip=2)%00%(symref)%00%(committerdate:unix)%00%(authorname)%00%(subject)',
  );
  return out
    .split('\n')
    .filter(Boolean)
    .map(l => l.split('\0'))
    .flatMap(([ref, symref, at, author, subject]) => {
      const remote = remotes.find(n => ref.startsWith(n + '/')); // the name of a remote can hold a slash
      return symref || !remote
        ? []
        : [{ remote, branch: ref.slice(remote.length + 1), at: Number(at), author, subject }];
    });
}

// git calls a worktree detached while its branch is being rebased or bisected. This finds that branch.
async function branchInProgress(folder) {
  const gitDir = (await run('git', ['rev-parse', '--absolute-git-dir'], { cwd: folder })).trim(),
    read = f =>
      readFile(path.join(gitDir, f), 'utf8').then(
        s => s.trim(),
        () => '',
      );
  for (const f of ['rebase-merge/head-name', 'rebase-apply/head-name']) {
    const ref = await read(f);
    if (ref.startsWith('refs/heads/')) return ref.slice(11);
  }
  return (await read('BISECT_START')) || null;
}

// Worktrees without a branch are named after their folder. When that name is taken, the folders above it are added.
export function nameDetached(folders, taken) {
  const lastFolders = (folder, length) => folder.split(path.sep).filter(Boolean).slice(-length).join('/');
  return folders.map(folder => {
    const depth = folder.split(path.sep).filter(Boolean).length;
    let length = 1;
    while (
      length < depth &&
      (taken.has(lastFolders(folder, length)) ||
        folders.some(f => f !== folder && lastFolders(f, length) === lastFolders(folder, length)))
    )
      length++;
    return lastFolders(folder, length);
  });
}

export const shortName = ref => ref.replace(/^refs\/(remotes\/origin|heads)\//, '');

const toLines = out => out.split('\n').filter(Boolean);

// Adds what is in the folder of a worktree: how many files changed, and when the last of them did.
async function readWorktree(worktree, known) {
  if (worktree.bare || worktree.missing) return;
  try {
    const files = await changedFiles(worktree.path);
    worktree.changed = files.length;
    const times = await Promise.all(
      files.slice(0, 2000).map(file =>
        lstat(path.join(worktree.path, file.path)).then(
          stats => stats.mtimeMs / 1000,
          () => 0,
        ),
      ),
    );
    worktree.fileTime = Math.max(0, ...times);
  } catch (e) {
    worktree.error = e.message;
  }
  if (!worktree.branch) {
    const branch = await branchInProgress(worktree.path).catch(() => null);
    if (branch && known.has(`refs/heads/${branch}`)) worktree.branch = branch;
  }
}

// The default branch on origin, or a local one when there is no origin.
async function findMain(git, known) {
  const target = ref =>
    git('symbolic-ref', ref).then(
      out => out.trim(),
      () => '',
    );
  const candidates = [
    await target('refs/remotes/origin/HEAD'),
    ...['refs/remotes/origin/', 'refs/heads/'].flatMap(prefix => [`${prefix}main`, `${prefix}master`]),
    await target('HEAD'),
  ];
  const main = candidates.find(ref => known.has(ref));
  if (!main) throw new Error('No main branch or commits found');
  return main;
}

// Reads all branches, and worktrees without one. Each item has:
//   branch, name, sha, subject
//   ahead, behind   compared with the default branch, where commits on a release branch count as merged
//   unpushed        commits that are on no remote
//   touched         when it last changed, in seconds
//   worktree        where it is checked out, or null
//   prNumber        the pull request that git was set up to follow, or null
// `landed` are the refs that finished commits end up on: the default branch and the release branches on origin.
export async function readRepo(dir) {
  const git = (...args) => run('git', args, { cwd: dir });
  const common = path.resolve(dir, (await git('rev-parse', '--git-common-dir')).trim()),
    originRefs = toLines(await git('for-each-ref', '--format=%(refname)', 'refs/remotes/origin')),
    known = new Set([...toLines(await git('for-each-ref', '--format=%(refname)', 'refs/heads')), ...originRefs]);
  const main = await findMain(git, known),
    landed = [...new Set([main, ...originRefs.filter(ref => LONG_LIVED.test(shortName(ref)))])];

  const format = ['refname:lstrip=2', 'objectname', 'committerdate:unix', `ahead-behind:${main}`, 'subject'];
  const [refs, worktrees, localOnly, mergeSettings, notLanded] = await Promise.all([
    git('for-each-ref', 'refs/heads', `--format=${format.map(field => `%(${field})`).join('%00')}`),
    git('worktree', 'list', '--porcelain', '-z').then(parseWorktrees),
    git('rev-list', '--branches', '--not', '--remotes').then(out => new Set(toLines(out))),
    git('config', '--get-regexp', '^branch\\..*\\.merge$').catch(() => ''),
    git('rev-list', '--branches', '--not', ...landed).then(out => new Set(toLines(out))),
  ]);
  const prNumbers = new Map(
    [...mergeSettings.matchAll(/^branch\.(.*)\.merge refs\/pull\/(\d+)\/head$/gm)].map(m => [m[1], Number(m[2])]),
  );
  await mapConcurrently(worktrees, 8, worktree => readWorktree(worktree, known));
  const worktreeOf = new Map(worktrees.filter(w => w.branch).map(w => [w.branch, w]));

  const items = toLines(refs).map(line => {
    const [branch, sha, commit, aheadBehind, subject] = line.split('\0'),
      [ahead, behind] = aheadBehind.split(' ').map(Number);
    return {
      branch,
      name: branch,
      sha,
      subject,
      commit: Number(commit),
      ahead: notLanded.has(sha) ? ahead : 0,
      behind,
      worktree: worktreeOf.get(branch) ?? null,
      prNumber: prNumbers.get(branch) ?? null,
    };
  });
  const detached = worktrees.filter(w => !w.branch && !w.bare),
    names = nameDetached(
      detached.map(w => w.path),
      new Set(items.map(item => item.branch)),
    );
  for (const [index, worktree] of detached.entries()) {
    const { sha } = worktree;
    const [lastCommit, ahead] = await Promise.all([
      git('log', '-1', '--no-show-signature', '--format=%ct%x00%s', sha),
      git('rev-list', '--count', sha, '--not', ...landed),
    ]);
    const [commit, subject] = lastCommit.trimEnd().split('\0');
    items.push({
      branch: null,
      name: names[index],
      sha,
      subject,
      commit: Number(commit),
      ahead: Number(ahead),
      behind: 0,
      worktree,
      prNumber: null,
    });
  }

  await mapConcurrently(items, 8, async item => {
    item.unpushed =
      localOnly.has(item.sha) || !item.branch
        ? Number(await git('rev-list', '--count', item.sha, '--not', '--remotes', ...landed))
        : 0;
    const logged = item.branch ? await lastReflogTime(path.join(common, 'logs/refs/heads', item.branch)) : 0;
    item.touched = Math.max(logged || item.commit, item.worktree?.fileTime ?? 0);
  });
  return {
    dir,
    common,
    primary: worktrees[0]?.path ?? dir,
    name: path.basename(dir),
    main,
    mainName: shortName(main),
    landed,
    items,
  };
}

// How a local branch relates to the last commit of its pull request.
export async function comparePrs(repo, items) {
  const git = (args, input) => run('git', args, { cwd: repo.dir, input });
  const withPr = items.filter(item => item.pr);
  const headShas = [...new Set(withPr.map(item => item.pr.head))];
  const knownShas = new Set(
    (await git(['cat-file', '--batch-check'], headShas.join('\n') + '\n'))
      .split('\n')
      .filter(l => / commit \d+$/.test(l))
      .map(l => l.split(' ')[0]),
  );
  await mapConcurrently(withPr, 8, async item => {
    if (item.pr.head === item.sha) {
      item.pr.newer = 0;
      item.pr.behind = 0;
      return;
    }
    if (!knownShas.has(item.pr.head)) {
      item.pr.newer = null;
      item.pr.behind = null;
      return;
    }
    [item.pr.newer, item.pr.behind] = await Promise.all([
      git(['rev-list', '--count', item.sha, '--not', item.pr.head, ...repo.landed]).then(Number),
      git(['rev-list', '--count', item.pr.head, '--not', item.sha]).then(Number),
    ]);
    // A rebased copy has different commits but the same patches. Only count patches the pull request lacks.
    if (item.pr.newer && item.pr.state === 'MERGED') {
      const missing = (await git(['cherry', item.pr.head, item.sha])).split('\n').filter(l => l.startsWith('+')).length;
      item.pr.newer = Math.min(item.pr.newer, missing);
    }
  });
}
