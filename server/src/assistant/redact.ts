/**
 * What is taken out of a console answer before the Assistant sees it (docs/assistant.md, "What the Assistant never
 * receives"): fields that hold a key, code, password or a ready prompt, and anything shaped like a key or a known secret
 * inside other text. The routes that exist to hand out a secret are tagged never; this is the second line.
 */
import { secretPattern } from '../audit/audit.js';
import { SHAPE } from '../guard/leakGuard.js';

const SECRET_FIELDS = [
  /(^|_)(token|secret|password|csrf|otpauth|prompt|private_key)$/i,
  /(^|_)(session|setup|app|bridge|relay|release)_key$/i,
  /^(code|pairing_code|enrolment_code|setup_code|totp_secret|key_value|secret_key)$/i,
];
export const REMOVED = '[removed]';

const secretField = (name: string) => SECRET_FIELDS.some((re) => re.test(name));
/** Something is there to hide: empty and yes-or-no values say only whether there is one. */
const holds = (v: unknown) => v !== null && v !== undefined && v !== '' && typeof v !== 'boolean';
const text = (s: string) => s.replace(new RegExp(SHAPE.source, 'gi'), REMOVED).replace(secretPattern(), REMOVED);

/** A copy of a console answer without secrets. A secret field keeps its name, so the reader knows it exists, and loses its
 * whole value, an object or a list too. */
export function withoutSecrets(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return text(value);
  if (!value || typeof value !== 'object') return value;
  if (depth > 40) return REMOVED;
  if (Array.isArray(value)) return value.map((v) => withoutSecrets(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[text(k)] = secretField(k) && holds(v) ? REMOVED : withoutSecrets(v, depth + 1);
  return out;
}
