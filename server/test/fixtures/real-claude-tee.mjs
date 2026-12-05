// The real Claude Code run of the release build's REAL_CLAUDE=1 mode: started with the wake's own arguments, its stream-json output goes
// to the wake's output file as usual and is copied to a second file, where the test reads the run's tokens and time.
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';

const [bin, tee, ...args] = process.argv.slice(2);
const copy = createWriteStream(tee, { flags: 'a' });
// A lab run started from inside a Claude Code session drops that session's own variables, so the worker signs in as the connector's would.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k === 'CLAUDE_CONFIG_DIR' || !/^(CLAUDE|ANTHROPIC)/.test(k)));
const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env });
child.stdout.on('data', data => { process.stdout.write(data); copy.write(data); });
child.stderr.on('data', data => process.stderr.write(data));
child.on('error', error => { process.stderr.write(String(error.message) + '\n'); process.exitCode = 1; });
child.on('close', code => copy.end(() => process.exit(code ?? 1)));
