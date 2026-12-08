/**
 * The design screen (docs/decisions.md, Designs), read from the console source: a Needs you row of kind design opens its own
 * modal; agent text and the review are marked; mockups are plain images from the hub's own route (never SVG); the bar answers
 * through the existing decision routes; Reject and Change ask for words first.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { mdInline, mdRender } from '../public/md.js';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
const fn = js.slice(js.indexOf('async function designOpen('), js.indexOf('function urgent() {'));
const answerBody = js.slice(js.indexOf('function decAnswerBody('), js.indexOf('/* Attach the team', js.indexOf('function decAnswerBody(')));

const designHtml = (relayed: boolean) => {
  const design = { title: 'Release gate', key: 'GATE', status: 'proposed', mockups: [], body: '**Design evidence.**',
    review: { by: 'Reviewer', verdict: 'approved', independent: true, summary: '## Review evidence\n\n- Supported by a control.', changes: [] } };
  const decision = { status: relayed ? 'answered' : 'open', relay_state: relayed ? 'pending' : null,
    question: 'Does `control.md` say to block?', context: '## Decision context\n\nDetailed [evidence](#review).',
    relayed_label: 'Wait', relayed_text: '- Compare against the reference.\n- Review the correction.',
    recommended: 'wait', options: [{ key: 'wait', label: '**Wait**', effect: 'Follow `control.md`.' }] };
  const esc = (s: unknown) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  let html = '';
  vm.runInNewContext(`${answerBody}\n${fn}\ndesignDraw(design, decision, '/decisions/test');`, {
    design, decision, esc, DEC_OPEN: ['open'], designPill: () => '', pill: () => '<span>Recommended</span>', mdDoc: mdRender,
    rowLine: (s: string) => mdInline(s, { links: false }), proseLine: mdInline, prose: (s: string) => `<div class="md">${mdRender(s)}</div>`,
    openSheet: (o: { html: string }) => { html = o.html; return { addEventListener() {} }; },
  });
  return html;
};

describe('the design screen', () => {
  it('is reached from a Needs you row of kind design, in both consoles', () => {
    expect(js).toMatch(/design: \['Design to decide', 'dec'\]/);
    expect(js).toMatch(/case 'design': return `data-design=/);
    expect(js).toMatch(/o\.kind === 'design'\) return `data-design=/);
    expect(js.match(/t\.closest\('\[data-design\]'\)/g)?.length).toBe(2);
  });
  it('marks the design as agent text and the review with who wrote it and whether it was independent', () => {
    expect(fn).toContain('agent text');
    expect(fn).toContain('written by');
    expect(fn).toContain('not an independent review');
    expect(fn).toContain('What changed after review');
  });
  it('shows mockups as images from the hub route and opens them full size', () => {
    expect(fn).toContain('${g.mock}/');
    expect(fn).toMatch(/<img src=/);
    expect(fn).toContain('target="_blank"');
    expect(fn).not.toMatch(/svg/i);
  });
  it('answers through the existing routes: options, change, reject, confirm, overturn', () => {
    expect(fn).toContain("base + '/answer', { option:");
    expect(fn).toContain("base + '/more-info'");
    expect(fn).toContain("base + '/answer', { reject: true, text:");
    expect(fn).toContain("base + '/confirm'");
    expect(fn).toContain("base + '/overturn'");
  });
  it('asks for words before Change or Reject, and puts the recommended option first', () => {
    expect(fn).toContain('Say what should change.');
    expect(fn).toContain('Say why, so the team knows.');
    expect(fn).toContain('(b.key === d.recommended) - (a.key === d.recommended)');
  });
  it('ends with one step: keep the design or archive it, admin only', () => {
    expect(fn).toContain('Keep the design');
    expect(fn).toMatch(/\/items\/\$\{encodeURIComponent\(g\.key\)\}\/\$\{a\}/);
    expect(fn).toContain('MU.on');
  });
  it('says "Design to decide" only while a decision waits, says "not reviewed" once, and keeps its text and bar plain', () => {
    const draw = js.slice(js.indexOf('function designDraw('), js.indexOf('function urgent() {'));
    expect(draw).toContain("title: `${open || relay ? 'Design to decide' : 'Design'} · ${g.title}`");
    expect(draw).toContain('<div class="ds-meta">${rv ? designPill(rv) : \'\'}');
    expect(draw).toContain('Nobody has reviewed this design.');
    expect(css).toContain('.ds-sec h3 .meta{font:var(--t-meta);text-transform:none;letter-spacing:normal');
    expect(css).toContain('.ds-doc :not(pre)>code{white-space:nowrap;padding:0;background:none}');
    // The bar is the sheet's own surface.
    const sheetBg = css.match(/\n\.sheet\{[^}]*background:(var\(--[\w-]+\))/)?.[1];
    expect(css.match(/\n\.ds-bar\{[^}]*background:(var\(--[\w-]+\))/)?.[1]).toBe(sheetBg);
  });
  it('is a full-screen sheet on a phone', () => {
    expect(css).toMatch(/@media \(max-width:767px\)\{\.sheet\.ds\{height:100dvh/);
  });
  it('renders the question, context, review and option effect before the operator chooses', () => {
    const h = designHtml(false);
    for (const fragment of ['<code>control.md</code>', '>Decision context</h2>', '>Review evidence</h2>', 'Follow <code>control.md</code>.']) expect(h).toContain(fragment);
    expect(h).toMatch(/<li>Supported by a control\.\s*<\/li>/);
    expect(h.indexOf('<strong>Design evidence.</strong>')).toBeLessThan(h.indexOf('data-ds="opt"'));
  });
  it('keeps multiline relayed evidence and places Confirm and Overturn after the design', () => {
    const h = designHtml(true);
    expect(h).toMatch(/<li>Compare against the reference\.\s*<\/li>\s*<li>Review the correction\.\s*<\/li>/);
    expect(h.indexOf('<strong>Design evidence.</strong>')).toBeLessThan(h.indexOf('data-ds="confirm"'));
    expect(h).toContain('data-ds="overturn"');
  });
});

describe('the Blueprint Designs filter', () => {
  it('is a Blueprint screen with Open, Accepted, Rejected, Archived and All, and a row opens the design read-only', () => {
    expect(js).toMatch(/const BP_SCREENS = \[[^\]]*'des'\]/);
    for (const l of ['Open', 'Accepted', 'Rejected', 'Archived', 'All']) expect(js).toContain(`'${l}', (x) =>`.replace("'All', (x) =>", "'All', () =>"));
    expect(js).toContain('data-design-item=');
    expect(js).toContain('designDraw(r.design, null,');
  });
  it('the team page\'s Backlog button counts the open designs from the summary, as a square count, none at 0', () => {
    const card = js.slice(js.indexOf('function teamDeliveryCard('), js.indexOf('const tiles = [', js.indexOf('function teamDeliveryCard(')));
    // The button is tmBacklogBtn, shared with the research cards above the board.
    expect(card).toContain('+ tmBacklogBtn(summary, team);');
    const btn = js.slice(js.indexOf('const tmBacklogBtn = '), js.indexOf('\n};\n', js.indexOf('const tmBacklogBtn = ')));
    expect(btn).toContain('const n = summary.open_designs || 0;');
    expect(btn).toContain("Backlog${n ? `<span class=\"n\" aria-hidden=\"true\">${n}</span>` : ''}</a>");
    expect(card + btn).not.toMatch(/api\(/);
    expect(css).toMatch(/\.tm-go \.n\{font:var\(--t-cap\)[^}]*border-radius:var\(--r-chip\)\}/);
  });
});

describe('the answer buttons', () => {
  it('do not carry data-key, which the console opens as a key', () => {
    expect(fn).not.toMatch(/data-key=/);
    expect(fn).toContain('data-ds-key=');
  });
});
