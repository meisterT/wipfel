// Finds the editors and terminals on this computer, and opens worktrees in them.
import { spawn } from 'node:child_process';
import { access, constants } from 'node:fs/promises';
import path from 'node:path';

const EDITORS = [
  ['code', 'VS Code'],
  ['codium', 'VSCodium'],
  ['cursor', 'Cursor'],
  ['zed', 'Zed'],
  ['phpstorm', 'PhpStorm'],
  ['idea', 'IntelliJ IDEA'],
  ['webstorm', 'WebStorm'],
  ['pycharm', 'PyCharm'],
];
const TERMINALS = [
  ['kitty', 'Kitty', f => ['--directory', f]],
  ['ghostty', 'Ghostty', f => [`--working-directory=${f}`], ['-e']],
  ['alacritty', 'Alacritty', f => ['--working-directory', f], ['-e']],
  ['konsole', 'Konsole', f => ['--workdir', f], ['-e']],
  ['gnome-terminal', 'GNOME Terminal', f => [`--working-directory=${f}`], ['--']],
];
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

export async function findTools() {
  const tools = [];
  for (const [cmd, label] of EDITORS)
    if (await isInstalled(cmd)) tools.push({ id: cmd, label, cmd, args: folder => [folder] });
  const terminals = [];
  for (const [cmd, label, args, runs = []] of TERMINALS)
    if (await isInstalled(cmd)) terminals.push({ id: cmd, label, cmd, args, runs });
  tools.push(...terminals);
  if (terminals.length && (await isInstalled('lazygit')))
    tools.push({
      id: 'lazygit',
      label: 'lazygit',
      cmd: terminals[0].cmd,
      args: folder => [...terminals[0].args(folder), ...terminals[0].runs, 'lazygit'],
    });
  if (await isInstalled('xdg-open'))
    tools.push({ id: 'files', label: 'Files', cmd: 'xdg-open', args: folder => [folder] });
  return tools;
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
