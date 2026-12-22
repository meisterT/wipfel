import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readRepo, run } from './git.mjs';
import { readDetail } from './detail.mjs';
import { readDiff, parseDiff } from './diff.mjs';
import { trimLog } from './pull-request.mjs';

test('content that looks like a header stays content', () => {
  const [f, ...rest] = parseDiff(
    'diff --git a/x.sql b/x.sql\nindex 1..2 100644\n--- a/x.sql\n+++ b/x.sql\n@@ -1,3 +1,2 @@ top\n keep\n--- a/old comment\n-diff --git a/q b/q\n+++ b/new\n\\ No newline at end of file\n',
  );
  assert.equal(rest.length, 0);
  assert.deepEqual([f.path, f.add, f.del, f.hunks[0].title, f.hunks[0].lines.length], ['x.sql', 1, 2, 'top', 5]);
});

test('reads commits and changes, and writes nothing', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'wipfel-'))),
    dir = path.join(root, 'repo'),
    tree = path.join(root, 'tree');
  t.after(() => rm(root, { recursive: true, force: true }));
  await run('git', ['init', '-q', '-b', 'main', dir]);
  const g = (cwd, ...a) => run('git', a, { cwd }).then(s => s.trim()),
    put = (cwd, f, s) => writeFile(path.join(cwd, f), s);
  for (const [k, v] of [
    ['user.name', 't'],
    ['user.email', 't@example.invalid'],
    ['commit.gpgsign', 'false'],
    ['color.ui', 'always'],
    ['diff.noprefix', 'true'],
    ['diff.external', 'false'],
  ])
    await g(dir, 'config', k, v);
  const commit = async (cwd, m) => {
    await g(cwd, 'add', '-A');
    await g(cwd, 'commit', '-qm', m);
    return g(cwd, 'rev-parse', 'HEAD');
  };
  await put(dir, 'a.txt', 'one\ntwo\n');
  await put(dir, 'move me.txt', 'same\n'.repeat(20));
  await put(dir, 'gone', 'x\n');
  await commit(dir, 'base');
  await g(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  await g(dir, 'branch', '1.0');
  await g(dir, 'switch', '-q', '1.0');
  await put(dir, 'rel', 'r\n');
  await commit(dir, 'release');
  await g(dir, 'update-ref', 'refs/remotes/origin/1.0', 'HEAD');
  await g(dir, 'switch', '-q', 'main');
  await g(dir, 'worktree', 'add', '-q', '-b', 'port', tree, '1.0');
  await put(tree, 'a.txt', 'one\n2\n');
  await g(tree, 'mv', 'move me.txt', 'größe "q".txt');
  await g(tree, 'rm', '-q', 'gone');
  const first = await commit(tree, 'first');
  await put(tree, 'bin', Buffer.from([0, 1, 2]));
  await commit(tree, 'second\n\nWhy it was needed.\n\n- one\n- two');
  await put(tree, 'a.txt', 'one\nthree\n');
  await mkdir(path.join(tree, 'new dir'));
  await put(tree, 'new dir/n.txt', 'hello');

  const repo = await readRepo(dir),
    item = repo.items.find(i => i.name === 'port'),
    before = await g(dir, 'for-each-ref');
  const d = await readDetail(repo, item);
  assert.deepEqual(
    [d.base, d.commits.map(c => c.subject), d.uncommitted, d.start, d.commits[0].local],
    ['1.0', ['second', 'first'], 2, 'uncommitted', true],
  );
  assert.deepEqual(
    d.commits.map(c => c.body),
    ['Why it was needed.\n\n- one\n- two', ''],
  );
  const by = files => Object.fromEntries(files.map(f => [f.path, f]));
  const one = by(await readDiff(repo, item, first));
  assert.deepEqual(Object.keys(one).sort(), ['a.txt', 'gone', 'größe "q".txt']);
  assert.deepEqual(
    [one.gone.status, one['größe "q".txt'].status, one['größe "q".txt'].from],
    ['deleted', 'renamed', 'move me.txt'],
  );
  assert.deepEqual(one['a.txt'].hunks[0].lines, [' one', '-two', '+2']);
  assert.equal(by(await readDiff(repo, item, 'branch')).bin.note, 'Binary file');
  const work = by(await readDiff(repo, item, 'uncommitted'));
  assert.deepEqual(
    [Object.keys(work), work['new dir/n.txt'].status, work['new dir/n.txt'].add],
    [['a.txt', 'new dir/n.txt'], 'added', 1],
  );
  const idle = { ...item, branch: '1.0', worktree: null, pr: { number: 1, state: 'OPEN', head: first } };
  assert.deepEqual((({ prDiffers, start }) => [prDiffers, start])(await readDetail(repo, idle)), [true, 'pr']);
  await assert.rejects(readDiff(repo, item, '--output=x'), /Unknown diff/);
  await assert.rejects(
    readDiff(repo, item, await g(dir, 'commit-tree', '-m', 'x', 'HEAD^{tree}')),
    /no longer on this branch/,
  );
  assert.equal(await g(dir, 'for-each-ref'), before);
});

test('shows the end of a failed log', () => {
  const at = '2026-12-20T12:28:07.1Z',
    log = [
      ...Array.from({ length: 400 }, (_, i) => `job\tstep\t${at} line ${i}`),
      `job\tstep\t${at} \x1b[31mbroken\x1b[0m`,
      `job\tstep\t${at} ##[error]exit code 1`,
      `job\tpost\t${at} cleaning up`,
    ].join('\n');
  const { cut, lines } = trimLog(log + '\n');
  assert.equal(cut, 102);
  assert.deepEqual(lines.slice(-3), ['line 399', 'broken', 'Error: exit code 1']);
  assert.deepEqual(trimLog('a\nb'), { cut: 0, lines: ['a', 'b'] });
});
