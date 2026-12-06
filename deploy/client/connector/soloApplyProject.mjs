import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { resolveSourceDestination, sameDirectory } from './destinations.mjs';
import { projectReader } from './soloJobSource.mjs';
import { gitPath } from './entries.mjs';
import { PROJECT_PATCH } from './soloJobEdits.mjs';
import { readOutput } from './soloJobOutputs.mjs';
import { sha256 } from './paths.mjs';

/** Explicit operator acceptance, checked against the exact source identity and baseline that produced the patch. */
export function applyJobPatch({ home, workspace, prior, save, env, git = gitPath(home) }) {
  if (prior.applied) return null;
  const { source, files } = prior.applyPlan ?? {};
  if (!source || !files?.length || !git) return 'apply_unavailable';
  const approved = resolveSourceDestination(home, source.hubKey, source.target);
  if (!approved?.source_write || approved.path !== source.path || approved.identity !== source.identity ||
      !sameDirectory(workspace, prior.identity)) return 'apply_unavailable';
  const original = () => {
    const reader = projectReader(source);
    return files.map(file => sha256(reader.read(file.path)));
  };
  try {
    const hashes = original();
    const already = prior.applying && files.every((file, i) => file.after === hashes[i]);
    if (!already) {
      if (!files.every((file, i) => file.before === hashes[i])) return 'project_changed';
      const patch = readOutput(join(workspace, PROJECT_PATCH));
      if (patch.hash !== prior.files.find(file => file.name === PROJECT_PATCH)?.hash) return 'outputs_changed';
      const apply = (...args) => spawnSync(git, ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', 'apply',
        '--whitespace=nowarn', ...args, '-'], { cwd: source.path, input: patch.data, env, windowsHide: true,
        timeout: 15_000, stdio: ['pipe', 'ignore', 'ignore'] }).status === 0;
      if (!apply('--check')) return 'project_changed';
      if (!resolveSourceDestination(home, source.hubKey, source.target)?.source_write) return 'apply_unavailable';
      prior.applying = true;
      save(prior);
      if (!apply()) return 'project_changed';
      const after = original();
      if (!files.every((file, i) => file.after === after[i])) return 'project_changed';
    }
    prior.applied = true;
    save(prior);
    return null;
  } catch { return 'project_changed'; }
}
