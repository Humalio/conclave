/**
 * The team request approval screen (docs/dashboard-ux.md, Work workspace; docs/design-guidelines.md, Decision first): a plain
 * summary first, then sections that start closed and open by themselves only where a warning points. Static, like
 * console-nav.test.ts: the functions and VIEWS.ob from public/app.js run in vm.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const read = (f: string) => readFileSync(join(process.cwd(), 'public', f), 'utf8').replace(/\r\n/g, '\n');
const js = read('app.js'), css = read('style.css');
const at = (s: string) => { const i = js.indexOf(`\n${s}`); if (i < 0) throw new Error(`app.js has no ${s}`); return i + 1; };
const part = (s: string, end: string) => { const i = at(s); return js.slice(i, js.indexOf(end, i) + end.length); };
const line = (name: string) => part(`const ${name} = `, '\n');

const SRC = [
  ...['esc', 'cap', 'pill', 'plural', 'ago', 'OB_ST', 'obPill', 'OB_CLIENTS', 'obClient', 'OB_TR', 'obTr', 'obAccess', 'obPlace', 'obVerb', 'obText', 'OB_SRC', 'obSrcText', 'obHist', 'ownLabel', 'ownOpts', 'ownField',
    'OB_OPEN', 'obList', 'obFold', 'tfNameClash'].map(line),
  part('const obSlots = ', '\n}));\n'), part('const obWarnSec = ', '\n};\n'), part('function obTplWords(', '\n}\n'), part('function obAccessWords(', '\n}\n'), part('function obRolesLine(', '\n}\n'), part('function obSummaryH(', '\n}\n'),
  'const VIEWS = {};\n', part('VIEWS.ob = async (id) => {', '\n};\n'),
].join('');

/** A stand-in page: one element per selector, keeping what the view writes into it and the handlers it binds. */
const els = new Map<string, any>();
const el = (sel: string) => {
  if (!els.has(sel)) els.set(sel, { innerHTML: '', textContent: '', value: '', hidden: false, checked: false, classList: { contains: () => false }, on: {} as Record<string, (e: unknown) => void>,
    addEventListener(ev: string, fn: (e: unknown) => void) { this.on[ev] = fn; }, focus() {} });
  return els.get(sel);
};
const seen = { edits: 0, posts: [] as { path: string; body: any }[] };

const answers: Record<string, unknown> = {};
const ctx = vm.createContext({
  $: el, $$: (sel: string) => (sel === '[data-oba="go"]' ? [el(sel)] : []), markEdited: () => { seen.edits++; }, run: (fn: () => unknown) => fn(),
  post: async (path: string, body: unknown) => { seen.posts.push({ path, body: JSON.parse(JSON.stringify(body)) }); return {}; }, toast: () => {}, obDecided: () => {}, refresh: async () => {}, openD: () => {},
  S: { tpl: [{ id: 't1', name: 'Vault writer', rules: [] }], me: { id: 'u1', vault_alias: 'Vault' } },
  ic: (n: string) => `<i data-ic="${n}"></i>`, info: () => '', kd: (t: string) => `<h3>${t}</h3>`, kv: (k: string, v: string) => `<div class="kv">${k}: ${v}</div>`,
  row: () => '', none: () => '', dt: () => 'today', switchBtn: () => '<button class="switch"></button>', twRow: (l: string) => `<div>${l}</div>`,
  obSetupCard: () => '', DIR_CAT_LABEL: {}, ownUsers: async () => [{ id: 'u1', display_name: 'Operator', role: 'admin' }],
  api: async (p: string) => answers[decodeURIComponent(p.split('/')[2] || '')],
});
vm.runInContext(SRC + '\nthis.F = { VIEWS, OB_OPEN, obWarnSec, obAccess, obTplWords, obAccessWords, obRolesLine, obSummaryH, obFold };', ctx);
const F = (ctx as unknown as { F: Record<string, any> }).F;

/** The text a person reads: block ends become line breaks, tags go. */
const text = (h: string) => h.replace(/<\/(p|li|div)>|<\/button>|<\/span>/g, '\n').replace(/<[^>]+>/g, '').replace(/\n+/g, '\n').trim();
const agent = (label: string, more: object = {}) => ({ label, role: 'Contributor', include: true, bound: true, access: 'that writes Platform', ...more });
const model = (more: object = {}) => ({ pc: 'lab-vm-03', team: 'Team Grants', project: 'Grants', newTeam: false, owner: 'you', warnings: 0, rules: 0, kept: 0, root: false, agents: [agent('Platform developer'), agent('Viewer developer', { access: 'that reads Viewer' })], ...more });

describe('the summary card says what approving does, in plain sentences', () => {
  it('names the PC, the agents, their access, the keys and the owner', () => {
    expect(text(F.obSummaryH(model()))).toBe(['The PC lab-vm-03 asks to add 2 agents to the Team Grants team.', 'Platform developer, a contributor that writes Platform', 'Viewer developer, a contributor that reads Viewer', 'Keys work only from that PC · Owner: you', 'No warnings'].join('\n'));
  });

  it('a new team is created, in its project; agents left out and free keys are said', () => {
    const t = text(F.obSummaryH(model({ newTeam: true, agents: [agent('A'), agent('B', { bound: false }), agent('C', { include: false })], owner: 'No owner' })));
    expect(t).toContain('The PC lab-vm-03 asks to create the Team Grants team in the Grants project, with 3 agents.');
    expect(t).toContain('Left out: C');
    expect(t).toContain('Keys work only from that PC, except for B · Owner: No owner');
    expect(t).not.toContain('C, a contributor');
    expect(text(F.obSummaryH(model({ agents: [agent('A', { bound: false })] })))).toContain('Keys work from any permitted PC');
    expect(text(F.obSummaryH(model({ pc: undefined })))).toContain('An unknown PC asks to add');
  });

  it('chips open their section: warnings, agent-written rules, a write on the whole vault', () => {
    const h = F.obSummaryH(model({ warnings: 2, rules: 3, kept: 0, root: true }));
    expect(text(h)).toContain('2 warnings\n3 agent-written rules, none kept\nWrites the whole vault');
    for (const k of ['warn', 'rules', 'agents']) expect(h).toContain(`data-obgo="${k}"`);
    expect(h).not.toContain('No warnings');
    expect(text(F.obSummaryH(model({ rules: 1, kept: 1 })))).toContain('1 agent-written rule, 1 kept');
  });

  it('escapes every name from the request', () => {
    const h = F.obSummaryH(model({ pc: '<b>pc', team: '<img>', owner: '<o>', agents: [agent('<script>', { access: 'that writes <x>' })] }));
    expect(h).not.toMatch(/<script>|<img>|<o>|<x>/);
  });

  it('puts access in words', () => {
    const w = (folders: unknown, tpl: unknown = null) => F.obAccessWords(folders, tpl, '/Vault');
    expect(w([{ path: '/Vault/A', access: 'write' }, { path: '/Vault/B', access: 'read' }])).toBe('that writes A; reads B');
    expect(w([{ path: '/Vault', access: 'write' }])).toBe('that writes the whole vault');
    expect(w(['a', 'b', 'c', 'd', 'e'].map((p) => ({ path: `/Vault/${p}`, access: 'read' })))).toBe('that reads a, b, c and 2 more');
    expect(w([{ path: '', access: 'read' }])).toBe('with no vault access');
    expect(F.obRolesLine([{ team_role: 'worker' }, { team_role: 'worker' }])).toBe('2 roles, both contributors');
    expect(F.obRolesLine([{ team_role: 'coordinator' }, { team_role: 'worker' }, { team_role: 'worker' }])).toBe('3 roles: 1 coordinator, 2 contributors');
  });
});

describe('a permission template is said in plain words', () => {
  const allow = (actions: string[], resource: string) => ({ effect: 'allow', actions, resource });
  const files = allow(['tool.invoke'], 'tool:file_*'), vault = 'path:/Vault/**';
  const words = (...rules: object[]) => F.obTplWords({ name: 'T', rules }, '/Vault');

  it('says what the built-in templates allow', () => {
    expect(words(files, allow(['tool.invoke'], 'tool:graph_context'), allow(['fs.list', 'fs.read', 'fs.search'], vault))).toBe('reads the whole vault');
    expect(words(files, allow(['fs.list', 'fs.read', 'fs.search', 'fs.create', 'fs.update', 'fs.history'], vault))).toBe('writes the whole vault');
    expect(words(files, allow(['fs.list', 'fs.read', 'fs.search', 'fs.history'], vault), allow(['task.review'], 'team:*'))).toBe('reads the whole vault; reviews tasks');
    expect(words(files, allow(['fs.read'], vault), allow(['task.create', 'task.assign', 'task.complete', 'task.block', 'team.report', 'team.complete'], 'team:*'))).toBe('reads the whole vault; manages tasks; reports on and completes the team');
  });

  it('claims a task or team ability only where a rule on teams gives it', () => {
    for (const on of ['tool:*', 'agent:*', 'graph:*']) expect(words(allow(['*'], on))).toBe('has other permissions');
    expect(words(allow(['task.review', 'task.create'], 'tool:*'))).toBe('no access');
    expect(words(allow(['*'], 'team:*'))).toBe('reviews tasks; manages tasks; reports on and completes the team; has other permissions');
    expect(words(allow(['task.block'], 'team:*'))).toBe('blocks tasks');
    expect(words(allow(['task.create', 'task.assign'], 'team:*'), allow(['team.report'], 'team:*'))).toBe('creates and assigns tasks; reports on the team');
    expect(words(allow(['task.review', 'team.complete'], 'team:team_docs'))).toBe('reviews tasks in some teams; completes some teams');
    expect(words(allow(['task.claim'], 'team:*'))).toBe('has other permissions');
    for (const on of ['team:**', 'team:team_*']) expect(words(allow(['task.review'], on))).toBe('reviews tasks');
  });

  it("says a custom template's folders, other permissions and denials, and nothing it does not allow", () => {
    expect(words(allow(['fs.update'], 'path:/Vault/A/**'), allow(['fs.read'], 'path:/Vault/A/**'), allow(['fs.read'], 'path:/Vault/B/**'))).toBe('writes A; reads B');
    expect(words(allow(['*'], 'path:/**'))).toBe('writes the whole vault');
    expect(words(allow(['fs.read'], vault), allow(['message.send'], 'agent:*'))).toBe('reads the whole vault; has other permissions');
    expect(words(allow(['tool.invoke'], 'tool:message_*'))).toBe('has other permissions');
    expect(words(allow(['fs.*'], vault), { effect: 'deny', actions: ['fs.read'], resource: 'path:/Vault/Private/**' })).toBe('writes the whole vault, except what it denies');
    expect(words()).toBe('no access');
  });

  it('shows it in the summary and in the agent row, not the requested folders', () => {
    const tpl = { name: 'Reviewer', rules: [allow(['fs.read'], vault), allow(['task.review'], 'team:*')] }, asked = [{ path: '/Vault/A', access: 'write' }];
    expect(F.obAccessWords(asked, tpl, '/Vault')).toBe('with the access of the Reviewer template: reads the whole vault; reviews tasks');
    expect(F.obAccess(asked, tpl, '/Vault')).toBe('Reviewer template: reads the whole vault; reviews tasks');
    expect(js).toContain('obAccess(role?.folders, tpl, root)');
    expect(css).toMatch(/\.ob-ag-main small\.ob-tplw\{white-space:normal/); // in full, not cut off
  });
});

const request = (kind: string, warnings: unknown[] = []) => ({
  request: { id: 'obr', kind, state: 'submitted', version: 1, pc: { id: 'pc', name: 'lab-vm-03' }, team_id: kind === 'new_team' ? null : 'tm', team_name: kind === 'new_team' ? null : 'Team Grants', waiting_since: 1, filed_at: 1, warnings },
  written_by_agent: { label: 'agent', body: { team: { name: 'Team Grants', goal: 'Goal' }, project: { name: 'Grants' }, prompt: 'p', rules: [{ title: 'r', source: 'AGENTS.md', text: 't' }], source: { from: 'coordinator' },
    roles: [{ name: 'writer', team_role: 'worker', count: 1, job: 'j', folders: [] }, { name: 'checker', team_role: 'reviewer', count: 1, job: 'j', reviews: ['writer'], folders: [] }] } },
  proposed_slots: [], slots: [], history: [], limits: { max_roles: 8, max_agents: 12, max_per_role: 4 }, standard_directives: [{ key: 'who_decides', title: 't', text: 'x' }],
});
const sections = async (id: string, d: object) => {
  answers[id] = d;
  const r = await F.VIEWS.ob(id);
  return { r, open: Object.fromEntries([...(r.b as string).matchAll(/<details class="ob-sec" data-obs="(\w+)"( open)?>/g)].map((m) => [m[1], !!m[2]])) };
};

describe('the details are folded into sections', () => {
  it('start closed, in order, for a request with no warnings; the decision stays in the header and the phone bar', async () => {
    const more = await sections('a', request('add_agents'));
    expect(Object.keys(more.open)).toEqual(['warn', 'agents', 'rules', 'roles', 'details']);
    expect(Object.values(more.open).some(Boolean)).toBe(false);
    const team = await sections('b', request('new_team'));
    expect(Object.keys(team.open)).toEqual(['warn', 'agents', 'rules', 'roles', 'project', 'how', 'std', 'source', 'details']);
    expect(Object.values(team.open).some(Boolean)).toBe(false);
    for (const k of ['ask', 'deny', 'go']) { expect(team.r.a).toContain(`data-oba="${k}"`); expect(team.r.b).toContain(`data-oba="${k}"`); }
    expect(team.r.b.indexOf('id="obSum"')).toBeLessThan(team.r.b.indexOf('<details'));
    expect(team.r.bar).toContain('Waiting for you');
  });

  it('open by themselves only where a warning points', async () => {
    const w = await sections('c', request('new_team', [{ code: 'write_broad', field: 'roles[0].folders[0]', message: 'm' }, { code: 'goal_has_rules', field: 'team.goal', message: 'm' }]));
    expect(Object.entries(w.open).filter(([, o]) => o).map(([k]) => k)).toEqual(['warn', 'roles', 'project']);
    expect(['roles', 'folders[0]', 'project.kind', 'team.goal', 'team.lease_minutes', 'source', 'requirements', 'body'].map(F.obWarnSec)).toEqual(['roles', 'roles', 'project', 'project', 'how', 'source', 'reqs', '']);
  });

  it('stay as the operator left them through a redraw', async () => {
    F.OB_OPEN.set('d', new Map([['roles', false], ['details', true]]));
    const w = await sections('d', request('add_agents', [{ code: 'no_reviewer', field: 'roles', message: 'm' }]));
    expect(w.open).toMatchObject({ warn: true, roles: false, details: true, agents: false });
    expect(js).toContain("$$('.ob-sec', b).forEach((s) => s.addEventListener('toggle', () => was.set(s.dataset.obs, s.open)));");
  });

  it('an approval that stops opens the section it stops on', () => {
    for (const k of ['agents', 'rules', 'std', 'reqs']) expect(js).toContain(`openSec('${k}');`);
  });

  it('chips are square and the sections one line each', () => {
    expect(css).toMatch(/\.pill\{[^}]*border-radius:var\(--r-chip\)/);
    expect(css).toContain('.ob-sec>summary{display:flex;align-items:center;gap:var(--s2);min-height:var(--h-touch)');
    expect(css).toMatch(/\.ob-sec>summary>\.meta\{[^}]*white-space:normal/); // a long team name wraps on a phone
  });
});

/** Opens the view and binds its handlers on the stand-in page. */
const open = async (id: string, d: object) => { els.clear(); seen.edits = 0; seen.posts = []; await (await sections(id, d)).r.after(); };
const click = (data: string, value: string) => el('#obRoles').on.click({ target: { closest: (sel: string) => (sel === `[data-${data}]` ? { dataset: { [data]: value } } : null) } });

describe('adding or removing a role or a folder is an edit', () => {
  it('marks the screen as edited, and the approval carries it', async () => {
    await open('e', request('add_agents'));
    click('rfa', '0');
    expect(seen.edits).toBe(1);
    click('rfx', '0|0');
    expect(seen.edits).toBe(2);
    click('rx', '1');
    expect(seen.edits).toBe(3);
    el('#obRa').onclick();
    expect(seen.edits).toBe(4);
    click('rfa', '0');
    el('[data-rf="0|0|path"]').value = '/Vault/Notes';
    el('#obRoles').on.input({ target: { dataset: { rf: '0|0|path' }, value: '/Vault/Notes' } });
    await el('[data-oba="go"]').onclick();
    const roles = seen.posts[0]!.body.edits.roles;
    expect(seen.posts[0]!.path).toBe('/onboarding/e/approve');
    expect(roles.map((r: { name: string }) => r.name)).toEqual(['writer', 'role2']);
    expect(roles[0].folders).toEqual([{ path: '/Vault/Notes', access: 'read' }]);
  });

  it('a click elsewhere in the roles is not', async () => {
    await open('f', request('add_agents'));
    click('other', '0');
    expect(seen.edits).toBe(0);
  });
});

describe('the reviewer warnings are for a new team', () => {
  const roles = (...L: object[]) => (kind: string) => { const d = request(kind); (d.written_by_agent.body as { roles: object[] }).roles = L; return d; };
  const worker = (name: string) => ({ name, team_role: 'worker', count: 1, job: 'j', folders: [] });
  const checker = { name: 'checker', team_role: 'reviewer', count: 1, job: 'j', reviews: ['writer', 'gone'], folders: [] };
  const warnings = async (id: string, d: object) => { await open(id, d); return text(el('#obW').innerHTML); };

  it('a new team is told it has no reviewer, or which role nobody reviews', async () => {
    expect(await warnings('g', roles(worker('writer'))('new_team'))).toContain('No reviewer role:');
    expect(await warnings('h', roles(worker('writer'), worker('tester'), checker)('new_team'))).toContain('No role reviews tester.');
  });

  it('agents joining a team are not: the team keeps its own reviewers', async () => {
    expect(await warnings('i', roles(worker('writer'))('add_agents'))).toBe('No warnings.');
    const t = await warnings('j', roles(worker('writer'), worker('tester'), checker)('add_agents'));
    expect(t).not.toContain('No role reviews');
    expect(t).toContain('checker reviews gone, which is no longer in the request.'); // an edit that breaks the plan, in both
    expect((await sections('k', roles(worker('writer'))('add_agents'))).open).toMatchObject({ warn: false, roles: false });
  });
});

describe('a curator request shows Curator in the role selector', () => {
  it('when adding agents to a team and in a new team, so the selector agrees with the summary', async () => {
    for (const kind of ['add_agents', 'new_team']) {
      const d = request(kind);
      (d.written_by_agent.body as { roles: object[] }).roles = [{ name: 'curator', team_role: 'curator', count: 1, job: 'j', folders: [{ path: '/Vault/Notes', access: 'read' }] }];
      await open(`cur-${kind}`, d);
      const h = el('#obRoles').innerHTML as string;
      expect(h).toContain('<option value="curator" selected>Curator</option>');
      expect(h).not.toMatch(/<option value="(coordinator|worker)" selected>/);
    }
  });
});
