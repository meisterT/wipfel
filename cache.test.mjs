import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { githubCache, cacheFile, MAX_AGE } from './cache.mjs';

// A stand-in for GitHub that answers only when told to.
async function setup(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'wipfel-')),
    old = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = root;
  t.after(async () => {
    if (old === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = old;
    await rm(root, { recursive: true, force: true });
  });
  const s = { repo: { common: '/some/repo/.git' }, time: 1e12, asked: [] };
  s.open = () =>
    githubCache({
      now: () => s.time,
      read: () =>
        new Promise((ok, no) =>
          s.asked.push({
            ok: (state = 'OPEN') =>
              ok({
                slug: 'a/b',
                me: 'me',
                remote: 'origin',
                requested: [{ number: 9 }],
                byItem: new Map([['x', { number: 1, state }]]),
              }),
            no: m => no(new Error(m)),
          }),
        ),
    });
  s.until = async n => {
    for (let i = 0; i < 200 && s.asked.length < n; i++) await new Promise(r => setTimeout(r, 5));
    assert.equal(s.asked.length, n);
  };
  s.first = async () => {
    const c = s.open(),
      got = c.get(s.repo, 'shown');
    await s.until(1);
    s.asked[0].ok();
    await got;
    await c.saved();
    return c;
  };
  return s;
}
const state = r => r.data?.byItem.get('x').state;

test('shows saved data at once after a restart, then the newer data', async t => {
  const s = await setup(t);
  await s.first();
  assert.equal((await stat(cacheFile(s.repo.common))).mode & 0o777, 0o600);
  s.time += MAX_AGE + 1;
  const c = s.open(),
    a = await c.get(s.repo, 'shown'); // answers although GitHub has not
  assert.deepEqual([state(a), a.updating, a.recent, a.data.requested.length], ['OPEN', true, false, 1]);
  const later = c.settled(s.repo);
  await s.until(2);
  s.asked[1].ok('MERGED');
  const b = await later;
  assert.deepEqual([state(b), b.updating, b.recent, b.at], ['MERGED', false, true, s.time]);
  await c.get(s.repo, 'shown');
  await s.until(2);
});
test('recent waits, shares one question, and fresh always asks again', async t => {
  const s = await setup(t),
    c = await s.first();
  assert.equal(state(await c.get(s.repo, 'recent')), 'OPEN');
  await s.until(1);
  s.time += MAX_AGE + 1;
  const both = Promise.all([c.get(s.repo, 'recent'), c.get(s.repo, 'recent')]);
  await s.until(2);
  s.asked[1].ok('CLOSED');
  assert.deepEqual((await both).map(state), ['CLOSED', 'CLOSED']);
  const f = c.get(s.repo, 'fresh');
  await s.until(3);
  s.asked[2].ok('MERGED');
  assert.equal(state(await f), 'MERGED');
});
test('keeps old data and says so when GitHub fails', async t => {
  const s = await setup(t);
  let c = await s.first();
  s.time += MAX_AGE + 1;
  const got = c.get(s.repo, 'recent');
  await s.until(2);
  s.asked[1].no('offline');
  const r = await got;
  assert.deepEqual([state(r), r.recent, r.error, r.at], ['OPEN', false, 'offline', 1e12]);
  const again = c.get(s.repo, 'recent');
  await s.until(3);
  s.asked[2].ok();
  assert.equal((await again).error, null);
});
test('a failed refresh is reported, also when the data is still recent', async t => {
  const s = await setup(t),
    c = await s.first();
  s.time += 1000;
  const got = c.get(s.repo, 'fresh');
  await s.until(2);
  s.asked[1].no('offline');
  const r = await got;
  assert.deepEqual([state(r), r.recent, r.error], ['OPEN', true, 'offline']);
});
test('an answer from before a change does not undo it', async t => {
  const s = await setup(t),
    c = await s.first();
  s.time += MAX_AGE + 1;
  await c.get(s.repo, 'shown');
  await s.until(2);
  s.time += 5;
  c.change(d => d.byItem.set('x', { number: 1, state: 'MERGED' }));
  const later = c.settled(s.repo);
  s.asked[1].ok('OPEN');
  assert.equal(state(await later), 'MERGED');
  await c.saved();
  assert.match(await readFile(cacheFile(s.repo.common), 'utf8'), /MERGED/);
  s.time += 5;
  const f = c.get(s.repo, 'fresh');
  await s.until(3);
  s.asked[2].ok('CLOSED');
  assert.equal(state(await f), 'CLOSED'); // asked afterwards, so GitHub knows best
});
test('ignores a damaged, foreign or future file', async t => {
  const s = await setup(t);
  await s.first();
  const file = cacheFile(s.repo.common),
    good = await readFile(file, 'utf8');
  let n = 1;
  for (const bad of [
    '',
    '{',
    'null',
    '{"format":1,"at":5}',
    good.replace('"format":1', '"format":0'),
    good.replace(/"at":\d+/, '"at":9e15'),
  ]) {
    await writeFile(file, bad);
    const c = s.open(),
      got = c.get(s.repo, 'shown');
    await s.until(++n);
    s.asked[n - 1].ok('CLOSED');
    assert.equal(state(await got), 'CLOSED');
    await c.saved();
  }
  assert.notEqual(cacheFile('/a'), cacheFile('/b'));
});
