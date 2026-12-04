/** Operator console: the Requests popup (the Assistant icon's, on a phone the bot icon in the header) stays open across the
 *  background refresh. That refresh redraws the screen under it every 10 s through openD, and openD closes the popup and any
 *  sheet, so it waits while either is open, as it already did for a sheet; the redraw after a hub restart waits the same way.
 *  The refresh condition is run from app.js with the popup open, with a sheet open, and with neither. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');

/** From `start` to the end of the next `end` after it. */
function cut(start: string, end: string, from = 0): string {
  const a = js.indexOf(start, from), b = js.indexOf(end, a + start.length);
  expect(a, start).toBeGreaterThan(-1);
  expect(b, `${start} … ${end}`).toBeGreaterThan(-1);
  return js.slice(a, b + end.length);
}
const line = (start: string) => cut(`\n${start}`, '\n').trim();
const CONDITION = '\n    if (!viewLoading && !SHEET && !RQ_POP && REFRESH_VIEWS.has(DR.type)';

/** The refresh's redraw step on a screen that refreshes (PCs, where the popup was seen closing), with what is open over it. */
async function tick(over: { RQ_POP?: unknown; SHEET?: unknown }) {
  const opened: unknown[][] = [];
  const real: Record<string, unknown> = {
    DR: { type: 'pcs', arg: '' }, SHEET: null, RQ_POP: null, viewLoading: false, MEM_DRAW: null, viewEdited: false,
    document: { activeElement: null }, $: () => ({ contains: () => false, focus: () => {} }), Set,
    openD: async (...a: unknown[]) => { opened.push(a); }, ...over,
  };
  const scope = new Proxy(real, { has: () => true, get: (t, k) => (k === Symbol.unscopables ? undefined : t[k as string]) });
  await (new Function('scope', `with (scope) {
    ${line('const REFRESH_VIEWS = ')}
    ${line('const viewInUse = ')}
    return async () => { ${cut(CONDITION, '\n    }')} };
  }`)(scope) as () => Promise<void>)();
  return opened;
}

describe('console: the Requests popup stays open across the background refresh', () => {
  it('redraws the screen when nothing is open over it', async () => {
    expect(await tick({})).toEqual([['pcs', '', true]]);
  });

  it('waits while the Requests popup is open, as it does while a sheet (the Assistant) is open', async () => {
    expect(await tick({ RQ_POP: { typ: 'asks', arg: '' } })).toEqual([]);
    expect(await tick({ SHEET: { sh: {} } })).toEqual([]);
    expect(await tick({ RQ_POP: { typ: 'asks', arg: '' }, SHEET: { sh: {} } })).toEqual([]);
  });

  it('waits because the redraw would close them: openD closes the popup and the sheet', () => {
    const openD = cut('\nasync function openD(', '\n  reqPopClose();');
    expect(openD).toContain('closeSheet(); // a sheet belongs to the screen it was opened on');
    expect(openD.endsWith('reqPopClose();')).toBe(true);
  });

  it('keeps them open after a hub restart too, until they are closed', () => {
    expect(cut('\nasync function hubBack(', '\n}')).toContain('if (!SHEET && !RQ_POP) restoreRoute();');
  });

  it('runs the Assistant\'s own 3 s poll inside the dialog, without redrawing the screen under it', () => {
    const poll = line('  ASST.timer = setInterval(');
    expect(poll).toContain('asstLoad(true)');
    expect(cut('\nasync function asstLoad(', '\n}')).not.toMatch(/openD\(|closeSheet\(|reqPopClose\(/);
  });
});
