/**
 * A claim's source quote renders its inline Markdown (bold, italic, code, links) through the console's own mdInline, the path of
 * proseLine, with the source note as "from"; it stays escaped, has no block elements, and the claim text beside it stays plain.
 * Both places claim quotes show: the inconsistency sheet's evidence (kgClaimEvidence) and the graph explorer's link panel (kgxClaim).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { esc, mdInline } from '../public/md.js';

const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const cut = (from: string, to: string) => { const a = src.indexOf(from), b = src.indexOf(to, a); expect(a).toBeGreaterThan(-1); expect(b).toBeGreaterThan(a); return src.slice(a, b); };
const froms: string[] = [];
const K = new Function('esc', 'mdInline', 'mdCtx', 'vlHref', 'agLabel', 'ago', 'pill', 'cap',
  `${cut('/* The words two claim quotes do not share', 'async function kgOverview(')}\n${cut('const KGX_STATUS =', '/** "This entity"')}\nreturn { kgQuote, kgClaimEvidence, kgxClaim };`)(
  esc, mdInline, (from = '') => { froms.push(from); return { from }; }, (p: string, a: string) => `#vault/${p}${a ? '#' + a : ''}`,
  String, () => '1 h', (label: string, tone: string) => `<span class="pill ${tone}">${label}</span>`, (s: string) => s.charAt(0).toUpperCase() + s.slice(1),
) as { kgQuote: (q: string, from?: string) => string; kgClaimEvidence: (c: object) => string; kgxClaim: (c: object) => string };

const QUOTE = 'VLM sends this data to **IoT**, which _stores_ it in `bucket-1` <script>alert(1)</script>';

describe('claim quotes', () => {
  it('render bold, italic and code, and keep a script escaped', () => {
    const html = K.kgQuote(QUOTE);
    expect(html).toMatch(/^<blockquote>.*<\/blockquote>$/s);
    expect(html).toContain('<strong>IoT</strong>');
    expect(html).toContain('<em>stores</em>');
    expect(html).toContain('<code>bucket-1</code>');
    expect(html).not.toContain('**');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('have no block elements: a heading or a list marker stays text', () => {
    const html = K.kgQuote('# Not a heading\n- not a list item');
    expect(html).not.toMatch(/<h\d|<ul|<ol|<li/);
    expect(html).toContain('# Not a heading');
    expect(html).toContain('- not a list item');
  });

  it('render on the inconsistency sheet, with the source note as the base for its links, and keep the claim text plain', () => {
    froms.length = 0;
    const html = K.kgClaimEvidence({ text: 'The **claim** text', quote: QUOTE, path: '/vault/Cases/Pump.md', anchor: 'a', current_source: true });
    expect(html).toContain('<strong>The **claim** text</strong>'); // plain by design
    expect(html).toContain('<blockquote>VLM sends this data to <strong>IoT</strong>');
    expect(html).not.toContain('<script>');
    expect(froms).toEqual(['/vault/Cases/Pump.md']);
    expect(K.kgClaimEvidence({ text: 'No quote', path: '' })).not.toContain('<blockquote>');
  });

  it('render in the graph explorer\'s link panel, from the claim\'s source note', () => {
    froms.length = 0;
    const html = K.kgxClaim({ status: 'accepted', confidence: 0.8, text: 'Plain <b>text</b>', quote: QUOTE, src: { path: '/vault/Notes/Loom.md', anchor: '' } });
    expect(html).toContain('<p>Plain &lt;b&gt;text&lt;/b&gt;</p>');
    expect(html).toContain('<strong>IoT</strong>');
    expect(html).not.toContain('<script>');
    expect(froms).toEqual(['/vault/Notes/Loom.md']);
  });

  it('leave no claim quote escaped-only anywhere in the console', () => {
    expect(src).not.toMatch(/esc\([^)]*\.quote\)/);
  });
});
