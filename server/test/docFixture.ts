/** Small Word (.docx) and RTF samples for the Vault's document preview tests: a zip writer over node:zlib and the XML parts Word writes. */
import { crc32, deflateRawSync } from 'node:zlib';

/** A zip of the given entries (deflated), with optional overrides of the declared unpacked size for zip-bomb tests. */
export function zip(entries: Record<string, string | Buffer>, opts: { declare?: Record<string, number>; flags?: number } = {}): Buffer {
  const locals: Buffer[] = [], dir: Buffer[] = [];
  let off = 0;
  for (const [name, body] of Object.entries(entries)) {
    const raw = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'), data = deflateRawSync(raw), n = Buffer.from(name, 'utf8');
    const usize = opts.declare?.[name] ?? raw.length, crc = crc32(raw), flags = opts.flags ?? 0;
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(flags, 6); h.writeUInt16LE(8, 8);
    h.writeUInt32LE(crc, 14); h.writeUInt32LE(data.length, 18); h.writeUInt32LE(usize, 22); h.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(flags, 8); c.writeUInt16LE(8, 10);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(usize, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42);
    locals.push(h, n, data); dir.push(c, n);
    off += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(dir), e = Buffer.alloc(22), count = Object.keys(entries).length;
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(count, 8); e.writeUInt16LE(count, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, e]);
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const xmlEsc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** A run: text with optional b/i/u. */
export const r = (text: string, m: { b?: boolean; i?: boolean; u?: boolean } = {}) =>
  `<w:r>${m.b || m.i || m.u ? `<w:rPr>${m.b ? '<w:b/>' : ''}${m.i ? '<w:i/>' : ''}${m.u ? '<w:u w:val="single"/>' : ''}<w:rFonts w:ascii="Comic Sans MS"/><w:color w:val="FF0000"/></w:rPr>` : ''}<w:t xml:space="preserve">${xmlEsc(text)}</w:t></w:r>`;
export const p = (runs: string, o: { style?: string; num?: [number, number] } = {}) =>
  `<w:p>${o.style || o.num ? `<w:pPr>${o.style ? `<w:pStyle w:val="${o.style}"/>` : ''}${o.num ? `<w:numPr><w:ilvl w:val="${o.num[1]}"/><w:numId w:val="${o.num[0]}"/></w:numPr>` : ''}</w:pPr>` : ''}${runs}</w:p>`;
export const tbl = (rows: string[][]) => `<w:tbl><w:tblPr/>${rows.map((row) => `<w:tr>${row.map((c) => `<w:tc><w:tcPr/>${p(r(c))}</w:tc>`).join('')}</w:tr>`).join('')}</w:tbl>`;

/** A .docx with the given body XML, heading styles and a bulleted (numId 1) and a numbered (numId 2) list. */
export function docx(body: string, extra: Record<string, string | Buffer> = {}): Buffer {
  return zip({
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W}><w:body>${body}<w:sectPr/></w:body></w:document>`,
    'word/styles.xml': `<?xml version="1.0"?><w:styles ${W}><w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/></w:style>`
      + `<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style></w:styles>`,
    'word/numbering.xml': `<?xml version="1.0"?><w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum>`
      + `<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum>`
      + `<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num></w:numbering>`,
    ...extra,
  });
}

const U = '\\u'; // kept apart: some TypeScript transforms turn a \u escape inside String.raw into the character
/** An RTF letter in the shape Word and WordPad write: font and colour tables, a heading, marks, escapes, a list and a table. */
export const SAMPLE_RTF = String.raw`{\rtf1\ansi\ansicpg1252\deff0\nouicompat{\fonttbl{\f0\fnil\fcharset0 Calibri;}{\f1\fnil Consolas;}}
{\colortbl ;\red255\green0\blue0;}
{\*\generator Riched20 10.0.22621}\viewkind4\uc1
\pard\sa200\sl276\slmult1\outlinelevel0\b\f0\fs32 Weekly update\b0\fs22\par
\pard\sa200 Hello team,\line this is a \i sample\i0  message with \ul underlined\ulnone , \b bold\b0  and \cf1 coloured\cf0  text.\par
Escapes: \{braces\}, a back\\slash, caf\'e9, ${U}8364?20 and ${U}-10179?${U}-8576?, a dash \endash  and \ldblquote quotes\rdblquote .\par
{\listtext\f0 1.\tab}\pard\ls1\ilvl0 First point\par
{\listtext\f0 2.\tab}\pard\ls1\ilvl0 Second point\par
\pard {\pict\wmetafile8 0102030405}{\field{\*\fldinst HYPERLINK "https://example.com"}{\fldrslt example link}}\par
\trowd\cellx3000\cellx6000\pard\intbl Item\cell Owner\cell\row
\trowd\cellx3000\cellx6000\pard\intbl Draft\cell Ada Example\cell\row
\pard <script>alert(1)</script> stays text.\par
}`;
