/**
 * Map feed and demo bar (task: the Map's recent-calls list is readable, and a hub without the story drops the replay controls).
 * A browser test is not practical here: static checks of the console source.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (f: string) => readFileSync(join(process.cwd(), 'public', f), 'utf8').replace(/\r\n/g, '\n');
const css = read('style.css').replace(/\/\*[\s\S]*?\*\//g, ''), app = read('app.js');

describe('the Map recent-calls feed', () => {
  it('keeps a minimum height where it takes its height from the graph card (contain:size)', () => {
    const m = /\.tg-wrap>\.tg-feed\{([^}]*)\}/.exec(css);
    expect(m, 'the wide-screen feed rule').toBeTruthy();
    expect(m![1]).toContain('contain:size');
    const min = /min-height:\s*(\d+)px/.exec(m![1]);
    expect(min).toBeTruthy();
    expect(+min![1]).toBeGreaterThanOrEqual(240);
  });
});

describe('the demo bar', () => {
  const at = app.indexOf('body = !demoHasStory() ?');
  const none = app.slice(at, app.indexOf('`', app.indexOf('`', at) + 1) + 1);

  it('shows the speed, act and Replay controls only when the story is on the hub or a replay has run', () => {
    expect(app).toContain("const demoHasStory = () => (DEMO.info?.acts?.length || 0) > 0 && (S.teams.some((t) => t.name === 'Case Command') || DEMO.info.state.phase !== 'idle');");
    expect(at).toBeGreaterThan(0);
  });

  it('a hub without the story offers one Load demo story button and no act controls', () => {
    expect(none).toContain('${tour}');
    expect(none).toContain('id="demoLoad"');
    expect(none).toContain('Load demo story');
    expect(none).not.toMatch(/demoFrom|demoUntil|data-demo-pace|demoGo/);
  });

  it('links the setup tour to the real project, team and module screens', () => {
    const tour = app.slice(app.indexOf('async function demoWelcome('), app.indexOf('function demoDraw()'));
    expect(tour).toContain("admPrjNew((p) => { DEMO.tourProjectId = p.id; resume('team-intro'); });");
    expect(tour).toContain('const sh = demoPromptSheet(panel())');
    expect(tour).toContain("$('#demoIntroTitle', sh).focus({ preventScroll: true })");
    expect(tour).toContain('Set up later');
    expect(tour).toContain("button('setup', 'Change optional tools'");
    expect(tour).toContain("go('team', team.id)");
    expect(tour).toContain("go('tbuild', prjTakesTeam(selectedProject) ? pid : undefined)");
    expect(tour).toContain("button('finish', 'Do this later'");
    expect(tour).not.toContain('demo-tour-more');
    expect(tour).toContain("demoModulePrompt(modules, () => resume('project'), () => resume(previous))");
    expect(tour).toContain('filter((m) => Object.hasOwn(DEMO_MODULE_GUIDE, m.id))');
    expect(tour).toContain('Number(a.on) - Number(b.on)');
    expect(tour).toContain("'Work without Blueprint'");
  });

  it('explains what Conclave does before asking the operator to start setup', () => {
    const tour = app.slice(app.indexOf('async function demoWelcome('), app.indexOf('function demoDraw()'));
    expect(tour).toContain("demoPromptContent('logo', 'Welcome to Conclave'");
    expect(tour).toContain("button('setup', modules.length ? 'Review tools' : 'Set up a project', 'pri')");
    expect(tour).toContain("button('finish', 'Explore on my own'");
  });

  it('lets the operator choose the state of each tool', () => {
    const prompt = app.slice(app.indexOf('function demoModulePrompt('), app.indexOf('async function demoWelcome('));
    expect(prompt).toContain('const m = modules[index]');
    expect(prompt).toContain('data-demo-module-change>Turn on');
    expect(prompt).toContain('data-demo-module-change>Turn off');
    expect(prompt).toContain('data-demo-module-skip>Keep on');
    expect(prompt).toContain('data-demo-module-skip>Leave off');
    expect(prompt).toContain('<strong>If it’s off</strong>');
    expect(prompt).not.toContain('Currently');
    expect(prompt).toContain('closeSheet(); next();');
    expect(prompt).toContain('await post(`/demo/modules/${encodeURIComponent(m.id)}/state`, { on: !on })');
  });

  it('Load demo story replays every act, instant, and asks once more first', () => {
    expect(app).toContain("arm(load, () => demoReplay({ pace: 'instant', from: 0, until: Math.max(0, ...(DEMO.info.acts || []).map((a) => a.act)) }), DEMO_CONFIRM);");
  });

  it('the Explore sheet always keeps its Replay lead: it is another way to start the story on a fresh hub', () => {
    expect(app).toContain('<div class="demo-replay-lead">');
    expect(app).not.toContain('demoHasStory() ? `<div class="demo-replay-lead">');
  });

  it('redraws the bar when the hub is erased or filled, without redrawing on every refresh', () => {
    expect(app).toContain('DEMO.shown !== demoHasStory()) demoDraw()');
  });
});
