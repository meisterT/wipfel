// Opens worktrees in an editor, a terminal, lazygit or the file manager.
import { spawn } from 'node:child_process';
import { access, constants } from 'node:fs/promises';
import path from 'node:path';

const isInstalled = async cmd => {
  for (const folder of (process.env.PATH ?? '').split(path.delimiter))
    if (
      folder &&
      (await access(path.join(folder, cmd), constants.X_OK).then(
        () => true,
        () => false,
      ))
    )
      return true;
  return false;
};

const TOOLS = [
  { id: 'code', label: 'VS Code', needs: ['code'], cmd: 'code', args: folder => [folder] },
  {
    id: 'gnome-terminal',
    label: 'GNOME Terminal',
    needs: ['gnome-terminal'],
    cmd: 'gnome-terminal',
    args: folder => [`--working-directory=${folder}`],
  },
  {
    id: 'lazygit',
    label: 'lazygit',
    needs: ['gnome-terminal', 'lazygit'],
    cmd: 'gnome-terminal',
    args: folder => [`--working-directory=${folder}`, '--', 'lazygit'],
  },
  { id: 'files', label: 'Files', needs: ['xdg-open'], cmd: 'xdg-open', args: folder => [folder] },
];

// The ones that are installed
export async function findTools() {
  const installed = await Promise.all(
    TOOLS.map(async tool => (await Promise.all(tool.needs.map(isInstalled))).every(Boolean)),
  );
  return TOOLS.filter((_, i) => installed[i]);
}
export async function openIn(item, tool) {
  if (!item.worktree || item.worktree.missing) throw new Error('No worktree for this branch');
  if (!tool) throw new Error('Program not found');
  await new Promise((resolve, reject) => {
    const child = spawn(tool.cmd, tool.args(item.worktree.path), {
      cwd: item.worktree.path,
      detached: true,
      stdio: 'ignore',
    });
    child.on('error', reject);
    child.on('spawn', () => {
      child.unref();
      resolve();
    });
  });
}
