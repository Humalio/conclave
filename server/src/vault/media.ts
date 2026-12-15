/**
 * Vault media (docs/vault.md, "Media and attachments"): the content type a file may be shown inline with, read from its
 * first bytes, and the one byte range a request may ask for. Pure functions; the route is in admin/vaultApi.ts.
 */

/** Bytes a sniff needs: the binary signatures need 64 (the Ogg codec header at offset 28); an SVG's root element may follow an
 * XML declaration, a doctype and comments, so its first kilobyte is read. */
export const SNIFF_BYTES = 1024;
/** The Content-Security-Policy an inline SVG is served with: its own inline styles, and nothing else (no script, no fetch). */
export const SVG_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
/** The most one answer sends; a longer or open-ended range ends here and the player asks for the rest. */
export const MAX_RANGE_BYTES = 8 * 1024 * 1024;

/** The ftyp major brands of MP4 video a browser plays. */
const MP4_VIDEO = ['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ', 'M4VH', 'M4VP', 'dash', 'mmp4'];
const ascii = (b: Uint8Array, at: number, s: string) => b.length >= at + s.length && [...s].every((c, i) => b[at + i] === c.charCodeAt(0));

/**
 * The inline type of a recognized raster image, an SVG drawing, a supported audio or video file or a PDF, from its bytes, else null
 * (served only as an attachment). The name is never consulted: an HTML file named .png or .svg is null. A PDF is served inline only under the
 * sandbox CSP, for Open in new tab; the console draws it with its own PDF.js, never the browser's plugin.
 */
export function sniffInline(b: Uint8Array): { mime: string; kind: 'image' | 'audio' | 'video' | 'pdf' } | null {
  const img = (mime: string) => ({ mime, kind: 'image' as const }), aud = (mime: string) => ({ mime, kind: 'audio' as const }), vid = (mime: string) => ({ mime, kind: 'video' as const });
  if (b.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((x, i) => b[i] === x)) return img('image/png');
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return img('image/jpeg');
  if (ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a')) return img('image/gif');
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP')) return img('image/webp');
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WAVE')) return aud('audio/wav');
  if (ascii(b, 0, 'fLaC')) return aud('audio/flac');
  // Ogg: audio only when the first page carries a Vorbis or Opus header (Theora and other video stay attachments).
  if (ascii(b, 0, 'OggS')) return ascii(b, 28, '\x01vorbis') || ascii(b, 28, 'OpusHead') ? aud('audio/ogg') : null;
  // MP4 family, by the major brand: the audio brands are audio, QuickTime's is a MOV, the MP4 video brands are MP4. Any
  // other brand (HEIF images, 3GP, Motion JPEG 2000) stays an attachment.
  if (ascii(b, 4, 'ftyp')) {
    if (ascii(b, 8, 'M4A ') || ascii(b, 8, 'M4B ')) return aud('audio/mp4');
    if (ascii(b, 8, 'qt  ')) return vid('video/quicktime');
    return MP4_VIDEO.some((br) => ascii(b, 8, br)) ? vid('video/mp4') : null;
  }
  // An older QuickTime movie starts with its movie atom, or a wide or data atom before it, without ftyp.
  if (b.length >= 8 && ['moov', 'wide', 'mdat'].some((a) => ascii(b, 4, a))) return vid('video/quicktime');
  // WebM: an EBML header whose DocType is "webm" (a Matroska file says "matroska" and stays an attachment).
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    for (let i = 4; i + 7 <= b.length; i++) if (b[i] === 0x42 && b[i + 1] === 0x82 && b[i + 2] === 0x84 && ascii(b, i + 3, 'webm')) return vid('video/webm');
    return null;
  }
  if (isSvg(b)) return img('image/svg+xml');
  if (ascii(b, 0, '%PDF-')) return { mime: 'application/pdf', kind: 'pdf' };
  if (ascii(b, 0, 'ID3') && b.length >= 10 && b[3]! < 0xff) return aud('audio/mpeg');
  // A bare MPEG audio frame: sync, Layer III, a bitrate and sample rate that are not reserved.
  if (b.length >= 4 && b[0] === 0xff && (b[1]! & 0xe0) === 0xe0 && (b[1]! & 0x18) !== 0x08 && (b[1]! & 0x06) === 0x02
    && (b[2]! & 0xf0) !== 0xf0 && (b[2]! & 0x0c) !== 0x0c) return aud('audio/mpeg');
  return null;
}

/**
 * An SVG document: UTF-8 text whose first element is <svg>, after an optional BOM, XML declaration, comments and a doctype
 * without an internal subset (entity definitions are refused, so no expansion bomb reaches a viewer). The console shows it
 * only through <img>, where a browser runs no script and loads nothing else; served directly it carries SVG_CSP.
 */
function isSvg(b: Uint8Array): boolean {
  let s = Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('utf8');
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  let i = 0;
  const skipWs = () => { while (i < s.length && /\s/.test(s[i]!)) i++; };
  for (;;) {
    skipWs();
    if (s.startsWith('<?xml', i)) { const e = s.indexOf('?>', i); if (e < 0) return false; i = e + 2; continue; }
    if (s.startsWith('<!--', i)) { const e = s.indexOf('-->', i + 4); if (e < 0) return false; i = e + 3; continue; }
    if (/^<!doctype/i.test(s.slice(i, i + 9))) { const e = s.indexOf('>', i); if (e < 0 || s.slice(i, e).includes('[')) return false; i = e + 1; continue; }
    break;
  }
  return /^<svg[\s>/]/.test(s.slice(i, i + 5));
}

/**
 * The one range a Range header asks for, against a file of `size` bytes (RFC 9110 §14). `none`: serve the whole file
 * (no header, a malformed one, or several ranges); `unsatisfiable`: 416. A satisfiable range is capped at `cap` bytes.
 */
export function parseRange(header: string | undefined, size: number, cap = MAX_RANGE_BYTES): { kind: 'none' } | { kind: 'unsatisfiable' } | { kind: 'range'; start: number; end: number } {
  if (!header) return { kind: 'none' };
  const m = /^\s*bytes\s*=\s*(\d{0,15})\s*-\s*(\d{0,15})\s*$/i.exec(header);
  if (!m || (m[1] === '' && m[2] === '')) return { kind: 'none' };
  let start: number, end: number;
  if (m[1] === '') {
    const n = Number(m[2]);
    if (n === 0 || size === 0) return { kind: 'unsatisfiable' };
    start = Math.max(0, size - n); end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Number(m[2]);
    if (m[2] !== '' && end < start) return { kind: 'none' };
    if (start >= size) return { kind: 'unsatisfiable' };
    end = Math.min(end, size - 1);
  }
  return { kind: 'range', start, end: Math.min(end, start + cap - 1) };
}

/** A Content-Disposition value with the file's name: an ASCII fallback and the UTF-8 form (RFC 6266). */
export function disposition(type: 'inline' | 'attachment', name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]|["\\%]/g, '_');
  return `${type}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`;
}
