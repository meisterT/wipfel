import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

// git doesn't clone submodules from a local folder unless told to, and git.mjs copies the environment when it loads
Object.assign(process.env, {
  GIT_CONFIG_COUNT: '3',
  GIT_CONFIG_KEY_0: 'protocol.file.allow',
  GIT_CONFIG_VALUE_0: 'always',
  GIT_CONFIG_KEY_1: 'user.name',
  GIT_CONFIG_VALUE_1: 't',
  GIT_CONFIG_KEY_2: 'user.email',
  GIT_CONFIG_VALUE_2: 't@example.invalid',
});
const { readRepo, folderState, run } = await import('./git.mjs');
const { discard, listDeleted, restore, whyNotDiscard, ignoredFiles } = await import('./cleanup.mjs');
const { removeWorktree } = await import('./actions.mjs');
const exists = p =>
  stat(p).then(
    () => true,
    () => false,
  );

async function setup(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'wipfel-'))),
    dir = path.join(root, 'app'),
    lib = path.join(root, 'lib'),
    tree = path.join(root, 'tree'),
    inner = path.join(tree, 'vendor/lib');
  t.after(() => rm(root, { recursive: true, force: true }));
  const at =
    cwd =>
    (...a) =>
      run('git', a, { cwd }).then(s => s.trim());
  for (const d of [lib, dir]) await run('git', ['init', '-q', '-b', 'main', d]);
  await writeFile(path.join(lib, '.gitignore'), 'out\n');
  await writeFile(path.join(lib, 'a'), 'a');
  await at(lib)('add', '.');
  await at(lib)('commit', '-qm', 'one');
  const g = at(dir);
  await g('submodule', '--quiet', 'add', lib, 'vendor/lib');
  await g('commit', '-qm', 'base');
  await at(lib)('commit', '-q', '--allow-empty', '-m', 'two');
  await g('worktree', 'add', '-q', '-b', 'topic', tree);
  await at(tree)('submodule', '--quiet', 'update', '--init');
  const read = async () => {
    const repo = await readRepo(dir),
      item = repo.items.find(i => i.name === 'topic');
    return {
      repo,
      item,
      asked: { sha: item.sha, folder: tree, state: await folderState(tree), ignored: await ignoredFiles(tree) },
    };
  };
  return { dir, tree, inner, g, at, read };
}

test('discards and restores a worktree with a submodule', async t => {
  const s = await setup(t),
    sub = s.at(s.inner);
  await sub('fetch', '-q');
  await sub('checkout', '-q', 'origin/main');
  const newer = await sub('rev-parse', 'HEAD'); // a newer commit, not yet recorded
  await writeFile(path.join(s.inner, 'out'), 'x');
  const { repo, item, asked } = await s.read();
  assert.deepEqual([asked.ignored, await whyNotDiscard(item)], [['vendor/lib/out'], null]);
  const before = await s.at(s.tree)('status', '--porcelain'),
    id = await discard(repo, item, asked);
  assert.equal(await exists(s.tree), false);
  assert.deepEqual(await restore(repo, id), { name: 'topic', note: null });
  assert.deepEqual([await sub('rev-parse', 'HEAD'), await s.at(s.tree)('status', '--porcelain')], [newer, before]);
});

test('says when a submodule could not be restored', async t => {
  const s = await setup(t),
    { repo, item, asked } = await s.read(),
    id = await discard(repo, item, asked);
  await rm(path.join(s.dir, '../lib'), { recursive: true });
  const { name, note } = await restore(repo, id);
  assert.equal(name, 'topic');
  assert.match(note, /^Restored topic, but not its submodules: /);
  assert.ok(await exists(path.join(s.tree, '.gitmodules')));
  assert.deepEqual(await listDeleted(repo), []);
});

test('keeps submodules that hold something of their own', async t => {
  const s = await setup(t),
    sub = s.at(s.inner),
    refused = async why => {
      const { repo, item, asked } = await s.read();
      assert.match(await whyNotDiscard(item), why);
      await assert.rejects(discard(repo, item, asked), why);
      await assert.rejects(removeWorktree(repo, item, { ignored: [] }), why);
      assert.ok(await exists(path.join(s.inner, 'a')));
    };
  await writeFile(path.join(s.inner, 'new'), 'x');
  await refused(/uncommitted changes/);
  await sub('add', '.');
  await sub('switch', '-q', '-c', 'mine');
  await sub('commit', '-qm', 'mine');
  await sub('checkout', '-q', 'origin/main');
  await refused(/vendor\/lib has unpushed commits/); // on a branch that isn't checked out
  await sub('branch', '-D', 'mine');
  await writeFile(path.join(s.inner, 'a'), 'edited');
  await sub('stash', '-q');
  await refused(/unpushed commits/);
  await sub('stash', 'drop', '-q');
  await sub('checkout', '-q', 'origin/main~1');
  const { repo, item } = await s.read();
  await removeWorktree(repo, item, { ignored: [] });
  assert.equal(await exists(s.tree), false);
});

test('a setting without a value survives, and the log only keeps what can be restored', async t => {
  const s = await setup(t);
  await s.g('branch', 'plain');
  await appendFile(path.join(s.dir, '.git/config'), '[branch "plain"]\n\trebase\n');
  const read = async () => {
      const repo = await readRepo(s.dir);
      return { repo, item: repo.items.find(i => i.name === 'plain') };
    },
    log = () => readFile(path.join(s.dir, '.git/wipfel/deleted.jsonl'), 'utf8');
  const { repo, item } = await read(),
    id = await discard(repo, item, { sha: item.sha, folder: null, state: null, ignored: [] });
  assert.match(await log(), /plain/);
  await restore(repo, id);
  assert.equal(await log(), '');
  assert.equal(await s.g('config', '--type=bool', 'branch.plain.rebase'), 'true');
  assert.doesNotMatch(await readFile(path.join(s.dir, '.git/config'), 'utf8'), /rebas\b/);
});
