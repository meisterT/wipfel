const ICONS = {
  pen: 'M3 13l.7-3L10.5 3.2a1.2 1.2 0 0 1 1.7 0l.6.6a1.2 1.2 0 0 1 0 1.7L6 12.3 3 13z',
  up: 'M8 13V3M4 7l4-4 4 4',
  down: 'M8 3v10M4 9l4 4 4-4',
  cross: 'M4 4l8 8M12 4l-8 8',
  check: 'M3 8.5l3.2 3.2L13 5',
  same: 'M4 6h8M4 10h8',
  branch:
    'M4 5.5v5M4 5.5A1.75 1.75 0 1 0 4 2a1.75 1.75 0 0 0 0 3.5zM4 14a1.75 1.75 0 1 0 0-3.5A1.75 1.75 0 0 0 4 14zM12 5.5A1.75 1.75 0 1 0 12 2a1.75 1.75 0 0 0 0 3.5zM12 5.5C12 8.5 4 7.5 4 10.5',
  merge:
    'M4 5.5v5M4 5.5A1.75 1.75 0 1 0 4 2a1.75 1.75 0 0 0 0 3.5zM4 14a1.75 1.75 0 1 0 0-3.5A1.75 1.75 0 0 0 4 14zM12 9.75a1.75 1.75 0 1 0 0-3.5 1.75 1.75 0 0 0 0 3.5zM4 5.5C4 7.5 6 8 10.25 8',
  eye: 'M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8zM8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
  clock: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 4.8V8l2.2 1.6',
  message: 'M2.5 3h11v8H7l-3 2.5V11H2.5z',
  sun: 'M8 10.8a2.8 2.8 0 1 0 0-5.6 2.8 2.8 0 0 0 0 5.6zM8 1.5v1.3M8 13.2v1.3M1.5 8h1.3M13.2 8h1.3M3.4 3.4l.9.9M11.7 11.7l.9.9M3.4 12.6l.9-.9M11.7 4.3l.9-.9',
  moon: 'M13.2 9.6A5.6 5.6 0 1 1 6.4 2.8a4.6 4.6 0 0 0 6.8 6.8z',
  auto: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 2v12M8 5h4.8M8 8h6M8 11h4.8',
  rows: 'M2 3h12v10H2zM4.5 6.5h7M4.5 9.5h7',
  columns: 'M2 3h12v10H2zM8 3v10',
  left: 'M10 3L5 8l5 5',
  right: 'M6 3l5 5-5 5',
  question: 'M5.5 6a2.5 2.5 0 1 1 3.6 2.2C8.3 8.6 8 9 8 10M8 12.8v.2',
  folder: 'M2 4h4l1.5 1.5H14V12.5H2z',
};
export const $ = id => document.getElementById(id);

export function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props))
    k.startsWith('on')
      ? e.addEventListener(k.slice(2), v)
      : k.startsWith('aria-')
        ? e.setAttribute(k, v)
        : v === true
          ? e.setAttribute(k, '')
          : v != null && v !== false && e.setAttribute(k, v);
  e.append(...kids.flat().filter(k => k != null && k !== '' && k !== false));
  return e;
}
export function svg(size, box, paths, cls) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries({
    width: size,
    height: size,
    viewBox: box,
    'aria-hidden': 'true',
    ...(cls && { class: cls }),
  }))
    s.setAttribute(k, v);
  for (const [d, c] of paths) {
    const p = document.createElementNS(s.namespaceURI, 'path');
    p.setAttribute('d', d);
    if (c) p.setAttribute('class', c);
    s.append(p);
  }
  return s;
}
export const icon = (name, size = 13) => svg(size, '0 0 16 16', [[ICONS[name]]]);
export const count = (n, word, many = word + 's') => `${n} ${n === 1 ? word : many}`;

export function age(seconds) {
  const h = Math.max(0, Date.now() / 1000 - seconds) / 3600,
    d = h / 24;
  if (h < 1) return ['now', 4];
  if (d < 1) return [Math.round(h) + 'h', 4];
  if (d < 7) return [Math.round(d) + 'd', 3];
  if (d < 31) return [d < 14 ? Math.round(d) + 'd' : Math.round(d / 7) + 'w', 2];
  return [d < 60 ? Math.round(d / 7) + 'w' : d < 365 ? Math.round(d / 30) + 'mo' : Math.floor(d / 365) + 'y', 1];
}

export const setTitle = (...parts) => {
  document.title = [...parts, 'wipfel'].join(' · ');
};

// Goes from the system's choice to Day to Night. Every page has one, and all of them show the same choice.
const THEMES = { auto: ['system', 'auto'], day: ['Tokyo Night Day', 'sun'], night: ['Tokyo Night', 'moon'] };
function drawTheme(button) {
  const [name, ic] = THEMES[window.wipfelTheme.choice];
  button.replaceChildren(icon(ic, 15));
  button.title = `Theme: ${name}`;
  button.setAttribute('aria-label', button.title);
}
export function themeButton() {
  const button = el('button', {
    class: 'act icon-only theme',
    onclick: () => {
      window.wipfelTheme.next();
      document.querySelectorAll('.theme').forEach(drawTheme);
    },
  });
  drawTheme(button);
  return button;
}
