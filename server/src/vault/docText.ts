/**
 * Word (.docx) and RTF files as a small safe structure for the Vault preview (docs/vault.md, "Word and RTF files").
 *
 * The hub reads the file and keeps only text and a few marks: paragraphs, headings, bold, italic, underline, lists, simple tables
 * and line breaks. The console renders that structure itself and escapes all of it; no markup from the file is ever passed on.
 * Fonts, colours, images, fields' instructions, macros and embedded objects are dropped. No dependency: a .docx is read with a
 * small zip reader over node:zlib, and capped against zip bombs (entry count, declared and actual unpacked size).
 */
import { inflateRawSync } from 'node:zlib';

export type DocRun = { text: string; b?: true; i?: true; u?: true } | { br: true };
export type DocBlock =
  | { t: 'p' | 'h1' | 'h2' | 'h3'; runs: DocRun[] }
  | { t: 'li'; ordered: boolean; level: number; runs: DocRun[] }
  | { t: 'table'; rows: DocRun[][][] };
export interface DocPreview { kind: 'docx' | 'rtf'; blocks: DocBlock[]; truncated: boolean }

/** The original's size we convert at most; a larger file opens only as a download. */
export const DOC_FILE_MAX = 10 * 1024 * 1024;
export const DOCX_ENTRIES_MAX = 2000;
/** The most a .docx may unpack to: every entry it declares together, and its document part on its own. */
export const DOCX_UNPACKED_MAX = 64 * 1024 * 1024;
export const DOCX_PART_MAX = 16 * 1024 * 1024;
const RTF_DEPTH_MAX = 200;

export class DocError extends Error {}

export const docKind = (path: string): DocPreview['kind'] | null => (/\.docx$/i.test(path) ? 'docx' : /\.rtf$/i.test(path) ? 'rtf' : null);

/** The structure of a file, its text cut after about `limit` characters (truncated: true). Throws DocError for a file it cannot read. */
export function docPreview(kind: DocPreview['kind'], bytes: Buffer, limit: number): DocPreview {
  if (bytes.length > DOC_FILE_MAX) throw new DocError('too large');
  const out = new Blocks(limit);
  if (kind === 'rtf') rtf(bytes, out); else docx(bytes, out);
  return { kind, blocks: out.blocks, truncated: out.full };
}

/* ---------- the output: blocks, with runs merged and the text counted ---------- */
type Marks = { b?: boolean; i?: boolean; u?: boolean };
class Blocks {
  blocks: DocBlock[] = [];
  full = false;
  private chars = 0;
  constructor(private limit: number) {}
  /** Adds a run to a list, joining it to the last run when the marks match. Counts toward the limit. */
  text(runs: DocRun[], text: string, m: Marks) {
    if (!text || this.full) return;
    this.chars += text.length;
    const last = runs.at(-1);
    if (last && 'text' in last && !!last.b === !!m.b && !!last.i === !!m.i && !!last.u === !!m.u) { last.text += text; return; }
    runs.push({ text, ...(m.b ? { b: true as const } : {}), ...(m.i ? { i: true as const } : {}), ...(m.u ? { u: true as const } : {}) });
  }
  /** A paragraph's block, when it has text; past the limit nothing more is kept. */
  push(b: DocBlock) {
    if (this.full) return;
    if (b.t !== 'table' && !hasText(b.runs)) return;
    if (b.t === 'table' && !b.rows.some((r) => r.some((c) => hasText(c)))) return;
    this.blocks.push(b);
    if (this.chars >= this.limit) this.full = true;
  }
}
const hasText = (runs: DocRun[]) => runs.some((r) => 'text' in r && r.text.trim());
const trimBr = (runs: DocRun[]) => { while (runs.length && 'br' in runs.at(-1)!) runs.pop(); while (runs.length && 'br' in runs[0]!) runs.shift(); return runs; };

/* ---------- RTF ---------- */
// Groups whose content is never text: tables of fonts, colours and styles, document info, pictures, objects, field instructions,
// headers and footers, list definitions and the numbers Word writes before list items.
const RTF_SKIP = new Set(['fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'objdata', 'fldinst', 'header', 'headerl', 'headerr', 'headerf',
  'footer', 'footerl', 'footerr', 'footerf', 'footnote', 'annotation', 'themedata', 'colorschememapping', 'latentstyles', 'datastore', 'xmlnstbl',
  'listtable', 'listoverridetable', 'rsidtbl', 'generator', 'filetbl', 'revtbl', 'pgdsctbl', 'listtext', 'pntext', 'pntxta', 'pntxtb', 'bkmkstart', 'bkmkend',
  'shppict', 'nonshppict', 'shp', 'xe', 'tc', 'mmathPr', 'userprops', 'docvar', 'template', 'operator', 'author', 'company', 'title', 'subject']);
const RTF_CHARS: Record<string, string> = { emdash: '—', endash: '–', bullet: '•', lquote: '‘', rquote: '’', ldblquote: '“', rdblquote: '”', emspace: ' ', enspace: ' ', qmspace: ' ' };

function rtf(bytes: Buffer, out: Blocks) {
  const s = bytes.toString('latin1');
  if (!/^\s*\{\\rtf/.test(s)) throw new DocError('not an RTF file');
  const cp = /\\ansicpg(\d+)/.exec(s.slice(0, 4096))?.[1];
  let dec: TextDecoder;
  try { dec = new TextDecoder(cp ? (cp === '65001' ? 'utf-8' : `windows-${cp}`) : 'windows-1252'); } catch { dec = new TextDecoder('windows-1252'); }
  type St = { skip: boolean; b: boolean; i: boolean; u: boolean; uc: number };
  let st: St = { skip: false, b: false, i: false, u: false, uc: 1 };
  const stack: St[] = [];
  // The paragraph being read, its kind, and the table it belongs to.
  let runs: DocRun[] = [], para: { list: boolean; ordered: boolean; level: number; outline: number; intbl: boolean } = { list: false, ordered: false, level: 0, outline: -1, intbl: false };
  let table: DocRun[][][] | null = null, row: DocRun[][] = [], cell: DocRun[] = [];
  let skipChars = 0, hex: number[] = [], pendingList: boolean | null = null; // a list item's number seen before its \pard
  const flushHex = () => { if (!hex.length) return; out.text(runs, dec.decode(Uint8Array.from(hex)), st); hex = []; };
  const emit = (t: string) => { flushHex(); if (!st.skip) out.text(runs, t, st); };
  const closeTable = () => { if (table) { if (row.length) table.push(row); out.push({ t: 'table', rows: table }); } table = null; row = []; cell = []; };
  const endPara = () => {
    flushHex();
    if (para.intbl) { if (cell.length || runs.length) { if (cell.length) cell.push({ br: true }); cell.push(...runs); } runs = []; return; }
    closeTable();
    pendingList = null;
    const r = trimBr(runs);
    if (para.list) out.push({ t: 'li', ordered: para.ordered, level: para.level, runs: r });
    else out.push({ t: para.outline >= 0 && para.outline < 3 ? (`h${para.outline + 1}` as 'h1') : 'p', runs: r });
    runs = [];
  };
  let at = 0;
  while (at < s.length) {
    const c = s[at]!;
    if (c === '{') { flushHex(); if (stack.length >= RTF_DEPTH_MAX) throw new DocError('nested too deep'); stack.push(st); st = { ...st }; at++; continue; }
    if (c === '}') { flushHex(); st = stack.pop() ?? st; at++; continue; }
    if (c === '\r' || c === '\n') { at++; continue; }
    if (c !== '\\') {
      if (skipChars > 0) { skipChars--; at++; continue; }
      emit(c); at++; continue;
    }
    // A control word: letters, an optional signed number, and one space that belongs to it.
    const m = /^\\([a-zA-Z]{1,32})(-?\d{1,10})? ?/.exec(s.slice(at, at + 48));
    if (!m) {
      const sym = s[at + 1] ?? '';
      if (sym === "'") {
        const h = parseInt(s.slice(at + 2, at + 4), 16);
        at += 4;
        if (skipChars > 0) { skipChars--; continue; }
        if (!st.skip && Number.isFinite(h)) hex.push(h);
        continue;
      }
      at += 2;
      if (sym === '*') { st.skip = true; continue; }
      if (skipChars > 0) { skipChars--; continue; }
      if (sym === '\\' || sym === '{' || sym === '}') emit(sym);
      else if (sym === '~') emit(' ');
      else if (sym === '_') emit('-');
      else if (sym === '\n' || sym === '\r') { if (!st.skip) endPara(); }
      continue;
    }
    at += m[0].length;
    const word = m[1]!, n = m[2] === undefined ? null : Number(m[2]);
    // The number Word writes before a list item is dropped, but says whether the list is numbered.
    if (word === 'listtext' || word === 'pntext') { pendingList = /^[^}]{0,40}?\d+[.)]/.test(s.slice(at, at + 60).replace(/\\[a-z]+-?\d* ?/g, '')); }
    if (RTF_SKIP.has(word)) { st.skip = true; continue; }
    if (word === 'u' && n !== null) {
      flushHex();
      if (!st.skip) out.text(runs, String.fromCharCode(n < 0 ? n + 65536 : n), st);
      skipChars = st.uc;
      continue;
    }
    skipChars = 0;
    if (st.skip) continue;
    switch (word) {
      case 'par': case 'sect': case 'page': endPara(); break;
      case 'line': flushHex(); runs.push({ br: true }); break;
      case 'tab': emit('\t'); break;
      case 'uc': st.uc = n ?? 1; break;
      case 'b': flushHex(); st.b = n !== 0; break;
      case 'i': flushHex(); st.i = n !== 0; break;
      case 'ul': flushHex(); st.u = n !== 0; break;
      case 'ulnone': flushHex(); st.u = false; break;
      case 'plain': flushHex(); st.b = st.i = st.u = false; break;
      case 'pard': flushHex(); para = { list: pendingList !== null, ordered: !!pendingList, level: 0, outline: -1, intbl: false }; break;
      case 'intbl': para.intbl = true; break;
      case 'cell': endPara(); row.push(trimBr(cell)); cell = []; break;
      case 'row': flushHex(); table ??= []; table.push(row); row = []; break;
      case 'ls': para.list = true; para.ordered ||= !!pendingList; break;
      case 'ilvl': para.level = Math.min(8, Math.max(0, n ?? 0)); break;
      case 'pnlvlblt': para.list = true; para.ordered = false; break;
      case 'pndec': para.list = true; para.ordered = true; break;
      case 'outlinelevel': para.outline = n ?? -1; break;
      default: if (RTF_CHARS[word]) emit(RTF_CHARS[word]!);
    }
  }
  endPara();
  closeTable();
}

/* ---------- DOCX: a zip with word/document.xml ---------- */
const u16 = (b: Buffer, o: number) => b.readUInt16LE(o), u32 = (b: Buffer, o: number) => b.readUInt32LE(o);

/** The parts of a zip by name, read lazily, after checking the whole directory against the caps. */
function zipParts(b: Buffer): Map<string, () => Buffer> {
  if (b.length >= 8 && b.readUInt32BE(0) === 0xd0cf11e0) throw new DocError('password-protected or old Word format'); // an encrypted .docx is an OLE file
  let eocd = -1;
  for (let o = b.length - 22; o >= Math.max(0, b.length - 22 - 65535); o--) if (u32(b, o) === 0x06054b50) { eocd = o; break; }
  if (eocd < 0) throw new DocError('not a zip');
  const count = u16(b, eocd + 10), cdOff = u32(b, eocd + 16);
  if (count === 0xffff || cdOff === 0xffffffff) throw new DocError('zip64 is not read');
  if (count > DOCX_ENTRIES_MAX) throw new DocError('too many entries');
  const parts = new Map<string, () => Buffer>();
  let o = cdOff, declared = 0;
  for (let k = 0; k < count; k++) {
    if (o + 46 > b.length || u32(b, o) !== 0x02014b50) throw new DocError('damaged zip directory');
    const flags = u16(b, o + 8), method = u16(b, o + 10), csize = u32(b, o + 20), usize = u32(b, o + 24);
    const nlen = u16(b, o + 28), elen = u16(b, o + 30), clen = u16(b, o + 32), local = u32(b, o + 42);
    const name = b.toString('utf8', o + 46, o + 46 + nlen);
    o += 46 + nlen + elen + clen;
    declared += usize;
    if (declared > DOCX_UNPACKED_MAX) throw new DocError('unpacks too large');
    if (flags & 1) throw new DocError('password-protected');
    parts.set(name, () => {
      if (local + 30 > b.length || u32(b, local) !== 0x04034b50) throw new DocError('damaged zip entry');
      const start = local + 30 + u16(b, local + 26) + u16(b, local + 28), data = b.subarray(start, start + csize);
      if (usize > DOCX_PART_MAX) throw new DocError('part too large');
      if (method === 0) return data;
      if (method !== 8) throw new DocError('unknown compression');
      // The declared size can lie: the inflater itself stops at the cap.
      try { return inflateRawSync(data, { maxOutputLength: DOCX_PART_MAX }); } catch { throw new DocError('damaged or too large part'); }
    });
  }
  return parts;
}

/* A small XML reader: start and end tags with their attributes, and text, entities decoded. Comments, CDATA and declarations are passed over. */
type Tag = { end: boolean; self: boolean; name: string; attrs: Record<string, string> } | { text: string };
const XML_TOKEN = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<[?!][\s\S]*?>|<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
const ENT: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const unent = (t: string) => t.replace(/&(#x[\da-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_, e: string) => {
  if (e[0] !== '#') return ENT[e]!;
  const cp = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
});
function* xml(text: string): Generator<Tag> {
  XML_TOKEN.lastIndex = 0;
  for (let m; (m = XML_TOKEN.exec(text));) {
    if (m[1] !== undefined) yield { text: m[1] };
    else if (m[3]) {
      const attrs: Record<string, string> = {};
      for (const a of (m[4] ?? '').matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]!] = unent(a[2] ?? a[3] ?? '');
      yield { end: m[2] === '/', self: m[5] === '/', name: m[3], attrs };
    } else if (m[6] !== undefined) yield { text: unent(m[6]) };
  }
}
const on = (v: string | undefined) => v === undefined || !/^(?:0|false|off|none)$/i.test(v);

function docx(bytes: Buffer, out: Blocks) {
  const parts = zipParts(bytes);
  const doc = parts.get('word/document.xml');
  if (!doc) throw new DocError('no document part');
  // Heading styles: a style whose name is "heading N" or "Title", or that sets an outline level.
  const heading = new Map<string, number>();
  const styles = parts.get('word/styles.xml');
  if (styles) {
    let id = '', level = -1;
    for (const t of xml(styles().toString('utf8'))) {
      if ('text' in t) continue;
      if (t.name === 'w:style' && !t.end) { id = t.attrs['w:styleId'] ?? ''; level = -1; }
      else if (t.name === 'w:name' && id) { const n = /^heading (\d)$/i.exec(t.attrs['w:val'] ?? ''); if (n) level = Number(n[1]) - 1; else if (/^title$/i.test(t.attrs['w:val'] ?? '')) level = 0; }
      else if (t.name === 'w:outlineLvl' && id && level < 0) level = Number(t.attrs['w:val'] ?? -1);
      if (t.name === 'w:style' && (t.end || t.self) && id) { if (level >= 0 && level < 9) heading.set(id, level); id = ''; }
    }
  }
  // Numbered or bulleted: a list's format for each numbering id and level.
  const ordered = new Map<string, boolean>();
  const numbering = parts.get('word/numbering.xml');
  if (numbering) {
    const abs = new Map<string, Map<number, boolean>>(), num = new Map<string, string>();
    let a = '', lvl = 0, n = '';
    for (const t of xml(numbering().toString('utf8'))) {
      if ('text' in t || t.end) continue;
      if (t.name === 'w:abstractNum') { a = t.attrs['w:abstractNumId'] ?? ''; abs.set(a, new Map()); }
      else if (t.name === 'w:lvl') lvl = Number(t.attrs['w:ilvl'] ?? 0);
      else if (t.name === 'w:numFmt' && a) abs.get(a)!.set(lvl, !/^(?:bullet|none)$/.test(t.attrs['w:val'] ?? 'bullet'));
      else if (t.name === 'w:num') n = t.attrs['w:numId'] ?? '';
      else if (t.name === 'w:abstractNumId' && n) num.set(n, t.attrs['w:val'] ?? '');
    }
    for (const [id, aid] of num) for (const [l, o] of abs.get(aid) ?? []) ordered.set(`${id}|${l}`, o);
  }
  // Walking the document. skip > 0 inside parts that are never text (drawings, objects, deleted text, field instructions).
  let skip = 0, inRPr = false, inText = false, marks: Marks = {};
  let p: { style: string; numId: string; ilvl: number; outline: number; runs: DocRun[] } | null = null;
  let tblDepth = 0, rows: DocRun[][][] = [], row: DocRun[][] = [], cell: DocRun[] = [];
  const SKIP = new Set(['w:drawing', 'w:pict', 'w:object', 'w:delText', 'w:instrText', 'mc:Fallback', 'w:footnoteReference', 'w:endnoteReference', 'w:commentReference', 'w:rPrChange', 'w:pPrChange', 'w:del']);
  for (const t of xml(doc().toString('utf8'))) {
    if ('text' in t) { if (!skip && p && inText) out.text(p.runs, t.text, marks); continue; }
    if (SKIP.has(t.name)) { if (!t.self) skip += t.end ? -1 : 1; skip = Math.max(0, skip); continue; }
    if (skip) continue;
    switch (t.name) {
      case 'w:p':
        if (!t.end) p = { style: '', numId: '', ilvl: 0, outline: -1, runs: [] };
        if ((t.end || t.self) && p) {
          const runs = trimBr(p.runs);
          if (tblDepth) { if (runs.length) { if (cell.length) cell.push({ br: true }); cell.push(...runs); } }
          else if (p.numId && p.numId !== '0') out.push({ t: 'li', ordered: ordered.get(`${p.numId}|${p.ilvl}`) ?? false, level: Math.min(8, p.ilvl), runs });
          else {
            const lvl = p.outline >= 0 ? p.outline : heading.get(p.style) ?? -1;
            out.push({ t: lvl >= 0 && lvl < 3 ? (`h${lvl + 1}` as 'h1') : 'p', runs });
          }
          p = null;
        }
        break;
      case 'w:pStyle': if (p) p.style = t.attrs['w:val'] ?? ''; break;
      case 'w:numId': if (p) p.numId = t.attrs['w:val'] ?? ''; break;
      case 'w:ilvl': if (p) p.ilvl = Number(t.attrs['w:val'] ?? 0) || 0; break;
      case 'w:outlineLvl': if (p && !inRPr) p.outline = Number(t.attrs['w:val'] ?? -1); break;
      case 'w:r': if (!t.end) marks = {}; break;
      case 'w:rPr': inRPr = !t.end && !t.self; break;
      case 'w:b': if (inRPr) marks.b = on(t.attrs['w:val']); break;
      case 'w:i': if (inRPr) marks.i = on(t.attrs['w:val']); break;
      case 'w:u': if (inRPr) marks.u = on(t.attrs['w:val']); break;
      case 'w:t': inText = !t.end && !t.self; break;
      case 'w:tab': if (p && !inRPr && !t.end) out.text(p.runs, '\t', marks); break;
      case 'w:br': case 'w:cr': if (p && !t.end && t.attrs['w:type'] !== 'page' && t.attrs['w:type'] !== 'column') p.runs.push({ br: true }); break;
      case 'w:tbl':
        if (!t.end) { if (++tblDepth === 1) rows = []; }
        else if (--tblDepth === 0) out.push({ t: 'table', rows });
        tblDepth = Math.max(0, tblDepth);
        break;
      case 'w:tr': if (tblDepth === 1) { if (!t.end) row = []; else rows.push(row); } break;
      case 'w:tc': if (tblDepth === 1) { if (!t.end) cell = []; else row.push(trimBr(cell)); } break;
    }
  }
}
