/**
 * The model names this PC's Hermes setup can reach, for the console's model list (docs/connector.md "Hermes models").
 *
 * Read only. The endpoint is the one the user's own Hermes config names (the model section's `base_url`, or the `base_url` of the
 * provider entry the model names) and only an http(s) address is asked, for `GET <base_url>/models` (the OpenAI-compatible list), with a
 * short timeout. If that endpoint wants a key, the one Hermes itself would use is read from the environment or the user's `.env`, kept in memory,
 * and sent to that same endpoint as Hermes would: it is never logged, stored, or put in the report. What is reported is the list of
 * model NAMES, each checked against `MODEL_NAME`, at most MAX of them. Nothing else of the config, no URL, no key.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MODEL_NAME, modelProvider, modelSection, providerEnvNames, providerSection, userHome } from './clients/hermes.mjs';

export const MAX = 200;
export const TIMEOUT_MS = 4000;
export const REFRESH_MS = 3600_000;

const unq = (v) => String(v ?? '').trim().replace(/\s+#.*$/, '').replace(/^["']|["']$/g, '');
const field = (text, name) => { const m = new RegExp(`^\\s+${name}:\\s*(.+)$`, 'm').exec(String(text ?? '')); return m ? unq(m[1]) : null; };

/** The `/models` address of the user's Hermes setup, or null (no config, no endpoint, not http or https). */
export function modelsUrl(configText) {
  const model = modelSection(configText);
  if (!model) return { url: null, provider: null, providerText: null };
  const provider = modelProvider(model), providerText = providerSection(configText, provider);
  const base = field(model, 'base_url') || field(providerText, 'base_url') || field(providerText, 'api') || field(providerText, 'url');
  let url = null;
  try { const u = new URL(base); if (u.protocol === 'http:' || u.protocol === 'https:') { u.username = ''; u.password = ''; u.search = ''; u.hash = ''; url = u.href.replace(/\/+$/, '') + '/models'; } } catch { /* none */ }
  return { url, provider, providerText };
}

/** The key Hermes would use for that provider (a variable the provider entry names, else `<PROVIDER>_API_KEY`), from the environment or the user's `.env`; null when none. Never leaves this function except as the request's header. */
function keyFor({ provider, providerText }, env, dotEnv) {
  const names = [...providerEnvNames(providerText), provider ? String(provider).replace(/^custom:/, '').toUpperCase().replace(/[^A-Z0-9]/g, '_') + '_API_KEY' : null].filter(Boolean);
  for (const n of names) {
    if (env[n]) return String(env[n]);
    const m = new RegExp(`^\\s*(?:export\\s+)?${n}\\s*=\\s*(.*)$`, 'm').exec(dotEnv);
    if (m && unq(m[1])) return unq(m[1]);
  }
  return null;
}

/** The names a `/models` answer lists (`{data:[{id}]}`, or a bare list), valid ones only, sorted, at most MAX. */
export function namesOf(body) {
  const list = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
  const names = list.map((x) => (typeof x === 'string' ? x : x?.id ?? x?.name)).filter((n) => typeof n === 'string' && MODEL_NAME.test(n));
  return [...new Set(names)].sort().slice(0, MAX);
}

/** The model names Hermes can reach on this PC; `[]` on any problem (no Hermes, no endpoint, a refusal, a timeout). */
export async function hermesModels({ env = process.env, fetchFn = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  try {
    const user = userHome(env);
    const configText = readFileSync(join(user, 'config.yaml'), 'utf8');
    const target = modelsUrl(configText);
    if (!target.url) return [];
    let dotEnv = ''; try { dotEnv = readFileSync(join(user, '.env'), 'utf8'); } catch { /* none */ }
    const key = keyFor(target, env, dotEnv);
    const res = await fetchFn(target.url, { method: 'GET', headers: { accept: 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return [];
    return namesOf(await res.json());
  } catch { return []; }
}
