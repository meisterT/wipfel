import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, stat, realpath } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readRepo, comparePrs, run } from './git.mjs';
import { classify } from './classify.mjs';
import { preview, remove, listDeleted, restore } from './cleanup.mjs';

const exists = p =>
  stat(p).then(
    () => true,
    () => false,
  );

// A repository in which every named branch has a merged pull request and its own folder.
async function setup(t, names) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'wipfel-'))),
    dir = path.join(root, 'repo');
  t.after(() => rm(root, { recursive: true, force: true }));
  const at =
    cwd =>
    (...a) =>
      run('git', a, { cwd }).then(s => s.trim());
  await run('git', ['init', '-q', '-b', 'main', dir]);
  const g = at(dir);
  for (const [k, v] of [
    ['user.name', 't'],
    ['user.email', 't@example.invalid'],
    ['commit.gpgsign', 'false'],
  ])
    await g('config', k, v);
  await writeFile(path.join(dir, '.gitignore'), '.env\n');
  await g('add', '.');
  await g('commit', '-qm', 'base');
  await g('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const merged = {},
    folder = n => path.join(root, 'trees', n);
  for (const n of names) {
    await g('worktree', 'add', '-q', '-b', n, folder(n));
    await writeFile(path.join(folder(n), 'file'), n);
    await at(folder(n))('add', '.');
    await at(folder(n))('commit', '-qm', n);
    merged[n] = await g('rev-parse', n);
  }
  const read = async () => {
    const repo = await readRepo(dir),
      items = repo.items.filter(i => i.name !== 'main');
    for (const i of items)
      i.pr = merged[i.name] ? { number: 1, url: '', state: 'MERGED', author: 'me', head: merged[i.name] } : null;
    await comparePrs(repo, items);
    for (const i of items) Object.assign(i, classify(i, { me: 'me', now: Date.now() / 1000 }));
    return { repo, items };
  };
  const drop = async (asked, state) => {
    const { repo, items } = state ?? (await read()),
      out = [];
    await remove(repo, items, asked, r => out.push(r));
    return out;
  };
  return {
    dir,
    g,
    at,
    folder,
    read,
    drop,
    merged,
    has: n =>
      g('rev-parse', '--verify', '--quiet', `refs/heads/${n}`).then(
        () => true,
        () => false,
      ),
    saved: () => g('for-each-ref', 'refs/wipfel'),
  };
}
const show = async s => preview((await s.read()).items);

test('deletes folder and branch, and restores the branch even after garbage collection', async t => {
  const s = await setup(t, ['feature/one']);
  await s.g('config', 'branch.feature/one.remote', 'origin');
  await s.g('config', 'branch.feature/one.merge', 'refs/heads/feature/one');
  const list = await show(s);
  assert.deepEqual([list.length, list[0].blocked, list[0].caution], [1, null, ['Used in the last 3 days']]);
  assert.ok(list[0].size > 0);
  assert.deepEqual(await s.drop(list), [{ name: 'feature/one', ok: true }]);
  assert.deepEqual([await s.has('feature/one'), await exists(s.folder('feature/one'))], [false, false]);
  await s.g('reflog', 'expire', '--expire=now', '--all');
  await s.g('gc', '-q', '--prune=now');
  const { repo } = await s.read(),
    [entry] = await listDeleted(repo);
  assert.equal((await restore(repo, entry.id)).name, 'feature/one');
  assert.equal(await s.g('rev-parse', 'feature/one'), s.merged['feature/one']);
  assert.equal(await s.g('config', 'branch.feature/one.merge'), 'refs/heads/feature/one');
  assert.equal(await s.saved(), '');
  await assert.rejects(restore(repo, entry.id), /Backup not found/);
});

test('refuses anything that changed after the preview', async t => {
  const s = await setup(t, ['edited', 'untracked', 'ignored', 'committed', 'fine']),
    list = await show(s);
  await writeFile(path.join(s.folder('edited'), 'file'), 'precious');
  await writeFile(path.join(s.folder('untracked'), 'notes'), 'precious');
  await writeFile(path.join(s.folder('ignored'), '.env'), 'precious');
  await writeFile(path.join(s.folder('committed'), 'file'), 'precious');
  await s.at(s.folder('committed'))('commit', '-qam', 'more');
  const out = Object.fromEntries((await s.drop(list)).map(r => [r.name, r.ok]));
  assert.deepEqual(out, { edited: false, untracked: false, ignored: false, committed: false, fine: true });
  for (const n of ['edited', 'untracked', 'ignored', 'committed'])
    assert.ok((await s.has(n)) && (await exists(path.join(s.folder(n), 'file'))), n);
});

test('refuses changes made after the final read too', async t => {
  const s = await setup(t, ['edited', 'ignored', 'committed']),
    list = await show(s),
    state = await s.read();
  await writeFile(path.join(s.folder('edited'), 'file'), 'precious');
  await writeFile(path.join(s.folder('ignored'), '.env'), 'precious');
  await writeFile(path.join(s.folder('committed'), 'file'), 'precious');
  await s.at(s.folder('committed'))('commit', '-qam', 'more');
  assert.ok((await s.drop(list, state)).every(r => !r.ok));
  for (const n of ['edited', 'ignored', 'committed']) assert.ok((await s.has(n)) && (await exists(s.folder(n))), n);
  assert.equal(await s.saved(), '', 'no leftovers');
});

test('a branch without a folder keeps commits made after the final read', async t => {
  const s = await setup(t, ['plain']);
  await s.g('worktree', 'remove', s.folder('plain'));
  const list = await show(s),
    state = await s.read();
  await s.g('switch', '-q', 'plain');
  await writeFile(path.join(s.dir, 'x'), 'x');
  await s.g('add', 'x');
  await s.g('commit', '-qm', 'x');
  await s.g('switch', '-q', 'main');
  assert.match((await s.drop(list, state))[0].error, /new commit/);
  assert.ok(await s.has('plain'));
});

test('leaves folders alone that are in use, locked, or mid-rebase', async t => {
  const s = await setup(t, ['used', 'locked', 'bisecting']);
  const child = spawn('sleep', ['30'], { cwd: s.folder('used') });
  t.after(() => child.kill());
  await s.g('worktree', 'lock', s.folder('locked'));
  await s.at(s.folder('bisecting'))('bisect', 'start');
  const list = await show(s),
    why = Object.fromEntries(list.map(i => [i.name, i.blocked]));
  assert.match(why.used, /running program/);
  assert.match(why.locked, /locked/);
  assert.match(why.bisecting, /in progress/);
  assert.ok((await s.drop(list)).every(r => !r.ok));
  for (const n of ['used', 'locked', 'bisecting']) assert.ok((await s.has(n)) && (await exists(s.folder(n))), n);
});

test('never touches the main folder, unfinished work, or unknown names', async t => {
  const s = await setup(t, ['open']);
  await s.g('worktree', 'remove', s.folder('open'));
  await s.g('switch', '-q', 'open');
  await s.g('branch', 'unfinished', 'open');
  s.merged.unfinished = undefined;
  const [open] = await show(s);
  assert.match(open.blocked, /[Mm]ain worktree/);
  const sha = await s.g('rev-parse', 'unfinished');
  const out = await s.drop([
    open,
    { name: 'unfinished', sha, folder: null, ignored: [] },
    { name: '../x', sha, folder: null, ignored: [] },
  ]);
  assert.deepEqual(
    out.map(r => r.ok),
    [false, false, false],
  );
  assert.ok((await s.has('open')) && (await s.has('unfinished')));
});

test('handles a folder that is already gone, and a folder without a branch', async t => {
  const s = await setup(t, ['gone']);
  await rm(s.folder('gone'), { recursive: true });
  await s.g('worktree', 'add', '-q', '--detach', s.folder('loose'), 'main');
  assert.deepEqual(
    (await s.drop(await show(s))).map(r => [r.name, r.ok, r.error]),
    [
      ['gone', true, undefined],
      ['loose', true, undefined],
    ],
  );
  assert.deepEqual([await s.has('gone'), await exists(s.folder('loose'))], [false, false]);
});
