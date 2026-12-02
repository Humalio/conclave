/**
 * Core names no account-module role or record (docs/modules.md, "Team approvals" and "Agent links"): who approves for a
 * team, the people who work in a project and the invites that bring their agents in are the Users module's words. Core asks
 * the TeamApprovals and AgentLinks hooks and builds its texts from the hook's noun; the stored and wire strings
 * (`via: 'decider'`, `not_decider`, `author_kind = 'collaborator'`, `blueprint.member_board`, `invite_refused`) live in the
 * Users module. This scans core's own server code and its console (public/) for the words: the console draws who decides,
 * the shared board switch, delegation and the people labels from the Users module's console slots (docs/modules.md,
 * "Console slots").
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const src = fileURLToPath(new URL('../src/', import.meta.url));
const pub = fileURLToPath(new URL('../public/', import.meta.url));
// An invite word where a word starts: `room_invite`, the agent messaging tool, does not count by its name alone.
const NAMES = /decider|collaborator|member.?board|\binvit/i;
/** Hits still allowed per file, each with its reason; a new hit anywhere fails. */
const ALLOWED: Record<string, { hits: number; why: string }> = {
  // The connector's short prompt for a linked PC: text released connectors and their agents read (`code_kind: invite`, `conclave setup redeem`).
  'connector/identity.ts': { hits: 14, why: "the short prompt's wire text" },
  'admin/onboardingApi.ts': { hits: 4, why: "passes the short prompt's invite field" },
  // Connector 1.0.8 and older redeem on a route of their own; the hub answers it with "update this connector".
  'onboarding/http.ts': { hits: 2, why: 'the old redeem route, kept to refuse it' },
  'onboarding/onboarding.ts': { hits: 3, why: "the old redeem route's refusal, and a stored audit reason of pairing" },
  // Rooms: an agent invites another agent to a room (agent messaging, no person).
  'mcp/tools.ts': { hits: 7, why: 'room invites' },
  'messaging/messaging.ts': { hits: 2, why: 'room invites' },
  'policy/catalogue.ts': { hits: 1, why: 'room invites' },
  'policy/ownerScope.ts': { hits: 3, why: 'room invites' },
  // The console's names for the Users module's project.people slot: its inviteAgent method, the Add option behind it and the project menu's Invite someone.
  'public/app.js': { hits: 3, why: 'the project.people slot and its labels' },
};
/** A file's text: public/<name> is the console's, anything else is under src/. */
const read = (file: string) => readFileSync(file.startsWith('public/') ? join(pub, file.slice(7)) : join(src, file), 'utf8');
const hitLines = (file: string) => read(file).split('\n').filter((line) => NAMES.test(line));

/** The console's own scripts, styles and page, as public/<name>. */
const consoleFiles = () => readdirSync(pub).filter((name) => /\.(js|css|html)$/.test(name)).map((name) => 'public/' + name);

/** Core's own .ts files. A top-level folder with a module.ts is a folder module the module test runner copied in: not core. */
function coreFiles(dir = src): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return dir === src && existsSync(join(path, 'module.ts')) ? [] : coreFiles(path);
    return name.endsWith('.ts') ? [relative(src, path).split('\\').join('/')] : [];
  });
}

describe('core names', () => {
  it('names no decider, collaborator, member board or invite in its own code or console', () => {
    const files = [...coreFiles(), ...consoleFiles()];
    expect(files.length).toBeGreaterThan(100);
    expect(files).toEqual(expect.arrayContaining(['public/app.js', 'public/style.css', 'public/index.html']));
    const found: Record<string, string[]> = {};
    for (const file of files) {
      const lines = hitLines(file);
      if (lines.length) found[file] = lines.map((line) => line.trim().slice(0, 160));
    }
    const over = Object.entries(found).filter(([file, lines]) => lines.length > (ALLOWED[file]?.hits ?? 0));
    expect(Object.fromEntries(over)).toEqual({});
  });

  it('keeps each allowance exact, so a cleared file drops it', () => {
    for (const [file, { hits }] of Object.entries(ALLOWED)) expect({ file, n: hitLines(file).length }).toEqual({ file, n: hits });
  });
});
