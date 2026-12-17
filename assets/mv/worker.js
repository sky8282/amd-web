'use strict';

import initWasm, * as wasmFuncs from './am_media.js';

const HAS_SUBTLE = !!(typeof self !== 'undefined' && self.crypto && self.crypto.subtle);
const MAX_KEY_CACHE = 16;
const MAX_REUSABLE_BUF = 4 * 1024 * 1024;
const DEFRAG_INTERLEAVE_MS = 500;
const DEFRAG_MDAT_HEADER = 8;
const DEFRAG_MAX_MDAT_PAYLOAD = 0x7fffffff - DEFRAG_MDAT_HEADER;
const DEFRAG_STCO_LIMIT = 0xffffffff - (64 * 1024 * 1024);

const streamMeta = new Map();
const keySpecCache = new Map();
let scratchPacked = new Uint8Array(0);
let scratchBusy = false;
const sharedPadIn = new Uint8Array(16);

const ready = initWasm({ module_or_path: '/assets/mv/am_media_bg.wasm' }).then(() => {
  self.mvCoreReady = true;
}).catch(err => {
  throw new Error('MV core failed to start: ' + err.message);
});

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

function readFourCC(b, off) {
  return String.fromCharCode(b[off], b[off + 1], b[off + 2], b[off + 3]);
}

function readBoxHeader(b, pos, end) {
  if (pos + 8 > end) return null;
  let size = readU32(b, pos);
  const type = readFourCC(b, pos + 4);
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

function findChildBox(b, start, end, type) {
  let pos = start;
  while (pos + 8 <= end) {
    const box = readBoxHeader(b, pos, end);
    if (!box) break;
    if (box.type === type) return box;
    pos = box.end;
  }
  return null;
}

function parseSinfInfo(b, sinfBox) {
  let scheme = '';
  let crypt = 0;
  let skip = 0;
  let isProtected = 0;
  let ivSize = 0;
  let constantIv = null;

  let pos = sinfBox.dataStart;
  while (pos + 8 <= sinfBox.end) {
    const child = readBoxHeader(b, pos, sinfBox.end);
    if (!child) break;
    if (child.type === 'schm' && child.dataStart + 8 <= child.end) {
      scheme = readFourCC(b, child.dataStart + 4);
    } else if (child.type === 'schi') {
      const tenc = findChildBox(b, child.dataStart, child.end, 'tenc');
      if (tenc && tenc.dataStart + 24 <= tenc.end) {
        const ver = b[tenc.dataStart];
        if (ver >= 1) {
          crypt = (b[tenc.dataStart + 5] >>> 4) & 0x0f;
          skip = b[tenc.dataStart + 5] & 0x0f;
        }
        isProtected = b[tenc.dataStart + 6];
        ivSize = b[tenc.dataStart + 7];
        if (ivSize === 0 && isProtected !== 0 && tenc.dataStart + 25 <= tenc.end) {
          const cIvLen = b[tenc.dataStart + 24];
          if (cIvLen > 0 && tenc.dataStart + 25 + cIvLen <= tenc.end) {
            constantIv = new Uint8Array(16);
            constantIv.set(b.subarray(tenc.dataStart + 25, tenc.dataStart + 25 + Math.min(16, cIvLen)), 0);
          }
        }
      }
    }
    pos = child.end;
  }

  return { scheme, crypt, skip, isProtected, ivSize, constantIv };
}

function parseInitTracks(bytes) {
  const moov = findChildBox(bytes, 0, bytes.length, 'moov');
  if (!moov) return null;

  const trexSizes = new Map();
  const mvex = findChildBox(bytes, moov.dataStart, moov.end, 'mvex');
  if (mvex) {
    let mp = mvex.dataStart;
    while (mp + 8 <= mvex.end) {
      const tb = readBoxHeader(bytes, mp, mvex.end);
      if (!tb) break;
      if (tb.type === 'trex' && tb.dataStart + 20 <= tb.end) {
        const tid = readU32(bytes, tb.dataStart + 4);
        const defSize = readU32(bytes, tb.dataStart + 16);
        trexSizes.set(tid, defSize);
      }
      mp = tb.end;
    }
  }

  const tracks = [];
  let pos = moov.dataStart;
  while (pos + 8 <= moov.end) {
    const box = readBoxHeader(bytes, pos, moov.end);
    if (!box) break;
    if (box.type === 'trak') {
      const tkhd = findChildBox(bytes, box.dataStart, box.end, 'tkhd');
      let trackId = 0;
      if (tkhd && tkhd.dataStart + 16 <= tkhd.end) {
        const ver = bytes[tkhd.dataStart];
        const idOff = ver === 1 ? tkhd.dataStart + 20 : tkhd.dataStart + 12;
        if (idOff + 4 <= tkhd.end) trackId = readU32(bytes, idOff);
      }

      let handlerType = '';
      let stsdEntryCount = 1;
      let encInfo = { scheme: '', crypt: 0, skip: 0, isProtected: 0, ivSize: 0, constantIv: null };
      const mdia = findChildBox(bytes, box.dataStart, box.end, 'mdia');
      const hdlr = mdia && findChildBox(bytes, mdia.dataStart, mdia.end, 'hdlr');
      if (hdlr && hdlr.dataStart + 12 <= hdlr.end) {
        handlerType = readFourCC(bytes, hdlr.dataStart + 8);
      }
      const minf = mdia && findChildBox(bytes, mdia.dataStart, mdia.end, 'minf');
      const stbl = minf && findChildBox(bytes, minf.dataStart, minf.end, 'stbl');
      const stsd = stbl && findChildBox(bytes, stbl.dataStart, stbl.end, 'stsd');
      if (stsd && stsd.dataStart + 8 <= stsd.end) {
        const entryCount = readU32(bytes, stsd.dataStart + 4);
        stsdEntryCount = entryCount || 1;
        let ep = stsd.dataStart + 8;
        for (let i = 0; i < entryCount && ep + 8 <= stsd.end; i++) {
          const eb = readBoxHeader(bytes, ep, stsd.end);
          if (!eb) break;
          if (eb.type === 'enca' || eb.type === 'encv') {
            let childOffset = 28;
            if (eb.type === 'encv') {
              childOffset = 78;
            } else if (eb.dataStart + 10 <= eb.end) {
              const ver = readU16(bytes, eb.dataStart + 8);
              if (ver === 1) childOffset = 44;
              else if (ver === 2) childOffset = 64;
            }
            const sinf = findChildBox(bytes, eb.dataStart + childOffset, eb.end, 'sinf');
            if (sinf) {
              encInfo = parseSinfInfo(bytes, sinf);
              break;
            }
          }
          ep = eb.end;
        }
      }

      tracks.push({
        trackId,
        handlerType,
        stsdEntryCount,
        trexDefaultSampleSize: trexSizes.get(trackId) || 0,
        ...encInfo,
      });
    }
    pos = box.end;
  }

  return tracks;
}

function recordStreamInit(name, rawInit, patchedInit) {
  if (!HAS_SUBTLE || !(rawInit instanceof Uint8Array) || !(patchedInit instanceof Uint8Array)) {
    streamMeta.delete(name);
    return;
  }
  const origTracks = parseInitTracks(rawInit);
  const outTracks = parseInitTracks(patchedInit);
  if (!origTracks || !outTracks || origTracks.length === 0 || origTracks.length !== outTracks.length) {
    streamMeta.delete(name);
    return;
  }

  const trackMap = new Map();
  const origTrackIds = [];
  let canHw = true;
  let hasProtected = false;

  for (let i = 0; i < origTracks.length; i++) {
    const ot = origTracks[i];
    const nt = outTracks[i];
    if (ot.isProtected) {
      hasProtected = true;
      const isCbcs = ot.scheme === 'cbcs' || (ot.scheme === 'cbc1' && ot.crypt === 0 && ot.skip === 0);
      if (!isCbcs || (ot.ivSize === 0 && !ot.constantIv)) {
        canHw = false;
      }
    }
    origTrackIds.push(ot.trackId);
    trackMap.set(ot.trackId, {
      ...ot,
      playbackTrackId: nt.trackId,
      playbackStsdCount: nt.stsdEntryCount,
      muxTrackId: nt.trackId,
      muxStsdCount: nt.stsdEntryCount,
    });
  }

  streamMeta.set(name, {
    trackMap,
    origTrackIds,
    canHw: canHw && hasProtected,
    muxReady: false,
    logged: false,
  });
}

function recordMuxInit(videoName, audioName, muxedInit) {
  const vMeta = streamMeta.get(videoName);
  const aMeta = streamMeta.get(audioName);
  if (vMeta) vMeta.muxReady = false;
  if (aMeta) aMeta.muxReady = false;
  if (!vMeta || !aMeta || !(muxedInit instanceof Uint8Array)) return;

  const muxTracks = parseInitTracks(muxedInit);
  if (!muxTracks || muxTracks.length !== vMeta.origTrackIds.length + aMeta.origTrackIds.length) return;

  const vCount = vMeta.origTrackIds.length;
  for (let i = 0; i < vCount; i++) {
    const entry = vMeta.trackMap.get(vMeta.origTrackIds[i]);
    const mt = muxTracks[i];
    if (!entry || (entry.handlerType && mt.handlerType && entry.handlerType !== mt.handlerType)) return;
  }
  for (let j = 0; j < aMeta.origTrackIds.length; j++) {
    const entry = aMeta.trackMap.get(aMeta.origTrackIds[j]);
    const mt = muxTracks[vCount + j];
    if (!entry || (entry.handlerType && mt.handlerType && entry.handlerType !== mt.handlerType)) return;
  }

  for (let i = 0; i < vCount; i++) {
    const entry = vMeta.trackMap.get(vMeta.origTrackIds[i]);
    const mt = muxTracks[i];
    entry.muxTrackId = mt.trackId;
    entry.muxStsdCount = mt.stsdEntryCount;
  }
  for (let j = 0; j < aMeta.origTrackIds.length; j++) {
    const entry = aMeta.trackMap.get(aMeta.origTrackIds[j]);
    const mt = muxTracks[vCount + j];
    entry.muxTrackId = mt.trackId;
    entry.muxStsdCount = mt.stsdEntryCount;
  }

  vMeta.muxReady = true;
  aMeta.muxReady = true;
}

function isAllZeroKey(keyBytes) {
  for (let i = 0; i < keyBytes.length; i++) {
    if (keyBytes[i] !== 0) return false;
  }
  return true;
}

function getKeySpec(keyBytes) {
  let hex = '';
  for (let i = 0; i < 16; i++) {
    hex += keyBytes[i].toString(16).padStart(2, '0');
  }
  const cached = keySpecCache.get(hex);
  if (cached) return cached;

  const keyCopy = new Uint8Array(16);
  keyCopy.set(keyBytes.subarray(0, 16));
  const spec = {
    encRk: expandEncKey128(keyCopy),
    cryptoKeyPromise: self.crypto.subtle
      .importKey('raw', keyCopy, { name: 'AES-CBC' }, false, ['decrypt'])
      .catch(() => null),
  };
  keySpecCache.set(hex, spec);
  if (keySpecCache.size > MAX_KEY_CACHE) {
    keySpecCache.delete(keySpecCache.keys().next().value);
  }
  return spec;
}

function parseSencBox(b, dataStart, end, defaultIvSize) {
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
    const cands = [];
    for (const c of [defaultIvSize, 0, 16, 8]) {
      if ((c === 0 || c === 8 || c === 16) && !cands.includes(c)) cands.push(c);
    }
    let matched = -1;
    for (const cand of cands) {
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

function collectMvFmp4Plan(bytes, meta, mux) {
  const spans = [];
  const encBoxes = [];
  const mfhdOffsets = [];
  const trackPatches = [];
  const sdiPatches = [];
  let totalBytes = 0;
  let pos = 0;
  let pendingMoof = null;

  const pushEncryptedSpan = (spanStart, spanLen, iv, crypt, skip) => {
    if (spanLen < 16) return;
    if (crypt <= 0 || skip <= 0) {
      const fullLen = spanLen & ~15;
      if (fullLen >= 16) {
        spans.push({ chunks: [spanStart, fullLen], iv });
        totalBytes += fullLen;
      }
      return;
    }
    const cryptBytes = crypt * 16;
    const skipBytes = skip * 16;
    const end = spanStart + spanLen;
    const chunks = [];
    let spanTotal = 0;
    let p = spanStart;
    while (p + 16 <= end) {
      const avail = (end - p) & ~15;
      const take = Math.min(cryptBytes, avail);
      chunks.push(p, take);
      spanTotal += take;
      p += take + skipBytes;
    }
    if (spanTotal >= 16) {
      spans.push({ chunks, iv });
      totalBytes += spanTotal;
    }
  };

  while (pos + 8 <= bytes.length) {
    const box = readBoxHeader(bytes, pos, bytes.length);
    if (!box) return null;

    if (box.type === 'moof') {
      pendingMoof = box;
    } else if (box.type === 'mdat' && pendingMoof) {
      const moof = pendingMoof;
      pendingMoof = null;
      let mdatCursor = box.dataStart;
      let mp = moof.dataStart;

      while (mp + 8 <= moof.end) {
        const child = readBoxHeader(bytes, mp, moof.end);
        if (!child) return null;

        if (child.type === 'mfhd' && child.dataStart + 8 <= child.end) {
          mfhdOffsets.push(child.dataStart + 4);
        } else if (child.type === 'traf') {
          let trackId = 0;
          let tfhdTrackIdOff = -1;
          let tfhdSdiOff = -1;
          let tfhdSdiVal = 0;
          let tfhdFlags = 0;
          let defaultSampleSize = -1;
          const truns = [];
          let sencBox = null;
          let tp = child.dataStart;

          while (tp + 8 <= child.end) {
            const tb = readBoxHeader(bytes, tp, child.end);
            if (!tb) return null;

            if (tb.type === 'tfhd' && tb.dataStart + 8 <= tb.end) {
              tfhdFlags = readU32(bytes, tb.dataStart) & 0xffffff;
              if (tfhdFlags & 0x000001) return null;
              tfhdTrackIdOff = tb.dataStart + 4;
              trackId = readU32(bytes, tfhdTrackIdOff);
              let c = tb.dataStart + 8;
              if ((tfhdFlags & 0x000002) && c + 4 <= tb.end) {
                tfhdSdiOff = c;
                tfhdSdiVal = readU32(bytes, c);
                c += 4;
              }
              if (tfhdFlags & 0x000008) c += 4;
              if ((tfhdFlags & 0x000010) && c + 4 <= tb.end) {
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
              const sizes = new Int32Array(count);
              for (let i = 0; i < count; i++) {
                if (hasDur) c += 4;
                if (hasSize) {
                  if (c + 4 > tb.end) return null;
                  sizes[i] = readU32(bytes, c);
                  c += 4;
                } else {
                  sizes[i] = -1;
                }
                if (hasFlags) c += 4;
                if (hasCto) c += 4;
              }
              truns.push({ hasDataOffset, dataOffset, sizes });
            } else if (tb.type === 'senc') {
              sencBox = { dataStart: tb.dataStart, end: tb.end };
              encBoxes.push(tb);
            } else if (tb.type === 'saiz' || tb.type === 'saio') {
              encBoxes.push(tb);
            } else if (tb.type === 'sgpd' && tb.dataStart + 8 <= tb.end) {
              if (readFourCC(bytes, tb.dataStart + 4) === 'seig') return null;
            } else if (tb.type === 'uuid' && tb.dataStart + 16 <= tb.end) {
              if (
                bytes[tb.dataStart] === 0xa2 &&
                bytes[tb.dataStart + 1] === 0x39 &&
                bytes[tb.dataStart + 2] === 0x4f &&
                bytes[tb.dataStart + 3] === 0x52
              ) {
                sencBox = { dataStart: tb.dataStart + 16, end: tb.end };
                encBoxes.push(tb);
              }
            }
            tp = tb.end;
          }

          const trackInfo = meta.trackMap.get(trackId);
          if (!trackInfo) return null;

          const targetId = mux ? trackInfo.muxTrackId : trackInfo.playbackTrackId;
          const maxStsd = mux ? trackInfo.muxStsdCount : trackInfo.playbackStsdCount;
          if (tfhdTrackIdOff !== -1 && targetId !== trackId) {
            trackPatches.push([tfhdTrackIdOff, targetId]);
          }
          if (tfhdSdiOff !== -1 && tfhdSdiVal > maxStsd) {
            sdiPatches.push([tfhdSdiOff, 1]);
          }

          const resolvedDefaultSize = defaultSampleSize >= 0 ? defaultSampleSize : trackInfo.trexDefaultSampleSize;
          const sencEntries = sencBox ? parseSencBox(bytes, sencBox.dataStart, sencBox.end, trackInfo.ivSize) : null;
          if (sencBox && !sencEntries) return null;

          let sampleIdx = 0;
          for (const trun of truns) {
            let cursor = mdatCursor;
            if (trun.hasDataOffset) {
              const cand = moof.start + trun.dataOffset;
              if (cand < box.dataStart || cand > box.end) return null;
              cursor = cand;
            }
            for (let i = 0; i < trun.sizes.length; i++) {
              const sz = trun.sizes[i] >= 0 ? trun.sizes[i] : resolvedDefaultSize;
              if (cursor + sz > box.end) return null;
              if (trackInfo.isProtected) {
                const entry = sencEntries && sampleIdx < sencEntries.length ? sencEntries[sampleIdx] : null;
                const sampleIv = entry && entry.iv ? entry.iv : trackInfo.constantIv;
                if (!sampleIv) return null;
                if (entry && entry.subsamples && entry.subsamples.length > 0) {
                  let subPos = cursor;
                  for (let j = 0; j < entry.subsamples.length; j++) {
                    const clearBytes = entry.subsamples[j][0];
                    const encBytes = entry.subsamples[j][1];
                    subPos += clearBytes;
                    if (subPos + encBytes > cursor + sz) return null;
                    pushEncryptedSpan(subPos, encBytes, sampleIv, trackInfo.crypt, trackInfo.skip);
                    subPos += encBytes;
                  }
                } else {
                  pushEncryptedSpan(cursor, sz, sampleIv, trackInfo.crypt, trackInfo.skip);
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

  return { spans, encBoxes, mfhdOffsets, trackPatches, sdiPatches, totalBytes };
}

async function decryptPlanHardware(bytes, plan, keySpec) {
  const { spans, totalBytes } = plan;
  if (totalBytes < 16) return true;
  const cryptoKey = await keySpec.cryptoKeyPromise;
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
    for (let i = 0; i < spans.length; i++) {
      const ch = spans[i].chunks;
      for (let j = 0; j < ch.length; j += 2) {
        const off = ch[j];
        const len = ch[j + 1];
        packed.set(bytes.subarray(off, off + len), pOff);
        pOff += len;
      }
    }

    const lastCtOff = totalBytes - 16;
    for (let i = 0; i < 16; i++) {
      padIn[i] = packed[lastCtOff + i] ^ 0x10;
    }
    aes128EncryptBlock(padIn, keySpec.encRk, packed, totalBytes);

    const plainBuf = await self.crypto.subtle.decrypt(
      { name: 'AES-CBC', iv: spans[0].iv },
      cryptoKey,
      packed.subarray(0, need)
    );
    const plain = new Uint8Array(plainBuf);

    pOff = 0;
    for (let i = 0; i < spans.length; i++) {
      const s = spans[i];
      const ch = s.chunks;
      if (i > 0) {
        const iv = s.iv;
        const prevCtOff = pOff - 16;
        const firstDst = ch[0];
        const firstLen = ch[1];
        for (let b = 0; b < 16; b++) {
          bytes[firstDst + b] = plain[pOff + b] ^ packed[prevCtOff + b] ^ iv[b];
        }
        if (firstLen > 16) {
          bytes.set(plain.subarray(pOff + 16, pOff + firstLen), firstDst + 16);
        }
        pOff += firstLen;
        for (let j = 2; j < ch.length; j += 2) {
          const dst = ch[j];
          const len = ch[j + 1];
          bytes.set(plain.subarray(pOff, pOff + len), dst);
          pOff += len;
        }
      } else {
        for (let j = 0; j < ch.length; j += 2) {
          const dst = ch[j];
          const len = ch[j + 1];
          bytes.set(plain.subarray(pOff, pOff + len), dst);
          pOff += len;
        }
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    if (useScratch) scratchBusy = false;
  }
}

async function tryHardwareFragment(name, rawData, keyBytes, mux, sequence) {
  if (!HAS_SUBTLE) return null;
  const meta = streamMeta.get(name);
  if (!meta || !meta.canHw) return null;
  if (mux && !meta.muxReady) return null;
  if (!(rawData instanceof Uint8Array) || !(keyBytes instanceof Uint8Array) || keyBytes.length < 16) return null;
  if (isAllZeroKey(keyBytes)) return null;

  const plan = collectMvFmp4Plan(rawData, meta, mux);
  if (!plan) return null;

  const keySpec = getKeySpec(keyBytes);
  const ok = await decryptPlanHardware(rawData, plan, keySpec);
  if (!ok) return null;

  for (let i = 0; i < plan.encBoxes.length; i++) {
    writeFourCC(rawData, plan.encBoxes[i].start + 4, 'free');
  }
  for (let i = 0; i < plan.sdiPatches.length; i++) {
    writeU32(rawData, plan.sdiPatches[i][0], plan.sdiPatches[i][1]);
  }
  for (let i = 0; i < plan.trackPatches.length; i++) {
    writeU32(rawData, plan.trackPatches[i][0], plan.trackPatches[i][1]);
  }
  if (mux) {
    for (let i = 0; i < plan.mfhdOffsets.length; i++) {
      writeU32(rawData, plan.mfhdOffsets[i], (sequence + i) >>> 0);
    }
  }
  if (!meta.logged) {
    meta.logged = true;
    console.info(`[mv-worker] ${name}: WebCrypto AES 硬件加速`);
  }
  return rawData;
}

function syncReadExact(handle, buf, at) {
  let done = 0;
  while (done < buf.byteLength) {
    const n = handle.read(buf.subarray(done), { at: at + done });
    if (n <= 0) throw new Error('Unexpected EOF reading MP4');
    done += n;
  }
}

function syncWriteAll(handle, buf, at) {
  let done = 0;
  while (done < buf.byteLength) {
    const n = handle.write(buf.subarray(done), { at: at + done });
    if (n <= 0) throw new Error('Failed to write MP4 data');
    done += n;
  }
}

function copySyncHandle(src, dst) {
  const total = src.getSize();
  dst.truncate(0);
  const buf = new Uint8Array(1024 * 1024);
  let pos = 0;
  while (pos < total) {
    const n = Math.min(buf.byteLength, total - pos);
    const slice = buf.subarray(0, n);
    syncReadExact(src, slice, pos);
    syncWriteAll(dst, slice, pos);
    pos += n;
  }
}

function countMoovTracksInHandle(handle) {
  const fileSize = handle.getSize();
  const hdr = new Uint8Array(16);
  let pos = 0;
  while (pos + 8 <= fileSize) {
    const want = Math.min(16, fileSize - pos);
    syncReadExact(handle, hdr.subarray(0, want), pos);
    let size = readU32(hdr, 0);
    const type = readFourCC(hdr, 4);
    let hdrLen = 8;
    if (size === 1) {
      if (want < 16) break;
      size = readU32(hdr, 8) * 4294967296 + readU32(hdr, 12);
      hdrLen = 16;
    } else if (size === 0) {
      size = fileSize - pos;
    }
    if (size < hdrLen || pos + size > fileSize) break;
    if (type === 'moov') {
      if (size > 64 * 1024 * 1024) return 2;
      const moov = new Uint8Array(size);
      syncReadExact(handle, moov, pos);
      let count = 0;
      let mp = hdrLen;
      while (mp + 8 <= size) {
        const b = readBoxHeader(moov, mp, size);
        if (!b) break;
        if (b.type === 'trak') count++;
        mp = b.end;
      }
      return count;
    }
    pos += size;
  }
  return 0;
}

function buildStscBox(chunks) {
  const entries = [];
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    if (entries.length > 0) {
      const prev = entries[entries.length - 1];
      if (prev[1] === c.samples && prev[2] === c.sdi) continue;
    }
    entries.push([i + 1, c.samples, c.sdi]);
  }
  const size = 16 + entries.length * 12;
  const buf = new Uint8Array(size);
  writeU32(buf, 0, size);
  writeFourCC(buf, 4, 'stsc');
  writeU32(buf, 8, 0);
  writeU32(buf, 12, entries.length);
  for (let i = 0; i < entries.length; i++) {
    const off = 16 + i * 12;
    writeU32(buf, off, entries[i][0]);
    writeU32(buf, off + 4, entries[i][1]);
    writeU32(buf, off + 8, entries[i][2]);
  }
  return buf;
}

function buildChunkOffsetBox(offsets, wide) {
  const elemSize = wide ? 8 : 4;
  const size = 16 + offsets.length * elemSize;
  const buf = new Uint8Array(size);
  writeU32(buf, 0, size);
  writeFourCC(buf, 4, wide ? 'co64' : 'stco');
  writeU32(buf, 8, 0);
  writeU32(buf, 12, offsets.length);
  for (let i = 0; i < offsets.length; i++) {
    const off = 16 + i * elemSize;
    const v = offsets[i];
    if (wide) {
      writeU32(buf, off, Math.floor(v / 4294967296) >>> 0);
      writeU32(buf, off + 4, v >>> 0);
    } else {
      writeU32(buf, off, v >>> 0);
    }
  }
  return buf;
}

function rebuildBoxContainer(src, box, childMapper) {
  const parts = [];
  let totalPayload = 0;
  let pos = box.dataStart;
  while (pos + 8 <= box.end) {
    const child = readBoxHeader(src, pos, box.end);
    if (!child) return null;
    const mapped = childMapper(child);
    const bytes = mapped || src.subarray(child.start, child.end);
    parts.push(bytes);
    totalPayload += bytes.byteLength;
    pos = child.end;
  }
  const totalSize = 8 + totalPayload;
  const out = new Uint8Array(totalSize);
  writeU32(out, 0, totalSize);
  writeFourCC(out, 4, box.type);
  let off = 8;
  for (let i = 0; i < parts.length; i++) {
    out.set(parts[i], off);
    off += parts[i].byteLength;
  }
  return out;
}

function computeInterleavedOffsets(ftypSize, moovSize, tracks, order) {
  let payload = ftypSize + moovSize + DEFRAG_MDAT_HEADER;
  let cur = 0;
  let maxOff = 0;
  const offsets = tracks.map(t => new Array(t.chunks.length));
  for (let i = 0; i < order.length; i++) {
    const ref = order[i];
    const sz = tracks[ref.track].chunks[ref.chunk].size;
    if (cur > 0 && cur + sz > DEFRAG_MAX_MDAT_PAYLOAD) {
      payload += DEFRAG_MDAT_HEADER;
      cur = 0;
    }
    cur += sz;
    offsets[ref.track][ref.chunk] = payload;
    if (payload > maxOff) maxOff = payload;
    payload += sz;
  }
  return { offsets, maxOff };
}

function interleaveProgressiveMp4(src, dst, interleaveMs) {
  const fileSize = src.getSize();
  const hdr = new Uint8Array(16);
  let pos = 0;
  let ftypInfo = null;
  let moovInfo = null;

  while (pos + 8 <= fileSize) {
    const want = Math.min(16, fileSize - pos);
    syncReadExact(src, hdr.subarray(0, want), pos);
    let size = readU32(hdr, 0);
    const type = readFourCC(hdr, 4);
    let hdrLen = 8;
    if (size === 1) {
      if (want < 16) return false;
      size = readU32(hdr, 8) * 4294967296 + readU32(hdr, 12);
      hdrLen = 16;
    } else if (size === 0) {
      size = fileSize - pos;
    }
    if (size < hdrLen || pos + size > fileSize) return false;
    if (type === 'ftyp' && !ftypInfo) {
      ftypInfo = { pos, size, hdrLen };
    } else if (type === 'moov' && !moovInfo) {
      moovInfo = { pos, size, hdrLen };
    }
    pos += size;
  }

  if (!ftypInfo || !moovInfo) return false;

  const ftypBytes = new Uint8Array(ftypInfo.size);
  syncReadExact(src, ftypBytes, ftypInfo.pos);
  const moovBytes = new Uint8Array(moovInfo.size);
  syncReadExact(src, moovBytes, moovInfo.pos);
  const moovBox = {
    start: 0,
    dataStart: moovInfo.hdrLen,
    end: moovInfo.size,
    size: moovInfo.size,
    type: 'moov',
  };

  const trakBoxes = [];
  let mp = moovBox.dataStart;
  while (mp + 8 <= moovBox.end) {
    const b = readBoxHeader(moovBytes, mp, moovBox.end);
    if (!b) return false;
    if (b.type === 'trak') trakBoxes.push(b);
    mp = b.end;
  }
  if (trakBoxes.length <= 1) return false;

  const parsedTracks = [];
  for (let ti = 0; ti < trakBoxes.length; ti++) {
    const trak = trakBoxes[ti];
    const mdia = findChildBox(moovBytes, trak.dataStart, trak.end, 'mdia');
    if (!mdia) return false;
    const mdhd = findChildBox(moovBytes, mdia.dataStart, mdia.end, 'mdhd');
    if (!mdhd || mdhd.dataStart + 16 > mdhd.end) return false;
    const mdhdVer = moovBytes[mdhd.dataStart];
    const tsOff = mdhd.dataStart + (mdhdVer === 1 ? 20 : 12);
    if (tsOff + 4 > mdhd.end) return false;
    const timescale = readU32(moovBytes, tsOff);
    if (!timescale) return false;

    const minf = findChildBox(moovBytes, mdia.dataStart, mdia.end, 'minf');
    const stbl = minf && findChildBox(moovBytes, minf.dataStart, minf.end, 'stbl');
    if (!stbl) return false;

    const stts = findChildBox(moovBytes, stbl.dataStart, stbl.end, 'stts');
    const stsc = findChildBox(moovBytes, stbl.dataStart, stbl.end, 'stsc');
    const stsz = findChildBox(moovBytes, stbl.dataStart, stbl.end, 'stsz');
    const stco = findChildBox(moovBytes, stbl.dataStart, stbl.end, 'stco');
    const co64 = !stco ? findChildBox(moovBytes, stbl.dataStart, stbl.end, 'co64') : null;
    const chunkOffBox = stco || co64;
    if (!stts || !stsc || !stsz || !chunkOffBox) return false;

    if (stsz.dataStart + 12 > stsz.end) return false;
    const defaultSize = readU32(moovBytes, stsz.dataStart + 4);
    const sampleCount = readU32(moovBytes, stsz.dataStart + 8);
    if (defaultSize === 0 && stsz.dataStart + 12 + sampleCount * 4 > stsz.end) return false;

    if (stts.dataStart + 8 > stts.end) return false;
    const sttsCount = readU32(moovBytes, stts.dataStart + 4);
    if (stts.dataStart + 8 + sttsCount * 8 > stts.end) return false;

    if (stsc.dataStart + 8 > stsc.end) return false;
    const stscCount = readU32(moovBytes, stsc.dataStart + 4);
    if (stsc.dataStart + 8 + stscCount * 12 > stsc.end) return false;

    if (chunkOffBox.dataStart + 8 > chunkOffBox.end) return false;
    const chunkCount = readU32(moovBytes, chunkOffBox.dataStart + 4);
    const isCo64 = chunkOffBox.type === 'co64';
    if (chunkOffBox.dataStart + 8 + chunkCount * (isCo64 ? 8 : 4) > chunkOffBox.end) return false;

    const stscEntries = new Array(stscCount);
    for (let i = 0; i < stscCount; i++) {
      const off = stsc.dataStart + 8 + i * 12;
      stscEntries[i] = {
        firstChunk: readU32(moovBytes, off),
        samplesPerChunk: readU32(moovBytes, off + 4),
        sdi: readU32(moovBytes, off + 8),
      };
    }

    if (sampleCount > 0 && (chunkCount === 0 || stscCount === 0)) return false;

    const getSampleSize = (idx) =>
      defaultSize !== 0 ? defaultSize : readU32(moovBytes, stsz.dataStart + 12 + idx * 4);
    const getChunkOffset = (ci) => {
      if (isCo64) {
        const off = chunkOffBox.dataStart + 8 + ci * 8;
        return readU32(moovBytes, off) * 4294967296 + readU32(moovBytes, off + 4);
      }
      return readU32(moovBytes, chunkOffBox.dataStart + 8 + ci * 4);
    };

    let sttsIdx = 0;
    let sttsRem = 0;
    let sttsDur = 0;
    const peekDur = () => {
      while (sttsRem === 0 && sttsIdx < sttsCount) {
        const off = stts.dataStart + 8 + sttsIdx * 8;
        sttsRem = readU32(moovBytes, off);
        sttsDur = readU32(moovBytes, off + 4);
        sttsIdx++;
      }
      return sttsRem > 0 ? sttsDur : 0;
    };
    const consumeDur = () => {
      if (sttsRem > 0) sttsRem--;
    };

    const targetTicks = Math.max(1, Math.floor((timescale * interleaveMs) / 1000));
    const newChunks = [];
    let sampleIdx = 0;
    let curDTS = 0;
    let stscPtr = 0;

    for (let ci = 0; ci < chunkCount && sampleIdx < sampleCount; ci++) {
      const c1 = ci + 1;
      while (stscPtr + 1 < stscEntries.length && stscEntries[stscPtr + 1].firstChunk <= c1) {
        stscPtr++;
      }
      const entry = stscEntries[stscPtr];
      let rem = Math.min(entry.samplesPerChunk, sampleCount - sampleIdx);
      let subOff = getChunkOffset(ci);

      while (rem > 0 && sampleIdx < sampleCount) {
        const subStart = curDTS;
        let subSize = 0;
        let subDur = 0;
        let subCount = 0;

        while (rem > 0 && sampleIdx < sampleCount) {
          const sz = getSampleSize(sampleIdx);
          const dur = peekDur();
          if (subCount > 0 && subDur + dur > targetTicks) {
            break;
          }
          consumeDur();
          subSize += sz;
          subDur += dur;
          subCount++;
          sampleIdx++;
          curDTS += dur;
          rem--;
        }
        if (subCount === 0) break;
        if (subOff + subSize > fileSize) return false;
        newChunks.push({
          srcOffset: subOff,
          size: subSize,
          samples: subCount,
          sdi: entry.sdi,
          startTime: subStart,
        });
        subOff += subSize;
      }
    }

    if (sampleIdx !== sampleCount) return false;

    parsedTracks.push({
      trak,
      mdia,
      minf,
      stbl,
      timescale,
      chunks: newChunks,
      stscBox: buildStscBox(newChunks),
    });
  }

  const order = [];
  for (let ti = 0; ti < parsedTracks.length; ti++) {
    const chs = parsedTracks[ti].chunks;
    for (let ci = 0; ci < chs.length; ci++) {
      order.push({ track: ti, chunk: ci });
    }
  }
  if (order.length === 0) return false;

  order.sort((a, b) => {
    const ta = parsedTracks[a.track];
    const tb = parsedTracks[b.track];
    const ca = ta.chunks[a.chunk];
    const cb = tb.chunks[b.chunk];
    const lhs = BigInt(ca.startTime) * BigInt(tb.timescale);
    const rhs = BigInt(cb.startTime) * BigInt(ta.timescale);
    if (lhs < rhs) return -1;
    if (lhs > rhs) return 1;
    if (a.track !== b.track) return a.track - b.track;
    return a.chunk - b.chunk;
  });

  const mdatSizes = [];
  let curMdat = 0;
  for (let i = 0; i < order.length; i++) {
    const sz = parsedTracks[order[i].track].chunks[order[i].chunk].size;
    if (sz > DEFRAG_MAX_MDAT_PAYLOAD) return false;
    if (curMdat > 0 && curMdat + sz > DEFRAG_MAX_MDAT_PAYLOAD) {
      mdatSizes.push(curMdat);
      curMdat = 0;
    }
    curMdat += sz;
  }
  if (curMdat === 0) return false;
  mdatSizes.push(curMdat);

  const buildNewMoov = (wide, offsetsByTrack) => {
    let trakIdx = 0;
    return rebuildBoxContainer(moovBytes, moovBox, (child) => {
      if (child.type !== 'trak') return null;
      const t = parsedTracks[trakIdx];
      const offBox = buildChunkOffsetBox(offsetsByTrack[trakIdx], wide);
      trakIdx++;
      return rebuildBoxContainer(moovBytes, t.trak, (tc) => {
        if (tc.type !== 'mdia') return null;
        return rebuildBoxContainer(moovBytes, t.mdia, (mc) => {
          if (mc.type !== 'minf') return null;
          return rebuildBoxContainer(moovBytes, t.minf, (ic) => {
            if (ic.type !== 'stbl') return null;
            return rebuildBoxContainer(moovBytes, t.stbl, (sc) => {
              if (sc.type === 'stsc') return t.stscBox;
              if (sc.type === 'stco' || sc.type === 'co64') return offBox;
              return null;
            });
          });
        });
      });
    });
  };

  const zeroOffsets = parsedTracks.map(t => new Array(t.chunks.length).fill(0));
  const dummyMoov32 = buildNewMoov(false, zeroOffsets);
  if (!dummyMoov32) return false;

  let { offsets, maxOff } = computeInterleavedOffsets(ftypBytes.byteLength, dummyMoov32.byteLength, parsedTracks, order);
  const wide = maxOff > DEFRAG_STCO_LIMIT;
  if (wide) {
    const dummyMoov64 = buildNewMoov(true, zeroOffsets);
    if (!dummyMoov64) return false;
    ({ offsets } = computeInterleavedOffsets(ftypBytes.byteLength, dummyMoov64.byteLength, parsedTracks, order));
  }

  const finalMoov = buildNewMoov(wide, offsets);
  if (!finalMoov) return false;

  dst.truncate(0);
  let dstPos = 0;
  syncWriteAll(dst, ftypBytes, dstPos);
  dstPos += ftypBytes.byteLength;
  syncWriteAll(dst, finalMoov, dstPos);
  dstPos += finalMoov.byteLength;

  const copyBuf = new Uint8Array(1024 * 1024);
  const mdatHdr = new Uint8Array(8);
  let mdatIdx = 0;
  let remaining = 0;

  for (let i = 0; i < order.length; i++) {
    const ref = order[i];
    const c = parsedTracks[ref.track].chunks[ref.chunk];
    if (remaining === 0) {
      if (mdatIdx >= mdatSizes.length) throw new Error('media data exceeds planned mdat boxes');
      const sz = mdatSizes[mdatIdx++];
      remaining = sz;
      const total = sz + DEFRAG_MDAT_HEADER;
      writeU32(mdatHdr, 0, total >>> 0);
      writeFourCC(mdatHdr, 4, 'mdat');
      syncWriteAll(dst, mdatHdr, dstPos);
      dstPos += 8;
    }
    remaining -= c.size;
    let done = 0;
    while (done < c.size) {
      const n = Math.min(copyBuf.byteLength, c.size - done);
      const slice = copyBuf.subarray(0, n);
      syncReadExact(src, slice, c.srcOffset + done);
      syncWriteAll(dst, slice, dstPos);
      dstPos += n;
      done += n;
    }
  }

  return true;
}

async function defrag(input, output) {
  const root = await navigator.storage.getDirectory();
  const source = await (await root.getFileHandle(input)).createSyncAccessHandle();
  let target;
  let stage;
  let stageName = '';
  try {
    target = await (await root.getFileHandle(output, { create: true })).createSyncAccessHandle();
    target.truncate(0);

    const rustDefrag = wasmFuncs.mv_defrag || wasmFuncs.mvDefrag;
    if (!rustDefrag) throw new Error("Rust function 'defrag' not exported");

    if (countMoovTracksInHandle(source) <= 1) {
      const result = rustDefrag(source, target);
      if (result?.error) throw new Error(result.error);
      target.flush();
      return result;
    }

    stageName = output.endsWith('.mp4') ? output.replace(/\.mp4$/, '-stage.fmp4') : (output + '-stage.fmp4');
    stage = await (await root.getFileHandle(stageName, { create: true })).createSyncAccessHandle();
    stage.truncate(0);

    const result = rustDefrag(source, stage);
    if (result?.error) throw new Error(result.error);
    stage.flush();

    if (!interleaveProgressiveMp4(stage, target, DEFRAG_INTERLEAVE_MS)) {
      copySyncHandle(stage, target);
    }

    target.flush();
    return result;
  } finally {
    source.close();
    stage?.close();
    target?.close();
    if (stageName) {
      await root.removeEntry(stageName).catch(() => {});
    }
  }
}

const methods = {
  challenge: 'mv_challenge',
  license: 'mv_license',
  closeSession: 'mv_close_session',
  init: 'mv_init',
  fragment: 'mv_fragment',
  muxInit: 'mv_mux_init',
  release: 'mv_release'
};

self.onmessage = async ({ data: { id, method, args } }) => {
  try {
    await ready;
    let result;

    if (method === 'defrag') {
      result = await defrag(...args);
    } else if (method === 'fragment') {
      result = await tryHardwareFragment(args[0], args[1], args[2], Boolean(args[3]), Number(args[4]) || 0);
      if (!result) {
        const meta = streamMeta.get(args[0]);
        if (meta && !meta.logged) {
          meta.logged = true;
          console.info(`[mv-worker] ${args[0]}: WASM 兜底解密`);
        }
        result = wasmFuncs.mv_fragment(...args);
      }
    } else {
      const funcName = methods[method] || method;
      const rustFunc = wasmFuncs[funcName];

      if (!rustFunc) {
        throw new Error(`Unknown MV operation or unexported Rust function: ${funcName}`);
      }

      if (method === 'challenge' && typeof args[0] === 'string') {
        let b64 = args[0];
        const b64Index = b64.indexOf('base64,');
        if (b64Index !== -1) {
          let base64Data = b64.substring(b64Index + 7);
          let cleanBase64 = decodeURIComponent(base64Data).replace(/[\s\r\n]+/g, '').replace(/-/g, '+').replace(/_/g, '/');
          cleanBase64 = cleanBase64.replace(/[^A-Za-z0-9+/=]/g, '');
          while (cleanBase64.length % 4 !== 0) cleanBase64 += '=';

          args[0] = cleanBase64;
        }
      }

      result = rustFunc(...args);
      if (method === 'init' && result instanceof Uint8Array) {
        recordStreamInit(args[0], args[1], result);
      } else if (method === 'muxInit' && result instanceof Uint8Array) {
        recordMuxInit(args[0], args[1], result);
      } else if (method === 'release') {
        streamMeta.clear();
        keySpecCache.clear();
      }
    }

    if (result?.error) throw new Error(result.error);

    self.postMessage({ id, result }, result instanceof Uint8Array ? [result.buffer] : []);
  } catch (error) {
    self.postMessage({ id, error: error.message || String(error) });
  }
};