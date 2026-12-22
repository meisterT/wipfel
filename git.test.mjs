import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readRepo, comparePrs, run } from './git.mjs';

test('reads a real repository', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'wipfel-')),
    origin = path.join(root, 'origin'),
    dir = path.join(root, 'clone');
  t.after(() => rm(root, { recursive: true }));
  const at =
    cwd =>
    (...a) =>
      run('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], {
        cwd,
      }).then(s => s.trim());
  await run('git', ['init', '-q', '-b', 'main', origin]);
  const o = at(origin),
    g = at(dir);
  const commit = async (git, cwd, file) => {
    await writeFile(path.join(cwd, file), file);
    await git('add', file);
    await git('commit', '-qm', file);
    return git('rev-parse', 'HEAD');
  };
  await commit(o, origin, 'base');
  await o('branch', '1.0');
  await run('git', ['clone', '-q', origin, dir]);

  await g('switch', '-qc', 'feature');
  const feature = await commit(g, dir, 'feature');
  await g('switch', '-qc', 'rebased', 'main');
  await commit(g, dir, 'other');
  await g('cherry-pick', feature);
  await g('switch', '-qc', 'extra', 'feature');
  await commit(g, dir, 'extra');
  await g('switch', '-qc', 'backport', 'origin/1.0');
  await commit(g, dir, 'backport');
  await g('push', '-q', 'origin', 'HEAD:1.0');
  await g('switch', '-q', 'main');
  await g('worktree', 'add', '-q', path.join(root, 'tree'), 'extra');
  await writeFile(path.join(root, 'tree', 'new file'), 'x');
  await mkdir(path.join(root, 'tree', 'new folder'));
  for (const n of ['a', 'b']) await writeFile(path.join(root, 'tree', 'new folder', n), 'x');

  const repo = await readRepo(dir),
    by = Object.fromEntries(repo.items.map(i => [i.name, i]));
  assert.equal(by.backport.ahead, 0, 'landed on a release branch');
  assert.equal(by.feature.unpushed, 1);
  assert.equal(by.extra.worktree.changed, 3, 'files in a new folder count one by one, as on the branch page');
  for (const n of ['feature', 'extra', 'rebased']) by[n].pr = { head: feature, state: 'MERGED' };
  await comparePrs(repo, repo.items);
  assert.equal(by.feature.pr.newer, 0);
  assert.equal(by.extra.pr.newer, 1, 'a commit after the merge is kept');
  assert.equal(by.rebased.pr.newer, 1, 'only the patch the pull request lacks counts');
});
