#!/usr/bin/env node
// The web server. It answers this computer and this user only, and does one change at a time.
import { randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { githubCache } from './cache.mjs';
import { listDeleted, preview, remove } from './cleanup.mjs';
import { readDetail } from './detail.mjs';
import { diffId, readDiff, readLines } from './diff.mjs';
import { readRepo, remoteBranches } from './git.mjs';
import { readGithub } from './github.mjs';
import { listBranches, readAll } from './list.mjs';
import { readViewed, setViewed } from './marks.mjs';
import { isMine } from './owner.mjs';
import { trackPages } from './pages.mjs';
import { readLog, readPr } from './pull-request.mjs';
import { NEEDS_GITHUB, REPO_ACTIONS, asText, branchActions } from './requests.mjs';
import { listen, readArgs, runningAt } from './start.mjs';
import { findTools, openIn } from './tools.mjs';
import { PAGE, openBrowser } from './window.mjs';

const { dir, common, port: wantedPort, open, tab } = await readArgs(process.argv.slice(2));
const running = wantedPort === null && (await runningAt(common)); // two servers would not know about each other's changes
if (running) {
  console.log(`Already running at ${running}`);
  if (open) await openBrowser(running, tab);
  process.exit(0);
}

const token = randomBytes(24).toString('hex'); // the page must send this back to change anything
const cache = githubCache({ read: readGithub });
const ACTIONS = branchActions(cache);
const tools = await findTools();
let hosts = new Set(); // the names this server answers to, once it has a port
let busy = false; // a change is running
let activeRequests = 0; // also counts those whose page is gone
let lastRead = null; // what the list last showed, so a branch can be opened without reading everything again

async function read(freshness) {
  const result = await readAll(dir, cache, freshness);
  // Clean up may have to do without pull requests. The open list does not.
  if (freshness !== 'safe') lastRead = result;
  return result;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const isOurs = origin => hosts.has(origin.replace('http://', ''));

// The files of the page by their address, which is their name in web/.
const WEB = new URL('./web/', import.meta.url);
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};
const FILES = new Map(
  (await readdir(WEB, { recursive: true }))
    .filter(name => TYPES[path.extname(name)])
    .map(name => [
      `/${name}`,
      { name, type: TYPES[path.extname(name)], cache: name.startsWith('fonts/') ? 'max-age=604800' : 'no-store' },
    ]),
);
for (const address of ['/', `/${PAGE}`]) FILES.set(address, FILES.get('/index.html'));

const HEADERS = {
  'x-content-type-options': 'nosniff',
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; font-src 'self'; frame-ancestors 'none'",
};
const send = (res, status, type, body, cacheControl = 'no-store') =>
  res.writeHead(status, { 'content-type': type, 'cache-control': cacheControl, ...HEADERS }).end(body);
const sendJson = (res, status, data) => send(res, status, 'application/json', JSON.stringify(data));

async function readJson(req) {
  let text = '';
  req.setEncoding('utf8'); // or a character split between two chunks would be lost
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 5e6) throw new Error('Request too large');
  }
  return JSON.parse(text);
}

// The branch a request is about, as last read.
async function findBranch(name) {
  if (!lastRead) await read('shown');
  const item = lastRead.byName.get(name);
  if (!item) throw new HttpError(404, 'Branch no longer exists.');
  return { repo: lastRead.repo, item };
}
async function findPr(name) {
  const { repo, item } = await findBranch(name);
  if (!item.pr) throw new HttpError(404, 'No pull request');
  return { repo, item };
}
// The branch and the part of it that a diff shows: "uncommitted", "branch", "pr", or the SHA of a commit.
async function findScope(query) {
  const { repo, item } = await findBranch(query.get('name')),
    scope = query.get('scope');
  if ((scope === 'pr' && !item.pr) || (scope === 'uncommitted' && !item.worktree))
    throw new HttpError(404, 'Nothing to show');
  return { repo, item, scope };
}

// What the page reads. Each gets the query and returns what to send as JSON.
const GET = {
  // Asked by another wipfel that was started for this repo, before it opens a page here
  '/api/repo': () => {
    pages.expect();
    return { repo: common };
  },
  '/api/branches': async query => {
    const freshness = query.has('refresh') ? 'fresh' : query.has('settled') ? 'settled' : 'shown';
    return listBranches(dir, { read: await read(freshness), token, tools });
  },
  '/api/detail': async query => {
    const { repo, item } = await findBranch(query.get('name'));
    return readDetail(repo, item, Number(query.get('limit')) || 0);
  },
  '/api/pr': async query => {
    const { repo, item } = await findPr(query.get('name'));
    return readPr(repo, item.pr.number);
  },
  '/api/log': async query => {
    const { repo } = await findPr(query.get('name'));
    return readLog(repo, query.get('job') ?? '');
  },
  '/api/lines': async query => {
    const { repo, item, scope } = await findScope(query);
    return { lines: await readLines(repo, item, scope, query.get('path') ?? '') };
  },
  '/api/diff': async query => {
    const { repo, item, scope } = await findScope(query),
      [files, viewed] = await Promise.all([readDiff(repo, item, scope), readViewed(repo)]);
    if (scope === 'uncommitted') return { files };
    return {
      files: files.map(file => {
        const id = diffId(file);
        return { ...file, id, viewed: Object.hasOwn(viewed, id) };
      }),
    };
  },
  '/api/cleanup': async () => {
    const { items, github, githubError } = await read('safe');
    return { items: await preview(items), githubError: github.recent ? null : githubError };
  },
  '/api/remotes': async () => {
    const repo = await readRepo(dir),
      local = new Set(repo.items.map(item => item.branch));
    return { items: (await remoteBranches(repo)).filter(remote => !local.has(remote.branch)) };
  },
  '/api/deleted': async () => ({
    items: (await listDeleted(await readRepo(dir))).map(({ id, at, branch, folder, discard, changed }) => ({
      id,
      at,
      branch: branch ?? path.basename(folder),
      folder: discard ? folder : null,
      changes: Boolean(changed),
    })),
  }),
};

// What the page can do at any time, because it doesn't change the repo.
const POST = {
  '/api/open': async body => {
    const { item } = await findBranch(body.name);
    await openIn(
      item,
      tools.find(tool => tool.id === body.tool),
    );
  },
  '/api/viewed': body => setViewed({ common }, asText(body.id), body.on === true),
};

// Runs one of the actions in requests.mjs.
async function runAction(body) {
  const name = String(body.action);
  if (Object.hasOwn(REPO_ACTIONS, name)) return REPO_ACTIONS[name](await readRepo(dir), body);
  if (!Object.hasOwn(ACTIONS, name)) throw new HttpError(404, 'Not found');
  const needsGithub = NEEDS_GITHUB.has(name),
    { repo, byName, github } = await read(needsGithub ? 'recent' : 'shown'),
    item = byName.get(body.name);
  if (needsGithub && github.data && !github.recent)
    throw new Error(`GitHub is unavailable, try again later. ${github.error}`);
  if (!item) throw new HttpError(404, 'Branch no longer exists.');
  return ACTIONS[name](repo, item, body);
}

// Deletes what was selected in Clean up, and sends a line for each as it happens.
const isCleanupItem = item =>
  typeof item?.name === 'string' &&
  typeof item.sha === 'string' &&
  (item.folder === null || typeof item.folder === 'string') &&
  Array.isArray(item.ignored);
async function runCleanup(body, res) {
  if (!Array.isArray(body.items) || !body.items.every(isCleanupItem)) throw new HttpError(400, 'Unexpected request');
  const { repo, items } = await read('safe');
  res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
  await remove(repo, items, body.items, result => res.write(JSON.stringify(result) + '\n'));
  res.end();
}

async function handlePost(req, res, url) {
  const { origin } = req.headers;
  if (req.headers['x-wipfel-token'] !== token || !origin || !isOurs(origin))
    throw new HttpError(403, 'Page is out of date, reload it.');
  if (Object.hasOwn(POST, url.pathname))
    return sendJson(res, 200, (await POST[url.pathname](await readJson(req))) ?? {});
  if (busy) throw new HttpError(409, 'Another operation is still running.');
  busy = true;
  try {
    const body = await readJson(req);
    if (url.pathname === '/api/cleanup') await runCleanup(body, res);
    else if (url.pathname === '/api/do') sendJson(res, 200, (await runAction(body)) ?? {});
    else throw new HttpError(404, 'Not found');
  } finally {
    busy = false;
  }
}

async function handleGet(res, url) {
  const file = FILES.get(url.pathname);
  if (file) return send(res, 200, file.type, await readFile(new URL(file.name, WEB)), file.cache);
  if (!Object.hasOwn(GET, url.pathname)) return send(res, 404, 'text/plain', 'Not found');
  return sendJson(res, 200, await GET[url.pathname](url.searchParams));
}

async function handle(req, res) {
  if (!(await isMine(req.socket))) return send(res, 403, 'text/plain', 'wipfel only answers the user who started it.');
  // Only by its own name, so another website cannot read the repository through the browser.
  if (!hosts.has(req.headers.host)) return send(res, 403, 'text/plain', 'Forbidden');
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'POST') return handlePost(req, res, url);
  if (req.method === 'GET') return handleGet(res, url);
  return send(res, 405, 'text/plain', 'Method not allowed');
}

const server = http.createServer(async (req, res) => {
  activeRequests++;
  try {
    await handle(req, res);
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    if (res.headersSent) res.end(JSON.stringify({ error: e.message }) + '\n');
    else sendJson(res, e.status ?? 500, { error: e.message });
  } finally {
    activeRequests--;
  }
});

// wipfel stops when its last window is closed, but not in the middle of something.
const pages = trackPages({
  isBusy: () => activeRequests > 0,
  stop: async () => {
    console.log('Window closed');
    await cache.saved();
    process.exit(0);
  },
});
server.on('upgrade', async (req, socket) => {
  socket.on('error', () => {});
  const url = new URL(req.url, 'http://localhost'),
    { host, origin } = req.headers;
  const allowed = url.pathname === '/api/page' && hosts.has(host) && (!origin || isOurs(origin));
  if (!allowed || !(await isMine(socket))) return socket.destroy();
  if (!socket.destroyed) pages.add(req, socket, open && url.searchParams.has('window'));
});

const port = await listen(server, { port: wantedPort, common }),
  address = `http://localhost:${port}`;
hosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);
console.log(`${dir}\n${address}`);
const inWindow = open && (await openBrowser(address, tab));
console.log(inWindow ? 'Close the window or press Ctrl+C to stop' : 'Ctrl+C to stop');
