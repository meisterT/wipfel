// Remembers what GitHub said last, also after a restart, so the list does not have to wait for it.
// The file is outside the repository, and only its owner can read it.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const FORMAT = 1; // raise this when the saved data changes shape
export const MAX_AGE = 2 * 60_000;

export function cacheFile(repoPath) {
  const root = path.isAbsolute(process.env.XDG_CACHE_HOME ?? '')
    ? process.env.XDG_CACHE_HOME
    : path.join(homedir(), '.cache');
  return path.join(root, 'wipfel', `${createHash('sha256').update(repoPath).digest('hex').slice(0, 32)}.json`);
}

// `read(repo)` asks GitHub.
export function githubCache({ read, now = Date.now }) {
  let current = null,
    running = null,
    error = null,
    file = null,
    saving = Promise.resolve(),
    localChanges = [];

  async function open(repo) {
    if (file) return;
    file = cacheFile(repo.common);
    try {
      const { format, at, data } = JSON.parse(await readFile(file, 'utf8'));
      if (format === FORMAT && Number.isFinite(at) && at <= now() && Array.isArray(data.requested) && !current)
        current = { at, data: { ...data, byItem: new Map(data.byItem) } };
    } catch {
      /* nothing saved yet, or not readable: GitHub is asked anyway */
    }
  }
  function save() {
    const text = JSON.stringify({
      format: FORMAT,
      at: current.at,
      data: { ...current.data, byItem: [...current.data.byItem] },
    });
    saving = saving
      .then(async () => {
        await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        await writeFile(`${file}.${process.pid}`, text, { mode: 0o600 });
        await rename(`${file}.${process.pid}`, file);
      })
      .catch(e => console.error(`Could not save what GitHub said: ${e.message}`));
  }
  // One question at a time: whoever asks while one is running gets the same answer.
  const update = repo =>
    (running ??= (async () => {
      const at = now();
      try {
        const data = await read(repo);
        localChanges = localChanges.filter(c => c.at >= at); // GitHub may have answered before these happened
        for (const c of localChanges) c.apply(data);
        current = { at, data };
        error = null;
        save();
      } catch (e) {
        error = e.message;
      } finally {
        running = null;
      }
    })());
  const isRecent = () => current && now() - current.at <= MAX_AGE;

  return {
    // shown: whatever is known, and an update in the background when it is old. recent: at most two minutes old. fresh: asked now.
    async get(repo, mode) {
      await open(repo);
      if (mode === 'fresh') {
        await running;
        await update(repo);
      } else if (!isRecent()) {
        const answer = update(repo);
        if (mode === 'recent' || !current) await answer;
      }
      return {
        at: current?.at ?? null,
        data: current?.data ?? null,
        recent: Boolean(isRecent()),
        updating: Boolean(running),
        error,
      };
    },
    // Waits for an update that is running, without starting one
    async settled(repo) {
      await open(repo);
      await running;
      return {
        at: current?.at ?? null,
        data: current?.data ?? null,
        recent: Boolean(isRecent()),
        updating: false,
        error,
      };
    },
    // For what was just done here, so the list is right before GitHub is asked again
    change(apply) {
      if (!current) return;
      localChanges.push({ at: now(), apply });
      apply(current.data);
      save();
    },
    saved: () => saving,
  };
}
