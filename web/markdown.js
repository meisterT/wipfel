// Turns the Markdown of pull requests and comments into page elements. HTML in it is never used as HTML, only a few tags are understood.
// parse() gives plain [tag, props, ...children], so it can be tested without a page.
import { paint } from './diff-lines.js';
import { el } from './dom.js';
import { highlight } from './highlight.js';

const MAX_DEPTH = 12; // text nested deeper than this is shown as it is
const LIST_ITEM = /^( *)([-*+]|\d{1,9}[.)])( +|$)(.*)$/,
  FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/,
  HEADING = /^ {0,3}#{1,6} +(.*?)[ #]*$/,
  RULE = /^ {0,3}([-*_])( *\1){2,} *$/,
  TABLE_DELIMITER = /^ *\|?( *:?-+:? *\|)+( *:?-+:? *)?$|^ *\|? *:?-+:? *\| *$/;
const TAGS =
  'details|summary|strong|b|em|i|sub|sup|p|div|span|kbd|code|h[1-6]|ul|ol|li|table|thead|tbody|tr|td|th|img|picture|source|center|blockquote|pre|a|ins|u|s|del|hr|font';
const TAG = new RegExp(`</?(?:${TAGS})(?:\\s[^<>]{0,1000})?/?>`, 'gi');
const ENTITY = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  mdash: '—',
  ndash: '–',
  hellip: '…',
};
const toPlainText = s =>
  s
    .replace(TAG, '')
    .replace(/&(?:#(\d{1,6})|(\w{2,6}));/g, (all, n, name) =>
      n && Number(n) > 31 && Number(n) < 0x110000 ? String.fromCodePoint(Number(n)) : (ENTITY[name] ?? all),
    );
const link = (href, ...kids) => ['a', { href, target: '_blank', rel: 'noreferrer' }, ...kids];

const INLINE = new RegExp(
  [
    '(?<ticks>`+)(?<code>[^`](?:[\\s\\S]{0,4000}?[^`])?)\\k<ticks>(?!`)',
    '\\\\(?<escaped>[\\\\`*_{}\\[\\]()#+.!|~<>-])',
    '(?<br><br\\s*/?>)',
    '!\\[(?<alt>[^\\]]{0,500})\\]\\((?<image>[^\\s)]{1,2000})[^)]{0,300}\\)',
    '<img\\s(?<img>[^<>]{0,2000})>',
    '\\[(?<text>(?:[^\\[\\]]|\\[[^\\[\\]]{0,300}\\](?:\\([^()\\s]{0,2000}\\))?){1,1000})\\]\\(<?(?<href>(?:[^\\s()<>]|\\([^\\s()]{0,500}\\)){1,2000})>?(?:\\s+["\'][^"\']{0,300}["\'])?\\)',
    '<a\\s[^<>]{0,500}?href="(?<ahref>[^"<>]{1,2000})"[^<>]{0,500}>(?<atext>[\\s\\S]{0,1000}?)</a>',
    '(?<url>https?://[^\\s<>]{1,2000})',
    '\\*\\*(?<bold>\\S(?:[\\s\\S]{0,2000}?\\S)?)\\*\\*(?!\\*)',
    '(?<!\\w)__(?<bold2>\\S(?:[\\s\\S]{0,2000}?\\S)?)__(?!\\w)',
    '~~(?<gone>\\S(?:[\\s\\S]{0,2000}?\\S)?)~~',
    '\\*(?<em>[^\\s*](?:[^*]{0,2000}?[^\\s*])?)\\*(?!\\*)',
    '(?<!\\w)_(?<em2>[^\\s_](?:[\\s\\S]{0,2000}?[^\\s_])?)_(?!\\w)',
    '(?<![\\w/&#])(?<repo>[\\w.-]{1,100}/[\\w.-]{1,100})?#(?<number>\\d{1,7})\\b',
  ].join('|'),
  'gi',
);

function parseInline(text, ctx, depth = 0) {
  if (depth > MAX_DEPTH) return [text];
  const out = [],
    addText = s => {
      if (s) out.push(toPlainText(s));
    },
    parseInner = s => parseInline(s, ctx, depth + 1),
    pattern = new RegExp(INLINE);
  let from = 0,
    match;
  while ((match = pattern.exec(text))) {
    const groups = match.groups;
    let node,
      extraNodes = [],
      end = match.index + match[0].length;
    if (groups.code != null) node = ['code', {}, groups.code.replace(/^ (.*[^ ].*) $/s, '$1').replace(/\n/g, ' ')];
    else if (groups.escaped) node = groups.escaped;
    else if (groups.br) node = ['br', {}];
    else if (groups.image != null)
      node = /^https?:/i.test(groups.image)
        ? link(groups.image, `Image${groups.alt ? `: ${groups.alt}` : ''}`)
        : groups.alt || 'Image';
    else if (groups.img != null) {
      const src = /\ssrc="(https?:[^"]+)"/i.exec(' ' + groups.img)?.[1],
        alt = /\salt="([^"]*)"/i.exec(' ' + groups.img)?.[1];
      node = src ? link(src, `Image${alt ? `: ${toPlainText(alt)}` : ''}`) : '';
    } else if (groups.text != null || groups.ahref != null) {
      const href = groups.href ?? groups.ahref,
        children = parseInner(groups.text ?? groups.atext);
      if (/^https?:\/\//i.test(href))
        node = link(href, ...children.map(k => (k[0] === 'a' && Array.isArray(k) ? ['span', {}, ...k.slice(2)] : k)));
      else extraNodes = children;
    } else if (groups.url) {
      let url = groups.url.replace(/[.,:;!?'"*_~]+$/, '');
      while (url.endsWith(')') && url.split(')').length > url.split('(').length) url = url.slice(0, -1);
      const reference = ctx.slug && /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/(\d+)$/.exec(url);
      node = link(
        url,
        reference
          ? (reference[1].toLowerCase() === ctx.slug.toLowerCase() ? '' : reference[1]) + '#' + reference[2]
          : url,
      );
      end = match.index + url.length;
    } else if (groups.number) {
      const repo = groups.repo ?? ctx.slug;
      node = repo ? link(`https://github.com/${repo}/issues/${groups.number}`, match[0]) : match[0];
    } else if (groups.gone) node = ['s', {}, ...parseInner(groups.gone)];
    else
      node =
        (groups.bold ?? groups.bold2)
          ? ['strong', {}, ...parseInner(groups.bold ?? groups.bold2)]
          : ['em', {}, ...parseInner(groups.em ?? groups.em2)];
    addText(text.slice(from, match.index));
    if (node) out.push(node);
    out.push(...extraNodes);
    from = pattern.lastIndex = end;
  }
  addText(text.slice(from));
  return out;
}
// GitHub keeps the line breaks of comments
const inlineWithBreaks = (lines, ctx) =>
  parseInline(lines.map(l => l.trim()).join('\n'), ctx).flatMap(k =>
    typeof k === 'string'
      ? k
          .split('\n')
          .flatMap((s, i) => (i ? [['br', {}], s] : [s]))
          .filter(Boolean)
      : [k],
  );
const indent = l => l.length - l.trimStart().length;
const tableCells = l =>
  l
    .trim()
    .replace(/^\||(?<!\\)\|$/g, '')
    .split(/(?<!\\)\|/)
    .map(c => c.trim().replaceAll('\\|', '|'));

function parseBlocks(lines, ctx, depth) {
  if (depth > MAX_DEPTH) return [['p', {}, ...inlineWithBreaks(lines, ctx)]];
  const out = [];
  let i = 0;
  const startsBlock = n =>
    FENCE.test(lines[n]) ||
    HEADING.test(lines[n]) ||
    RULE.test(lines[n]) ||
    /^ {0,3}>/.test(lines[n]) ||
    /^ *<details/i.test(lines[n]) ||
    LIST_ITEM.test(lines[n]);
  while (i < lines.length) {
    const line = lines[i];
    let match;
    if (!line.trim()) {
      i++;
      continue;
    }
    if ((match = FENCE.exec(line))) {
      const end = new RegExp(`^ {0,3}${match[1][0] === '~' ? '~' : '`'}{${match[1].length},}\\s*$`),
        indentation = indent(line),
        code = [];
      i++;
      while (i < lines.length && !end.test(lines[i]))
        (code.push(lines[i].slice(Math.min(indentation, indent(lines[i])))), i++);
      i++;
      if (match[2] === 'suggestion') out.push(['p', { class: 'where' }, 'Suggested change']);
      out.push(['pre', { lang: match[2] === 'suggestion' ? ctx.path : match[2] && `x.${match[2]}` }, code.join('\n')]);
      continue;
    }
    if ((match = HEADING.exec(line))) {
      out.push(['h4', {}, ...parseInline(match[1], ctx)]);
      i++;
      continue;
    }
    if (RULE.test(line)) {
      out.push(['hr', {}]);
      i++;
      continue;
    }
    if (/^ {0,3}>/.test(line)) {
      const inner = [];
      while (i < lines.length && lines[i].trim() && (/^ {0,3}>/.test(lines[i]) || !startsBlock(i)))
        inner.push(lines[i++].replace(/^ {0,3}> ?/, ''));
      out.push(['blockquote', {}, ...parseBlocks(inner, ctx, depth + 1)]);
      continue;
    }
    if (/^ *<details/i.test(line)) {
      const inner = [];
      let open = 0;
      do {
        open += (lines[i].match(/<details/gi)?.length ?? 0) - (lines[i].match(/<\/details>/gi)?.length ?? 0);
        inner.push(lines[i++]);
      } while (open > 0 && i < lines.length);
      const content = inner
          .join('\n')
          .replace(/^ *<details[^>]*>/i, '')
          .replace(/<\/details>\s*$/i, ''),
        head = /<summary[^>]*>([\s\S]*?)<\/summary>/i.exec(content);
      out.push([
        'details',
        {},
        ['summary', {}, ...(head ? parseInline(head[1].trim(), ctx) : ['Details'])],
        ...parseBlocks((head ? content.replace(head[0], '') : content).split('\n'), ctx, depth + 1),
      ]);
      continue;
    }
    if (LIST_ITEM.test(line)) {
      const [node, next] = parseList(lines, i, ctx, depth);
      out.push(node);
      i = next;
      continue;
    }
    if (line.includes('|') && TABLE_DELIMITER.test(lines[i + 1] ?? '')) {
      const head = tableCells(line),
        rows = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) rows.push(tableCells(lines[i++]));
      out.push([
        'div',
        { class: 'scroll' },
        [
          'table',
          {},
          ['thead', {}, ['tr', {}, ...head.map(c => ['th', {}, ...parseInline(c, ctx)])]],
          [
            'tbody',
            {},
            ...rows.map(r => ['tr', {}, ...head.map((_, n) => ['td', {}, ...parseInline(r[n] ?? '', ctx)])]),
          ],
        ],
      ]);
      continue;
    }
    const text = [];
    do text.push(lines[i++]);
    while (i < lines.length && lines[i].trim() && !startsBlock(i));
    const inner = inlineWithBreaks(text, ctx);
    if (inner.some(k => typeof k !== 'string' || k.trim())) out.push(['p', {}, ...inner]);
  }
  return out;
}
function parseList(lines, i, ctx, depth) {
  const kind = match => (/\d/.test(match[2]) ? 'ol' : 'ul'),
    first = LIST_ITEM.exec(lines[i]),
    base = first[1].length,
    tag = kind(first),
    items = [];
  let width = 0;
  while (i < lines.length) {
    const line = lines[i],
      match = LIST_ITEM.exec(line);
    if (match && match[1].length < base + 2) {
      if (match[1].length < base - 1 || kind(match) !== tag) break;
      width = match[1].length + match[2].length + Math.min(match[3].length || 1, 4);
      items.push([match[4]]);
      i++;
    } else if (!line.trim()) {
      let next = i;
      while (next < lines.length && !lines[next].trim()) next++;
      if (
        next < lines.length &&
        (indent(lines[next]) >= base + 2 || (LIST_ITEM.exec(lines[next])?.[1].length ?? -1) === base)
      ) {
        items.at(-1).push('');
        i++;
      } else break;
    } else if (
      indent(line) >= base + 2 ||
      (lines[i - 1].trim() && !FENCE.test(line) && !HEADING.test(line) && !/^ {0,3}>/.test(line))
    ) {
      items.at(-1).push(line.slice(Math.min(width, indent(line))));
      i++;
    } else break;
  }
  const start = parseInt(first[2]);
  return [
    [
      tag,
      tag === 'ol' && start !== 1 ? { start } : {},
      ...items.map(kids => {
        const task = /^\[([ xX])\] +/.exec(kids[0]);
        if (task) kids[0] = kids[0].slice(task[0].length);
        const inside = parseBlocks(kids, ctx, depth + 1),
          flat = inside[0]?.[0] === 'p' ? [...inside[0].slice(2), ...inside.slice(1)] : inside;
        return [
          'li',
          task ? { class: 'task' } : {},
          ...(task
            ? [
                [
                  'input',
                  {
                    type: 'checkbox',
                    disabled: true,
                    checked: task[1] !== ' ',
                    'aria-label': task[1] === ' ' ? 'Open' : 'Done',
                  },
                ],
              ]
            : []),
          ...flat,
        ];
      }),
    ],
    i,
  ];
}

// ctx: { slug } to link #123, and { path } to colour suggested changes.
export function parse(text, ctx = {}) {
  // Hidden comments are left out, but not inside code. One that never ends hides the rest only when it starts a line.
  const seen = text
    .replace(/\r/g, '')
    .replace(
      /(^|\n)( {0,3})(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n {0,3}\3[^\n]*|$)|`[^`\n]+`|(?<=^|\n) {0,3}<!--[\s\S]*?(?:-->|$)|<!--[\s\S]*?-->/g,
      all => (/^ {0,3}<!--/.test(all) ? '' : all),
    );
  return parseBlocks(
    seen.split('\n').map(l => l.replace(/^[ \t]+/, s => s.replaceAll('\t', '    '))),
    ctx,
    0,
  );
}
function toElement(node) {
  if (typeof node === 'string') return node;
  const [tag, props, ...kids] = node;
  if (tag !== 'pre') return el(tag, props, ...kids.map(toElement));
  const lines = kids[0].split('\n'),
    spans = props.lang ? highlight(lines, props.lang) : null;
  return el(
    'pre',
    { tabindex: '0' },
    el('code', {}, ...lines.flatMap((l, n) => [n ? '\n' : '', ...paint(l, spans?.[n])])),
  );
}
export const markdown = (text, ctx) => el('div', { class: 'md' }, ...parse(text, ctx).map(toElement));
