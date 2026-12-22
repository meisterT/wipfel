// Draws the lines of a diff, below each other or side by side.
import { el } from './dom.js';
import { highlight } from './highlight.js';

// `mark` is the part [from, to) that differs from the matching line on the other side.
export function paint(text, spans, mark) {
  if (!spans?.length && !mark) return [text];
  const boundaries = [...new Set([0, text.length, ...(mark ?? []), ...(spans ?? []).flatMap(s => [s[0], s[1]])])].sort(
      (from, to) => from - to,
    ),
    out = [];
  let spanIndex = 0;
  for (let i = 0; i + 1 < boundaries.length; i++) {
    const from = boundaries[i],
      to = boundaries[i + 1];
    while (spans && spanIndex < spans.length && spans[spanIndex][1] <= from) spanIndex++;
    const className = [
      spans?.[spanIndex] && spans[spanIndex][0] <= from ? 't' + spans[spanIndex][2] : '',
      mark && from >= mark[0] && to <= mark[1] ? 'mark' : '',
    ]
      .filter(Boolean)
      .join(' ');
    out.push(className ? el('span', { class: className }, text.slice(from, to)) : text.slice(from, to));
  }
  return out;
}

// Pairs removed lines with the added lines that replaced them, and finds what differs within each pair.
export function markChanges(lines) {
  const marks = new Map();
  for (let start = 0; start < lines.length;) {
    if (lines[start][0] !== '-') {
      start++;
      continue;
    }
    let firstAdded = start;
    while (lines[firstAdded]?.[0] === '-') firstAdded++;
    let end = firstAdded;
    while (lines[end]?.[0] === '+') end++;
    if (end - firstAdded === firstAdded - start)
      for (let n = 0; n < firstAdded - start; n++) {
        const before = lines[start + n].slice(1),
          after = lines[firstAdded + n].slice(1),
          maxLength = Math.min(before.length, after.length);
        let prefix = 0,
          suffix = 0;
        while (prefix < maxLength && before[prefix] === after[prefix]) prefix++;
        while (suffix < maxLength - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix])
          suffix++;
        if (prefix + suffix > Math.max(before.length, after.length) * 0.3) {
          if (before.length - suffix > prefix) marks.set(start + n, [prefix, before.length - suffix]);
          if (after.length - suffix > prefix) marks.set(firstAdded + n, [prefix, after.length - suffix]);
        }
      }
    start = Math.max(end, start + 1);
  }
  return marks;
}

// The old and the new text are read separately, because an opened comment may exist on one side only.
function highlightLines(lines, path, oldPath) {
  const out = new Array(lines.length);
  for (const [skip, name] of [
    ['+', oldPath ?? path],
    ['-', path],
  ]) {
    const indexes = lines.map((l, n) => n).filter(n => lines[n][0] !== skip && lines[n][0] !== '\\');
    highlight(
      indexes.map(n => lines[n].slice(1)),
      name,
    )?.forEach((s, i) => {
      out[indexes[i]] = s;
    });
  }
  return out;
}

// Which old line stands next to which new line: [old index, new index], or null for an empty side.
export function sideBySide(lines) {
  const rows = [];
  for (let i = 0; i < lines.length;) {
    if (lines[i][0] === ' ') {
      rows.push([i, i]);
      i++;
      continue;
    }
    if (lines[i][0] === '\\') {
      rows.push(lines[i - 1]?.[0] === '-' ? [i, null] : lines[i - 1]?.[0] === '+' ? [null, i] : [i, i]);
      i++;
      continue;
    }
    const removed = [],
      added = [];
    // "No newline at end of file" belongs to the line above it
    while (lines[i] && lines[i][0] !== ' ') {
      if (lines[i][0] === '-') removed.push(i);
      else if (lines[i][0] === '+') added.push(i);
      else (lines[i - 1][0] === '-' ? removed : added).push(i);
      i++;
    }
    for (let n = 0; n < Math.max(removed.length, added.length); n++) rows.push([removed[n] ?? null, added[n] ?? null]);
  }
  return rows;
}

const isNew = l => l[0] !== '-' && l[0] !== '\\';
// Shows lines that only differ in whitespace as unchanged. Hunks without other changes are left out.
// `saved` is how many lines count as neither added nor removed any more. `last`: the last hunk is still there.
export function withoutSpace(hunks) {
  const result = [],
    stripSpace = line => line.slice(1).replace(/\s+/g, '');
  let saved = 0,
    lastKept = false;
  for (const hunk of hunks) {
    const lines = [];
    let changed = false;
    for (let i = 0; i < hunk.lines.length;) {
      if (hunk.lines[i][0] === ' ') {
        lines.push(hunk.lines[i++]);
        continue;
      }
      const removed = [],
        added = [],
        noNewline = new Set(); // the entries followed by "No newline at end of file"
      for (let list; hunk.lines[i] && hunk.lines[i][0] !== ' '; i++) {
        const line = hunk.lines[i];
        if (line[0] === '\\') {
          if (list) noNewline.add(list.at(-1));
          continue;
        }
        list = line[0] === '-' ? removed : added;
        list.push({ text: line });
      }
      for (const [oldIndex, newIndex] of alignLines(
        removed.map(entry => stripSpace(entry.text)),
        added.map(entry => stripSpace(entry.text)),
      )) {
        if (oldIndex != null && newIndex != null) {
          lines.push(' ' + added[newIndex].text.slice(1));
          saved++;
        } else {
          changed = true;
          const entry = oldIndex != null ? removed[oldIndex] : added[newIndex];
          lines.push(entry.text);
          if (noNewline.has(entry)) lines.push('\\ No newline at end of file');
        }
      }
    }
    if (changed) result.push({ old: hunk.old, new: hunk.new, title: hunk.title, lines });
    lastKept = changed;
  }
  return { hunks: result, saved, last: lastKept };
}
// Pairs equal entries of two lists in order: [a, b], [a, null] or [null, b]. What was removed comes before what was added.
function alignLines(a, b) {
  const pairs = [];
  let prefix = 0,
    suffix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  )
    suffix++;
  const oldCount = a.length - prefix - suffix,
    newCount = b.length - prefix - suffix;
  for (let oldDone = 0; oldDone < prefix; oldDone++) pairs.push([oldDone, oldDone]);
  let oldDone = 0,
    newDone = 0;
  const addUnmatched = (x, y) => {
    while (oldDone < x) pairs.push([prefix + oldDone++, null]);
    while (newDone < y) pairs.push([null, prefix + newDone++]);
  };
  if (oldCount && newCount && oldCount * newCount <= 4e6) {
    const lengths = Array.from({ length: oldCount + 1 }, () => new Uint16Array(newCount + 1));
    for (let x = oldCount - 1; x >= 0; x--)
      for (let y = newCount - 1; y >= 0; y--)
        lengths[x][y] =
          a[prefix + x] === b[prefix + y] ? lengths[x + 1][y + 1] + 1 : Math.max(lengths[x + 1][y], lengths[x][y + 1]);
    for (let x = 0, y = 0; x < oldCount && y < newCount;)
      if (a[prefix + x] === b[prefix + y]) {
        addUnmatched(x, y);
        pairs.push([prefix + x, prefix + y]);
        oldDone = ++x;
        newDone = ++y;
      } else if (lengths[x + 1][y] >= lengths[x][y + 1]) x++;
      else y++;
  }
  addUnmatched(oldCount, newCount);
  for (let k = suffix; k > 0; k--) pairs.push([a.length - k, b.length - k]);
  return pairs;
}

// How many unchanged lines are hidden above a hunk.
export const hiddenAbove = (hunks, index) =>
  hunks[index].new - (index ? hunks[index - 1].new + hunks[index - 1].lines.filter(isNew).length : 1);
// Adds up to `most` of them to it. When none are left, it becomes one with the hunk above.
export function showAbove(hunks, index, text, limit) {
  const hunk = hunks[index],
    added = Math.min(limit, hiddenAbove(hunks, index));
  hunk.lines.unshift(...text.slice(hunk.new - 1 - added, hunk.new - 1).map(l => ' ' + l));
  hunk.old -= added;
  hunk.new -= added;
  hunk.title = '';
  const above = index && !hiddenAbove(hunks, index) ? hunks[index - 1] : null;
  if (above) {
    above.lines.push(...hunk.lines);
    hunks.splice(index, 1);
  }
  for (const x of [hunk, above]) if (x) x.marks = x.colours = null;
}
export function showBelow(hunks, text, limit) {
  const hunk = hunks.at(-1),
    next = hunk.new - 1 + hunk.lines.filter(isNew).length;
  hunk.lines.push(...text.slice(next, next + limit).map(l => ' ' + l));
  hunk.marks = hunk.colours = null;
  return text.length - next - limit;
}
// git shows three unchanged lines after a change, so fewer than that means the file ends there.
export const endsHere = hunk => {
  let unchanged = 0;
  for (let i = hunk.lines.length - 1; i >= 0 && hunk.lines[i][0] === ' '; i--) unchanged++;
  return unchanged < 3 || hunk.lines.at(-1)[0] === '\\';
};
// The file may have changed since the diff was made, and then its lines do not belong here.
export const matchesFile = (hunks, text) =>
  hunks.every(hunk => {
    let position = hunk.new - 1;
    return hunk.lines.every(l => !isNew(l) || text[position++] === l.slice(1));
  });

const hunkHeading = h => (h.title ? el('span', { class: 'heading' }, h.title) : ' ');
// Where a long line continues side by side: below its own first character, in steps of a tab and not too far in
const indent = line => {
  let width = 0;
  for (const char of line.slice(1)) {
    if (char === ' ') width++;
    else if (char === '\t') width += 4;
    else break;
  }
  return Math.min(24, width - (width % 4));
};
const LINE_CLASS = { '+': ' add', '-': ' del', '\\': ' note' };
// `more` is the button for lines above the hunk. The + and - are drawn by the style sheet, so they are not copied.
export function hunkRows(hunk, file, twoColumns, moreButton = '') {
  hunk.marks ??= markChanges(hunk.lines);
  hunk.colours ??= highlightLines(hunk.lines, file.path, file.from);
  let oldNumber = hunk.old,
    newNumber = hunk.new;
  const numbers = hunk.lines.map(line => [
    line[0] === '+' || line[0] === '\\' ? '' : String(oldNumber++),
    line[0] === '-' || line[0] === '\\' ? '' : String(newNumber++),
  ]);
  const text = index =>
    hunk.lines[index][0] === '\\'
      ? hunk.lines[index].slice(1).trim()
      : [...paint(hunk.lines[index].slice(1), hunk.colours[index], hunk.marks.get(index))];
  const sign = index => (hunk.lines[index][0] === '\\' ? null : hunk.lines[index][0]);
  const isFileStart = !moreButton && !hunk.title && hunk.new <= 1; // the start of the file needs no row of its own
  if (!twoColumns)
    return [
      isFileStart
        ? ''
        : el('div', { class: 'line hunk' }, el('i'), el('i'), el('code', {}, moreButton, hunkHeading(hunk))),
      ...hunk.lines.map((line, index) =>
        el(
          'div',
          { class: 'line' + (LINE_CLASS[line[0]] ?? '') },
          el('i', {}, numbers[index][0]),
          el('i', {}, numbers[index][1]),
          el('code', { 'data-sign': sign(index) }, text(index)),
        ),
      ),
    ].filter(Boolean);
  const sideCells = (index, side) => {
    if (index == null) return [el('i', { class: 'gap' }), el('code', { class: 'gap ' + side })];
    const code = el(
        'code',
        { class: side + (LINE_CLASS[hunk.lines[index][0]] ?? ''), 'data-sign': sign(index) },
        text(index),
      ),
      inner = indent(hunk.lines[index]);
    if (inner) code.style.setProperty('--indent', `${inner}ch`);
    return [el('i', { class: LINE_CLASS[hunk.lines[index][0]] }, numbers[index][side === 'old' ? 0 : 1]), code];
  };
  return [
    isFileStart
      ? ''
      : el('div', { class: 'pair hunk' }, el('i'), el('code', { class: 'wide' }, moreButton, hunkHeading(hunk))),
    ...sideBySide(hunk.lines).map(([o, index]) =>
      el('div', { class: 'pair' }, ...sideCells(o, 'old'), ...sideCells(index, 'new')),
    ),
  ].filter(Boolean);
}
// The drawn row of a line, by its number in the old or the new file.
export function findLine(body, line, side) {
  const column = side === 'old' ? 0 : null,
    wanted = String(line);
  return (
    [...body.children].find(
      r =>
        r.matches('.line, .pair') &&
        r.children[column ?? (r.classList.contains('pair') ? 2 : 1)]?.textContent === wanted,
    ) ?? null
  );
}
