// What you marked: branches to keep and files you viewed. Saved inside .git, in a folder of its own.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

async function save(file, data) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(`${file}.new`, data);
  await rename(`${file}.new`, file);
}

// Stale branches you chose to keep. That counts until they change.
const keptFile = repo => path.join(repo.common, 'wipfel', 'kept.json');
export const readKept = repo => readFile(keptFile(repo), 'utf8').then(JSON.parse, () => ({}));
export const isKept = (kept, item) =>
  Object.hasOwn(kept, item.name) &&
  kept[item.name].sha === item.sha &&
  kept[item.name].changed === (item.worktree?.changed ?? 0);
export async function keep(repo, item, { on }) {
  const kept = await readKept(repo);
  if (on) kept[item.name] = { sha: item.sha, changed: item.worktree?.changed ?? 0, at: new Date().toISOString() };
  else delete kept[item.name];
  await save(keptFile(repo), JSON.stringify(kept, null, 1));
}

// Files ticked as viewed, by what their diff looked like, so a file that changes again is no longer ticked.
const viewedFile = repo => path.join(repo.common, 'wipfel', 'viewed.json');
const MAX_VIEWED = 5000;
export const readViewed = repo => readFile(viewedFile(repo), 'utf8').then(JSON.parse, () => ({}));
let savingViewed = Promise.resolve(); // one at a time, because files are ticked faster than they are saved
export const setViewed = (repo, id, on) =>
  (savingViewed = savingViewed
    .catch(() => {})
    .then(async () => {
      if (!/^[0-9a-f]{40}$/.test(id)) throw new Error('Unexpected request');
      const viewed = await readViewed(repo);
      delete viewed[id];
      if (on) viewed[id] = 1;
      await save(viewedFile(repo), JSON.stringify(Object.fromEntries(Object.entries(viewed).slice(-MAX_VIEWED))));
    }));
