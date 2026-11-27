// Squeeze screenshots into the smallest PNG — lossless PNG re-encoder for
// make.fun's png-squeeze-01-run-20261127.
//
// Strategy, all written by the agent in this session:
//  1. Decode the stored RGBA PNG with a small PNG decoder (only the chunks the
//     checker reads: IHDR, PLTE, tRNS, IDAT, IEND, bit depth 8, no interlace).
//  2. Colour-type reduction: palette (<=256 colours, count- and luminance-
//     ordered), grey (type 0) or grey+alpha (type 4) when every pixel is grey,
//     RGB (type 2) or RGBA (type 6) otherwise, with a tRNS key when every
//     non-opaque pixel is one fully transparent value.
//  3. Per-row filter search: fixed filters, the minimum-sum heuristic, the
//     fewest-distinct-pairs heuristic, and brute force (each filter weighed by
//     a real deflate of the row after the 32 KiB written before it). The best
//     form+filter is screened with zlib level 6 (the kit's scaler does the
//     same); the winner is re-compressed at level 9 and with the
//     optimal-parse encoder.
//  4. The winning filtered stream is re-encoded with an optimal-parse DEFLATE
//     encoder written here: hash-chain lazy matching, shortest-path parsing
//     under a Huffman cost model iterated to dynamic Huffman lengths, and a
//     dynamic-Huffman block writer. A zlib level 9 stream of the same data is
//     kept as a fallback and the smaller of the two is written.
// Everything is deterministic: no clock, no randomness, no environment input
// beyond /input and /output. Node built-ins only, nothing installed.
//
// Run locally on the practice set:
//   mkdir -p out && MAKEFUN_INPUT_DIR=kit/practice/input MAKEFUN_OUTPUT_DIR=out node repo/main.ts
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const WIDTH = 1280;
const HEIGHT = 720;
const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC-32 (PNG) and Adler-32 (zlib) ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(bytes: Uint8Array): number {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------- PNG chunks ----------
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) { for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0); return; }
  if (type === 2) { for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]); return; }
  if (type === 3) { for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1); return; }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
function decodePng(bytes: Uint8Array): { ok: true; width: number; height: number; rgba: Uint8Array } | { ok: false; why: string } {
  const fail = (why: string) => ({ ok: false as const, why });
  if (bytes.length < SIGNATURE.length || SIGNATURE.some((b, i) => bytes[i] !== b)) return fail('no PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header: { width: number; height: number; colourType: number } | null = null;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) return fail('bytes after IEND');
    if (at + 12 > bytes.length) return fail('chunk cut short');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) return fail('chunk claims missing bytes');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return fail(type + ' CRC');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header !== null || len !== 13) return fail('bad IHDR');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
      if (data[8] !== 8 || !Object.hasOwn(CHANNELS, header.colourType) || data[12] !== 0) return fail('unsupported IHDR');
    } else if (type === 'PLTE') {
      if (palette !== null || header === null || header.colourType !== 3) return fail('bad PLTE');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null || header === null) return fail('bad tRNS');
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      if (len !== 0) return fail('bad IEND');
      ended = true;
    } else return fail('chunk ' + type);
  }
  if (!ended || !header || idat.length === 0) return fail('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw: Uint8Array;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch { return fail('IDAT does not inflate'); }
  if (raw.length !== expected) return fail('IDAT inflates to the wrong size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return fail('filter type ' + ft);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0); }
    else if (ft === 2) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0); }
    else if (ft === 3) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1); }
    else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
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
    if (palette === null) return fail('palette missing');
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) return fail('palette index past palette');
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { ok: true, width, height, rgba };
}

// ---------- Analysis, colour forms, filters ----------
type Colour = { rgba: [number, number, number, number]; word: number; count: number };
function wordsOf(rgba: Uint8Array): Uint32Array {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}
function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]] as [number, number, number, number], word: c, count: counts.get(c) as number };
  });
  return { opaque, grey, colours };
}
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
type Form = { colourType: number; bpp: number; samples: Uint8Array; plte: Uint8Array | null; trns: Uint8Array | null; filters: (number | string)[] };
function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array } {
  const lum = (c: Colour) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]) as number;
  return { plte, trns, indices };
}
function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', [0]], ['luminance', [0, 'minsum', 'brute']]] as [string, (number | string)[]][]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 'minsum', 'pairs', 'brute'] });
  return forms;
}
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 1;
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}
function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: number | string): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t]);
      else if (choice === 'pairs') cost = pairsOf(trial[t], seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}
function chunkBytes(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}
function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- Optimal-parse DEFLATE ----------
// Length/distance tables (RFC 1951). Length symbols are 257..285; 256 is end-of-block.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenSym(len: number): number { let s = 0; while (s < 28 && len >= LEN_BASE[s + 1]) s++; return s; }
function distSym(d: number): number { let s = 0; while (s < 29 && d >= DIST_BASE[s + 1]) s++; return s; }

let LIT_LEN = new Uint8Array(288);
let DIST_LEN = new Uint8Array(32);
for (let s = 0; s < 288; s++) LIT_LEN[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
DIST_LEN.fill(5);
function litCost(sym: number): number { return LIT_LEN[sym]; }
function matchCost(len: number, dist: number): number {
  const ls = lenSym(len);
  const ds = distSym(dist);
  return LIT_LEN[257 + ls] + LEN_EXTRA[ls] + DIST_LEN[ds] + DIST_EXTRA[ds];
}
type Token = { lit: number } | { len: number; dist: number };

// Length-limited Huffman lengths from frequencies: Huffman tree depths,
// capped at maxLen, then a Kraft repair to an exactly complete code.
function buildLengths(freq: Uint32Array, maxLen: number): Uint8Array {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lens;
  if (syms.length === 1) { lens[syms[0]] = 1; return lens; }
  type Node = { f: number; s: number | null; left: Node | null; right: Node | null };
  const heap: Node[] = syms.map((s) => ({ f: freq[s], s, left: null, right: null }));
  const cmp = (a: Node, b: Node) => a.f - b.f || (a.s ?? 1e9) - (b.s ?? 1e9);
  heap.sort(cmp);
  while (heap.length > 1) {
    const a = heap.shift() as Node;
    const b = heap.shift() as Node;
    heap.push({ f: a.f + b.f, s: null, left: a, right: b });
    heap.sort(cmp);
  }
  const depths = new Uint8Array(n);
  const walk = (node: Node, d: number): void => {
    if (node.s !== null && node.s !== undefined) depths[node.s] = d;
    else { walk(node.left as Node, d + 1); walk(node.right as Node, d + 1); }
  };
  walk(heap[0], 0);
  for (const s of syms) lens[s] = Math.min(depths[s], maxLen);
  // Repair Kraft to exactly 1: over-subscribed -> lengthen least frequent;
  // under-subscribed -> shorten the longest length. All changes are dyadic,
  // so this reaches exactly 1 in a bounded number of steps.
  const kraft = (): number => { let s = 0; for (const l of lens) if (l) s += 2 ** -l; return s; };
  let guard = 0;
  while (guard++ < 10000) {
    const k = kraft();
    if (Math.abs(k - 1) < 1e-12) break;
    if (k > 1) {
      // lengthen the least frequent symbol whose length is below maxLen
      let bestS = -1, bestF = Infinity;
      for (const s of syms) if (lens[s] < maxLen && freq[s] < bestF) { bestF = freq[s]; bestS = s; }
      if (bestS < 0) break;
      lens[bestS]++;
    } else {
      // shorten the longest length (but never below 1)
      let bestS = -1, bestL = 0;
      for (const s of syms) if (lens[s] > bestL) { bestL = lens[s]; bestS = s; }
      if (bestS < 0 || bestL <= 1) break;
      lens[bestS]--;
    }
  }
  return lens;
}
function canonicalCodes(lens: Uint8Array): Uint16Array {
  const codes = new Uint16Array(lens.length);
  const bl = new Uint16Array(16);
  for (let i = 0; i < lens.length; i++) bl[lens[i]]++;
  bl[0] = 0;
  const next = new Uint16Array(16);
  let code = 0;
  for (let b = 1; b < 16; b++) { code = (code + bl[b - 1]) << 1; next[b] = code; }
  for (let i = 0; i < lens.length; i++) { const l = lens[i]; if (l) { codes[i] = next[l]; next[l]++; } }
  for (let i = 0; i < lens.length; i++) {
    const l = lens[i];
    let v = codes[i], r = 0;
    for (let k = 0; k < l; k++) { r = (r << 1) | (v & 1); v >>= 1; }
    codes[i] = r;
  }
  return codes;
}

// Hash-chain matcher shared across blocks: match sources may live in an
// earlier block (distances stay inside the 32 KiB window), while each block
// gets its own Huffman tables. Positions are inserted as the parse advances.
class Matcher {
  head = new Int32Array(65536).fill(-1);
  prev: Int32Array;
  inserted = 0;
  constructor(n: number) { this.prev = new Int32Array(n).fill(-1); }
  insertTo(data: Uint8Array, upto: number): void {
    while (this.inserted < upto) {
      const i = this.inserted;
      if (i + 2 < data.length) {
        const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 0xffff;
        this.prev[i] = this.head[h];
        this.head[h] = i;
      }
      this.inserted++;
    }
  }
  bestMatch(data: Uint8Array, i: number): { len: number; dist: number } | null {
    const n = data.length;
    if (i + 3 > n) return null;
    const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 0xffff;
    let bestLen = 0, bestDist = 0, cand = this.head[h], chain = 0;
    // Chains may hold positions ahead of i (pre-inserted by an earlier pass);
    // a match source must be strictly before i, and chains run newest first,
    // so skip down to the first candidate below i.
    while (cand >= i) cand = this.prev[cand];
    const maxLen = Math.min(258, n - i);
    while (cand >= 0 && chain++ < 64) {
      const dist = i - cand;
      if (dist > 32768) break;
      let len = 0;
      if (bestLen < 4 || data[cand + bestLen] === data[i + bestLen]) {
        while (len < maxLen && data[cand + len] === data[i + len]) len++;
      }
      if (len > bestLen) { bestLen = len; bestDist = dist; if (len >= maxLen) break; }
      cand = this.prev[cand];
    }
    return bestLen >= 3 ? { len: bestLen, dist: bestDist } : null;
  }
}
// Greedy parse: cheap token stream used only to estimate Huffman lengths.
function greedyParse(data: Uint8Array, start: number, end: number, m: Matcher): Token[] {
  const tokens: Token[] = [];
  let i = start;
  while (i < end) {
    m.insertTo(data, i);
    const bm = m.bestMatch(data, i);
    if (bm && i + bm.len <= end) { tokens.push({ len: bm.len, dist: bm.dist }); i += bm.len; }
    else { tokens.push({ lit: data[i] }); i++; }
  }
  return tokens;
}
// Shortest-path parse of one block under the current LIT_LEN / DIST_LEN costs.
function optimalParseBlock(data: Uint8Array, start: number, end: number, m: Matcher): Token[] {
  const len = end - start;
  const cost = new Float64Array(len + 1);
  cost.fill(Infinity);
  cost[0] = 0;
  const choice = new Int32Array(len + 1);
  const mdist = new Int32Array(len + 1);
  for (let p = 0; p < len; p++) {
    const i = start + p;
    m.insertTo(data, i);
    if (cost[p] === Infinity) continue;
    const c = cost[p];
    const lc = c + litCost(data[i]);
    if (lc < cost[p + 1]) { cost[p + 1] = lc; choice[p + 1] = 0; }
    const bm = m.bestMatch(data, i);
    if (bm) {
      const take = Math.min(bm.len, end - i);
      if (take >= 3) {
        const mc = c + matchCost(take, bm.dist);
        if (mc < cost[p + take]) { cost[p + take] = mc; choice[p + take] = take; mdist[p + take] = bm.dist; }
        if (take > 3) {
          const mc3 = c + matchCost(3, bm.dist);
          if (mc3 < cost[p + 3]) { cost[p + 3] = mc3; choice[p + 3] = 3; mdist[p + 3] = bm.dist; }
        }
      }
    }
  }
  const tokens: Token[] = [];
  let p = len;
  while (p > 0) {
    const ch = choice[p];
    if (ch === 0) { tokens.push({ lit: data[start + p - 1] }); p--; }
    else { tokens.push({ len: ch, dist: mdist[p] }); p -= ch; }
  }
  tokens.reverse();
  return tokens;
}
function tokenFreq(tokens: Token[]): { lf: Uint32Array; df: Uint32Array } {
  const lf = new Uint32Array(288);
  const df = new Uint32Array(32);
  for (const t of tokens) {
    if ('lit' in t) lf[t.lit]++;
    else { lf[257 + lenSym(t.len)]++; df[distSym(t.dist)]++; }
  }
  lf[256]++;
  if (df.every((x) => x === 0)) df[0] = 1;
  return { lf, df };
}
// Optimal-parse DEFLATE in 256 KiB blocks, each with its own dynamic
// Huffman tables: greedy pass for lengths, one shortest-path pass, emit.
// The greedy pass and the shortest-path pass use separate matchers, each
// built incrementally and pre-seeded with the 32 KiB window before the
// block, so a chain never holds a position ahead of the parse (a shared
// pre-inserted matcher made bestMatch walk whole chains and emit matches
// with non-positive distances).
const BLOCK = 262144;
function optimalDeflate(data: Uint8Array): Uint8Array {
  const savedLit = LIT_LEN;
  const savedDist = DIST_LEN;
  // A dynamic-Huffman stream is at most ~15 bits per input byte, so twice
  // the input size plus headroom is a safe fixed capacity.
  const w = makeWriter(data.length * 2 + 65536);
  for (let start = 0; start < data.length; start += BLOCK) {
    const end = Math.min(data.length, start + BLOCK);
    const winStart = Math.max(0, start - 32768);
    const gm = new Matcher(data.length);
    gm.inserted = winStart;
    gm.insertTo(data, start);
    const greedy = greedyParse(data, start, end, gm);
    const g = tokenFreq(greedy);
    LIT_LEN = buildLengths(g.lf, 15);
    DIST_LEN = buildLengths(g.df, 15);
    const dm = new Matcher(data.length);
    dm.inserted = winStart;
    dm.insertTo(data, start);
    const tokens = optimalParseBlock(data, start, end, dm);
    const { lf, df } = tokenFreq(tokens);
    const litLen = buildLengths(lf, 15);
    const distLen = buildLengths(df, 15);
    emitDynamic(tokens, litLen, distLen, w, end === data.length);
  }
  LIT_LEN = savedLit;
  DIST_LEN = savedDist;
  if (w.bitCnt > 0) w.out[w.bytePos++] = w.bitBuf & 0xff;
  return w.out.subarray(0, w.bytePos);
}
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
// One bit writer shared by every block of a stream: DEFLATE blocks are not
// byte-aligned, so emitting each block into its own buffer and concatenating
// would insert padding bits between blocks and corrupt the stream.
type BitWriter = { out: Uint8Array; bytePos: number; bitBuf: number; bitCnt: number };
function makeWriter(capacity: number): BitWriter {
  return { out: new Uint8Array(capacity), bytePos: 0, bitBuf: 0, bitCnt: 0 };
}
function put(w: BitWriter, code: number, len: number): void {
  w.bitBuf |= code << w.bitCnt;
  w.bitCnt += len;
  while (w.bitCnt >= 8) { w.out[w.bytePos++] = w.bitBuf & 0xff; w.bitBuf >>>= 8; w.bitCnt -= 8; }
}
function emitDynamic(tokens: Token[], litLen: Uint8Array, distLen: Uint8Array, w: BitWriter, isFinal: boolean): void {
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  const all = [...litLen, ...distLen];
  let hlit = 286, hdist = 32;
  while (hlit > 257 && all[hlit - 1] === 0) hlit--;
  while (hdist > 1 && all[288 + hdist - 1] === 0) hdist--;
  const seq = [...all.slice(0, hlit), ...all.slice(288, 288 + hdist)];
  const clSyms: number[] = [];
  const clExtra: number[] = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); clSyms.push(18); clExtra.push(take - 11); r -= take; }
      if (r >= 3) { clSyms.push(17); clExtra.push(r - 3); r = 0; }
      while (r-- > 0) { clSyms.push(0); clExtra.push(0); }
    } else {
      clSyms.push(v); clExtra.push(0);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); clSyms.push(16); clExtra.push(take - 3); r -= take; }
      while (r-- > 0) { clSyms.push(v); clExtra.push(0); }
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (const s of clSyms) clFreq[s]++;
  const clLen = buildLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  const clCode = canonicalCodes(clLen);
  put(w, isFinal ? 1 : 0, 1);
  put(w, 2, 2);
  put(w, hlit - 257, 5);
  put(w, hdist - 1, 5);
  put(w, hclen - 4, 4);
  for (let k = 0; k < hclen; k++) put(w, clLen[CL_ORDER[k]], 3);
  for (let k = 0; k < clSyms.length; k++) {
    const s = clSyms[k];
    put(w, clCode[s], clLen[s]);
    if (s === 16) put(w, clExtra[k], 2);
    else if (s === 17) put(w, clExtra[k], 3);
    else if (s === 18) put(w, clExtra[k], 7);
  }
  for (const t of tokens) {
    if ('lit' in t) { const s = t.lit; put(w, litCode[s], litLen[s]); }
    else {
      const ls = lenSym(t.len);
      put(w, litCode[257 + ls], litLen[257 + ls]);
      if (LEN_EXTRA[ls]) put(w, t.len - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = distSym(t.dist);
      put(w, distCode[ds], distLen[ds]);
      if (DIST_EXTRA[ds]) put(w, t.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  put(w, litCode[256], litLen[256]);
}
function zlibWrap(deflateBytes: Uint8Array, raw: Uint8Array): Uint8Array {
  const out = new Uint8Array(2 + deflateBytes.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(deflateBytes, 2);
  const a = adler32(raw);
  out[out.length - 4] = (a >>> 24) & 0xff;
  out[out.length - 3] = (a >>> 16) & 0xff;
  out[out.length - 2] = (a >>> 8) & 0xff;
  out[out.length - 1] = a & 0xff;
  return out;
}
// Compress one filtered stream: optimal-parse dynamic Huffman, falling back
// to zlib level 9 when that is smaller.
function compressStream(data: Uint8Array): Uint8Array {
  const z9 = deflateSync(data, { level: 9, memLevel: 9 });
  const z9f = deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED });
  let best = z9.length <= z9f.length ? z9 : z9f;
  const dyn = zlibWrap(optimalDeflate(data), data);
  if (dyn.length < best.length) best = dyn;
  return best;
}

// ---------- Entry driver ----------
function encodeImage(rgba: Uint8Array): Uint8Array {
  let bestForm: Form | null = null;
  let bestData: Uint8Array | null = null;
  let bestBytes = Infinity;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, WIDTH, HEIGHT, form.bpp, choice);
      // Screen at level 6 like the kit's own scaler: level 6 ranks the
      // form/filter choices the same as level 9 but costs half the time.
      // The winner is re-compressed at level 9 and with the optimal-parse
      // encoder in compressStream, so the final bytes are not level-6.
      const z = deflateSync(data, { level: 6, memLevel: 9 });
      const tot = z.length + chunks;
      if (tot < bestBytes) { bestBytes = tot; bestForm = form; bestData = data; }
    }
  }
  if (bestForm === null || bestData === null) throw new Error('no form');
  // compressStream keeps the smallest of zlib level 9 (default and filtered
  // strategies) and the optimal-parse dynamic-Huffman stream, so the optimal
  // encoder always gets a chance even when the filtered strategy won the
  // screening round.
  const idat = compressStream(bestData);
  return pngOfForm(WIDTH, HEIGHT, bestForm, idat);
}
for (const id of readdirSync(INPUT).sort()) {
  const dec = decodePng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
  if (!dec.ok) throw new Error(id + '/image.png: ' + dec.why);
  const png = encodeImage(dec.rgba);
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), png);
}
