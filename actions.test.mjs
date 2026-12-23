import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, realpath, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readRepo, comparePrs, remoteBranches, run } from './git.mjs';
import { discard, listDeleted, restore, forget } from './cleanup.mjs';
import { readDetail, pushTarget } from './detail.mjs';
import { readDiff, readLines } from './diff.mjs';
import { conflictFiles } from './pull-request.mjs';
import * as act from './actions.mjs';
import * as marks from './marks.mjs';

const exists = p =>
  stat(p).then(
    () => true,
    () => false,
  );

// A repository with two real remotes on disk: origin, and "mine" which looks like a fork on GitHub.
async function setup(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'wipfel-'))),
    dir = path.join(root, 'repo');
  t.after(() => rm(root, { recursive: true, force: true }));
  const at =
      cwd =>
      (...a) =>
        run('git', a, { cwd }).then(s => s.trimEnd()),
    put = (cwd, f, s) => writeFile(path.join(cwd, f), s);
  const bare = r => path.join(root, 'github.com', { origin: 'team', mine: 'me' }[r], 'app.git');
  for (const r of ['origin', 'mine']) await run('git', ['init', '-q', '--bare', '-b', 'main', bare(r)]);
  await run('git', ['init', '-q', '-b', 'main', dir]);
  const g = at(dir);
  for (const [k, v] of [
    ['user.name', 't'],
    ['user.email', 't@example.invalid'],
    ['commit.gpgsign', 'false'],
    ['core.hooksPath', path.join(root, 'hooks')],
    ['protocol.file.allow', 'always'],
  ])
    await g('config', k, v);
  await g('remote', 'add', 'origin', bare('origin'));
  await g('remote', 'add', 'mine', bare('mine'));
  await put(dir, '.gitignore', '.env\n');
  await put(dir, 'a', '1\n2\n3\n');
  await put(dir, 'b', 'b\n');
  await put(dir, 'c', 'c\n');
  await g('add', '.');
  await g('commit', '-qm', 'base');
  await g('push', '-q', 'origin', 'main');
  await g('fetch', '-q', '--all');
  const tree = n => path.join(root, 'trees', n);
  const add = async (n, ...from) => {
    await g('worktree', 'add', '-q', '-b', n, tree(n), ...from);
    return tree(n);
  };
  const read = async (name, pr) => {
    const repo = Object.assign(await readRepo(dir), { me: 'me', slug: 'team/app', remote: 'origin' }),
      item = repo.items.find(i => i.name === name);
    if (item) {
      item.pr = pr ?? null;
      await comparePrs(repo, [item]);
    }
    return { repo, item, d: item && (await readDetail(repo, item)) };
  };
  const ask = ({ item, d }) => ({
    sha: d.sha,
    folder: item.worktree?.path ?? null,
    state: d.state,
    ignored: d.ignored,
  });
  return {
    root,
    bare,
    dir,
    g,
    at,
    put,
    tree,
    add,
    read,
    ask,
    has: n =>
      g('rev-parse', '--verify', '--quiet', `refs/heads/${n}`).then(
        () => true,
        () => false,
      ),
  };
}
const status = cwd => run('git', ['status', '--porcelain', '-uall'], { cwd });

test('discard brings back commits, staged, changed, deleted and new files', async t => {
  const s = await setup(t),
    f = await s.add('feature/x'),
    g = s.at(f);
  await s.put(f, 'new', 'n');
  await g('add', '.');
  await g('commit', '-qm', 'own');
  const sha = await g('rev-parse', 'HEAD');
  await s.put(f, 'a', 'staged\n');
  await g('add', 'a');
  await s.put(f, 'a', 'staged and more\n');
  await rm(path.join(f, 'b'));
  await g('rm', '-q', 'c');
  await mkdir(path.join(f, 'dir'));
  await s.put(f, 'dir/ü "q"', 'u');
  await chmod(path.join(f, 'dir/ü "q"'), 0o755);
  await s.put(f, '.env', 'secret');
  const before = await status(f),
    one = await s.read('feature/x');
  assert.deepEqual([one.d.ignored, one.d.cannotDiscard, one.d.unfinished], [['.env'], null, false]);
  const id = await discard(one.repo, one.item, s.ask(one));
  assert.deepEqual([await s.has('feature/x'), await exists(f)], [false, false]);
  await s.g('reflog', 'expire', '--expire=now', '--all');
  await s.g('gc', '-q', '--prune=now');
  assert.deepEqual(await restore(one.repo, id), { name: 'feature/x', note: null });
  assert.deepEqual(
    [await g('rev-parse', 'HEAD'), await g('branch', '--show-current'), await status(f)],
    [sha, 'feature/x', before],
  );
  assert.deepEqual(
    [
      await readFile(path.join(f, 'a'), 'utf8'),
      await g('show', ':a'),
      await readFile(path.join(f, 'dir/ü "q"'), 'utf8'),
    ],
    ['staged and more\n', 'staged', 'u'],
  );
  assert.ok((await stat(path.join(f, 'dir/ü "q"'))).mode & 0o100);
  assert.ok(Math.abs((await s.read('feature/x')).item.touched - one.item.touched) < 1.5);
  assert.equal(await s.g('for-each-ref', 'refs/wipfel'), '');
});

test('discard refuses what it cannot bring back or did not show', async t => {
  const s = await setup(t),
    f = await s.add('x');
  await s.put(f, 'a', 'one');
  const one = await s.read('x');
  await s.put(f, 'a', 'two!');
  await assert.rejects(discard(one.repo, one.item, s.ask(one)), /Files have changed/);
  const two = await s.read('x');
  await s.put(f, '.env', 'k');
  await assert.rejects(discard(two.repo, two.item, s.ask(two)), /New ignored files/);
  await run('git', ['init', '-q', path.join(f, 'inner')]);
  const inner = s.at(path.join(f, 'inner'));
  await inner(
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.invalid',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'inner',
  );
  const three = await s.read('x');
  await assert.rejects(discard(three.repo, three.item, s.ask(three)), /another git repo: inner/);
  assert.equal(await readFile(path.join(f, 'a'), 'utf8'), 'two!');
  const main = await s.read('main');
  assert.match(main.d.cannotDiscard, /[Mm]ain worktree/);
  await assert.rejects(discard(main.repo, main.item, s.ask(main)), /[Mm]ain worktree/);
  assert.equal(await s.g('for-each-ref', 'refs/wipfel'), '');
});

test('discard and restore of a branch only and of a folder without a branch, and forgetting', async t => {
  const s = await setup(t);
  await s.g('branch', 'only', 'main');
  await s.g('worktree', 'add', '-q', '--detach', s.tree('loose'));
  await s.put(s.tree('loose'), 'n', 'n');
  const a = await s.read('only'),
    ida = await discard(a.repo, a.item, s.ask(a)),
    b = await s.read('loose'),
    idb = await discard(b.repo, b.item, s.ask(b));
  assert.equal((await listDeleted(b.repo)).length, 2);
  assert.equal((await restore(b.repo, idb)).name, 'loose');
  assert.equal(await status(s.tree('loose')), '?? n\n');
  assert.equal(await forget(b.repo, 30), 0);
  assert.equal(await forget(b.repo, 30, Date.now() + 31 * 86400_000), 1);
  await assert.rejects(restore(b.repo, ida), /Backup not found/);
});

test('commits only the chosen files, whatever their state', async t => {
  const s = await setup(t),
    f = await s.add('x'),
    g = s.at(f);
  await g('mv', 'a', 'moved');
  await g('rm', '-q', 'c');
  await rm(path.join(f, 'b'));
  await s.put(f, '*', 'star');
  await s.put(f, 'other', 'o');
  await s.put(f, 'staged', 's');
  await g('add', 'staged');
  const go = async (paths, more = {}) => {
    const { repo, item, d } = await s.read('x');
    return act.commit(repo, item, { paths, message: '-m first\n\nbody', state: d.state, sha: d.sha, ...more });
  };
  await go(['moved', 'c', 'b', '*']);
  assert.deepEqual((await g('show', '--name-status', '--format=%B', '-M', 'HEAD')).split('\n').filter(Boolean), [
    '-m first',
    'body',
    'A\t*',
    'D\tb',
    'D\tc',
    'R100\ta\tmoved',
  ]);
  assert.equal(await status(f), 'A  staged\n?? other\n');
  await assert.rejects(go(['moved']), /no longer has changes/);
  await assert.rejects(go(['other'], { message: ' ' }), /message/);
  const { repo, item, d } = await s.read('x');
  await s.put(f, 'other', 'changed');
  await assert.rejects(
    act.commit(repo, item, { paths: ['other'], message: 'm', state: d.state, sha: d.sha }),
    /Files have changed/,
  );
});

test('a failing hook leaves everything as it was and tells why', async t => {
  const s = await setup(t);
  await s.put(s.dir, 'n', 'n');
  await mkdir(path.join(s.root, 'hooks'));
  const hook = path.join(s.root, 'hooks/pre-commit');
  await writeFile(hook, '#!/bin/sh\necho line one\necho line two >&2\nexit 1\n', { mode: 0o755 });
  const { repo, item, d } = await s.read('main');
  item.longLived = true;
  const asked = { paths: ['n'], message: 'm', state: d.state, sha: d.sha };
  await assert.rejects(act.commit(repo, item, asked), /Enter a branch name/);
  await assert.rejects(act.commit(repo, item, { ...asked, branch: '9.9' }), /main or release/);
  await assert.rejects(act.commit(repo, item, { ...asked, branch: 'a..b' }), /not a valid branch name/);
  await assert.rejects(
    act.commit(repo, item, { ...asked, branch: 'fix' }),
    e => /line one/.test(e.message) && /line two/.test(e.message),
  );
  assert.deepEqual(
    [await s.g('branch', '--show-current'), await status(s.dir), await s.has('fix')],
    ['main', '?? n\n', false],
  );
  await rm(hook);
  assert.equal(await act.commit(repo, item, { ...asked, branch: 'fix' }), 'fix');
  assert.deepEqual(
    [await s.g('branch', '--show-current'), await s.g('log', '-1', '--format=%s'), await s.g('rev-parse', 'main')],
    ['fix', 'm', d.sha],
  );
});

test('pushes to the own fork, and replaces only what was shown', async t => {
  const s = await setup(t),
    f = await s.add('x', 'origin/main'),
    g = s.at(f); // follows origin/main, which must not be the target
  await g('commit', '-q', '--allow-empty', '-m', 'one');
  const push = async more => {
    const { repo, item, d } = await s.read('x');
    await act.push(repo, item, { sha: d.sha, remote: d.push.remote, target: d.push.branch, ...more });
  };
  const { d } = await s.read('x');
  assert.deepEqual([d.push.remote, d.push.owner, d.push.branch, d.published.sha], ['mine', 'me', 'x', null]);
  await push();
  const first = await g('rev-parse', 'HEAD');
  assert.equal(await s.g('ls-remote', 'mine', 'refs/heads/x'), `${first}\trefs/heads/x`);
  assert.equal(await s.g('config', 'branch.x.merge'), 'refs/heads/x');
  await g('commit', '-q', '--amend', '--allow-empty', '-m', 'one again');
  const { d: e } = await s.read('x');
  assert.deepEqual([e.published.sha, e.published.ahead, e.published.behind], [first, 1, 1]);
  await assert.rejects(push(), /rejected/);
  await assert.rejects(push({ remote: 'origin' }), /push target has changed/);
  await run('git', ['update-ref', 'refs/heads/x', await g('rev-parse', 'main')], { cwd: s.bare('mine') }); // someone else moved it
  await assert.rejects(push({ replace: first }), /stale|rejected/);
  await run('git', ['update-ref', 'refs/heads/x', first], { cwd: s.bare('mine') });
  await push({ replace: first });
  assert.equal((await s.read('x')).d.published.ahead, 0);
  assert.equal((await s.g('ls-remote', 'origin')).includes('refs/heads/x'), false);
  await g('commit', '-q', '--amend', '--allow-empty', '-m', 'third');
  const mineNow = await s.g('rev-parse', 'refs/remotes/mine/x'),
    x = await s.read('x', { number: 1, state: 'OPEN', head: mineNow, headName: 'x', owner: 'me', author: 'someone' });
  await assert.rejects(
    act.push(x.repo, x.item, { sha: x.d.sha, remote: 'mine', target: 'x', replace: mineNow }),
    /someone's PR/,
  );
  const main = await s.read('main');
  await assert.rejects(
    act.push(main.repo, main.item, { sha: main.d.sha, remote: main.d.push.remote, target: 'main' }),
    /push directly/,
  );
  const other = { number: 1, state: 'OPEN', head: first, headName: 'theirs', owner: 'stranger' };
  assert.match((await pushTarget(main.repo, { ...main.item, branch: 'x', pr: other })).why, /stranger/);
  assert.deepEqual(
    (({ remote, branch }) => [remote, branch])(
      await pushTarget(main.repo, { ...main.item, branch: 'x', pr: { ...other, owner: 'Me' } }),
    ),
    ['mine', 'theirs'],
  );
});

test('changes a message without touching anything else, and undoes it', async t => {
  const s = await setup(t),
    f = await s.add('msg'),
    g = s.at(f),
    say = (a, b) => ({ GIT_AUTHOR_NAME: a, GIT_AUTHOR_EMAIL: 'x@example.invalid', GIT_AUTHOR_DATE: b });
  const commit = async (file, m, who) => {
    await s.put(f, file, file);
    await g('add', file);
    await run('git', ['commit', '-qm', m], { cwd: f, env: who });
    return g('rev-parse', 'HEAD');
  };
  const one = await commit('1', 'one', say('Ann Ü', '2020-01-02T03:04:05 +0530'));
  await commit('2', 'two\n\n  keeps   its\n\n\nshape', say('Bob', '2021-01-02T03:04:05 -0300'));
  await g('switch', '-q', '-c', 'side', one);
  await commit('3', 'side', say('Cy', '2021-02-02T03:04:05 +0000'));
  await g('switch', '-q', 'msg');
  await g('merge', '-q', '--no-ff', '-m', 'merged', 'side');
  await s.put(f, 'a', 'staged\n');
  await g('add', 'a');
  await s.put(f, 'a', 'changed\n');
  await s.put(f, 'new', 'n');
  const facts = async () => [
    await status(f),
    await g('log', '--topo-order', '--format=%T %an %ae %ad %P', '--date=raw').then(l =>
      l.replace(/\b[0-9a-f]{40}\b/g, 'id'),
    ),
    await g('log', '--topo-order', '--format=%T'),
  ];
  const before = await facts(),
    old = await g('rev-parse', 'HEAD'),
    messages = () => g('log', '--topo-order', '--format=%B%x00').then(l => l.split('\0\n')),
    all = await messages();
  let r = await s.read('msg');
  assert.equal(r.d.edited, false);
  assert.equal(r.d.commits.find(c => c.sha === one).message, 'one');
  const tip = await act.reword(r.repo, r.item, { sha: r.d.sha, commit: one, message: '\n# first  \n\nBecause ü\n\n' });
  assert.deepEqual(await facts(), before);
  assert.equal(await g('rev-parse', 'HEAD'), tip);
  assert.deepEqual(
    await messages(),
    all.map(m => (m === 'one\n' ? '# first\n\nBecause ü\n' : m)),
  );
  assert.ok(all.includes('two\n\n  keeps   its\n\n\nshape\n') || all.some(m => m.includes('  keeps   its')));
  assert.equal(await s.g('rev-parse', 'side'), await g('rev-parse', `${old}^2`)); // another branch is left alone
  await assert.rejects(act.reword(r.repo, r.item, { sha: old, commit: one, message: 'x' }), /branch has moved/);
  r = await s.read('msg');
  assert.equal(r.d.edited, true);
  const base = await s.g('rev-parse', 'main');
  for (const [more, why] of [
    [{ message: ' \n' }, /message is empty/],
    [{ commit: base }, /not on this branch/],
    [{ commit: one }, /not on this branch/],
  ])
    await assert.rejects(act.reword(r.repo, r.item, { sha: tip, commit: tip, message: 'x', ...more }), why);
  for (const [pr, why] of [
    [{ state: 'OPEN', author: 'ann' }, /ann's PR/],
    [{ state: 'MERGED', author: 'me' }, /Already merged/],
  ])
    await assert.rejects(act.reword(r.repo, { ...r.item, pr }, { sha: tip, commit: tip, message: 'x' }), why);
  await act.undoReword(r.repo, r.item, { sha: tip });
  assert.equal(await g('rev-parse', 'HEAD'), old);
  assert.deepEqual(await facts(), before);
  r = await s.read('msg');
  assert.equal(r.d.edited, false);
  await assert.rejects(act.undoReword(r.repo, r.item, { sha: old }), /Can't undo/);

  await mkdir(path.join(s.root, 'hooks'), { recursive: true });
  const hook = path.join(s.root, 'hooks/commit-msg');
  await writeFile(
    hook,
    '#!/bin/sh\ngrep -q bad "$1" && { echo "No bad words" >&2; exit 1; }\necho "Checked: yes" >> "$1"\n',
  );
  await chmod(hook, 0o755);
  await assert.rejects(act.reword(r.repo, r.item, { sha: old, commit: old, message: 'bad' }), /No bad words/);
  assert.equal(await g('rev-parse', 'HEAD'), old);
  await act.reword(r.repo, r.item, { sha: old, commit: old, message: 'good' });
  assert.equal(await g('log', '-1', '--format=%B'), 'good\nChecked: yes');
});

test('gets published commits, and rebases or leaves everything alone', async t => {
  const s = await setup(t),
    f = await s.add('x'),
    g = s.at(f),
    other = await s.add('author'),
    o = s.at(other);
  await s.put(other, 'a', '1\n2\nother\n');
  await o('commit', '-qam', 'pr');
  const head = await o('rev-parse', 'HEAD');
  await s.g('push', '-q', 'origin', `${head}:refs/pull/5/head`);
  const pr = { number: 5, state: 'OPEN', head, headName: 'y', owner: 'me' };
  await s.put(f, 'loose', 'l');
  let r = await s.read('x', pr);
  assert.equal(r.d.published.behind, 1);
  await act.pull(r.repo, r.item, { sha: r.d.sha });
  assert.deepEqual([await g('rev-parse', 'HEAD'), await status(f)], [head, '?? loose\n']);
  await s.g('branch', 'bare', 'main');
  r = await s.read('bare', pr);
  await act.pull(r.repo, r.item, { sha: r.d.sha });
  assert.equal(await s.g('rev-parse', 'bare'), head);
  await g('commit', '-q', '--allow-empty', '-m', 'own');
  r = await s.read('x', { ...pr, head: await s.g('commit-tree', '-p', 'main', '-m', 'z', 'main^{tree}') });
  await assert.rejects(act.pull(r.repo, r.item, { sha: r.d.sha }), /has diverged/);
  await s.put(s.dir, 'a', '1\n2\nmain\n');
  await s.g('commit', '-qam', 'main moved');
  await s.g('push', '-q', 'origin', 'main');
  const before = await g('rev-parse', 'HEAD');
  r = await s.read('x');
  assert.equal(r.d.baseNews, 1);
  await assert.rejects(act.rebase(r.repo, r.item, { sha: before }), /conflicts with main:\na/);
  assert.deepEqual(
    [await g('rev-parse', 'HEAD'), await status(f), await g('branch', '--show-current')],
    [before, '?? loose\n', 'x'],
  );
  const clean = await s.add('clean', 'main~1'),
    c = s.at(clean);
  await s.put(clean, 'z', 'z');
  await c('add', '.');
  await c('commit', '-qm', 'z');
  r = await s.read('clean');
  assert.equal(await act.rebase(r.repo, r.item, { sha: r.d.sha }), 'main');
  assert.equal((await s.read('clean')).d.baseNews, 0);
});

test('makes and removes folders', async t => {
  const s = await setup(t);
  let { repo } = await s.read('main');
  const at = path.join(s.root, 'deep/new-work');
  await s.put(s.dir, 'later', 'l');
  await s.g('add', '.');
  await s.g('commit', '-qm', 'later');
  const newest = await s.g('rev-parse', 'HEAD');
  await s.g('push', '-q', 'origin', 'main');
  await s.g('update-ref', 'refs/remotes/origin/main', 'HEAD~1');
  assert.deepEqual(await act.createBranch(repo, { branch: 'new/work', base: 'main', folder: at }), {
    folder: at,
    old: false,
  });
  assert.deepEqual(
    [await s.g('rev-parse', 'new/work'), await s.g('config', '--get', 'branch.new/work.merge').catch(() => null)],
    [newest, null],
  );
  await assert.rejects(
    act.createBranch(repo, { branch: 'new/work', base: 'main', folder: at + '2' }),
    /already exists/,
  );
  await assert.rejects(act.createBranch(repo, { branch: 'n', base: 'main', folder: at }), /already exists/);
  await assert.rejects(
    act.createBranch(repo, { branch: '--force', base: 'main', folder: at + '2' }),
    /not a valid branch name/,
  );
  await assert.rejects(act.createBranch(repo, { branch: 'n', base: 'main', folder: 'rel' }), /absolute path/);
  let r = await s.read('new/work');
  await s.put(at, 'n', 'n');
  await assert.rejects(act.removeWorktree(r.repo, r.item, { ignored: [] }), /untracked/);
  await rm(path.join(at, 'n'));
  await act.removeWorktree(r.repo, r.item, { ignored: [] });
  assert.deepEqual([await exists(at), await s.has('new/work')], [false, true]);
  r = await s.read('new/work');
  await act.addWorktree(r.repo, r.item, { folder: at });
  assert.equal(await s.at(at)('branch', '--show-current'), 'new/work');
  await s.g('push', '-q', 'origin', 'HEAD:refs/pull/7/head');
  assert.equal(
    await act.addWorktree(
      { ...r.repo, remote: 'origin' },
      { branch: null, worktree: null, pr: { number: 7 } },
      { folder: at + '7' },
    ),
    'pr-7',
  );
  assert.equal(await s.g('rev-parse', 'pr-7'), newest);
});

test('a kept branch is stale again once it changes', async t => {
  const s = await setup(t);
  await s.g('branch', 'x');
  let { repo, item } = await s.read('x');
  await marks.keep(repo, item, { on: true });
  assert.equal(marks.isKept(await marks.readKept(repo), item), true);
  assert.equal(marks.isKept(await marks.readKept(repo), { ...item, sha: '0' }), false);
  await marks.keep(repo, item, { on: false });
  assert.equal(marks.isKept(await marks.readKept(repo), item), false);
});

test('asks gh for exactly what was clicked, and opens tools in the folder', async t => {
  const s = await setup(t),
    f = await s.add("it's;$(x)"),
    bin = path.join(s.root, 'bin'),
    log = path.join(s.root, 'log'),
    old = process.env.PATH;
  await mkdir(bin);
  await writeFile(
    path.join(bin, 'gh'),
    `#!/bin/sh\nprintf '%s|' "$@" >> '${log}'\ncat >> '${log}'\necho >> '${log}'\n[ "$1" = api ] && echo '{"data":{}}' || echo https://github.com/team/app/pull/12\n`,
    { mode: 0o755 },
  );
  await writeFile(path.join(bin, 'code'), `#!/bin/sh\nprintf '%s' "$1" > '${log}.code'\n`, { mode: 0o755 });
  await s.at(f)('commit', '-q', '--allow-empty', '-m', 'c');
  const { repo, item, d } = await s.read("it's;$(x)");
  // run() took its environment when it was loaded, so the stand-in is reached through PATH in the current process only
  const real = act.createPr;
  assert.ok(real);
  t.after(() => {
    process.env.PATH = old;
  });
  process.env.PATH = `${bin}:${old}`;
  const { execFile } = await import('node:child_process');
  const from = file => JSON.stringify(new URL(file, import.meta.url).href);
  const script = `import * as act from ${from('./actions.mjs')}; import { findTools, openIn } from ${from('./tools.mjs')}; const [repo, item, sha] = JSON.parse(process.argv[1]); const open = { ...item, pr: { number: 3, state: 'OPEN' } };
    const out = [await act.createPr(repo, item, { sha, title: '--web', body: 'hi', base: 'main', draft: true })];
    await act.mergePr(repo, open, { head: sha, method: 'squash' }); await act.mergePr(repo, open, { head: sha, method: 'queue' }); await act.readyPr(repo, open); await act.reviewPr(repo, open, { kind: 'approve', body: '' }); await act.reviewPr(repo, open, { kind: 'request-changes', body: 'no' }); await act.reviewPr(repo, open, { kind: 'comment', body: 'c' }); await act.rerunChecks(repo, open, { runs: ['9'] }); await act.replyToThread(repo, open, { thread: 'PRRT_a-1', body: 'ok' }); await act.resolveThread(repo, open, { thread: 'PRRT_a-1', on: false });
    for (const bad of [() => act.mergePr(repo, open, { head: sha, method: 'admin' }), () => act.mergePr(repo, item, { head: sha, method: 'merge' }), () => act.rerunChecks(repo, open, { runs: ['--x'] }), () => act.reviewPr(repo, open, { kind: 'comment', body: ' ' }), () => act.replyToThread(repo, open, { thread: 'x', body: ' ' }), () => act.replyToThread(repo, item, { thread: 'x', body: 'b' }), () => act.resolveThread(repo, open, { thread: 'x") {', on: true })]) out.push(await bad().then(() => 'ran', () => 'refused'));
    const tools = await findTools(); await openIn(item, tools.find(t => t.id === 'code')); console.log(JSON.stringify(out));`;
  const out = await new Promise((ok, no) =>
    execFile(process.execPath, ['--input-type=module', '-e', script, JSON.stringify([repo, item, d.sha])], (e, a, b) =>
      e ? no(new Error(b)) : ok(a),
    ),
  );
  assert.deepEqual(JSON.parse(out), [12, 'refused', 'refused', 'refused', 'refused', 'refused', 'refused', 'refused']);
  assert.deepEqual(
    (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .filter(l => !l.startsWith('api|')),
    [
      `pr|create|--repo=team/app|--head=me:it's;$(x)|--base=main|--title=--web|--body-file=-|--draft|hi`,
      `pr|merge|3|--repo=team/app|--squash|--match-head-commit=${d.sha}|`,
      `pr|merge|3|--repo=team/app|--match-head-commit=${d.sha}|`,
      'pr|ready|3|--repo=team/app|',
      'pr|review|3|--repo=team/app|--approve|',
      'pr|review|3|--repo=team/app|--request-changes|--body-file=-|no',
      'pr|comment|3|--repo=team/app|--body-file=-|c',
      'run|rerun|9|--repo=team/app|--failed|',
    ],
  );
  const asked = (await readFile(log, 'utf8'))
    .split('\n')
    .filter(l => l.startsWith('api|'))
    .map(l => JSON.parse(l.slice(l.indexOf('{'))));
  assert.deepEqual(
    asked.map(q => [/ (\w+)\(input/.exec(q.query)[1], q.variables]),
    [
      ['addPullRequestReviewThreadReply', { thread: 'PRRT_a-1', body: 'ok' }],
      ['unresolveReviewThread', { thread: 'PRRT_a-1' }],
    ],
  );
  for (let i = 0; i < 50 && !(await exists(`${log}.code`)); i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(await readFile(`${log}.code`, 'utf8'), f);
});

test('main shows its history, and pulls from origin even when it follows a fork', async t => {
  const s = await setup(t),
    other = path.join(s.root, 'other');
  await s.g('push', '-q', '-u', 'mine', 'main');
  await run('git', ['clone', '-q', s.bare('origin'), other]);
  const o = s.at(other);
  for (const [k, v] of [
    ['user.name', 'o'],
    ['user.email', 'o@example.invalid'],
    ['commit.gpgsign', 'false'],
  ])
    await o('config', k, v);
  const news = async m => {
    await o('commit', '-q', '--allow-empty', '-m', m);
    await o('push', '-q', 'origin', 'HEAD:main');
    return o('rev-parse', 'HEAD');
  };
  const read = async limit => {
    const r = await s.read('main');
    r.item.longLived = true;
    return { ...r, d: await readDetail(r.repo, r.item, limit) };
  };
  const one = await news('one');
  await s.g('fetch', '-q', 'origin');
  let r = await read();
  assert.deepEqual(
    [r.d.commits.map(c => [c.subject, c.incoming]), r.d.total, r.d.published.behind, r.d.published.from, r.d.start],
    [
      [
        ['one', true],
        ['base', false],
      ],
      2,
      1,
      'origin/main',
      one,
    ],
  );
  assert.deepEqual([(await read(1)).d.commits.length, await readDiff(r.repo, r.item, one)], [1, []]); // a commit that is not pulled yet can be looked at
  await news('two');
  await s.put(s.dir, 'a', 'mine\n'); // not fetched yet, and an unrelated change in the folder stays
  assert.equal(await act.pull(r.repo, r.item, { sha: r.d.sha }), 2);
  assert.deepEqual([await s.g('log', '-1', '--format=%s', 'main'), await status(s.dir)], ['two', ' M a\n']);
  r = await read();
  assert.equal(await act.pull(r.repo, r.item, { sha: r.d.sha }), 0);
  await s.g('commit', '-qam', 'own');
  await news('three');
  r = await read();
  const before = await s.g('rev-parse', 'main');
  await assert.rejects(act.pull(r.repo, r.item, { sha: r.d.sha }), /has diverged/);
  assert.equal(await s.g('rev-parse', 'main'), before);
  await rm(s.bare('origin'), { recursive: true });
  await s.g('reset', '-q', '--hard', 'origin/main');
  r = await read();
  await assert.rejects(act.pull(r.repo, r.item, { sha: r.d.sha }), /does not appear to be a git repository|not exist/);
});
test('checks out a branch that only exists on a remote', async t => {
  const s = await setup(t);
  await s.g('branch', 'their/work');
  await s.g('push', '-q', 'mine', 'their/work');
  await s.g('branch', '-D', 'their/work');
  await s.g('fetch', '-q', 'mine');
  await s.g('remote', 'set-head', 'origin', 'main');
  const { repo } = await s.read('main'),
    all = (await remoteBranches(repo)).map(r => `${r.remote} ${r.branch}`).sort();
  assert.deepEqual(all, ['mine their/work', 'origin main']);
  const folder = path.join(s.root, 'trees', 'their');
  assert.deepEqual(await act.checkout(repo, { remote: 'mine', branch: 'their/work', folder }), { old: false });
  assert.deepEqual(
    [await s.at(folder)('branch', '--show-current'), await s.g('rev-parse', '--abbrev-ref', 'their/work@{upstream}')],
    ['their/work', 'mine/their/work'],
  );
  await assert.rejects(act.checkout(repo, { remote: 'mine', branch: 'their/work', folder: folder + '2' }), /exists/);
  await assert.rejects(
    act.checkout(repo, { remote: 'mine', branch: '--force', folder: folder + '2' }),
    /no longer exists/,
  );
  assert.equal(await exists(folder + '2'), false);
});
test('amends the last commit, and takes that back', async t => {
  const s = await setup(t),
    f = await s.add('x'),
    g = s.at(f);
  await s.put(f, 'a', 'one\n');
  const go = async (paths, more) => {
    const { repo, item, d } = await s.read('x');
    return act.commit(repo, item, { paths, message: 'm', state: d.state, sha: d.sha, amend: true, ...more });
  };
  await assert.rejects(go(['a']), /no commit of its own/);
  await g('commit', '-qam', 'first');
  const first = await g('rev-parse', 'HEAD');
  await s.put(f, 'a', 'two\n');
  await s.put(f, 'new', 'n');
  await s.put(f, 'b', 'left');
  await go(['a', 'new'], { message: 'better' });
  assert.deepEqual(
    [await g('log', '-2', '--format=%s'), await g('show', '--format=', '--name-only'), await status(f)],
    ['better\nbase', 'a\nnew', ' M b\n'],
  );
  const now = await s.read('x'),
    before = first;
  await assert.rejects(act.undoAmend(now.repo, now.item, { sha: now.d.sha, before: 'f'.repeat(40) }), /has moved/);
  await act.undoAmend(now.repo, now.item, { sha: now.d.sha, before });
  assert.equal(await g('rev-parse', 'HEAD'), first);
  assert.deepEqual(
    (await status(f))
      .split('\n')
      .filter(Boolean)
      .map(l => l.slice(3)),
    ['a', 'b', 'new'],
  );
  assert.equal(await readFile(path.join(f, 'a'), 'utf8'), 'two\n');
  await assert.rejects(act.undoAmend(now.repo, now.item, { sha: first, before }), /has moved/);
  const other = await s.read('x', { number: 1, state: 'MERGED', head: first, headName: 'x', owner: 'me' });
  await assert.rejects(
    act.commit(other.repo, other.item, {
      paths: ['a'],
      message: 'm',
      state: other.d.state,
      sha: other.d.sha,
      amend: true,
    }),
    /merged/,
  );
});
test('names conflicting files without writing to the repository, and gives more lines of a file', async t => {
  const s = await setup(t),
    f = await s.add('x'),
    g = s.at(f);
  await s.put(f, 'a', 'mine\n');
  await s.put(f, 'b', 'mine\n');
  await g('commit', '-qam', 'mine');
  const head = await g('rev-parse', 'HEAD');
  await s.put(s.dir, 'a', 'theirs\n');
  await s.g('commit', '-qam', 'theirs');
  await s.g('push', '-q', 'origin', 'main');
  await s.g('fetch', '-q', 'origin');
  const { repo, item } = await s.read('x'),
    objects = await s.g('count-objects');
  assert.deepEqual(await conflictFiles(repo, 'main', head), ['a']);
  assert.equal(await s.g('count-objects'), objects);
  assert.deepEqual(await conflictFiles(repo, 'main', await s.g('rev-parse', 'main')), []);
  assert.equal(await conflictFiles(repo, 'nope', head), null);
  assert.deepEqual(await readLines(repo, item, 'branch', 'a'), ['mine']);
  assert.deepEqual(await readLines(repo, item, `${head}`, 'c'), ['c']);
  await s.put(f, 'c', 'x\ny\n');
  assert.deepEqual(await readLines(repo, item, 'uncommitted', 'c'), ['x', 'y']);
  await assert.rejects(readLines(repo, item, 'uncommitted', '../../repo/a'), /no longer/);
  await assert.rejects(readLines(repo, item, '--all', 'c'), /Unknown/);
});
test('remembers viewed files', async t => {
  const s = await setup(t),
    { repo } = await s.read('main'),
    ids = ['a', 'b', 'c'].map(c => c.repeat(40));
  await Promise.all(ids.map(id => marks.setViewed(repo, id, true)));
  await marks.setViewed(repo, ids[1], false);
  assert.deepEqual(Object.keys(await marks.readViewed(repo)), [ids[0], ids[2]]);
  await assert.rejects(marks.setViewed(repo, '__proto__', true), /Unexpected/);
});
