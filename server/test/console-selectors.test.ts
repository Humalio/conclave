// The console's `$` returns one element (or null) and `$$` a list. Looping over `$(...)` throws, and every handler wired
// after it on that screen is lost (the New task panel and the PC setup row both broke this way).
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const dir = join(import.meta.dirname, '..', 'public');

/** Each `$( … )` call (not `$$`, not a property) followed by a list method, with its file and line. */
function singleLookupsUsedAsLists(source: string): string[] {
  const found: string[] = [];
  for (let i = 0; i < source.length; i++) {
    if (source[i] !== '$' || source[i + 1] !== '(' || /[$\w.]/.test(source[i - 1] ?? ' ')) continue;
    let depth = 0, end = i + 1;
    for (; end < source.length; end++) { if (source[end] === '(') depth++; else if (source[end] === ')' && --depth === 0) break; }
    if (/^\s*\??\.\s*(forEach|map|filter|some|every|find)\s*\(/.test(source.slice(end + 1, end + 30))) {
      found.push(`line ${source.slice(0, i).split('\n').length}: ${source.slice(i, end + 1)}`);
    }
  }
  return found;
}

describe('console selector helpers', () => {
  it('finds a single-element lookup used as a list', () => {
    expect(singleLookupsUsedAsLists("$('#nT button').forEach((x) => x);\n$$('#nT button').forEach((x) => x);\n$x('a').map(f);"))
      .toEqual(["line 1: $('#nT button')"]);
  });

  it('never loops over a single-element lookup in any console script', () => {
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.js'))) {
      expect(singleLookupsUsedAsLists(readFileSync(join(dir, file), 'utf8')), file).toEqual([]);
    }
  });

  it('wires the New task panel buttons through the list helper', () => {
    expect(readFileSync(join(dir, 'app.js'), 'utf8')).toContain("$$('#nT button').forEach(");
  });
});
