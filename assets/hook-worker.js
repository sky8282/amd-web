'use strict';

const MAX_KEYS = 16;
const MAX_REUSABLE_BUF = 4 * 1024 * 1024;
const PREFETCH_KEY_HEX = '32b8ade1769e26b1ffb8986352793fc6';
const PREFETCH_IV_HEX = '01fd9a7b55fb7021ec2a7421e38a21f7';
const HAS_SUBTLE = !!(typeof self !== 'undefined' && self.crypto && self.crypto.subtle);

let wasmPromise = null;
let keyIvPtr = 0;
let scratchPtr = 0;
let scratchCap = 0;

let scratchPacked = new Uint8Array(0);
let scratchBusy = false;
const sharedPadIn = new Uint8Array(16);

const cbcsCache = new Map();
let fixedCbcsSpec = null;
let file = null;

const MESSAGES = {
  zh: {
    wasm: '加载 cbcs.wasm 失败（HTTP {0}）',
    noKey: '缺少 CBCS 解密密钥',
    badKey: '解析 CBCS 密钥失败：{0}',
    decrypt: 'WASM 解密失败',
    write: '写入 OPFS 不完整（{0}/{1}）',
  },
  en: {
    wasm: 'Failed to load cbcs.wasm (HTTP {0})',
    noKey: 'Missing CBCS decryption key',
    badKey: 'Failed to parse CBCS key: {0}',
    decrypt: 'WASM decryption failed',
    write: 'Incomplete OPFS write ({0}/{1})',
  },
};
let lang = 'zh';

function msg(key, ...args) {
  return (MESSAGES[lang] || MESSAGES.zh)[key].replace(/\{(\d)\}/g, (_, i) => args[i]);
}

// ==================== AES-128 单块前向加密（仅用于构造 Web Crypto PKCS#7 尾块） ====================

const SBOX = new Uint8Array(256);
const RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36];

(function initSbox() {
  function gfMul(a, b) {
    let p = 0;
    for (let i = 0; i < 8; i++) {
      if (b & 1) p ^= a;
      const hi = a & 0x80;
      a = (a << 1) & 0xff;
      if (hi) a ^= 0x1b;
      b >>= 1;
    }
    return p;
  }
  const exp = new Uint8Array(512);
  const log = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i++) {
    exp[i] = x;
    exp[i + 255] = x;
    log[x] = i;
    x = gfMul(x, 3);
  }
  for (let i = 0; i < 256; i++) {
    const inv = i === 0 ? 0 : exp[255 - log[i]];
    SBOX[i] =
      inv ^
      (((inv << 1) | (inv >>> 7)) & 0xff) ^
      (((inv << 2) | (inv >>> 6)) & 0xff) ^
      (((inv << 3) | (inv >>> 5)) & 0xff) ^
      (((inv << 4) | (inv >>> 4)) & 0xff) ^
      0x63;
  }
})();

function expandEncKey128(key) {
  const rk = new Uint8Array(176);
  rk.set(key, 0);
  for (let i = 16, r = 0; i < 176; i += 4) {
    let t0 = rk[i - 4];
    let t1 = rk[i - 3];
    let t2 = rk[i - 2];
    let t3 = rk[i - 1];
    if ((i & 15) === 0) {
      const tmp = t0;
      t0 = SBOX[t1] ^ RCON[r++];
      t1 = SBOX[t2];
      t2 = SBOX[t3];
      t3 = SBOX[tmp];
    }
    rk[i] = rk[i - 16] ^ t0;
    rk[i + 1] = rk[i - 15] ^ t1;
    rk[i + 2] = rk[i - 14] ^ t2;
    rk[i + 3] = rk[i - 13] ^ t3;
  }
  return rk;
}

function xtime(v) {
  return ((v << 1) ^ (v & 0x80 ? 0x1b : 0)) & 0xff;
}

function aes128EncryptBlock(inp, rk, dst, dstOff) {
  let s0 = inp[0] ^ rk[0], s1 = inp[1] ^ rk[1], s2 = inp[2] ^ rk[2], s3 = inp[3] ^ rk[3];
  let s4 = inp[4] ^ rk[4], s5 = inp[5] ^ rk[5], s6 = inp[6] ^ rk[6], s7 = inp[7] ^ rk[7];
  let s8 = inp[8] ^ rk[8], s9 = inp[9] ^ rk[9], s10 = inp[10] ^ rk[10], s11 = inp[11] ^ rk[11];
  let s12 = inp[12] ^ rk[12], s13 = inp[13] ^ rk[13], s14 = inp[14] ^ rk[14], s15 = inp[15] ^ rk[15];

  for (let k = 16; k < 160; k += 16) {
    const a0 = SBOX[s0], a1 = SBOX[s5], a2 = SBOX[s10], a3 = SBOX[s15];
    const a4 = SBOX[s4], a5 = SBOX[s9], a6 = SBOX[s14], a7 = SBOX[s3];
    const a8 = SBOX[s8], a9 = SBOX[s13], a10 = SBOX[s2], a11 = SBOX[s7];
    const a12 = SBOX[s12], a13 = SBOX[s1], a14 = SBOX[s6], a15 = SBOX[s11];

    let t = a0 ^ a1 ^ a2 ^ a3;
    s0 = a0 ^ t ^ xtime(a0 ^ a1) ^ rk[k];
    s1 = a1 ^ t ^ xtime(a1 ^ a2) ^ rk[k + 1];
    s2 = a2 ^ t ^ xtime(a2 ^ a3) ^ rk[k + 2];
    s3 = a3 ^ t ^ xtime(a3 ^ a0) ^ rk[k + 3];

    t = a4 ^ a5 ^ a6 ^ a7;
    s4 = a4 ^ t ^ xtime(a4 ^ a5) ^ rk[k + 4];
    s5 = a5 ^ t ^ xtime(a5 ^ a6) ^ rk[k + 5];
    s6 = a6 ^ t ^ xtime(a6 ^ a7) ^ rk[k + 6];
    s7 = a7 ^ t ^ xtime(a7 ^ a4) ^ rk[k + 7];

    t = a8 ^ a9 ^ a10 ^ a11;
    s8 = a8 ^ t ^ xtime(a8 ^ a9) ^ rk[k + 8];
    s9 = a9 ^ t ^ xtime(a9 ^ a10) ^ rk[k + 9];
    s10 = a10 ^ t ^ xtime(a10 ^ a11) ^ rk[k + 10];
    s11 = a11 ^ t ^ xtime(a11 ^ a8) ^ rk[k + 11];

    t = a12 ^ a13 ^ a14 ^ a15;
    s12 = a12 ^ t ^ xtime(a12 ^ a13) ^ rk[k + 12];
    s13 = a13 ^ t ^ xtime(a13 ^ a14) ^ rk[k + 13];
    s14 = a14 ^ t ^ xtime(a14 ^ a15) ^ rk[k + 14];
    s15 = a15 ^ t ^ xtime(a15 ^ a12) ^ rk[k + 15];
  }

  dst[dstOff] = SBOX[s0] ^ rk[160];
  dst[dstOff + 1] = SBOX[s5] ^ rk[161];
  dst[dstOff + 2] = SBOX[s10] ^ rk[162];
  dst[dstOff + 3] = SBOX[s15] ^ rk[163];
  dst[dstOff + 4] = SBOX[s4] ^ rk[164];
  dst[dstOff + 5] = SBOX[s9] ^ rk[165];
  dst[dstOff + 6] = SBOX[s14] ^ rk[166];
  dst[dstOff + 7] = SBOX[s3] ^ rk[167];
  dst[dstOff + 8] = SBOX[s8] ^ rk[168];
  dst[dstOff + 9] = SBOX[s13] ^ rk[169];
  dst[dstOff + 10] = SBOX[s2] ^ rk[170];
  dst[dstOff + 11] = SBOX[s7] ^ rk[171];
  dst[dstOff + 12] = SBOX[s12] ^ rk[172];
  dst[dstOff + 13] = SBOX[s1] ^ rk[173];
  dst[dstOff + 14] = SBOX[s6] ^ rk[174];
  dst[dstOff + 15] = SBOX[s11] ^ rk[175];
}

// ==================== fMP4 Box 解析、原地修补与硬件批解 ====================

function readU16(b, o) {
  return (b[o] << 8) | b[o + 1];
}

function readU32(b, o) {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

function readI32(b, o) {
  return (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3];
}

function writeU32(b, o, v) {
  b[o] = (v >>> 24) & 0xff;
  b[o + 1] = (v >>> 16) & 0xff;
  b[o + 2] = (v >>> 8) & 0xff;
  b[o + 3] = v & 0xff;
}

function writeFourCC(b, off, cc) {
  b[off] = cc.charCodeAt(0);
  b[off + 1] = cc.charCodeAt(1);
  b[off + 2] = cc.charCodeAt(2);
  b[off + 3] = cc.charCodeAt(3);
}

function readBoxHeader(b, pos, end) {
  if (pos + 8 > end) return null;
  let size = readU32(b, pos);
  const type = String.fromCharCode(b[pos + 4], b[pos + 5], b[pos + 6], b[pos + 7]);
  let hdr = 8;
  if (size === 1) {
    if (pos + 16 > end) return null;
    size = readU32(b, pos + 8) * 4294967296 + readU32(b, pos + 12);
    hdr = 16;
  } else if (size === 0) {
    size = end - pos;
  }
  if (size < hdr || pos + size > end) return null;
  return { start: pos, dataStart: pos + hdr, end: pos + size, size, type };
}

function patchSampleEntryInPlace(bytes, entryBox) {
  let childOffset = 28;
  if (entryBox.type === 'encv') {
    childOffset = 78;
  } else if (entryBox.dataStart + 10 <= entryBox.end) {
    const version = readU16(bytes, entryBox.dataStart + 8);
    if (version === 1) childOffset = 44;
    else if (version === 2) childOffset = 64;
  }

  let pos = entryBox.dataStart + childOffset;
  let origFormat = null;

  while (pos + 8 <= entryBox.end) {
    const child = readBoxHeader(bytes, pos, entryBox.end);
    if (!child) break;
    if (child.type === 'sinf') {
      let sp = child.dataStart;
      while (sp + 8 <= child.end) {
        const sb = readBoxHeader(bytes, sp, child.end);
        if (!sb) break;
        if (sb.type === 'frma' && sb.dataStart + 4 <= sb.end) {
          origFormat = String.fromCharCode(
            bytes[sb.dataStart],
            bytes[sb.dataStart + 1],
            bytes[sb.dataStart + 2],
            bytes[sb.dataStart + 3]
          );
          break;
        }
        sp = sb.end;
      }
      writeFourCC(bytes, child.start + 4, 'free');
    }
    pos = child.end;
  }

  if (origFormat) {
    writeFourCC(bytes, entryBox.start + 4, origFormat);
  }
}

function patchInitContainerInPlace(bytes, start, end) {
  let pos = start;
  while (pos + 8 <= end) {
    const box = readBoxHeader(bytes, pos, end);
    if (!box) break;
    if (box.type === 'pssh') {
      writeFourCC(bytes, box.start + 4, 'free');
    } else if ((box.type === 'sbgp' || box.type === 'sgpd') && box.dataStart + 8 <= box.end) {
      const gt = String.fromCharCode(
        bytes[box.dataStart + 4],
        bytes[box.dataStart + 5],
        bytes[box.dataStart + 6],
        bytes[box.dataStart + 7]
      );
      if (gt === 'seig' || gt === 'seam') {
        writeFourCC(bytes, box.start + 4, 'free');
      }
    } else if (box.type === 'stsd' && box.dataStart + 8 <= box.end) {
      const entryCount = readU32(bytes, box.dataStart + 4);
      let ep = box.dataStart + 8;
      for (let i = 0; i < entryCount && ep + 8 <= box.end; i++) {
        const eb = readBoxHeader(bytes, ep, box.end);
        if (!eb) break;
        if (eb.type === 'enca' || eb.type === 'encv') {
          patchSampleEntryInPlace(bytes, eb);
        }
        ep = eb.end;
      }
    } else if (
      box.type === 'moov' ||
      box.type === 'trak' ||
      box.type === 'mdia' ||
      box.type === 'minf' ||
      box.type === 'stbl'
    ) {
      patchInitContainerInPlace(bytes, box.dataStart, box.end);
    }
    pos = box.end;
  }
}

function patchMoofTfhd(bytes, moof, totalDelta, forceSDI = true) {
  if (totalDelta === 0 && !forceSDI) return;
  let pos = moof.dataStart;
  while (pos + 8 <= moof.end) {
    const child = readBoxHeader(bytes, pos, moof.end);
    if (!child) break;
    if (child.type === 'traf') {
      let tp = child.dataStart;
      while (tp + 8 <= child.end) {
        const tb = readBoxHeader(bytes, tp, child.end);
        if (!tb) break;
        if (tb.type === 'tfhd' && tb.dataStart + 8 <= tb.end) {
          const flags = readU32(bytes, tb.dataStart) & 0xffffff;
          if (flags & 0x000001) {
            const pOff = tb.dataStart + 8;
            if (totalDelta !== 0 && pOff + 8 <= tb.end) {
              const val = readU32(bytes, pOff) * 4294967296 + readU32(bytes, pOff + 4) + totalDelta;
              writeU32(bytes, pOff, Math.floor(val / 4294967296) >>> 0);
              writeU32(bytes, pOff + 4, val >>> 0);
            }
            if (forceSDI && (flags & 0x000002) && pOff + 12 <= tb.end) {
              writeU32(bytes, pOff + 8, 1);
            }
          } else if (forceSDI && (flags & 0x000002) && tb.dataStart + 12 <= tb.end) {
            writeU32(bytes, tb.dataStart + 8, 1);
          }
        }
        tp = tb.end;
      }
    }
    pos = child.end;
  }
}

function parseSencBox(b, dataStart, end) {
  if (dataStart + 8 > end) return null;
  const flags = readU32(b, dataStart) & 0xffffff;
  const sampleCount = readU32(b, dataStart + 4);
  const hasSubsamples = (flags & 0x02) !== 0;
  const bodyStart = dataStart + 8;
  const bodyLen = end - bodyStart;

  if (sampleCount === 0) return [];

  let ivSize = 0;
  if (!hasSubsamples) {
    if (bodyLen === 0) ivSize = 0;
    else if (bodyLen === sampleCount * 16) ivSize = 16;
    else if (bodyLen === sampleCount * 8) ivSize = 8;
    else return null;
  } else {
    let matched = -1;
    for (const cand of [0, 16, 8]) {
      let p = bodyStart;
      let ok = true;
      for (let i = 0; i < sampleCount; i++) {
        p += cand;
        if (p + 2 > end) { ok = false; break; }
        const subCount = readU16(b, p);
        p += 2 + subCount * 6;
        if (p > end) { ok = false; break; }
      }
      if (ok && p === end) {
        matched = cand;
        break;
      }
    }
    if (matched < 0) return null;
    ivSize = matched;
  }

  const entries = new Array(sampleCount);
  let p = bodyStart;
  for (let i = 0; i < sampleCount; i++) {
    let iv = null;
    if (ivSize > 0) {
      iv = new Uint8Array(16);
      iv.set(b.subarray(p, p + ivSize), 0);
      p += ivSize;
    }
    let subsamples = null;
    if (hasSubsamples) {
      const subCount = readU16(b, p);
      p += 2;
      subsamples = new Array(subCount);
      for (let j = 0; j < subCount; j++) {
        const clear = readU16(b, p);
        const enc = readU32(b, p + 2);
        p += 6;
        subsamples[j] = [clear, enc];
      }
    }
    entries[i] = { iv, subsamples };
  }
  return entries;
}

function parseSgpdSeig(b, dataStart, end) {
  if (dataStart + 8 > end) return null;
  if (
    b[dataStart + 4] !== 0x73 ||
    b[dataStart + 5] !== 0x65 ||
    b[dataStart + 6] !== 0x69 ||
    b[dataStart + 7] !== 0x67
  ) return null;
  const ver = b[dataStart];
  let c = dataStart + 8;
  let defaultLen = 0;
  if (ver >= 1) {
    if (c + 4 > end) return null;
    defaultLen = readU32(b, c);
    c += 4;
  }
  if (ver >= 2) {
    if (c + 4 > end) return null;
    c += 4;
  }
  if (c + 4 > end) return null;
  const count = readU32(b, c);
  c += 4;
  const entries = [];
  for (let i = 0; i < count; i++) {
    let dLen = 0;
    if (ver >= 1) {
      if (defaultLen === 0) {
        if (c + 4 > end) break;
        dLen = readU32(b, c);
        c += 4;
      } else {
        dLen = defaultLen;
      }
    } else {
      if (c + 20 > end) break;
      dLen = 20;
      if (b[c + 2] !== 0 && b[c + 3] === 0 && c + 21 <= end) {
        dLen = 21 + b[c + 20];
      }
    }
    if (dLen < 0 || c + dLen > end) break;
    let isProtected = 0;
    let constantIV = null;
    if (dLen >= 20) {
      isProtected = b[c + 2];
      const ivSize = b[c + 3];
      if (isProtected !== 0 && ivSize === 0 && dLen >= 21) {
        const cLen = b[c + 20];
        if (cLen > 0 && 21 + cLen <= dLen) {
          constantIV = new Uint8Array(16);
          const n = cLen > 16 ? 16 : cLen;
          constantIV.set(b.subarray(c + 21, c + 21 + n), 0);
        }
      }
    }
    entries.push({ isProtected, constantIV });
    c += dLen;
  }
  return entries;
}

function parseSbgpSeig(b, dataStart, end) {
  if (dataStart + 8 > end) return null;
  if (
    b[dataStart + 4] !== 0x73 ||
    b[dataStart + 5] !== 0x65 ||
    b[dataStart + 6] !== 0x69 ||
    b[dataStart + 7] !== 0x67
  ) return null;
  const ver = b[dataStart];
  let c = dataStart + 8;
  if (ver === 1) {
    if (c + 4 > end) return null;
    c += 4;
  }
  if (c + 4 > end) return null;
  const count = readU32(b, c);
  c += 4;
  const runs = [];
  for (let i = 0; i < count && c + 8 <= end; i++) {
    runs.push({ count: readU32(b, c), index: readU32(b, c + 4) });
    c += 8;
  }
  return runs;
}

function resolveSampleSeig(runs, fragSeig, sampleIdx) {
  if (!runs || runs.length === 0 || !fragSeig || fragSeig.length === 0) return null;
  let pos = 0;
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    const next = pos + r.count;
    if (sampleIdx < next) {
      if (r.index === 0) return null;
      const idx = r.index > 0x10000 ? (r.index - 0x10001) : (r.index - 1);
      if (idx >= 0 && idx < fragSeig.length) return fragSeig[idx];
      return null;
    }
    pos = next;
  }
  return null;
}

function collectFmp4Plan(bytes, spec) {
  const ranges = [];
  const encBoxes = [];
  const moofs = [];
  let totalBytes = 0;
  let pos = 0;
  let pendingMoof = null;

  while (pos + 8 <= bytes.length) {
    const box = readBoxHeader(bytes, pos, bytes.length);
    if (!box) break;

    if (box.type === 'moof') {
      moofs.push(box);
      pendingMoof = box;
    } else if (box.type === 'mdat' && pendingMoof) {
      const moof = pendingMoof;
      pendingMoof = null;
      let mdatCursor = box.dataStart;
      let mp = moof.dataStart;

      while (mp + 8 <= moof.end) {
        const child = readBoxHeader(bytes, mp, moof.end);
        if (!child) break;

        if (child.type === 'traf') {
          let defaultSampleSize = 0;
          const truns = [];
          let sencEntries = null;
          let sbgpRuns = null;
          let fragSeig = null;
          let tp = child.dataStart;

          while (tp + 8 <= child.end) {
            const tb = readBoxHeader(bytes, tp, child.end);
            if (!tb) break;

            if (tb.type === 'tfhd' && tb.dataStart + 8 <= tb.end) {
              const flags = readU32(bytes, tb.dataStart) & 0xffffff;
              let c = tb.dataStart + 8;
              if (flags & 0x000001) c += 8;
              if (flags & 0x000002) c += 4;
              if (flags & 0x000008) c += 4;
              if ((flags & 0x000010) && c + 4 <= tb.end) {
                defaultSampleSize = readU32(bytes, c);
              }
            } else if (tb.type === 'trun' && tb.dataStart + 8 <= tb.end) {
              const flags = readU32(bytes, tb.dataStart) & 0xffffff;
              const count = readU32(bytes, tb.dataStart + 4);
              let c = tb.dataStart + 8;
              let hasDataOffset = false;
              let dataOffset = 0;
              if ((flags & 0x000001) && c + 4 <= tb.end) {
                hasDataOffset = true;
                dataOffset = readI32(bytes, c);
                c += 4;
              }
              if (flags & 0x000004) c += 4;
              const hasDur = (flags & 0x000100) !== 0;
              const hasSize = (flags & 0x000200) !== 0;
              const hasFlags = (flags & 0x000400) !== 0;
              const hasCto = (flags & 0x000800) !== 0;
              const sizes = new Uint32Array(count);
              for (let i = 0; i < count; i++) {
                if (hasDur) c += 4;
                if (hasSize) {
                  if (c + 4 > tb.end) break;
                  sizes[i] = readU32(bytes, c);
                  c += 4;
                } else {
                  sizes[i] = defaultSampleSize;
                }
                if (hasFlags) c += 4;
                if (hasCto) c += 4;
              }
              truns.push({ hasDataOffset, dataOffset, sizes });
            } else if (tb.type === 'senc') {
              sencEntries = parseSencBox(bytes, tb.dataStart, tb.end);
              encBoxes.push(tb);
            } else if (tb.type === 'saiz' || tb.type === 'saio') {
              encBoxes.push(tb);
            } else if (tb.type === 'sbgp' && tb.dataStart + 8 <= tb.end) {
              const gt = String.fromCharCode(
                bytes[tb.dataStart + 4],
                bytes[tb.dataStart + 5],
                bytes[tb.dataStart + 6],
                bytes[tb.dataStart + 7]
              );
              if (gt === 'seig') {
                sbgpRuns = parseSbgpSeig(bytes, tb.dataStart, tb.end);
                encBoxes.push(tb);
              } else if (gt === 'seam') {
                encBoxes.push(tb);
              }
            } else if (tb.type === 'sgpd' && tb.dataStart + 8 <= tb.end) {
              const gt = String.fromCharCode(
                bytes[tb.dataStart + 4],
                bytes[tb.dataStart + 5],
                bytes[tb.dataStart + 6],
                bytes[tb.dataStart + 7]
              );
              if (gt === 'seig') {
                fragSeig = parseSgpdSeig(bytes, tb.dataStart, tb.end);
                encBoxes.push(tb);
              } else if (gt === 'seam') {
                encBoxes.push(tb);
              }
            } else if (tb.type === 'uuid' && tb.dataStart + 16 <= tb.end) {
              if (
                bytes[tb.dataStart] === 0xa2 &&
                bytes[tb.dataStart + 1] === 0x39 &&
                bytes[tb.dataStart + 2] === 0x4f &&
                bytes[tb.dataStart + 3] === 0x52
              ) {
                sencEntries = parseSencBox(bytes, tb.dataStart + 16, tb.end);
                encBoxes.push(tb);
              }
            }
            tp = tb.end;
          }

          let sampleIdx = 0;
          for (const trun of truns) {
            let cursor = mdatCursor;
            if (trun.hasDataOffset) {
              const cand = moof.start + trun.dataOffset;
              if (cand >= box.dataStart && cand <= box.end) {
                cursor = cand;
              }
            }
            for (let i = 0; i < trun.sizes.length; i++) {
              const sz = trun.sizes[i];
              if (cursor + sz > box.end) break;
              let sampleEncrypted = true;
              let sampleIv = spec.iv;
              const se = resolveSampleSeig(sbgpRuns, fragSeig, sampleIdx);
              if (se) {
                if (se.isProtected === 0) {
                  sampleEncrypted = false;
                } else if (se.constantIV) {
                  sampleIv = se.constantIV;
                }
              }
              if (sampleEncrypted) {
                const entry = sencEntries && sampleIdx < sencEntries.length ? sencEntries[sampleIdx] : null;
                if (entry && entry.iv) sampleIv = entry.iv;
                if (entry && entry.subsamples !== null) {
                  let subPos = cursor;
                  for (let j = 0; j < entry.subsamples.length; j++) {
                    const clearBytes = entry.subsamples[j][0];
                    const encBytes = entry.subsamples[j][1];
                    subPos += clearBytes;
                    const fullLen = encBytes & ~15;
                    if (fullLen >= 16 && subPos + encBytes <= cursor + sz) {
                      ranges.push({ start: subPos, len: fullLen, iv: sampleIv });
                      totalBytes += fullLen;
                    }
                    subPos += encBytes;
                  }
                } else {
                  const fullLen = sz & ~15;
                  if (fullLen >= 16) {
                    ranges.push({ start: cursor, len: fullLen, iv: sampleIv });
                    totalBytes += fullLen;
                  }
                }
              }
              cursor += sz;
              sampleIdx++;
            }
            mdatCursor = cursor;
          }
        }
        mp = child.end;
      }
    }
    pos = box.end;
  }

  return { ranges, encBoxes, moofs, totalBytes };
}

async function decryptRangesHardware(bytes, ranges, totalBytes, spec) {
  if (totalBytes < 16 || !spec.cryptoKeyPromise) return false;
  const cryptoKey = await spec.cryptoKeyPromise;
  if (!cryptoKey) return false;

  const need = totalBytes + 16;
  const useScratch = !scratchBusy && need <= MAX_REUSABLE_BUF;
  let packed;
  let padIn;
  if (useScratch) {
    scratchBusy = true;
    if (scratchPacked.byteLength < need) {
      scratchPacked = new Uint8Array(need);
    }
    packed = scratchPacked;
    padIn = sharedPadIn;
  } else {
    packed = new Uint8Array(need);
    padIn = new Uint8Array(16);
  }

  try {
    let pOff = 0;
    for (let i = 0; i < ranges.length; i++) {
      const r = ranges[i];
      packed.set(bytes.subarray(r.start, r.start + r.len), pOff);
      pOff += r.len;
    }

    const lastCtOff = totalBytes - 16;
    for (let i = 0; i < 16; i++) {
      padIn[i] = packed[lastCtOff + i] ^ 0x10;
    }
    aes128EncryptBlock(padIn, spec.encRk, packed, totalBytes);

    const plainBuf = await self.crypto.subtle.decrypt(
      { name: 'AES-CBC', iv: ranges[0].iv },
      cryptoKey,
      packed.subarray(0, need)
    );
    const plain = new Uint8Array(plainBuf);

    pOff = 0;
    for (let i = 0; i < ranges.length; i++) {
      const r = ranges[i];
      const len = r.len;
      const dst = r.start;
      if (i > 0) {
        const iv = r.iv;
        const prevCtOff = pOff - 16;
        for (let b = 0; b < 16; b++) {
          bytes[dst + b] = plain[pOff + b] ^ packed[prevCtOff + b] ^ iv[b];
        }
        if (len > 16) {
          bytes.set(plain.subarray(pOff + 16, pOff + len), dst + 16);
        }
      } else {
        bytes.set(plain.subarray(pOff, pOff + len), dst);
      }
      pOff += len;
    }
    return true;
  } catch {
    return false;
  } finally {
    if (useScratch) scratchBusy = false;
  }
}

// ==================== cbcs.wasm 兜底引擎（按需懒加载） ====================

function loadWasm() {
  if (!wasmPromise) {
    wasmPromise = (async () => {
      const wasmUrl = (self.location && self.location.origin && self.location.origin !== 'null')
        ? (self.location.origin + '/assets/cbcs.wasm?v=0.2')
        : '/assets/cbcs.wasm?v=0.2';
      const res = await fetch(wasmUrl);
      if (!res.ok) throw new Error(msg('wasm', res.status));
      const { instance } = await WebAssembly.instantiate(await res.arrayBuffer(), {});
      const w = instance.exports;
      keyIvPtr = w.cbcs_alloc(32);
      scratchPtr = 0;
      scratchCap = 0;
      return w;
    })();
    wasmPromise.catch(() => { wasmPromise = null; });
  }
  return wasmPromise;
}

function runInWasm(w, bytes, fn) {
  const len = bytes.length;
  if (len === 0) return;

  let ptr;
  let tempAlloc = false;
  if (len <= MAX_REUSABLE_BUF) {
    if (len > scratchCap) {
      if (scratchPtr) w.cbcs_free(scratchPtr, scratchCap);
      scratchPtr = w.cbcs_alloc(len);
      scratchCap = len;
    }
    ptr = scratchPtr;
  } else {
    ptr = w.cbcs_alloc(len);
    tempAlloc = true;
  }

  try {
    new Uint8Array(w.memory.buffer, ptr, len).set(bytes);
    const ok = fn(ptr, len);
    if (!ok) throw new Error(msg('decrypt'));
    bytes.set(new Uint8Array(w.memory.buffer, ptr, len));
  } finally {
    if (tempAlloc) w.cbcs_free(ptr, len);
  }
}

// ==================== 密钥解析与主入口 ====================

function decodeBase64Bytes(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim().replace(/[\s\r\n]+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!s) return null;
  while (s.length % 4 !== 0) s += '=';
  try {
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function parseReg32(raw) {
  if (raw === undefined || raw === null) return 0;
  if (typeof raw === 'number') return raw >>> 0;
  const s = String(raw).trim().replace(/^0x/i, '');
  if (!s) return 0;
  try {
    return Number(BigInt('0x' + s) & 0xffffffffn) >>> 0;
  } catch {
    return 0;
  }
}

function decode16Bytes(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const clean = trimmed.replace(/^0x/i, '');
  if (clean.length === 32 && /^[0-9a-fA-F]+$/.test(clean)) {
    const out = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
      out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }
  const bytes = decodeBase64Bytes(trimmed);
  return bytes && bytes.length === 16 ? bytes : null;
}

function buildCbcsSpec(keyBytes, ivBytes, crypt = 0, skip = 0) {
  const cryptoKeyPromise = HAS_SUBTLE
    ? self.crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']).catch(() => null)
    : null;
  return {
    mode: 'cbcs',
    key: keyBytes,
    iv: ivBytes,
    encRk: HAS_SUBTLE ? expandEncKey128(keyBytes) : null,
    cryptoKeyPromise,
    crypt,
    skip,
  };
}

function getFixedCbcsSpec() {
  if (!fixedCbcsSpec) {
    fixedCbcsSpec = buildCbcsSpec(decode16Bytes(PREFETCH_KEY_HEX), decode16Bytes(PREFETCH_IV_HEX), 0, 0);
  }
  return fixedCbcsSpec;
}

function putSpecCache(key, spec) {
  cbcsCache.set(key, spec);
  if (cbcsCache.size > MAX_KEYS) {
    const oldestKey = cbcsCache.keys().next().value;
    const evicted = cbcsCache.get(oldestKey);
    cbcsCache.delete(oldestKey);
    if (evicted && evicted.wasmHandle && wasmPromise) {
      wasmPromise.then((w) => {
        if (w && w.lite_free_template) w.lite_free_template(evicted.wasmHandle);
      }).catch(() => {});
    }
  }
}

function getCbcsSpec(key, template) {
  if (key === 'fixed') return getFixedCbcsSpec();
  const cached = cbcsCache.get(key);
  if (cached) return cached;
  if (!template) throw new Error(msg('noKey'));

  let obj = template;
  if (typeof template === 'string') {
    try {
      obj = JSON.parse(template.trim());
    } catch {
      throw new Error(msg('badKey', '响应不是合法 JSON'));
    }
  }
  if (obj && typeof obj === 'object' && obj.data && typeof obj.data === 'object') {
    obj = obj.data;
  }
  if (!obj || typeof obj !== 'object') {
    throw new Error(msg('badKey', '响应格式无效'));
  }

  if (obj.mode === 'lite' || (typeof obj.ctx === 'string' && typeof obj.state === 'string')) {
    const ctxBytes = decodeBase64Bytes(obj.ctx);
    if (!ctxBytes || ctxBytes.length < 0x8000) {
      throw new Error(msg('badKey', 'Lite ctx 长度不足'));
    }
    const stateBytes = decodeBase64Bytes(obj.state);
    if (!stateBytes || stateBytes.length < 0x2000) {
      throw new Error(msg('badKey', 'Lite state 长度不足'));
    }
    const spec = {
      mode: 'lite',
      ctxBytes,
      stateBytes,
      rcx: parseReg32(obj.rcx),
      rax: parseReg32(obj.rax),
      rdx: parseReg32(obj.rdx),
      r9: parseReg32(obj.r9),
      rbp: parseReg32(obj.rbp),
      wasmHandle: 0,
    };
    putSpecCache(key, spec);
    return spec;
  }

  const keyBytes = decode16Bytes(obj.key || obj.aesKey || obj.aes_key);
  if (!keyBytes || keyBytes.length !== 16) {
    throw new Error(msg('badKey', 'key 必须为 16 字节'));
  }
  const rawIv = obj.iv || obj.aesIv || obj.aes_iv;
  const ivBytes = rawIv ? decode16Bytes(rawIv) : new Uint8Array(16);
  if (!ivBytes || ivBytes.length !== 16) {
    throw new Error(msg('badKey', 'iv 必须为 16 字节'));
  }

  const spec = buildCbcsSpec(
    keyBytes,
    ivBytes,
    Number.isInteger(obj.crypt) ? obj.crypt : 0,
    Number.isInteger(obj.skip) ? obj.skip : 0
  );
  putSpecCache(key, spec);
  return spec;
}

function ensureLiteWasmHandle(w, spec) {
  if (spec.wasmHandle) return spec.wasmHandle;
  const ctxPtr = w.cbcs_alloc(spec.ctxBytes.length);
  const statePtr = w.cbcs_alloc(spec.stateBytes.length);
  try {
    new Uint8Array(w.memory.buffer, ctxPtr, spec.ctxBytes.length).set(spec.ctxBytes);
    new Uint8Array(w.memory.buffer, statePtr, spec.stateBytes.length).set(spec.stateBytes);
    const handle = w.lite_create_template(
      ctxPtr,
      spec.ctxBytes.length,
      statePtr,
      spec.stateBytes.length,
      spec.rcx,
      spec.rax,
      spec.rdx,
      spec.r9,
      spec.rbp
    );
    if (!handle) throw new Error(msg('badKey', '初始化 Lite 模板失败'));
    spec.wasmHandle = handle;
    return handle;
  } finally {
    w.cbcs_free(ctxPtr, spec.ctxBytes.length);
    w.cbcs_free(statePtr, spec.stateBytes.length);
  }
}

const ALAC_CHANNEL_ELEM_TAGS = [
  null,
  [0],
  [1],
  [0, 1],
  [0, 1, 0],
  [0, 1, 1],
  [0, 1, 1, 3],
  [0, 1, 1, 0, 3],
  [0, 1, 1, 1, 3],
];

const alacDecoderCache = new Map();

class AlacBitReader {
  constructor(buf) {
    this.buf = buf;
    this.bitPos = 0;
    this.maxBit = buf.length * 8;
  }

  bitsLeft() {
    return this.bitPos >= this.maxBit ? 0 : (this.maxBit - this.bitPos);
  }

  peek32(n) {
    if (n <= 0) return 0;
    let val = 0;
    let pos = this.bitPos;
    let rem = n;
    const buf = this.buf;
    const len = buf.length;
    while (rem > 0) {
      const byteIdx = pos >>> 3;
      const bitOff = pos & 7;
      let take = 8 - bitOff;
      if (take > rem) take = rem;
      const b = byteIdx < len ? buf[byteIdx] : 0;
      const shift = 8 - bitOff - take;
      const mask = (1 << take) - 1;
      val = ((val << take) | ((b >>> shift) & mask)) >>> 0;
      pos += take;
      rem -= take;
    }
    return val >>> 0;
  }

  read(n) {
    const v = this.peek32(n);
    this.bitPos += n;
    return v;
  }

  advance(n) {
    this.bitPos += n;
  }

  alignByte() {
    const rem = this.bitPos & 7;
    if (rem !== 0) this.bitPos += 8 - rem;
  }

  dynGet(m, k, maxBits) {
    const top9 = this.peek32(9);
    const inv = (~top9) & 0x1ff;
    const prefix = inv === 0 ? 9 : (Math.clz32(inv) - 23);
    if (prefix < 9) {
      this.bitPos += prefix + 1;
      if (m <= 1 || k <= 1) return prefix >>> 0;
      const extra = this.peek32(k);
      if (extra > 1) {
        this.bitPos += k;
        return (Math.imul(prefix, m) + extra - 1) >>> 0;
      }
      this.bitPos += k - 1;
      return Math.imul(prefix, m) >>> 0;
    }
    this.bitPos += 9;
    return this.read(maxBits);
  }
}

function alacSignExtend32(val, nBits) {
  if (nBits === 0 || nBits >= 32) return val | 0;
  const shift = 32 - nBits;
  return (val << shift) >> shift;
}

function alacSignOfInt(v) {
  return v > 0 ? 1 : (v < 0 ? -1 : 0);
}

function alacDynDecompValidate(r, pb, mbInit, kb, bitSize, numSamples) {
  let mb = mbInit >>> 0;
  let zmode = 0;
  let c = 0;
  let hitFFmpegBug = false;
  while (c < numSamples) {
    if (r.bitPos >= r.maxBit) return -1;
    const m = mb >>> 9;
    let k = (31 - Math.clz32((m + 3) >>> 0)) >>> 0;
    if (k > kb) k = kb;
    const mEff = ((1 << k) - 1) >>> 0;
    const n = r.dynGet(mEff, k, bitSize);
    const ndecode = (n + zmode) >>> 0;
    c++;
    if (zmode !== 0 && n === 0xffff && c < numSamples) {
      hitFFmpegBug = true;
    }
    if (n > 0xffff) {
      mb = 0xffff;
    } else {
      mb = (Math.imul(pb, ndecode) + mb - (Math.imul(pb, mb) >>> 9)) >>> 0;
    }
    zmode = 0;
    if (((mb << 2) >>> 0) < 512 && c < numSamples) {
      zmode = 1;
      let kz = (Math.clz32(mb) - 24 + ((mb + 16) >>> 6)) | 0;
      if (kz > kb) kz = kb;
      if (kz < 0) kz = 0;
      const mz = (((1 << kz) - 1) & 0xffff) >>> 0;
      const run = r.dynGet(mz, kz, 16);
      if (run > numSamples - c) return -1;
      c += run;
      if (run >= 65535) zmode = 0;
      mb = 0;
    }
  }
  if (r.bitPos > r.maxBit) return -1;
  return hitFFmpegBug ? 1 : 0;
}

function alacDynDecompTolerant(r, pb, mbInit, kb, bitSize, out, numSamples) {
  let mb = mbInit >>> 0;
  let zmode = 0;
  let c = 0;
  while (c < numSamples) {
    if (r.bitPos >= r.maxBit) {
      for (let j = c; j < numSamples; j++) out[j] = 0;
      return false;
    }
    const m = mb >>> 9;
    let k = (31 - Math.clz32((m + 3) >>> 0)) >>> 0;
    if (k > kb) k = kb;
    const mEff = ((1 << k) - 1) >>> 0;
    const n = r.dynGet(mEff, k, bitSize);
    const ndecode = (n + zmode) >>> 0;
    out[c++] = ((ndecode >>> 1) ^ -(ndecode & 1)) | 0;
    if (n > 0xffff) {
      mb = 0xffff;
    } else {
      mb = (Math.imul(pb, ndecode) + mb - (Math.imul(pb, mb) >>> 9)) >>> 0;
    }
    zmode = 0;
    if (((mb << 2) >>> 0) < 512 && c < numSamples) {
      zmode = 1;
      let kz = (Math.clz32(mb) - 24 + ((mb + 16) >>> 6)) | 0;
      if (kz > kb) kz = kb;
      if (kz < 0) kz = 0;
      const mz = (((1 << kz) - 1) & 0xffff) >>> 0;
      const run = r.dynGet(mz, kz, 16);
      if (run > numSamples - c) {
        for (let j = c; j < numSamples; j++) out[j] = 0;
        return false;
      }
      for (let j = 0; j < run; j++) out[c++] = 0;
      if (run >= 65535) zmode = 0;
      mb = 0;
    }
  }
  return r.bitPos <= r.maxBit;
}

function alacUnpcBlock(pc1, out, num, coefs, numActive, chanBits, denShift) {
  if (num === 0) return;
  out[0] = pc1[0];
  if (numActive === 0) {
    if (pc1 !== out) {
      for (let j = 1; j < num; j++) out[j] = pc1[j];
    }
    return;
  }
  if (numActive === 31) {
    let prev = out[0];
    for (let j = 1; j < num; j++) {
      prev = alacSignExtend32((pc1[j] + prev) | 0, chanBits);
      out[j] = prev;
    }
    return;
  }
  const lim = numActive + 1 > num ? num : (numActive + 1);
  for (let j = 1; j < lim; j++) {
    out[j] = alacSignExtend32((pc1[j] + out[j - 1]) | 0, chanBits);
  }
  const denHalf = denShift > 0 ? (1 << (denShift - 1)) : 0;
  for (let j = numActive + 1; j < num; j++) {
    const top = out[j - numActive - 1];
    let sum1 = denHalf;
    for (let k = 0; k < numActive; k++) {
      sum1 = (sum1 + Math.imul((out[j - 1 - k] - top) | 0, coefs[k])) | 0;
    }
    let del = pc1[j];
    let del0 = del;
    const sg = alacSignOfInt(del);
    del = (del + top + (sum1 >> denShift)) | 0;
    out[j] = alacSignExtend32(del, chanBits);
    if (sg > 0) {
      for (let k = numActive - 1; k >= 0; k--) {
        const dd = (top - out[j - 1 - k]) | 0;
        const sgn = alacSignOfInt(dd);
        coefs[k] = (coefs[k] - sgn) | 0;
        del0 = (del0 - Math.imul(numActive - k, Math.imul(sgn, dd) >> denShift)) | 0;
        if (del0 <= 0) break;
      }
    } else if (sg < 0) {
      for (let k = numActive - 1; k >= 0; k--) {
        const dd = (top - out[j - 1 - k]) | 0;
        const sgn = alacSignOfInt(dd);
        coefs[k] = (coefs[k] + sgn) | 0;
        del0 = (del0 - Math.imul(numActive - k, Math.imul(-sgn, dd) >> denShift)) | 0;
        if (del0 >= 0) break;
      }
    }
  }
}

class AlacDecoder {
  constructor(cookie) {
    this.frameLength = readU32(cookie, 0);
    this.compatVer = cookie[4];
    this.bitDepth = cookie[5];
    this.pb = cookie[6];
    this.mb = cookie[7];
    this.kb = cookie[8];
    this.channels = cookie[9];
    this.sampleRate = readU32(cookie, 20);
    this.predBuf = new Int32Array(this.frameLength);
    this.mixBufU = new Int32Array(this.frameLength);
    this.mixBufV = new Int32Array(this.frameLength);
    this.shiftBufU = new Uint16Array(this.frameLength);
    this.shiftBufV = new Uint16Array(this.frameLength);
    this.coefsU = new Int16Array(32);
    this.coefsV = new Int16Array(32);
    this.channelBuf = Array.from({ length: this.channels }, () => new Int32Array(this.frameLength));
  }

  validatePacketStrict(packet) {
    if (!packet || packet.length === 0) return -1;
    const r = new AlacBitReader(packet);
    let chIdx = 0;
    let outSamples = -1;
    let hitFFmpegBug = false;
    const bd = this.bitDepth;

    while (true) {
      if (r.bitsLeft() < 3) return -1;
      const tag = r.read(3);
      if (tag === 7) {
        if (r.bitsLeft() > 8) return -1;
        break;
      }
      if (tag === 0 || tag === 3) {
        if (chIdx >= this.channels || r.bitsLeft() < 20) return -1;
        r.read(4);
        if (r.read(12) !== 0) return -1;
        const partial = r.read(1);
        const bytesShifted = r.read(2);
        const escape = r.read(1);
        if (bytesShifted === 3) return -1;
        const shift = bytesShifted * 8;
        if (shift >= bd) return -1;
        let numSamples = this.frameLength;
        if (partial !== 0) {
          if (r.bitsLeft() < 32) return -1;
          numSamples = r.read(32);
        }
        if (numSamples <= 0 || numSamples > this.frameLength) return -1;
        if (outSamples < 0) outSamples = numSamples;
        else if (outSamples !== numSamples) return -1;

        if (escape === 0) {
          if (r.bitsLeft() < 32) return -1;
          r.read(16);
          r.read(8);
          const pbFactorU = r.read(3);
          const numU = r.read(5);
          if (r.bitsLeft() < numU * 16) return -1;
          r.advance(numU * 16);
          if (bytesShifted !== 0) {
            if (r.bitsLeft() < numSamples * shift) return -1;
            r.advance(numSamples * shift);
          }
          const chanBits = bd - shift;
          const pbLocal = (this.pb * pbFactorU) >>> 2;
          const st = alacDynDecompValidate(r, pbLocal, this.mb, this.kb, chanBits, numSamples);
          if (st < 0) return -1;
          if (st > 0) hitFFmpegBug = true;
        } else {
          if (r.bitsLeft() < numSamples * bd) return -1;
          r.advance(numSamples * bd);
        }
        chIdx++;
      } else if (tag === 1) {
        if (chIdx + 1 >= this.channels || r.bitsLeft() < 20) return -1;
        r.read(4);
        if (r.read(12) !== 0) return -1;
        const partial = r.read(1);
        const bytesShifted = r.read(2);
        const escape = r.read(1);
        if (bytesShifted === 3) return -1;
        const shift = bytesShifted * 8;
        if (shift >= bd) return -1;
        let numSamples = this.frameLength;
        if (partial !== 0) {
          if (r.bitsLeft() < 32) return -1;
          numSamples = r.read(32);
        }
        if (numSamples <= 0 || numSamples > this.frameLength) return -1;
        if (outSamples < 0) outSamples = numSamples;
        else if (outSamples !== numSamples) return -1;

        if (escape === 0) {
          if (r.bitsLeft() < 32) return -1;
          r.read(16);
          r.read(8);
          const pbFactorU = r.read(3);
          const numU = r.read(5);
          if (r.bitsLeft() < numU * 16 + 16) return -1;
          r.advance(numU * 16);
          r.read(8);
          const pbFactorV = r.read(3);
          const numV = r.read(5);
          if (r.bitsLeft() < numV * 16) return -1;
          r.advance(numV * 16);
          if (bytesShifted !== 0) {
            if (r.bitsLeft() < numSamples * 2 * shift) return -1;
            r.advance(numSamples * 2 * shift);
          }
          let chanBits = bd - shift + 1;
          if (chanBits > 32) chanBits = 32;
          const pbU = (this.pb * pbFactorU) >>> 2;
          const stU = alacDynDecompValidate(r, pbU, this.mb, this.kb, chanBits, numSamples);
          if (stU < 0) return -1;
          if (stU > 0) hitFFmpegBug = true;
          const pbV = (this.pb * pbFactorV) >>> 2;
          const stV = alacDynDecompValidate(r, pbV, this.mb, this.kb, chanBits, numSamples);
          if (stV < 0) return -1;
          if (stV > 0) hitFFmpegBug = true;
        } else {
          if (r.bitsLeft() < numSamples * 2 * bd) return -1;
          r.advance(numSamples * 2 * bd);
        }
        chIdx += 2;
      } else if (tag === 4) {
        if (r.bitsLeft() < 13) return -1;
        r.read(4);
        const align = r.read(1);
        let cnt = r.read(8);
        if (cnt === 255) {
          if (r.bitsLeft() < 8) return -1;
          cnt += r.read(8);
        }
        if (align !== 0) r.alignByte();
        if (r.bitsLeft() < cnt * 8) return -1;
        r.advance(cnt * 8);
      } else if (tag === 6) {
        if (r.bitsLeft() < 4) return -1;
        let cnt = r.read(4);
        if (cnt === 15) {
          if (r.bitsLeft() < 8) return -1;
          cnt += r.read(8) - 1;
        }
        if (r.bitsLeft() < cnt * 8) return -1;
        r.advance(cnt * 8);
      } else {
        return -1;
      }
    }
    if (chIdx !== this.channels || outSamples <= 0) return -1;
    return hitFFmpegBug ? 1 : 0;
  }

  decodePacketTolerant(packet, expectedSamples) {
    let expSamples = expectedSamples;
    if (expSamples <= 0 || expSamples > this.frameLength) expSamples = this.frameLength;
    for (let c = 0; c < this.channels; c++) {
      this.channelBuf[c].fill(0, 0, expSamples);
    }
    if (!packet || packet.length === 0) return expSamples;

    const r = new AlacBitReader(packet);
    let chIdx = 0;
    let outSamples = -1;
    const bd = this.bitDepth;

    while (chIdx < this.channels) {
      if (r.bitsLeft() < 3) break;
      const tag = r.read(3);
      if (tag === 7) break;

      if (tag === 0 || tag === 3) {
        if (r.bitsLeft() < 20) break;
        r.read(4);
        if (r.read(12) !== 0) break;
        const partial = r.read(1);
        const bytesShifted = r.read(2);
        const escape = r.read(1);
        if (bytesShifted === 3 || bytesShifted * 8 >= bd) break;
        const shift = bytesShifted * 8;
        let numSamples = this.frameLength;
        if (partial !== 0) {
          if (r.bitsLeft() < 32) break;
          numSamples = r.read(32);
        }
        if (numSamples <= 0 || numSamples > this.frameLength) break;
        if (outSamples < 0) outSamples = numSamples;
        else if (outSamples !== numSamples) break;

        const chOut = this.channelBuf[chIdx];
        if (escape === 0) {
          if (r.bitsLeft() < 32) break;
          r.read(16);
          const modeU = r.read(4);
          const denShiftU = r.read(4);
          const pbFactorU = r.read(3);
          const numU = r.read(5);
          if (r.bitsLeft() < numU * 16) break;
          for (let i = 0; i < numU; i++) this.coefsU[i] = (r.read(16) << 16) >> 16;
          if (bytesShifted !== 0) {
            if (r.bitsLeft() < numSamples * shift) break;
            for (let i = 0; i < numSamples; i++) this.shiftBufU[i] = r.read(shift);
          }
          const chanBits = bd - shift;
          const pbLocal = (this.pb * pbFactorU) >>> 2;
          alacDynDecompTolerant(r, pbLocal, this.mb, this.kb, chanBits, this.predBuf, numSamples);
          if (modeU === 0) {
            alacUnpcBlock(this.predBuf, this.mixBufU, numSamples, this.coefsU, numU, chanBits, denShiftU);
          } else {
            alacUnpcBlock(this.predBuf, this.predBuf, numSamples, null, 31, chanBits, 0);
            alacUnpcBlock(this.predBuf, this.mixBufU, numSamples, this.coefsU, numU, chanBits, denShiftU);
          }
          if (bytesShifted !== 0) {
            for (let i = 0; i < numSamples; i++) {
              chOut[i] = alacSignExtend32(((this.mixBufU[i] << shift) | this.shiftBufU[i]) | 0, bd);
            }
          } else {
            for (let i = 0; i < numSamples; i++) {
              chOut[i] = alacSignExtend32(this.mixBufU[i], bd);
            }
          }
        } else {
          for (let i = 0; i < numSamples; i++) {
            chOut[i] = r.bitsLeft() < bd ? 0 : alacSignExtend32(r.read(bd) | 0, bd);
          }
        }
        chIdx++;
      } else if (tag === 1) {
        if (chIdx + 1 >= this.channels || r.bitsLeft() < 20) break;
        r.read(4);
        if (r.read(12) !== 0) break;
        const partial = r.read(1);
        const bytesShifted = r.read(2);
        const escape = r.read(1);
        if (bytesShifted === 3 || bytesShifted * 8 >= bd) break;
        const shift = bytesShifted * 8;
        let numSamples = this.frameLength;
        if (partial !== 0) {
          if (r.bitsLeft() < 32) break;
          numSamples = r.read(32);
        }
        if (numSamples <= 0 || numSamples > this.frameLength) break;
        if (outSamples < 0) outSamples = numSamples;
        else if (outSamples !== numSamples) break;

        const chL = this.channelBuf[chIdx];
        const chR = this.channelBuf[chIdx + 1];
        if (escape === 0) {
          if (r.bitsLeft() < 32) break;
          const mixBits = r.read(8);
          const mixRes = r.read(8);
          const modeU = r.read(4);
          const denShiftU = r.read(4);
          const pbFactorU = r.read(3);
          const numU = r.read(5);
          if (r.bitsLeft() < numU * 16 + 16) break;
          for (let i = 0; i < numU; i++) this.coefsU[i] = (r.read(16) << 16) >> 16;
          const modeV = r.read(4);
          const denShiftV = r.read(4);
          const pbFactorV = r.read(3);
          const numV = r.read(5);
          if (r.bitsLeft() < numV * 16) break;
          for (let i = 0; i < numV; i++) this.coefsV[i] = (r.read(16) << 16) >> 16;
          if (bytesShifted !== 0) {
            if (r.bitsLeft() < numSamples * 2 * shift) break;
            for (let i = 0; i < numSamples; i++) {
              this.shiftBufU[i] = r.read(shift);
              this.shiftBufV[i] = r.read(shift);
            }
          }
          let chanBits = bd - shift + 1;
          if (chanBits > 32) chanBits = 32;
          const pbU = (this.pb * pbFactorU) >>> 2;
          const okU = alacDynDecompTolerant(r, pbU, this.mb, this.kb, chanBits, this.predBuf, numSamples);
          if (modeU === 0) {
            alacUnpcBlock(this.predBuf, this.mixBufU, numSamples, this.coefsU, numU, chanBits, denShiftU);
          } else {
            alacUnpcBlock(this.predBuf, this.predBuf, numSamples, null, 31, chanBits, 0);
            alacUnpcBlock(this.predBuf, this.mixBufU, numSamples, this.coefsU, numU, chanBits, denShiftU);
          }
          if (okU) {
            const pbV = (this.pb * pbFactorV) >>> 2;
            alacDynDecompTolerant(r, pbV, this.mb, this.kb, chanBits, this.predBuf, numSamples);
            if (modeV === 0) {
              alacUnpcBlock(this.predBuf, this.mixBufV, numSamples, this.coefsV, numV, chanBits, denShiftV);
            } else {
              alacUnpcBlock(this.predBuf, this.predBuf, numSamples, null, 31, chanBits, 0);
              alacUnpcBlock(this.predBuf, this.mixBufV, numSamples, this.coefsV, numV, chanBits, denShiftV);
            }
          } else {
            this.mixBufV.fill(0, 0, numSamples);
          }

          if (mixRes !== 0) {
            for (let i = 0; i < numSamples; i++) {
              const u = this.mixBufU[i];
              const v = this.mixBufV[i];
              let l = (u + v - (Math.imul(mixRes, v) >> mixBits)) | 0;
              let rr = (l - v) | 0;
              if (bytesShifted !== 0) {
                l = ((l << shift) | this.shiftBufU[i]) | 0;
                rr = ((rr << shift) | this.shiftBufV[i]) | 0;
              }
              chL[i] = alacSignExtend32(l, bd);
              chR[i] = alacSignExtend32(rr, bd);
            }
          } else {
            for (let i = 0; i < numSamples; i++) {
              let l = this.mixBufU[i];
              let rr = this.mixBufV[i];
              if (bytesShifted !== 0) {
                l = ((l << shift) | this.shiftBufU[i]) | 0;
                rr = ((rr << shift) | this.shiftBufV[i]) | 0;
              }
              chL[i] = alacSignExtend32(l, bd);
              chR[i] = alacSignExtend32(rr, bd);
            }
          }
        } else {
          for (let i = 0; i < numSamples; i++) {
            if (r.bitsLeft() < 2 * bd) {
              chL[i] = 0;
              chR[i] = 0;
              continue;
            }
            chL[i] = alacSignExtend32(r.read(bd) | 0, bd);
            chR[i] = alacSignExtend32(r.read(bd) | 0, bd);
          }
        }
        chIdx += 2;
      } else if (tag === 4) {
        if (r.bitsLeft() < 13) break;
        r.read(4);
        const align = r.read(1);
        let cnt = r.read(8);
        if (cnt === 255) {
          if (r.bitsLeft() < 8) break;
          cnt += r.read(8);
        }
        if (align !== 0) r.alignByte();
        if (r.bitsLeft() < cnt * 8) break;
        r.advance(cnt * 8);
      } else if (tag === 6) {
        if (r.bitsLeft() < 4) break;
        let cnt = r.read(4);
        if (cnt === 15) {
          if (r.bitsLeft() < 8) break;
          cnt += r.read(8) - 1;
        }
        if (r.bitsLeft() < cnt * 8) break;
        r.advance(cnt * 8);
      } else {
        break;
      }
    }
    return outSamples > 0 ? outSamples : expSamples;
  }
}

function getAlacDecoder(cookie) {
  if (!cookie || cookie.length < 24) return null;
  const key = Array.from(cookie.subarray(0, 24)).join(',');
  let dec = alacDecoderCache.get(key);
  if (dec) return dec;
  const frameLen = readU32(cookie, 0);
  const compatVer = cookie[4];
  const bitDepth = cookie[5];
  const channels = cookie[9];
  const sampleRate = readU32(cookie, 20);
  if (
    compatVer !== 0 ||
    (bitDepth !== 16 && bitDepth !== 20 && bitDepth !== 24 && bitDepth !== 32) ||
    channels < 1 || channels > 8 ||
    frameLen === 0 || frameLen > 65535 ||
    sampleRate === 0 || sampleRate > 655350
  ) {
    return null;
  }
  dec = new AlacDecoder(cookie);
  alacDecoderCache.set(key, dec);
  if (alacDecoderCache.size > 8) {
    alacDecoderCache.delete(alacDecoderCache.keys().next().value);
  }
  return dec;
}

function encodeAlacEscapePacket(alacInfo, channels, numSamples) {
  if (!alacInfo || alacInfo.channels < 1 || alacInfo.channels > 8 || numSamples <= 0 || numSamples > alacInfo.frameLength) {
    return null;
  }
  const elems = ALAC_CHANNEL_ELEM_TAGS[alacInfo.channels];
  if (!elems || !channels || channels.length < alacInfo.channels) return null;
  const bd = alacInfo.bitDepth;
  const partial = numSamples !== alacInfo.frameLength ? 1 : 0;
  const estBits = elems.length * (23 + partial * 32) + numSamples * alacInfo.channels * bd + 3;
  const out = new Uint8Array((estBits + 7) >> 3);
  let byteIdx = 0;
  let cur = 0;
  let bitCnt = 0;
  const writeBits = (val, n) => {
    const u = val >>> 0;
    for (let i = n - 1; i >= 0; i--) {
      cur = (cur << 1) | ((u >>> i) & 1);
      bitCnt++;
      if (bitCnt === 8) {
        out[byteIdx++] = cur;
        cur = 0;
        bitCnt = 0;
      }
    }
  };
  const instCount = new Uint32Array(8);
  let chIdx = 0;
  for (let e = 0; e < elems.length; e++) {
    const tag = elems[e];
    const inst = instCount[tag]++;
    writeBits(tag, 3);
    writeBits(inst, 4);
    writeBits(0, 12);
    writeBits(partial, 1);
    writeBits(0, 2);
    writeBits(1, 1);
    if (partial !== 0) writeBits(numSamples, 32);
    if (tag === 1) {
      const chL = channels[chIdx];
      const chR = channels[chIdx + 1];
      for (let i = 0; i < numSamples; i++) {
        writeBits(chL[i], bd);
        writeBits(chR[i], bd);
      }
      chIdx += 2;
    } else {
      const ch = channels[chIdx];
      for (let i = 0; i < numSamples; i++) {
        writeBits(ch[i], bd);
      }
      chIdx++;
    }
  }
  writeBits(7, 3);
  if (bitCnt > 0) {
    out[byteIdx++] = cur << (8 - bitCnt);
  }
  return byteIdx === out.length ? out : out.subarray(0, byteIdx);
}

function repairAlacSampleInPlace(bytes, cursor, sz, alacInfo) {
  if (!alacInfo || sz < 4 || (alacInfo.channels !== 1 && alacInfo.channels !== 2)) return false;
  const expectedTag = alacInfo.channels === 1 ? 0 : 1;
  if (((bytes[cursor] >> 5) & 7) !== expectedTag) return false;
  if ((bytes[cursor] & 0x01) !== 0 || bytes[cursor + 1] !== 0 || (bytes[cursor + 2] & 0xec) !== 0) return false;
  if ((bytes[cursor + 2] & 0x02) === 0) return false;

  const hasSize = (bytes[cursor + 2] & 0x10) !== 0;
  let samples = alacInfo.frameLength;
  let headerBits = 23;
  if (hasSize) {
    if (sz < 7) return false;
    samples = ((((bytes[cursor + 2] & 1) << 31) >>> 0) +
      ((bytes[cursor + 3] << 23) >>> 0) +
      (bytes[cursor + 4] << 15) +
      (bytes[cursor + 5] << 7) +
      (bytes[cursor + 6] >>> 1)) >>> 0;
    headerBits = 55;
    if (samples === 0 || samples > alacInfo.frameLength) return false;
  }
  const endBit = headerBits + samples * alacInfo.channels * alacInfo.bitDepth;
  const lenWithEnd = (endBit + 10) >> 3;
  if (sz !== lenWithEnd) return false;

  let needPatch = false;
  for (let b = 0; b < 3; b++) {
    const bit = endBit + b;
    if ((bytes[cursor + (bit >> 3)] & (0x80 >> (bit & 7))) === 0) {
      needPatch = true;
      break;
    }
  }
  const totalBits = sz << 3;
  if (!needPatch) {
    for (let bit = endBit + 3; bit < totalBits; bit++) {
      if ((bytes[cursor + (bit >> 3)] & (0x80 >> (bit & 7))) !== 0) {
        needPatch = true;
        break;
      }
    }
  }
  if (!needPatch) return false;

  for (let b = 0; b < 3; b++) {
    const bit = endBit + b;
    bytes[cursor + (bit >> 3)] |= 0x80 >> (bit & 7);
  }
  for (let bit = endBit + 3; bit < totalBits; bit++) {
    bytes[cursor + (bit >> 3)] &= ~(0x80 >> (bit & 7));
  }
  return true;
}

function analyzeAlacMoofMdat(bytes, moof, mdat, alacInfo, dec) {
  let maxPktSz = 0;
  const reps = [];
  const trunOffsets = [];
  let mdatCursor = mdat.dataStart;
  let mp = moof.dataStart;

  while (mp + 8 <= moof.end) {
    const child = readBoxHeader(bytes, mp, moof.end);
    if (!child) break;
    if (child.type === 'traf') {
      let defaultSampleDuration = 0;
      let defaultSampleSize = 0;
      let tfhdDefSizeOff = -1;
      const truns = [];
      let tp = child.dataStart;

      while (tp + 8 <= child.end) {
        const tb = readBoxHeader(bytes, tp, child.end);
        if (!tb) break;
        if (tb.type === 'tfhd' && tb.dataStart + 8 <= tb.end) {
          const flags = readU32(bytes, tb.dataStart) & 0xffffff;
          let c = tb.dataStart + 8;
          if (flags & 0x000001) c += 8;
          if (flags & 0x000002) c += 4;
          if ((flags & 0x000008) && c + 4 <= tb.end) {
            defaultSampleDuration = readU32(bytes, c);
            c += 4;
          }
          if ((flags & 0x000010) && c + 4 <= tb.end) {
            tfhdDefSizeOff = c;
            defaultSampleSize = readU32(bytes, c);
          }
        } else if (tb.type === 'trun' && tb.dataStart + 8 <= tb.end) {
          const flags = readU32(bytes, tb.dataStart) & 0xffffff;
          const count = readU32(bytes, tb.dataStart + 4);
          let c = tb.dataStart + 8;
          let hasDataOffset = false;
          let dataOffset = 0;
          let dataOffsetOff = -1;
          if ((flags & 0x000001) && c + 4 <= tb.end) {
            hasDataOffset = true;
            dataOffsetOff = c;
            dataOffset = readI32(bytes, c);
            c += 4;
          }
          if (flags & 0x000004) c += 4;
          const hasDur = (flags & 0x000100) !== 0;
          const hasSize = (flags & 0x000200) !== 0;
          const hasFlags = (flags & 0x000400) !== 0;
          const hasCto = (flags & 0x000800) !== 0;
          const sizes = [];
          const sizeOffs = [];
          const durs = [];
          for (let i = 0; i < count; i++) {
            let dur = defaultSampleDuration;
            if (hasDur) {
              if (c + 4 > tb.end) break;
              dur = readU32(bytes, c);
              c += 4;
            }
            if (hasSize) {
              if (c + 4 > tb.end) break;
              sizeOffs.push(c);
              sizes.push(readU32(bytes, c));
              c += 4;
            } else {
              sizeOffs.push(-1);
              sizes.push(defaultSampleSize);
            }
            durs.push(dur);
            if (hasFlags) c += 4;
            if (hasCto) c += 4;
          }
          truns.push({ hasDataOffset, dataOffset, dataOffsetOff, sizes, sizeOffs, durs });
        }
        tp = tb.end;
      }

      for (let t = 0; t < truns.length; t++) {
        const trun = truns[t];
        let cursor = mdatCursor;
        if (trun.hasDataOffset) {
          const cand = moof.start + trun.dataOffset;
          if (cand >= mdat.dataStart && cand <= mdat.end) cursor = cand;
          if (trun.dataOffsetOff >= 0) {
            trunOffsets.push({ dataOffsetOff: trun.dataOffsetOff, startCursor: cursor });
          }
        }
        for (let i = 0; i < trun.sizes.length; i++) {
          const sz = trun.sizes[i];
          if (sz < 0 || cursor + sz > mdat.end) break;
          repairAlacSampleInPlace(bytes, cursor, sz, alacInfo);
          if (dec) {
            const pkt = bytes.subarray(cursor, cursor + sz);
            if (dec.validatePacketStrict(pkt) !== 0) {
              let sizeOff = trun.sizeOffs[i];
              if (sizeOff < 0 && trun.sizes.length === 1 && tfhdDefSizeOff >= 0) {
                sizeOff = tfhdDefSizeOff;
              }
              if (sizeOff >= 0) {
                let expectedSamples = trun.durs[i];
                if (expectedSamples <= 0 || expectedSamples > alacInfo.frameLength) {
                  expectedSamples = alacInfo.frameLength;
                }
                const nSamples = dec.decodePacketTolerant(pkt, expectedSamples);
                const newPkt = encodeAlacEscapePacket(alacInfo, dec.channelBuf, nSamples);
                if (newPkt && newPkt.length > 0) {
                  reps.push({ start: cursor, end: cursor + sz, sizeOff, data: newPkt });
                  if (newPkt.length > maxPktSz) maxPktSz = newPkt.length;
                }
              }
            }
          }
          cursor += sz;
        }
        mdatCursor = cursor;
      }
    }
    mp = child.end;
  }

  if (reps.length === 0) return { patch: null, maxPktSz };
  return { patch: { moof, mdat, reps, trunOffsets }, maxPktSz };
}

function repairAlacFragment(bytes, alacInfo) {
  if (!alacInfo || bytes.length < 8) {
    return { buf: bytes.buffer, extraDelta: 0, maxRepairedSz: 0 };
  }
  const dec = alacInfo.cookie ? getAlacDecoder(alacInfo.cookie) : null;
  let maxPktSz = 0;
  let pos = 0;
  let pendingMoof = null;
  const moofPatches = new Map();
  const mdatPatches = new Map();

  while (pos + 8 <= bytes.length) {
    const box = readBoxHeader(bytes, pos, bytes.length);
    if (!box) break;
    if (box.type === 'moof') {
      pendingMoof = box;
    } else if (box.type === 'mdat' && pendingMoof) {
      const { patch, maxPktSz: msz } = analyzeAlacMoofMdat(bytes, pendingMoof, box, alacInfo, dec);
      if (msz > maxPktSz) maxPktSz = msz;
      if (patch) {
        moofPatches.set(pendingMoof.start, patch);
        mdatPatches.set(box.start, patch);
      }
      pendingMoof = null;
    }
    pos = box.end;
  }

  if (moofPatches.size === 0) {
    return { buf: bytes.buffer, extraDelta: 0, maxRepairedSz: maxPktSz };
  }

  let totalExtra = 0;
  for (const p of moofPatches.values()) {
    for (let i = 0; i < p.reps.length; i++) {
      const r = p.reps[i];
      totalExtra += r.data.length - (r.end - r.start);
    }
  }

  const out = new Uint8Array(bytes.length + totalExtra);
  let outPos = 0;
  let localDelta = 0;
  pos = 0;

  while (pos + 8 <= bytes.length) {
    const box = readBoxHeader(bytes, pos, bytes.length);
    if (!box) {
      out.set(bytes.subarray(pos), outPos);
      outPos += bytes.length - pos;
      break;
    }

    if (moofPatches.has(box.start)) {
      const p = moofPatches.get(box.start);
      const moofCopy = bytes.slice(box.start, box.end);
      if (localDelta !== 0) {
        patchMoofTfhd(
          moofCopy,
          { start: 0, dataStart: box.dataStart - box.start, end: box.end - box.start, type: box.type },
          localDelta,
          false
        );
      }
      for (let i = 0; i < p.reps.length; i++) {
        const r = p.reps[i];
        if (r.sizeOff >= box.start && r.sizeOff + 4 <= box.end) {
          writeU32(moofCopy, r.sizeOff - box.start, r.data.length >>> 0);
        }
      }
      for (let i = 0; i < p.trunOffsets.length; i++) {
        const to = p.trunOffsets[i];
        let shift = 0;
        for (let j = 0; j < p.reps.length; j++) {
          const r = p.reps[j];
          if (r.end <= to.startCursor) shift += r.data.length - (r.end - r.start);
        }
        if (shift !== 0 && to.dataOffsetOff >= box.start && to.dataOffsetOff + 4 <= box.end) {
          const rel = to.dataOffsetOff - box.start;
          const oldOff = readI32(moofCopy, rel);
          writeU32(moofCopy, rel, (oldOff + shift) | 0);
        }
      }
      out.set(moofCopy, outPos);
      outPos += moofCopy.length;
    } else if (mdatPatches.has(box.start)) {
      const p = mdatPatches.get(box.start);
      p.reps.sort((a, b) => a.start - b.start);
      let pairDelta = 0;
      for (let i = 0; i < p.reps.length; i++) {
        const r = p.reps[i];
        pairDelta += r.data.length - (r.end - r.start);
      }
      const newMdatSize = (box.end - box.start) + pairDelta;
      const hdrLen = box.dataStart - box.start;
      const hdr = bytes.slice(box.start, box.dataStart);
      if (hdrLen === 16) {
        writeU32(hdr, 8, Math.floor(newMdatSize / 4294967296) >>> 0);
        writeU32(hdr, 12, newMdatSize >>> 0);
      } else {
        writeU32(hdr, 0, newMdatSize >>> 0);
      }
      out.set(hdr, outPos);
      outPos += hdr.length;
      let prev = box.dataStart;
      for (let i = 0; i < p.reps.length; i++) {
        const r = p.reps[i];
        if (r.start < prev || r.end > box.end) continue;
        if (r.start > prev) {
          out.set(bytes.subarray(prev, r.start), outPos);
          outPos += r.start - prev;
        }
        out.set(r.data, outPos);
        outPos += r.data.length;
        prev = r.end;
      }
      if (box.end > prev) {
        out.set(bytes.subarray(prev, box.end), outPos);
        outPos += box.end - prev;
      }
      localDelta += pairDelta;
    } else if (box.type === 'moof') {
      const moofCopy = bytes.slice(box.start, box.end);
      if (localDelta !== 0) {
        patchMoofTfhd(
          moofCopy,
          { start: 0, dataStart: box.dataStart - box.start, end: box.end - box.start, type: box.type },
          localDelta,
          false
        );
      }
      out.set(moofCopy, outPos);
      outPos += moofCopy.length;
    } else if (box.type === 'sidx') {
      const sidxCopy = bytes.slice(box.start, box.end);
      writeFourCC(sidxCopy, 4, 'free');
      out.set(sidxCopy, outPos);
      outPos += sidxCopy.length;
    } else {
      out.set(bytes.subarray(box.start, box.end), outPos);
      outPos += box.end - box.start;
    }

    pos = box.end;
  }

  const finalBuf = outPos === out.length ? out.buffer : out.slice(0, outPos).buffer;
  return { buf: finalBuf, extraDelta: localDelta, maxRepairedSz: maxPktSz };
}

function finalizeFragment(bytes, alacInfo, returnMeta) {
  if (alacInfo) {
    const res = repairAlacFragment(bytes, alacInfo);
    return returnMeta ? res : res.buf;
  }
  return returnMeta ? { buf: bytes.buffer, extraDelta: 0, maxRepairedSz: 0 } : bytes.buffer;
}

async function decrypt({ kind, key, template, buf, totalDelta = 0, alacInfo = null, returnMeta = false }) {
  const bytes = new Uint8Array(buf);
  const delta = totalDelta | 0;

  if (kind === 'init') {
    patchInitContainerInPlace(bytes, 0, bytes.length);
    return buf;
  }

  if (key) {
    const spec = getCbcsSpec(key, template);
    if (spec.mode === 'lite') {
      const w = await loadWasm();
      try {
        const handle = ensureLiteWasmHandle(w, spec);
        runInWasm(w, bytes, (ptr, len) => w.lite_decrypt_fragment(ptr, len, handle, delta));
      } catch (err) {
        if (err instanceof WebAssembly.RuntimeError) {
          wasmPromise = null;
          scratchPtr = 0;
          scratchCap = 0;
          keyIvPtr = 0;
          for (const v of cbcsCache.values()) {
            if (v && v.wasmHandle) v.wasmHandle = 0;
          }
        }
        throw err;
      }
      return finalizeFragment(bytes, alacInfo, returnMeta);
    }
    const usePattern = spec.crypt > 0 && spec.skip > 0;

    if (!usePattern && HAS_SUBTLE) {
      const plan = collectFmp4Plan(bytes, spec);
      if (plan.ranges.length === 0) {
        for (let i = 0; i < plan.encBoxes.length; i++) {
          writeFourCC(bytes, plan.encBoxes[i].start + 4, 'free');
        }
        if (delta !== 0) {
          for (let i = 0; i < plan.moofs.length; i++) {
            patchMoofTfhd(bytes, plan.moofs[i], delta, true);
          }
        }
        return finalizeFragment(bytes, alacInfo, returnMeta);
      }

      const hwOk = await decryptRangesHardware(bytes, plan.ranges, plan.totalBytes, spec);
      if (hwOk) {
        for (let i = 0; i < plan.encBoxes.length; i++) {
          writeFourCC(bytes, plan.encBoxes[i].start + 4, 'free');
        }
        if (delta !== 0) {
          for (let i = 0; i < plan.moofs.length; i++) {
            patchMoofTfhd(bytes, plan.moofs[i], delta, true);
          }
        }
        return finalizeFragment(bytes, alacInfo, returnMeta);
      }
    }

    const w = await loadWasm();
    try {
      runInWasm(w, bytes, (ptr, len) => {
        const kv = new Uint8Array(w.memory.buffer, keyIvPtr, 32);
        kv.set(spec.key, 0);
        kv.set(spec.iv, 16);
        return w.cbcs_decrypt_fragment(ptr, len, keyIvPtr, keyIvPtr + 16, spec.crypt, spec.skip, delta);
      });
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) {
        wasmPromise = null;
        scratchPtr = 0;
        scratchCap = 0;
        keyIvPtr = 0;
      }
      throw err;
    }
    return finalizeFragment(bytes, alacInfo, returnMeta);
  }

  if (delta !== 0) {
    let pos = 0;
    while (pos + 8 <= bytes.length) {
      const box = readBoxHeader(bytes, pos, bytes.length);
      if (!box) break;
      if (box.type === 'moof') {
        patchMoofTfhd(bytes, box, delta, true);
      }
      pos = box.end;
    }
  }
  return finalizeFragment(bytes, alacInfo, returnMeta);
}

// ==================== OPFS Sync File Ops ====================

async function fileOpen({ dir, name }) {
  const root = await navigator.storage.getDirectory();
  const folder = await root.getDirectoryHandle(dir, { create: true });
  const handle = await folder.getFileHandle(name, { create: true });
  file = await handle.createSyncAccessHandle();
  await file.truncate(0);
}

async function fileWrite({ at, buf }) {
  const written = await file.write(new Uint8Array(buf), { at });
  if (written !== buf.byteLength) throw new Error(msg('write', written, buf.byteLength));
}

async function fileClose() {
  if (!file) return;
  const f = file;
  file = null;
  await f.flush();
  await f.close();
}

async function flacOpen({ cookie }) {
  const w = await loadWasm();
  const cBytes = new Uint8Array(cookie);
  const ptr = w.cbcs_alloc(cBytes.length);
  try {
    new Uint8Array(w.memory.buffer, ptr, cBytes.length).set(cBytes);
    if (!w.flac_open(ptr, cBytes.length)) throw new Error('FLAC 初始化失败');
  } finally {
    w.cbcs_free(ptr, cBytes.length);
  }
  const outPtr = w.flac_out_ptr();
  const outLen = w.flac_out_len();
  return new Uint8Array(w.memory.buffer, outPtr, outLen).slice().buffer;
}

async function flacTranscode({ buf }) {
  const w = await loadWasm();
  const bytes = new Uint8Array(buf);
  const len = bytes.length;
  let ptr;
  let tempAlloc = false;
  if (len <= MAX_REUSABLE_BUF) {
    if (len > scratchCap) {
      if (scratchPtr) w.cbcs_free(scratchPtr, scratchCap);
      scratchPtr = w.cbcs_alloc(len);
      scratchCap = len;
    }
    ptr = scratchPtr;
  } else {
    ptr = w.cbcs_alloc(len);
    tempAlloc = true;
  }
  try {
    new Uint8Array(w.memory.buffer, ptr, len).set(bytes);
    if (!w.flac_transcode_fragment(ptr, len)) throw new Error('ALAC 转 FLAC 失败');
    const outPtr = w.flac_out_ptr();
    const outLen = w.flac_out_len();
    return new Uint8Array(w.memory.buffer, outPtr, outLen).slice().buffer;
  } finally {
    if (tempAlloc) w.cbcs_free(ptr, len);
  }
}

async function flacFinish() {
  const w = await loadWasm();
  if (!w.flac_finish()) throw new Error('FLAC 封装收尾失败');
  const outPtr = w.flac_out_ptr();
  const outLen = w.flac_out_len();
  const res = new Uint8Array(w.memory.buffer, outPtr, outLen).slice().buffer;
  w.flac_close();
  return res;
}

async function flacClose() {
  if (!wasmPromise) return;
  try {
    const w = await wasmPromise;
    w.flac_close();
  } catch {}
}

const ops = {
  decrypt,
  'file-open': fileOpen,
  'file-write': fileWrite,
  'file-close': fileClose,
  'flac-open': flacOpen,
  'flac-transcode': flacTranscode,
  'flac-finish': flacFinish,
  'flac-close': flacClose,
};

self.onmessage = async (e) => {
  const { id, op } = e.data;
  if (e.data.lang) lang = e.data.lang;
  try {
    const result = await ops[op](e.data);
    const transfer = result instanceof ArrayBuffer
      ? [result]
      : (result && result.buf instanceof ArrayBuffer ? [result.buf] : []);
    self.postMessage({ id, ok: true, result }, transfer);
  } catch (err) {
    self.postMessage({ id, ok: false, error: (err && err.message) || String(err), name: err && err.name });
  }
};