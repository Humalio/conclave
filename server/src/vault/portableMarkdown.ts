import { isMap, isScalar, parseDocument } from 'yaml';

export const PORTABLE_BYTES = 256 * 1024;
const FIELD = 'conclave_note_id';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

export interface PortableHeader { id: string | null; insert: (id: string) => Buffer }

/** Inspect YAML keys, but never serialize the user's YAML. Inserting a property splices the original UTF-8 bytes. */
export function portableHeader(bytes: Buffer): PortableHeader | null {
  if (bytes.length > PORTABLE_BYTES) return null;
  let raw: string;
  try { raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return null; }
  const bom = raw.startsWith('\ufeff') ? '\ufeff' : '', text = raw.slice(bom.length);
  const nl = text.match(/\r?\n/)?.[0] ?? '\n';
  const open = /^---[ \t]*(\r?\n|$)/.exec(text);
  if (!open) return { id: null, insert: id => Buffer.from(bom + '---' + nl + FIELD + ': ' + id + nl + '---' + nl + text) };
  const rest = text.slice(open[0].length);
  const end = /^(?:---|\.\.\.)[ \t]*\r?$/m.exec(rest);
  if (!end || end.index > 32 * 1024) return null;
  const yaml = rest.slice(0, end.index);
  let doc: ReturnType<typeof parseDocument>;
  try { doc = parseDocument(yaml, { uniqueKeys: true }); } catch { return null; }
  if (doc.errors.length || doc.warnings.length) return null;
  if (doc.contents && (!isMap(doc.contents) || doc.contents.flow || doc.contents.items.some(p => !isScalar(p.key) || typeof p.key.value !== 'string' || p.key.value === '<<'))) return null;
  const node = doc.get(FIELD, true);
  if (node !== undefined && (!yaml.includes(FIELD) || !isScalar(node) || typeof node.value !== 'string' || !UUID.test(node.value))) return null;
  return { id: node && isScalar(node) ? String(node.value).toLowerCase() : null,
    insert: id => Buffer.from(bom + open[0] + FIELD + ': ' + id + open[1] + rest) };
}
