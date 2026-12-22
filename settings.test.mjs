// Repositories and git settings that are set up differently from the usual.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { nameDetached, readRepo, run } from './git.mjs';
import { readDetail, pushTarget } from './detail.mjs';
import { readDiff } from './diff.mjs';
import { ignoredFiles } from './cleanup.mjs';
import * as act from './actions.mjs';

const exists = p =>
  stat(p).then(
    () => true,
    () => false,
  );

async function setup(t, main = 'main') {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'wipfel-'))),
    dir = path.join(root, 'repo'),
    origin = path.join(root, 'origin.git');
  t.after(() => rm(root, { recursive: true, force: true }));
  const at =
      cwd =>
      (...a) =>
        run('git', a, { cwd }).then(s => s.trim()),
    g = at(dir);
  await run('git', ['init', '-q', '--bare', '-b', main, origin]);
  await run('git', ['init', '-q', '-b', main, dir]);
  for (const [k, v] of [
    ['user.name', 't'],
    ['user.email', 't@example.invalid'],
    ['commit.gpgsign', 'false'],
    ['core.hooksPath', path.join(root, 'hooks')],
  ])
    await g('config', k, v);
  const commit = async (cwd, file, text = file) => {
    await writeFile(path.join(cwd, file), text);
    await at(cwd)('add', '-A');
    await at(cwd)('commit', '-qm', `add ${file}`);
    return at(cwd)('rev-parse', 'HEAD');
  };
  await commit(dir, 'base');
  await g('remote', 'add', 'origin', origin);
  await g('push', '-q', 'origin', main);
  await g('remote', 'set-head', 'origin', main);
  const read = async name => {
    const repo = Object.assign(await readRepo(dir), { me: null, slug: null, remote: 'origin' });
    return { repo, item: repo.items.find(i => i.name === name) };
  };
  return { root, dir, g, at, commit, read, tip: b => at(origin)('log', '-1', '--format=%s', b).catch(() => null) };
}

test('a default branch with another name is not pushed to either', async t => {
  const s = await setup(t, 'trunk');
  await s.g('switch', '-qc', 'topic', '--track', 'origin/trunk');
  const sha = await s.commit(s.dir, 'x'),
    { repo, item } = await s.read('topic'),
    to = await pushTarget(repo, item);
  assert.deepEqual([to.remote, to.branch, to.track], ['origin', 'topic', true]);
  await act.push(repo, item, { sha, remote: 'origin', target: 'topic', replace: null });
  assert.deepEqual([await s.tip('trunk'), await s.tip('topic')], ['add base', 'add x']);
  await s.g('switch', '-q', 'trunk');
  const own = await s.commit(s.dir, 'y'),
    main = await s.read('trunk');
  await assert.rejects(
    act.push(main.repo, main.item, { sha: own, remote: 'origin', target: 'trunk', replace: null }),
    /Won't push directly to trunk/,
  );
});
test('a branch that follows a local branch is pushed to the remote', async t => {
  const s = await setup(t);
  await s.g('switch', '-qc', 'first');
  const first = await s.commit(s.dir, '1');
  await s.g('switch', '-qc', 'second', '--track', 'first');
  const sha = await s.commit(s.dir, '2'),
    { repo, item } = await s.read('second');
  await act.push(repo, item, { sha, remote: 'origin', target: 'second', replace: null });
  assert.deepEqual([await s.g('rev-parse', 'refs/heads/first'), await s.tip('second')], [first, 'add 2']);
});
test('worktrees without a branch keep apart from each other and from branches', async t => {
  assert.deepEqual(nameDetached(['/a/x/app', '/a/y/app', '/b/y/app', '/c/other', '/c/fix'], new Set(['fix'])), [
    'x/app',
    'a/y/app',
    'b/y/app',
    'other',
    'c/fix',
  ]);
  const s = await setup(t);
  await s.g('switch', '-qc', 'topic');
  const a = await s.commit(s.dir, 'a'),
    b = await s.commit(s.dir, 'b');
  for (const [folder, sha] of [
    ['x/app', a],
    ['y/app', b],
    ['z/main', b],
  ])
    await s.g('worktree', 'add', '-q', '--detach', path.join(s.root, folder), sha);
  const { repo } = await s.read('');
  assert.deepEqual(
    repo.items.map(i => [i.name, i.branch, i.sha === a]),
    [
      ['main', 'main', false],
      ['topic', 'topic', false],
      ['x/app', null, true],
      ['y/app', null, false],
      ['z/main', null, false],
    ],
  );
});
test('a branch stays with its worktree during a rebase, and is left alone', async t => {
  const s = await setup(t),
    folder = path.join(s.root, 'tree');
  await s.g('switch', '-qc', 'topic');
  await s.commit(s.dir, 'base', 'mine');
  await s.g('switch', '-q', 'main');
  await s.commit(s.dir, 'base', 'theirs');
  await s.g('worktree', 'add', '-q', folder, 'topic');
  await assert.rejects(s.at(folder)('rebase', 'main'));
  const { repo, item } = await s.read('topic');
  assert.deepEqual(
    [repo.items.length, item.worktree?.path, (await readDetail(repo, item)).unfinished],
    [2, folder, true],
  );
  await assert.rejects(act.reword(repo, item, { sha: item.sha, commit: item.sha, message: 'x' }), /in progress/);
  await writeFile(path.join(folder, 'base'), 'both');
  await s.at(folder)('add', '-A');
  await run('git', ['rebase', '--continue'], { cwd: folder, env: { GIT_EDITOR: 'true' } });
  assert.equal(await s.at(folder)('branch', '--show-current'), 'topic');
  await s.at(folder)('bisect', 'start');
  await s.at(folder)('checkout', '-q', '--detach', 'main');
  assert.equal((await s.read('topic')).item.worktree?.path, folder);
});
test('git settings do not change what is read or deleted', async t => {
  const s = await setup(t),
    folder = path.join(s.root, 'tree');
  await s.commit(s.dir, '.gitignore', 'secret\n');
  const long = n => Array.from({ length: 40 }, (_, i) => (i === n ? 'changed' : `line ${i}`)).join('\n');
  await s.commit(s.dir, 'long', long());
  await s.g('push', '-q', 'origin', 'main');
  await s.g('worktree', 'add', '-q', '-b', 'topic', folder);
  await s.commit(folder, 'long', long(20));
  // git prints a line about the signature before each commit, also when the commit isn't signed properly
  const signed = (await run('git', ['cat-file', 'commit', 'topic'], { cwd: s.dir })).replace(
      '\n\n',
      '\ngpgsig -----BEGIN SSH SIGNATURE-----\n AAAA\n -----END SSH SIGNATURE-----\n\n',
    ),
    sha = (await run('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: s.dir, input: signed })).trim();
  await s.at(folder)('reset', '-q', '--hard', sha);
  await s.g('worktree', 'add', '-q', '--detach', path.join(s.root, 'loose'), sha);
  await writeFile(path.join(folder, 'secret'), 's');
  const all = async () => {
    const { repo, item } = await s.read('topic'),
      { item: loose } = await s.read('loose'),
      d = await readDetail(repo, item);
    return JSON.stringify([
      d.commits,
      d.message,
      loose.subject,
      loose.commit,
      await readDiff(repo, item, 'branch'),
      await ignoredFiles(folder),
    ]);
  };
  const before = await all();
  for (const [k, v] of [
    ['log.showSignature', 'true'],
    ['status.showUntrackedFiles', 'no'],
    ['diff.context', '9'],
    ['diff.interHunkContext', '50'],
    ['diff.noprefix', 'true'],
    ['diff.mnemonicPrefix', 'true'],
    ['diff.submodule', 'log'],
  ]) {
    await s.g('config', k, v);
    assert.equal(await all(), before, k);
  }
  assert.match(before, /"secret"/);
  await writeFile(path.join(folder, 'notes'), 'precious');
  const { repo, item } = await s.read('topic');
  await assert.rejects(act.removeWorktree(repo, item, { ignored: ['secret'] }), /untracked/);
  assert.equal(await exists(path.join(folder, 'notes')), true);
});
test('release branches can be checked out from origin', async t => {
  const s = await setup(t);
  await s.g('push', '-q', 'origin', 'main:8.2');
  await s.g('fetch', '-q');
  const { repo } = await s.read('');
  await act.checkout(repo, { remote: 'origin', branch: '8.2', folder: path.join(s.root, '82') });
  assert.equal(await s.g('rev-parse', '--abbrev-ref', '8.2@{upstream}'), 'origin/8.2');
  await assert.rejects(
    act.createBranch(repo, { branch: '8.3', base: 'main', folder: path.join(s.root, '83') }),
    /release branch name/,
  );
});
test('a character split between two parts of a request arrives whole', async t => {
  const s = await setup(t);
  await s.g('switch', '-qc', 'topic');
  const sha = await s.commit(s.dir, 'x'),
    { PORT, ...env } = process.env,
    app = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname, '--no-open', s.dir], {
      env: { ...env, XDG_CACHE_HOME: path.join(s.root, 'cache') },
    });
  t.after(async () => {
    app.kill();
    await once(app, 'exit');
  });
  let out = '';
  const port = await new Promise(ok =>
    app.stdout.on('data', d => {
      out += d;
      const m = /localhost:(\d+)/.exec(out);
      if (m) ok(Number(m[1]));
    }),
  );
  const { token } = await (await fetch(`http://localhost:${port}/api/branches`)).json(),
    body = Buffer.from(JSON.stringify({ action: 'reword', name: 'topic', sha, commit: sha, message: 'Grün' })),
    cut = body.indexOf(0xc3) + 1;
  const c = net.connect(port, '127.0.0.1');
  c.setNoDelay(true);
  c.resume();
  const wait = ms => new Promise(r => setTimeout(r, ms));
  c.write(
    `POST /api/do HTTP/1.1\r\nHost: localhost:${port}\r\nOrigin: http://localhost:${port}\r\nx-wipfel-token: ${token}\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`,
  );
  await wait(50);
  c.write(body.subarray(0, cut));
  await wait(100);
  c.write(body.subarray(cut));
  await once(c, 'close');
  assert.equal(await s.g('log', '-1', '--format=%s', 'refs/heads/topic'), 'Grün');
});
