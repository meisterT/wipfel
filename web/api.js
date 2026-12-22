// Requests to the server. Every change the page makes goes through here.
import { $, count } from './dom.js';
import { ask, nameList, toast } from './ui.js';

let running = false; // one change at a time
let connection = { token: '', reload: async () => {} };
export const connect = options => {
  connection = options;
};

// Sends a request, as a POST when there is a body. Resolves to the response, or fails with the server's error.
export async function request(url, body) {
  const options = body && {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-wipfel-token': connection.token },
    body: JSON.stringify(body),
  };
  const response = await fetch(url, options).catch(() => {
    throw new Error("Can't reach wipfel. Is it still running?");
  });
  if (response.ok) return response;
  const text = await response.text();
  let error;
  try {
    ({ error } = JSON.parse(text));
  } catch {
    /* not from wipfel's own code */
  }
  throw new Error(error ?? `The server answered ${response.status} ${text.slice(0, 200)}`.trim());
}
export const getJson = async url => (await request(url)).json();
const post = async (url, body) => (await request(url, body)).json();

// The server does one change at a time, so whatever comes in meanwhile waits for its turn.
let queue = Promise.resolve();
const enqueue = fn => (queue = queue.then(fn, fn));

// Runs one action. `then` runs before the page reads everything again, for example to go to the next branch, and `after` runs after that.
export async function perform(action, body, { busy, done, failed, undo, then, after } = {}) {
  if (running) return false;
  running = true;
  document.body.classList.add('working');
  toast(busy ?? 'Working…', { lasting: true });
  try {
    const data = await enqueue(() => post('/api/do', { action, ...body }));
    then?.(data);
    await connection.reload(!then);
    after?.(data);
    toast(typeof done === 'function' ? done(data) : done, undo ? { undo: () => undo(data) } : {});
    return true;
  } catch (e) {
    toast(`${failed ?? 'Failed:'}${e.message.includes('\n') ? '\n' : ' '}${e.message}`, { bad: true });
    return false;
  } finally {
    running = false;
    document.body.classList.remove('working');
  }
}
export async function openTool(name, tool) {
  try {
    await post('/api/open', { name, tool: tool.id });
    toast(`Opening in ${tool.label}`);
  } catch (e) {
    toast(`Couldn't open ${tool.label}: ${e.message}`, { bad: true });
  }
}

// What to send to discard a branch or worktree, or null when you decide against it. Only files that git ignores are lost for good, so only those are asked about.
export async function discardBody(item, details) {
  if (details.cannotDiscard) throw new Error(`Can't discard ${item.name}: ${details.cannotDiscard}`);
  if (details.ignored.length) {
    if ($('confirm').open)
      throw new Error(`${item.name} not discarded: it has ignored files. Try again to review them.`);
    if (
      !(await ask(
        `Discard ${item.name}?`,
        [
          'Commits and uncommitted changes can be restored.',
          `${count(details.ignored.length, 'ignored file or folder', 'ignored files or folders')} will be lost:`,
        ],
        [{ label: 'Discard', value: true, danger: true }],
        nameList(details.ignored),
      ))
    )
      return null;
  }
  return { name: item.name, sha: details.sha, folder: item.folder, state: details.state, ignored: details.ignored };
}
// From the list: without a message, so several can be discarded one after the other. Resolves to null when you decide against it.
export const discardQuietly = item =>
  enqueue(async () => {
    const body = await discardBody(item, await getJson(`/api/detail?name=${encodeURIComponent(item.name)}`));
    return body && post('/api/do', { action: 'discard', ...body });
  });
export const restoreQuietly = id => enqueue(() => post('/api/do', { action: 'restore', id }));

export const setViewed = (id, on) => post('/api/viewed', { id, on });
