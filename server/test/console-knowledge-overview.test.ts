import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const start = source.indexOf('function kgHealth(');
const end = source.indexOf('const kgAka', start);
const render = runInNewContext(`${source.slice(start, end)}\n({ overview: kgOverview, coverage: kgCoverage })`, {
  vaultRoot: () => '/vault', esc: String, fmt: String, kTok: String,
  none: (_icon: string, text: string) => text, overline: (text: string) => text,
  info: () => '', row: (r: { title: string; meta?: string }) => `${r.title} ${r.meta || ''}`,
  kv: (label: string, value: string) => `${label} ${value}`,
  raw: String, ic: () => '', kgPct: (n: number, d: number) => n / d * 100, kgMeter: String,
  pill: String, ago: () => '1 h', kd: (title: string) => title, vlHref: (path: string, anchor: string) => `${path}#${anchor}`,
  plural: (n: number, name: string) => `${n} ${name}${n === 1 ? '' : 's'}`, kgShowFolder: String,
  api: async () => ({ entity: { id: 'entity-one', name: 'Motion' }, claims: [
    { subject_id: 'entity-one', object_id: 'entity-two', object_name: 'CAD', predicate: 'applies_to' },
  ] }),
}) as { overview: (health: object) => Promise<{ b: string }>; coverage: (health: object) => { b: string } };

describe('Knowledge overview', () => {
  it('uses one message when the vault has no knowledge activity', async () => {
    const { b } = await render.overview({ notes: 0, claims: 0, curator_spend_today: { used_tokens: 0, cap_tokens: 200_000 } });
    expect(b).toContain('Add a note in Contents');
    for (const label of ['Notes indexed', 'Coverage by folder', 'Curator spend today', 'Queue and review']) {
      expect(b).not.toContain(label);
    }
  });

  it('points to the Graph tab from Overview and shows folder counts on Coverage', async () => {
    const health = { notes: 2, claims: 1, coverage_pct: 0, coverage_by_folder: { Reports: { notes: 2, current: 0 } },
      oldest_queued_age_ms: 0, curator_spend_today: { used_tokens: 0, over_budget_blocks: 1 } };
    const { b } = await render.overview(health);
    expect(b).toContain('Notes indexed');
    expect(b).toContain('<section class="pcard kg-graph-card">Graph');
    expect(source).toContain("kd('Graph', '<button type=\"button\" class=\"btn sm\" data-kg-tab=\"graph\">Open the graph</button>')");
    expect(b).not.toContain('Entity graph');
    expect(b).not.toContain('0 of 2 notes indexed');
    expect(render.coverage(health).b).toContain('0 of 2 notes indexed');
    expect(b).toContain('Oldest queued job');
    expect(b).toContain('Jobs blocked by a budget');
    expect(b).not.toContain('Curator spend today');
    expect(b).not.toContain('Current summaries');
  });
});
