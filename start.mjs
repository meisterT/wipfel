// Command line: finds the repo, finds an instance that is already running for it, picks a port.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { cacheFile } from './cache.mjs';
import { run } from './git.mjs';
import { isMyServer } from './owner.mjs';

const HELP = `Usage: wipfel [--tab | --no-open] [repo]

Opens a local web UI for the git repo in the current directory, or for the one given.

  --tab       open a browser tab instead of a separate window
  --no-open   only print the URL
  PORT=1234   use this port (default: 4870, or a free one if that is taken)`;
const fail = text => {
  console.error(text);
  process.exit(1);
};

export async function readArgs(args) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(HELP);
    process.exit(0);
  }
  const paths = args.filter(a => !a.startsWith('-')),
    odd = args.find(a => a.startsWith('-') && !['--no-open', '--tab'].includes(a));
  if (odd || paths.length > 1) fail(`${odd ? `Unknown option ${odd}` : 'Too many arguments'}\n\n${HELP}`);
  const port = process.env.PORT ? Number(process.env.PORT) : null;
  if (port !== null && !(Number.isInteger(port) && port > 0 && port < 65536)) fail(`Invalid PORT: ${process.env.PORT}`);
  const from = path.resolve(paths[0] ?? '.');
  const git = (...a) => run('git', a, { cwd: from });
  const [dir, common] = await Promise.all([
    git('worktree', 'list', '--porcelain', '-z').then(s => s.split('\0')[0].replace(/^worktree /, '')),
    git('rev-parse', '--path-format=absolute', '--git-common-dir').then(s => s.trim()),
  ]).catch(() => fail(`Not a git repo: ${from}`));
  // The main worktree always stays, but the one it was started in can be deleted from the page. Being in there would also count as using it.
  process.chdir(dir);
  return { dir, common, port, open: !args.includes('--no-open'), tab: args.includes('--tab') };
}

const portFile = common => cacheFile(common).replace(/json$/, 'port');
export async function runningAt(common) {
  try {
    const port = Number(await readFile(portFile(common), 'utf8')),
      url = `http://localhost:${port}`;
    if (!(await isMyServer(port))) return null; // someone else took the port
    const res = await fetch(`${url}/api/repo`, { signal: AbortSignal.timeout(2000) });
    return (await res.json()).repo === common ? url : null;
  } catch {
    return null; // it was stopped
  }
}

// Resolves to the port in use.
export async function listen(server, { port, common }) {
  const attempt = p =>
    new Promise((ok, no) => {
      server.once('error', no);
      server.listen(p, '127.0.0.1', () => {
        server.off('error', no);
        ok(server.address().port);
      });
    });
  const used = await attempt(port ?? 4870)
    .catch(e => (e.code === 'EADDRINUSE' && port === null ? attempt(0) : Promise.reject(e)))
    .catch(e => fail(e.code === 'EADDRINUSE' ? `Port ${port} is in use` : e.message));
  await mkdir(path.dirname(portFile(common)), { recursive: true, mode: 0o700 })
    .then(() => writeFile(portFile(common), String(used), { mode: 0o600 }))
    .catch(() => {}); // only needed to find this instance again
  return used;
}
