// Deletes branches and worktrees, and restores them. Clean up deletes what is done, discard deletes anything.
//
// Rules:
// - Clean up leaves it to git to refuse a worktree with changed or untracked files. Only one with submodules needs --force,
//   and is checked for changes right before.
// - Discard saves changed and untracked files in a commit first, and uses --force only after that.
// - Every branch is saved under refs/wipfel/deleted/ first. That keeps its commits, so it can be restored.
// - Each item is checked again right before it is deleted, against what the user saw in the preview.
import {
  appendFile,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { run, mapConcurrently, folderState, changedFiles } from './git.mjs';

const BACKUP_REFS = 'refs/wipfel/deleted/',
  RECENT_DAYS = 3;
const logFile = repo => path.join(repo.common, 'wipfel', 'deleted.jsonl');
// Without this, git deletes a worktree with untracked files when the user's settings hide those from git status.
export const REFUSE_UNTRACKED = ['-c', 'status.showUntrackedFiles=normal'];
const exists = p =>
  stat(p).then(
    () => true,
    () => false,
  );

export async function ignoredFiles(folder) {
  const out = await run('git', ['status', '--porcelain', '--ignored', '--untracked-files=normal', '-z'], {
    cwd: folder,
  });
  const inSubmodules = await Promise.all(
    (await submodules(folder)).map(async s => (await ignoredFiles(path.join(folder, s))).map(f => `${s}/${f}`)),
  );
  return [
    ...out
      .split('\0')
      .filter(l => l.startsWith('!! '))
      .map(l => l.slice(3)),
    ...inSubmodules.flat(),
  ];
}

// Paths of the submodules that are checked out in a worktree. Their git data is deleted along with the worktree.
export async function submodules(folder) {
  if (!(await exists(path.join(folder, '.gitmodules')))) return [];
  const all = (await run('git', ['ls-files', '--stage', '-z'], { cwd: folder }))
    .split('\0')
    .filter(l => l.startsWith('160000 '))
    .map(l => l.slice(l.indexOf('\t') + 1));
  const checkedOut = await Promise.all(all.map(p => exists(path.join(folder, p, '.git'))));
  return all.filter((_, i) => checkedOut[i]);
}
// Why deleting the worktree would lose something in a submodule, or null.
export async function submoduleProblem(folder) {
  for (const submodule of await submodules(folder)) {
    const cwd = path.join(folder, submodule);
    try {
      if ((await changedFiles(cwd)).length) return `Submodule ${submodule} has uncommitted changes`;
      if (await run('git', ['rev-list', '--max-count=1', 'HEAD', '--all', '--not', '--remotes'], { cwd }))
        return `Submodule ${submodule} has unpushed commits`;
    } catch {
      return `Submodule ${submodule} is unreadable`;
    }
    const nested = await submoduleProblem(cwd);
    if (nested) return nested;
  }
  return null;
}
const folderSize = folder =>
  run('du', ['-s', '-B1', '--', folder]).then(
    s => Number(s.split('\t')[0]),
    () => null,
  );

// Folders that a running program is working in, such as a terminal or a coding agent. Linux only.
async function foldersInUse() {
  const pids = (await readdir('/proc').catch(() => [])).filter(p => /^\d+$/.test(p));
  return (await Promise.all(pids.map(p => readlink(`/proc/${p}/cwd`).catch(() => null)))).filter(Boolean);
}
const isInside = (dir, folder) => dir === folder || dir.startsWith(folder + path.sep);

export async function unfinishedOperation(folder) {
  const gitDir = (await run('git', ['rev-parse', '--absolute-git-dir'], { cwd: folder })).trim();
  const marks = ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG'];
  return (await Promise.all(marks.map(m => exists(path.join(gitDir, m))))).some(Boolean);
}

// Why an item must not be deleted at all, or null.
async function whyBlocked(item, inUse, discard) {
  const worktree = item.worktree;
  if (item.longLived) return 'Main or release branch';
  if (!discard && item.group !== 'done') return worktree?.changed ? 'Has uncommitted changes now' : 'No longer merged';
  if (!worktree) return null;
  if (worktree.primary) return 'Main worktree';
  if (worktree.locked) return 'Worktree is locked';
  if (worktree.missing) return null;
  if (inUse.some(d => isInside(d, worktree.path))) return 'In use by a running program';
  if (await unfinishedOperation(worktree.path)) return 'Rebase, merge or bisect in progress';
  return submoduleProblem(worktree.path);
}

export const whyNotDiscard = async item => whyBlocked(item, item.worktree ? await foldersInUse() : [], true);

// Saves the exact contents of a worktree, like git stash does but without touching the files.
// The commit's parents are the current commit and a commit holding what was staged.
async function snapshot(folder, sha) {
  const temp = await mkdtemp(path.join(tmpdir(), 'wipfel-')),
    env = {
      GIT_INDEX_FILE: path.join(temp, 'index'),
      GIT_AUTHOR_NAME: 'wipfel',
      GIT_AUTHOR_EMAIL: 'wipfel@localhost',
      GIT_COMMITTER_NAME: 'wipfel',
      GIT_COMMITTER_EMAIL: 'wipfel@localhost',
    };
  const git = (...args) => run('git', args, { cwd: folder, env, timeout: 300_000 }).then(s => s.trim());
  try {
    await copyFile(
      path.resolve(folder, (await run('git', ['rev-parse', '--git-path', 'index'], { cwd: folder })).trim()),
      env.GIT_INDEX_FILE,
    );
    const staged = await git('commit-tree', '-p', sha, '-m', 'wipfel: staged changes', await git('write-tree'));
    await git('-c', 'advice.addEmbeddedRepo=false', 'add', '-A');
    const tree = await git('write-tree');
    // git only saves the commit of a repo inside the worktree, so its contents would be lost. Submodules can be cloned again.
    const knownSubmodules = new Set(await submodules(folder));
    for (const line of (await run('git', ['ls-tree', '-r', '-z', tree], { cwd: folder })).split('\0')) {
      if (!line.startsWith('160000 ')) continue;
      const nestedRepo = line.slice(line.indexOf('\t') + 1);
      if (!knownSubmodules.has(nestedRepo) && (await readdir(path.join(folder, nestedRepo)).catch(() => [])).length)
        throw new Error(`Contains another git repo: ${nestedRepo}`);
    }
    return await git('commit-tree', '-p', sha, '-p', staged, '-m', 'wipfel: uncommitted changes', tree);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function preview(items, now = Date.now() / 1000) {
  const inUse = await foldersInUse();
  return mapConcurrently(
    items.filter(item => item.group === 'done'),
    8,
    async item => {
      const hasWorktree = item.worktree && !item.worktree.missing;
      const [blockedBecause, ignored, size] = await Promise.all([
        whyBlocked(item, inUse),
        hasWorktree ? ignoredFiles(item.worktree.path) : [],
        hasWorktree ? folderSize(item.worktree.path) : null,
      ]);
      const caution = [];
      if (ignored.length)
        caution.push(
          `Has ignored files: ${ignored.slice(0, 3).join(', ')}${ignored.length > 3 ? ` and ${ignored.length - 3} more` : ''}`,
        );
      if (item.worktree && now - item.touched < RECENT_DAYS * 86400) caution.push('Used in the last 3 days');
      return {
        name: item.name,
        branch: item.branch,
        sha: item.sha,
        folder: item.worktree?.path ?? null,
        touched: item.touched,
        reason: item.reason,
        pr: item.pr && { number: item.pr.number, url: item.pr.url },
        size,
        ignored,
        caution,
        blocked: blockedBecause,
      };
    },
  );
}

async function branchConfig(repo, branch) {
  const all = await run('git', ['config', '--local', '--null', '--list'], { cwd: repo.dir });
  return all
    .split('\0')
    .filter(Boolean)
    .map(setting => {
      const newline = setting.indexOf('\n');
      return newline < 0 ? [setting, 'true'] : [setting.slice(0, newline), setting.slice(newline + 1)];
    })
    .filter(([k]) => k.startsWith(`branch.${branch}.`) && !k.slice(branch.length + 8).includes('.'));
}

async function removeOne(repo, item, asked, id, discard = false) {
  const git = (...args) => run('git', args, { cwd: repo.dir });
  const folder = item.worktree?.path ?? null;
  if (item.sha !== asked.sha || folder !== asked.folder) throw new Error('Changed since the preview');
  const blockedBecause = await whyBlocked(item, folder ? await foldersInUse() : [], discard);
  if (blockedBecause) throw new Error(blockedBecause);
  if (folder && !item.worktree.missing) {
    const newIgnored = (await ignoredFiles(folder)).filter(f => !asked.ignored.includes(f));
    if (newIgnored.length) throw new Error(`New ignored files since the preview: ${newIgnored.slice(0, 3).join(', ')}`);
    const head = (await run('git', ['rev-parse', 'HEAD'], { cwd: folder })).trim();
    if (head !== item.sha) throw new Error('Changed since the preview');
  }
  const submodulePaths = folder && !item.worktree.missing ? await submodules(folder) : [];
  let backupSha = item.sha,
    force = false;
  if (discard && folder && !item.worktree.missing) {
    if ((await folderState(folder)) !== asked.state) throw new Error('Files have changed since. Reload the page.');
    backupSha = await snapshot(folder, item.sha);
    force = true;
    if ((await folderState(folder)) !== asked.state) throw new Error('Files are changing right now');
  } else if (submodulePaths.length) {
    // git only removes these with --force, and then no longer checks for changes itself
    if ((await changedFiles(folder)).length) throw new Error('Has uncommitted changes now');
    force = true;
  }
  const submoduleIssue = submodulePaths.length ? await submoduleProblem(folder) : null;
  if (submoduleIssue) throw new Error(submoduleIssue);
  const pointers = await Promise.all(
    submodulePaths.map(async submodule => ({
      path: submodule,
      sha: (await run('git', ['rev-parse', 'HEAD'], { cwd: path.join(folder, submodule) })).trim(),
    })),
  );

  const entry = {
    id,
    at: new Date().toISOString(),
    branch: item.branch,
    sha: item.sha,
    folder,
    touched: item.touched,
    config: item.branch ? await branchConfig(repo, item.branch) : [],
    ...(discard && {
      discard: true,
      snapshot: force ? backupSha : null,
      changed: item.worktree?.changed ?? 0,
      ...(submodulePaths.length && { submodules: pointers }),
    }),
  };
  await mkdir(path.dirname(logFile(repo)), { recursive: true });
  await appendFile(logFile(repo), JSON.stringify(entry) + '\n');
  const hasBackup = item.branch || discard;
  if (hasBackup) await git('update-ref', `${BACKUP_REFS}${id}`, backupSha, '0'.repeat(backupSha.length));

  try {
    if (folder) await git(...REFUSE_UNTRACKED, 'worktree', 'remove', ...(force ? ['--force'] : []), '--', folder);
  } catch (e) {
    // A forced removal can stop halfway, so then the saved copy stays.
    if (hasBackup && !force) await git('update-ref', '-d', `${BACKUP_REFS}${id}`, backupSha);
    throw e;
  }
  if (!item.branch) return;
  try {
    if ((await git('rev-parse', '--verify', `refs/heads/${item.branch}`)).trim() !== item.sha)
      throw new Error('Branch kept: it has a new commit');
    const output = await git('branch', '-D', '--', item.branch);
    const deletedSha = /\(was ([0-9a-f]+)\)/.exec(output)?.[1];
    if (deletedSha && !item.sha.startsWith(deletedSha)) {
      // a commit landed in the last instant: put the branch back
      await git('branch', '--', item.branch, deletedSha);
      throw new Error('Branch kept: it has a new commit');
    }
  } catch (e) {
    // Drop the saved copy only while the branch itself is still there.
    const branchExists = await git('rev-parse', '--verify', '--quiet', `refs/heads/${item.branch}`).then(
      () => true,
      () => false,
    );
    if (branchExists && !force) await git('update-ref', '-d', `${BACKUP_REFS}${id}`, backupSha);
    throw new Error(folder ? `Worktree deleted, but not the branch: ${e.message}` : e.message);
  }
}

const newId = n =>
  `${new Date().toISOString().replace(/[-:]|\..*/g, '')}-${String(n).padStart(4, '0')}-${Math.random().toString(36).slice(2, 6)}`;

// Deletes one branch or worktree, whatever is in it. Returns the id to restore it with.
export async function discard(repo, item, asked) {
  const id = newId(1);
  await removeOne(repo, item, asked, id, true);
  return id;
}

// `items` must have been read just now. Reports each result as it happens.
export async function remove(repo, items, asked, report) {
  const byName = new Map(items.map(i => [i.name, i]));
  let index = 0;
  for (const request of asked) {
    index++;
    try {
      const item = byName.get(request.name);
      if (!item) throw new Error('No longer exists');
      await removeOne(repo, item, request, newId(index));
      report({ name: request.name, ok: true });
    } catch (e) {
      report({ name: request.name, ok: false, error: e.message });
    }
  }
}

export async function listDeleted(repo) {
  const backups = new Set(
    (await run('git', ['for-each-ref', BACKUP_REFS, '--format=%(refname)'], { cwd: repo.dir }))
      .split('\n')
      .filter(Boolean)
      .map(r => r.slice(BACKUP_REFS.length)),
  );
  const lines = (await readFile(logFile(repo), 'utf8').catch(() => '')).split('\n').filter(Boolean);
  return lines
    .map(l => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(e => (e?.branch || e?.discard) && backups.has(e.id))
    .reverse();
}

// Returns { name, note }. The note says what could not be brought back.
export async function restore(repo, id) {
  const entry = (await listDeleted(repo)).find(e => e.id === id);
  if (!entry) throw new Error('Backup not found');
  const git = (...args) => run('git', args, { cwd: repo.dir }),
    folder = entry.discard ? entry.folder : null,
    name = entry.branch ?? path.basename(entry.folder);
  if (
    entry.branch &&
    (await git('rev-parse', '--verify', '--quiet', `refs/heads/${entry.branch}`).then(
      () => true,
      () => false,
    ))
  )
    throw new Error(`Branch ${entry.branch} already exists`);
  if (folder && (await exists(folder))) throw new Error(`${folder} already exists`);
  // With its own date, so that it does not look like work from today
  const touchedAt = entry.touched ? Math.round(entry.touched) : null;
  if (entry.branch)
    await run('git', ['branch', '--no-track', '--', entry.branch, entry.sha], {
      cwd: repo.dir,
      env: touchedAt ? { GIT_COMMITTER_DATE: `@${touchedAt} +0000` } : {},
    });
  try {
    if (folder)
      await run(
        'git',
        ['worktree', 'add', ...(entry.branch ? ['--', folder, entry.branch] : ['--detach', '--', folder, entry.sha])],
        { cwd: repo.dir, timeout: 300_000 },
      );
    if (folder && entry.snapshot) {
      const gitInWorktree = (...args) => run('git', args, { cwd: folder, timeout: 300_000 });
      await gitInWorktree('read-tree', '-u', '--reset', entry.snapshot); // the files as they were
      await gitInWorktree('read-tree', `${entry.snapshot}^2`); // and what was staged
      if (touchedAt)
        await Promise.all(
          (await changedFiles(folder)).map(f =>
            utimes(path.join(folder, f.path), touchedAt, touchedAt).catch(() => {}),
          ),
        );
      await gitInWorktree('update-index', '-q', '--refresh').catch(() => {}); // reports changed files as a failure
    }
  } catch (e) {
    if (entry.branch && !(await exists(folder))) await git('branch', '-D', '--', entry.branch).catch(() => {});
    throw e;
  }
  for (const [key, value] of entry.config) await git('config', '--local', '--add', key, value);
  await git('update-ref', '-d', `${BACKUP_REFS}${id}`, entry.snapshot ?? entry.sha);
  await pruneLog(repo);
  const submoduleError = folder ? await restoreSubmodules(folder, entry.submodules ?? []) : null;
  return { name, note: submoduleError && `Restored ${name}, but not its submodules: ${submoduleError}` };
}

// Clones them again. Returns the error when that fails, because everything else is back by then.
async function restoreSubmodules(folder, list) {
  const env = { GIT_TERMINAL_PROMPT: '0' };
  try {
    if (list.length)
      await run('git', ['submodule', '--quiet', 'update', '--init', '--recursive', '--', ...list.map(s => s.path)], {
        cwd: folder,
        env,
        timeout: 300_000,
      });
    for (const s of list)
      await run('git', ['checkout', '--quiet', '--detach', s.sha], { cwd: path.join(folder, s.path), env });
    return null;
  } catch (e) {
    return e.message;
  }
}

// Drops log entries whose backup is gone.
async function pruneLog(repo) {
  const lines = (await listDeleted(repo)).reverse().map(e => JSON.stringify(e) + '\n'),
    file = logFile(repo);
  await writeFile(`${file}.new`, lines.join(''));
  await rename(`${file}.new`, file);
}

// Forgets deleted items for good. git removes the commits themselves later.
export async function forget(repo, olderThanDays, now = Date.now()) {
  const old = (await listDeleted(repo)).filter(e => now - Date.parse(e.at) > olderThanDays * 86400_000);
  for (const e of old)
    await run('git', ['update-ref', '-d', `${BACKUP_REFS}${e.id}`, e.snapshot ?? e.sha], { cwd: repo.dir });
  if (old.length) await pruneLog(repo);
  return old.length;
}
