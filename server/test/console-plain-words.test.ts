/**
 * The plain-words pass: the console names things as the operator would, every route and id is kept, and the Ideas list has an All tab so a
 * search covers every idea. Source checks on public/app.js and index.html.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

describe('plain words in the console', () => {
  it('Sessions is Access and agents (Agents on Home) and Topology is Map in the tabs, the titles and the Home figure, with the routes kept', () => {
    expect(html).toContain('<button data-go="sessions"><svg class="i"><use href="#i-key"/></svg>Access and agents</button>');
    expect(html).toContain('data-go="topology">Map</button>');
    expect(js).toContain("{ id: 'ses', l: 'Agents', go: 'sessions'");
    expect(js).toContain("sessions: navRoot('Access and agents')");
    expect(js).toContain("topology: navRoot('Map')");
    expect(js).toContain("t: `${ic('graph')}Map`");
    expect(js).toContain("['Map', 'topology'], ['Chats', 'chats']");
    expect(js).toContain("['Access and agents', 'sessions'], ['PCs', 'pcs']");
    // The ids and routes did not move.
    expect(js).toContain('VIEWS.topology');
    expect(js).toContain('VIEWS.reset');
    expect(js).toContain("data-go=\"reset\"");
  });

  it('the hub-wide Reset is Delete hub data, in the title, the danger zone, the sheet and its button', () => {
    expect(js).toContain("t: `${ic('rot')}Delete hub data`");
    // Settings lists it by that name (the danger zone row went with the Settings index).
    expect(js).toContain("['Delete hub data', 'reset']");
    expect(js).toContain("reset: navUnder(() => ['db'], 'Delete hub data')");
    expect(js).toContain("title: `Delete ${plural(n, 'part')}?`");
    expect(js).toContain("${ic('trash')}Delete</button>");
    expect(js).not.toContain("Reset selected");
  });

  it('adds a PC in one place: New lists the app key with one line that sends a new PC to Add PC', () => {
    expect(js).toContain("{ label: 'App key', val: 'For a PC set up by hand; use Add PC instead', icon: 'app', wrap: true, fn: () => go('app') }");
    expect(js).not.toContain("'Device and app'");
    expect(js).not.toContain("label: 'App key', val: 'for a PC'");
    expect(js).not.toMatch(/data-go="app" title="Create an app key/);
  });

  it('internal terms are put in plain words', () => {
    for (const gone of ["'Woken run'", "'Calls / cycle'", "'Compactions'", "'Set a baseline'", "app key cap", "'Lease expired", 'Work in motion']) expect(js).not.toContain(gone);
    for (const now of ["'Run the hub started'", "'Calls per task'", 'Starting point', "'Work in progress'", "'Time ran out, open again'"]) expect(js).toContain(now);
    expect(js).toContain('data-map-route="machines">PCs and apps');
    expect(html).not.toContain('id="fleetCard"');
    expect(html).toContain('<h2 id="expH">Folder reach</h2>');
    expect(html).toContain('<h2 id="wmH">Work in progress</h2>');
  });

});
