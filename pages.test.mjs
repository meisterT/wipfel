import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { trackPages } from './pages.mjs';

test('a window that was hidden for long was unloaded, not closed', { concurrency: true }, async t => {
  // `minutes`: how long it is hidden before it goes
  const stops = async (says, minutes) => {
    let time = 0,
      stopped = false;
    const server = http.createServer().listen(0, '127.0.0.1'),
      pages = trackPages({
        isBusy: () => false,
        now: () => time,
        stop: () => {
          stopped = true;
        },
      });
    server.on('upgrade', (req, socket) => pages.add(req, socket, true));
    await once(server, 'listening');
    t.after(() => server.close());
    const p = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
    await once(p, 'open');
    for (const s of says) p.send(s);
    await new Promise(r => setTimeout(r, 100));
    time += minutes * 60_000;
    p.close();
    await new Promise(r => setTimeout(r, 2600));
    return stopped;
  };
  assert.deepEqual(
    await Promise.all([stops('v', 60), stops('vh', 1), stops('vh', 6), stops('vhv', 60), stops('hvh', 60)]),
    [true, true, false, true, false],
  );
});
