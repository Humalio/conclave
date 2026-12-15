/**
 * Large media in the vault (docs/vault.md, "Large media"): video and audio up to 2 GB are tracked by a hash read in pieces
 * and streamed in ranges; anything else keeps the 64 MB limit. The files here are written short and extended with
 * truncate, so a 100 MB file costs no time to write.
 * LARGE_MEDIA_GB=1 also plays a 1 GB file end to end and prints the hub's memory before and after.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, truncateSync, openSync, writeSync, closeSync, createReadStream, utimesSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin, ADMIN_PASSWORD } from './hub.js';
import { MAX_TRACK, MAX_MEDIA_TRACK, trackLimitFor, tracked, shaFile } from '../src/vault/store.js';

const MB = 1024 * 1024;
let app: App, base = '', vaultDir = '';
let admin: { cookie: string; csrf: string };
const MARK = Buffer.from('MIDDLE-OF-THE-FILM');
const AT = 70_000_000;
const abs = (rel: string) => join(vaultDir, ...rel.split('/'));
/** A file of `size` bytes starting with `head`, extended with zeros, with `MARK` written at `AT` when it reaches that far. */
const big = (rel: string, head: Buffer, size: number) => {
  mkdirSync(join(abs(rel), '..'), { recursive: true });
  writeFileSync(abs(rel), head);
  truncateSync(abs(rel), size);
  if (size > AT + MARK.length) { const fd = openSync(abs(rel), 'r+'); try { writeSync(fd, MARK, 0, MARK.length, AT); } finally { closeSync(fd); } }
};
const mp4Head = () => { const b = Buffer.alloc(64); b.writeUInt32BE(0x20, 0); b.write('ftypisom', 4, 'latin1'); return b; };
const wavHead = () => { const b = Buffer.alloc(64, 3); b.write('RIFF', 0, 'latin1'); b.write('WAVE', 8, 'latin1'); return b; };
const sha256Stream = (p: string) => new Promise<string>((res, rej) => { const h = createHash('sha256'); createReadStream(p).on('data', (c) => h.update(c)).on('end', () => res('sha256:' + h.digest('hex'))).on('error', rej); });
const media = async (rel: string, o: { method?: string; headers?: Record<string, string>; q?: Record<string, string> } = {}) => {
  const r = await fetch(`${base}/api/vault/media?${new URLSearchParams({ path: `/vault/${rel}`, ...(o.q ?? {}) })}`, { method: o.method ?? 'GET', headers: { cookie: admin.cookie, ...(o.headers ?? {}) } });
  const buf = Buffer.from(await r.arrayBuffer());
  return { status: r.status, h: r.headers, buf, json: (() => { try { return JSON.parse(buf.toString('utf8')); } catch { return null; } })() as any };
};

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahlarge-'));
  vaultDir = join(dir, 'vault');
  mkdirSync(vaultDir, { recursive: true });
  big('Big/film.mp4', mp4Head(), AT + 5 * MB);
  big('Big/talk.wav', wavHead(), 66 * MB);
  big('Big/data.bin', Buffer.from('plain data, not media'), 100 * MB);
  big('Big/fake.mp4', Buffer.from('<html>not a video</html>'), 70 * MB);
  app = await buildApp(testConfig(dir));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  admin = await adminLogin(base, 'admin', ADMIN_PASSWORD);
}, 120_000);
afterAll(async () => { await app?.close(); });

describe('the tracking limit follows the type from the bytes', () => {
  it('is 2 GB for video and audio and 64 MB for anything else', async () => {
    expect(MAX_TRACK).toBe(64 * MB);
    expect(MAX_MEDIA_TRACK).toBe(2048 * MB);
    expect(trackLimitFor(mp4Head())).toBe(MAX_MEDIA_TRACK);
    expect(trackLimitFor(wavHead())).toBe(MAX_MEDIA_TRACK);
    expect(trackLimitFor(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(MAX_TRACK); // an image
    expect(trackLimitFor(Buffer.from('%PDF-1.7'))).toBe(MAX_TRACK);
    expect(await tracked(abs('Big/film.mp4'), statSync(abs('Big/film.mp4')).size)).toBe(true);
    expect(await tracked(abs('Big/data.bin'), 100 * MB)).toBe(false);
    expect(await tracked(abs('Big/fake.mp4'), 70 * MB)).toBe(false); // the name says video, the bytes do not
    expect(await tracked(abs('Big/film.mp4'), MAX_MEDIA_TRACK + 1)).toBe(false); // over 2 GB, whatever it is
  });

  it('tracks a 75 MB video and a 66 MB recording, and refuses a 100 MB file that is not media', async () => {
    expect(await app.store.observe(['Big', 'film.mp4'])).toMatch(/^sha256:/);
    expect(await app.store.observe(['Big', 'talk.wav'])).toMatch(/^sha256:/);
    expect(await app.store.observe(['Big', 'data.bin'])).toBe('absent');
    expect(await app.store.observe(['Big', 'fake.mp4'])).toBe('absent');
    expect(app.store.fileByPath('Big/data.bin')).toBeFalsy();
    for (const p of ['Big/data.bin', 'Big/fake.mp4']) {
      const r = await media(p, { method: 'GET' });
      expect(r.status, p).toBe(413);
      expect(JSON.stringify(r.json)).toContain('too_large');
    }
  });
});

describe('a large video', () => {
  it('has a streamed hash as its revision and ETag, with no copy in the blob store', async () => {
    const want = await sha256Stream(abs('Big/film.mp4'));
    expect(await shaFile(abs('Big/film.mp4'))).toBe(want);
    const row = app.store.fileByPath('Big/film.mp4')!;
    expect(row.current_revision).toBe(want);
    expect(row.size).toBe(AT + 5 * MB);
    expect(row.is_text).toBe(0);
    expect(app.store.holdsBlob(want)).toBe(false);
    expect((app.db.prepare('SELECT stored FROM blobs WHERE hash=?').get(want) as { stored: number }).stored).toBe(0);
    const head = await media('Big/film.mp4', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.h.get('etag')).toBe(`"${want}"`);
    expect(head.h.get('content-type')).toBe('video/mp4');
    expect(head.h.get('content-length')).toBe(String(AT + 5 * MB));
  });

  it('answers a range in the middle of the file from disk', async () => {
    const r = await media('Big/film.mp4', { headers: { range: `bytes=${AT}-${AT + MARK.length - 1}` } });
    expect(r.status).toBe(206);
    expect(r.h.get('content-range')).toBe(`bytes ${AT}-${AT + MARK.length - 1}/${AT + 5 * MB}`);
    expect(r.buf.equals(MARK)).toBe(true);
  });

  it('stops a pinned player once the file changes, as for any media', async () => {
    const rev = app.store.fileByPath('Big/film.mp4')!.current_revision!;
    const fd = openSync(abs('Big/film.mp4'), 'r+');
    try { writeSync(fd, Buffer.from('EDITED-THE-FILM!!!'), 0, MARK.length, AT); } finally { closeSync(fd); }
    const later = new Date(Date.now() + 5000);
    utimesSync(abs('Big/film.mp4'), later, later);
    const r = await media('Big/film.mp4', { q: { rev }, headers: { range: `bytes=${AT}-${AT + 9}` } });
    expect(r.status).toBe(409);
    const now = app.store.fileByPath('Big/film.mp4')!.current_revision!;
    expect(now).not.toBe(rev);
    expect(now).toBe(await sha256Stream(abs('Big/film.mp4')));
    // History records the change; the old bytes were never kept.
    const revs = app.db.prepare('SELECT revision FROM file_revisions WHERE file_id=? ORDER BY rowid').all(app.store.fileByPath('Big/film.mp4')!.id) as { revision: string }[];
    expect(revs.map((x) => x.revision)).toEqual([rev, now]);
  });

  it('renames through the hub without reading it whole, and refuses an untracked large file', async () => {
    const before = app.store.fileByPath('Big/talk.wav')!;
    const r = await app.store.rename(['Big', 'talk.wav'], ['Big', 'talk-renamed.wav'], null, {});
    expect(r.revision).toBe(before.current_revision);
    expect(app.store.fileByPath('Big/talk-renamed.wav')!.id).toBe(before.id);
    await expect(app.store.rename(['Big', 'data.bin'], ['Big', 'data2.bin'], null, {})).rejects.toMatchObject({ code: 'too_large' });
  });
});

describe.runIf(process.env.LARGE_MEDIA_GB)('playing a 1 GB file (memory note)', () => {
  it('streams it whole and in ranges without growing the hub\'s memory by the file', async () => {
    const size = Number(process.env.LARGE_MEDIA_GB) * 1024 * MB;
    big('Big/long.mp4', mp4Head(), size);
    const mem = () => { const m = process.memoryUsage(); return { rss: Math.round(m.rss / MB), heap: Math.round(m.heapUsed / MB), buffers: Math.round(m.arrayBuffers / MB) }; };
    const m0 = mem();
    const t0 = Date.now();
    expect(await app.store.observe(['Big', 'long.mp4'])).toMatch(/^sha256:/);
    const m1 = mem(), tHash = Date.now() - t0;
    // A player: 8 MB ranges across the file; then a full download, read as a stream and counted, not kept.
    let got = 0;
    for (let at = 0; at < size; at += 128 * MB) got += (await media('Big/long.mp4', { headers: { range: `bytes=${at}-${at + 8 * MB - 1}` } })).buf.length;
    const r = await fetch(`${base}/api/vault/media?${new URLSearchParams({ path: '/vault/Big/long.mp4', as: 'attachment' })}`, { headers: { cookie: admin.cookie } });
    let peak = mem();
    for await (const c of r.body as unknown as AsyncIterable<Uint8Array>) { got += c.length; const m = mem(); if (m.rss > peak.rss) peak = m; }
    const m2 = mem();
    console.log(`LARGE MEDIA ${size / MB} MB: before ${JSON.stringify(m0)}; after hashing (${tHash} ms) ${JSON.stringify(m1)}; peak while downloading ${JSON.stringify(peak)}; after ${JSON.stringify(m2)}; bytes read ${got}`);
    expect(peak.rss - m0.rss).toBeLessThan(size / MB / 4);
  }, 600_000);
});
