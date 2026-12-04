/**
 * Operator console, the Auditing rows (docs/dashboard-ux.md, Auditing workspace): who did what by name, the file with its
 * folder, Diff and size, a folded run as a summary without links, and the one Filters sheet. The console's own functions
 * are cut out of public/app.js; what they read from the page's state is stood in for.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const cut = (from: string, to: string) => { const a = js.indexOf(from), b = js.indexOf(to, a); expect(a, from).toBeGreaterThan(-1); expect(b, to).toBeGreaterThan(a); return js.slice(a, b); };
const line = (head: string) => cut(head, '\n');

const CODE = [
  ...['const midTrunc = ', 'const selField = ', 'const raw = ', 'const txt = ', 'const safeHref = ', 'const cap = ', 'const LOG_TABS = ', 'const ACTN = ', 'const AUD_CAT = ', 'const audCats = ', 'const auTime = '].map(line),
  cut('function row(', '\n/* Key-value row'),
  cut('/* An id in the audit lists by its name', 'async function auditList('),
].join('\n');

type Patch = Record<string, string | null>;
interface Console {
  auditListRow(tab: string, item: Record<string, unknown>, plain?: boolean): string;
  auditListLabel(tab: string, key: string, value: string): string;
  auditFilterSheet(tab: string, anchor: unknown, filters: URLSearchParams, tools: string[], relaunch: (p: Patch) => void): void;
}

function consoleWith() {
  const sheet = { html: '' }, els: Record<string, { value?: string; onsubmit?: (e: unknown) => void; onclick?: () => void }> = {};
  const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const agents = [{ id: 'agent-one', label: 'Release Manager' }];
  const keys = [{ id: 'crd_a', name: 'Laptop key' }];
  const scope = {
    esc, S: { agents, me: { id: 'me', username: 'admin' } }, AUD_REF: { users: new Map() },
    AG: (id: string) => agents.find((a) => a.id === id), K: (id: string) => keys.find((k) => k.id === id),
    agLabel: (id: string) => agents.find((a) => a.id === id)?.label ?? 'removed agent', keyName: (k: { name: string }) => k.name, keyAgentOf: () => null,
    argText: (s: string) => s || '', clock: () => '12:00', ic: () => '', pill: (t: string, tone: string) => `<span class="pill ${tone}">${esc(t)}</span>`,
    vaultFileLink: (p: string) => `<a data-vf="${esc(p)}">${esc(p.split('/').pop())}</a>`, dt: () => 'today',
    auSentence: (a: string) => a, auEventRow: () => '<event>', asstOn: () => true, peopleLabels: () => null,
    openSheet: (o: { html: string }) => { sheet.html = o.html; return {}; }, closeSheet: () => {},
    $: (sel: string) => (els[sel] ??= {}),
  };
  const api = new Function(...Object.keys(scope), `${CODE}\nreturn { auditListRow, auditListLabel, auditFilterSheet };`)(...Object.values(scope)) as Console;
  return { ...api, sheet, els };
}

const item = (value: Record<string, unknown>, over: Record<string, unknown> = {}) => ({ value, count: 1, from: 1, to: 2, more: false, continues: false, ...over });

describe('console: the Calls rows', () => {
  const call = { id: 'c1', agent_id: 'agent-one', credential_id: null, tool: 'file_read', args_summary: 'path: a.md', result: 'ok', duration_ms: 12, created_at: 1 };

  it('names the agent, shows the tool and what it was called with, and opens the agent\'s sessions', () => {
    const html = consoleWith().auditListRow('calls', item(call));
    expect(html).toMatch(/^<button [^>]*data-ses="agent-one"/);
    expect(html).toContain('Release Manager');
    expect(html).toContain('file_read · path: a.md');
    expect(html).toContain('12 ms');
    expect(html).not.toContain('class="pill');
  });

  it('shows a result only when it is not ok, in words', () => {
    const html = consoleWith().auditListRow('calls', item({ ...call, agent_id: null, credential_id: 'crd_a', result: 'rate_limited', error_code: 'too_many' }));
    expect(html).toContain('Laptop key');
    expect(html).toContain('<span class="pill warn">Rate limited · too many</span>');
  });

  it('draws a folded run as a summary without a link', () => {
    const html = consoleWith().auditListRow('calls', item(call, { count: 4, more: true }));
    expect(html).toContain('file_read × 4 so far · 12:00–12:00');
    expect(html).not.toContain('data-ses');
  });
});

describe('console: the Files rows', () => {
  const rev = { id: 'r1', file_id: 'fil_1', revision: 'sha256:b', parent_revision: 'sha256:a', path: '/vault/notes/plan.md', op: 'patch', origin: 'platform', agent_id: 'agent-one', agent_label: 'Release Manager', size: 2048, created_at: 1 };

  it('links the file and who changed it, and offers the Diff and the size', () => {
    const html = consoleWith().auditListRow('files', item(rev));
    expect(html).toContain('data-vf="/vault/notes/plan.md"');
    expect(html).toContain('<a href="#" data-ses="agent-one">Release Manager</a>');
    expect(html).toContain('Patched');
    expect(html).toContain('title="/vault/notes"');
    expect(html).toContain('data-df="fil_1|sha256:a|sha256:b"');
    expect(html).toContain('2.0 KB');
  });

  it('strikes a deleted file through, with no Diff, and marks an agent\'s delete', () => {
    const html = consoleWith().auditListRow('files', item({ ...rev, op: 'delete', revision: 'tombstone', size: 0 }));
    expect(html).toContain('<span class="fw-gone">plan.md</span>');
    expect(html).toContain('<span class="ve-a bad">Deleted</span>');
    expect(html).not.toContain('data-df');
  });

  it('says a change came from outside the hub', () => {
    const html = consoleWith().auditListRow('files', item({ ...rev, op: 'update', origin: 'external_observed', agent_id: null, agent_label: null }));
    expect(html).toContain('<span class="ve-a warn">Changed outside</span>');
    expect(html).toContain('Outside the hub');
  });

  it('names a refused read, with no Diff and no size', () => {
    const html = consoleWith().auditListRow('files', item({ id: 'x', agent_id: 'agent-one', path: '/vault/private/a.md', action: 'fs.read', decision: 'deny', created_at: 1 }));
    expect(html).toContain('<span class="ve-a bad">Read denied</span>');
    expect(html).not.toMatch(/data-df|aud-d/);
  });

  it('draws a folded run with who and the latest file, without links', () => {
    const html = consoleWith().auditListRow('files', item(rev, { count: 3 }));
    expect(html).toContain('× 3 · 12:00–12:00 · latest');
    expect(html).not.toMatch(/data-ses|data-df|data-vf/);
  });
});

describe('console: the Auditing filters', () => {
  it('says each filter in words and by name', () => {
    const c = consoleWith();
    expect(c.auditListLabel('calls', 'agent', 'agent-one')).toBe('Release Manager');
    expect(c.auditListLabel('calls', 'credential', 'crd_a')).toBe('Laptop key (key)');
    expect(c.auditListLabel('calls', 'result', 'failed')).toBe('Errors');
    expect(c.auditListLabel('files', 'change', 'outside')).toBe('Outside the hub');
    expect(c.auditListLabel('files', 'action', 'fs.read')).toBe('Read');
    expect(c.auditListLabel('audit', 'category', 'agents')).toBe('Agents & teams');
  });

  const apply = (tab: string, picks: Record<string, string>, filters = '') => {
    const c = consoleWith();
    let patch: Patch = {};
    c.auditFilterSheet(tab, null, new URLSearchParams(filters), ['file_read'], (p) => { patch = p; });
    for (const [id, value] of Object.entries(picks)) c.els['#' + id] = { value };
    c.els.form!.onsubmit!({ preventDefault: () => {} });
    return { patch, html: c.sheet.html, els: c.els };
  };

  it('asks Calls for a result, an agent or key and a tool, and looks for a chosen result among all records', () => {
    const { patch, html } = apply('calls', { auR: 'denied', auW: 'key:crd_a', auT: 'file_read' }, 'credential=crd_a');
    expect(html).toContain('<option value="agent:agent-one">Release Manager</option>');
    expect(html).toContain('<option value="key:crd_a" selected>Laptop key (key)</option>');
    expect(html).toContain('<option value="file_read">file_read</option>');
    expect(patch).toEqual({ agent: null, credential: 'crd_a', result: 'denied', tool: 'file_read', action: null, mode: 'all' });
  });

  it('asks Files for a change and who', () => {
    expect(apply('files', { auCh: '', auW: 'outside' }).patch).toEqual({ agent: null, credential: null, change: '', who: 'outside' });
  });

  it('asks Audit for an actor and a category', () => {
    expect(apply('audit', { auW: 'assistant', auC: 'key' }).patch).toEqual({ agent: null, credential: null, actor_kind: null, actor: 'assistant', category: 'key' });
    expect(apply('audit', { auW: 'agent:agent-one', auC: '' }).patch).toMatchObject({ agent: 'agent-one', actor: null, actor_kind: null });
  });

  it('clears every filter from the sheet', () => {
    const c = consoleWith();
    let patch: Patch = {};
    c.auditFilterSheet('calls', null, new URLSearchParams('tool=file_read'), [], (p) => { patch = p; });
    c.els['#auClear']!.onclick!();
    expect(patch).toMatchObject({ tool: null, agent: null, credential: null, result: null, category: null });
  });
});

describe('the people category of the Audit filter', () => {
  it('takes its value from the people.labels slot, so core names no category of its own', () => {
    // The Filters sheet offers the slot's category among core's; the hub filters by it (the old in-page match is gone).
    expect(js).toContain("const audCats = () => { const c = peopleLabels()?.auditCategory; return c ? [...AUD_CAT, c] : AUD_CAT; };");
    expect(js).toContain("selField('auC', 'Category', audCats(), val('category'))");
    expect(js).not.toContain("'@member'");
  });
});
