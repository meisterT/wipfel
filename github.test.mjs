import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = await mkdtemp(path.join(tmpdir(), 'wipfel-'));
process.env.PATH = `${dir}:${process.env.PATH}`; // before git.mjs copies it
const { graphql } = await import('./github.mjs'),
  { run } = await import('./git.mjs'),
  { readDiff } = await import('./diff.mjs');
test.after(() => rm(dir, { recursive: true, force: true }));
const says = async (answer, code) => {
  await writeFile(
    path.join(dir, 'gh'),
    `#!/bin/sh\ncat <<'END'\n${typeof answer === 'string' ? answer : JSON.stringify(answer)}\nEND\nexit ${code}\n`,
  );
  await chmod(path.join(dir, 'gh'), 0o755);
};

test('takes part of an answer only when nothing went wrong', async () => {
  const data = { repository: { n1: null } },
    missing = [],
    ask = () => graphql(dir, '', {}, m => missing.push(m));
  await says({ data }, 0);
  assert.deepEqual(await ask(), data);
  await says({ data, errors: [{ type: 'NOT_FOUND', message: 'no such number' }] }, 1);
  assert.deepEqual([await ask(), missing], [data, []]);
  await says({ data, errors: [{ type: 'FORBIDDEN', message: 'not allowed' }] }, 1);
  assert.deepEqual([await ask(), missing], [data, ['not allowed']]);
  await says(
    { data, errors: [{ type: 'NOT_FOUND', message: 'no such number' }, { message: 'Something went wrong' }] },
    1,
  );
  await assert.rejects(ask(), /Something went wrong/);
  await says({ data: { repository: null }, errors: [{ type: 'NOT_FOUND', message: 'no such repo' }] }, 1);
  await assert.rejects(ask(), /no such repo/);
  await says('<html>', 1);
  await assert.rejects(ask(), /gh api/);
});

test('a diff that fails while new files are read is an error, not a crash', async () => {
  const cwd = path.join(dir, 'empty');
  await run('git', ['init', '-q', cwd]);
  await writeFile(path.join(cwd, 'new'), 'x'); // without a commit there is no HEAD to compare with
  await assert.rejects(readDiff({ dir: cwd }, { worktree: { path: cwd } }, 'uncommitted'), /HEAD/);
  await new Promise(r => setTimeout(r, 50));
});
