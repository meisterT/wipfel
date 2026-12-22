import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { endianness } from 'node:os';
import { findOwner, isMine, isMyServer } from './owner.mjs';

// Another user of this computer, where the system lets us act as one
const AS_OTHER = ['--user', '--map-auto', '--map-user=0', 'setpriv', '--reuid=1', '--regid=1', '--clear-groups'];
const canBeOther = spawnSync('unshare', [...AS_OTHER, 'true']).status === 0;

async function serve(t) {
  const server = http
    .createServer(async (req, res) => res.end(String(await isMine(req.socket))))
    .listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return server.address().port;
}

test('knows a connection of the same user', async t => {
  const port = await serve(t);
  assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(), 'true');
  assert.equal(await isMyServer(port), true);
  assert.equal(await isMyServer(1), false);
});
test('refuses another user', { skip: !canBeOther && 'needs unshare and subordinate user ids' }, async t => {
  const port = await serve(t),
    as = code => {
      const child = spawn('unshare', [...AS_OTHER, process.execPath, '-e', code]);
      t.after(() => child.kill());
      return once(child.stdout, 'data').then(([d]) => String(d).trim());
    };
  assert.equal(await as(`fetch('http://127.0.0.1:${port}').then(r => r.text()).then(console.log)`), 'false');
  const theirs = Number(
    await as(`const s = require('http').createServer().listen(0, '127.0.0.1', () => console.log(s.address().port))`),
  );
  assert.equal(await isMyServer(theirs), false, 'a server of someone else is not opened');
});
test('reads the table of the kernel', { skip: endianness() !== 'LE' }, () => {
  const line = (local, remote, state, uid, inode) =>
    `   1: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000 ${uid} 0 ${inode} 1 0 100 0 0 10 0`;
  const me = { ip: '127.0.0.1', port: 4870 },
    find = (...lines) => findOwner(['header', ...lines].join('\n'), '127.0.0.1', 56394, me);
  assert.equal(find(line('0100007F:DC4A', '0100007F:1306', '01', 1000, 7)), 1000);
  assert.equal(
    find(line('0000000000000000FFFF00000100007F:DC4A', '0000000000000000FFFF00000100007F:1306', '01', 1000, 7)),
    1000,
  );
  assert.equal(find(line('0100007F:1306', '0100007F:DC4A', '01', 1000, 7)), null, 'the other end');
  assert.equal(find(line('0200007F:DC4A', '0100007F:1306', '01', 1000, 7)), null, 'another address');
  assert.equal(find(line('0100007F:DC4A', '0100007F:1307', '01', 1000, 7)), null, 'another server');
  assert.equal(find(line('0100007F:DC4A', '0100007F:1306', '06', 0, 0)), null, 'closed, so it shows as root');
});
