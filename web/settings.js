// How diffs are shown, remembered in this browser.
const KEYS = { sideBySide: 'split', prHidden: 'hide-pr', ignoreSpace: 'no-space' };

export const settings = { sideBySide: false, prHidden: false, ignoreSpace: false };
try {
  for (const [name, key] of Object.entries(KEYS)) settings[name] = localStorage.getItem(key) === 'yes';
} catch {
  /* storage is turned off, so nothing is remembered */
}

export function saveSetting(name, on) {
  settings[name] = on;
  try {
    localStorage.setItem(KEYS[name], on ? 'yes' : 'no');
  } catch {
    /* not remembered then */
  }
}
