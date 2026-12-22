// Which user a local connection belongs to. Other users of the same computer can reach the port too,
// and wipfel acts with your files and your GitHub login, so it only answers you.
import { readFile } from 'node:fs/promises';
import { endianness } from 'node:os';

const hexPort = port => port.toString(16).toUpperCase().padStart(4, '0');
// The kernel writes addresses as numbers, in the byte order of the machine.
const hexAddress = ip => {
  const bytes = ip.split('.').map(Number);
  if (endianness() === 'LE') bytes.reverse();
  return Buffer.from(bytes).toString('hex').toUpperCase();
};

// The user of the socket at `ip:port` that is connected to `peer`, or that listens there when `peer` is null.
// `table` is the text of /proc/net/tcp or /proc/net/tcp6. Null when there is no such socket.
export function findOwner(table, ip, port, peer) {
  for (const line of table.split('\n').slice(1)) {
    const [, local, remote, state, , , , uid, , inode] = line.trim().split(/\s+/);
    if (!inode || inode === '0') continue; // closed by its program, and no longer anyone's
    const [address, at] = local.split(':'),
      [to, toPort] = remote.split(':');
    if (at !== hexPort(port) || !address.endsWith(hexAddress(ip))) continue;
    if (peer ? toPort === hexPort(peer.port) && to.endsWith(hexAddress(peer.ip)) : state === '0A') return Number(uid);
  }
  return null;
}

async function owner(...socket) {
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    const uid = findOwner(await readFile(file, 'utf8').catch(() => ''), ...socket);
    if (uid !== null) return uid;
  }
  return null;
}

const known = new WeakMap(); // a browser sends many requests over one connection
export function isMine(socket) {
  if (!known.has(socket)) {
    const { remoteAddress, remotePort, localAddress, localPort } = socket;
    known.set(
      socket,
      remoteAddress
        ? owner(remoteAddress, remotePort, { ip: localAddress, port: localPort }).then(uid => uid === process.getuid())
        : Promise.resolve(false),
    );
  }
  return known.get(socket);
}
export const isMyServer = async port => (await owner('127.0.0.1', port, null)) === process.getuid();
