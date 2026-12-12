import { readFileSync, statfsSync, statSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';

type Status = 'ok' | 'low' | 'critical' | 'unknown';
interface Disk {
  available_bytes: number | null;
  total_bytes: number | null;
  free_inodes: number | null;
  total_inodes: number | null;
  status: Status;
}
interface Memory {
  available_bytes: number | null;
  limit_bytes: number | null;
  used_bytes: number | null;
  source: 'cgroup_v2' | 'lxcfs' | 'unavailable';
  status: Status;
}

function status(available: number, total: number): Status {
  if (available <= total * 0.05) return 'critical';
  if (available <= total * 0.15) return 'low';
  return 'ok';
}

/** A missing backup directory would be created on its nearest existing ancestor. */
export function diskReading(path: string) {
  const reading: Disk = { available_bytes: null, total_bytes: null, free_inodes: null, total_inodes: null, status: 'unknown' };
  if (path === ':memory:') return { device: null, reading };
  let target = resolve(path);
  for (;;) {
    try {
      const device = statSync(target, { bigint: true }).dev;
      const fs = statfsSync(target);
      const blockSize = fs.frsize > 0 ? fs.frsize : fs.bsize;
      if (fs.blocks > 0 && blockSize > 0 && fs.bavail >= 0) {
        reading.available_bytes = blockSize * fs.bavail;
        reading.total_bytes = blockSize * fs.blocks;
        reading.status = status(reading.available_bytes, reading.total_bytes);
      }
      if (fs.files > 0 && fs.ffree >= 0 && fs.ffree <= fs.files) {
        reading.free_inodes = fs.ffree;
        reading.total_inodes = fs.files;
        const inodes = status(fs.ffree, fs.files);
        if (reading.status === 'unknown' || inodes === 'critical' || (inodes === 'low' && reading.status === 'ok')) reading.status = inodes;
      }
      return { device, reading };
    } catch (error) {
      const parent = dirname(target);
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === target) break;
      target = parent;
    }
  }
  return { device: null, reading };
}

const readText = (file: string): string | null => {
  try { return readFileSync(file, 'utf8').trimEnd(); } catch { return null; }
};
function bytes(value: string | null): number | null {
  return value !== null && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

/** Measure current usage and hard limit at the same cgroup. Sibling usage counts against a shared parent limit. */
function cgroupReading(read: typeof readText, mounts: string[]): Memory {
  const unknown: Memory = { available_bytes: null, limit_bytes: null, used_bytes: null, source: 'unavailable', status: 'unknown' };
  const membership = read('/proc/self/cgroup')?.split('\n').find(line => line.startsWith('0::'))?.slice(3);
  if (!membership?.startsWith('/') || membership.split('/').includes('..')) return unknown;
  const unescape = (path: string) => path.replace(/\\(040|011|012|134)/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
  for (const mount of mounts) {
    if (!mount.includes(' - cgroup2 ')) continue;
    const [, , , rawRoot, rawPoint] = mount.split(' ');
    if (!rawRoot || !rawPoint) continue;
    const root = unescape(rawRoot), point = unescape(rawPoint);
    if (root !== '/' && membership !== root && !membership.startsWith(root + '/')) continue;
    let group = posix.join(point, posix.relative(root, membership));
    const leafUsage = bytes(read(posix.join(group, 'memory.current')));
    if (leafUsage === null) continue;
    let reading: Memory = { ...unknown, source: 'cgroup_v2', used_bytes: leafUsage };
    let current: number | null = leafUsage;
    for (;;) {
      const limit = bytes(read(posix.join(group, 'memory.max')));
      if (limit !== null && current !== null) {
        const available = Math.max(0, limit - current);
        if (reading.available_bytes === null || available < reading.available_bytes) {
          reading = { source: 'cgroup_v2', limit_bytes: limit, used_bytes: current, available_bytes: available, status: status(available, limit) };
        }
      }
      if (group === point) break;
      group = posix.dirname(group);
      current = bytes(read(posix.join(group, 'memory.current')));
    }
    return reading;
  }
  return unknown;
}

/** LXC can enforce a limit above the visible cgroup tree and expose it through its own meminfo mount. */
export function memoryReading(read = readText): Memory {
  const mounts = read('/proc/self/mountinfo')?.split('\n') ?? [];
  const cgroup = cgroupReading(read, mounts);
  const virtual = mounts.some(line => line.split(' ')[4] === '/proc/meminfo' && line.includes(' - fuse.lxcfs '));
  if (!virtual) return cgroup;
  const info = read('/proc/meminfo') ?? '';
  const total = bytes(info.match(/^MemTotal:\s+(\d+) kB$/m)?.[1] ?? null);
  const available = bytes(info.match(/^MemAvailable:\s+(\d+) kB$/m)?.[1] ?? null);
  if (!total || available === null || available > total) return cgroup;
  if (cgroup.available_bytes !== null && cgroup.available_bytes <= available * 1024) return cgroup;
  return { source: 'lxcfs', limit_bytes: total * 1024, available_bytes: available * 1024,
    used_bytes: (total - available) * 1024, status: status(available, total) };
}

export function hubResources(dbFile: string, backupDir: string) {
  const data = diskReading(dbFile), backup = diskReading(backupDir);
  return {
    data: data.reading, backup: backup.reading,
    shared_disk: data.device === null || backup.device === null ? null : data.device === backup.device,
    memory: memoryReading(),
  };
}
