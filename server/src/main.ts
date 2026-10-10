import { loadConfig, type Config } from './config.js';
import { DemoHost } from './demo/demo.js';
import { ModuleDataError } from './modules/moduleData.js';

// A setting the hub refuses (DEMO_MODE on production, a missing VAULT_DIR, ...) is one plain log line
// that names it, then exit 1, so a deploy's verify step shows why the hub did not start.
let config: Config;
try {
  config = loadConfig();
  const without = new Set<string>();
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 2) {
    const id = args[i+1] ?? '';
    if (args[i] !== '--without' || !/^[a-z][a-z0-9-]{0,39}$/.test(id)) throw new Error('Use --without <module> to start with unavailable module data.');
    without.add(id);
  }
  config.withoutModules = [...without];
} catch (e) {
  console.error(`Conclave hub did not start: ${(e as Error).message}`);
  process.exit(1);
}
// The host owns the app so demo mode can rebuild it in this process (docs/showcase.md#demo-mode); otherwise a plain start.
const host = new DemoHost(config);
try {
  await host.start();
} catch (e) {
  if (!(e instanceof ModuleDataError)) throw e;
  console.error(`Conclave hub did not start: ${e.message}`);
  process.exit(1);
}
// SIGTERM: answer every long poll and close every stream (the app's preClose), stop taking requests, close the database and exit.
// A connection that still lingers is cut after 2 s, and the process exits after 5 s whatever happens, so a restart is not 90 s of 502s.
let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => {
  if (stopping) return;
  stopping = true;
  host.demo?.stop();
  setTimeout(() => process.exit(1), 5000).unref();
  setTimeout(() => host.app.fastify.server.closeAllConnections(), 2000).unref();
  void host.app.close().then(() => process.exit(0), () => process.exit(1));
});
