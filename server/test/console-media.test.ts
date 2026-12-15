/**
 * Vault media in the console (docs/vault.md, "Media and attachments"; design guidelines §5 Media player): one player,
 * filled from the one byte path, in the operator's file view, the member's file page, folder rows and note embeds.
 * Static checks on the console source, like console-tell.test.ts; the route itself is covered by vault-media.test.ts.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8');
const block = (start: string, end: string) => {
  const i = js.indexOf(start);
  expect(i, start).toBeGreaterThanOrEqual(0);
  const j = js.indexOf(end, i + start.length);
  expect(j, end).toBeGreaterThan(i);
  return js.slice(i, j);
};

describe('vault media player', () => {
  it('reads originals only through /api/vault/media, after a HEAD that authorizes and names the revision', () => {
    expect(js.match(/\/api\/vault\/media/g)).toHaveLength(1);
    const fill = block('async function mediaFill(', '\nfunction mediaScan');
    expect(fill).toMatch(/fetch\(mediaUrl\(path\), \{ method: 'HEAD', credentials: 'same-origin' \}\)/);
    expect(fill).toContain("r.headers.get('etag')");
    expect(fill).toMatch(/mediaUrl\(path, rev \? \{ rev \} : \{\}\)/);
    // Inline only for what the hub served as an image, audio or video type; anything else is a Download.
    expect(fill).toContain("if (!['image', 'audio', 'video'].includes(kind)) return mediaFail(el, MEDIA_DL_ONLY, path, rev);");
    expect(js).toContain("const MEDIA_DL_ONLY = 'This type of file opens only as a download.';");
    expect(fill).not.toMatch(/<iframe|<object|<embed/);
    // A refused later range stops the player with a reason.
    expect(fill).toContain("p.addEventListener('error', () => (kind === 'image' ? mediaFail(el, 'This image could not be shown.')");
  });

  it('explains an unavailable player, and offers Download only where an attachment is allowed', () => {
    expect(js).toContain("403: 'Playing or downloading the original needs export permission on this folder.'");
    const fill = block('async function mediaFill(', '\nfunction mediaScan');
    // A refusal (403, 404, 409, 413) is a reason without a Download button.
    expect(fill).toMatch(/if \(!r \|\| !r\.ok\) \{[^\n]*return mediaFail\(el, r \? MEDIA_WHY\[r\.status\] \|\| '[^']+' : '[^']+'\); \}/);
    expect(block('function mediaFail(', '\n}')).toContain('el.dataset.vmFallback');
    expect(js).toMatch(/download\(mediaUrl\(dl\.dataset\.vmDl, \{ as: 'attachment'/);
  });

  it('is the same player in file views, folder rows and note embeds', () => {
    // Operator file view and member file page: no text preview means the player (or Download).
    expect(js).toContain(": preview ? mediaH(state.path) : none('file', 'No preview')");
    expect(block('async file(path) {', '\n  },')).toContain(': mediaH(f.path);');
    // Folder rows: the operator's and the member's, wrapped with the separate Play button.
    expect(block("VIEWS.vault = async", "const fo = rows.filter")).toContain('return media ? mediaRow(html, item.path) : html;');
    expect(block('async vault(path) {', '\n  },')).toContain('return media ? mediaRow(html, f.path) : html;');
    // Note embeds that md.js resolved to a visible file.
    const scan = block('function mediaScan(', '\n}');
    expect(scan).toContain("$$('[data-vault-embed]:not([data-vmedia])')");
    expect(scan).toContain('e.dataset.vmFallback = e.innerHTML');
  });

  it('keeps Play a separate, labelled control and the folder filter whole', () => {
    const r = block('const mediaRow = ', '\n');
    expect(r).toMatch(/^const mediaRow = \(rowHtml, path\) => `<div class="vm-item">\$\{rowHtml\}<button type="button" class="vm-play"/);
    expect(r).toContain('aria-expanded="false"');
    expect(r).toContain("aria-label=\"${esc('Play ' + path.split('/').pop())}\"");
    expect(js).toContain("$$('.vault-item').map((r) => r.closest('.vm-item') || r)");
    expect(css).toMatch(/\.vm-play::before\{content:'';position:absolute;inset:-6px\}/);
    expect(css).toMatch(/\.vm-item>\.lrow\{border-top:1px solid var\(--line\)\}/);
  });
  it('plays a video with the browser controls, Download under it, and a codec it lacks as a download', () => {
    const fill = block('async function mediaFill(', '\nfunction mediaScan');
    expect(fill).toContain('<video class="vmedia-video" controls preload="metadata" playsinline src="${src}" aria-label="${esc(name)}"></video>${mediaDl(path, rev)}');
    expect(fill).toContain("if (kind === 'video' && !document.createElement('video').canPlayType(type)) return mediaFail(el, MEDIA_DL_ONLY, path, rev);");
    expect(fill).toContain("kind === 'video' && [3, 4].includes(p.error?.code) ? mediaFail(el, MEDIA_DL_ONLY, path, rev)");
    expect(fill).toContain("mediaFail(el, 'This clip stopped: the file changed or your access did.')");
    // Rows and note embeds pick a video up by its name, as they do audio.
    expect(js).toContain('video: /\\.(mp4|m4v|webm|mov)$/i');
    expect(css).toContain('.vmedia-video{display:block;width:100%;max-height:70vh;');
  });

  it('shows an SVG only as an <img>, never its markup, with Download under it', () => {
    const fill = block('async function mediaFill(', '\nfunction mediaScan');
    expect(fill).toContain('<img class="vmedia-img${type === \'image/svg+xml\' ? \' vmedia-svg\' : \'\'}" src="${src}" alt="${esc(name)}">${type === \'image/svg+xml\' ? mediaDl(path, rev) : \'\'}');
    // The file's bytes are never read into the page: no text fetch, no innerHTML of what the hub sent.
    expect(fill).not.toMatch(/\.text\(\)|<object|<embed|<iframe|<svg/);
    // Rows and note embeds pick an SVG up by its name, as any image.
    expect(js).toContain('image: /\\.(png|jpe?g|gif|webp|svg)$/i');
    expect(css).toContain('.vmedia-svg{background:#fff;');
    // The file view and the member's file page show the picture first, the text folded under Source.
    expect(js).toContain('preview?.preview && /\\.svg$/i.test(state.path) ? mediaH(state.path) + `<details class="vault-svg-src"><summary>Source</summary>${src}</details>`');
    expect(js).toContain(': pv && /\\.svg$/i.test(f.path) ? mediaH(f.path) + ');
  });

  it('draws a PDF with the hub\'s own PDF.js, with eval, XFA and forms off, and falls back to Open and Download', () => {
    const view = block('async function pdfView(', '\n}\n');
    // The library and every file it needs come from the hub, never a CDN; the browser's plugin is never embedded.
    expect(js).toContain("import('/vendor/pdfjs/pdf.min.mjs')");
    expect(js).toContain("GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs'");
    expect(js).not.toMatch(/https?:\/\/[^'"\s]*pdf/i);
    expect(view).not.toMatch(/<iframe|<embed|<object/);
    const opts = /const PDF_OPTS = \{([^}]*)\}/.exec(js)?.[1] ?? '';
    expect(opts).toMatch(/isEvalSupported: false/);
    expect(opts).toMatch(/enableXfa: false/);
    expect(opts).not.toMatch(/https?:/);
    // Annotations are drawn as pictures; form fields (ENABLE_FORMS) never become inputs.
    expect(view).toContain('annotationMode: lib.AnnotationMode.ENABLE }');
    expect(js).not.toContain('ENABLE_FORMS');
    expect(js).not.toContain('enableScripting: true');
    // Header, toolbar and body from the approved mockup.
    expect(js).toContain("rel=\"noopener\">${ic('link')}Open in new tab</a>");
    for (const want of ['PDF · ${n} page', 'pdfOpenA(src)', 'mediaDl(path, rev)', 'aria-label="Previous page"', 'of ${n}', 'aria-label="Zoom out"', 'Fit width', 'aria-label="Search in the PDF"', 'Full screen', 'pdfv-thumbs', 'pdfv-pages'])
      expect(view, want).toContain(want);
    // Over the size limit, damaged or locked: the line with Open in new tab and Download.
    expect(js).toContain('const PDF_MAX = 50 * 1024 * 1024;');
    expect(view).toContain('if (size > PDF_MAX) return pdfFail(');
    expect(view).toContain("e?.name === 'PasswordException'");
    expect(view).toContain("e?.name === 'InvalidPDFException'");
    // The file views send a .pdf to the viewer, whatever its bytes look like; the hub decides from them.
    expect(js).toContain("if (type === 'application/pdf') return pdfView(el, path, rev,");
    expect(js).toContain('${preview && /\\.pdf$/i.test(state.path) ? mediaH(state.path) :');
    expect(js).toContain('const content = /\\.pdf$/i.test(f.path) ? mediaH(f.path) :');
    // A viewer that leaves the page frees its document; thumbnails are hidden on a phone.
    expect(js).toMatch(/function pdfSweep\(\) \{\n {2}for \(const v of pdfLive\) if \(!v\.el\.isConnected\)/);
    expect(css).toMatch(/@media \(max-width:767\.98px\)\{\n {2}\.pdfv-thumbs,\.pdfv-name\{display:none\}/);
  });
});
