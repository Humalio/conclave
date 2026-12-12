import { describe, expect, it, vi } from 'vitest';
import { join, resolve } from 'node:path';
import { diskReading, hubResources, memoryReading } from '../src/safety/hubResources.js';

const { stat, statfs } = vi.hoisted(() => ({ stat: vi.fn(), statfs: vi.fn() }));
vi.mock('node:fs', async (load) => ({ ...await load<typeof import('node:fs')>(), statSync: stat, statfsSync: statfs }));

describe('hub filesystem readings', () => {
  const blockStats = { blocks: 100, bsize: 4096, bavail: 70, bfree: 98, files: 100, ffree: 90 };
  it('uses available blocks and warns when only a few inodes remain', () => {
    stat.mockReturnValue({ dev: 1n });
    statfs.mockReturnValue({ ...blockStats, ffree: 5 });
    expect(diskReading('.').reading).toEqual({ available_bytes: 70 * 4096, total_bytes: 100 * 4096,
      free_inodes: 5, total_inodes: 100, status: 'critical' });
    statfs.mockReturnValue({ ...blockStats, bavail: 15, ffree: 0, files: 0 });
    expect(diskReading('.').reading).toMatchObject({ free_inodes: null, status: 'low' });
  });

  it('finds the backup parent filesystem and preserves inaccessible readings as unknown', () => {
    const data = resolve('data'), backup = resolve('external'), missing = join(backup, 'nested', 'backups');
    stat.mockImplementation((p) => {
      if (p === data) return { dev: 10n };
      if (p === backup) return { dev: 11n };
      throw Object.assign(new Error(), { code: 'ENOENT' });
    });
    statfs.mockImplementation((p) => ({ ...blockStats, bavail: p === backup ? 0 : 70 }));
    expect(hubResources(data, missing)).toMatchObject({ shared_disk: false, data: { status: 'ok' }, backup: { status: 'critical', available_bytes: 0 } });
    stat.mockImplementation(() => { throw Object.assign(new Error(), { code: 'EACCES' }); });
    expect(hubResources(data, missing)).toMatchObject({ shared_disk: null, backup: { status: 'unknown', total_bytes: null } });
  });
});

const cgroupMount = '20 1 0:20 /tenant /cg rw - cgroup2 cgroup rw';
const virtualMount = '22 1 0:22 /proc/meminfo /proc/meminfo rw - fuse.lxcfs lxcfs rw';
const files = {
  '/proc/self/cgroup': '0::/tenant/service',
  '/proc/self/mountinfo': cgroupMount,
  '/cg/service/memory.current': '500',
  '/cg/service/memory.max': '1024',
  '/cg/memory.current': '4000',
  '/cg/memory.max': '4096',
};
const read = (files: Record<string, string>) => (p: string) => files[p] ?? null;

describe('hub memory readings', () => {
  it('compares headroom at each bounded ancestor using its own usage', () => {
    expect(memoryReading(read(files))).toEqual({ source: 'cgroup_v2', limit_bytes: 4096,
      used_bytes: 4000, available_bytes: 96, status: 'critical' });
  });
  it('reports the leaf usage alone when there is no visible hard limit', () => {
    expect(memoryReading(read({ ...files, '/cg/service/memory.max': 'max', '/cg/memory.max': 'max' })))
      .toEqual({ source: 'cgroup_v2', limit_bytes: null, used_bytes: 500, available_bytes: null, status: 'unknown' });
  });
  it('reads virtualized LXCFS MemAvailable and respects a tighter cgroup constraint', () => {
    const lxc = { ...files, '/proc/self/mountinfo': cgroupMount + '\n' + virtualMount, '/proc/meminfo': 'MemTotal:   1048576 kB\nMemAvailable: 155466 kB',
      '/cg/service/memory.max': 'max', '/cg/memory.max': 'max' };
    expect(memoryReading(read(lxc))).toEqual({ source: 'lxcfs', limit_bytes: 1073741824,
      used_bytes: (1048576 - 155466) * 1024, available_bytes: 155466 * 1024, status: 'low' });
    expect(memoryReading(read({ ...lxc, '/cg/memory.max': '4096' }))).toMatchObject({ source: 'cgroup_v2', available_bytes: 96 });
  });
  it('does not use a host meminfo or a cgroup mount outside the membership', () => {
    expect(memoryReading(read({ ...files, '/proc/self/cgroup': '0::/elsewhere', '/proc/meminfo': 'MemTotal: 10 kB\nMemAvailable: 2 kB' })))
      .toMatchObject({ source: 'unavailable', limit_bytes: null, status: 'unknown' });
  });
  it('reads a namespace root without walking outside its mount point', () => {
    expect(memoryReading(read({ ...files, '/proc/self/cgroup': '0::/', '/proc/self/mountinfo': cgroupMount.replace('/tenant', '/') })))
      .toMatchObject({ available_bytes: 96 });
  });
});
