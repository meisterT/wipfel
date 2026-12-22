// Finds what each part of a line of code is, so it can be coloured. No page access here, so it can be tested on its own.
//
// It reads one side of a diff hunk from top to bottom and remembers comments, text blocks and tags that stay open.
// A hunk can start in the middle of something, so this is a good guess and not a parser.
//
// Kinds: c comment, s string, n number or constant, k keyword, t type, f function, p property or key, b built-in or tag, o operator.

const wordSet = words => new Set(words.split(' '));
const CONSTANTS = wordSet(
  'true false null nil none None True False NULL TRUE FALSE undefined NaN nullptr yes no on off',
);
const TYPES = wordSet(
  'int string bool float array mixed void iterable callable object never number boolean any unknown char long short double unsigned signed size_t auto uint8 uint16 uint32 uint64 int8 int16 int32 int64 byte rune error str i32 u32 i64 u64 usize f32 f64',
);
const SELF = wordSet('self parent static this super cls');
const WORDS = {
  php: wordSet(
    'abstract and as break case catch class clone const continue declare default do echo else elseif empty enum extends exit final finally fn for foreach function global goto if implements include include_once instanceof insteadof interface isset list match namespace new or print private protected public readonly require require_once return static switch throw trait try unset use while xor yield from',
  ),
  js: wordSet(
    'as async await break case catch class const continue debugger default delete do else enum export extends finally for from function get if implements import in instanceof interface let new of private protected public readonly return set static super switch throw try type typeof var void while with yield',
  ),
  c: wordSet(
    'break case catch class const constexpr continue default defer delete do else enum explicit export extends extern final finally fn for friend func fun go goto if impl implements import in inline instanceof interface internal let loop map match mod move mut namespace new noexcept operator override package private protected pub public range ref register return select sizeof static struct super switch template throw throws trait try type typedef typename union use using val var virtual volatile where while yield chan crate',
  ),
  py: wordSet(
    'and as assert async await break class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return try while with yield case',
  ),
  sh: wordSet(
    'if then else elif fi for while until do done case esac in function select return exit break continue local export readonly declare set unset shift source trap eval exec ifeq ifneq ifdef ifndef endif define endef include load run',
  ),
  sql: wordSet(
    'select from where and or not in is insert into values update set delete create alter drop table index view primary foreign key references unique join left right inner outer full cross on as order by group having limit offset union all distinct case when then else end exists between like asc desc default if begin commit rollback constraint add column with cascade engine charset',
  ),
  twig: wordSet(
    'if elseif else endif for endfor in block endblock extends include embed endembed macro endmacro set endset import from with only not and or is as apply endapply use form_theme trans endtrans verbatim endverbatim same defined empty even odd',
  ),
  none: new Set(),
};

const STRING = `"(?:\\\\.|[^"\\\\])*(?:"|$)|'(?:\\\\.|[^'\\\\])*(?:'|$)`,
  NUMBER = '\\b(?:0[xXbBoO][\\da-fA-F_]+|\\d[\\d_]*(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)\\w*',
  OPERATOR = '=>|->|[-+*/%=<>!&|^~?]+';
const QUOTED = `(?<=^|[\\s:\\[{,(=])(?:"(?:\\\\.|[^"\\\\])*"|'[^']*')`; // where an apostrophe can also be part of a word
const pattern = (...parts) => new RegExp(parts.filter(Boolean).join('|'), 'gm');
const HEREDOC = { php: /<<<\s*["']?(\w+)["']?/y, sh: /<<-?\s*["']?(\w+)["']?(?!\w)/y };

// open: what starts something that can run over several lines, as [start, end, kind]
const codeLanguage = (words, { line, open = [['/*', '*/', 'c']], strings = STRING, here, variable = '' } = {}) => ({
  words: WORDS[words],
  open,
  here,
  re: pattern(
    line && `(?<c>${line})`,
    open.length && `(?<open>${open.map(o => o[0].replace(/[/*`"'#{}<!-]/g, '\\$&')).join('|')})`,
    here && `(?<here>${here.source})`,
    `(?<s>${strings})`,
    variable && `(?<v>${variable})`,
    `(?<n>${NUMBER})`,
    '(?<w>[A-Za-z_\\u00a0-\\uffff][\\w\\u00a0-\\uffff]*)',
    `(?<o>${OPERATOR})`,
  ),
});
const LANGUAGES = {
  php: codeLanguage('php', { line: '\\/\\/.*|#(?!\\[).*', here: HEREDOC.php, variable: '\\$\\w+' }),
  js: codeLanguage('js', {
    line: '\\/\\/.*',
    open: [
      ['/*', '*/', 'c'],
      ['`', '`', 's'],
    ],
  }),
  c: codeLanguage('c', {
    line: '\\/\\/.*|^\\s*#\\s*(?:include|define|ifdef|ifndef|if|endif|else|elif|pragma|undef|error)\\b(?=)',
  }),
  py: codeLanguage('py', {
    line: '#.*',
    open: [
      ['"""', '"""', 's'],
      ["'''", "'''", 's'],
    ],
    variable: '@[\\w.]+',
  }),
  sh: codeLanguage('sh', {
    line: '(?<=^|\\s)#.*',
    open: [],
    here: HEREDOC.sh,
    variable: '\\$(?:\\{[^}]*\\}|\\([\\w-]+\\)|\\w+|[@#?*!$-])',
  }),
  sql: codeLanguage('sql', { line: '--.*' }),
  twig: codeLanguage('twig', { open: [], variable: '\\|\\s*\\w+' }),
  css: {
    words: WORDS.none,
    open: [['/*', '*/', 'c']],
    re: pattern(
      '(?<open>\\/\\*)',
      `(?<s>${STRING})`,
      '(?<n>#[\\da-fA-F]{3,8}\\b|-?(?<![\\w-])(?:\\d*\\.)?\\d+(?:%|[a-z]+)?)',
      '(?<k>@[\\w-]+|!important)',
      '(?<p>--[\\w-]+|(?<=^|[{;\\s])[a-z-]+(?=\\s*:(?!\\w*[^;{]*\\{)))',
      '(?<t>[.#][A-Za-z_][\\w-]*)',
      '(?<f>[\\w-]+(?=\\())',
    ),
  },
  json: {
    words: WORDS.none,
    open: [],
    re: pattern(
      '(?<p>"(?:\\\\.|[^"\\\\])*"(?=\\s*:))',
      `(?<s>"(?:\\\\.|[^"\\\\])*")`,
      '(?<n>-?\\b\\d[\\d.eE+-]*|\\b(?:true|false|null)\\b)',
    ),
  },
  yaml: {
    words: WORDS.none,
    open: [],
    re: pattern(
      '(?<c>(?<=^|\\s)#.*)',
      '(?<p>(?<=^\\s*(?:-\\s+)*)[\\w./$"\'@][\\w ./$"\'@-]*(?=\\s*:(?:\\s|$)))',
      `(?<s>${QUOTED})`,
      '(?<b>\\$\\{\\{.*?\\}\\}|(?<=\\s)[&*!][\\w!-]+)',
      '(?<n>(?<=[\\s:\\[,])(?:-?\\d[\\d.]*|true|false|null|yes|no|on|off)(?=\\s*(?:$|[,\\]#])))',
    ),
  },
  ini: {
    words: WORDS.none,
    open: [],
    re: pattern(
      '(?<c>(?<=^\\s*|\\s)[#;].*)',
      '(?<t>^\\s*\\[.*\\])',
      '(?<p>^\\s*[\\w.-]+(?=\\s*=))',
      `(?<s>${QUOTED})`,
      `(?<n>${NUMBER})`,
    ),
  },
  md: {
    words: WORDS.none,
    open: [],
    re: pattern(
      '(?<k>^#{1,6} .*)',
      '(?<s>`[^`]+`)',
      '(?<b>\\*\\*[^*]+\\*\\*)',
      '(?<p>\\[[^\\]]*\\](?=\\())',
      '(?<o>^\\s*(?:[-*+]|\\d+\\.)(?=\\s))',
    ),
  },
  rst: {
    words: WORDS.none,
    open: [],
    re: pattern(
      '(?<k>^\\.\\. [\\w-]+::|^([=\\-~^"*+#])\\2{3,}$)',
      '(?<s>``[^`]+``)',
      '(?<b>\\*\\*[^*]+\\*\\*)',
      '(?<p>:[\\w-]+:(?:`[^`]*`)?)',
      '(?<o>^\\s*(?:[-*+]|#\\.)(?=\\s))',
    ),
  },
  html: {
    words: WORDS.none,
    open: [
      ['<!--', '-->', 'c'],
      ['{#', '#}', 'c'],
    ],
    re: pattern(
      '(?<open><!--|\\{#)',
      '(?<enter>\\{\\{-?|\\{%-?)',
      '(?<tag><\\/?[A-Za-z][\\w:.-]*|<[!?]\\w+)',
      '(?<n>&#?\\w+;)',
    ),
  },
  tag: {
    words: WORDS.none,
    open: [],
    re: pattern('(?<enter>\\{\\{-?|\\{%-?)', '(?<leave>[?/]?>)', '(?<quote>"|\')', '(?<p>[\\w:@.-]+)', '(?<o>=)'),
  },
};
// Inside an attribute's quotes, where {{ … }} can appear too
for (const [name, q] of [
  ['double', '"'],
  ['single', "'"],
])
  LANGUAGES[name] = {
    words: WORDS.none,
    open: [],
    re: pattern('(?<enter>\\{\\{-?|\\{%-?)', `(?<leave>${q})`, `(?<s>(?:(?!\\{[{%])[^${q}])+)`),
  };

const BY_NAME = {
  makefile: 'sh',
  dockerfile: 'sh',
  gitignore: 'sh',
  htaccess: 'sh',
  env: 'sh',
  'composer.lock': 'json',
  'symfony.lock': 'json',
};
const BY_EXTENSION = Object.fromEntries(
  Object.entries({
    php: 'php phtml inc',
    js: 'js mjs cjs ts tsx jsx',
    c: 'c cc cpp cxx h hh hpp java go rs kt kts swift cs scala',
    py: 'py pyi',
    sh: 'sh bash zsh bats mk in ac am service fish',
    sql: 'sql',
    css: 'css scss less',
    json: 'json map',
    yaml: 'yml yaml',
    ini: 'ini toml conf cfg properties editorconfig',
    md: 'md markdown',
    rst: 'rst',
    html: 'html htm twig xml svg xsd vue',
  }).flatMap(([lang, ends]) => ends.split(' ').map(e => [e, lang])),
);
export function language(path) {
  let name = path.split('/').pop().toLowerCase().replace(/^\./, '');
  if (BY_NAME[name]) return BY_NAME[name];
  const bare = name.replace(/\.(in|dist|example|template)$/, ''); // config.php.in is PHP
  return BY_EXTENSION[bare.split('.').pop()] ?? BY_NAME[bare] ?? BY_EXTENSION[name.split('.').pop()] ?? null;
}

function classifyWord(lang, text, from, to) {
  const word = text.slice(from, to),
    before = text.slice(Math.max(0, from - 3), from),
    after = text.slice(to).match(/^\s*(\(|::)?/)[1];
  const member = /(?:->|[^.\d]\.|^\.)$/.test(before) && !/\.\.$/.test(before),
    named = member || /::$/.test(before);
  if (word === 'class' && /::$/.test(before)) return 'k';
  if (!named) {
    if (lang.words.has(lang === LANGUAGES.sql ? word.toLowerCase() : word) && !(after === '::')) return 'k';
    if (CONSTANTS.has(word)) return 'n';
    if (SELF.has(word) && lang !== LANGUAGES.sh && lang !== LANGUAGES.sql) return 'b';
    if (TYPES.has(word) && lang !== LANGUAGES.sh && after !== '(') return 't';
  }
  if (lang === LANGUAGES.sh || lang === LANGUAGES.sql) return null;
  if (after === '(') return /^[A-Z]/.test(word) && !named ? 't' : 'f';
  if (/^[A-Z][A-Z\d_]+$/.test(word)) return 'n';
  if (/^[A-Z]/.test(word)) return 't';
  return member ? 'p' : null;
}

// Whether the first line is already inside a comment: its end comes before any beginning.
function startsInside(lang, lines) {
  for (const [start, end, kind] of lang.open) {
    if (start === end) continue;
    for (const line of lines) {
      if (line.includes(start)) break;
      if (line.includes(end) && (line.trimEnd().endsWith(end) || (kind === 'c' && /^\s*\*/.test(line))))
        return { end, kind };
    }
  }
  return null;
}

// For each line, a list of [from, to, kind] in order. `null` when the language is not known.
export function highlight(lines, path) {
  const first = LANGUAGES[language(path)];
  if (!first) return null;
  const modes = [first];
  let open = startsInside(first, lines),
    heredocEnd = null,
    mayStartInComment = !open && first.open.some(opening => opening[0] === '/*');
  return lines.map(text => {
    const spans = [];
    let position = 0;
    const add = (from, to, kind) => {
      if (!kind || to <= from) return;
      const last = spans.at(-1);
      if (last?.[1] === from && last[2] === kind) last[1] = to;
      else spans.push([from, to, kind]);
    };
    if (text.length > 2000) return spans; // minified
    if (mayStartInComment && /^\s*\*(?:\s|\/|$)/.test(text)) {
      add(0, text.length, 'c');
      return spans;
    }
    if (text.trim()) mayStartInComment = false;
    if (heredocEnd) {
      const ends = new RegExp(`^\\s*${heredocEnd}\\b`).exec(text);
      if (!ends) {
        add(0, text.length, 's');
        return spans;
      }
      add(0, ends[0].length, 's');
      position = ends[0].length;
      heredocEnd = null;
    }
    while (position < text.length) {
      if (open) {
        const at = text.indexOf(open.end, position),
          to = at < 0 ? text.length : at + open.end.length;
        add(position, to, open.kind);
        position = to;
        if (at >= 0) open = null;
        continue;
      }
      const lang = modes.at(-1);
      lang.re.lastIndex = position;
      const inner = modes.length > 1 && lang === LANGUAGES.twig ? /-?[%}]\}/g : null;
      let stop = null;
      if (inner) {
        inner.lastIndex = position;
        stop = inner.exec(text);
      }
      const match = lang.re.exec(text);
      if (stop && (!match || stop.index < match.index + match[0].length)) {
        add(stop.index, stop.index + stop[0].length, 'o');
        position = stop.index + stop[0].length;
        modes.pop();
        continue;
      }
      if (!match) break;
      const from = match.index,
        to = from + match[0].length,
        groups = match.groups;
      position = Math.max(to, position + (match[0] ? 0 : 1));
      if (groups.open) {
        const opening = lang.open.find(x => x[0] === match[0]);
        add(from, to, opening[2]);
        open = { end: opening[1], kind: opening[2] };
      } else if (groups.here) {
        add(from, to, 's');
        heredocEnd = match[0].match(/\w+/)[0];
      } else if (groups.enter) {
        add(from, to, 'o');
        modes.push(LANGUAGES.twig);
      } else if (groups.tag) {
        add(from, to, 'b');
        modes.push(LANGUAGES.tag);
      } else if (groups.quote) {
        add(from, to, 's');
        modes.push(groups.quote === '"' ? LANGUAGES.double : LANGUAGES.single);
      } else if (groups.leave) {
        add(from, to, lang === LANGUAGES.tag ? 'b' : 's');
        modes.pop();
      } else if (groups.w) add(from, to, classifyWord(lang, text, from, to));
      else if (groups.v)
        add(
          from,
          to,
          lang === LANGUAGES.php
            ? groups.v === '$this'
              ? 'b'
              : null
            : lang === LANGUAGES.py || lang === LANGUAGES.twig
              ? 'f'
              : 'b',
        );
      else
        add(
          from,
          to,
          Object.keys(groups).find(k => groups[k] != null),
        );
    }
    return spans;
  });
}
