// A transfer that ended unfinished while this PC was off or restarted (docs/transfers.md): the hub's poll names it in
// `ended`, and the connector's transfer loop deletes the partial file, only inside the approved folders and only that file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runLoop } from './connector/transfers.mjs';

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('the partial files of transfers that ended unfinished are deleted, and nothing else', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ah-ended-')));
  try {
    const approved = join(root, 'inbox'), folder = join(approved, 'chn_a'), file = join(approved, 'report.bin'), outside = join(root, 'elsewhere');
    mkdirSync(folder, { recursive: true }); mkdirSync(outside, { recursive: true });
    const gone = [join(folder, '.ah-chn_a.part'), `${file}.ah-chn_b.part`];
    const kept = [join(folder, 'received.txt'), join(folder, '.ah-chn_other.part'), join(outside, '.ah-chn_c.part'), join(folder, '.ah-bad id.part')];
    for (const p of [...gone, ...kept]) writeFileSync(p, 'x');
    const ended = [
      { channel_id: 'chn_c', framing: 'tar', save_to: outside },
      { channel_id: 'bad id', framing: 'tar', save_to: folder },
      { channel_id: 'chn_other', framing: 'zip', save_to: folder },
      { channel_id: 'chn_a', framing: 'tar', save_to: folder },
      { channel_id: 'chn_b', framing: 'raw', save_to: file },
    ];
    const logs = [], ac = new AbortController();
    const fetchStub = async (url) => (new URL(url).pathname === '/bridge/poll' ? json(200, { allowed_folders: [approved], jobs: [], ended, poll_after_ms: 20_000 }) : json(404, { error: 'not_found' }));
    const run = runLoop({ hub: 'https://hub.test', key: 'ah_app_FAKE', signal: ac.signal, fetch: fetchStub, log: (m) => logs.push(m), agentFolders: () => [], refusedDirs: [] });
    const t0 = Date.now(); while (gone.some((p) => existsSync(p)) && Date.now() - t0 < 10_000) await sleep(25);
    ac.abort(); await run.catch(() => {});
    assert.deepEqual(gone.filter((p) => existsSync(p)), []);
    assert.deepEqual(kept.filter((p) => !existsSync(p)), []);
    assert.equal(logs.filter((l) => l.startsWith('removed the partial file of')).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
