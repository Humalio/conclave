/**
 * A proposed folder is decided where the operator is told about it (docs/connector.md, "Waiting for you"): its Needs you card and the agent's
 * Status card show the path, who proposed it, Approve and Reject; the PC page puts the folder card first and, opened from there, scrolls to it.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const app = readFileSync(join(__dirname, '../public/app.js'), 'utf8');
const css = readFileSync(join(__dirname, '../public/style.css'), 'utf8');
const at = (from: string, to: string) => { const a = app.indexOf(from), b = app.indexOf(to, a + 1); expect(a, from).toBeGreaterThan(-1); expect(b, to).toBeGreaterThan(a); return app.slice(a, b); };

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const ic = (n: string) => `<i data-ic="${n}"></i>`;
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const rows = () => `${at('const raw = (html) => ({ html });', '/* Key-value row')}
${at('const kv = (label, valueHtml', '/* Card header row')}
${at('const overline = (text, count, extra', "/* A list's overline")}`;

type Waiting = { kind: string; pc_id: string; pc_name: string; text: string; agents: number; paths?: { path: string; agent?: string }[] };
type Button = { dataset: Record<string, string>; disabled: boolean; closest: (s: string) => unknown };
type Card = { id?: string; dataset?: Record<string, string> };
/* `sheet` is an open sheet (the team's, or another one); `drawn` is the card still there once the screen is drawn again. */
const page = (fail = false, dr = { type: 'team', arg: 'team_1' }, sheet: 'team' | 'other' | null = null, drawn: string | null = '[data-ny-row="folders:pc_1"]') => {
  const log: string[] = [];
  const el = (name: string) => ({ tabIndex: 0, focus() { log.push(`focus ${name} ${this.tabIndex}`); } });
  const body = el('page body');
  const sh = { ...el('sheet'), querySelector: (s: string) => (s === '[data-ny-box="tmsheet"]' && sheet === 'team' ? {} : null) };
  const find = (s: string, root?: unknown) => (s === '#dB' ? body : s === '#dT' ? el('title') : s === drawn && root === (sheet ? sh : body) ? el(`card in the ${sheet ? 'sheet' : 'page'}`) : null);
  const api = new Function('esc', 'ic', 'plural', 'run', 'post', 'toast', 'nyAfter', 'openD', 'DR', '$', 'SHEET', 'S', 'fdDone',
    `${rows()}\n${at('const FD_DOES = ', 'const teamRulesNot =')}\nreturn { waitingRows, fdDecide };`)(
    esc, ic, plural,
    async (fn: () => Promise<void>) => { try { await fn(); } catch (e) { log.push(`toast ${(e as Error).message}`); } },
    async (path: string) => { log.push(`post ${path}`); if (fail) throw new Error('hub says no'); return { pc: { id: 'pc_1' } }; },
    (m: string) => log.push(`toast ${m}`), async () => { log.push('needs you again'); },
    async (type: string, arg: string, replace: boolean) => { log.push(`open ${type} ${arg} ${replace}`); },
    dr, find, sheet ? { sh } : null, { pcs: [] }, 0,
  ) as { waitingRows: (l: Waiting[]) => string; fdDecide: (b: Button) => Promise<void> };
  return { ...api, log };
};
const version: Waiting = { kind: 'connector_version', pc_id: 'pc_1', pc_name: 'gw-demo', agents: 2, text: 'Waiting for you: approve the connector version 9.1.0 on gw-demo' };
const folders: Waiting = { kind: 'folders', pc_id: 'pc_1', pc_name: 'gw-demo', agents: 2, text: 'Waiting for you: approve the 2 folders proposed on gw-demo',
  paths: [{ path: 'C:\\work\\<notes>', agent: 'Dana · Notes' }, { path: '/srv/agents/docs' }] };
/* The buttons of one drawn row, as the attributes the click handler reads. */
const buttons = (h: string) => [...h.matchAll(/<button type="button" class="btn sm" ([^>]*)>(\w+)<\/button>/g)].map((m) => ({ attrs: m[1]!, word: m[2]! }));

const card = (r: unknown) => new Function('esc', 'ic', 'plural', 'nyHead', 'mdText', 'nyPinBtn', 'nyLaterBtn', 'nyUntil', 'nySum', 'nyActBtn', 'mdPlain', 'r', [
  rows(), at('const FD_DOES = ', 'const fdDecide ='), at('const nyOpenBtn = ', '/* An action the hub marks'), at('function nyOpenAttr(', "/* The row's buttons"),
  at('const nyRelayDecision = ', 'function nyBtns('),
  at('function nyBody(', '/* A question (docs/dashboard-ux.md'), at('const nyCardBox = ', "/* A row's current step"), at('function nyCard(', 'function awCard('), 'return nyCard(r);',
].join('\n'))(esc, ic, plural, () => '<p class="ny-hd"></p>', (t: string) => esc(t), () => '<b>pin</b>', () => '<b>later</b>', () => '', (x: { reason: string }) => x.reason, () => '', (t: string) => t, r) as string;
const row = { id: 'folders:pc_1', kind: 'folders', holds: true, source: { version: 'v1' }, title: 'Approve the 2 folders proposed on gw-demo', reason: 'x', why: 'No file can be saved into them until then · 2 agents on this PC',
  open: { kind: 'pc_folders', id: 'pc_1' }, actions: [{ id: 'review', label: 'Open PC', input: true }],
  detail: { kind: 'folders', pc: 'pc_1', paths: [{ path: 'C:\\work\\<notes>', agent: 'Dana · Notes' }, { path: '/srv/agents/docs' }] } };

describe('the Needs you card decides the folder itself', () => {
  it('says what is held under the title, then what approving does, each path in full, who proposed it, one Approve and one Reject', () => {
    const h = card(row);
    expect(h).toContain('<article class="ny-card ny-wait" data-ny-row="folders:pc_1">');
    const order = ['Approve the 2 folders proposed on gw-demo</h3>', '<p class="ny-sum">No file can be saved into them until then · 2 agents on this PC</p>', 'Approving a folder lets files be saved into it.', 'C:\\work\\&lt;notes&gt;', '/srv/agents/docs', '>Open PC</button>'].map((x) => h.indexOf(x));
    expect(order.every((x) => x > -1), String(order)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(h).toContain('Proposed by Dana · Notes');
    expect(buttons(h).map((b) => b.word)).toEqual(['Approve', 'Reject', 'Approve', 'Reject']);
    expect(buttons(h)[0]!.attrs).toContain('data-fd="approve" data-fd-pc="pc_1" data-path="C:\\work\\&lt;notes&gt;" aria-label="Approve C:\\work\\&lt;notes&gt;"');
    // a folder gates file transfers, not waking, and the row needs no prefix to say it waits
    expect(h).not.toMatch(/wake|Waiting for you/);
    // a button never opens the PC; the one way there says to show the folders
    for (const b of buttons(h)) expect(b.attrs).not.toContain('data-pc=');
    expect(h).toContain('data-pc="pc_1" data-pc-focus="folders" aria-label="Open PC: Approve the 2 folders proposed on gw-demo">Open PC</button>');
  });
  it('is drawn in the warning style, as a card and as a Home row, and counts for each team with an agent on the PC', () => {
    expect(css).toContain('.ny-wait .ny-hd svg,.ny-wait .ny-sum,.ny-row.ny-wait .lrow-meta{color:var(--warn-t)}');
    expect(app).toContain("cls: r.holds ? 'ny-row ny-wait' : 'ny-row'");
    expect(app).toContain("folders: ['Folder to approve', 'warn'], connector_version: ['Connector version to approve', 'warn']");
    expect(app).toContain('r.holds ? [r.title, r.why] :');
    expect(app).toContain('(r.scopes || [r.scope]).some((s) => s.team_id === t.id)');
    expect(app).toContain('(r.scopes || [r.scope]).some((s) => s?.team_id === teamId)');
    expect(app).toContain("e.target.closest('[data-ny],[data-ny-dis],[data-fd]')");
  });
});

describe('the agent page', () => {
  it('gives the agent page the same row under its line', () => {
    const h = page().waitingRows([version, folders]);
    expect(buttons(h)).toHaveLength(4);
    expect(h).toContain('<a href="#" data-pc="pc_1" class="mono">Open gw-demo</a>');
    expect(h).toContain('<a href="#" data-pc="pc_1" data-pc-focus="folders" class="mono">Open gw-demo</a>');
  });
  const pair = (how: string, from: Card = { dataset: { nyRow: 'folders:pc_1' } }, inSheet = false): Button[] => {
    const both: Button[] = [];
    for (const h of [how, how === 'approve' ? 'reject' : 'approve']) both.push({ dataset: { fd: h, fdPc: 'pc_1', path: 'C:\\work\\a' }, disabled: false,
      closest: (s) => (s === '.fd-ask' ? { querySelectorAll: () => both } : s === '[data-ny-box="tmsheet"]' ? (inSheet ? {} : null) : from) });
    return both;
  };
  it('sends one click as one decision, reads Needs you again so the row goes, and focuses the card, never a next Approve', async () => {
    const p = page(), b = pair('approve');
    await p.fdDecide(b[0]!);
    expect(p.log).toEqual(['post /pcs/pc_1/folders/C%3A%5Cwork%5Ca/approve', 'toast Folder approved', 'needs you again', 'focus card in the page -1']);
    expect(b.map((x) => x.disabled)).toEqual([true, true]);
    // the card left with its last folder: the page title takes the focus
    const r = page(false, { type: 'team', arg: 'team_1' }, null, null);
    await r.fdDecide(pair('reject')[0]!);
    expect(r.log.slice(0, 2)).toEqual(['post /pcs/pc_1/folders/C%3A%5Cwork%5Ca/reject', 'toast Folder rejected']);
    expect(r.log.at(-1)).toBe('focus title 0');
  });
  it('opens an agent page again itself and focuses its Status card', async () => {
    const p = page(false, { type: 'session', arg: 'a_1' }, null, '.agc[data-agc="status"]');
    await p.fdDecide(pair('approve', { dataset: { agc: 'status' } })[0]!);
    expect(p.log.slice(2)).toEqual(['needs you again', 'open session a_1 true', 'focus card in the page -1']);
  });
  it('keeps the focus on the card in the team sheet, which comes back redrawn, and leaves any other sheet alone', async () => {
    const inSheet = () => pair('approve', { dataset: { nyRow: 'folders:pc_1' } }, true)[0]!;
    const p = page(false, { type: 'team', arg: 'team_1' }, 'team');
    await p.fdDecide(inSheet());
    expect(p.log.slice(2)).toEqual(['needs you again', 'focus card in the sheet -1']);
    const last = page(false, { type: '', arg: '' }, 'team', null);
    await last.fdDecide(inSheet());
    expect(last.log.slice(2)).toEqual(['needs you again', 'focus sheet 0']);
    // closed meanwhile, or another sheet opened over the page: nothing is moved
    for (const [q, b] of [[page(), inSheet()], [page(false, { type: 'team', arg: 'team_1' }, 'other'), pair('approve')[0]!]] as const) {
      await q.fdDecide(b);
      expect(q.log.slice(2)).toEqual(['needs you again']);
    }
  });
  it('never moves another action\'s focus onto a folder\'s Approve', () => {
    const log: string[] = [];
    const row = (folder: boolean) => ({ tabIndex: 0, focus() { log.push(`row ${this.tabIndex}`); }, querySelector: (s: string) => (s === '[data-fd]' && folder ? {} : null) });
    for (const folder of [true, false]) new Function('$$', 'CSS', `${at('function nyFocus(', 'const nyWhere =')}\nnyFocus('screen', 0);`)(
      (_selector: string, root?: object) => root ? [{ focus: () => log.push('button'), getClientRects: () => [{}] }] : [row(folder)], { escape: (x: string) => x });
    expect(log).toEqual(['row -1', 'button']);
  });
  it('says why when the hub refuses, and gives the buttons back', async () => {
    const p = page(true), b = pair('approve');
    await p.fdDecide(b[0]!);
    expect(p.log).toEqual(['post /pcs/pc_1/folders/C%3A%5Cwork%5Ca/approve', 'toast hub says no']);
    expect(b.map((x) => x.disabled)).toEqual([false, false]);
  });
});

type Folder = { path: string; status: string; proposed_at?: number };
const pcCard = (folderList: Folder[], S: { pcFd?: { id: string; lit?: boolean } | null } = {}) => {
  const card = new Function('esc', 'ic', 'S', 'id', 'p', 'folders', 'pcNeeds', 'kd', 'info', 'ago', 'midTrunc', 'fi', 'fdDecideUnused',
    `${rows()}\n${at('const FD_DOES = ', 'const fdDecide =')}\n${at('if (S.pcFd && S.pcFd.id !== id) S.pcFd = null;', 'const dangerCard =')}\nreturn { fdCard };`)(
    esc, ic, S, 'pc_1', { id: 'pc_1', folders: folderList }, folderList, (p: { folders: Folder[] }) => p.folders.filter((f) => f.status === 'proposed').length,
    (t: string) => `<h3>${t}</h3>`, () => '', () => '2 h', (s: string) => s,
    { approved: ['check', 'approved', 'Approved'], rejected: ['x', 'rejected', 'Rejected'], proposed: ['clock', 'proposed', 'Proposed'] },
  ) as { fdCard: string };
  return { ...card, S };
};
const list: Folder[] = [{ path: '/srv/a/done', status: 'approved' }, { path: '/srv/b/new', status: 'proposed', proposed_at: 1 }, { path: '/srv/c/no', status: 'rejected' }];
const decided = list.filter((f) => f.status !== 'proposed');

/* The console's own refresh and decision over one state: `pcs` is what the page is drawn from, `hub` answers the reads and the decision. */
const live = () => {
  const folders = (status: string): Folder[] => [{ path: '/srv/b/new', status, proposed_at: 1 }];
  const pcWith = (status: string) => ({ id: 'pc_1', folders: folders(status) });
  const S: Record<string, any> = { me: { role: 'admin' }, tpl: [1], pcs: [pcWith('proposed'), { id: 'pc_2', folders: [] }], ny: { n: 'before' } };
  const drawn: string[] = [], held: (() => void)[] = [];
  let hold = false;
  // each read answers with what the hub had when it was asked, now or when the test lets it through
  const api = (path: string) => {
    const then: Record<string, unknown> = { '/keys': { keys: [] }, '/pcs': { pcs: S.hub }, '/agents': { agents: [] }, '/alerts?status=open': { alerts: [] } };
    const answer = then[path] ?? null;
    return hold ? new Promise((ok) => held.push(() => ok(answer))) : Promise.resolve(answer);
  };
  S.hub = S.pcs;
  const draw = () => drawn.push(pcCard((S.pcs as { id: string; folders: Folder[] }[])[0]!.folders).fdCard);
  const el = { classList: { add() {}, remove() {} }, focus() {}, tabIndex: 0 };
  const names = ['S', 'api', 'post', 'run', 'toast', 'nyAfter', 'openD', 'DR', 'SHEET', '$', 'drawnOn', 'nyRead', 'NY_Q', 'wcLoad', 'blQ', 'renderAll', 'DEMO', 'demoHasStory', 'demoDraw', 'viewLoading', 'REFRESH_VIEWS', 'viewInUse', 'focusSel', 'MEM_DRAW', 'nextTick', 'readAt', 'encodeURIComponent'];
  const values: unknown[] = [S, api,
    async (path: string) => { S.hub = [pcWith(path.endsWith('/reject') ? 'rejected' : 'approved'), S.pcs[1]]; return { pc: S.hub[0] }; },
    (fn: () => Promise<void>) => fn(), () => {}, async () => {}, async () => draw(), { type: 'pc', arg: 'pc_1' }, null, () => el,
    () => false, () => api('/needs-you').then(() => ({ n: 'read' })), '', async () => {}, () => '', () => {}, {}, () => false, () => {}, false, new Set(), () => false, () => null, null, () => {}, {}, encodeURIComponent];
  const run = new Function(...names, `let busy = false;\n${at('let fdDone = 0;', "/* The operator's own choices")}\n${at('const REFRESH_CATALOG =', '/* The estimated cost')}\n${at('async function refresh(', "/* Topology's 4 s tick")}
${at('const fdDecide =', 'const teamRulesNot =')}\nreturn { refresh, fdDecide };`)(...values) as { refresh: () => Promise<void>; fdDecide: (b: Button) => Promise<void> };
  const press = (how: string) => run.fdDecide({ dataset: { fd: how, fdPc: 'pc_1', path: '/srv/b/new' }, disabled: false, closest: () => null });
  return { ...run, S, drawn, press, holdReads: (on: boolean) => { hold = on; }, letThrough: () => held.splice(0).forEach((f) => f()) };
};

describe('the PC page after a decision', () => {
  it.each(['approve', 'reject'])('draws the folder decided after %s, with no button left to press', async (how) => {
    const p = live();
    await p.press(how);
    expect(p.drawn).toHaveLength(1);
    expect(buttons(p.drawn[0]!)).toEqual([]);
    expect(p.drawn[0]).toContain(how === 'approve' ? 'Approved' : 'Rejected');
    expect(p.S.pcs.map((x: { id: string }) => x.id)).toEqual(['pc_1', 'pc_2']);
  });
  it('is not put back to waiting by a refresh that was reading while the decision was made', async () => {
    const p = live();
    p.holdReads(true);
    const older = p.refresh(); // asked before the decision, answered after it
    p.holdReads(false);
    await p.press('reject');
    const ny = p.S.ny;
    p.letThrough();
    await older;
    expect(p.S.pcs[0].folders[0].status).toBe('rejected');
    expect(p.S.ny).toBe(ny);
    // the next one reads the hub again and takes what it says
    p.S.hub = [{ id: 'pc_1', folders: [] }];
    await p.refresh();
    expect(p.S.pcs).toBe(p.S.hub);
    expect(p.S.ny).toEqual({ n: 'read' });
  });
});

describe('the PC page', () => {
  it('lists proposed folders first, with what approving does, and puts the card first in the Access tab', () => {
    const { fdCard } = pcCard(list);
    expect(['/srv/b/new', '/srv/a/done', '/srv/c/no'].map((x) => fdCard.indexOf(x))).toEqual([...['/srv/b/new', '/srv/a/done', '/srv/c/no'].map((x) => fdCard.indexOf(x))].sort((a, b) => a - b));
    expect(fdCard).toContain('Approving a folder lets files be saved into it.');
    expect(fdCard).toContain('Proposed 2 h ago');
    expect(buttons(fdCard).map((b) => b.word)).toEqual(['Approve', 'Reject']);
    expect(fdCard).toContain('id="pcFolders" tabindex="-1"');
    expect(fdCard).not.toContain('is-target');
    expect(app).toContain("['access', 'Access', fdCard + appCard");
    expect(app).toContain("const active = S.pcFd?.scroll && fdCard ? 'access' : requestedTab;");
  });
  it('keeps the card in its usual place when nothing is proposed', () => {
    const { fdCard } = pcCard(decided);
    expect(fdCard).not.toContain('Approving a folder');
  });
  it('highlights it when opened from an alert, keeps it first after the last decision, and forgets it on another PC', () => {
    expect(pcCard(list, { pcFd: { id: 'pc_1', lit: true } }).fdCard).toContain('class="pcard kd-card is-target"');
    const after = pcCard(decided, { pcFd: { id: 'pc_1', lit: true } });
    expect(after.S.pcFd).toEqual({ id: 'pc_1', lit: true });
    const other = pcCard(decided, { pcFd: { id: 'pc_2', lit: true } });
    expect(other.S.pcFd).toBeNull();
  });
  it('scrolls to the card opened from an alert, and the page-wide click handler decides a folder before anything opens', () => {
    expect(app).toContain("S.pcFd = p.dataset.pcFocus ? { id: p.dataset.pc, lit: true, scroll: true } : null; openD('pc', p.dataset.pc);");
    expect(app).toContain("if (S.pcFd?.scroll && $('#pcFolders')) { S.pcFd.scroll = false;");
    expect(app).toContain("c.scrollIntoView({ block: 'nearest', behavior: RM() ? 'auto' : 'smooth' })");
    const handler = at("const fdb = t.closest('[data-fd-pc]'); if (fdb) { fdDecide(fdb); return; }", "const p = t.closest('[data-pc]');");
    expect(handler).toContain("t.closest('[data-go]')");
    expect(css).toContain('#pcFolders.is-target{outline:2px solid var(--accent)');
    expect(css).toContain('.fd-ask .lrow-trail .btn{flex:1 1 0;justify-content:center;height:var(--h-touch)}');
  });
});
