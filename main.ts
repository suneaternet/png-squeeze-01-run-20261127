// png-squeeze-01-run-20261127: squeeze 1280x720 RGBA screenshots into the smallest
// lossless PNG. Pure Node.js (built-ins only), deterministic: the same input always
// writes the same bytes. Run: node main.ts
// Reads  /input/<id>/image.png  (or $MAKEFUN_INPUT_DIR) and writes
//        /output/<id>/image.png (or $MAKEFUN_OUTPUT_DIR).
//
// How it squeezes, per instance:
//   1. Colour-model reduction: palette (<=256 distinct RGBA colours, +tRNS when any
//      alpha is not opaque), grey (type 0, or type 4 when alpha varies), RGB (type 2,
//      +tRNS when exactly one colour is transparent), else RGBA (type 6).
//   2. Filter choice per row: the five PNG filters are all tried and the row takes
//      the one with the least signed-byte sum ('minsum') or the lowest entropy
//      ('entropy'); all-Paeth is kept as a third candidate.
//   3. Every candidate is deflated at zlib level 9 (memLevel 9) and the smallest
//      PNG wins. Candidates are a fixed list, so two runs write identical bytes.

import { inflateSync, deflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- CRC-32 (PNG)
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function chunkBytes(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [type, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    out.set(chunkBytes(type, data), at);
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- PNG decode
// Returns { width, height, rgba } with rgba a Uint8Array of width*height*4.
function decodePng(bytes) {
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
      if (data[8] !== 8) throw new Error('bit depth is not 8');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    else throw new Error('unsupported chunk ' + type);
  }
  if (!header) throw new Error('no IHDR');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error('bad inflated size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[src + i];
      const a = i >= bpp ? samples[o + i - bpp] : 0;
      const b = y > 0 ? samples[p + i] : 0;
      const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
      let v;
      if (ft === 0) v = x;
      else if (ft === 1) v = x + a;
      else if (ft === 2) v = x + b;
      else if (ft === 3) v = x + ((a + b) >> 1);
      else {
        const pa = a + b - c;
        const paa = pa > a ? pa - a : a - pa;
        const pab = pa > b ? pa - b : b - pa;
        const pac = pa > c ? pa - c : c - pa;
        v = x + (paa <= pab && paa <= pac ? a : pab <= pac ? b : c);
      }
      samples[o + i] = v;
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- PNG filters
function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Filter one row of `cur` (stride samples, bpp samples a pixel) given `prev`
// (the row above, or null) into `out`. Filter type 0..4.
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    let pred;
    if (type === 1) pred = a;
    else if (type === 2) pred = b;
    else if (type === 3) pred = (a + b) >> 1;
    else pred = paethPredictor(a, b, prev !== null && i >= bpp ? prev[i - bpp] : 0);
    out[i] = cur[i] - pred;
  }
}

// Sum of a filtered row's bytes read as signed (-128..127), absolute.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Entropy score of a filtered row: sum over byte values of count*log2(count).
// Higher means the row carries less entropy, so it should deflate smaller.
const LOG2 = new Float64Array(65536);
for (let i = 1; i < LOG2.length; i++) LOG2[i] = Math.log2(i);
const HIST = new Uint32Array(256);

function entropyScore(row) {
  HIST.fill(0);
  for (let i = 0; i < row.length; i++) HIST[row[i]]++;
  let s = 0;
  for (let v = 0; v < 256; v++) {
    const c = HIST[v];
    if (c > 1) s += c * LOG2[c];
  }
  return s;
}

// ---------------------------------------------------------------- Analysis
// Scans the RGBA image once and reports what the colour-model choice needs.
function analyze(rgba, width, height) {
  const n = width * height;
  const distinct = new Map();
  let grey = true;
  let allOpaque = true;
  let anyTransparent = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) allOpaque = false;
    if (a === 0) anyTransparent = true;
    if (distinct.size <= 256) {
      const key = r * 16777216 + g * 65536 + b * 256 + a;
      if (!distinct.has(key)) distinct.set(key, distinct.size);
    }
  }
  return { distinctCount: distinct.size, grey, allOpaque, anyTransparent };
}

// For a binary-alpha image (alpha only 0 or 255): checks whether the
// transparent pixels all share one RGB triple and no opaque pixel has it.
// Returns that triple, or null. `channel` picks the sample layout: 4 = RGBA,
// 1 = grey (then the triple is a single grey value, returned as [g, g, g]).
function singleTransparentColour(rgba, width, height, grey) {
  const n = width * height;
  let tr = -1;
  let tg = -1;
  let tb = -1;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 0 && rgba[d + 3] !== 255) return null;
    if (rgba[d + 3] === 0) {
      if (tr === -1) {
        tr = rgba[d];
        tg = rgba[d + 1];
        tb = rgba[d + 2];
      } else if (rgba[d] !== tr || rgba[d + 1] !== tg || rgba[d + 2] !== tb) {
        return null;
      }
    }
  }
  if (tr === -1) return null;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] === 255 && rgba[d] === tr && rgba[d + 1] === tg && rgba[d + 2] === tb) return null;
  }
  return grey ? [tr] : [tr, tg, tb];
}

// ---------------------------------------------------------------- Colour models
// Builds the sample buffer for one colour model. Returns
// { colourType, bpp, samples, plte, trns } where plte/trns are Uint8Arrays
// or null. `paletteOrder` is 'first', 'count' or 'luminance' for palette models.
function buildSamples(rgba, width, height, info, model, paletteOrder) {
  const n = width * height;
  if (model === 'palette') {
    // Collect distinct RGBA colours in first-occurrence order, with counts.
    const index = new Map();
    const colours = [];
    for (let d = 0; d < n * 4; d += 4) {
      const key = rgba[d] * 16777216 + rgba[d + 1] * 65536 + rgba[d + 2] * 256 + rgba[d + 3];
      let e = index.get(key);
      if (e === undefined) {
        e = colours.length;
        index.set(key, e);
        colours.push({ rgba: [rgba[d], rgba[d + 1], rgba[d + 2], rgba[d + 3]], key, count: 1 });
      } else {
        colours[e].count++;
      }
    }
    // Palette orderings. 'first' keeps first-occurrence order. 'count' and
    // 'luminance' put transparent entries first (alpha ascending) so the
    // tRNS chunk stays short, then order the rest by use count (descending)
    // or by luminance (ascending); the colour word breaks ties, so the
    // order is a deterministic total order.
    let order = colours.map((_, i) => i);
    if (paletteOrder === 'count' || paletteOrder === 'luminance') {
      order.sort((a, b) => {
        const ca = colours[a];
        const cb = colours[b];
        const ta = ca.rgba[3] === 255 ? 1 : 0;
        const tb = cb.rgba[3] === 255 ? 1 : 0;
        if (ta !== tb) return ta - tb;
        if (ta === 0 && ca.rgba[3] !== cb.rgba[3]) return ca.rgba[3] - cb.rgba[3];
        if (paletteOrder === 'luminance') {
          const la = 299 * ca.rgba[0] + 587 * ca.rgba[1] + 114 * ca.rgba[2];
          const lb = 299 * cb.rgba[0] + 587 * cb.rgba[1] + 114 * cb.rgba[2];
          if (la !== lb) return la - lb;
        } else if (ca.count !== cb.count) {
          return cb.count - ca.count;
        }
        return ca.key - cb.key;
      });
    }
    const remap = new Uint8Array(colours.length);
    for (let p = 0; p < order.length; p++) remap[order[p]] = p;
    const samples = new Uint8Array(n);
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const key = rgba[d] * 16777216 + rgba[d + 1] * 65536 + rgba[d + 2] * 256 + rgba[d + 3];
      samples[i] = remap[index.get(key)];
    }
    const plte = new Uint8Array(order.length * 3);
    const alphas = new Uint8Array(order.length);
    let lastNonOpaque = -1;
    for (let p = 0; p < order.length; p++) {
      const c = colours[order[p]].rgba;
      plte[p * 3] = c[0];
      plte[p * 3 + 1] = c[1];
      plte[p * 3 + 2] = c[2];
      alphas[p] = c[3];
      if (c[3] !== 255) lastNonOpaque = p;
    }
    const trns = lastNonOpaque >= 0 ? alphas.subarray(0, lastNonOpaque + 1) : null;
    return { colourType: 3, bpp: 1, samples, plte, trns };
  }
  if (model === 'grey' || model === 'grey-alpha') {
    const ch = model === 'grey' ? 1 : 2;
    const samples = new Uint8Array(n * ch);
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      samples[i * ch] = rgba[d];
      if (ch === 2) samples[i * ch + 1] = rgba[d + 3];
    }
    return { colourType: model === 'grey' ? 0 : 4, bpp: ch, samples, plte: null, trns: null };
  }
  if (model === 'grey-trns' || model === 'rgb-trns') {
    const triple = singleTransparentColour(rgba, width, height, model === 'grey-trns');
    const ch = model === 'grey-trns' ? 1 : 3;
    const samples = new Uint8Array(n * ch);
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      samples[i * ch] = rgba[d];
      if (ch === 3) {
        samples[i * ch + 1] = rgba[d + 1];
        samples[i * ch + 2] = rgba[d + 2];
      }
    }
    const trns = new Uint8Array(ch * 2);
    for (let k = 0; k < ch; k++) trns[k * 2 + 1] = triple[k];
    return { colourType: model === 'grey-trns' ? 0 : 2, bpp: ch, samples, plte: null, trns };
  }
  if (model === 'rgb') {
    const samples = new Uint8Array(n * 3);
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      samples[i * 3] = rgba[d];
      samples[i * 3 + 1] = rgba[d + 1];
      samples[i * 3 + 2] = rgba[d + 2];
    }
    return { colourType: 2, bpp: 3, samples, plte: null, trns: null };
  }
  // rgba
  return { colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null };
}

// Picks the colour model for an image, cheapest plausible first.
function pickModel(info) {
  if (info.grey) {
    if (info.distinctCount <= 256 && !info.allOpaque) return 'palette';
    if (info.allOpaque) return 'grey';
    return 'grey-alpha';
  }
  if (info.distinctCount <= 256) return 'palette';
  if (info.allOpaque) return 'rgb';
  return 'rgba';
}

// The fewest-distinct-pairs heuristic's cost: how many distinct pairs of
// neighbouring bytes a filtered row holds. `seen`/`stamp` mark pairs already
// counted in this row; the caller passes a fresh stamp per call.
const PAIR_SEEN = new Uint32Array(65536);
let pairStamp = 0;

function pairsOf(row) {
  const stamp = ++pairStamp;
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (PAIR_SEEN[pair] !== stamp) {
      PAIR_SEEN[pair] = stamp;
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------- Filtering
// Filters `samples` (width x bpp per row) once and returns the raw scanline
// buffer for every strategy in `wanted`: fixed filters '0'..'4' (one filter on
// every row) and adaptive 'minsum' (least signed-byte sum per row), 'entropy'
// (lowest entropy per row) and 'pairs' (fewest distinct byte pairs per row).
// The five filter trials of a row are computed once and shared by the
// strategies, so asking for more strategies costs only the extra copies.
function filterAll(samples, width, height, bpp, wanted) {
  const stride = width * bpp;
  const want = new Set(wanted);
  const raws = {};
  for (const s of want) raws[s] = new Uint8Array(height * (stride + 1));
  const trials = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    for (let t = 0; t < 5; t++) filterRow(t, cur, prev, bpp, trials[t]);
    for (let t = 0; t < 5; t++) {
      const key = String(t);
      if (!want.has(key)) continue;
      raws[key][at] = t;
      raws[key].set(trials[t], at + 1);
    }
    let typeMin = 0;
    let typeEnt = 0;
    let typePairs = 0;
    if (want.has('minsum') || want.has('entropy') || want.has('pairs')) {
      let bestMin = Infinity;
      let bestEnt = -1;
      let bestPairs = Infinity;
      for (let t = 0; t < 5; t++) {
        if (want.has('minsum')) {
          const s = signedSum(trials[t]);
          if (s < bestMin) {
            bestMin = s;
            typeMin = t;
          }
        }
        if (want.has('entropy')) {
          const s = entropyScore(trials[t]);
          if (s > bestEnt) {
            bestEnt = s;
            typeEnt = t;
          }
        }
        if (want.has('pairs')) {
          const s = pairsOf(trials[t]);
          if (s < bestPairs) {
            bestPairs = s;
            typePairs = t;
          }
        }
      }
    }
    for (const [name, type] of [
      ['minsum', typeMin],
      ['entropy', typeEnt],
      ['pairs', typePairs],
    ]) {
      if (!want.has(name)) continue;
      raws[name][at] = type;
      raws[name].set(trials[type], at + 1);
    }
  }
  return raws;
}

// ---------------------------------------------------------------- Encode one image
// Tries a fixed list of (model, palette order, filter strategy) candidates and
// returns the smallest valid PNG for the image.
function encodeImage(rgba, width, height) {
  const info = analyze(rgba, width, height);
  let model = pickModel(info);
  // A binary-alpha image whose transparent pixels all share one colour can
  // drop the alpha channel and mark that colour transparent instead.
  if ((model === 'rgba' || model === 'grey-alpha') && info.anyTransparent) {
    const triple = singleTransparentColour(rgba, width, height, info.grey);
    if (triple !== null) model = info.grey ? 'grey-trns' : 'rgb-trns';
  }

  // Candidate (palette order, filter strategies) per colour model. Every
  // strategy list includes filter 0 (no filtering): on flat screenshots the
  // raw pixel runs compress better through LZ77 than any filtered form, and
  // it is the single biggest win over the v1 candidates, which never tried
  // it. Fixed filter 4 (Paeth) is kept as '4'; the adaptive strategies are
  // 'minsum', 'entropy' and 'pairs'.
  const forms = [];
  if (model === 'palette') {
    forms.push(['palette', 'count', ['0']]);
    forms.push(['palette', 'luminance', ['0', 'minsum', 'entropy', 'pairs', '4']]);
    forms.push(['palette', 'first', ['0', 'entropy']]);
  } else {
    forms.push([model, null, ['0', 'minsum', 'entropy', 'pairs', '4']]);
  }

  let best = null;
  for (const [m, order, strategies] of forms) {
    const built = buildSamples(rgba, width, height, info, m, order);
    const raws = filterAll(built.samples, width, height, built.bpp, strategies);
    for (const strategy of strategies) {
      const compressed = deflateSync(raws[strategy], { level: 9, memLevel: 9 });
      const chunks = [['IHDR', ihdrOf(width, height, built.colourType)]];
      if (built.plte) chunks.push(['PLTE', built.plte]);
      if (built.trns) chunks.push(['tRNS', built.trns]);
      chunks.push(['IDAT', new Uint8Array(compressed)]);
      chunks.push(['IEND', new Uint8Array(0)]);
      const png = pngOf(chunks);
      if (process.env.PNG_SQUEEZE_DEBUG) {
        console.error(`  candidate ${m}/${order ?? '-'}/${strategy}: ${png.length} bytes`);
      }
      if (best === null || png.length < best.length) best = png;
    }
  }
  return best;
}

// ---------------------------------------------------------------- Main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const png = encodeImage(image.rgba, image.width, image.height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
