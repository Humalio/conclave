/**
 * Leak guard (SPECIFICATION F7). Scans what agents send and receive for Conclave keys and tokens, including
 * spaced, split, case-changed, base64- or hex-encoded forms.
 *
 * Both tests follow the real key structure, so ordinary prose never matches:
 * - **Issued:** after removing every separator (a key split by spaces, newlines or across fields), a candidate
 *   `ah<kind><12><32>` or `ahtok<40>` counts only when the hub verifies it as a key or token it issued. Glued prose
 *   such as "Yeah, settings for the deployment…" can have that shape, but it can never verify.
 * - **Shape:** the full structure with at most four separator characters between the parts. Words are never
 *   32 letters long, so "Utah application" is not a key. A shape that does not verify is reported as not issued.
 *
 * A PC pairing code (`cnc-pair-` and 26 characters, docs/onboarding.md#the-code) is found the same way: it verifies against
 * the hub's own codes, used or not, and is treated like a key.
 *
 * A private key of another system (OpenSSH, PEM, PuTTY; `privateKeyIn` below) is reported as `private_key`, never issued,
 * also when the same text holds a key shape: callers refuse it and suspend no one (channels refuse it, though they let a
 * key shape the hub never issued through).
 *
 * Callers treat an issued hit as an incident (reject, suspend, withhold). A key-shaped string the hub never issued
 * is at most a warning: it cannot unlock anything here.
 *
 * **Cost.** A scan first gathers every candidate (each text, its compact form, the fields joined, and what decodes
 * from it), counts each distinct candidate once, and only then asks the hub about them, all at once, through
 * `issuedAmong`. Every pattern is a fixed sequence of disjoint character classes, so it never backtracks more than a
 * few characters, and each text is read a fixed number of times: the scan grows in step with the size of the call
 * (docs/threat-model.md, "The key scan").
 */

export type KeyKind = 'app' | 'ses' | 'set' | 'brg' | 'dsc' | 'tok' | 'rly' | 'pair';

export interface LeakHit {
  field: string;
  /** `private_key`: an SSH, PEM or PuTTY private key block; never issued here, so it is refused like a key shape the hub never issued. */
  kind: 'key_pattern' | 'encoded_key' | 'private_key';
  /** True when the hub verified the value as a key or token it issued (any status). */
  issued: boolean;
}

export interface KeyCandidate { kind: KeyKind; keyId: string; secret: string }

export interface LeakGuardOptions {
  /** Exact check against the stored verifiers. For 'tok', keyId is '' and secret is the 40 characters after ah_tok_; for 'pair', the 26 after cnc-pair-. */
  isIssued: (kind: KeyKind, keyId: string, secret: string) => boolean;
  /**
   * The same check for many distinct candidates at once: the index of the first one the hub issued, or -1. The hub
   * answers it with one query per kind, so a call holding many key-shaped strings costs a few queries, not one each.
   * Without it, each candidate is asked of isIssued in turn.
   */
  issuedAmong?: (candidates: readonly KeyCandidate[]) => number;
}

/** How many distinct candidates a caller allows to be checked. Scans given the same object share it. */
export interface ScanBudget { left: number }
/** A scan found more distinct candidates than its budget. It checked none of them, so the caller refuses what it was scanning. */
export class ScanBudgetExceeded extends Error {}

/** What one scan gathered: each distinct candidate once, with where it was first seen. */
interface Gathered { cands: Map<string, KeyCandidate & { field: string; kind2: LeakHit['kind'] }>; shape: LeakHit | null; pk?: LeakHit }

const SEP = '[\\s_\\-.:|/\\\\]{0,4}';
/** The full key structure, case-insensitive, with optional separators between the parts. */
export const SHAPE = new RegExp(`ah${SEP}(?:app|ses|set|brg|dsc|rly)${SEP}[a-z2-7]{12}${SEP}[a-z2-7]{32}|ah${SEP}tok${SEP}[a-z2-7]{40}|cnc${SEP}pair${SEP}[a-z2-7]{26}`, 'i');
const PREFIX = /ah(app|ses|set|brg|dsc|rly|tok)/g;
const PAIR = /cncpair/g;
const B32_44 = /^[a-z2-7]{44}$/, B32_40 = /^[a-z2-7]{40}$/, B32_26 = /^[a-z2-7]{26}$/;

const INVISIBLE = /[​-‏⁠-⁤﻿­]/g;

/** Character classes as lookup tables, so each text is read once, character by character. */
const table = (chars: string) => { const t = new Uint8Array(128); for (const c of chars) t[c.charCodeAt(0)] = 1; return t; };
const ALNUM = table('abcdefghijklmnopqrstuvwxyz0123456789');
const B64 = table('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/_-');
const HEX = table('0123456789abcdefABCDEF');

/**
 * Could the compact form of this lower-case text hold a key prefix? True when `ah` and a kind, or `cncpair`, appear
 * with only characters other than a–z and 0–9 between their letters: exactly what compacting removes. A shape hit
 * implies it too. When it is false the text holds no candidate and no shape, so neither is looked for. Each class
 * between two letters is disjoint from the letters, so the pattern never backtracks.
 */
const GATE = (() => {
  const n = '[^a-z0-9]*', spaced = (w: string) => w.split('').join(n);
  return new RegExp(`${spaced('ah')}${n}(?:${['app', 'ses', 'set', 'brg', 'dsc', 'rly', 'tok'].map(spaced).join('|')})|${spaced('cncpair')}`, 'i');
})();

/** Lower case, then only a–z and 0–9 (as `.replace(/[^a-z0-9]/g, '')`), in one pass. */
const compactOf = (s: string, lowered = false) => {
  const low = lowered ? s : s.replace(INVISIBLE, '').toLowerCase(), out = Buffer.allocUnsafe(low.length);
  let n = 0;
  for (let i = 0; i < low.length; i++) { const c = low.charCodeAt(i); if (c < 128 && ALNUM[c]) out[n++] = c; }
  return out.toString('latin1', 0, n);
};

/** Each maximal run of the class at least `min` long, plus up to `pad` following '=' (as /[class]{min,}={0,pad}/g). */
function runsOf(s: string, cls: Uint8Array, min: number, pad: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length;) {
    const c = s.charCodeAt(i);
    if (!(c < 128 && cls[c])) { i++; continue; }
    let j = i + 1;
    while (j < s.length) { const d = s.charCodeAt(j); if (!(d < 128 && cls[d])) break; j++; }
    if (j - i >= min) { let e = j; while (e < s.length && e - j < pad && s.charCodeAt(e) === 61) e++; out.push(s.slice(i, e)); j = e; }
    i = j;
  }
  return out;
}

/**
 * The shortest text the scan can find is 33 characters (`cncpair` and 26, or `cnc`, `pair` and 26 for the shape),
 * and a decoded text is scanned on its own, never joined to another. So a run that decodes to fewer than 33 bytes
 * can never hold anything the scan finds, and is not decoded.
 */
const SHORTEST = 33;
/**
 * A base64 run long enough to decode to SHORTEST bytes; a hex run that long is one too. It is tried only where a run
 * starts, so a text of many short runs is read once.
 */
const LONG_RUN = /(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{44}/;

/**
 * Decoded bytes in one pass: the text, each run of non-printable bytes one space (as
 * `.replace(/[^\x20-\x7e]+/g, ' ')`), and its compact form. Null unless the text could hold a key (`ah` or `cnc`
 * in any case, then GATE) or holds a run long enough to decode again, so base64 of base64 is read too.
 */
function decodedText(b: Buffer): { text: string; compact: string } | null {
  // Native checks first: most decoded bytes (an image, an alignment that is not the real one) hold nothing to find.
  // Non-printable bytes are not letters to these patterns, as they are not after the mapping below.
  const raw = b.toString('latin1');
  const long = LONG_RUN.test(raw);
  if (!long && !(/ah|cnc/i.test(raw) && GATE.test(raw))) return null;
  const out = Buffer.allocUnsafe(b.length), cmp = Buffer.allocUnsafe(b.length);
  let n = 0, m = 0, gap = false, hit = false, p1 = 0, p2 = 0;
  for (let i = 0; i < b.length; i++) {
    const c = b[i]!;
    if (c >= 0x20 && c <= 0x7e) {
      const l = c >= 0x41 && c <= 0x5a ? c | 0x20 : c;
      out[n++] = c; gap = false;
      if (!hit && ((p1 === 0x61 && l === 0x68) || (p2 === 0x63 && p1 === 0x6e && l === 0x63))) hit = true;
      p2 = p1; p1 = l;
      if (ALNUM[l]) cmp[m++] = l;
    } else if (!gap) { out[n++] = 0x20; gap = true; p2 = p1; p1 = 0x20; }
  }
  return hit || long ? { text: out.toString('latin1', 0, n), compact: cmp.toString('latin1', 0, m) } : null;
}

export class LeakGuard {
  constructor(private readonly opts: LeakGuardOptions) {}

  /**
   * Scan any JSON-like value. `skip` lists top-level fields that legitimately carry a key; `exempt` lists exact
   * values the hub minted for this response on purpose (a login token), which are blanked before scanning.
   * Without a `budget` the scan has no limit; with one it throws ScanBudgetExceeded instead of going past it.
   */
  scan(value: unknown, skip: ReadonlySet<string> = new Set(), exempt: readonly string[] = [], budget?: ScanBudget): LeakHit | null {
    const clean = (s: string) => { for (const e of exempt) if (e && s.includes(e)) s = s.split(e).join(' '); return s; };
    const parts: string[] = [];
    const g: Gathered = { cands: new Map(), shape: null };
    const str = (raw: string, field: string, joined = true) => {
      const s = clean(raw);
      this.gather(g, s, field, 0);
      if (joined) parts.push(s);
    };
    const walk = (v: unknown, field: string, depth: number): void => {
      if (depth > 20) return;
      if (typeof v === 'string') return str(v, field);
      if (Array.isArray(v)) { for (const [i, x] of v.entries()) walk(x, `${field}[${i}]`, depth + 1); return; }
      if (v && typeof v === 'object') {
        for (const [k, x] of Object.entries(v)) {
          if (depth === 0 && skip.has(k)) continue;
          const f = field ? `${field}.${k}` : k;
          str(k, f, false);
          walk(x, f, depth + 1);
        }
      }
    };
    walk(value, '', 0);
    // A key split across fields (part in one string, rest in the next) still verifies once the parts are joined.
    // Candidates already seen in one field keep that field; only the ones that span fields are new.
    // Compacting the joined text equals joining the compact parts, since compacting works one character at a time.
    if (parts.length > 1) {
      const joined = parts.join('').replace(INVISIBLE, '').toLowerCase();
      if (GATE.test(joined)) candidatesIn(g, compactOf(joined, true), 'payload', 'key_pattern');
    }
    return this.decide(g, budget);
  }

  scanString(s: string, field: string, budget?: ScanBudget): LeakHit | null {
    const g: Gathered = { cands: new Map(), shape: null };
    this.gather(g, s, field, 0);
    return this.decide(g, budget);
  }

  /** Collect the candidates and the first shape hit of one text and of what decodes from it (`pre`: its compact form, when known). */
  private gather(g: Gathered, s: string, field: string, depth: number, pre?: string): void {
    if (s.length < 8) return;
    const visible = pre === undefined ? s.replace(INVISIBLE, '') : s;
    const kind = depth ? 'encoded_key' as const : 'key_pattern' as const;
    // Lower-cased first: a few other characters lower-case to a letter (the Kelvin sign to k), as compacting sees them.
    const lower = pre === undefined ? visible.toLowerCase() : null;
    if (pre !== undefined || GATE.test(lower!)) {
      candidatesIn(g, pre ?? compactOf(lower!, true), field, kind);
      if (!g.shape && SHAPE.test(visible)) g.shape = { field, kind, issued: false };
    }
    if (!g.pk && privateKeyIn(visible)) g.pk = { field, kind: 'private_key', issued: false };
    if (depth < 2 && LONG_RUN.test(visible)) for (const d of decodeCandidates(visible)) this.gather(g, d.text, field, depth + 1, d.compact);
  }

  /** The first issued candidate in the order they were found, else a private key, else the first shape seen. */
  private decide(g: Gathered, budget?: ScanBudget): LeakHit | null {
    if (g.cands.size) {
      // Charged on distinct candidates, before any is checked: a budget never pays for a repeat.
      if (budget) {
        if (g.cands.size > budget.left) { budget.left = 0; throw new ScanBudgetExceeded('too many key-shaped pieces to check'); }
        budget.left -= g.cands.size;
      }
      const list = [...g.cands.values()];
      const i = this.opts.issuedAmong
        ? this.opts.issuedAmong(list)
        : list.findIndex((c) => this.opts.isIssued(c.kind, c.keyId, c.secret));
      if (i >= 0) return { field: list[i]!.field, kind: list[i]!.kind2, issued: true };
    }
    return g.pk ?? g.shape ?? null;
  }
}

/** Add each key or token candidate of a compact text, once per distinct candidate. */
function candidatesIn(g: Gathered, compact: string, field: string, kind2: LeakHit['kind']): void {
  const add = (kind: KeyKind, keyId: string, secret: string) => {
    const k = kind + keyId + secret;
    if (!g.cands.has(k)) g.cands.set(k, { kind, keyId, secret, field, kind2 });
  };
  for (const m of compact.matchAll(PREFIX)) {
    const k = m[1] as KeyKind, at = m.index! + 5;
    if (k === 'tok') {
      const secret = compact.slice(at, at + 40);
      if (B32_40.test(secret)) add('tok', '', secret);
    } else {
      const rest = compact.slice(at, at + 44);
      if (B32_44.test(rest)) add(k, rest.slice(0, 12), rest.slice(12));
    }
  }
  for (const m of compact.matchAll(PAIR)) {
    const secret = compact.slice(m.index! + 7, m.index! + 33);
    if (B32_26.test(secret)) add('pair', '', secret);
  }
}

/**
 * Decode base64 / base64url / hex runs long enough to hide a key. Every alignment is tried (a run can start inside
 * a word), and non-printable bytes become spaces rather than discarding the candidate, so a key next to binary data
 * is still found. Only decoded text that could hold a key prefix is returned.
 */
function decodeCandidates(s: string): { text: string; compact: string }[] {
  const out: { text: string; compact: string }[] = [];
  const keep = (b: Buffer) => { const d = decodedText(b); if (d) out.push(d); };
  // Four base64 characters make three bytes, two hex characters one.
  const B64_MIN = Math.ceil(SHORTEST * 4 / 3), HEX_MIN = SHORTEST * 2;
  for (const m of runsOf(s, B64, Math.max(20, B64_MIN), 2)) {
    const run = m.replace(/-/g, '+').replace(/_/g, '/');
    for (let o = 0; o < 4 && run.length - o >= B64_MIN; o++) keep(Buffer.from(run.slice(o), 'base64'));
  }
  for (const m of runsOf(s, HEX, Math.max(24, HEX_MIN), 0)) for (let o = 0; o < 2 && m.length - o >= HEX_MIN; o++) keep(Buffer.from(m.slice(o), 'hex'));
  return out;
}

/**
 * Private key blocks of other systems (docs/threat-model.md, "Private keys"): an OpenSSH or PEM `BEGIN … PRIVATE KEY`
 * header (OpenSSH, RSA, EC, DSA, PKCS #8 and its encrypted form), or a PuTTY key file's `Private-Lines:`, followed by
 * the key itself. A header alone, as docs and messages quote it, is not a key: its base64 body must follow, starting with
 * a piece of at least 16 characters (a key's line; no word of prose is that long), with nothing else between the pieces.
 * A short piece may follow a long one (a key line wrapped by a narrow pane leaves a remainder); two short pieces in a
 * row end the body, so prose after a header never counts. The pieces may be split by line breaks, written `\n` (escaped
 * once or more), an indent, a quote mark (`>`), a table bar or code fence, and `\/` reads as `/`, so a key wrapped,
 * indented, JSON-escaped or pasted into a code block is found; any other text ends the body.
 */
const PEM_HEAD = /(?<!-)-{3,}[ \t]*BEGIN[ \t\r\n]+(?:(?:OPENSSH|RSA|EC|DSA|ENCRYPTED)[ \t\r\n]+)?PRIVATE[ \t\r\n]+KEY[ \t]*-{3,}/gi;
const PUTTY_HEAD = /PuTTY-User-Key-File-\d+[ \t]*:/i;
const PUTTY_PRIVATE = /Private-Lines[ \t]*:[ \t]*\d+/gi;
/** An encrypted PEM key's own header lines, which come before its body. */
const PEM_INFO = /Proc-Type[ \t]*:[ \t]*\d+,[A-Za-z]+|DEK-Info[ \t]*:[ \t]*[A-Za-z0-9-]+,[0-9A-Fa-f]+/gi;
const BODY_SPLIT = /(?:\\+[nrt])+|[\s>|"'`,;#*~]+/;
const B64_PIECE = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Does a key body of at least `min` base64 characters start at `at`? It reads at most 300 characters, up to the next dash
 * once the encrypted key's header lines are taken out (a body holds none), so many headers in one text cost little.
 */
function bodyAt(s: string, at: number, min: number): boolean {
  let total = 0, short = false;
  const w = s.slice(at, at + 300).replace(PEM_INFO, ' ').replace(/\\+\//g, '/'), dash = w.indexOf('-');
  for (const t of (dash < 0 ? w : w.slice(0, dash)).split(BODY_SPLIT)) {
    if (!t || /^\/+$/.test(t)) continue; // a `//` comment mark before a line
    if (!B64_PIECE.test(t)) return false;
    if (t.length < 16) {
      // A short piece: the remainder of a wrapped line after a long one; first, or twice in a row, it is prose or a body too short to be a key.
      if (!total || short) return false;
      short = true;
    } else short = false;
    total += t.length;
    if (total >= min) return true;
  }
  return false;
}

/** True when the text holds a private key block (OpenSSH, PEM or PuTTY). Each text is read a fixed number of times. */
export function privateKeyIn(s: string): boolean {
  if (s.length < 40) return false;
  for (const m of s.matchAll(PEM_HEAD)) if (bodyAt(s, m.index! + m[0].length, 64)) return true;
  if (PUTTY_HEAD.test(s)) for (const m of s.matchAll(PUTTY_PRIVATE)) if (bodyAt(s, m.index! + m[0].length, 32)) return true;
  return false;
}
