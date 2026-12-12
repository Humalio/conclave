/**
 * The built-in modules (modules design, with the spec review's cut of 22 Nov), in mount order: the order the hub had before
 * the registry, so with every module on the tool list, the routes and the jobs are exactly as they were. Each is on unless
 * an administrator switched it off (hub_modules, modules/switch.ts).
 * Modules with a migration directory install their schema when registered.
 */
import { defineModule, ModuleRegistry, MODULE_API, type ModuleManifest } from './registry.js';
import { ASSISTANT_CONTRIBUTES } from '../assistant/contribution.js';
import { registerAssistantTools } from '../mcp/assistantTools.js';
import { registerAssistantApi } from '../admin/assistantApi.js';
import { registerFileReadTools } from '../mcp/fileReadTools.js';
import { registerFileWriteTools } from '../mcp/fileTools.js';
import { registerShareTools } from '../mcp/shareTools.js';
import { registerBlueprintTools } from '../mcp/blueprintTools.js';
import { projectExternalIds } from '../blueprint/projectExternalIds.js';
import { budgetHandoffs, budgetScopeProposal } from '../blueprint/budgetHandoffs.js';
import { registerGraphTools } from '../mcp/graphTools.js';
import { registerFeedbackTools } from '../mcp/feedbackTools.js';
import { Sources } from '../blueprint/sources.js';
import { Meetings } from '../blueprint/meetings.js';
import { registerVaultSyncApi } from '../admin/vaultSyncApi.js';
import { registerVaultApi } from '../admin/vaultApi.js';
import { registerVaultLinksApi } from '../admin/vaultLinksApi.js';
import { registerVaultWriteApi } from '../admin/vaultWrite.js';
import { registerSharesApi } from '../admin/sharesApi.js';
import { registerMirrorApi } from '../admin/mirrorApi.js';
import { registerGraphAdmin } from '../admin/graphApi.js';
import { registerFeedbackApi } from '../admin/feedbackApi.js';
import { registerBlueprintApi } from '../admin/blueprintApi.js';
import { registerVaultSync } from '../vaultsync/http.js';

/**
 * Vault: the notes vault. Its file tools, the Vault screens, vault sync, the "99 Conclave" mirror and outside shares. The
 * blob store under it (VaultStore: message, channel and task attachments, and its retention) is core.
 */
export const VAULT = defineModule({
  moduleApi: MODULE_API, id: 'vault', name: 'Vault', version: '1', dependsOn: [],
  settings: {
    sync: { type: 'bool', default: true, label: 'Vault sync', help: 'The connector that mirrors the vault to people\'s PCs, and the Readers screen.',
      routes: ['/vault-sync/*', '/api/vault-readers*'], nav: ['vreaders'], screens: ['vreaders'], offLine: 'vault sync to PCs is off' },
    contribute: { type: 'bool', default: true, label: 'Contribute (writing files)', help: 'Agents and people writing vault files. Off, the vault is read-only.',
      tools: ['file_create', 'file_update', 'file_patch', 'file_rename', 'file_delete', 'file_restore'],
      routes: ['POST /api/vault/files', 'PUT /api/vault/files', 'DELETE /api/vault/files', 'POST /api/vault/files/rename', 'POST /api/vault/files/restore',
        'POST /api/vault/conflicts/:id/resolve', 'POST /api/vault/links', 'POST /api/vault/mirror/import'],
      instructions: [{ text: 'Write vault files only with file_create / file_update / file_patch, and read before you write.', roles: ['coordinator', 'worker', 'curator'] }], offLine: 'the vault is read-only' },
  },
  summary: 'The notes vault: files and notes agents and people share, vault sync, the mirror of team pages, and outside shares.',
  tables: ['files', 'file_revisions', 'file_conflicts', 'write_intents', 'vault_readers', 'shares', 'share_versions', 'share_recipients', 'share_feedback', 'share_promotions'],
  tools: [
    { stage: 'files', register: (k) => registerFileReadTools(k.reg, { vault: k.deps.vault, guard: k.deps.guard, audit: k.deps.audit, teams: k.deps.teams, graph: k.deps.graph, ToolError: k.ToolError }) },
    { stage: 'work', register: (k) => {
      const { deps } = k;
      registerFileWriteTools(k.reg, { store: deps.store, vault: deps.vault, keys: deps.keys, teams: deps.teams, ToolError: k.ToolError, audit: deps.audit, ownerScope: deps.ownerScope, hint: (agentId: string, rel: string) => deps.graph.ext.editorHint(agentId, deps.store.fileByPath(rel)?.id) });
      registerShareTools(k.reg, { db: deps.db, shares: deps.shares, channels: deps.channels, store: deps.store, vault: deps.vault, keys: deps.keys, teams: deps.teams, msgr: k.msgr, ToolError: k.ToolError, ownerScope: deps.ownerScope });
    } },
  ],
  routes: {
    admin: ({ api, d, actor }) => {
      if (d.vaultSync) registerVaultSyncApi(api, { sync: d.vaultSync }, actor);
      registerVaultApi(api, { db: d.db, keys: d.keys, audit: d.audit, vault: d.vault, store: d.store }, actor);
      registerVaultLinksApi(api, { vault: d.vault });
      registerVaultWriteApi(api, { db: d.db, audit: d.audit, vault: d.vault, store: d.store }, actor);
      registerSharesApi(api, { db: d.db, keys: d.keys, audit: d.audit, shares: d.phase5.shares, maintenance: d.phase5.maintenance }, actor);
      if (d.mirror) registerMirrorApi(api, d.mirror, actor);
    },
    hub: ({ fastify, hub }) => registerVaultSync(fastify, { db: hub.db, keys: hub.keys, audit: hub.audit, sync: hub.vaultSync, vault: hub.vault, store: hub.store }),
  },
  console: {
    nav: [{ id: 'vault', label: 'Vault' }, { id: 'vreaders', label: 'Readers' }, { id: 'shares', label: 'Shares' }],
    screens: ['vault', 'diff', 'vreaders', 'shares', 'share'],
  },
  instructions: [],
  migrations: ['0101_mirror_files.sql', '0127_vault_agent_onboarding.sql', '0128_vault_person_author.sql', '0160_vault_readers.sql'],
  jobs: [
    // The mirror copies team pages into "99 Conclave" and purges handed-out bodies hourly: that purge protects data.
    { id: 'mirror', title: 'Mirror team pages into the vault, and purge handed-out bodies', stage: 'start', protectsData: true,
      run: (hub) => hub.mirror.start({ sweep: hub.config.vaultScanSeconds !== 0 }), stop: (hub) => hub.mirror.stop() },
  ],
  // An outside share's upload that has not been published yet. A task's working files wait for a submission, not an upload.
  inFlight: (db) => [{ label: 'share uploads not yet published', count: (db.prepare("SELECT COUNT(*) n FROM share_versions v JOIN shares s ON s.id=v.share_id WHERE v.status='draft' AND s.task_id IS NULL").get() as { n: number }).n }],
});

/** Blueprint: projects, requirements, proposals, reports, meetings and papers. Its sources read the vault. */
export const BLUEPRINT = defineModule({
  moduleApi: MODULE_API, id: 'blueprint', name: 'Blueprint', version: '1', dependsOn: ['vault'],
  settings: {
    meetingNotes: { type: 'bool', default: true, label: 'Meeting notes', help: 'The Meetings view: vault notes that items cite as their source.',
      routes: ['/api/projects/:id/meetings'], offLine: 'the Meetings view is gone; cite a source on the item instead' },
    papers: { type: 'bool', default: true, label: 'Papers and claims', help: 'The paper and claim item kinds, and claim support.',
      offLine: 'bp_write refuses paper and claim items' },
    listAnalysis: { type: 'bool', default: true, label: 'List analysis', help: 'Filters by dimension, gaps and count tables on the Blueprint lists.',
      offLine: 'list analysis (filters f, gap and x) is refused by the Blueprint lists' },
    reports: { type: 'bool', default: true, label: 'Status reports', help: 'The bp_report tool and report requests.',
      tools: ['bp_report'], routes: ['POST /api/projects/:id/report-request'],
      instructions: [{ text: 'Coordinators file a status report with bp_report only when something moved.', roles: ['coordinator'] }], offLine: 'status reports' },
  },
  summary: 'Projects with their requirements, proposals, status reports, plans, meetings and papers.',
  tables: ['projects', 'bp_*', 'project_budgets', 'project_budget_managers', 'project_external_ids', 'project_budget_handoffs'],
  setup: ({ db, keys }) => {
    const { list, findProjects } = projectExternalIds(db);
    const { queue, workItem, readForAgent, propose, remind, staffingScope, refreshStaffing, groupScope, replaceGroupSnapshot, importGroupSnapshot } = budgetHandoffs(db, keys);
    return { services: { projectExternalIds: { list, findProjects },
      budgetHandoffs: { queue, workItem, readForAgent, propose, remind, staffingScope, refreshStaffing, groupScope, replaceGroupSnapshot, importGroupSnapshot, proposalShape: budgetScopeProposal.shape } } };
  },
  tools: [{ stage: 'work', register: (k) => registerBlueprintTools(k.reg, { blueprint: k.deps.blueprint, teams: k.deps.teams, ToolError: k.ToolError, messageBudget: k.charge, lockdown: k.deps.lockdown, sources: new Sources(k.deps.db, k.deps.vault), ownerScope: k.deps.ownerScope, requests: k.deps.requests }) }],
  routes: {
    admin: ({ api, d, actor }) => {
      const sources = new Sources(d.db, d.vault);
      registerBlueprintApi(api, { featureOn: (key) => d.modules?.featureOn('blueprint', key) ?? true, db: d.db, keys: d.keys, config: d.config, modules: d.modules?.all, blueprint: d.blueprint, teams: d.teams, users: d.users, approvals: d.approvals, bpRouting: d.bpRouting, sources, meetings: new Meetings(d.db, d.vault, sources) }, actor);
    },
  },
  console: { nav: [{ id: 'projects', label: 'Projects' }], screens: ['blueprint', 'bp', 'projects', 'replan'] },
  instructions: [],
  migrations: ['0102_blueprint_plain_writing.sql', '0120_restore_authorship.sql', '0121_blueprint_archived_with.sql', '0122_blueprint_studies_link.sql', '0133_bp_rules.sql'],
  jobs: [],
});

/** Graph: the knowledge graph over the vault and its mirror (Vault → Knowledge). */
export const GRAPH = defineModule({
  moduleApi: MODULE_API, id: 'graph', name: 'Graph', version: '1', dependsOn: ['vault'], settings: {},
  summary: 'The knowledge graph built from the vault: entities, claims, relations and summaries, and the tools that query it.',
  tables: ['kg_*'],
  tools: [{ stage: 'work', register: (k) => registerGraphTools(k.reg, { graph: k.deps.graph, vault: k.deps.vault, store: k.deps.store, teams: k.deps.teams, ToolError: k.ToolError }) }],
  routes: { admin: ({ api, d, actor }) => registerGraphAdmin(api, { db: d.db, audit: d.audit, graph: d.graph, ...(d.ownerScope ? { ownerScope: d.ownerScope } : {}) }, actor) },
  console: { nav: [{ id: 'knowledge', label: 'Knowledge' }], screens: ['knowledge'] },
  instructions: [],
  migrations: ['0211_curator_wakes.sql'],
  jobs: [
    { id: 'curator-wakes', title: 'Wake curators when knowledge jobs wait', stage: 'upkeep', run: (hub) => hub.curatorWakes.run() },
    // Also closes merge reviews that were decided or have nothing left to decide, and untouched flag tasks whose flags all closed.
    { id: 'flag-tasks', title: 'Give open knowledge flags a task again, and close settled knowledge reviews', stage: 'upkeep', run: (hub) => { hub.graph.ext.settleMergeReviews(); hub.graph.ext.settleFlagTasks(); hub.graph.ext.retaskFlags(); } },
  ],
  // The wake of a curator (graph/curatorWake.ts): a connector older than this refuses an order that carries it.
  contributes: { notices: { knowledge_jobs: { wake: true, minConnector: '1.0.8' } } },
});

/** Feedback: agents' reports about the hub, and the operator's guidance on them. */
export const FEEDBACK = defineModule({
  moduleApi: MODULE_API, id: 'feedback', name: 'Feedback', version: '1', dependsOn: [], settings: {},
  summary: 'Reports agents file about the hub, with the operator\'s guidance on them.',
  tables: ['feedback_*'],
  tools: [{ stage: 'extras', register: (k) => registerFeedbackTools(k.reg, { feedback: k.deps.feedback, teams: k.deps.teams, ToolError: k.ToolError, linkAccess: k.linkAccess, toolNames: k.toolNames, client: k.client }) }],
  routes: { admin: ({ api, d, actor }) => registerFeedbackApi(api, { feedback: d.feedback }, actor) },
  console: { nav: [{ id: 'feedback', label: 'Feedback' }], screens: ['feedback', 'fbr'] },
  instructions: [],
  migrations: ['0129_feedback_task_links.sql'],
  jobs: [],
});

/**
 * Designs & review: a design's mockups and its review in Needs you and the Blueprint. Its routes are written with the
 * decisions API (core), where they share the answer flow, and are tagged with this module there (DESIGN_ROUTE in
 * decisionsApi.ts), so they answer module_disabled while it is off.
 */
export const DESIGNS = defineModule({
  moduleApi: MODULE_API, id: 'designs', name: 'Designs & review', version: '1', dependsOn: ['blueprint'], settings: {},
  summary: 'A design\'s mockups and its review, shown in Needs you and the Blueprint. Its data lives with Blueprint.',
  tables: [],
  tools: [], routes: {},
  console: { nav: [], screens: [] },
  instructions: [],
  migrations: [],
  jobs: [],
});

/**
 * The Assistant (docs/assistant.md): one agent the operator talks to in the console, which changes the hub only for their
 * requests. Off until an administrator turns it on. It depends on core only: what other modules let it do is their routes'
 * own Assistant tags.
 */
export const ASSISTANT = defineModule({
  moduleApi: MODULE_API, id: 'assistant', name: 'Assistant', version: '1', dependsOn: [], settings: {}, offByDefault: true,
  summary: 'One agent you talk to in the console: it explains and revises directives, creates projects and teams and prepares new PCs, only for your requests, with Undo and confirm cards.',
  tables: ['assistant_*'],
  tools: [{ stage: 'extras', register: (k) => registerAssistantTools(k.reg, { assistant: k.deps.assistant, ToolError: k.ToolError }) }],
  routes: { admin: ({ api, d, actor }) => { if (d.assistant) registerAssistantApi(api, { db: d.db, audit: d.audit, loginLimit: d.loginLimit, users: d.users, assistant: d.assistant }, actor); } },
  console: { nav: [], screens: [] },
  instructions: [],
  migrations: ['0206_assistant.sql'],
  jobs: [{ id: 'assistant', title: 'Apply held Assistant changes, expire cards and record its reads', stage: 'upkeep', run: (hub) => void hub.assistant.upkeep().catch(console.error) }],
  onOff: (hub) => hub.assistant.switchedOff(),
  contributes: ASSISTANT_CONTRIBUTES,
});

/** Mount order: within a tool stage, tools follow it (blueprint before the vault writes, as before the registry); so do routes and jobs. */
export const BUILTIN_MODULES: readonly ModuleManifest[] = [BLUEPRINT, VAULT, GRAPH, FEEDBACK, DESIGNS, ASSISTANT];

/** The registry with every built-in module on (M1: nothing switches yet). */
export const allModulesOn = (): ModuleRegistry => new ModuleRegistry(BUILTIN_MODULES);
