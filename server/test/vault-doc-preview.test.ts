/**
 * Word and RTF files in the Vault (docs/vault.md, "Word and RTF files"): the hub turns them into a small safe structure, the console
 * builds the page from it with every piece of text escaped, and a file the hub cannot read opens only as a download.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin, ADMIN_PASSWORD } from './hub.js';
import { docPreview, docKind, DocError, DOCX_ENTRIES_MAX, DOCX_UNPACKED_MAX, DOCX_PART_MAX, type DocBlock } from '../src/vault/docText.js';
import { SAMPLE_RTF, docx, p, r, tbl, zip } from './docFixture.js';

const rtf = (body: string, limit = 1e6) => docPreview('rtf', Buffer.from(body, 'latin1'), limit);
const text = (blocks: DocBlock[]) => blocks.map((b) => (b.t === 'table' ? b.rows.flat(2) : b.runs).map((x) => ('text' in x ? x.text : '\n')).join('')).join('\n');
const U = '\\u';

describe('RTF', () => {
  const doc = rtf(SAMPLE_RTF);
  it('keeps paragraphs, a heading, line breaks and bold, italic and underline', () => {
    expect(doc.kind).toBe('rtf');
    expect(doc.blocks[0]).toEqual({ t: 'h1', runs: [{ text: 'Weekly update', b: true }] });
    expect(doc.blocks[1]).toEqual({ t: 'p', runs: [{ text: 'Hello team,' }, { br: true }, { text: 'this is a ' }, { text: 'sample', i: true }, { text: ' message with ' },
      { text: 'underlined', u: true }, { text: ', ' }, { text: 'bold', b: true }, { text: ' and coloured text.' }] });
  });
  it('decodes escapes: braces, backslash, code page bytes, \\u with its fallback skipped, surrogate pairs and named characters', () => {
    expect(text([doc.blocks[2]!])).toBe('Escapes: {braces}, a back\\slash, café, €20 and 🚀, a dash – and “quotes”.');
    expect(text(rtf(`{\\rtf1\\uc2 a${U}8364 ??b\\'e9\\par}`).blocks)).toBe('a€bé');
  });
  it('skips \\u fallbacks by the current \\uc count, including a \\\'xx fallback', () => {
    expect(text(rtf(`{\\rtf1\\uc1 x${U}233\\'e9y\\par}`).blocks)).toBe('xéy');
    expect(text(rtf(`{\\rtf1\\uc2 x${U}233??y\\par}`).blocks)).toBe('xéy');
    expect(text(rtf(`{\\rtf1\\uc0 x${U}233?y\\par}`).blocks)).toBe('xé?y');
  });
  it('reads a numbered list and a table', () => {
    expect(doc.blocks.filter((b) => b.t === 'li')).toEqual([
      { t: 'li', ordered: true, level: 0, runs: [{ text: 'First point' }] }, { t: 'li', ordered: true, level: 0, runs: [{ text: 'Second point' }] }]);
    expect(doc.blocks.find((b) => b.t === 'table')).toEqual({ t: 'table', rows: [[[{ text: 'Item' }], [{ text: 'Owner' }]], [[{ text: 'Draft' }], [{ text: 'Ada Example' }]]] });
    expect(rtf('{\\rtf1{\\listtext\\bullet\\tab}\\pard\\ls1 dot\\par}').blocks[0]).toMatchObject({ t: 'li', ordered: false });
  });
  it('drops fonts, colours, pictures, field instructions, document info and unknown \\* groups, keeping a field\'s shown text', () => {
    const all = JSON.stringify(doc.blocks);
    for (const gone of ['Calibri', 'Consolas', 'red255', 'Riched20', 'wmetafile', '0102030405', 'HYPERLINK', 'https://example.com']) expect(all).not.toContain(gone);
    expect(all).toContain('example link');
    expect(text(rtf('{\\rtf1{\\info{\\title Secret title}{\\author Someone}}{\\*\\unknowndest hidden}shown\\par}').blocks)).toBe('shown');
  });
  it('keeps HTML and script as plain text', () => {
    expect(text(doc.blocks)).toContain('<script>alert(1)</script> stays text.');
  });
  it('refuses a file that is not RTF and one nested too deep', () => {
    expect(() => rtf('hello')).toThrow(DocError);
    expect(() => rtf('{\\rtf1' + '{'.repeat(500) + 'x' + '}'.repeat(500) + '}')).toThrow(DocError);
  });
  it('cuts a long file after the limit and says so', () => {
    const long = rtf('{\\rtf1' + Array.from({ length: 200 }, (_, i) => `Paragraph ${i} with some words.\\par`).join('') + '}', 500);
    expect(long.truncated).toBe(true);
    expect(long.blocks.length).toBeLessThan(30);
    expect(rtf(SAMPLE_RTF).truncated).toBe(false);
  });
});

describe('Word (.docx)', () => {
  const file = docx(
    p(r('Report'), { style: 'Title' }) + p(r('Goals'), { style: 'Heading1' }) + p(r('Sub'), { style: 'Heading2' })
    + p(r('Plain ') + r('bold', { b: true }) + r('it', { i: true }) + r('ul', { u: true }) + r(' <script>alert(1)</script> & <b>x</b>'))
    + p(r('dot'), { num: [1, 0] }) + p(r('inner'), { num: [1, 1] }) + p(r('first'), { num: [2, 0] })
    + tbl([['Step', 'Owner'], ['Parser', 'Ada Example']])
    + '<w:p><w:r><w:t>a</w:t></w:r><w:r><w:br/></w:r><w:r><w:t>b</w:t></w:r><w:r><w:drawing><w:t>in a drawing</w:t></w:drawing></w:r><w:del><w:r><w:delText>deleted</w:delText></w:r></w:del>'
    + '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>HYPERLINK "https://example.com"</w:instrText></w:r><w:r><w:t>link</w:t></w:r></w:p>',
  );
  const doc = docPreview('docx', file, 1e6);
  it('reads headings, marks, lists and a table', () => {
    expect(doc.blocks.slice(0, 3)).toEqual([{ t: 'h1', runs: [{ text: 'Report' }] }, { t: 'h1', runs: [{ text: 'Goals' }] }, { t: 'h2', runs: [{ text: 'Sub' }] }]);
    expect(doc.blocks[3]).toEqual({ t: 'p', runs: [{ text: 'Plain ' }, { text: 'bold', b: true }, { text: 'it', i: true }, { text: 'ul', u: true }, { text: ' <script>alert(1)</script> & <b>x</b>' }] });
    expect(doc.blocks.slice(4, 7)).toEqual([{ t: 'li', ordered: false, level: 0, runs: [{ text: 'dot' }] }, { t: 'li', ordered: false, level: 1, runs: [{ text: 'inner' }] },
      { t: 'li', ordered: true, level: 0, runs: [{ text: 'first' }] }]);
    expect(doc.blocks[7]).toEqual({ t: 'table', rows: [[[{ text: 'Step' }], [{ text: 'Owner' }]], [[{ text: 'Parser' }], [{ text: 'Ada Example' }]]] });
  });
  it('keeps line breaks and drops drawings, deleted text and field instructions, and the fonts and colours of runs', () => {
    expect(doc.blocks[8]).toEqual({ t: 'p', runs: [{ text: 'a' }, { br: true }, { text: 'blink' }] });
    expect(JSON.stringify(doc.blocks)).not.toMatch(/Comic|FF0000|drawing|deleted|HYPERLINK/);
  });
  it('knows the kinds by extension', () => {
    expect([docKind('a.DOCX'), docKind('b.rtf'), docKind('c.doc'), docKind('d.txt')]).toEqual(['docx', 'rtf', null, null]);
  });
});

describe('a .docx that could be a zip bomb, or is not readable', () => {
  const body = docx(p(r('x')));
  it('refuses more entries than the cap', () => {
    const many: Record<string, string> = { 'word/document.xml': '<w:document/>' };
    for (let i = 0; i <= DOCX_ENTRIES_MAX; i++) many[`x/${i}`] = '';
    expect(() => docPreview('docx', zip(many), 1e6)).toThrow(/too many entries/);
  });
  it('refuses entries that together declare more than the cap', () => {
    expect(() => docPreview('docx', zip({ 'word/document.xml': '<w:document/>', a: 'x', b: 'x' }, { declare: { a: DOCX_UNPACKED_MAX, b: 10 } }), 1e6)).toThrow(/unpacks too large/);
  });
  it('stops inflating at the cap when a part lies about its size', () => {
    const huge = Buffer.alloc(DOCX_PART_MAX + 1024, 0x20);
    expect(deflateRawSync(huge).length).toBeLessThan(100_000);
    expect(() => docPreview('docx', zip({ 'word/document.xml': huge }, { declare: { 'word/document.xml': 100 } }), 1e6)).toThrow(DocError);
  });
  it('refuses a password-protected file, a damaged one and one with no document part', () => {
    expect(() => docPreview('docx', Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(600)]), 1e6)).toThrow(/password-protected/);
    expect(() => docPreview('docx', zip({ 'word/document.xml': '<w:document/>' }, { flags: 1 }), 1e6)).toThrow(/password-protected/);
    expect(() => docPreview('docx', Buffer.from('PK\x03\x04 not a zip'), 1e6)).toThrow(DocError);
    expect(() => docPreview('docx', body.subarray(0, body.length - 30), 1e6)).toThrow();
    expect(() => docPreview('docx', zip({ 'word/other.xml': 'x' }), 1e6)).toThrow(/no document part/);
  });
});

describe('the preview API', () => {
  let app: App, base = '', admin: { cookie: string };
  const put = (dir: string, rel: string, bytes: Buffer | string) => { const abs = join(dir, ...rel.split('/')); mkdirSync(join(abs, '..'), { recursive: true }); writeFileSync(abs, bytes); };
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ahdoc-')), vault = join(dir, 'vault');
    mkdirSync(vault, { recursive: true });
    put(vault, 'Docs/Emails.rtf', Buffer.from(SAMPLE_RTF, 'latin1'));
    put(vault, 'Docs/Report.docx', docx(p(r('Report'), { style: 'Title' }) + tbl([['a', 'b']])));
    put(vault, 'Docs/Damaged.docx', 'PK\x03\x04 broken');
    put(vault, 'Docs/Bomb.docx', zip({ 'word/document.xml': Buffer.alloc(DOCX_PART_MAX + 1024, 0x20) }, { declare: { 'word/document.xml': 100 } }));
    app = await buildApp(testConfig(dir));
    await app.store.ready;
    await app.fastify.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
    admin = await adminLogin(base, 'admin', ADMIN_PASSWORD);
  });
  afterAll(async () => { await app?.close(); });
  const preview = async (rel: string) => (await fetch(`${base}/api/vault/preview?path=${encodeURIComponent('/vault/' + rel)}`, { headers: { cookie: admin.cookie } })).json() as Promise<any>;
  it('sends an RTF or Word file as its structure, never as text or markup', async () => {
    const e = await preview('Docs/Emails.rtf');
    expect(e.preview).toBeNull();
    expect(e.doc.kind).toBe('rtf');
    expect(e.doc.blocks[0]).toEqual({ t: 'h1', runs: [{ text: 'Weekly update', b: true }] });
    expect(JSON.stringify(e)).not.toContain('fonttbl');
    const d = await preview('Docs/Report.docx');
    expect(d.doc).toEqual({ kind: 'docx', truncated: false, blocks: [{ t: 'h1', runs: [{ text: 'Report' }] }, { t: 'table', rows: [[[{ text: 'a' }], [{ text: 'b' }]]] }] });
  });
  it('answers doc: null for a damaged file or a zip bomb, so it opens only as a download', async () => {
    for (const f of ['Docs/Damaged.docx', 'Docs/Bomb.docx']) {
      const b = await preview(f);
      expect(b.doc).toBeNull();
      expect(b.preview).toBeNull();
      expect(b.path).toBe('/vault/' + f);
    }
  });
});

describe('the console view', () => {
  const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
  const esc = new Function(js.slice(js.indexOf('const esc = '), js.indexOf('\n', js.indexOf('const esc = '))) + 'return esc;')();
  const block = js.slice(js.indexOf('const DOC_KIND = '), js.indexOf('const docViewH = '));
  const { docBlocksH, docChipH } = new Function('esc', block + 'return { docBlocksH, docChipH };')(esc);
  it('builds the page from the structure, escaping every piece of text', () => {
    const html = docBlocksH([
      { t: 'h1', runs: [{ text: '<img src=x onerror=alert(1)>' }] },
      { t: 'p', runs: [{ text: '<script>alert(1)</script>', b: true, i: true, u: true }, { br: true }, { text: '"q" & \'s\'' }] },
      { t: 'li', ordered: false, level: 0, runs: [{ text: 'a' }] }, { t: 'li', ordered: false, level: 2, runs: [{ text: 'b' }] }, { t: 'li', ordered: true, level: 0, runs: [{ text: 'c' }] },
      { t: 'table', rows: [[[{ text: '<td>' }], [{ text: 'x' }]], [[{ text: 'y' }]]] },
    ]);
    expect(html).toBe('<h1>&lt;img src=x onerror=alert(1)&gt;</h1><p><strong><em><u>&lt;script&gt;alert(1)&lt;/script&gt;</u></em></strong><br>&quot;q&quot; &amp; &#39;s&#39;</p>'
      + '<ul class="doc-list"><li>a</li><li class="doc-lv2">b</li></ul><ol class="doc-list"><li>c</li></ol>'
      + '<div class="tscroll"><table class="md-table doc-table"><tbody><tr><td>&lt;td&gt;</td><td>x</td></tr><tr><td>y</td><td></td></tr></tbody></table></div>');
  });
  it('ignores anything unexpected in the structure', () => {
    expect(docBlocksH([{ t: 'script', runs: [{ text: 'x', b: '<b>' }] }, { t: 'h1', runs: 'nope' }, { t: 'li', level: 99, runs: [] }, { t: 'li', level: '9"><x', runs: [] }, null])).toBe(
      '<p><strong>x</strong></p><h1></h1><ul class="doc-list"><li class="doc-lv8"></li><li></li></ul><p></p>');
    expect(docBlocksH('nope')).toBe('');
  });
  it('names the kind in a chip, with Download, in the operator Vault and the member file page, and keeps the download line for an unreadable file', () => {
    expect(docChipH({ kind: 'docx' })).toBe('<span class="pill p-idle doc-kind">Word document</span>');
    expect(docChipH({ kind: 'rtf' })).toBe('<span class="pill p-idle doc-kind">RTF</span>');
    expect(js).toContain("${doc ? docChipH(doc) + mediaDl(state.path) : ''}");
    expect(js).toContain(": doc ? docViewH(doc) + (doc.truncated ? vaultMoreBtn('vaWhole') : '') : preview ? mediaH(state.path)");
    expect(js).toContain(': f.doc ? `<div class="doc-bar">${docChipH(f.doc)}${mediaDl(f.path)}</div>${docViewH(f.doc, \'mu-md\')}`');
    expect(js).toContain('(rev || pv?.truncated || f.doc?.truncated) ? () =>');
  });
});
