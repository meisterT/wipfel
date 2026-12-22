// Reads and parses diffs. Nothing here writes.
import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { closestBase, currentSha, readPublished } from './detail.mjs';
import { changedFiles, mapConcurrently, run } from './git.mjs';

const DIFF_ARGS = [
  '-c',
  'core.quotePath=false',
  'diff',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--find-renames',
  '--unified=3',
  '--inter-hunk-context=0',
  '--submodule=short',
  '--src-prefix=a/',
  '--dst-prefix=b/',
];
const MAX_FILE_LINES = 3000;
const MAX_UNTRACKED = 100;

export async function readDiff(repo, item, scope) {
  const git = (...args) => run('git', args, { cwd: repo.dir });
  if (scope === 'pr')
    return parseDiff(
      await run('gh', ['pr', 'diff', String(item.pr.number), '--repo', repo.slug, '--color', 'never'], {
        cwd: repo.dir,
      }),
    );
  if (scope === 'uncommitted') {
    const cwd = item.worktree.path,
      untracked = (await changedFiles(cwd)).filter(f => f.code === '??').map(f => f.path);
    const [tracked, added] = await Promise.all([
      run('git', [...DIFF_ARGS, 'HEAD'], { cwd }),
      // comparing with nothing shows a new file in full; git reports the difference as exit code 1
      mapConcurrently(untracked.slice(0, MAX_UNTRACKED), 8, file =>
        run('git', [...DIFF_ARGS, '--no-index', '--', '/dev/null', file], { cwd }).catch(e => e.cause?.stdout ?? ''),
      ),
    ]);
    const files = [
      ...parseDiff(added.join('')),
      ...untracked
        .slice(MAX_UNTRACKED)
        .map(path => ({ path, status: 'added', add: 0, del: 0, note: 'Not shown', hunks: [] })),
    ];
    return [...parseDiff(tracked), ...files.map(f => ({ ...f, untracked: true }))];
  }
  const sha = await currentSha(repo, item);
  if (scope === 'branch') {
    const base = await closestBase(repo, sha);
    return base.sha ? parseDiff(await git(...DIFF_ARGS, base.sha, sha)) : [];
  }
  if (!/^[0-9a-f]{40,64}$/.test(scope)) throw new Error('Unknown diff');
  const tips = [sha, ...(item.longLived ? [(await readPublished(repo, item, sha)).sha].filter(Boolean) : [])];
  if (
    !(
      await Promise.all(
        tips.map(tip =>
          git('merge-base', '--is-ancestor', scope, tip).then(
            () => true,
            () => false,
          ),
        ),
      )
    ).some(Boolean)
  )
    throw new Error('That commit is no longer on this branch');
  const [parent] = (await git('rev-list', '--parents', '-1', scope)).trim().split(' ').slice(1);
  const empty = (await run('git', ['hash-object', '-t', 'tree', '--stdin'], { cwd: repo.dir, input: '' })).trim();
  return parseDiff(await git(...DIFF_ARGS, parent ?? empty, scope));
}

// What a file's diff looks like, to remember that you have seen it
export const diffId = f =>
  createHash('sha1')
    .update(JSON.stringify([f.path, f.from, f.status, f.add, f.del, f.note, f.hunks.map(h => h.lines)]))
    .digest('hex');

// The new version of a file in a diff, to show more lines around the changes.
export async function readLines(repo, item, scope, file) {
  const show = async sha => run('git', ['show', `${sha}:${file}`], { cwd: repo.dir }),
    hasCommit = sha =>
      run('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: repo.dir }).then(
        () => true,
        () => false,
      );
  let text;
  if (scope === 'uncommitted') {
    const cwd = item.worktree?.path;
    if (!cwd || !(await changedFiles(cwd)).some(f => f.path === file)) throw new Error(`${file} no longer has changes`);
    const fullPath = path.join(cwd, file);
    if (!(await lstat(fullPath)).isFile()) throw new Error('Not a regular file');
    text = await readFile(fullPath, 'utf8');
  } else if (scope === 'pr') {
    const head = item.pr.head;
    text = (await hasCommit(head))
      ? await show(head)
      : await run(
          'gh',
          [
            'api',
            '-H',
            'Accept: application/vnd.github.raw+json',
            `repos/${repo.slug}/contents/${file.split('/').map(encodeURIComponent).join('/')}?ref=${head}`,
          ],
          { cwd: repo.dir },
        );
  } else if (scope === 'branch') text = await show(await currentSha(repo, item));
  else if (/^[0-9a-f]{40,64}$/.test(scope)) text = await show(scope);
  else throw new Error('Unknown diff');
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

// git quotes names with unusual characters, and ends names holding spaces with a tab
function unquote(name) {
  name = name.replace(/\t$/, '');
  if (name[0] !== '"') return name;
  const bytes = [];
  const body = name.slice(1, -1),
    plain = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, '"': 34, '\\': 92 };
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== '\\') {
      const char = String.fromCodePoint(body.codePointAt(i));
      bytes.push(...Buffer.from(char));
      i += char.length - 1;
      continue;
    }
    const octal = /^[0-7]{3}/.exec(body.slice(i + 1));
    if (octal) {
      bytes.push(parseInt(octal[0], 8));
      i += 3;
    } else bytes.push(plain[body[++i]] ?? 63);
  }
  return Buffer.from(bytes).toString();
}

export function parseDiff(text) {
  const files = [];
  let file = null,
    hunk = null,
    oldLeft = 0,
    newLeft = 0;
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const line of lines) {
    // Inside a hunk the counts decide what is content, so a removed "-- a/x" is never taken for a header.
    if (hunk && (oldLeft > 0 || newLeft > 0 || line[0] === '\\')) {
      const kind = line[0] ?? ' ';
      if (kind === '\\') {
        hunk.lines.push('\\' + line.slice(1));
        continue;
      }
      if (kind !== '+') oldLeft--;
      if (kind !== '-') newLeft--;
      if (kind === '+') file.add++;
      if (kind === '-') file.del++;
      if (file.size++ < MAX_FILE_LINES) hunk.lines.push(line || ' ');
      else file.cut = (file.cut ?? 0) + 1;
      continue;
    }
    if (line.startsWith('diff --git ')) {
      const match = /^diff --git (?:"?a\/)(.*?)"? "?b\/(.*?)"?$/.exec(line);
      file = { path: match?.[2] ?? line.slice(11), status: 'changed', add: 0, del: 0, size: 0, hunks: [] };
      hunk = null;
      files.push(file);
      continue;
    }
    if (!file) continue;
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(line);
    if (header) {
      oldLeft = Number(header[2] ?? 1);
      newLeft = Number(header[4] ?? 1);
      hunk = { old: Number(header[1]), new: Number(header[3]), title: header[5], lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (line.startsWith('new file')) file.status = 'added';
    else if (line.startsWith('deleted file')) file.status = 'deleted';
    else if (line.startsWith('rename from ')) {
      file.status = 'renamed';
      file.from = unquote(line.slice(12));
    } else if (line.startsWith('rename to ')) file.path = unquote(line.slice(10));
    else if (line.startsWith('--- ') && line !== '--- /dev/null') {
      const name = unquote(line.slice(4));
      if (file.status === 'deleted') file.path = name.slice(2);
    } else if (line.startsWith('+++ ') && line !== '+++ /dev/null') file.path = unquote(line.slice(4)).slice(2);
    else if (line.startsWith('Binary files ')) file.note = 'Binary file';
    else if (line.startsWith('new mode ')) file.note = 'Permissions changed';
  }
  return files.map(({ size, ...f }) => ({ ...f, hunks: f.hunks.filter(h => h.lines.length) }));
}
