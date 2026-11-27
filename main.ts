// png-squeeze v2 — squeeze 1280x720 RGBA screenshots into the smallest lossless PNG.
//
// v1 (practice 699,897): decode -> analyse -> candidate forms (palette by count /
// luminance, grey/RGB/RGBA with a tRNS key) -> per form, seven filter strategies in one
// pass -> screen {None, minsum, pairs} at zlib level 6 -> re-deflate the winner at zlib
// level 9 (default + filtered strategy).
// v2: the finish step also tries memLevel 8 at level 9 (wins on 5/8 practice streams,
// +3,045 bytes measured) and an optimal-parsing DEFLATE of our own on every stream:
// hash-chain LZ77 (longest match per position, quick-reject) + DP optimal parsing in
// 256 KiB blocks, each with its own dynamic Huffman table + length-limited Huffman by
// count-vector surgery (Kraft = 1, max 15 bits). The optimal parse wins on the rich,
// grey and alpha streams (+5.0k/+5.4k/+3.0k bytes on i003/i006/i004) and never wins on
// the small palette ones, where it costs ~1 s per stream. Every candidate is measured
// on the stream itself and the smallest is kept, so no choice depends on the practice
// set. One program, no dependencies beyond Node's built-ins, no network, no clock, no
// env (beyond the input/output dirs the harness hands it): every choice is decided by
// measured bytes, so two runs write identical bytes.
//
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const W = 1280;
const H = 720;

// --- PNG primitives ---------------------------------------------------------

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

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decode any bit-depth-8, non-interlaced PNG of colour type 0/2/3/4/6 to RGBA. */
function decodePng(bytes) {
  if (bytes.length < 8 || bytes[0] !== 137 || bytes[1] !== 80) throw new Error('not a PNG');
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
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!header) throw new Error('no IHDR');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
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
      const e = samples[i] * 3;
      rgba[d] = palette[e];
      rgba[d + 1] = palette[e + 1];
      rgba[d + 2] = palette[e + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { rgba, width, height };
}

// --- Image analysis ---------------------------------------------------------

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

/** opaque? grey? colours (<=256, else null) with counts. */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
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
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
      });
  return { opaque, grey, colours };
}

/** The one fully-transparent value a tRNS key can stand for, else null. */
function transparentKey(rgba, grey) {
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

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// --- Filters ----------------------------------------------------------------

/**
 * Seven filter strategies in one pass over the rows: fixed 0-4, per-row minimum-sum
 * and per-row fewest-distinct-pairs. Returns 7 raw buffers (filter byte + row each).
 */
function filterAll(samples, width, height, bpp) {
  const stride = width * bpp;
  const rowLen = stride + 1;
  const bufs = [];
  for (let s = 0; s < 7; s++) bufs.push(new Uint8Array(height * rowLen));
  // One seen-array per filter: the five filters' pair marks share no stamps, because
  // the filters are computed interleaved per byte — a single shared array would let a
  // later filter overwrite an earlier filter's mark for the same pair (measured bug:
  // pairs counts came out as stride-1 for every filter). Stamp = row+1, unique per row.
  const seen = new Uint32Array(5 * 65536);
  for (let y = 0; y < height; y++) {
    const base = y * stride;
    const prevBase = y === 0 ? -1 : base - stride;
    const sums = [0, 0, 0, 0, 0];
    const pairs = [0, 0, 0, 0, 0];
    const prevF = [0, 0, 0, 0, 0];
    const stamp = y + 1;
    const at = y * rowLen;
    for (let t = 0; t < 5; t++) bufs[t][at] = t;
    for (let i = 0; i < stride; i++) {
      const cur = samples[base + i];
      const left = i >= bpp ? samples[base + i - bpp] : 0;
      const up = prevBase >= 0 ? samples[prevBase + i] : 0;
      const upLeft = prevBase >= 0 && i >= bpp ? samples[prevBase + i - bpp] : 0;
      const f0 = cur;
      const f1 = (cur - left) & 0xff;
      const f2 = (cur - up) & 0xff;
      const f3 = (cur - ((left + up) >> 1)) & 0xff;
      const f4 = (cur - paeth(left, up, upLeft)) & 0xff;
      const fs = [f0, f1, f2, f3, f4];
      for (let t = 0; t < 5; t++) {
        const f = fs[t];
        bufs[t][at + 1 + i] = f;
        sums[t] += f < 128 ? f : 256 - f;
        if (i > 0) {
          const pair = t * 65536 + ((prevF[t] << 8) | f);
          if (seen[pair] !== stamp) {
            seen[pair] = stamp;
            pairs[t]++;
          }
        }
        prevF[t] = f;
      }
    }
    let bestSum = 0;
    let bestPairs = 0;
    for (let t = 1; t < 5; t++) {
      if (sums[t] < sums[bestSum]) bestSum = t;
      if (pairs[t] < pairs[bestPairs]) bestPairs = t;
    }
    bufs[5][at] = bestSum;
    bufs[5].set(bufs[bestSum].subarray(at + 1, at + rowLen), at + 1);
    bufs[6][at] = bestPairs;
    bufs[6].set(bufs[bestPairs].subarray(at + 1, at + rowLen), at + 1);
  }
  return bufs;
}

// --- Encode -----------------------------------------------------------------

const chunkOverhead = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/** The smallest PNG of one image: screen forms x filters at zlib 6, finish best at 9.
 *  Measured (practice, kit screen): the level-6 winner is the level-9 winner on all 14
 *  form/instance pairs, and fixed filters 1-4 never win — so only {None, minsum, pairs}
 *  are screened, and only the best is re-deflated at 9 (default + filtered strategy). */
// prototype's measured sizes (see exp3s2.mjs).

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

const LEN_CODE_FOR_LEN = new Uint8Array(259);
for (let c = 0; c < 29; c++) for (let l = LEN_BASE[c]; l < (c < 28 ? LEN_BASE[c + 1] : 259); l++) LEN_CODE_FOR_LEN[l] = c;
const DIST_CODE_FOR_DIST = new Uint8Array(32769);
for (let c = 0; c < 30; c++) for (let d = DIST_BASE[c]; d < (c < 29 ? DIST_BASE[c + 1] : 32769); d++) DIST_CODE_FOR_DIST[d] = c;
function lenCode(len) { return LEN_CODE_FOR_LEN[len]; }
function distCode(dist) { return DIST_CODE_FOR_DIST[dist]; }

// Fixed Huffman lengths (RFC 1951).
const fixedLitLen = new Uint8Array(288);
for (let s = 0; s < 288; s++) fixedLitLen[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
const fixedDistLen = new Uint8Array(30).fill(5);

// --- Bit writer (LSB-first packing; Huffman codes are stored bit-reversed) -----
class BitWriter {
  constructor() { this.out = []; this.buf = 0; this.cnt = 0; }
  writeBits(v, n) {
    this.buf |= v << this.cnt;
    this.cnt += n;
    while (this.cnt >= 8) { this.out.push(this.buf & 0xff); this.buf >>>= 8; this.cnt -= 8; }
  }
  bitLength() { return this.out.length * 8 + this.cnt; }
  mark() { return { len: this.out.length, buf: this.buf, cnt: this.cnt, bits: this.out.length * 8 + this.cnt }; }
  restore(m) { this.out.length = m.len; this.buf = m.buf; this.cnt = m.cnt; }
  finish() {
    if (this.cnt > 0) { this.out.push(this.buf & 0xff); this.buf = 0; this.cnt = 0; }
    return Uint8Array.from(this.out);
  }
}

// --- Length-limited Huffman by count-vector surgery ---------------------------
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const present = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) present.push(s);
  if (present.length === 0) return lengths;
  if (present.length === 1) {
    lengths[present[0]] = 1;
    lengths[present[0] === 0 ? 1 : 0] = 1;
    return lengths;
  }
  // Build an unconstrained Huffman tree (linear-scan priority queue; n <= 288).
  const nodes = present.map((s) => ({ freq: freq[s], sym: s, left: null, right: null }));
  while (nodes.length > 1) {
    let i1 = 0, i2 = 1;
    if (nodes[i2].freq < nodes[i1].freq) { const t = i1; i1 = i2; i2 = t; }
    for (let i = 2; i < nodes.length; i++) {
      if (nodes[i].freq < nodes[i1].freq) { i2 = i1; i1 = i; }
      else if (nodes[i].freq < nodes[i2].freq) i2 = i;
    }
    const a = nodes[i1], b = nodes[i2];
    nodes.splice(Math.max(i1, i2), 1);
    nodes.splice(Math.min(i1, i2), 1);
    nodes.push({ freq: a.freq + b.freq, sym: -1, left: a, right: b });
  }
  const depth = new Uint8Array(n);
  (function walk(node, d) {
    if (node.sym >= 0) { depth[node.sym] = d; return; }
    walk(node.left, d + 1);
    walk(node.right, d + 1);
  })(nodes[0], 0);
  // Count vector; surgery while the max depth exceeds the cap. Merging a pair at the
  // deepest level D (cnt[D]-=2, cnt[D-1]+=1) and splitting a leaf below the cap
  // (cnt[l]-=1, cnt[l+1]+=2) both preserve Kraft = 1 and the symbol count exactly.
  const cnt = new Uint32Array(maxBits + 2);
  let maxD = 0;
  for (const s of present) { cnt[depth[s]]++; if (depth[s] > maxD) maxD = depth[s]; }
  while (maxD > maxBits) {
    cnt[maxD] -= 2;
    cnt[maxD - 1] += 1;
    let l = maxBits - 1;
    while (l > 0 && cnt[l] === 0) l--;
    cnt[l] -= 1;
    cnt[l + 1] += 2;
    while (maxD > 0 && cnt[maxD] === 0) maxD--;
  }
  // Assign the shortest lengths to the most frequent symbols.
  const order = [...present].sort((a, b) => freq[b] - freq[a] || a - b);
  let k = 0;
  for (let d = 1; d <= maxBits; d++) {
    for (let j = 0; j < cnt[d]; j++) lengths[order[k++]] = d;
  }
  return lengths;
}

// Canonical codes from lengths; returns { code, rev } where rev is bit-reversed
// (so a symbol is written with one LSB-first writeBits call).
function canonicalCodes(lengths) {
  const maxBits = Math.max(0, ...lengths);
  const blCount = new Uint32Array(maxBits + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Uint32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const out = new Uint32Array(lengths.length);
  const rev = new Uint32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l === 0) continue;
    const c = nextCode[l]++;
    out[s] = c;
    let r = 0;
    for (let i = 0; i < l; i++) r = (r << 1) | ((c >> i) & 1);
    rev[s] = r;
  }
  return { code: out, rev };
}

// --- LZ77 matcher: hash chain, longest match per position --------------------
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MAX_CHAIN = 64;
const MAX_MATCH = 258;
const WINDOW = 32768;

function findMatches(data) {
  const n = data.length;
  const matchLen = new Int32Array(n);
  const matchDist = new Int32Array(n);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  for (let pos = 0; pos < n; pos++) {
    if (pos + 3 <= n) {
      const h = ((data[pos] << 10) ^ (data[pos + 1] << 5) ^ data[pos + 2]) & HASH_MASK;
      let cand = head[h];
      let best = 2;
      let bestDist = 0;
      let chain = 0;
      while (cand >= 0 && chain < MAX_CHAIN && pos - cand <= WINDOW) {
        // Quick-reject: the byte just past the current best length must match, else
        // this candidate cannot beat it. Then verify the WHOLE match from byte 0
        // (never trust the quick-reject alone — that produced false long matches).
        if (pos + best < n && data[pos + best] === data[cand + best]) {
          let len = 0;
          const maxLen = Math.min(MAX_MATCH, n - pos);
          while (len < maxLen && data[pos + len] === data[cand + len]) len++;
          if (len > best) {
            best = len;
            bestDist = pos - cand;
            if (len >= MAX_MATCH) break;
          }
        }
        cand = prev[cand];
        chain++;
      }
      if (best >= 3) { matchLen[pos] = best; matchDist[pos] = bestDist; }
      prev[pos] = head[h];
      head[h] = pos;
    }
  }
  return { len: matchLen, dist: matchDist };
}

// --- Optimal parsing (DP shortest path over one block) ------------------------
// At each position the DP considers the literal and, for the longest match there,
// one length per length-code (the maximum length in that code's range, capped at the
// match length and at the block end): within a code the bit cost is constant, so the
// longest length in the code is always at least as good. That is 29 transitions max.
// Symbols with Huffman length 0 (frequency 0 in the previous parse) fall back to the
// fixed Huffman length — otherwise the DP would treat them as free (cost 0).
function optimalParse(data, matches, litLen, distLen, start, end) {
  const m = end - start;
  const lc = new Float64Array(288);
  for (let s = 0; s < 288; s++) lc[s] = litLen[s] > 0 ? litLen[s] : fixedLitLen[s];
  const dc = new Float64Array(30);
  for (let s = 0; s < 30; s++) dc[s] = distLen[s] > 0 ? distLen[s] : fixedDistLen[s];
  const lenCost = new Float64Array(259);
  for (let L = 3; L <= 258; L++) {
    const c = LEN_CODE_FOR_LEN[L];
    lenCost[L] = lc[257 + c] + LEN_EXTRA[c];
  }
  const cost = new Float64Array(m + 1).fill(Infinity);
  const from = new Int32Array(m + 1);
  const oplen = new Int32Array(m + 1);
  const opdist = new Int32Array(m + 1);
  cost[0] = 0;
  const ml = matches.len, md = matches.dist;
  for (let i = 0; i < m; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const p = start + i;
    const litCost = ci + lc[data[p]];
    if (litCost < cost[i + 1]) { cost[i + 1] = litCost; from[i + 1] = i; oplen[i + 1] = 0; }
    const bl = ml[p];
    if (bl >= 3) {
      const d = md[p];
      const dcost = dc[DIST_CODE_FOR_DIST[d]] + DIST_EXTRA[DIST_CODE_FOR_DIST[d]];
      const maxL = Math.min(bl, m - i);
      let lastL = 0;
      for (let c = 0; c < 29; c++) {
        if (LEN_BASE[c] > maxL) break;
        const L = c < 28 ? Math.min(LEN_BASE[c + 1] - 1, maxL) : Math.min(258, maxL);
        if (L < 3 || L === lastL) continue;
        lastL = L;
        const nc = ci + lenCost[L] + dcost;
        if (nc < cost[i + L]) { cost[i + L] = nc; from[i + L] = i; oplen[i + L] = L; opdist[i + L] = d; }
      }
    }
  }
  const ops = [];
  let j = m;
  while (j > 0) {
    const i = from[j];
    if (oplen[j] === 0) ops.push([0, data[start + i]]);
    else ops.push([1, oplen[j], opdist[j]]);
    j = i;
  }
  ops.reverse();
  return ops;
}

function opFrequencies(ops) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (const op of ops) {
    if (op[0] === 0) litFreq[op[1]]++;
    else {
      litFreq[257 + LEN_CODE_FOR_LEN[op[1]]]++;
      distFreq[DIST_CODE_FOR_DIST[op[2]]]++;
    }
  }
  litFreq[256]++;
  return { lit: litFreq, dist: distFreq };
}

// --- Block encoders -----------------------------------------------------------
function writeOp(bw, op, litRev, litLen, distRev, distLen) {
  if (op[0] === 0) {
    bw.writeBits(litRev[op[1]], litLen[op[1]]);
  } else {
    const len = op[1], dist = op[2];
    const lc = LEN_CODE_FOR_LEN[len];
    const dc = DIST_CODE_FOR_DIST[dist];
    bw.writeBits(litRev[257 + lc], litLen[257 + lc]);
    if (LEN_EXTRA[lc] > 0) bw.writeBits(len - LEN_BASE[lc], LEN_EXTRA[lc]);
    bw.writeBits(distRev[dc], distLen[dc]);
    if (DIST_EXTRA[dc] > 0) bw.writeBits(dist - DIST_BASE[dc], DIST_EXTRA[dc]);
  }
}

function encodeFixedBlockInto(bw, ops, isFinal) {
  bw.writeBits(isFinal ? 1 : 0, 1);
  bw.writeBits(1, 2);
  const { rev: litRev } = canonicalCodes(fixedLitLen);
  const { rev: distRev } = canonicalCodes(fixedDistLen);
  for (const op of ops) writeOp(bw, op, litRev, fixedLitLen, distRev, fixedDistLen);
  bw.writeBits(litRev[256], fixedLitLen[256]);
}

// RLE-encode the literal/length + distance code lengths into code-length symbols.
function rleCodeLengths(seq) {
  const out = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); out.push([18, take - 11, 7]); r -= take; }
      while (r >= 3) { const take = Math.min(r, 10); out.push([17, take - 3, 3]); r -= take; }
      while (r > 0) { out.push([0, 0, 0]); r--; }
    } else {
      out.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); out.push([16, take - 3, 2]); r -= take; }
      while (r > 0) { out.push([v, 0, 0]); r--; }
    }
    i += run;
  }
  return out;
}

function encodeDynamicBlockInto(bw, ops, litLen, distLen, isFinal) {
  bw.writeBits(isFinal ? 1 : 0, 1);
  bw.writeBits(2, 2);
  let litCount = 257;
  for (let s = 287; s >= 257; s--) if (litLen[s] > 0) { litCount = s + 1; break; }
  let distCount = 1;
  for (let s = 29; s >= 0; s--) if (distLen[s] > 0) { distCount = s + 1; break; }
  const seq = [];
  for (let s = 0; s < litCount; s++) seq.push(litLen[s]);
  for (let s = 0; s < distCount; s++) seq.push(distLen[s]);
  const rle = rleCodeLengths(seq);
  const clFreq = new Uint32Array(19);
  for (const [sym] of rle) clFreq[sym]++;
  const clLen = huffmanLengths(clFreq, 7);
  let hclen = 4;
  for (let i = 18; i >= 4; i--) if (clLen[CL_ORDER[i]] > 0) { hclen = i + 1; break; }
  bw.writeBits(litCount - 257, 5);
  bw.writeBits(distCount - 1, 5);
  bw.writeBits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.writeBits(clLen[CL_ORDER[i]], 3);
  const { rev: clRev } = canonicalCodes(clLen);
  for (const [sym, extra, bits] of rle) {
    bw.writeBits(clRev[sym], clLen[sym]);
    if (bits > 0) bw.writeBits(extra, bits);
  }
  const { rev: litRev } = canonicalCodes(litLen);
  const { rev: distRev } = canonicalCodes(distLen);
  for (const op of ops) writeOp(bw, op, litRev, litLen, distRev, distLen);
  bw.writeBits(litRev[256], litLen[256]);
}

// --- Top level ----------------------------------------------------------------
function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function zlibWrap(deflateBytes, data) {
  const out = new Uint8Array(deflateBytes.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(deflateBytes, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}

// Optimal-parse the whole stream in blocks of blockSize; the matcher runs once
// globally, each block is parsed twice (fixed costs, then dynamic costs from the
// first parse's frequencies) and encoded with the smaller of dynamic / fixed.
function optDeflateBlocked(data, blockSize = 262144, passes = 2, prune = true) {
  const matches = findMatches(data);
  const bw = new BitWriter();
  for (let s = 0; s < data.length; s += blockSize) {
    const e = Math.min(s + blockSize, data.length);
    const isFinal = e === data.length;
    const ops1 = optimalParse(data, matches, fixedLitLen, fixedDistLen, s, e);
    const f1 = opFrequencies(ops1);
    let lit = huffmanLengths(f1.lit, 15);
    let dist = huffmanLengths(f1.dist, 15);
    let ops = ops1;
    if (passes >= 2) {
      const ops2 = optimalParse(data, matches, lit, dist, s, e);
      const f2 = opFrequencies(ops2);
      lit = huffmanLengths(f2.lit, 15);
      dist = huffmanLengths(f2.dist, 15);
      ops = ops2;
    }
    const mark = bw.mark();
    encodeDynamicBlockInto(bw, ops, lit, dist, isFinal);
    const dynLen = bw.bitLength() - mark.bits;
    bw.restore(mark);
    encodeFixedBlockInto(bw, ops, isFinal);
    const fixLen = bw.bitLength() - mark.bits;
    bw.restore(mark);
    if (dynLen <= fixLen) encodeDynamicBlockInto(bw, ops, lit, dist, isFinal);
    else encodeFixedBlockInto(bw, ops, isFinal);
  }
  return zlibWrap(bw.finish(), data);
}

function squeeze(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const raws = filterAll(form.samples, width, height, form.bpp);
    const overhead = chunkOverhead(form);
    const screened = [];
    for (const s of [0, 5, 6]) {
      const z = deflateSync(raws[s], { level: 6, memLevel: 8 });
      screened.push({ total: z.length + overhead, raw: raws[s] });
    }
    screened.sort((a, b) => a.total - b.total);
    const raw = screened[0].raw;
    // Finish: zlib 9 in four variants (memLevel 8 wins on 5/8 practice streams),
    // and the optimal-parsing deflate; keep the smallest actually produced, so the
    // choice is measured per stream.
    let z = deflateSync(raw, { level: 9, memLevel: 9 });
    const z9f = deflateSync(raw, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED });
    if (z9f.length < z.length) z = z9f;
    const z8 = deflateSync(raw, { level: 9, memLevel: 8 });
    if (z8.length < z.length) z = z8;
    const z8f = deflateSync(raw, { level: 9, memLevel: 8, strategy: constants.Z_FILTERED });
    if (z8f.length < z.length) z = z8f;
    const o = optDeflateBlocked(raw);
    if (o.length < z.length) z = o;
    const total = z.length + overhead;
    if (best === null || total < best.total) best = { total, form, zlib: z };
  }
  return pngOfForm(width, height, best.form, best.zlib);
}

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(image.rgba, image.width, image.height));
}
