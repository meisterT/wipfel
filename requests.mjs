// What the page can ask for, by name. Every value it sends is checked here before anything is done with it.
import * as actions from './actions.mjs';
import { discard, forget, restore } from './cleanup.mjs';
import { currentSha } from './detail.mjs';
import { readOnePr } from './github.mjs';
import { keep } from './marks.mjs';

export const asText = value => {
  if (typeof value !== 'string') throw new Error('Unexpected request');
  return value;
};
const asTexts = value => {
  if (!Array.isArray(value)) throw new Error('Unexpected request');
  return value.map(asText);
};
// These depend on the pull request, so they need recent data. The others can start right away.
export const NEEDS_GITHUB = new Set([
  'push',
  'create-pr',
  'pull',
  'merge',
  'ready',
  'review',
  'reply',
  'resolve',
  'rerun',
]);

// Each gets the branch as it was read just now, and returns what the page needs to know.
// `cache` holds the pull requests, and is told what changed.
export function branchActions(cache) {
  const updatePr = async (name, repo, number) => {
    const pr = await readOnePr(repo, repo.slug, number);
    cache.change(d => d.byItem.set(name, pr));
    return pr;
  };
  // It has happened by now, so failing to read the PR back is not a failure
  const updatePrOf = (item, repo) => updatePr(item.name, repo, item.pr.number).catch(e => console.error(e));
  return {
    async discard(repo, item, data) {
      return {
        id: await discard(repo, item, {
          sha: asText(data.sha),
          folder: data.folder === null ? null : asText(data.folder),
          state: data.state,
          ignored: asTexts(data.ignored),
        }),
      };
    },
    async commit(repo, item, data) {
      const name =
        (await actions.commit(repo, item, {
          paths: asTexts(data.paths),
          message: asText(data.message),
          state: asText(data.state),
          sha: asText(data.sha),
          branch: data.branch ? asText(data.branch) : null,
          amend: data.amend === true,
        })) ?? item.name;
      return { name, sha: data.amend === true ? await currentSha(repo, item) : null };
    },
    'undo-amend': (repo, item, data) =>
      actions.undoAmend(repo, item, { sha: asText(data.sha), before: asText(data.before) }),
    async push(repo, item, data) {
      await actions.push(repo, item, {
        sha: asText(data.sha),
        remote: asText(data.remote),
        target: asText(data.target),
        replace: data.replace ? asText(data.replace) : null,
      });
      // GitHub needs a moment to notice a push, so this is not read back
      cache.change(d => {
        const pr = d.byItem.get(item.name);
        if (pr?.state === 'OPEN') Object.assign(pr, { head: data.sha, checks: 'PENDING', conflicts: false });
      });
    },
    async 'create-pr'(repo, item, data) {
      const number = await actions.createPr(repo, item, {
        sha: asText(data.sha),
        title: asText(data.title),
        body: asText(data.body),
        base: asText(data.base),
        draft: data.draft === true,
      });
      await updatePr(item.name, repo, number).catch(() => cache.get(repo, 'fresh'));
      return { number };
    },
    async pull(repo, item, data) {
      return { count: await actions.pull(repo, item, { sha: asText(data.sha) }) };
    },
    async rebase(repo, item, data) {
      return { base: await actions.rebase(repo, item, { sha: asText(data.sha) }) };
    },
    async merge(repo, item, data) {
      await actions.mergePr(repo, item, { head: asText(data.head), method: asText(data.method) });
      const pr = await updatePrOf(item, repo);
      return { merged: pr?.state === 'MERGED', queued: Boolean(pr?.queue), autoMerge: Boolean(pr?.autoMerge) };
    },
    async ready(repo, item) {
      await actions.readyPr(repo, item);
      await updatePrOf(item, repo);
    },
    async review(repo, item, data) {
      await actions.reviewPr(repo, item, { kind: asText(data.kind), body: asText(data.body) });
      await updatePrOf(item, repo);
      if (data.kind !== 'comment')
        cache.change(d => {
          d.requested = d.requested.filter(p => p.number !== item.pr.number);
        });
    },
    async reply(repo, item, data) {
      await actions.replyToThread(repo, item, { thread: asText(data.thread), body: asText(data.body) });
      await updatePrOf(item, repo);
    },
    async resolve(repo, item, data) {
      await actions.resolveThread(repo, item, { thread: asText(data.thread), on: data.on === true });
      await updatePrOf(item, repo);
    },
    async rerun(repo, item, data) {
      await actions.rerunChecks(repo, item, { runs: asTexts(data.runs) });
      await updatePrOf(item, repo);
    },
    async 'add-worktree'(repo, item, data) {
      const name = await actions.addWorktree(repo, item, { folder: asText(data.folder) });
      if (name !== item.name) cache.change(d => d.byItem.set(name, item.pr));
      return { name };
    },
    async reword(repo, item, data) {
      return {
        sha: await actions.reword(repo, item, {
          sha: asText(data.sha),
          commit: asText(data.commit),
          message: asText(data.message),
        }),
      };
    },
    'undo-reword': (repo, item, data) => actions.undoReword(repo, item, { sha: asText(data.sha) }),
    'remove-worktree': (repo, item, data) => actions.removeWorktree(repo, item, { ignored: asTexts(data.ignored) }),
    keep: (repo, item, data) => keep(repo, item, { on: data.on === true }),
  };
}

// These are about the whole repo and not about one branch.
export const REPO_ACTIONS = {
  async 'create-branch'(repo, data) {
    const branch = asText(data.branch).trim();
    return {
      name: branch,
      ...(await actions.createBranch(repo, { branch, base: asText(data.base), folder: asText(data.folder) })),
    };
  },
  async checkout(repo, data) {
    const branch = asText(data.branch);
    return {
      name: branch,
      ...(await actions.checkout(repo, { remote: asText(data.remote), branch, folder: asText(data.folder) })),
    };
  },
  restore: (repo, data) => restore(repo, asText(data.id)),
  async fetch(repo) {
    await actions.fetchAll(repo);
  },
  async purge(repo, data) {
    if (!Number.isInteger(data.days) || data.days < 1) throw new Error('Unexpected request');
    return { count: await forget(repo, data.days) };
  },
};
