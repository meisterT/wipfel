<img src="web/icon.svg" width="80" alt="">

# wipfel

A git GUI that runs in your browser, for people with too many branches.

If you use worktrees a lot, you know the problem: a few months in, there are hundreds of branches and dozens of checkouts, and you no longer know which ones still matter. wipfel puts branches, worktrees and GitHub pull requests in one list and sorts them by what you have to do next.

From there you can read diffs, commit, push, open and review PRs, and get rid of everything that's already merged.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/list-dark.png">
  <img src="docs/list-light.png" alt="The branch list: branches grouped by Needs attention, In review, In progress, Stale and Done">
</picture>

*Wipfel* is German for treetop.

## Installation

You need Linux, git, Node 24 and the [GitHub CLI](https://cli.github.com) (run `gh auth login` once). There is nothing to build and no `npm install`. Clone this repo and link the script into your path:

```bash
ln -s "$PWD/server.mjs" ~/.local/bin/wipfel
```

Then run it in any repo:

```bash
cd ~/src/myproject
wipfel
```

If Chrome, Chromium, Brave, Edge or Vivaldi is your default browser, wipfel opens in its own window. Use `wipfel --tab` if you'd rather have a tab, which is also what you get with any other browser. With `wipfel --no-open` it only prints the URL. The port is 4870, or a random free one if that's taken. Set `PORT` if you want a specific one.

wipfel stops when you close its window. If a commit or something else is still running, it finishes that first. In a tab or with `--no-open` it keeps running until you press Ctrl+C.

For its own window, wipfel puts a small file per browser profile into `~/.local/share/applications` (`*-localhost__wipfel-*.desktop`). That's how your desktop knows the window's name and icon. They don't show up in the app menu.

wipfel only listens on your own machine, and it only answers the user who started it. Other people logged in to the same machine can't use it.

## How branches are sorted

- **Needs attention**: it's your turn. Someone asked for your review, left a comment or requested changes, a check failed, there are merge conflicts, or your PR is approved.
- **In progress**: you're still working on it.
- **In review**: you're waiting for somebody else, for checks or for the merge queue.
- **Stale**: nothing happened for 30 days, or the PR was closed, or it was merged but your local branch has commits that weren't part of it. Have a look before you delete these.
- **Done**: merged or empty. "Clean up" deletes them in one go, after showing you the list.

`main` and release branches like `9.0` are at the top of the page instead.

Click a branch to see what's next, double-click to open it. Most things have a keyboard shortcut, press `?` to see them all.

If a stale branch should stay around, press `K` to hide it until something changes.

An open branch looks like this, with the diff on the left and the PR on the right:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/branch-dark.png">
  <img src="docs/branch-light.png" alt="A branch with its commits, its diff, and a pull request with an open review comment">
</picture>

## Can it eat my work?

It tries hard not to. Discarding a branch saves its commits and uncommitted changes first, including untracked files, and you can bring it back from "Recently deleted". The backups are normal git refs in `refs/wipfel/deleted/`, so don't be surprised when they show up in `git log --all`.

What it can't bring back:

- Ignored files, such as `.env`. It warns you before deleting any.
- Worktrees deleted by "Clean up". You get the branch back, but not the directory. It only deletes worktrees without uncommitted changes.
- Submodules with uncommitted changes or unpushed commits. It refuses to delete a worktree that has one. Other submodules are cloned again when you restore the worktree.
- Anything that's already on GitHub: pushes, merges, comments.

Rewording or amending a commit can be undone until you change the branch again. If the commit was already pushed, you have to force-push afterwards. wipfel uses `--force-with-lease` for that, and it never pushes to main or release branches.

## Good to know

New worktrees go into `myproject-work`, next to `myproject`. To put them somewhere else:

```bash
git config wipfel.folder ~/worktrees
```

Conflicts and "behind" counts are based on the last fetch, so hit Refresh if something looks off.

The server only listens on localhost.

## Hacking

It's plain JavaScript without dependencies or a build step. The server is in the top directory, the frontend in `web/`. `classify.mjs` decides which group a branch ends up in, and everything that changes your repo is in `actions.mjs` and `cleanup.mjs`.

Run the tests with `npm test`. They create their own temporary repos and don't touch yours.

I mostly build this for myself, but bug reports and patches are welcome. I don't plan to support macOS or Windows.

## License

[MIT](LICENSE), except for the fonts in `web/fonts/`. [Inter](https://github.com/rsms/inter) and [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono) are under the SIL Open Font License, see the license files next to them.
