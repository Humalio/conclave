/**
 * Empty fields and empty sections are hidden, not labelled empty (docs/design-guidelines.md, layout rule 12). On the PC page
 * a row the connector has not reported is left out, the Usage card is drawn only once usage is reported, and the Work on
 * this machine card only while there is work to list.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const guide = readFileSync(join(process.cwd(), '..', 'docs', 'design-guidelines.md'), 'utf8');
const fn = (name: string) => { const i = js.indexOf(`function ${name}(`); return js.slice(i, js.indexOf('\n}\n', i) + 3); };

describe('the PC page hides what has no value', () => {
  it('states the rule in the design guidelines, next to the fold-out rule', () => {
    const at = guide.indexOf('11. **No fold-out for one or two lines or fields');
    const rule = guide.indexOf('12. **Empty fields and empty sections are hidden, not labelled empty.**');
    expect(at).toBeGreaterThan(-1);
    expect(rule).toBeGreaterThan(at);
  });

  it('draws a row only when it has a value, and 0 or Off still show', () => {
    const kvIf = new Function(`const kv = (l, v) => '[' + l + ': ' + v + ']';\n${js.split('\n').find((l) => l.startsWith('const kvIf ='))}\nreturn kvIf;`)() as (l: string, v: string) => string;
    expect(kvIf('Cost', '')).toBe('');
    expect(kvIf('Cache read', '0')).toBe('[Cache read: 0]');
    const sw = new Function(`${js.split('\n').find((l) => l.startsWith('const cnSw ='))}\nreturn cnSw;`)() as (v: boolean | null) => string;
    expect([sw(null), sw(false), sw(true)]).toEqual(['', 'Off', 'On']);
  });

  it('leaves out the Work on this machine card while there is no work, heading and hints included', () => {
    const card = new Function('kd', 'esc', 'wkRow', `${fn('wkCard')}return wkCard;`)((t: string) => `<h3>${t}</h3>`, (s: string) => s, () => '<row>') as (r: object) => string;
    expect(card({ work: [], open: 0, ended: 0 })).toBe('');
    const shown = card({ work: [{}], open: 1, ended: 0 });
    expect(shown).toContain('id="pcWork"');
    expect(shown).toContain('<h3>Work on this machine</h3>');
    expect(shown).toContain('From task reports, machine holds and GPU leases.');
    expect(js).not.toContain('No work reported here in the last 24 hours.');
  });
});
