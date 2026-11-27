// Optimal-parse deflate (zopfli-style, simplified), written from scratch on
// the standard library: zlib's own encoder leaves a few percent on the table
// because it commits to matches greedily; here every position's longest match
// is found with hash chains, then a shortest-path parse under Huffman-derived
// costs picks literals and matches, the costs are re-estimated from that
// parse, and the parse runs once more before emission in blocks with
// per-block dynamic Huffman tables (fixed tables when they estimate cheaper).
// Everything is deterministic: fixed chain limit, fixed candidate lengths,
// fixed block size, no clock anywhere.
const LEN_CODE = new Int32Array(259);
const LEN_EXTRA = new Int32Array(259);
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
for (let c = 0; c < 29; c++) {
  for (let l = LEN_BASE[c]; l < (c === 28 ? 259 : LEN_BASE[c + 1]); l++) {
    LEN_CODE[l] = 257 + c;
    LEN_EXTRA[l] = LEN_EXT[c];
  }
}
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function distCode(d) {
  let c = 0;
  while (c < 29 && DIST_BASE[c + 1] <= d) c++;
  return c;
}

// Huffman code lengths via boundary package-merge, limited to maxBits.
function huffmanLengths(freq, maxBits, alphabet) {
  const lengths = new Int32Array(alphabet);
  const nz = [];
  for (let i = 0; i < alphabet; i++) if (freq[i] > 0) nz.push(i);
  if (nz.length === 0) return lengths;
  if (nz.length === 1) {
    lengths[nz[0]] = 1;
    return lengths;
  }
  const fresh = () => nz.map((sym) => ({ weight: freq[sym], symbols: [sym] })).sort((a, b) => a.weight - b.weight);
  let current = fresh();
  for (let level = 1; level < maxBits; level++) {
    const packaged = [];
    for (let i = 0; i + 1 < current.length; i += 2) {
      packaged.push({ weight: current[i].weight + current[i + 1].weight, symbols: current[i].symbols.concat(current[i + 1].symbols) });
    }
    const merged = [];
    let a = 0;
    let b = 0;
    const base = fresh();
    while (a < base.length || b < packaged.length) {
      if (b >= packaged.length || (a < base.length && base[a].weight <= packaged[b].weight)) merged.push(base[a++]);
      else merged.push(packaged[b++]);
    }
    current = merged;
  }
  const take = 2 * nz.length - 2;
  for (let i = 0; i < take && i < current.length; i++) {
    for (const s of current[i].symbols) lengths[s]++;
  }
  return lengths;
}

function findMatches(data) {
  const n = data.length;
  const matchLen = new Int32Array(n);
  const matchDist = new Int32Array(n);
  const HASH_SIZE = 1 << 15;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const MAX_CHAIN = 64;
  for (let i = 0; i + 2 < n; i++) {
    const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & (HASH_SIZE - 1);
    let cand = head[h];
    let bestLen = 0;
    let bestDist = 0;
    let chain = 0;
    const maxLen = Math.min(258, n - i);
    while (cand >= 0 && chain < MAX_CHAIN) {
      const dist = i - cand;
      if (dist > 32768) break;
      if (bestLen === 0 || data[cand + bestLen] === data[i + bestLen]) {
        let l = 0;
        while (l < maxLen && data[cand + l] === data[i + l]) l++;
        if (l >= 3 && l > bestLen) {
          bestLen = l;
          bestDist = dist;
          if (l >= maxLen) break;
        }
      }
      cand = prev[cand];
      chain++;
    }
    if (bestLen >= 3) {
      matchLen[i] = bestLen;
      matchDist[i] = bestDist;
    }
    prev[i] = head[h];
    head[h] = i;
  }
  return { matchLen, matchDist };
}

const LEN_CANDIDATES = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];

function parseDP(data, matchLen, matchDist, litCost, lenCost, distCostArr) {
  const n = data.length;
  const dp = new Float64Array(n + 1);
  const choice = new Int32Array(n + 1);
  dp[n] = 0;
  for (let i = n - 1; i >= 0; i--) {
    let best = litCost[data[i]] + dp[i + 1];
    let bestLen = 1;
    const ml = matchLen[i];
    if (ml >= 3) {
      const dc = distCostArr[matchDist[i]];
      for (let ci = 0; ci < LEN_CANDIDATES.length; ci++) {
        const l = LEN_CANDIDATES[ci];
        if (l > ml) break;
        const c = lenCost[l] + dc + dp[i + l];
        if (c < best) {
          best = c;
          bestLen = l;
        }
      }
      if (ml > 10) {
        let isCandidate = false;
        for (const l of LEN_CANDIDATES) if (l === ml) isCandidate = true;
        if (!isCandidate) {
          const c = lenCost[ml] + dc + dp[i + ml];
          if (c < best) {
            best = c;
            bestLen = ml;
          }
        }
      }
    }
    dp[i] = best;
    choice[i] = bestLen;
  }
  const tokens = [];
  let i = 0;
  while (i < n) {
    const l = choice[i];
    if (l === 1) {
      tokens.push([0, data[i], 0]);
      i += 1;
    } else {
      tokens.push([1, l, matchDist[i]]);
      i += l;
    }
  }
  return tokens;
}

function tokenStats(tokens) {
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(32);
  for (const [t, a, b] of tokens) {
    if (t === 0) litFreq[a]++;
    else {
      litFreq[LEN_CODE[a]]++;
      distFreq[distCode(b)]++;
    }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}

function greedyTokens(data, matchLen, matchDist) {
  const tokens = [];
  const n = data.length;
  let i = 0;
  while (i < n) {
    if (matchLen[i] >= 3 && !(matchLen[i + 1] > matchLen[i])) {
      const l = Math.min(matchLen[i], 258);
      tokens.push([1, l, matchDist[i]]);
      i += l;
    } else {
      tokens.push([0, data[i], 0]);
      i += 1;
    }
  }
  return tokens;
}

class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  bits(value, count) {
    this.acc |= value << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  huff(code, len) {
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >>> i) & 1);
    this.bits(rev, len);
  }
  finish() {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
    return Uint8Array.from(this.bytes);
  }
}

function canonicalCodes(lengths) {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Array(maxLen + 1).fill(0);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Array(maxLen + 1).fill(0);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
  return codes;
}

const FIXED_LIT = new Int32Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST = new Int32Array(32).fill(5);
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function emitBlock(w, tokens, last) {
  const { litFreq, distFreq } = tokenStats(tokens);
  const litLenD = huffmanLengths(litFreq, 15, 288);
  const distLenD = huffmanLengths(distFreq, 15, 32);
  const est = (ll, dl) => {
    let bits = 3;
    for (const [t, a, b] of tokens) {
      if (t === 0) bits += ll[a];
      else bits += ll[LEN_CODE[a]] + LEN_EXTRA[a] + dl[distCode(b)] + DIST_EXT[distCode(b)];
    }
    return bits + ll[256];
  };
  const estFixed = est(FIXED_LIT, FIXED_DIST);
  const seq = [...litLenD.slice(0, 286), ...distLenD.slice(0, 30)];
  let hdr = 14;
  {
    let run = 0;
    for (let i = 0; i <= seq.length; i++) {
      if (i < seq.length && seq[i] === (i > 0 ? seq[i - 1] : -1)) run++;
      else {
        hdr += 8 + (run > 2 ? 8 : run * 4);
        run = 0;
      }
    }
  }
  const dynamic = est(litLenD, distLenD) + hdr < estFixed;
  const litLen = dynamic ? litLenD : FIXED_LIT;
  const distLen = dynamic ? distLenD : FIXED_DIST;
  w.bits(last ? 1 : 0, 1);
  w.bits(dynamic ? 2 : 1, 2);
  if (dynamic) {
    let hlit = 286;
    while (hlit > 257 && litLenD[hlit - 1] === 0) hlit--;
    let hdist = 30;
    while (hdist > 1 && distLenD[hdist - 1] === 0) hdist--;
    const all = [...litLenD.slice(0, hlit), ...distLenD.slice(0, hdist)];
    const rle = [];
    for (let i = 0; i < all.length;) {
      const v = all[i];
      let run = 1;
      while (i + run < all.length && all[i + run] === v) run++;
      i += run;
      if (v === 0) {
        let r = run;
        while (r >= 11) {
          const u = Math.min(r, 138);
          rle.push([18, u - 11, 7]);
          r -= u;
        }
        if (r >= 3) {
          rle.push([17, r - 3, 3]);
          r = 0;
        }
        while (r > 0) {
          rle.push([0, 0, 0]);
          r--;
        }
      } else {
        rle.push([v, 0, 0]);
        let r = run - 1;
        while (r >= 3) {
          const u = Math.min(r, 6);
          rle.push([16, u - 3, 2]);
          r -= u;
        }
        while (r > 0) {
          rle.push([v, 0, 0]);
          r--;
        }
      }
    }
    const clFreq = new Float64Array(19);
    for (const [s] of rle) clFreq[s]++;
    const clLen = huffmanLengths(clFreq, 7, 19);
    let hclen = 19;
    while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
    w.bits(hlit - 257, 5);
    w.bits(hdist - 1, 5);
    w.bits(hclen - 4, 4);
    for (let i = 0; i < hclen; i++) w.bits(clLen[CL_ORDER[i]], 3);
    const clCodes = canonicalCodes(clLen);
    for (const [s, extra, ebits] of rle) {
      w.huff(clCodes[s], clLen[s]);
      if (ebits) w.bits(extra, ebits);
    }
  }
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  for (const [t, a, b] of tokens) {
    if (t === 0) {
      w.huff(litCodes[a], litLen[a]);
    } else {
      const lc = LEN_CODE[a];
      w.huff(litCodes[lc], litLen[lc]);
      if (LEN_EXTRA[a]) w.bits(a - LEN_BASE[lc - 257], LEN_EXTRA[a]);
      const dc = distCode(b);
      w.huff(distCodes[dc], distLen[dc]);
      if (DIST_EXT[dc]) w.bits(b - DIST_BASE[dc], DIST_EXT[dc]);
    }
  }
  w.huff(litCodes[256], litLen[256]);
}

export function optDeflate(data) {
  const { matchLen, matchDist } = findMatches(data);
  let tokens = greedyTokens(data, matchLen, matchDist);
  for (let iter = 0; iter < 2; iter++) {
    const { litFreq, distFreq } = tokenStats(tokens);
    const litLen = huffmanLengths(litFreq, 15, 288);
    const distLen = huffmanLengths(distFreq, 15, 32);
    const distCostArr = new Float64Array(32769);
    for (let d = 1; d <= 32768; d++) {
      const c = distCode(d);
      distCostArr[d] = (distLen[c] === 0 ? 1e6 : distLen[c]) + DIST_EXT[c];
    }
    const litCost = new Float64Array(288);
    for (let i = 0; i < 288; i++) litCost[i] = litLen[i] === 0 ? 1e6 : litLen[i];
    const lenCost = new Float64Array(259);
    for (let l = 3; l <= 258; l++) lenCost[l] = litCost[LEN_CODE[l]] + LEN_EXTRA[l];
    tokens = parseDP(data, matchLen, matchDist, litCost, lenCost, distCostArr);
  }
  const w = new BitWriter();
  const BLOCK = 180000;
  if (tokens.length === 0) {
    w.bits(1, 1);
    w.bits(1, 2);
    const lc = canonicalCodes(FIXED_LIT);
    w.huff(lc[256], FIXED_LIT[256]);
  }
  for (let s = 0; s < tokens.length; s += BLOCK) {
    emitBlock(w, tokens.slice(s, s + BLOCK), s + BLOCK >= tokens.length);
  }
  const body = w.finish();
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  const adler = ((b << 16) | a) >>> 0;
  const out = new Uint8Array(body.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(body, 2);
  out[out.length - 4] = adler >>> 24;
  out[out.length - 3] = adler >>> 16;
  out[out.length - 2] = adler >>> 8;
  out[out.length - 1] = adler;
  return out;
}
