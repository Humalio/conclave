/** For the console's drawing tests: a headless Chrome or Edge, where one is installed, draws a view's markup under
 *  public/style.css and reads it back. A test that uses it skips itself where there is none (it.skipIf(!BROWSER)). */
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const BROWSER = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => p && existsSync(p));

const attr = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

/** Draws the markup in light and dark at each width, every drawing in a frame of its own (a frame's width decides its media
 *  queries), and returns what `read` says about each one: the source of a function (document, window) => object that runs
 *  in the page. Light comes first, widths in the order given. */
export async function drawn<T>(markup: string, widths: number[], read: string): Promise<(T & { theme: string; width: number })[]> {
  const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8');
  const frames = ['light', 'dark'].flatMap((theme) => widths.map((width) => {
    const page = `<!doctype html><html data-theme="${theme}"><style>${css}</style><body><div style="padding:16px">${markup}</div>`;
    return `<iframe data-theme="${theme}" width="${width}" height="800" style="border:0;display:block" srcdoc="${attr(page)}"></iframe>`;
  })).join('');
  const script = `addEventListener('load', () => {
    const read = ${read};
    document.querySelector('pre').textContent = JSON.stringify([...document.querySelectorAll('iframe')].map((f) => ({ theme: f.dataset.theme, width: +f.width, ...read(f.contentDocument, f.contentWindow) })));
  });`;
  const dir = mkdtempSync(join(tmpdir(), 'cnv-drawn-'));
  let dom = '';
  try {
    const file = join(dir, 'page.html');
    writeFileSync(file, `<!doctype html><meta charset="utf-8"><pre></pre><script>${script}</script>${frames}`);
    dom = await new Promise<string>((ok, bad) => {
      execFile(BROWSER!, ['--headless=new', '--disable-gpu', '--no-sandbox', '--disable-extensions', '--no-first-run', '--no-default-browser-check', '--disable-component-update', '--disable-background-networking',
        '--allow-file-access-from-files', `--user-data-dir=${join(dir, 'profile')}`, '--virtual-time-budget=4000', '--dump-dom', pathToFileURL(file).href],
        { timeout: 60_000, maxBuffer: 30_000_000 }, (e, o) => (e ? bad(e) : ok(o)));
    });
  } finally {
    // A browser that timed out leaves processes behind on Windows: end every one that names this run's folder.
    if (process.platform === 'win32') {
      try { execFileSync('powershell.exe', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*${basename(dir)}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`]); } catch { /* none left */ }
    }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch { /* still held: it is in the temp folder */ }
  }
  const found = /<pre>(\[.*?\])<\/pre>/s.exec(dom)?.[1];
  if (!found) throw new Error('The page was drawn but could not be read: `read` threw or the load event did not come.');
  return JSON.parse(found.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
}
