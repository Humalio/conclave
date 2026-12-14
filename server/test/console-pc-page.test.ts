/**
 * The PC page (the mockup approved on 14 Dec; docs/connector.md, "The PC page"): This PC's header card, the tile row and its
 * module slot, the dashed card for the first agent; the Connector tab's three setup steps while the PC was never seen, the
 * console button only while online, and the three action tiles; nothing drawn for what never happened. The pure helpers run
 * from the source; the rest is read from it.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (...p: string[]) => readFileSync(join(process.cwd(), '..', ...p), 'utf8').replace(/\r\n/g, '\n');
const js = read('server', 'public', 'app.js');
const css = read('server', 'public', 'style.css');
const view = (name: string) => { const i = js.indexOf(`VIEWS.${name} = `); return js.slice(i, js.indexOf('\nVIEWS.', i + 10)); };
const block = (from: string, to: string) => { const a = js.indexOf(from); expect(a, from).toBeGreaterThan(-1); return js.slice(a, js.indexOf(to, a)); };
const v = view('pc');

// The helpers, run with plain stand-ins for the console's own.
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const ic = (n: string) => `<svg data-i="${n}"></svg>`;
const helpers = new Function('esc', 'ic', 'dt', 'ago', `${block('const pcTile = ', 'VIEWS.pc = ')}\nreturn { pcTile, pcAct, pcConnTile, pcSetupSteps, pcStepper };`)(
  esc, ic, (t: number) => `day ${t}`, () => '5m') as {
  pcTile: (...a: string[]) => string; pcAct: (...a: string[]) => string;
  pcConnTile: (p: object, cn: object, never: boolean) => string[];
  pcSetupSteps: (p: object, e?: object | null) => { steps: { title: string; meta: string; done: boolean }[]; at: number };
  pcStepper: (s: object) => string;
};

describe('Set up the connector', () => {
  const pc = { created_at: 1 };
  it('is at step 2 of 3 while the setup prompt was not used, and at step 3 once it was', () => {
    const fresh = helpers.pcSetupSteps(pc, { status: 'unused' });
    expect(fresh.steps.map((s) => [s.title, s.done])).toEqual([['PC added', true], ['Connector installed', false], ['First check-in', false]]);
    expect(fresh.at).toBe(2);
    expect(fresh.steps[0]!.meta).toBe('day 1');
    expect(fresh.steps[1]!.meta).toBe('Run the setup prompt on the PC');
    expect(helpers.pcSetupSteps(pc, null).at).toBe(2); // a PC added without a prompt yet
    const used = helpers.pcSetupSteps(pc, { status: 'issued' });
    expect(used.at).toBe(3);
    expect(used.steps[1]).toMatchObject({ done: true, meta: 'The setup prompt was used on the PC' });
  });
  it('draws done, current and to-do steps, marks the current one, and says each state to a screen reader', () => {
    const html = helpers.pcStepper(helpers.pcSetupSteps(pc, { status: 'unused' }));
    expect(html).toContain('<li class="pc-step done">');
    expect(html).toContain('<li class="pc-step now" aria-current="step">');
    expect(html).toContain('<li class="pc-step todo">');
    expect(html.match(/aria-current/g)).toHaveLength(1);
    expect(html).toContain('<svg data-i="check"></svg>');
    expect(html).toContain('<span class="sr">To do</span>');
    for (const s of ['.pc-step.done .pc-step-d{', '.pc-step.now .pc-step-d{', '.pc-step.done:not(:last-child)::after{']) expect(css).toContain(s);
  });
  it('replaces the connector card only while the PC was never seen, with Step N of 3 and Copy setup prompt for an admin', () => {
    expect(v).toContain("(neverSeen ? setupCard : cnCard) + actTiles");
    expect(v).toContain('pill(`Step ${setup.at} of 3`, \'warn\')');
    expect(v).toContain('${adm && on ? `<button type="button" class="btn sm pri" id="pcPrompt">${ic(\'copy\')}Copy setup prompt</button>` : \'\'}');
    // A new prompt voids an unused code, so that is asked once more.
    expect(v).toContain("if (obE?.status === 'unused') arm($('#pcPrompt'), newPrompt, 'New code: the old one stops working'); else $('#pcPrompt').onclick = newPrompt;");
    expect(v).toContain('post(`/pcs/${encodeURIComponent(p.id)}/prompt`, {})');
    // The longer setup timeline would repeat the same steps meanwhile.
    expect(v).toContain("(neverSeen ? '' : tlCard)");
  });
});

describe('the tiles', () => {
  it('say Not paired, Online, Offline with when, Access suspended or Disconnected', () => {
    expect(helpers.pcConnTile({}, { status: 'never' }, true)).toEqual(['Not paired', 'warn', 'Set up in Connector ›']);
    expect(helpers.pcConnTile({}, { status: 'online', online: true, version: '1.2.0' }, false)).toEqual(['Online', 'ok', 'Connector 1.2.0']);
    expect(helpers.pcConnTile({}, { status: 'online', online: true }, false)).toEqual(['Online', 'ok', '']);
    expect(helpers.pcConnTile({ last_seen_at: 5 }, { status: 'offline', online: false }, false)).toEqual(['Offline', 'bad', 'Last seen 5m ago']);
    expect(helpers.pcConnTile({}, { status: 'offline', online: false }, false)).toEqual(['Offline', 'bad', '']);
    expect(helpers.pcConnTile({}, { status: 'suspended' }, false)).toEqual(['Access suspended', 'warn', '']);
    expect(helpers.pcConnTile({}, { status: 'disconnected' }, false)).toEqual(['Disconnected', 'bad', '']);
  });
  it('are a button that opens its tab, or plain without one, and leave out an empty line', () => {
    expect(helpers.pcTile('Connector', 'Not paired', 'warn', 'Set up in Connector ›', 'connector')).toBe(
      '<button type="button" data-pc-go="connector" class="pc-tile"><span class="pc-tile-k">Connector</span><span class="pc-tile-v" data-tone="warn">Not paired</span><span class="pc-tile-s">Set up in Connector ›</span></button>');
    expect(helpers.pcTile('GPU', '1 share')).toBe('<div class="pc-tile"><span class="pc-tile-k">GPU</span><span class="pc-tile-v">1 share</span></div>');
    expect(helpers.pcTile('<b>', '<i>')).not.toContain('<b>');
    // A tile whose tab is not on the page (Compute without its module) loses the link.
    expect(v).toContain("$$('[data-pc-go]').forEach((tile) => { const tab = $('#pc-tab-' + tile.dataset.pcGo); if (tab) tile.onclick = () => { select(tab); tab.focus(); }; else tile.removeAttribute('data-pc-go'); });");
  });
  it('take module tiles after the Connector tile, through the pc.tiles slot and the pcTile building block', () => {
    expect(v).toContain("inlineConsoleCards('pc.tiles', id, adm)");
    expect(v).toContain("${pcTile('Connector', cnV0, cnT0, cnS0, 'connector')}${tileCards.html}</div>");
    expect(v).toContain("tileCards.mount($('#pcTiles'), re);");
    expect(read('server', 'src', 'modules', 'registry.ts')).toContain("'pc.overview', 'pc.tiles'] as const;");
    expect(js).toMatch(/const consoleComponents = \(\) => Object\.freeze\(\{[\s\S]*?deliveryLine, pcTile,/);
  });
  it('go two per row on a phone, and use tokens only', () => {
    const phone = css.slice(css.indexOf('.pc-hero{'), css.indexOf('\n}\n', css.indexOf('@media (max-width:767px){\n  .pc-tiles')) + 3);
    expect(phone).toContain('.pc-tiles{grid-template-columns:repeat(2,minmax(0,1fr))}');
    expect(phone).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
  });
});

describe('This PC', () => {
  it('opens with a header card: icon, name with Rename, status, what it is and when it was added', () => {
    expect(v).toContain('<div class="pcard kd-card pc-hero" id="pcHero"><span class="pc-hero-ico" aria-hidden="true">${ic(\'server\')}</span>');
    expect(v).toContain("${tmgBtn('pcRename', 'Rename', 'Rename this PC', 'ghost')}");
    expect(v).toContain("[br.os, br.version && cn.status === 'never' ? 'bridge ' + br.version : null, `added ${dt(p.created_at)}`].filter(Boolean).join(' · ')");
    expect(v).toContain("${canRm ? '<button type=\"button\" class=\"btn sm only-d\" id=\"pcRemoveTop\">Remove PC…</button>' : ''}");
    expect(v).toContain("['overview', 'This PC', heroCard + tilesRow +");
  });
  it('with no agents shows one dashed card that adds the first, and no empty Agents card', () => {
    expect(v).toContain('<b>Add the first agent to this PC</b><span class="meta">A session key lets an agent client on this PC sign in.</span>');
    expect(v).toContain("const agCard = !agAll.length ? (on ? agEmpty : '') :");
    expect(v).toContain('id="pcKey"');
    expect(css).toContain('.pc-empty{display:flex;align-items:center;gap:var(--s4);padding:var(--s4) var(--s5);border:1px dashed var(--line-2)');
  });
});

describe('the Connector tab', () => {
  it('shows Open connector console only while the connector is online, instead of a disabled button', () => {
    expect(v).toContain('const consoleButton = adm && cn.online ? `<button');
    expect(v).not.toContain('The connector must be online.');
    expect(v).toContain("${kvIf('Last seen', cn.online && p.last_seen_at ? `${ago(p.last_seen_at)} ago` : '')}");
  });
  it('has three action tiles: Check this PC, which needs the connector, Suspend or Resume access, and Re-enrol PC as risky', () => {
    expect(v).toContain("pcAct('check', 'info', 'Check this PC',");
    expect(v).toContain("${noConn ? 'Needs the connector' : 'Check this PC'}");
    expect(v).toContain("const noConn = cn.status === 'never' && !pcHasBridge(p);");
    expect(v).toContain("on && !noConn && !openK.has('check') ? '' : ' disabled'");
    expect(v).toContain("pcAct('pause', 'warn', 'Suspend access',");
    expect(v).toContain("pcAct('rot', 'bad', 'Re-enrol PC',");
    expect(v).toContain('id="pcReEnrol">Re-enrol…</button>');
    const tile = helpers.pcAct('rot', 'bad', 'Re-enrol PC', 'One line.', '<button>Go</button>');
    expect(tile).toBe('<div class="pc-act" data-tone="bad"><span class="pc-act-ico" aria-hidden="true"><svg data-i="rot"></svg></span><b class="pc-act-t">Re-enrol PC</b><span class="meta">One line.</span><button>Go</button></div>');
    expect(css).toContain('.pc-act[data-tone=bad] .pc-act-ico{background:var(--bad-soft);color:var(--bad-t)}');
  });
  it('keeps the Actions card for results and orders only, and drops the Connector access card', () => {
    expect(v).toContain('const acCard = !(chkRows || rc || (cn.update_available && on && !openUpd) || openUpd || recentActions.length) ? \'\' :');
    expect(v).not.toContain("kd('Connector access')");
    expect(v).not.toContain("row({ lead: ic('check'), title: 'Check this PC'");
  });
});

describe('nothing for what never happened', () => {
  it('says no "never seen", and leaves out a description that only repeats the name', () => {
    expect(v).not.toContain("'never seen'");
    expect(v).toContain("const seen = p.last_seen_at ? `last seen ${ago(p.last_seen_at)} ago` : '';");
    expect(v).toContain("meta: [on ? 'Active' : 'Suspended', seen].filter(Boolean).join(' · ')");
    const md = new Function('mdPlain', `${block('const pcDescKey = ', 'function pcRow(')}\nreturn pcDesc;`)((s: string) => s) as (p: object) => string;
    expect(md({ name: 'lab-gpu-07', description: 'Lab GPU 07' })).toBe('');
    expect(md({ name: 'lab-gpu-07', description: 'lab-gpu-07' })).toBe('');
    expect(md({ name: 'lab-gpu-07', description: 'The lab GPU server' })).toBe('The lab GPU server');
    expect(md({ name: 'lab-gpu-07' })).toBe('');
    expect(v).toContain('<span class="meta ctx-meta">${mdText(desc)}</span>');
  });
  it('draws no "None active or pending", "Not set" or "No paired connector" on the page', () => {
    for (const s of ['None active or pending', "'Not set'", 'No paired connector']) expect(v).not.toContain(s);
  });
});
