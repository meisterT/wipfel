// Keeps track of the open pages, and tells when the last window was closed, so wipfel can stop with it.
// Every page holds a WebSocket open, and says over it when it is hidden (h) or visible again (v).
import { createHash } from 'node:crypto';

const RELOAD = 2000,
  STARTING = 20_000; // how long a page may take to come back, and a browser to start
const UNLOADED = 5 * 60_000; // browsers unload pages by themselves, but only after they were hidden for a while

// `stop` is called once nothing is left to do. `isBusy` puts that off.
export function trackPages({ stop, isBusy, now = Date.now }) {
  const open = new Set();
  let closed = false; // the last page to go was a window
  let timer = null;
  function wait(ms) {
    clearTimeout(timer);
    timer = null;
    if (closed && !open.size) timer = setTimeout(() => (isBusy() ? wait(RELOAD) : stop()), ms);
  }
  return {
    add(req, socket, isWindow) {
      const accept = createHash('sha1')
        .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      let hidden = null;
      open.add(socket);
      closed = false;
      wait();
      socket.on('error', () => {});
      socket.on('data', d => {
        for (let i = 0; i + 1 < d.length; i += 6 + (d[i + 1] & 127)) {
          // each frame: type, length, a mask of four bytes, text
          if ((d[i] & 15) === 8) return socket.end();
          hidden = (d[i + 6] ^ d[i + 2]) === 104 ? now() : null;
        }
      });
      socket.on('close', () => {
        open.delete(socket);
        closed = isWindow && (hidden === null || now() - hidden < UNLOADED);
        wait(RELOAD);
      });
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
    },
    // Someone started wipfel again, and a new page is on its way
    expect: () => wait(STARTING),
  };
}
