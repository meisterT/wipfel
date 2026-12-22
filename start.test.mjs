import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { chmod, mkdtemp, mkdir, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { run } from './git.mjs';

async function setup(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'wipfel-'))),
    bin = path.join(root, 'bin'),
    log = path.join(root, 'opened'),
    all = [];
  t.after(async () => {
    for (const c of all)
      if (c.exitCode === null && c.signalCode === null) {
        c.kill();
        await once(c, 'exit');
      }
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(bin);
  await writeFile(log, '');
  await writeFile(path.join(bin, 'xdg-open'), `#!/bin/sh\necho "$1" >> '${log}'\n`);
  await chmod(path.join(bin, 'xdg-open'), 0o755);
  // Never the real browser of whoever runs the tests
  await writeFile(path.join(bin, 'xdg-settings'), '#!/bin/sh\necho "${DEFAULT_BROWSER:-firefox}.desktop"\n');
  await chmod(path.join(bin, 'xdg-settings'), 0o755);
  await writeFile(path.join(bin, 'google-chrome'), `#!/bin/sh\necho "window $1" >> '${log}'\n`);
  await chmod(path.join(bin, 'google-chrome'), 0o755);
  await writeFile(path.join(bin, 'gh'), '#!/bin/sh\nexit 1\n');
  await chmod(path.join(bin, 'gh'), 0o755);
  await symlink(new URL('./server.mjs', import.meta.url).pathname, path.join(bin, 'wipfel'));
  const repo = async name => {
    const dir = path.join(root, name);
    await run('git', ['init', '-q', '-b', 'main', dir]);
    await run(
      'git',
      [
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.invalid',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        'x',
      ],
      { cwd: dir },
    );
    return dir;
  };
  // Starts it like a user would, and resolves once it printed a URL or stopped.
  const start = async (cwd, args = [], env = {}) => {
    const { PORT, BROWSER, ...rest } = process.env,
      child = spawn('wipfel', args, {
        cwd,
        env: {
          ...rest,
          PATH: `${bin}:${process.env.PATH}`,
          XDG_CACHE_HOME: path.join(root, 'cache'),
          XDG_DATA_HOME: path.join(root, 'data'),
          XDG_CONFIG_HOME: path.join(root, 'config'),
          ...env,
        },
      });
    all.push(child);
    let out = '';
    const done = once(child, 'close').then(([code]) => code);
    child.stderr.on('data', d => {
      out += d;
    });
    const url = await Promise.race([
      new Promise(ok =>
        child.stdout.on('data', d => {
          out += d;
          const m = /http:\/\/localhost:\d+/.exec(out);
          if (m) ok(m[0]);
        }),
      ),
      done.then(() => null),
    ]);
    return { child, url, done, text: () => out };
  };
  const opened = async n => {
    for (let i = 0; i < 60; i++) {
      const l = (await readFile(log, 'utf8')).split('\n').filter(Boolean);
      if (l.length >= n) return l;
      await new Promise(r => setTimeout(r, 25));
    }
    return (await readFile(log, 'utf8')).split('\n').filter(Boolean);
  };
  return { root, repo, start, opened };
}

test('starts in a worktree, opens the browser, and is reused for the same repo only', async t => {
  const s = await setup(t),
    one = await s.repo('one'),
    two = await s.repo('two'),
    tree = path.join(s.root, 'tree');
  await run('git', ['worktree', 'add', '-q', '-b', 'side', tree], { cwd: one });
  await mkdir(path.join(tree, 'deep'));
  const a = await s.start(path.join(tree, 'deep'));
  assert.deepEqual(await s.opened(1), [a.url]);
  assert.equal(await readlink(`/proc/${a.child.pid}/cwd`), one); // not in the worktree, which may be deleted
  assert.equal((await (await fetch(`${a.url}/api/branches`)).json()).name, 'one');
  const css = await (await fetch(`${a.url}/style.css`)).text(),
    fonts = new Set([...css.matchAll(/url\("(\/fonts\/[^"]+)"\)/g)].map(m => m[1]));
  assert.equal(fonts.size, 3);
  for (const f of fonts) {
    const r = await fetch(a.url + f);
    assert.equal(r.status, 200, f);
    assert.equal(r.headers.get('content-type'), 'font/woff2');
    assert.equal(Buffer.from(await r.arrayBuffer()).toString('latin1', 0, 4), 'wOF2');
  }
  const again = await s.start(one);
  assert.equal(await again.done, 0);
  assert.match(again.text(), /Already running/);
  assert.deepEqual(await s.opened(2), [a.url, a.url]);
  const b = await s.start(s.root, ['--no-open', two]);
  assert.notEqual(b.url, a.url);
  assert.equal((await (await fetch(`${b.url}/api/branches`)).json()).name, 'two');
  assert.equal((await fetch(b.url, { method: 'POST' })).status, 403);
  assert.equal((await s.opened(3)).length, 2);
  a.child.kill();
  await a.done;
  const c = await s.start(one, ['--no-open']);
  assert.doesNotMatch(c.text(), /Already/);
  assert.equal((await fetch(c.url)).status, 200);
});
test('opens a window of its own if the default browser can', async t => {
  const s = await setup(t),
    one = await s.repo('one'),
    a = await s.start(one, ['--no-open']),
    window = `window --app=${a.url}/wipfel`,
    seen = [];
  const apps = path.join(s.root, 'data/applications'),
    entries = () =>
      readdir(apps).then(
        l => l.sort(),
        () => [],
      ),
    chrome = path.join(s.root, 'config/google-chrome');
  await mkdir(chrome, { recursive: true });
  await writeFile(
    path.join(chrome, 'Local State'),
    JSON.stringify({ profile: { info_cache: { Default: {}, 'Profile 2': {} } } }),
  );
  await (
    await s.start(one, [], { DEFAULT_BROWSER: 'firefox' })
  ).done;
  assert.deepEqual(await entries(), []);
  await s.opened(1);
  seen.push(a.url);
  assert.equal((await fetch(`${a.url}/wipfel`)).status, 200);
  for (const [args, env, wanted] of [
    [[], { DEFAULT_BROWSER: 'google-chrome' }, window],
    [['--tab'], { DEFAULT_BROWSER: 'google-chrome' }, a.url],
    [[], { DEFAULT_BROWSER: 'google-chrome', BROWSER: 'lynx' }, a.url],
    [[], { DEFAULT_BROWSER: 'com.google.Chrome' }, window],
    [[], { DEFAULT_BROWSER: 'vivaldi-not-installed' }, a.url],
    [[], { DEFAULT_BROWSER: 'firefox' }, a.url],
  ]) {
    const again = await s.start(one, args, env);
    assert.equal(await again.done, 0);
    seen.push(wanted);
    assert.deepEqual(await s.opened(seen.length), seen);
  }
  assert.deepEqual(await entries(), [
    'chrome-localhost__wipfel-Default.desktop',
    'chrome-localhost__wipfel-Profile_2.desktop',
    'vivaldi-localhost__wipfel-Default.desktop',
  ]);
  const entry = await readFile(path.join(apps, 'chrome-localhost__wipfel-Default.desktop'), 'utf8');
  assert.match(entry, /^Name=wipfel$/m);
  await readFile(/^Icon=(.+)$/m.exec(entry)[1]);
});
// A page, as far as wipfel can tell
const page = async (url, window) => {
  const p = new WebSocket(`${url.replace('http', 'ws')}/api/page${window ? '?window' : ''}`);
  await once(p, 'open');
  return p;
};
const running = async (child, ms) => {
  await new Promise(r => setTimeout(r, ms));
  return child.exitCode === null;
};
test('stops when its last window is closed', { concurrency: true }, async t => {
  const s = await setup(t),
    chrome = { DEFAULT_BROWSER: 'google-chrome' },
    begin = async (name, args = []) => s.start(await s.repo(name), args, chrome);
  await Promise.all([
    t.test('but not on a reload, or while another page is open', async () => {
      const a = await begin('a'),
        one = await page(a.url, true);
      one.close();
      await new Promise(r => setTimeout(r, 500));
      const again = await page(a.url, true),
        tab = await page(a.url, false);
      assert.equal(await running(a.child, 2500), true);
      tab.close();
      again.close();
      await new Promise(r => setTimeout(r, 300));
      assert.equal(await a.done, 0);
      assert.match(a.text(), /Close the window[^]*Window closed/);
    }),
    t.test('but not for a tab, or when it did not open a window', async () => {
      const b = await begin('b'),
        c = await begin('c', ['--no-open']);
      (await page(b.url, false)).close();
      (await page(c.url, true)).close();
      assert.deepEqual(await Promise.all([running(b.child, 3000), running(c.child, 3000)]), [true, true]);
      assert.match(c.text(), /Ctrl\+C to stop/);
    }),
    t.test('and finishes a commit first', async () => {
      const dir = await s.repo('d'),
        g = (...a) => run('git', a, { cwd: dir }),
        hooks = path.join(s.root, 'hooks');
      await mkdir(hooks);
      await writeFile(path.join(hooks, 'pre-commit'), '#!/bin/sh\nsleep 4\n');
      await chmod(path.join(hooks, 'pre-commit'), 0o755);
      for (const [k, v] of [
        ['user.name', 't'],
        ['user.email', 't@example.invalid'],
        ['commit.gpgsign', 'false'],
        ['core.hooksPath', hooks],
      ])
        await g('config', k, v);
      await g('switch', '-qc', 'topic');
      await writeFile(path.join(dir, 'x'), 'x');
      const d = await s.start(dir, [], chrome),
        p = await page(d.url, true),
        { token } = await (await fetch(`${d.url}/api/branches`)).json(),
        at = await (await fetch(`${d.url}/api/detail?name=topic`)).json(),
        gone = new AbortController();
      const sent = fetch(`${d.url}/api/do`, {
        method: 'POST',
        signal: gone.signal,
        headers: { origin: d.url, 'x-wipfel-token': token },
        body: JSON.stringify({
          action: 'commit',
          name: 'topic',
          paths: ['x'],
          message: 'slow',
          state: at.state,
          sha: at.sha,
          branch: null,
        }),
      }).catch(() => {});
      await new Promise(r => setTimeout(r, 500));
      gone.abort();
      p.close();
      await sent;
      assert.equal(await d.done, 0);
      assert.equal((await g('log', '-1', '--format=%s')).trim(), 'slow');
      assert.equal(await g('status', '--porcelain'), '');
    }),
    t.test('and waits for the browser when it is started again', async () => {
      const dir = await s.repo('e'),
        e = await s.start(dir, [], chrome);
      (await page(e.url, true)).close();
      await new Promise(r => setTimeout(r, 1000));
      const again = await s.start(dir, [], chrome);
      assert.equal(await again.done, 0);
      assert.match(again.text(), /Already running/);
      assert.equal(await running(e.child, 3500), true);
      const p = await page(e.url, true);
      p.close();
      assert.equal(await e.done, 0);
    }),
    t.test('and other websites cannot take part', async () => {
      const f = await begin('f'),
        { port } = new URL(f.url),
        ask = headers =>
          new Promise(ok => {
            const r = http.request({
              port,
              host: '127.0.0.1',
              path: '/api/page?window',
              headers: {
                host: `localhost:${port}`,
                connection: 'Upgrade',
                upgrade: 'websocket',
                'sec-websocket-key': 'x',
                ...headers,
              },
            });
            r.on('upgrade', (_, c) => {
              c.destroy();
              ok(true);
            });
            r.on('error', () => ok(false));
            r.end();
          });
      assert.deepEqual(
        [
          await ask({ origin: 'https://example.com' }),
          await ask({ host: `example.com:${port}` }),
          await ask({ origin: f.url }),
        ],
        [false, false, true],
      );
    }),
  ]);
});
test('says what is wrong', async t => {
  const s = await setup(t),
    one = await s.repo('one'),
    busy = http.createServer().listen(0, '127.0.0.1');
  await once(busy, 'listening');
  t.after(() => busy.close());
  for (const [cwd, args, env, code, why] of [
    [s.root, [], {}, 1, /Not a git repo/],
    [one, ['--nope'], {}, 1, /Unknown option --nope/],
    [one, ['a', 'b'], {}, 1, /Too many/],
    [one, ['--help'], {}, 0, /Usage/],
    [one, [], { PORT: 'x' }, 1, /Invalid PORT/],
    [one, [], { PORT: String(busy.address().port) }, 1, /is in use/],
  ]) {
    const r = await s.start(cwd, args, env);
    assert.equal(await r.done, code);
    assert.match(r.text(), why);
  }
  assert.deepEqual(await s.opened(0), []);
});
test('works without a remote or GitHub', async t => {
  const s = await setup(t),
    dir = await s.repo('plain'),
    g = (...a) =>
      run('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], {
        cwd: dir,
      });
  await g('branch', '-m', 'trunk');
  await g('branch', 'empty');
  await g('switch', '-q', '-c', 'topic');
  await g('commit', '-q', '--allow-empty', '-m', 'own');
  await g('switch', '-q', 'trunk');
  const a = await s.start(dir, ['--no-open']),
    get = async p => (await fetch(a.url + p)).json(),
    w = await get('/api/branches');
  assert.deepEqual(
    [w.error, w.githubError, w.bases, w.longLived.map(k => k.name)],
    [undefined, null, ['trunk'], ['trunk']],
  );
  assert.deepEqual(w.items.map(i => [i.name, i.group, i.unpushed]).sort(), [
    ['empty', 'done', 0],
    ['topic', 'progress', 1],
  ]);
  const d = await get('/api/detail?name=topic');
  assert.deepEqual([d.base, d.commits.map(c => c.subject), d.push.remote], ['trunk', ['own'], undefined]);
  const made = await fetch(`${a.url}/api/do`, {
    method: 'POST',
    headers: { origin: a.url, 'x-wipfel-token': w.token },
    body: JSON.stringify({ action: 'create-branch', branch: 'next', base: 'trunk', folder: path.join(s.root, 'next') }),
  });
  assert.deepEqual(
    [made.status, await made.json()],
    [200, { name: 'next', folder: path.join(s.root, 'next'), old: false }],
  );
  const none = path.join(s.root, 'none');
  await run('git', ['init', '-q', none]);
  const b = await s.start(none, ['--no-open']);
  assert.match((await (await fetch(`${b.url}/api/branches`)).json()).error, /No main branch or commits/);
});
