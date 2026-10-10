// Sections 04 and 05 of the landing page, used by gen-room.js: moving an agent to another PC (travellers changing town,
// with or without luggage) and a team that grows (a birth). They are drawn with the page's isometric helper, which
// gen-room.js passes in.
const DT = require('./detail.js');
const { INK, TERRA, CREAM, SHAD, f, ell, circ, path: P, poly, line } = DT;

module.exports = function stories(S) {
const WOOD = ['#d5a560', '#c58d4a', '#a8743c'], GLASS = '#a9d2de', DOOR = '#8a5a2e';

/** A square chip with a dotted leader to what it names. `fs` is larger in the labels a phone shows. */
function chip(cx, y, text, fsz, to) {
  const w = Math.round(text.length * fsz * 0.61 + fsz * 1.4), h = Math.round(fsz * 2), x = Math.round(cx - w / 2);
  let o = '';
  if (to) o += `<line x1="${f(cx)}" y1="${f(to[1] > y ? y + h : y)}" x2="${f(to[0])}" y2="${f(to[1])}" stroke="${INK}" stroke-width="1.4" stroke-dasharray="1 4"/>` + circ(to[0], to[1], 3, TERRA, 1);
  return o + `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="2" fill="${CREAM}" stroke="#8b6a4c" stroke-width="1"/><text x="${f(cx)}" y="${f(y + h / 2 + fsz * 0.36)}" text-anchor="middle" font-family="Geist Mono" font-size="${fsz}" font-weight="500" fill="${INK}">${text}</text>`;
}
/** Matrix that lays flat shapes on a wall facing the viewer's left (constant y): u runs along the wall, v up. */
const wall = (s, y, flip) => { const o = s.p(0, y, 0), k = s.k; return `matrix(${f(.866 * k)} ${f(.5 * k)} 0 ${flip ? f(-k) : f(k)} ${f(o[0])} ${f(o[1])})`; };

// ---------------------------------------------------------------- the buildings of the two towns
function house(s, x, y, w, d, h, wallCol, roofCol) {
  s.box(x, y, 0, w, d, h, wallCol, 1.2);
  const m = y + d / 2, r = d * .42;
  s.poly([s.p(x, y, h), s.p(x + w, y, h), s.p(x + w, m, h + r), s.p(x, m, h + r)], roofCol[1], 1.2);
  s.poly([s.p(x + w, y, h), s.p(x + w, y + d, h), s.p(x + w, m, h + r)], wallCol[2], 1.2);
  s.poly([s.p(x, y + d, h), s.p(x + w, y + d, h), s.p(x + w, m, h + r), s.p(x, m, h + r)], roofCol[0], 1.2);
  s.qY(x + w * .38, y + d, 0, w * .24, h * .6, DOOR, 1);
  s.qY(x + w * .1, y + d, h * .42, w * .18, h * .3, GLASS, .9);
  s.qY(x + w * .72, y + d, h * .42, w * .18, h * .3, GLASS, .9);
}
/** A house whose gable end looks along the road. */
function gable(s, x, y, w, d, h, wallCol, roofCol) {
  house(s, x, y, w, d, h, wallCol, roofCol);
  [.18, .62].forEach((u) => s.qX(x + w, y + d * u, h * .3, d * .2, h * .34, GLASS, .9));
}
/** A tall square tower with a pointed roof and a clock. */
function tower(s, x, y, w, h, rise, wallCol, roofCol) {
  s.box(x, y, 0, w, w, h, wallCol, 1.2);
  s.box(x - 1.5, y - 1.5, h, w + 3, w + 3, 2.5, roofCol, 1.1);
  const z = h + 2.5, a = s.p(x + w / 2, y + w / 2, z + rise);
  s.poly([s.p(x - 1.5, y + w + 1.5, z), s.p(x + w + 1.5, y + w + 1.5, z), a], roofCol[1], 1.2);
  s.poly([s.p(x + w + 1.5, y - 1.5, z), s.p(x + w + 1.5, y + w + 1.5, z), a], roofCol[2], 1.2);
  s.qY(x + w * .32, y + w, 0, w * .36, 12, DOOR, 1);
  s.qX(x + w, y + w * .36, h * .4, w * .28, 8, GLASS, .9);
  const m = x + w / 2, cz = h - 9;
  s.add(`<g transform="${wall(s, y + w, true)}"><circle cx="${f(m)}" cy="${f(cz)}" r="5.6" fill="${CREAM}" stroke="${INK}" stroke-width="1.2" vector-effect="non-scaling-stroke"/><path d="M${f(m)} ${f(cz + 4)}V${f(cz)}H${f(m + 3)}" fill="none" stroke="${INK}" stroke-width="1.2" vector-effect="non-scaling-stroke"/></g>`);
}
/** A flat-roofed block of flats with rows of windows. */
function block(s, x, y, w, d, h, wallCol, trim) {
  s.box(x, y, 0, w, d, h, wallCol, 1.2);
  s.box(x - 1.5, y - 1.5, h, w + 3, d + 3, 3, trim, 1.1);
  s.box(x + w * .2, y + d * .2, h + 3, w * .3, d * .34, 5, trim, 1);
  for (let z = h - 10; z >= 11; z -= 11) {
    [.14, .58].forEach((u) => s.qY(x + w * u, y + d, z, w * .28, 6.5, GLASS, .9));
    [.18, .6].forEach((u) => s.qX(x + w, y + d * u, z, d * .24, 6.5, GLASS, .9));
  }
  s.qY(x + w * .4, y + d, 0, w * .2, 8, DOOR, 1);
}
/** A low shop with a wide window and a striped awning. */
function shop(s, x, y, w, d, h, wallCol, trim, stripe) {
  s.box(x, y, 0, w, d, h, wallCol, 1.2);
  s.box(x - 1.5, y - 1.5, h, w + 3, d + 3, 3, trim, 1.1);
  const front = y + d, n = 6, sw = w / n;
  s.qY(x + w * .08, front, 0, w * .2, h * .56, DOOR, 1);
  s.qY(x + w * .38, front, h * .14, w * .54, h * .42, GLASS, .9);
  for (let i = 0; i < n; i++) s.poly([s.p(x + i * sw, front, h - 2), s.p(x + (i + 1) * sw, front, h - 2), s.p(x + (i + 1) * sw, front + 6, h - 8), s.p(x + i * sw, front + 6, h - 8)], i % 2 ? CREAM : stripe, 1);
}
/** A round house: a cylinder under a cone or a dome. */
function round(s, cx, cy, r, h, rise, wallCol, roofCol, dome) {
  s.cyl(cx, cy, 0, r, h, wallCol, 1.2);
  const k = s.k, q = s.p(cx, cy, h), over = dome ? 0 : 2, rx = (r + over) * 1.2247 * k, ry = (r + over) * .7071 * k, up = rise * k;
  const brim = `M${f(q[0] - rx)} ${f(q[1])}A${f(rx)} ${f(ry)} 0 0 0 ${f(q[0] + rx)} ${f(q[1])}`;
  s.add(dome
    ? P(`${brim}C${f(q[0] + rx)} ${f(q[1] - up * 1.33)} ${f(q[0] - rx)} ${f(q[1] - up * 1.33)} ${f(q[0] - rx)} ${f(q[1])}Z`, roofCol[0], 1.2) + circ(q[0], q[1] - up - 3, 2.6, roofCol[1], 1.1)
    : P(`${brim}L${f(q[0])} ${f(q[1] - up)}Z`, roofCol[0], 1.2));
  // a door and a round window on the side that faces the reader
  const g = s.p(cx + r * .707, cy + r * .707, 0), dw = r * .55 * k;
  s.add(P(`M${f(g[0] - dw / 2)} ${f(g[1])}V${f(g[1] - 8 * k)}A${f(dw / 2)} ${f(dw / 2)} 0 0 1 ${f(g[0] + dw / 2)} ${f(g[1] - 8 * k)}V${f(g[1])}Z`, DOOR, 1) + circ(g[0], g[1] - (h - 6) * k, 2.4 * k, GLASS, 1));
}
function tree(s, x, y, sc = 1) {
  const q = s.p(x, y, 0);
  s.add(`<g transform="translate(${f(q[0])} ${f(q[1])}) scale(${sc})">${ell(1, 1, 11, 4, SHAD, 1, .2, 'none')}<rect x="-2" y="-14" width="4" height="15" fill="${DOOR}" stroke="${INK}" stroke-width="1"/>${ell(0, -26, 11, 15, '#86a468', 1.2)}${ell(-3, -22, 6, 8, '#5d7f45', 1, null, 'none')}</g>`);
}
function suitcase(s, x, y, z, w, d, h, col) {
  const hx = x + w / 2, a = s.p(hx - 3.5, y + d / 2, z + h), b = s.p(hx + 3.5, y + d / 2, z + h);
  s.add(P(`M${f(a[0])} ${f(a[1])}C${f(a[0])} ${f(a[1] - 9)} ${f(b[0])} ${f(b[1] - 9)} ${f(b[0])} ${f(b[1])}`, 'none', 2.2));
  s.box(x, y, z, w, d, h, col, 1.2);
  [.22, .72].forEach((t) => s.qY(x + w * t, y + d, z, w * .08, h, CREAM, .6));
}
const CASES = [['#e5805c', '#c4503a', '#a8452f'], ['#a9c78a', '#86a96a', '#5a7d4b'], ['#8fb4d0', '#5b9ec9', '#4a86b0']];

// ---------------------------------------------------------------- 04: two travellers changing town
/** One drawing with two sets of labels: the larger ones show where the drawing is small (a phone). */
function move(luggage) {
  const s = new S(176, 52, 1.4), id = luggage ? 'mv-with' : 'mv-without';
  const W = 300, D = 128;
  s.box(0, 0, -9, W, D, 9, ['#c8cba3', '#a87238', '#8c5c2c'], 1.5);
  s.qZ(3, 3, 122, D - 6, 0, '#e3d6b0', 1);                                   // the old town's ground
  s.qZ(W - 96, 3, 93, D - 6, 0, '#e3d6b0', 1);                             // the new town's ground
  const RY = 57, RW = 30;
  s.qZ(36, RY, W - 80, RW, 0, '#e8cf98', 1.1);                             // the road, from town to town only
  for (let x = 44; x < W - 54; x += 18) s.line(s.p(x, RY + 15, 0), s.p(x + 9, RY + 15, 0), '#fff8e4', 2, 1);
  // countryside between the towns
  tree(s, 122, 14, .8);
  tree(s, 146, 24, .65);
  tree(s, 180, 12, .75);
  // the old town, back to front
  block(s, 6, 7, 22, 22, 32, ['#f7d5b8', '#eec09a', '#d8a57e'], ['#d9944f', '#c58d4a', '#a8743c']);
  tower(s, 39, 6, 17, 44, 24, ['#fbefd0', '#f8e5b4', '#d9bd86'], ['#9a7050', '#7b5a40', '#5a3d28']);
  house(s, 66, 7, 24, 21, 20, ['#fbefd0', '#f8e5b4', '#e0c894'], ['#d9944f', '#a8743c']);
  gable(s, 10, 57, 26, 30, 21, ['#d9e4bf', '#c3d3a1', '#a3b682'], ['#e5805c', '#c4503a']);
  round(s, 20, 108, 11, 26, 19, ['#fbf2da', '#e9d5a6'], ['#8fb4d0', '#5b8fae']);
  shop(s, 34, 96, 28, 19, 20, ['#fbefd0', '#f8e5b4', '#e0c894'], ['#9a7050', '#7b5a40', '#5a3d28'], '#c4503a');
  // the new town, back to front
  block(s, 213, 7, 23, 22, 40, ['#d5e8ee', '#bcd9e6', '#8fbdd6'], ['#8fb4d0', '#5b8fae', '#4a7a96']);
  const flag = s.p(220, 24, 46);
  s.add(line(flag, [flag[0], flag[1] - 34], INK, 1.8) + poly([[flag[0], flag[1] - 34], [flag[0] + 22, flag[1] - 28], [flag[0], flag[1] - 22]], '#e0a93a', 1.2));
  round(s, 251, 19, 12, 22, 14, ['#fbefd0', '#f1dcae'], ['#86a96a', '#5a7d4b'], true);
  tower(s, 276, 11, 16, 38, 22, ['#fbf2da', '#fbefd0', '#e6cf9c'], ['#e5805c', '#c4503a', '#a8452f']);
  // the bus
  const bx = 118, by = RY + 2, bw = 82, bd = 25, bz = 7, bh = 37;
  DT.shade(s, [s.p(bx - 2, by, 0), s.p(bx + bw + 6, by, 0), s.p(bx + bw + 8, by + bd + 8, 0), s.p(bx + 2, by + bd + 8, 0)], .16);
  const body = luggage ? ['#f2c668', '#e0a93a', '#b4822c'] : ['#bcd9e6', '#8fbdd6', '#5b8fae'];
  s.box(bx, by, bz, bw, bd, bh, body, 1.5);
  s.qY(bx, by + bd, bz + 7, bw, 3, CREAM, .8);
  const winZ = bz + 12, winH = 22;
  const win = (x, w, who, n) => {
    const pts = [s.p(x, by + bd, winZ), s.p(x + w, by + bd, winZ), s.p(x + w, by + bd, winZ + winH), s.p(x, by + bd, winZ + winH)];
    s.poly(pts, '#d9eef2', 1.2);
    if (!who) return;
    const c = s.p(x + w / 2, by + bd, winZ), sc = s.k * .72, clip = `${id}-w${n}`;
    s.add(`<clipPath id="${clip}"><polygon points="${pts.map((q) => f(q[0]) + ',' + f(q[1])).join(' ')}"/></clipPath><g clip-path="url(#${clip})"><g transform="translate(${f(c[0])} ${f(c[1] + 15 * sc)}) scale(${f(sc)})">${DT.front[who]()}</g></g>`);
    s.poly(pts, 'none', 1.2);
  };
  win(bx + 5, 16, null, 0);
  win(bx + 27, 31, luggage ? 'tanuki' : 'fox', 1);
  win(bx + 63, 14, null, 2);
  s.qX(bx + bw, by + 3, bz + 12, bd - 6, 22, '#d9eef2', 1.2);
  s.qX(bx + bw, by + 3, bz + 4, 5, 4, '#fff1b4', .8);
  [bx + 15, bx + bw - 15].forEach((x) => s.add(`<g transform="${wall(s, by + bd + .5, true)}"><circle cx="${x}" cy="${bz}" r="8" fill="#46535a" stroke="${INK}" stroke-width="1.4" vector-effect="non-scaling-stroke"/><circle cx="${x}" cy="${bz}" r="3" fill="${CREAM}" stroke="${INK}" stroke-width="1" vector-effect="non-scaling-stroke"/></g>`));
  const top = bz + bh;
  if (luggage) {
    s.box(bx + 4, by + 2, top, bw - 8, bd - 4, 1.6, WOOD, 1);
    suitcase(s, bx + 7, by + 6, top + 1.6, 19, 12, 17, CASES[0]);
    suitcase(s, bx + 30, by + 6, top + 1.6, 17, 12, 12, CASES[1]);
    suitcase(s, bx + 53, by + 6, top + 1.6, 19, 12, 21, CASES[2]);
  } else {                                                                 // the luggage stays in the old town
    suitcase(s, 71, 103, 0, 18, 11, 17, CASES[0]);
    suitcase(s, 92, 104, 0, 15, 10, 12, CASES[1]);
    suitcase(s, 110, 105, 0, 14, 9, 15, CASES[2]);
  }
  // the rest of the new town, in front of the bus
  gable(s, 250, 56, 28, 30, 25, ['#f7d5b8', '#eec09a', '#d8a57e'], ['#5f9a6a', '#47794f']);
  shop(s, 221, 101, 28, 19, 19, ['#d9e4bf', '#c3d3a1', '#a3b682'], ['#e5b64f', '#e0a93a', '#b4822c'], '#5f9a6a');
  house(s, 266, 101, 22, 18, 15, ['#fbefd0', '#f8e5b4', '#e0c894'], ['#c98350', '#a8743c']);
  tree(s, 160, 114, .85);
  const labels = (ph) => {
    const fsz = ph ? 19 : 13, oldAt = s.p(47.5, 14.5, 70), newAt = s.p(284, 19, 63);
    let o = chip(oldAt[0] - (ph ? 136 : 118), oldAt[1] - 12, 'old home', fsz, oldAt)
      + chip(newAt[0] + (ph ? 0 : -8), newAt[1] - 44, 'new home', fsz, newAt);
    if (luggage) {
      const a = s.p(bx + 16, by + 12, top + 20), b = s.p(bx + 39, by + 12, top + 15), c = s.p(bx + 62, by + 12, top + 24);
      o += chip(a[0] + (ph ? 34 : 36), a[1] - (ph ? 104 : 80), 'memory', fsz, a) + chip(b[0] + (ph ? 98 : 80), b[1] - (ph ? 86 : 74), 'notes', fsz, b) + chip(c[0] + (ph ? 106 : 90), c[1] - (ph ? 51 : 44), 'work', fsz, c);
    } else o += chip(ph ? 96 : 92, 318, 'stays behind', fsz, s.p(79, 114, 7));
    return `<g class="${ph ? 'near' : 'far'}">${o}</g>`;
  };
  const label = luggage ? 'A traveller rides the road from the old home to the new home with suitcases on the roof'
    : 'A traveller rides the road from the old home to the new home with no luggage; the suitcases stay at the old home';
  return `<svg viewBox="0 -19 560 388" stroke-linejoin="round" stroke-linecap="round" role="img" aria-label="${label}">${s.o.join('')}${labels(false)}${labels(true)}</svg>`;
}

// ---------------------------------------------------------------- 05: a birth
const tanuki = (x, y, sc) => `<g transform="translate(${x} ${y}) scale(${sc})">${ell(0, 1, 15, 5, SHAD, 1, .2, 'none')}${DT.front.tanuki()}</g>`;
function expecting(x, y, sc) {
  const dk = '#4a3a2f';
  const belly = ell(0, -10, 15, 13, '#f6e6c0', 1.6) +
    // the little one, curled up inside
    `<g transform="translate(1 -9)"><circle r="7.4" fill="#e5c590" stroke="${TERRA}" stroke-width=".9" stroke-dasharray="1.4 2"/>${circ(-3.4, -3.6, 1.5, dk, .8)}${circ(3.4, -3.6, 1.5, dk, .8)}${circ(0, .2, 4, '#a68a5a', .9)}${P('M-2.4 -.2q1 1.1 2 0M.6 -.2q1 1.1 2 0', 'none', .8)}${ell(0, 2, .8, .6, INK, 1, null, 'none')}</g>` +
    ell(-8, 1, 3.6, 2.3, dk, 1.4) + ell(8, 1, 3.6, 2.3, dk, 1.4) + P('M-11 -20Q-18 -12 -11 -7', 'none', 4.4) + P('M-11 -20Q-18 -12 -11 -7', 'none', 2.6, '#a68a5a') + P('M11 -20Q18 -12 11 -7', 'none', 4.4) + P('M11 -20Q18 -12 11 -7', 'none', 2.6, '#a68a5a');
  return `<g transform="translate(${x} ${y}) scale(${sc})">${ell(0, 2, 19, 6, SHAD, 1, .2, 'none')}${DT.front.tanuki()}${belly}</g>`;
}
const heart = (x, y, sc) => `<path transform="translate(${f(x)} ${f(y)}) scale(${sc})" d="M0 5C-8 -1 -7 -8 -3 -8C-1 -8 0 -6 0 -5C0 -6 1 -8 3 -8C7 -8 8 -1 0 5Z" fill="${TERRA}" stroke="${INK}" stroke-width="${f(1.1 / sc)}"/>`;
const ground = (rx, ry, col = '#c8cba3') => ell(0, 9, rx, ry, '#8c5c2c', 1.4) + ell(0, 0, rx, ry, col, 1.4) + ell(0, 0, rx * .82, ry * .8, 'none', 1, null, '#fff1c8');

/** Each moment is drawn around its own ground point (0,0), so the wide and the tall drawing place the three as they like. */
function arrive(ph) {
  const s = new S(0, 0, 1);
  s.add(ground(112, 40));
  s.add(expecting(-6, 6, 2.1));
  s.box(40, -22, 0, 18, 12, 14, CASES[0], 1.2);
  s.add(heart(-66, -78, 1.1) + heart(-82, -58, .7));
  s.add(chip(0, ph ? -158 : -150, 'a little one on the way', ph ? 15.5 : 13));
  return s.o.join('');
}
function hospital(ph) {
  const s = new S(0, -44, 1.5);
  s.add(ground(150, 56, '#e8cf98'));
  const w = 74, d = 48, h = 58, x = -w / 2 - 8, y = -d / 2 - 8, WALLS = ['#fbf2da', '#fbefd0', '#e6cf9c'];
  s.box(x, y, 0, w, d, h, WALLS, 1.4);
  s.box(x - 3, y - 3, h, w + 6, d + 6, 5, CASES[0], 1.3);
  s.box(x + 22, y + 10, h + 5, 30, 26, 14, WALLS, 1.2);
  s.box(x + 20, y + 8, h + 19, 34, 30, 3, CASES[0], 1.1);
  const front = y + d;
  s.qY(x + 28, front, 0, 20, 27, DOOR, 1.2);
  s.line(s.p(x + 38, front, 0), s.p(x + 38, front, 27), INK, 1.2);
  s.qY(x + 24, front, 28, 28, 3.4, '#5f9a6a', 1);
  [[6, 8], [56, 8], [6, 33], [56, 33]].forEach(([u, z]) => { s.qY(x + u, front, z, 13, 14, GLASS, 1); s.line(s.p(x + u + 6.5, front, z), s.p(x + u + 6.5, front, z + 14), INK, .9); });
  s.qY(x + 21, front, 35, 33, 15, CREAM, 1.1);
  s.add(`<text transform="${wall(s, front, false)}" x="${x + 37.5}" y="-39.6" text-anchor="middle" font-family="Geist Mono" font-size="8" font-weight="700" fill="${INK}">Add PC</text>`);
  [8, 26].forEach((v) => s.qX(x + w, y + v, 18, 12, 18, GLASS, 1));
  const hp = s.p(x + 37, y + 36, h + 12);
  s.add(heart(hp[0], hp[1], 1.35));
  // the one prompt, on a card by the door
  const c = s.p(x + 70, front + 20, 0);
  s.add(`<g transform="translate(${f(c[0])} ${f(c[1])})">${ell(2, 1, 22, 6, SHAD, 1, .2, 'none')}<g transform="rotate(5)"><rect x="-19" y="-48" width="38" height="46" rx="2" fill="${CREAM}" stroke="${INK}" stroke-width="1.4"/>${P('M-13 -39l5 4l-5 4', 'none', 2.4, TERRA)}${[-27, -20, -13].map((v, i) => line([-12, v], [i === 2 ? 3 : 12, v], INK, 1.3, .55)).join('')}${line([-3, -32], [11, -32], INK, 1.3, .55)}</g></g>`);
  tree(s, x - 18, front - 4, 1.2);
  s.add(chip(ph ? 98 : 150, ph ? -30 : -34, 'one prompt', ph ? 15.5 : 13, [c[0] + 14, c[1] - 34]));
  return s.o.join('');
}
function leave(ph) {
  const s = new S(0, 0, 1);
  s.add(ground(116, 40));
  s.add(line([-52, -28], [-76, -92], INK, 1.2) + ell(-80, -108, 15, 19, TERRA, 1.4) + poly([[-79, -89], [-75, -83], [-83, -84]], TERRA, 1.1) + ell(-85, -115, 3.4, 6, '#f4b7a9', 1, null, 'none'));
  s.add(tanuki(-28, 5, 2.1));
  s.add(P('M-48 -36Q-58 -34 -53 -28', 'none', 7) + P('M-48 -36Q-58 -34 -53 -28', 'none', 4.6, '#a68a5a'));
  s.add(tanuki(48, 14, 1.2));
  s.add(P('M-7 -34Q10 -16 33 -9', 'none', 7) + P('M-7 -34Q10 -16 33 -9', 'none', 4.6, '#a68a5a'));
  s.add(heart(70, -62, .9) + heart(88, -80, .6));
  s.add(chip(0, ph ? -158 : -150, 'two go home', ph ? 15.5 : 13));
  return s.o.join('');
}
const trail = (d) => `<path d="${d}" fill="none" stroke="#8b6a4c" stroke-width="3" stroke-dasharray="1 10" stroke-linecap="round"/>`;
/** The three moments side by side, or one under another on a narrow screen. */
function birth(tall) {
  const label = 'An expecting animal walks to a small hospital with an Add PC sign and a prompt card, then goes home as two';
  const g = (x, y, o) => `<g transform="translate(${x} ${y})">${o}</g>`;
  const art = tall
    ? trail('M120 232C330 270 340 320 220 345') + trail('M170 540C20 590 30 640 160 690') + g(140, 185, arrive(true)) + g(205, 480, hospital(true)) + g(215, 780, leave(true))
    : trail('M258 262C315 296 380 296 438 270') + trail('M722 270C785 296 850 292 902 262') + g(150, 240, arrive(false)) + g(580, 248, hospital(false)) + g(1010, 240, leave(false));
  return `<svg class="${tall ? 'tall' : 'wide'}" viewBox="${tall ? '0 0 390 840' : '0 36 1160 300'}" stroke-linejoin="round" stroke-linecap="round" role="img" aria-label="${label}">${art}</svg>`;
}

// ---------------------------------------------------------------- the two sections
const html = `<section class="story" id="moving"><div class="num">04</div><h2>Move your agents to another PC</h2><p class="lead">It is like moving to another town. For each agent, you choose whether it takes its luggage.</p>
<div class="pair"><div class="way">${move(true)}<h3>With luggage <span class="mode">soul and data</span></h3><p>Moves the agent with its memory, notes and unfinished repo work.</p></div>
<div class="way">${move(false)}<h3>Without luggage <span class="mode">soul only</span></h3><p>Moves only the agent and its tasks. Unmerged work stays behind.</p></div></div></section>
<section class="story" id="growing"><div class="num">05</div><h2>A new agent is on the way</h2><p class="lead">Choose Add PC, paste one prompt on that PC and accept. Your team comes home with a new member.</p>
<div class="birth">${birth(false)}${birth(true)}</div></section>`;
const css = `.story{margin-top:140px}
.story svg [stroke="#3d2b1f"]{stroke:#3d2b1f}.story svg [stroke-width="1.3"]{stroke-width:1.3}.story svg [stroke-width="1.5"]{stroke-width:1.5}
.story .lead{font-size:18px;line-height:1.55;margin-top:14px;color:var(--body);max-width:620px}
.pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:40px;margin-top:36px}
.way svg,.birth svg{width:100%;height:auto;display:block}
.way .near,.birth .tall{display:none}
.way h3{font:600 24px/1.2 Geist;letter-spacing:-.02em;margin-top:12px;display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.way p{font-size:17px;color:var(--body);margin-top:6px}
.way .mode{font:500 12px "Geist Mono";letter-spacing:.02em;background:#fbf2da;color:var(--body);border:1px solid rgba(61,43,31,.22);border-radius:2px;padding:3px 8px}
.birth{margin-top:30px}
@media (max-width:1000px){
.story{margin-top:90px}
.pair{grid-template-columns:minmax(0,1fr);max-width:640px;gap:36px;margin:36px auto 0}
}
@media (max-width:900px){
.birth .wide{display:none}
.birth .tall{display:block;max-width:420px;margin:0 auto}
}
@media (max-width:760px){
.story{margin-top:72px}
.story .lead{font-size:17px;max-width:none}
.pair{margin-top:20px}
.way svg{width:calc(100% + 24px);margin:0 -12px}
.birth{margin:18px -8px 0}
}
@media (max-width:560px){
.way .far{display:none}
.way .near{display:inline}
}
`;
return { html, css };
};
