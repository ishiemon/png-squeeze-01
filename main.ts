// png-squeeze-01: rewrite each screenshot as the smallest lossless PNG we can
// produce with Node's standard library alone.
//
// v1 outline:
//   - decode the input PNG (colour type 6, 8 bit, non-interlaced; the general
//     filter set is implemented so any such file reads back exactly)
//   - pick a cheaper colour representation when it is lossless to do so:
//     palette (type 3) when the image holds at most 256 distinct RGBA colours,
//     grey (type 0) or grey+alpha (type 4) when every pixel has R = G = B,
//     RGB (type 2) when every pixel is opaque, else RGBA (type 6)
//   - filter every row with Paeth and deflate at zlib level 9
// Later revisions add per-row filter choice and a small deterministic search
// over filterings and deflate settings, keeping whichever is smallest.
import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { optDeflate } from './deflate.ts';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC32 (PNG chunk checksums) ----------
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = new Uint8Array(data.length + 12);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
function ihdr(width, height, colourType) {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8; // bit depth
  data[9] = colourType;
  return data;
}
const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
function pngOf(chunks) {
  let total = PNG_SIGNATURE.length;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  out.set(PNG_SIGNATURE, 0);
  let pos = PNG_SIGNATURE.length;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

// ---------- PNG decoding (input side) ----------
function paeth(left, above, upLeft) {
  const p = left + above - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - above);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return above;
  return upLeft;
}

function decodePng(bytes) {
  let width = 0;
  let height = 0;
  let colourType = 6;
  const idat = [];
  let idatLength = 0;
  let pos = 8;
  while (pos < bytes.length) {
    const length = (bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + length);
    if (type === 'IHDR') {
      width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported PNG: bit depth or interlace');
      colourType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
      idatLength += length;
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + length;
  }
  if (colourType !== 6) throw new Error(`unsupported input colour type ${colourType}`);
  const joined = new Uint8Array(idatLength);
  let offset = 0;
  for (const part of idat) {
    joined.set(part, offset);
    offset += part.length;
  }
  const raw = inflateSync(joined);
  const bpp = 4;
  const rowBytes = width * bpp;
  const rgba = new Uint8Array(rowBytes * height);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    const rowStart = y * rowBytes;
    const upStart = rowStart - rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const value = raw[src++];
      const left = x >= bpp ? rgba[rowStart + x - bpp] : 0;
      const above = y > 0 ? rgba[upStart + x] : 0;
      const upLeft = y > 0 && x >= bpp ? rgba[upStart + x - bpp] : 0;
      let recon;
      if (filter === 0) recon = value;
      else if (filter === 1) recon = value + left;
      else if (filter === 2) recon = value + above;
      else if (filter === 3) recon = value + ((left + above) >> 1);
      else if (filter === 4) recon = value + paeth(left, above, upLeft);
      else throw new Error(`bad filter ${filter}`);
      rgba[rowStart + x] = recon & 0xff;
    }
  }
  return { rgba, width, height };
}

// ---------- image analysis ----------
function analyse(rgba) {
  const colourIndex = new Map();
  const palette = [];
  const counts = [];
  let isGrey = true;
  let isOpaque = true;
  let paletteOverflow = false;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (r !== g || g !== b) isGrey = false;
    if (a !== 255) isOpaque = false;
    if (!paletteOverflow) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const index = colourIndex.get(key);
      if (index === undefined) {
        if (palette.length === 256) {
          paletteOverflow = true;
        } else {
          colourIndex.set(key, palette.length);
          palette.push(key);
          counts.push(1);
        }
      } else {
        counts[index]++;
      }
    }
  }
  return { colourIndex, palette, counts, paletteOverflow, isGrey, isOpaque };
}

// ---------- representations ----------
// Each representation is { colourType, bpp, rows } where rows holds the
// unfiltered bytes of the whole image in that representation, plus the extra
// chunks (PLTE / tRNS) it needs.
function paletteRep(rgba, pixels, order) {
  // order: palette keys in the order they should appear in PLTE.
  const indexOf = new Map();
  order.forEach((key, index) => indexOf.set(key, index));
  const rows = new Uint8Array(pixels);
  const plte = new Uint8Array(order.length * 3);
  const trns = new Uint8Array(order.length);
  let hasAlpha = false;
  order.forEach((key, index) => {
    plte[index * 3] = key >>> 24;
    plte[index * 3 + 1] = (key >>> 16) & 0xff;
    plte[index * 3 + 2] = (key >>> 8) & 0xff;
    trns[index] = key & 0xff;
    if (trns[index] !== 255) hasAlpha = true;
  });
  for (let p = 0, i = 0; p < pixels; p++, i += 4) {
    const key = ((rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3]) >>> 0;
    rows[p] = indexOf.get(key);
  }
  const extra = [['PLTE', plte]];
  if (hasAlpha) {
    // tRNS may stop after the last entry whose alpha is not 255.
    let last = trns.length - 1;
    while (last > 0 && trns[last] === 255) last--;
    extra.push(['tRNS', trns.subarray(0, last + 1)]);
  }
  return { colourType: 3, bpp: 1, rows, extra };
}

function buildRepresentations(rgba, width, height, info) {
  const reps = [];
  const pixels = width * height;
  if (!info.paletteOverflow) {
    reps.push(paletteRep(rgba, pixels, info.palette));
    // A second palette ordered by frequency: the commonest colours get the
    // smallest indices, which filter and deflate differently. Kept as its own
    // candidate; the search below keeps whichever writes fewer bytes.
    const byFrequency = info.palette
      .map((key, index) => [key, info.counts[index]])
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .map((pair) => pair[0]);
    if (byFrequency.some((key, index) => key !== info.palette[index])) {
      reps.push(paletteRep(rgba, pixels, byFrequency));
    }
  }
  if (info.isGrey && info.isOpaque) {
    const rows = new Uint8Array(pixels);
    for (let p = 0, i = 0; p < pixels; p++, i += 4) rows[p] = rgba[i];
    reps.push({ colourType: 0, bpp: 1, rows, extra: [] });
  } else if (info.isGrey) {
    const rows = new Uint8Array(pixels * 2);
    for (let p = 0, i = 0, j = 0; p < pixels; p++, i += 4, j += 2) {
      rows[j] = rgba[i];
      rows[j + 1] = rgba[i + 3];
    }
    reps.push({ colourType: 4, bpp: 2, rows, extra: [] });
  }
  if (info.isOpaque && !info.isGrey) {
    const rows = new Uint8Array(pixels * 3);
    for (let p = 0, i = 0, j = 0; p < pixels; p++, i += 4, j += 3) {
      rows[j] = rgba[i];
      rows[j + 1] = rgba[i + 1];
      rows[j + 2] = rgba[i + 2];
    }
    reps.push({ colourType: 2, bpp: 3, rows, extra: [] });
  }
  if (!info.isOpaque || reps.length === 0) {
    reps.push({ colourType: 6, bpp: 4, rows: rgba, extra: [] });
  }
  return reps;
}

// ---------- filtering ----------
function filterRow(filter, rows, rowStart, rowBytes, upStart, out, outPos, bpp) {
  for (let x = 0; x < rowBytes; x++) {
    const value = rows[rowStart + x];
    const left = x >= bpp ? rows[rowStart + x - bpp] : 0;
    const above = upStart >= 0 ? rows[upStart + x] : 0;
    const upLeft = upStart >= 0 && x >= bpp ? rows[upStart + x - bpp] : 0;
    let predictor = 0;
    if (filter === 1) predictor = left;
    else if (filter === 2) predictor = above;
    else if (filter === 3) predictor = (left + above) >> 1;
    else if (filter === 4) predictor = paeth(left, above, upLeft);
    out[outPos + x] = (value - predictor) & 0xff;
  }
}

function filterAll(rep, width, height, filter) {
  const rowBytes = width * rep.bpp;
  const out = new Uint8Array((rowBytes + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowBytes;
    const outPos = y * (rowBytes + 1);
    out[outPos] = filter;
    filterRow(filter, rep.rows, rowStart, rowBytes, y > 0 ? rowStart - rowBytes : -1, out, outPos + 1, rep.bpp);
  }
  return out;
}

// Per-row choice by MSAD: for each row, filter it all five ways into a
// scratch buffer and keep the one whose residuals, read as signed bytes,
// have the smallest sum of absolute values.
function filterMsad(rep, width, height) {
  const rowBytes = width * rep.bpp;
  const out = new Uint8Array((rowBytes + 1) * height);
  const scratch = new Uint8Array(rowBytes);
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowBytes;
    const upStart = y > 0 ? rowStart - rowBytes : -1;
    const outPos = y * (rowBytes + 1);
    let bestFilter = 0;
    let bestScore = Infinity;
    for (let filter = 0; filter <= 4; filter++) {
      filterRow(filter, rep.rows, rowStart, rowBytes, upStart, scratch, 0, rep.bpp);
      let score = 0;
      for (let x = 0; x < rowBytes; x++) {
        const v = scratch[x];
        score += v < 128 ? v : 256 - v;
      }
      if (score < bestScore) {
        bestScore = score;
        bestFilter = filter;
      }
    }
    out[outPos] = bestFilter;
    filterRow(bestFilter, rep.rows, rowStart, rowBytes, upStart, out, outPos + 1, rep.bpp);
  }
  return out;
}

// ---------- encode ----------
// A small, fixed (therefore deterministic) search: two filterings of each
// representation, each deflated under a few zlib settings. Bigger inputs get
// fewer settings so the whole set stays well inside the time budget.
function assemble(rep, width, height, compressed) {
  const chunks = [chunk('IHDR', ihdr(width, height, rep.colourType))];
  for (const [type, data] of rep.extra) chunks.push(chunk(type, data));
  chunks.push(chunk('IDAT', compressed));
  chunks.push(chunk('IEND', new Uint8Array(0)));
  return pngOf(chunks);
}

function encode(rep, width, height, filtered, strategy) {
  const compressed = deflateSync(filtered, { level: 9, strategy, memLevel: 9 });
  return assemble(rep, width, height, new Uint8Array(compressed));
}

function squeeze(image) {
  const info = analyse(image.rgba);
  const reps = buildRepresentations(image.rgba, image.width, image.height, info);
  let best = null;
  let bestRep = null;
  let bestFiltered = null;
  const consider = (png, rep, filtered) => {
    if (best === null || png.length < best.length) {
      best = png;
      bestRep = rep;
      bestFiltered = filtered;
    }
  };
  for (const rep of reps) {
    const msad = filterMsad(rep, image.width, image.height);
    const small = msad.length <= 500000;
    const strategies = small ? [0, 1, 4] : [0, 1];
    for (const strategy of strategies) consider(encode(rep, image.width, image.height, msad, strategy), rep, msad);
    const paeth = filterAll(rep, image.width, image.height, 4);
    consider(encode(rep, image.width, image.height, paeth, 0), rep, paeth);
    if (small) consider(encode(rep, image.width, image.height, paeth, 1), rep, paeth);
  }
  // Final pass: run the optimal-parse deflater (deflate.ts) over the winning
  // filtered stream and keep it when it writes fewer bytes, as it usually
  // does by a few percent. It can never make the answer larger.
  const opt = assemble(bestRep, image.width, image.height, optDeflate(bestFiltered));
  if (opt.length < best.length) best = opt;
  return best;
}

// ---------- main ----------
for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const out = squeeze(image);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
}
