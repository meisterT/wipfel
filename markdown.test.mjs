import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from './web/markdown.js';

// Written like HTML, which is easier to compare.
const html = (text, ctx) =>
  parse(text, ctx)
    .map(function show(n) {
      if (typeof n === 'string') return n;
      const [tag, p, ...kids] = n;
      const { target, rel, ...props } = p;
      return `<${tag}${Object.entries(props)
        .filter(([, v]) => v !== false && v != null)
        .map(([k, v]) => ` ${k}=${v}`)
        .join('')}>${kids.map(show).join('')}</${tag}>`;
    })
    .join('');

test('text, code and links', () => {
  assert.equal(
    html('# Why ##\nIt is **very *odd***, `a  *b*` and ~~gone~~.\nNext_line_here'),
    '<h4>Why</h4><p>It is <strong>very <em>odd</em></strong>, <code>a  *b*</code> and <s>gone</s>.<br></br>Next_line_here</p>',
  );
  assert.equal(
    html('See [the *docs*](https://x.org/a_(b)) or https://x.org/c_d_e. (https://x.org/f)'),
    '<p>See <a href=https://x.org/a_(b)>the <em>docs</em></a> or <a href=https://x.org/c_d_e>https://x.org/c_d_e</a>. (<a href=https://x.org/f>https://x.org/f</a>)</p>',
  );
  assert.equal(
    html('Fixes #12, a/b#3, https://github.com/Me/App/pull/4 &lt;b&gt; &#35;5', { slug: 'me/app' }),
    '<p>Fixes <a href=https://github.com/me/app/issues/12>#12</a>, <a href=https://github.com/a/b/issues/3>a/b#3</a>, <a href=https://github.com/Me/App/pull/4>#4</a> <b> #5</p>',
  );
  assert.equal(
    html('```php\nif (1) {\n\n  // <!-- stays -->\n}\n```\n<!-- hidden\n\nstill -->after'),
    '<pre lang=x.php>if (1) {\n\n  // <!-- stays -->\n}</pre><p>after</p>',
  );
  assert.equal(
    html('```suggestion\n$a = 1;\n```', { path: 'src/a.php' }),
    '<p class=where>Suggested change</p><pre lang=src/a.php>$a = 1;</pre>',
  );
});
test('hidden comments', () => {
  assert.equal(html('a <!-- x --> b `<!-- y -->`'), '<p>a  b <code><!-- y --></code></p>');
  assert.equal(html('Text like <!--<x> stays'), '<p>Text like <!--<x> stays</p>');
  assert.equal(html('a\n\n<!-- never\n\nends'), '<p>a</p>');
});
test('lists, tasks, quotes, tables and details', () => {
  assert.equal(
    html('Intro:\n- one\n  more\n- two\n  - deep\n\n    text\n3. three\n4. four\n\nend'),
    '<p>Intro:</p><ul><li>one<br></br>more</li><li>two<ul><li>deep<p>text</p></li></ul></li></ul><ol start=3><li>three</li><li>four</li></ol><p>end</p>',
  );
  assert.equal(
    html('* [x] done\n* [ ] open'),
    '<ul><li class=task><input type=checkbox disabled=true checked=true aria-label=Done></input>done</li><li class=task><input type=checkbox disabled=true aria-label=Open></input>open</li></ul>',
  );
  assert.equal(
    html('> a\n> > b\n\n---'),
    '<blockquote><p>a</p><blockquote><p>b</p></blockquote></blockquote><hr></hr>',
  );
  assert.equal(
    html('| A | B |\n|---|:-:|\n| `x` | y \\| z |\n| only |'),
    '<div class=scroll><table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td><code>x</code></td><td>y | z</td></tr><tr><td>only</td><td></td></tr></tbody></table></div>',
  );
  assert.equal(
    html('<details>\n<summary><b>Log</b></summary>\n\n- x\n</details>\nafter'),
    '<details><summary>Log</summary><ul><li>x</li></ul></details><p>after</p>',
  );
});
test('nothing in it can run or lead somewhere odd', () => {
  assert.equal(
    html(
      '<script>alert(1)</script> [x](javascript:alert(1)) <img src="javascript:1" onerror="x"> <a href="data:x">y</a>',
    ),
    '<p><script>alert(1)</script> x  y</p>',
  ); // text, not elements
  const tags = new Set();
  (function walk(n) {
    if (Array.isArray(n)) {
      tags.add(n[0]);
      n.slice(2).forEach(walk);
    }
  })(['root', {}, ...parse('<script>a</script><iframe src="https://x.org"></iframe><style>b</style>')]);
  assert.deepEqual(
    [...tags].filter(t => ['script', 'iframe', 'style', 'img', 'object'].includes(t)),
    [],
  );
});
test('stays fast on odd input', () => {
  for (const s of [
    '[',
    '**a ',
    '`',
    '<details>\n',
    '> ',
    '- ',
    '![',
    '_a ',
    '<a ',
    '||\n|-|\n',
    '<!--',
    '(((',
    '~~x',
    'https://x.org/(',
    '  - a\n',
  ]) {
    const start = performance.now();
    parse(s.repeat(20_000 / s.length));
    const ms = performance.now() - start;
    assert.ok(ms < 1500, `${JSON.stringify(s)} took ${ms} ms`);
  }
});
