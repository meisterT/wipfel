import test from 'node:test';
import assert from 'node:assert/strict';
import { highlight, language } from './web/highlight.js';
import {
  sideBySide,
  withoutSpace,
  hiddenAbove,
  showAbove,
  showBelow,
  endsHere,
  matchesFile,
} from './web/diff-lines.js';

// Shows the coloured parts as kind:text, which is easier to read than positions.
const show = (path, ...lines) =>
  highlight(lines, path).map((spans, i) => spans.map(([a, b, k]) => `${k}:${lines[i].slice(a, b)}`).join(' '));

test('knows languages by name and ending', () => {
  assert.deepEqual(
    [
      'a/b.php',
      'x.html.twig',
      'Makefile',
      'config.php.in',
      'create_cgroups.in',
      '.gitignore',
      'composer.lock',
      'a.tsv',
      'LICENSE',
    ].map(language),
    ['php', 'html', 'sh', 'php', 'sh', 'sh', 'json', null, null],
  );
  assert.equal(highlight(['if'], 'LICENSE'), null);
});
test('PHP', () => {
  assert.deepEqual(
    show(
      'a.php',
      '#[Route("/x")]',
      'public function get(?int $id): Response // why',
      '    return $this->em->find(Foo::class, self::MAX_ID, 1.5) ?? null; # "no"',
      "$a = 'it\\'s // not';",
    ),
    [
      't:Route s:"/x"',
      'k:public k:function f:get o:? t:int t:Response c:// why',
      'k:return b:$this o:-> p:em o:-> f:find t:Foo k:class b:self n:MAX_ID n:1.5 o:?? n:null c:# "no"',
      "o:= s:'it\\'s // not'",
    ],
  );
});
test('comments and text blocks that stay open', () => {
  assert.deepEqual(show('a.php', '/* one', ' if two */ if', '$x = <<<SQL', '  SELECT 1', '  SQL;', 'return'), [
    'c:/* one',
    'c: if two */ k:if',
    'o:= s:<<<SQL',
    's:  SELECT 1',
    's:  SQL',
    'k:return',
  ]);
  assert.deepEqual(show('a.php', '   * return the if', '   */', 'return'), [
    'c:   * return the if',
    'c:   */',
    'k:return',
  ]);
  assert.deepEqual(show('a.php', '   * return the if', '   * more'), ['c:   * return the if', 'c:   * more']);
  assert.deepEqual(show('a.js', '$x = "*/5 * * * *";', 'return `a', 'if`'), [
    'o:= s:"*/5 * * * *"',
    'k:return s:`a',
    's:if`',
  ]);
  assert.deepEqual(show('a.sh', 'cat <<EOF # x', "it's", 'EOF', 'fi'), ['s:<<EOF c:# x', "s:it's", 's:EOF', 'k:fi']);
});
test('templates, data and scripts', () => {
  assert.deepEqual(
    show('a.html.twig', "<a class=\"x {{ y|e }}\" href='z'>don't if {% if a is not null %}</a> {# if", 'x #} b'),
    [
      'b:<a p:class o:= s:"x  o:{{ f:|e o:}} s:" p:href o:= s:\'z\' b:> o:{% k:if k:is k:not n:null o:%} b:</a> c:{# if',
      'c:x #}',
    ],
  );
  assert.deepEqual(show('a.yml', "- name: don't # no", '  run: "x"', '  on: true'), [
    'p:name c:# no',
    'p:run s:"x"',
    'p:on n:true',
  ]);
  assert.deepEqual(show('a.json', '"a": ["b", 1, true]'), ['p:"a" s:"b" n:1 n:true']);
  assert.deepEqual(show('a.sh', 'if [ "$x" ]; then echo ${y} # z'), ['k:if s:"$x" k:then b:${y} c:# z']);
  assert.deepEqual(show('a.css', '.row > a { color: #fff; margin: 0 4px } /* x'), [
    't:.row p:color n:#fff p:margin n:0 n:4px c:/* x',
  ]);
  assert.deepEqual(show('a.py', "@app.route('/')", 'def f(x): return None'), [
    "f:@app.route s:'/'",
    'k:def f:f k:return n:None',
  ]);
});
test('never loses or doubles text, and stays fast on odd input', () => {
  const odd = [
      '"'.repeat(1500),
      '\\'.repeat(1500),
      'a.'.repeat(700),
      '{{'.repeat(700),
      '<a '.repeat(500),
      '/*'.repeat(700),
      ' '.repeat(1900),
      '-'.repeat(1900),
      'x'.repeat(5000),
      '',
    ],
    started = Date.now();
  for (const path of [
    'a.php',
    'a.js',
    'a.cc',
    'a.py',
    'a.sh',
    'a.sql',
    'a.css',
    'a.json',
    'a.yml',
    'a.ini',
    'a.md',
    'a.rst',
    'a.twig',
  ])
    for (const order of [odd, [...odd].reverse()])
      highlight(order, path).forEach((spans, i) => {
        let end = 0;
        for (const [a, b] of spans) {
          assert.ok(a >= end && b > a && b <= order[i].length, `${path} line ${i}`);
          end = b;
        }
      });
  assert.ok(Date.now() - started < 3000, `${Date.now() - started} ms`);
});
test('puts replaced lines next to each other', () => {
  assert.deepEqual(sideBySide([' a', '-b', '-c', '+d', ' e', '+f']), [
    [0, 0],
    [1, 3],
    [2, null],
    [4, 4],
    [null, 5],
  ]);
  assert.deepEqual(sideBySide(['-a', '\\ No newline', '+b', '\\ No newline']), [
    [0, 2],
    [1, 3],
  ]);
});
test('ignores whitespace, and shows more lines around a change', () => {
  const h = { old: 5, new: 5, title: 'f', lines: [' a', '-  b', '-c', '-gone', '+b', '+new', '+c ', ' d'] },
    only = { old: 20, new: 20, title: '', lines: ['-x', '+ x'] };
  const { hunks, saved } = withoutSpace([h, only]);
  assert.deepEqual([hunks.length, saved, hunks[0].lines], [1, 3, [' a', ' b', '+new', ' c ', '-gone', ' d']]);
  assert.deepEqual(withoutSpace([{ old: 1, new: 1, lines: ['-a', '\\ No newline', '+a'] }]).hunks, []);
  const end = '\\ No newline at end of file';
  assert.deepEqual(withoutSpace([{ old: 1, new: 1, lines: ['-a', '-b', end, '+c', '+ b'] }]).hunks[0].lines, [
    '-a',
    '+c',
    '  b',
  ]);
  assert.deepEqual(withoutSpace([{ old: 1, new: 1, lines: ['-a', '-a', end, '+c'] }]).hunks[0].lines, [
    '-a',
    '-a',
    end,
    '+c',
  ]);
  assert.deepEqual([withoutSpace([h, only]).last, withoutSpace([only, h]).last], [false, true]);
  // a file of 30 lines, with changes in lines 10 and 20
  const text = Array.from({ length: 30 }, (_, i) => `l${i + 1}`),
    part = n => ({
      old: n - 3,
      new: n - 3,
      title: 't',
      lines: [-3, -2, -1]
        .map(k => ` l${n + k}`)
        .concat(
          `-old${n}`,
          `+l${n}`,
          [1, 2, 3].map(k => ` l${n + k}`),
        ),
    });
  const two = [part(10), part(20)];
  assert.deepEqual(
    [
      hiddenAbove(two, 0),
      hiddenAbove(two, 1),
      matchesFile(two, text),
      matchesFile(two, text.slice(1)),
      endsHere(two[1]),
    ],
    [6, 3, true, false, false],
  );
  showAbove(two, 0, text, 4);
  assert.deepEqual([two[0].new, two[0].old, two[0].lines[0], hiddenAbove(two, 0)], [3, 3, ' l3', 2]);
  showAbove(two, 1, text, 20);
  assert.equal(two.length, 1);
  assert.ok(matchesFile(two, text));
  assert.equal(two[0].lines.length, 23);
  assert.equal(showBelow(two, text, 5), 2);
  assert.equal(showBelow(two, text, 5), -3);
  assert.ok(matchesFile(two, text));
  assert.equal(two[0].lines.at(-1), ' l30');
});
