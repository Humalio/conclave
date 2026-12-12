import { execFile } from 'node:child_process';
import { inflateSync } from 'node:zlib';
import { setImmediate } from 'node:timers/promises';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { StatusError } from '../keys/keys.js';

export const BUNDLE_MAX = 32 * 1024 * 1024;
const run = promisify(execFile);
const invalid = () =>
  new StatusError(
    'invalid_argument',
    'Expected a complete Git bundle of the snapshot commit within the repository limits.',
    400
  );

/** Limit both the representation and the reconstructed object before handing the pack to Git. */
async function checkPackSizes(pack: Buffer): Promise<void> {
  const count = pack.readUInt32BE(8),
    limit = 64 * 1024 ** 2,
    totalLimit = 256 * 1024 ** 2;
  const end = pack.length - 20;
  let offset = 12,
    inflated = 0,
    reconstructed = 0;
  const next = () => {
    if (offset >= end) throw invalid();
    return pack[offset++]!;
  };
  for (let i = 0; i < count; i++) {
    if (i % 32 === 0) await setImmediate();
    let byte = next(),
      size = byte & 15,
      shift = 16;
    const type = (byte >>> 4) & 7;
    while (byte & 128) {
      byte = next();
      size += (byte & 127) * shift;
      shift *= 128;
      if (size > limit || shift > Number.MAX_SAFE_INTEGER) throw invalid();
    }
    if (![1, 2, 3, 4, 6, 7].includes(type)) throw invalid();
    if (type === 7) offset += 20;
    if (type === 6) {
      let n = 0;
      while (next() & 128) {
        if (++n > 9) throw invalid();
      }
    }
    inflated += size;
    if (offset >= end || inflated > totalLimit) throw invalid();
    const result = inflateSync(pack.subarray(offset, end), {
      info: true,
      maxOutputLength: Math.max(1, size)
    }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    if (result.buffer.length !== size || !result.engine.bytesWritten) throw invalid();
    offset += result.engine.bytesWritten;
    if (type === 6 || type === 7) {
      let pos = 0;
      for (let field = 0; field < 2; field++) {
        let scale = 1,
          value = 0;
        do {
          if (pos >= size || scale > Number.MAX_SAFE_INTEGER) throw invalid();
          byte = result.buffer[pos++]!;
          value += (byte & 127) * scale;
          scale *= 128;
        } while (byte & 128);
        if (value > limit) throw invalid();
        if (field === 1) reconstructed += value;
      }
    } else reconstructed += size;
    if (reconstructed > totalLimit) throw invalid();
  }
  if (offset !== end) throw invalid();
}

/** Validate without checking out or running code from the upload. Shared updates must include their previous commit. */
export async function validateBundle(
  parent: string,
  encoded: string,
  head: string,
  ancestor: string | null
): Promise<Buffer> {
  const bundle = Buffer.from(encoded, 'base64');
  if (bundle.length > BUNDLE_MAX || bundle.toString('base64') !== encoded) throw invalid();
  const header = bundle.subarray(0, 256).toString('latin1');
  const end = header.indexOf('\n\n');
  if (
    end < 0 ||
    !['# v2 git bundle\n', '# v3 git bundle\n@object-format=sha1\n'].some(
      (start) => header.slice(0, end) === start + head + ' refs/heads/snapshot'
    )
  )
    throw invalid();
  const pack = bundle.subarray(end + 2);
  if (pack.length < 32 || pack.toString('ascii', 0, 4) !== 'PACK' || pack.readUInt32BE(8) > 100_000) throw invalid();

  try {
    await checkPackSizes(pack);
  } catch {
    throw invalid();
  }

  await mkdir(parent, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(parent, 'verify-'));
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: dir,
    TMPDIR: dir,
    TEMP: dir,
    TMP: dir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(dir, 'no-config'),
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1'
  };
  const git = (...args: string[]) =>
    run(
      'git',
      [
        '-c',
        'core.hooksPath=' + join(dir, 'no-hooks'),
        '-c',
        'core.deltaBaseCacheLimit=8m',
        '-c',
        'pack.threads=1',
        '-c',
        'core.bigFileThreshold=16m',
        ...args
      ],
      { cwd: dir, env, timeout: 30_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }
    );
  try {
    await git('init', '--bare', '--template=', '.');
    const packPath = join(dir, 'objects', 'pack', 'incoming.pack');
    await writeFile(packPath, pack, { mode: 0o600 });
    await git('index-pack', '--threads=1', packPath);
    // Inspect sizes before traversing trees/blobs. Reject unreachable objects instead of retaining hidden data.
    const { stdout } = await git('verify-pack', '-v', join(dir, 'objects', 'pack', 'incoming.idx'));
    const objects = stdout.split('\n').filter((line) => /^[a-f0-9]{40} /.test(line));
    let total = 0;
    for (const object of objects) {
      const size = Number(object.trim().split(/\s+/)[2]);
      total += size;
      if (!Number.isSafeInteger(size) || size > 64 * 1024 ** 2 || total > 256 * 1024 ** 2) throw invalid();
    }
    if ((await git('cat-file', '-t', head)).stdout.trim() !== 'commit') throw invalid();
    await git('fsck', '--strict', '--no-reflogs', head);
    const reachable = (await git('rev-list', '--objects', '--no-object-names', head)).stdout.trim().split('\n').length;
    if (reachable !== objects.length || reachable !== pack.readUInt32BE(8)) throw invalid();
    if (ancestor) {
      try {
        await git('merge-base', '--is-ancestor', ancestor, head);
      } catch {
        throw new StatusError('conflict', 'The shared branch has diverged. Reconcile it locally before syncing.', 409);
      }
    }
    return bundle;
  } catch (error) {
    if (error instanceof StatusError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new StatusError('unavailable', 'Git is unavailable on the hub.', 503);
    throw invalid();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
