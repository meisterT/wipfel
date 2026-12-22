// Opens the page: in a window of its own if the default browser can, otherwise in a tab.
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from './git.mjs';

// Chrome and its relatives can show a page without tabs and address bar.
// Each has a folder for its settings, and starts the names of its windows with a prefix.
const BROWSERS = [
  [/^google-chrome/, 'google-chrome', 'chrome'],
  [/^chromium/, 'chromium', 'chrome'],
  [/^brave/, 'BraveSoftware/Brave-Browser', 'brave'],
  [/^microsoft-edge/, 'microsoft-edge', 'msedge'],
  [/^vivaldi/, 'vivaldi', 'vivaldi'],
];
export const PAGE = 'wipfel'; // the path the window opens, which becomes part of its name

async function windowBrowser() {
  if (process.env.BROWSER) return null; // xdg-open follows this choice
  const id = await run('xdg-settings', ['get', 'default-web-browser']).then(
    s => s.trim().replace(/\.desktop$/, ''),
    () => '',
  );
  const command = id === 'com.google.Chrome' ? 'google-chrome' : id,
    known = BROWSERS.find(([name]) => name.test(command));
  return known ? { command, folder: known[1], prefix: known[2] } : null;
}

// The desktop takes the name and icon of a window from the app entry that matches it, and would show the browser's without one.
// The window is named after the browser profile, so there is an entry for each. They are hidden from the app menu.
async function writeEntries({ folder, prefix }) {
  const home = (name, or) => process.env[name] || path.join(homedir(), or);
  const state = path.join(home('XDG_CONFIG_HOME', '.config'), folder, 'Local State');
  const profiles = await readFile(state, 'utf8')
    .then(s => Object.keys(JSON.parse(s).profile.info_cache))
    .catch(() => []);
  const apps = path.join(home('XDG_DATA_HOME', '.local/share'), 'applications'),
    icon = fileURLToPath(new URL('./web/icon.svg', import.meta.url));
  const entry = `[Desktop Entry]\nType=Application\nName=wipfel\nIcon=${icon.replaceAll('\\', '\\\\')}\nExec=true\nNoDisplay=true\nStartupWMClass=localhost__${PAGE}\n`;
  await mkdir(apps, { recursive: true });
  for (const profile of new Set(['Default', ...profiles])) {
    const file = path.join(apps, `${prefix}-localhost__${PAGE}-${profile.replaceAll(' ', '_')}.desktop`);
    if ((await readFile(file, 'utf8').catch(() => null)) !== entry) await writeFile(file, entry);
  }
}

// Resolves to whether the command exists.
const start = (command, ...args) =>
  new Promise(ok => {
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.once('spawn', () => ok(true));
    child.once('error', () => ok(false));
    child.unref();
  });
// Resolves to whether it opened a window, and not a tab.
export async function openBrowser(url, tab) {
  const browser = tab ? null : await windowBrowser();
  if (browser) {
    await writeEntries(browser).catch(() => {}); // only for the icon
    if (await start(browser.command, `--app=${url}/${PAGE}`)) return true;
  }
  if (!(await start('xdg-open', url))) console.log(`Open ${url} in your browser`);
  return false;
}
