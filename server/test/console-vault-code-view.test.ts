/**
 * The Vault's code view (docs/vault.md, "Code files"): a known code format shows in colour with line numbers, Copy and Wrap lines.
 * The highlighter is run from app.js itself: it escapes every piece of text and adds only <span class>.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
const esc = new Function(js.slice(js.indexOf('const esc = '), js.indexOf('\n', js.indexOf('const esc = '))) + 'return esc;')();
const block = js.slice(js.indexOf('const CODE_MAX = '), js.indexOf('let codeWrap = false;'));
const { codeLinesH, codeLang, CODE_MAX } = new Function('esc', block + 'return { codeLinesH, codeLang, CODE_MAX };')(esc);
const view = (path: string, text: string) => codeLinesH(text, codeLang(path)) as string;
// The text a view shows, as a person reads it: tags gone, entities back.
const shown = (html: string) => html.split('</span><span class="cl">').map((l) => l.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));

describe('the language of a file', () => {
  it.each([
    ['paper.tex', 'latex'], ['acm.cls', 'latex'], ['x.sty', 'latex'], ['plain.bst', 'latex'], ['refs.bib', 'bibtex'], ['a.json', 'json'], ['ci.yml', 'yaml'],
    ['a.yaml', 'yaml'], ['app.mjs', 'javascript'], ['a.tsx', 'typescript'], ['run.py', 'python'], ['go.sh', 'shell'], ['Setup.ps1', 'powershell'],
    ['index.html', 'html'], ['feed.xml', 'xml'], ['site.css', 'css'], ['notes.txt', null], ['README.md', null], ['logo.svg', null],
  ])('%s is %s', (path, lang) => expect(codeLang(path)).toBe(lang));
});

describe('markup in a file stays text', () => {
  it.each([
    ['a.tex', '\\section{x} <script>alert(1)</script> <img src=x onerror=alert(1)>'],
    ['a.html', '<script>alert("x")</script><a href="javascript:alert(1)" onclick=\'y\'>t</a>'],
    ['a.json', '{"k": "<script>alert(1)</script>"}'],
    ['a.txt', '<b>plain</b>'],
  ])('%s', (path, text) => {
    const html = view(path, text);
    expect(html).not.toMatch(/<(?!\/?span\b)[a-z!/]/i); // only span tags
    expect(html).not.toMatch(/<span(?! class="[\w -]*">)/); // and each with only a class
    expect(shown(html).join('\n')).toBe(text);
  });
});

describe('a token sample per language', () => {
  const has = (path: string, text: string, cls: string, token: string) => expect(view(path, text)).toContain(`<span class="${cls}">${esc(token)}</span>`);
  it('LaTeX: comments, commands, environments, arguments and maths', () => {
    const t = '% note\n\\begin{document}\n\\input{sections/intro} with $\\alpha = 0.05$\n\\end{document}';
    has('a.tex', t, 'tk-c', '% note');
    has('a.tex', t, 'tk-cmd', '\\begin');
    has('a.tex', t, 'tk-env', 'document');
    has('a.tex', t, 'tk-arg', 'sections/intro');
    has('a.tex', t, 'tk-math', '$\\alpha = 0.05$');
    has('a.tex', t, 'tk-br', '{');
  });
  it('BibTeX: entry types, keys, fields and values', () => {
    const t = '@article{ada2024,\n  title = {A {B} title},\n  year = 2024,\n}';
    has('a.bib', t, 'tk-kw', '@article');
    has('a.bib', t, 'tk-env', 'ada2024');
    has('a.bib', t, 'tk-attr', 'title');
    has('a.bib', t, 'tk-str', '{A {B} title}');
    has('a.bib', t, 'tk-str', '2024');
  });
  it('JSON: keys, strings, numbers and keywords', () => {
    const t = '{"name": "x", "n": -1.5e3, "on": true, "none": null}';
    has('a.json', t, 'tk-attr', '"name"');
    has('a.json', t, 'tk-str', '"x"');
    has('a.json', t, 'tk-num', '-1.5e3');
    has('a.json', t, 'tk-kw', 'true');
    has('a.json', t, 'tk-kw', 'null');
  });
  it('YAML: keys, comments, strings and keywords, and a # inside a value is not a comment', () => {
    const t = 'key: "v" # note\ncolour: a#b\non: yes';
    has('a.yml', t, 'tk-attr', 'key');
    has('a.yml', t, 'tk-c', '# note');
    has('a.yml', t, 'tk-str', '"v"');
    has('a.yml', t, 'tk-kw', 'yes');
    expect(view('a.yml', t)).not.toContain('tk-c">#b');
  });
  it('JavaScript and TypeScript: comments, strings, template strings, numbers and keywords', () => {
    const t = 'const x = 1; // note\n/* block */ return `t ${x}` + "s";';
    for (const p of ['a.js', 'a.ts']) {
      has(p, t, 'tk-kw', 'const');
      has(p, t, 'tk-c', '// note');
      has(p, t, 'tk-c', '/* block */');
      has(p, t, 'tk-str', '`t ${x}`');
      has(p, t, 'tk-num', '1');
    }
  });
  it('Python: comments, docstrings, strings, decorators, numbers and keywords', () => {
    const t = '"""Doc."""\n@cached\ndef f(x=10):  # note\n    return None if x else f"s"';
    has('a.py', t, 'tk-str', '"""Doc."""');
    has('a.py', t, 'tk-attr', '@cached');
    has('a.py', t, 'tk-kw', 'def');
    has('a.py', t, 'tk-num', '10');
    has('a.py', t, 'tk-c', '# note');
    has('a.py', t, 'tk-str', 'f"s"');
  });
  it('shell: comments, strings, variables and keywords', () => {
    const t = 'if [ -f "$HOME/x" ]; then echo ${A}; fi # note';
    has('a.sh', t, 'tk-kw', 'if');
    has('a.sh', t, 'tk-str', '"$HOME/x"');
    has('a.sh', t, 'tk-attr', '${A}');
    has('a.sh', t, 'tk-c', '# note');
  });
  it('PowerShell: comments, strings, variables, cmdlets and operators', () => {
    const t = '<# block #>\n$x = Get-Item "a" -eq 1 # note';
    has('a.ps1', t, 'tk-c', '<# block #>');
    has('a.ps1', t, 'tk-attr', '$x');
    has('a.ps1', t, 'tk-cmd', 'Get-Item');
    has('a.ps1', t, 'tk-str', '"a"');
    has('a.ps1', t, 'tk-kw', '-eq');
  });
  it('HTML and XML: tags, attributes, values and comments, shown as source', () => {
    const t = '<!-- note --><a href="x" data-y=\'z\'>t</a>';
    for (const p of ['a.html', 'a.xml']) {
      has(p, t, 'tk-c', '<!-- note -->');
      has(p, t, 'tk-tag', '<a');
      has(p, t, 'tk-attr', 'href');
      has(p, t, 'tk-str', '"x"');
      has(p, t, 'tk-tag', '</a');
    }
    has('a.xml', '<?xml version="1.0"?><r/>', 'tk-kw', '<?xml version="1.0"?>');
  });
  it('CSS: comments, at-rules, properties, numbers and colours', () => {
    const t = '@media (x) { a:hover { color: #fff; margin: 2px; } } /* note */';
    has('a.css', t, 'tk-kw', '@media');
    has('a.css', t, 'tk-attr', 'color');
    has('a.css', t, 'tk-num', '#fff');
    has('a.css', t, 'tk-num', '2px');
    has('a.css', t, 'tk-c', '/* note */');
    expect(view('a.css', t)).not.toContain('tk-attr">a<'); // a selector's :hover is not a property
  });
});

describe('lines', () => {
  it('numbers every line, keeps a token that runs across lines inside each line, and drops only the last line end', () => {
    const html = view('a.js', 'a\n/* one\ntwo */\n\nb\n');
    expect(html.match(/<span class="cl">/g)).toHaveLength(5);
    expect(html).toContain('<span class="cl"><span class="tk-c">/* one</span></span><span class="cl"><span class="tk-c">two */</span></span><span class="cl"></span>');
    expect(shown(view('a.tex', 'x\r\ny'))).toEqual(['x', 'y']);
  });
  it('shows a file over about 200 KB as plain numbered lines', () => {
    expect(CODE_MAX).toBe(200000);
    const big = '% c\n' + 'x'.repeat(CODE_MAX);
    const html = view('a.tex', big);
    expect(html).not.toContain('tk-');
    expect(html.match(/<span class="cl">/g)).toHaveLength(2);
  });
  it('puts the number in ::before, which is never selected or copied, and copies the lines joined with line ends', () => {
    expect(css).toContain('.code-view .cl::before{content:counter(cl);');
    expect(css).toContain('user-select:none');
    expect(js).toContain("navigator.clipboard.writeText($$('.cl', pre).map((l) => l.textContent).join('\\n'))");
  });
});

describe('the view', () => {
  it('is used by the operator Vault and the member file page for a known format, with the chip, Copy and Wrap lines', () => {
    expect(js).toContain('const lang = !md && preview?.preview ? codeLang(state.path) : null;');
    expect(js).toContain('const src = lang ? codeViewH(preview.preview.content, lang) : preview?.preview ?');
    expect(js).toContain("${lang ? codeBarH(lang) : ''}");
    expect(js).toContain('codeLang(f.path) ? `<div class="code-bar">${codeBarH(codeLang(f.path))}</div>${codeViewH(pv.content, codeLang(f.path))}`');
    expect(js).toContain('<span class="pill p-idle code-lang">${esc(CODE_LANGS[lang][0])}</span>');
    expect(js).toContain('data-code-copy>${ic(\'copy\')}Copy</button>');
    expect(js).toContain('data-code-wrap aria-pressed="${codeWrap}">Wrap lines</button>');
  });
  it('keeps "Show the whole file" for a long file', () => {
    expect(js).toContain("+ src + (preview.preview.truncated ? vaultMoreBtn('vaWhole')");
  });
  it('remembers Wrap lines in this browser and applies it to every code view', () => {
    expect(js).toContain("codeWrap = localStorage.getItem('ah-code-wrap') === '1';");
    expect(js).toContain("localStorage.setItem('ah-code-wrap', codeWrap ? '1' : '0');");
    expect(css).toContain('.vault-preview.code-view.wrap{white-space:pre-wrap;overflow-wrap:anywhere}');
  });
  it('colours tokens with the console text tokens, which hold their contrast in light and dark', () => {
    for (const rule of ['.code-view .tk-c{color:var(--faint);font-style:italic}', '.code-view :is(.tk-cmd,.tk-kw,.tk-tag){color:var(--accent-t)}',
      '.code-view :is(.tk-env,.tk-str){color:var(--ok-t)}', '.code-view :is(.tk-arg,.tk-attr){color:var(--info-t)}', '.code-view :is(.tk-math,.tk-num){color:var(--warn-t)}']) expect(css).toContain(rule);
  });
});
