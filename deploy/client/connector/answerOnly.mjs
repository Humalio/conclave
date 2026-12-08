import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { clientTurnEndedEarly, runNativeJobProcess } from './nativeJobProcess.mjs';

const exec = promisify(execFile);
const schema = {
  type: 'object', additionalProperties: false, required: ['kind', 'answer'],
  properties: { kind: { enum: ['answer', 'needs_tools', 'needs_clarification'] }, answer: { type: ['string', 'null'] } },
};

export function typedAnswerOutcome(stdout, client) {
  try {
    let value;
    if (client === 'claude') {
      const event = JSON.parse(stdout);
      if (event.is_error) return null;
      value = event.structured_output;
    } else {
      const rows = stdout.split(/\r?\n/).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
      if (!rows.some(row => row?.type === 'turn.completed')) return null;
      if (rows.some(row => /^item\./.test(row?.type ?? '') && /tool_call|command_execution|web_search|file_change/.test(row?.item?.type ?? ''))) return null;
      const reply = rows.findLast(row => row?.type === 'item.completed' && row.item?.type === 'agent_message');
      value = JSON.parse(reply?.item?.text ?? 'null');
    }
    if (!value || !Object.hasOwn(value, 'answer') || Object.keys(value).length !== 2) return null;
    const text = typeof value.answer === 'string' ? value.answer.trim() : '';
    if (value.kind === 'answer') return text && text.length <= 4000 ? { kind: 'answer', answer: text } : null;
    if (value.kind === 'needs_tools' && value.answer === null) return { kind: 'needs_tools' };
    if (value.kind === 'needs_clarification' && (value.answer === null || (text && text.length <= 500)))
      return { kind: 'needs_clarification', ...(text ? { question: text } : {}) };
    return null;
  } catch { return null; }
}

export function typedAnswer(stdout, client) {
  const parsed = typedAnswerOutcome(stdout, client);
  return parsed?.kind === 'answer' ? parsed.answer : null;
}

export async function answerOnlyOutcome({ home, client, program, model, text, env, observe, signal, onChild }) {
  if (!['claude', 'codex'].includes(client)) return null;
  const base = join(home, 'answer-only');
  await mkdir(base, { recursive: true });
  const folder = await mkdtemp(join(base, 'run-'));
  const prompt = 'Return an answer only when the operator’s request can be answered from the facts it gives, without tools, external changes, or clarification. If tools or an external action are needed, return needs_tools with answer null. If the operator must clarify something first, return needs_clarification and put one short question in answer.\n\n' + text;
  try {
    let args;
    if (client === 'codex') {
      const file = join(folder, 'answer.json');
      await writeFile(file, JSON.stringify(schema));
      args = ['exec', '--json', '--ephemeral', '--ignore-user-config', '--skip-git-repo-check', '--sandbox', 'read-only',
        '--disable', 'shell_tool', '--disable', 'memories', '-c', 'mcp_servers={}', '-c', 'approval_policy="never"',
        '--output-schema', file, ...(model ? ['-m', model] : []), prompt];
    } else {
      args = ['-p', prompt, '--output-format', 'json', '--json-schema', JSON.stringify(schema), '--tools', '',
        '--strict-mcp-config', '--setting-sources', 'project', '--no-session-persistence', ...(model ? ['--model', model] : [])];
    }
    const launch = [...program.prefix, ...args];
    const clientEnv = { ...env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
    if (onChild) {
      const { stdout, stderr, ...exit } = await runNativeJobProcess(program.file, launch,
        { cwd: folder, env: clientEnv, signal, timeout: 45_000, client, onChild });
      await observe?.(stdout, { ...exit, retryable: clientTurnEndedEarly(stdout, client, { ...exit, stderr }) });
      return typedAnswerOutcome(stdout, client);
    }
    const processResult = exec(program.file, launch, { cwd: folder,
      env: clientEnv, signal, timeout: 45_000, maxBuffer: 1024 * 1024, windowsHide: true });
    processResult.child.stdin?.on('error', () => {});
    processResult.child.stdin?.end();
    const result = await processResult;
    await observe?.(result.stdout, { code: 0, retryable: clientTurnEndedEarly(result.stdout, client, { ...result, code: 0 }) });
    return typedAnswerOutcome(result.stdout, client);
  } catch (error) {
    if (typeof error?.stdout === 'string') {
      await observe?.(error.stdout, { code: error.code, signal: error.signal, retryable: clientTurnEndedEarly(error.stdout, client, error) });
      if (!signal?.aborted) return typedAnswerOutcome(error.stdout, client);
    }
    return null;
  }
  finally { await rm(folder, { recursive: true, force: true }).catch(() => {}); }
}

export async function answerOnly(options) {
  const result = await answerOnlyOutcome(options);
  return result?.kind === 'answer' ? result.answer : null;
}
