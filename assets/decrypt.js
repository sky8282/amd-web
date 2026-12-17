(function (global) {
  'use strict';

  const FIXED_KEY_URI = 'skd://itunes.apple.com/P000000000/s1/e1';
  const WORKER_URL = '/assets/hook-worker.js';
  const OPFS_DIR = 'downloads';
  const getDynamicConcurrency = () => {
    if (global.m3u8_segments) return global.m3u8_segments;
    const el = typeof document !== 'undefined' ? document.getElementById('downloadThreadCount') : null;
    const tracksParallel = el ? Math.max(1, parseInt(el.value, 10) || 3) : 3;
    return Math.max(4, Math.min(12, Math.floor(24 / tracksParallel)));
  };
  const KEEP_SAVED_MS = 10 * 60 * 1000;
  const STALE_MS = 60 * 60 * 1000;

  let ffmpegScriptPromise = null;

  function ensureAmFFmpegHelper() {
    if (global.AmFFmpeg) return Promise.resolve(global.AmFFmpeg);
    if (!ffmpegScriptPromise) {
      ffmpegScriptPromise = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = FFMPEG_HELPER_URL;
        s.async = true;
        s.onload = () => resolve(global.AmFFmpeg);
        s.onerror = () => {
          ffmpegScriptPromise = null;
          reject(new Error('加载 /assets/ffmpeg.js 失败'));
        };
        document.head.appendChild(s);
      });
    }
    return ffmpegScriptPromise;
  }

  function t(key, vars) {
    return global.AmI18n ? global.AmI18n.t(key, vars) : key;
  }

  const currentLang = () => (global.AmI18n ? global.AmI18n.lang : 'zh');
  let workerBlobUrlPromise = null;

  function getWorkerBlobUrl() {
    if (!workerBlobUrlPromise) {
      workerBlobUrlPromise = Promise.resolve(WORKER_URL);
    }
    return workerBlobUrlPromise;
  }

  class WorkerClient {
    constructor() {
      this.seq = 0;
      this.pending = new Map();
      this.terminated = false;
      this.worker = null;
      this.ready = getWorkerBlobUrl().then((url) => {
        if (this.terminated) return;
        this.worker = new Worker(url, { type: 'module' });
        this.worker.onmessage = (e) => {
          const { id, ok, result, error, name } = e.data;
          const p = this.pending.get(id);
          if (!p) return;
          this.pending.delete(id);
          if (ok) p.resolve(result);
          else p.reject(Object.assign(new Error(error), { name: name || 'Error' }));
        };
        this.worker.onerror = (e) => this.failAll(new Error(e.message || t('err.worker')));
      });
    }

    async call(op, args = {}, transfer = []) {
      await this.ready;
      if (this.terminated || !this.worker) {
        throw new DOMException('Worker terminated', 'AbortError');
      }
      const id = ++this.seq;
      return new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        this.worker.postMessage({ id, op, lang: currentLang(), ...args }, transfer);
      });
    }

    failAll(err) {
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
    }

    terminate() {
      this.terminated = true;
      if (this.worker) this.worker.terminate();
      this.failAll(new DOMException('Worker terminated', 'AbortError'));
    }
  }

  class DecryptPool {
    constructor(size) {
      this.size = size;
      this.count = 0;
      this.idle = [];
      this.queue = [];
    }

    run(args) {
      return new Promise((resolve, reject) => {
        this.queue.push({ args, resolve, reject });
        this.dispatch();
      });
    }

    dispatch() {
      while (this.queue.length) {
        let worker = this.idle.pop();
        if (!worker && this.count < this.size) {
          worker = new WorkerClient();
          this.count++;
        }
        if (!worker) return;
        const job = this.queue.shift();
        worker.call('decrypt', job.args, [job.args.buf])
          .then(job.resolve, job.reject)
          .finally(() => { this.idle.push(worker); this.dispatch(); });
      }
    }
  }

  const pool = new DecryptPool(Math.max(2, Math.min(4, (navigator.hardwareConcurrency || 4) - 1)));
  const templates = new Map();

  function getCompatApiKey() {
    try {
      const sel = global.document?.getElementById('regionSelect');
      if (sel && sel.dataset && sel.dataset.mode === 'local') return '';
      return (global.localStorage?.getItem('set_compat_api_key') || '').trim();
    } catch {
      return '';
    }
  }

  function fetchTemplate(adamId, uri) {
    const compatKey = getCompatApiKey();
    const cacheKey = `${compatKey}_${adamId}_${uri}`;
    if (!templates.has(cacheKey)) {
      const fetchOpts = compatKey
        ? { cache: 'no-store', headers: { 'X-Compat-Key': compatKey } }
        : { cache: 'no-store' };
      const p = fetch(`/key?adamId=${encodeURIComponent(adamId)}&uri=${encodeURIComponent(uri)}&_t=${Date.now()}`, fetchOpts).then(async (res) => {
        const text = await res.text();
        if (!res.ok) {
          let msg = '';
          try { msg = JSON.parse(text).msg; } catch {}
          throw new Error(t('err.template', { msg: msg || `HTTP ${res.status}` }));
        }
        return text;
      });
      p.catch(() => templates.delete(cacheKey));
      templates.set(cacheKey, p);
    }
    return templates.get(cacheKey);
  }

  function parseMediaPlaylist(text, playlistUrl) {
    const urlObj = new URL(playlistUrl, global.location ? global.location.href : 'http://localhost');
    const fileName = urlObj.pathname.split('/').pop();
    const adamId = urlObj.searchParams.get('adamId') || (/_A(\d+)_/.exec(fileName) || [])[1] || '';
    
    let init = null;
    let keyUri = null;
    let currentKey = null;
    let duration = 0;
    let pendingDuration = null;
    let nextByte = 0;
    let pendingByterange = null;
    const segments = [];
    
    const byterange = (value, fallbackOffset) => {
      const [len, off] = value.replace(/"/g, '').trim().split('@');
      const start = off === undefined ? fallbackOffset : Number(off);
      return { start, end: start + Number(len) - 1 };
    };

    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      
      if (line.startsWith('#EXT-X-KEY:')) {
        const method = (/METHOD=([^,]+)/.exec(line) || [])[1];
        const uri = (/URI="([^"]+)"/.exec(line) || [])[1];
        currentKey = method === 'NONE' || !uri ? null : uri;
        
        if (currentKey && currentKey !== FIXED_KEY_URI && !keyUri) keyUri = currentKey;
      } else if (line.startsWith('#EXT-X-MAP:')) {
        const uriMatch = /URI="([^"]+)"/.exec(line);
        const rangeMatch = /BYTERANGE="([^"]+)"/.exec(line);
        if (!uriMatch) throw new Error(t('err.m3u8Map'));
        let r = {};
        if (rangeMatch) {
            r = byterange(rangeMatch[1], 0);
            nextByte = r.end + 1;
        }
        init = { url: new URL(uriMatch[1], playlistUrl).href, ...r, init: true };
      } else if (line.startsWith('#EXTINF:')) {
        pendingDuration = parseFloat(line.slice(8));
      } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
        pendingByterange = byterange(line.slice(17), nextByte);
        nextByte = pendingByterange.end + 1;
      } else if (!line.startsWith('#')) {
        const dur = pendingDuration || 0;
        const key = currentKey === FIXED_KEY_URI ? 'fixed' : currentKey ? 'track' : null;
        let seg = {
            url: new URL(line, playlistUrl).href,
            time: duration,
            duration: dur,
            key
        };
        if (pendingByterange) {
            seg.start = pendingByterange.start;
            seg.end = pendingByterange.end;
        }
        segments.push(seg);
        duration += dur;
        pendingDuration = null;
        pendingByterange = null;
      }
    }

    if (!init || segments.length === 0) throw new Error(t('err.m3u8Empty'));

    let extractedAdamId = adamId;
    const isLinear = playlistUrl.includes('linear') || (keyUri && keyUri.includes('linear'));
    if (isLinear) {
        extractedAdamId = '0';
    } else if (init && init.url) {
        const m = /\/(?:aod|vod)\/\d+\/\d+\/(\d+)\//.exec(init.url);
        if (m) {
            extractedAdamId = m[1];
        }
    }

    if (segments.some((s) => s.key === 'track') && (!keyUri || !extractedAdamId)) throw new Error(t('err.m3u8Key'));
    
    const hasByteRanges = segments[0].start !== undefined;
    const size = hasByteRanges ? segments[segments.length - 1].end + 1 : 0;
    return { url: init.url, adamId: extractedAdamId, keyUri, init, segments, duration, size, hasByteRanges };
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(resolve, ms);
      if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
    });
  }

  const isAbort = (err) => err && err.name === 'AbortError';

  class Track {
    static async open(m3u8Url, signal) {
      if (typeof m3u8Url === 'string' && m3u8Url.includes('/api/mv_info')) {
        const helper = await ensureAmFFmpegHelper();
        return helper.openMvTrack(m3u8Url, signal);
      }
      const res = await fetch(m3u8Url, { signal });
      if (!res.ok) throw new Error(t('err.m3u8Http', { status: res.status }));
      const track = new Track(parseMediaPlaylist(await res.text(), res.url || m3u8Url));
      
      if (!(track.keyUri && track.keyUri.includes('linear'))) {
          track.template().catch(() => {});
      }
      return track;
    }

    constructor(playlist) {
      Object.assign(this, playlist);
    }

    template() {
      return this.keyUri ? fetchTemplate(this.adamId, this.keyUri) : Promise.resolve(null);
    }

    async fetchPiece(piece, signal) {
      const length = piece.end !== undefined ? piece.end - piece.start + 1 : undefined;
      const targetUrl = piece.url || this.url;
      
      for (let attempt = 0; ; attempt++) {
        try {
          const headers = {};
          if (piece.end !== undefined) headers.Range = `bytes=${piece.start}-${piece.end}`;
          
          const res = await fetch(targetUrl, { headers, signal, cache: 'no-store' });
          if (!res.ok) throw new Error(t('err.segmentHttp', { status: res.status }));
          
          let buf;
          if (res.body && typeof res.body.getReader === 'function') {
              const reader = res.body.getReader();
              const contentLen = parseInt(res.headers.get('content-length') || '0', 10);
              const canPrealloc = res.status === 206 && length !== undefined && (contentLen === 0 || contentLen === length);
              let u8 = canPrealloc ? new Uint8Array(length) : null;
              let chunks = canPrealloc ? null : [];
              let downloaded = 0;
              const targetLength = (res.status === 200 && piece.end !== undefined) ? (piece.end + 1) : Infinity;
              try {
                  while (downloaded < targetLength) {
                      const { done, value } = await reader.read();
                      if (done) break;
                      if (value) {
                          if (global.__amRealNetworkBytes !== undefined) {
                              global.__amRealNetworkBytes += value.byteLength;
                          }
                          if (u8) {
                              if (downloaded + value.byteLength <= u8.byteLength) {
                                  u8.set(value, downloaded);
                                  downloaded += value.byteLength;
                              } else {
                                  chunks = [u8.subarray(0, downloaded), value];
                                  u8 = null;
                                  downloaded += value.byteLength;
                              }
                          } else {
                              chunks.push(value);
                              downloaded += value.byteLength;
                          }
                          if (downloaded >= targetLength) {
                              reader.cancel();
                              break;
                          }
                      }
                  }
              } finally {
                  reader.releaseLock();
              }

              if (u8) {
                  buf = downloaded === u8.byteLength ? u8.buffer : u8.slice(0, downloaded).buffer;
              } else {
                  const merged = new Uint8Array(downloaded);
                  let offset = 0;
                  for (let chunk of chunks) {
                      merged.set(chunk, offset);
                      offset += chunk.byteLength;
                  }
                  buf = merged.buffer;
              }
          } else {
              buf = await res.arrayBuffer();
              if (global.__amRealNetworkBytes !== undefined) {
                  global.__amRealNetworkBytes += buf.byteLength;
              }
          }
          
          if (res.status === 200 && length !== undefined && buf.byteLength > length) {
              buf = buf.slice(piece.start, piece.end + 1);
          }
          if (length !== undefined && buf.byteLength !== length) {
              throw new Error(t('err.segmentLength', { got: buf.byteLength, want: length }));
          }
          return buf;
        } catch (err) {
          if (isAbort(err) || attempt >= 3) throw err;
          await sleep(500 * 2 ** attempt, signal);
        }
      }
    }

    async decryptPiece(piece, buf, totalDelta = 0, alacInfo = null, withMeta = false) {
      if (piece.init) return pool.run({ kind: 'init', buf });
      const info = alacInfo
        ? {
            frameLength: alacInfo.frameLength,
            bitDepth: alacInfo.bitDepth,
            channels: alacInfo.channels,
            cookie: alacInfo.cookie,
          }
        : null;
      if (piece.key === 'fixed') {
        return pool.run({ kind: 'frag', key: 'fixed', totalDelta, buf, alacInfo: info, returnMeta: withMeta });
      }
      if (piece.key === 'track') {
        if (this.keyUri && this.keyUri.includes('linear')) {
          if (totalDelta || info) {
            return pool.run({ kind: 'frag', totalDelta, buf, alacInfo: info, returnMeta: withMeta });
          }
          return withMeta ? { buf, extraDelta: 0, maxRepairedSz: 0 } : buf;
        }
        return pool.run({
          kind: 'frag',
          key: this.keyUri,
          template: await this.template(),
          totalDelta,
          buf,
          alacInfo: info,
          returnMeta: withMeta,
        });
      }
      if (totalDelta || info) {
        return pool.run({ kind: 'frag', totalDelta, buf, alacInfo: info, returnMeta: withMeta });
      }
      return withMeta ? { buf, extraDelta: 0, maxRepairedSz: 0 } : buf;
    }

    async load(piece, signal, totalDelta = 0, alacInfo = null, withMeta = false) {
      const needTemplate = piece.key === 'track' && !(this.keyUri && this.keyUri.includes('linear'));
      const [buf] = await Promise.all([this.fetchPiece(piece, signal), needTemplate ? this.template() : null]);
      return this.decryptPiece(piece, buf, totalDelta, alacInfo, withMeta);
    }
  } 

  function opfsSupported() {
    return !!(global.isSecureContext && navigator.storage && navigator.storage.getDirectory);
  }

  async function opfsDir() {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle(OPFS_DIR, { create: true });
  }

  async function removeOpfsFile(name) {
    try { await (await opfsDir()).removeEntry(name); } catch {}
  }

  const idleFileWorkers = [];

  function acquireFileWorker() {
    return idleFileWorkers.pop() || new WorkerClient();
  }

  function releaseFileWorker(worker) {
    if (idleFileWorkers.length < 3) idleFileWorkers.push(worker);
    else worker.terminate();
  }

  class OpfsSink {
    static async open(size) {
      if (navigator.storage.estimate) {
        const { quota, usage } = await navigator.storage.estimate();
        if (quota && size > 0 && quota - (usage || 0) < size * 1.05) throw new Error('OPFS 剩余配额不足');
      }
      const name = Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.m4a';
      const worker = acquireFileWorker();
      try {
        await worker.call('file-open', { dir: OPFS_DIR, name });
      } catch (err) {
        worker.terminate();
        await removeOpfsFile(name);
        throw err;
      }
      return new OpfsSink(worker, name);
    }

    constructor(worker, name) {
      this.kind = 'opfs';
      this.worker = worker;
      this.name = name;
    }

    write(at, buf) {
      return this.worker.call('file-write', { at, buf }, [buf]);
    }

    async finish() {
      await this.worker.call('file-close');
      releaseFileWorker(this.worker);
      this.worker = null;
      return (await (await opfsDir()).getFileHandle(this.name)).getFile();
    }

    async abort() {
      if (this.worker) {
        try { await this.worker.call('file-close'); } catch {}
        releaseFileWorker(this.worker);
        this.worker = null;
      }
      await removeOpfsFile(this.name);
    }

    cleanup() {
      removeOpfsFile(this.name);
    }
  }

  class MemorySink {
    constructor() {
      this.kind = 'memory';
      this.parts = [];
      this.headerBuf = null;
    }

    write(at, buf) {
      if (at === 0 && !this.headerBuf) {
        this.headerBuf = new Uint8Array(buf);
        return;
      }
      if (this.headerBuf && at + buf.byteLength <= this.headerBuf.byteLength) {
        this.headerBuf.set(new Uint8Array(buf), at);
        return;
      }
      this.parts.push([at, new Blob([buf])]);
    }

    finish(mime = 'audio/mp4') {
      this.parts.sort((a, b) => a[0] - b[0]);
      const out = this.headerBuf ? [this.headerBuf, ...this.parts.map((p) => p[1])] : this.parts.map((p) => p[1]);
      return new Blob(out, { type: mime });
    }

    abort() {
      this.parts = [];
      this.headerBuf = null;
    }

    cleanup() {}
  }

  async function openSink(size) {
    if (opfsSupported()) {
      try {
        return await OpfsSink.open(size);
      } catch (err) {
        console.warn('[am-hook] OPFS 不可用，改用内存缓存下载', err);
      }
    }
    return new MemorySink();
  }

  function saveFile(file, fileName, cleanup) {
    if (global.__am_blob_tasks) {
      const taskKey = Object.keys(global.__am_blob_tasks).find(k => fileName.includes(k) || k.includes(fileName));
      if (taskKey) {
        global.__am_blob_tasks[taskKey](file, cleanup);
        return;
      }
    }
    const url = URL.createObjectURL(file);
    let cleaned = false;
    const doClean = () => {
      if (cleaned) return;
      cleaned = true;
      URL.revokeObjectURL(url);
      cleanup();
    };
    const a = Object.assign(document.createElement('a'), { href: url, download: fileName });
    a.style.display = 'none';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(doClean, KEEP_SAVED_MS);
  }

  function coalescePieces(track) {
    if (!track.hasByteRanges || track.segments.length <= 1) {
      return [track.init, ...track.segments];
    }
    const totalSize = track.size || 0;
    const MERGE_MAX_BYTES = totalSize >= 30 * 1024 * 1024
      ? 3840 * 1024
      : (totalSize >= 12 * 1024 * 1024 ? 2560 * 1024 : 1536 * 1024);
    const merged = [track.init];
    let cur = null;
    for (const seg of track.segments) {
      const canMerge =
        cur &&
        cur.url === seg.url &&
        cur.key === seg.key &&
        cur.end + 1 === seg.start &&
        (seg.end - cur.start + 1) <= MERGE_MAX_BYTES;
      if (canMerge) {
        cur.end = seg.end;
        cur.duration += seg.duration || 0;
      } else {
        cur = { ...seg };
        merged.push(cur);
      }
    }
    return merged;
  }

  function extractAlacInfo(initBuf) {
    const b = new Uint8Array(initBuf);
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const readBox = (pos, end) => {
      if (pos + 8 > end) return null;
      let size = dv.getUint32(pos, false);
      const type = String.fromCharCode(b[pos + 4], b[pos + 5], b[pos + 6], b[pos + 7]);
      let hdr = 8;
      if (size === 1) {
        if (pos + 16 > end) return null;
        size = dv.getUint32(pos + 8, false) * 4294967296 + dv.getUint32(pos + 12, false);
        hdr = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < hdr || pos + size > end) return null;
      return { start: pos, dataStart: pos + hdr, end: pos + size, type };
    };
    const scan = (start, end) => {
      let pos = start;
      while (pos + 8 <= end) {
        const box = readBox(pos, end);
        if (!box) break;
        if (box.type === 'stsd' && box.dataStart + 8 <= box.end) {
          const count = dv.getUint32(box.dataStart + 4, false);
          let ep = box.dataStart + 8;
          for (let i = 0; i < count && ep + 8 <= box.end; i++) {
            const eb = readBox(ep, box.end);
            if (!eb) break;
            if (eb.type === 'alac') {
              let childOff = 28;
              if (eb.dataStart + 10 <= eb.end) {
                const ver = dv.getUint16(eb.dataStart + 8, false);
                if (ver === 1) childOff = 44;
                else if (ver === 2) childOff = 64;
              }
              let cp = eb.dataStart + childOff;
              while (cp + 8 <= eb.end) {
                const cb = readBox(cp, eb.end);
                if (!cb) break;
                if (cb.type === 'alac') {
                  let cfgOff = cb.dataStart;
                  if (cb.end - cb.dataStart >= 28) {
                    const b5 = b[cb.dataStart + 4 + 5];
                    if (b[cb.dataStart + 4 + 4] === 0 && (b5 === 16 || b5 === 20 || b5 === 24 || b5 === 32)) {
                      cfgOff = cb.dataStart + 4;
                    }
                  }
                  if (cfgOff + 24 <= cb.end) {
                    const cookie = b.slice(cfgOff, cfgOff + 24);
                    const cdv = new DataView(cookie.buffer);
                    const frameLength = cdv.getUint32(0, false);
                    const bitDepth = cookie[5];
                    const channels = cookie[9];
                    const maxFrameBytes = cdv.getUint32(12, false);
                    const sampleRate = cdv.getUint32(20, false);
                    if (frameLength > 0 && channels > 0 && bitDepth > 0) {
                      return { frameLength, bitDepth, channels, maxFrameBytes, sampleRate, cookie };
                    }
                  }
                }
                cp = cb.end;
              }
            }
            ep = eb.end;
          }
        } else if (box.type === 'moov' || box.type === 'trak' || box.type === 'mdia' || box.type === 'minf' || box.type === 'stbl') {
          const found = scan(box.dataStart, box.end);
          if (found) return found;
        }
        pos = box.end;
      }
      return null;
    };
    return scan(0, b.byteLength);
  }

  function findAlacMaxFrameBytesOffset(initBuf) {
    const b = new Uint8Array(initBuf);
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const readBox = (pos, end) => {
      if (pos + 8 > end) return null;
      let size = dv.getUint32(pos, false);
      const type = String.fromCharCode(b[pos + 4], b[pos + 5], b[pos + 6], b[pos + 7]);
      let hdr = 8;
      if (size === 1) {
        if (pos + 16 > end) return null;
        size = dv.getUint32(pos + 8, false) * 4294967296 + dv.getUint32(pos + 12, false);
        hdr = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < hdr || pos + size > end) return null;
      return { start: pos, dataStart: pos + hdr, end: pos + size, type };
    };
    const scan = (start, end) => {
      let pos = start;
      while (pos + 8 <= end) {
        const box = readBox(pos, end);
        if (!box) break;
        if (box.type === 'stsd' && box.dataStart + 8 <= box.end) {
          const count = dv.getUint32(box.dataStart + 4, false);
          let ep = box.dataStart + 8;
          for (let i = 0; i < count && ep + 8 <= box.end; i++) {
            const eb = readBox(ep, box.end);
            if (!eb) break;
            if (eb.type === 'alac') {
              let childOff = 28;
              if (eb.dataStart + 10 <= eb.end) {
                const ver = dv.getUint16(eb.dataStart + 8, false);
                if (ver === 1) childOff = 44;
                else if (ver === 2) childOff = 64;
              }
              let cp = eb.dataStart + childOff;
              while (cp + 8 <= eb.end) {
                const cb = readBox(cp, eb.end);
                if (!cb) break;
                if (cb.type === 'alac') {
                  let cfgOff = cb.dataStart;
                  if (cb.end - cb.dataStart >= 28) {
                    const b5 = b[cb.dataStart + 4 + 5];
                    if (b[cb.dataStart + 4 + 4] === 0 && (b5 === 16 || b5 === 20 || b5 === 24 || b5 === 32)) {
                      cfgOff = cb.dataStart + 4;
                    }
                  }
                  if (cfgOff + 24 <= cb.end) return cfgOff + 12;
                }
                cp = cb.end;
              }
            }
            ep = eb.end;
          }
        } else if (box.type === 'moov' || box.type === 'trak' || box.type === 'mdia' || box.type === 'minf' || box.type === 'stbl') {
          const found = scan(box.dataStart, box.end);
          if (found >= 0) return found;
        }
        pos = box.end;
      }
      return -1;
    };
    return scan(0, b.byteLength);
  }

  function shiftFragmentBaseOffsetsInPlace(u8, delta) {
    if (!delta || u8.byteLength < 8) return;
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const readBox = (pos, end) => {
      if (pos + 8 > end) return null;
      let size = dv.getUint32(pos, false);
      const type = String.fromCharCode(u8[pos + 4], u8[pos + 5], u8[pos + 6], u8[pos + 7]);
      let hdr = 8;
      if (size === 1) {
        if (pos + 16 > end) return null;
        size = dv.getUint32(pos + 8, false) * 4294967296 + dv.getUint32(pos + 12, false);
        hdr = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < hdr || pos + size > end) return null;
      return { start: pos, dataStart: pos + hdr, end: pos + size, type };
    };
    let pos = 0;
    while (pos + 8 <= u8.byteLength) {
      const box = readBox(pos, u8.byteLength);
      if (!box) break;
      if (box.type === 'moof') {
        let mp = box.dataStart;
        while (mp + 8 <= box.end) {
          const child = readBox(mp, box.end);
          if (!child) break;
          if (child.type === 'traf') {
            let tp = child.dataStart;
            while (tp + 8 <= child.end) {
              const tb = readBox(tp, child.end);
              if (!tb) break;
              if (tb.type === 'tfhd' && tb.dataStart + 8 <= tb.end) {
                const flags = dv.getUint32(tb.dataStart, false) & 0xffffff;
                if ((flags & 0x000001) && tb.dataStart + 16 <= tb.end) {
                  const pOff = tb.dataStart + 8;
                  const val = dv.getUint32(pOff, false) * 4294967296 + dv.getUint32(pOff + 4, false) + delta;
                  dv.setUint32(pOff, Math.floor(val / 4294967296) >>> 0, false);
                  dv.setUint32(pOff + 4, val >>> 0, false);
                }
              }
              tp = tb.end;
            }
          }
          mp = child.end;
        }
      } else if (box.type === 'sidx') {
        u8.set([0x66, 0x72, 0x65, 0x65], box.start + 4);
      }
      pos = box.end;
    }
  }

  function readBoxHdrU8(u8, dv, pos, end) {
    if (pos + 8 > end) return null;
    let size = dv.getUint32(pos, false);
    const type = String.fromCharCode(u8[pos + 4], u8[pos + 5], u8[pos + 6], u8[pos + 7]);
    let hdr = 8;
    if (size === 1) {
      if (pos + 16 > end) return null;
      size = dv.getUint32(pos + 8, false) * 4294967296 + dv.getUint32(pos + 12, false);
      hdr = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < hdr || pos + size > end) return null;
    return { start: pos, dataStart: pos + hdr, end: pos + size, size, type };
  }

  function readChildBoxesU8(u8, dv, start, end) {
    const list = [];
    let pos = start;
    while (pos + 8 <= end) {
      const box = readBoxHdrU8(u8, dv, pos, end);
      if (!box) break;
      list.push(box);
      pos = box.end;
    }
    return list;
  }

  function putU64(dv, off, val) {
    const bi = typeof val === 'bigint' ? val : BigInt(Math.max(0, Math.floor(val)));
    dv.setUint32(off, Number((bi >> 32n) & 0xffffffffn), false);
    dv.setUint32(off + 4, Number(bi & 0xffffffffn), false);
  }

  function getU64(dv, off) {
    return dv.getUint32(off, false) * 4294967296 + dv.getUint32(off + 4, false);
  }

  function buildFreeBox(size) {
    if (size < 8) return new Uint8Array(0);
    const buf = new Uint8Array(size);
    new DataView(buf.buffer).setUint32(0, size >>> 0, false);
    buf.set([0x66, 0x72, 0x65, 0x65], 4);
    return buf;
  }

  function buildGlobalSidx(trackId, timescale, earliestPTS, firstOffset, frags) {
    const size = 40 + 12 * frags.length;
    const buf = new Uint8Array(size);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, size >>> 0, false);
    buf.set([0x73, 0x69, 0x64, 0x78], 4);
    buf[8] = 1;
    dv.setUint32(12, trackId >>> 0, false);
    dv.setUint32(16, timescale >>> 0, false);
    putU64(dv, 20, earliestPTS);
    putU64(dv, 28, firstOffset);
    dv.setUint16(38, frags.length & 0xffff, false);
    let off = 40;
    for (let i = 0; i < frags.length; i++) {
      const f = frags[i];
      dv.setUint32(off, (f.size & 0x7fffffff) >>> 0, false);
      dv.setUint32(off + 4, f.duration >>> 0, false);
      dv.setUint32(off + 8, ((1 << 31) | (1 << 28)) >>> 0, false);
      off += 12;
    }
    return buf;
  }

  function buildMfra(trackId, frags) {
    const tfraSize = 24 + 19 * frags.length;
    const mfroSize = 16;
    const mfraSize = 8 + tfraSize + mfroSize;
    const buf = new Uint8Array(mfraSize);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, mfraSize >>> 0, false);
    buf.set([0x6d, 0x66, 0x72, 0x61], 4);
    let off = 8;
    dv.setUint32(off, tfraSize >>> 0, false);
    buf.set([0x74, 0x66, 0x72, 0x61], off + 4);
    buf[off + 8] = 1;
    dv.setUint32(off + 12, trackId >>> 0, false);
    dv.setUint32(off + 20, frags.length >>> 0, false);
    off += 24;
    for (let i = 0; i < frags.length; i++) {
      const f = frags[i];
      putU64(dv, off, f.baseTime);
      putU64(dv, off + 8, f.moofOffset);
      buf[off + 16] = 1;
      buf[off + 17] = 1;
      buf[off + 18] = 1;
      off += 19;
    }
    dv.setUint32(off, mfroSize >>> 0, false);
    buf.set([0x6d, 0x66, 0x72, 0x6f], off + 4);
    dv.setUint32(off + 12, mfraSize >>> 0, false);
    return buf;
  }

  function extractInitIndexInfo(initBufOrU8) {
    const u8 = initBufOrU8 instanceof Uint8Array ? initBufOrU8 : new Uint8Array(initBufOrU8);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const info = {
      hasMvex: false,
      movieTimescale: 0,
      trackId: 0,
      mediaTimescale: 0,
      defaultSampleDur: 0,
      defaultSampleSize: 0,
      mvhdDur: null,
      mehdDur: null,
      tkhdDur: null,
      mdhdDur: null,
    };
    const topBoxes = readChildBoxesU8(u8, dv, 0, u8.byteLength);
    const moov = topBoxes.find((b) => b.type === 'moov');
    if (!moov) return info;
    const moovChildren = readChildBoxesU8(u8, dv, moov.dataStart, moov.end);

    const mvhd = moovChildren.find((b) => b.type === 'mvhd');
    if (mvhd && mvhd.dataStart < mvhd.end) {
      const ver = u8[mvhd.dataStart];
      const tsOff = mvhd.dataStart + (ver === 1 ? 20 : 12);
      const durOff = mvhd.dataStart + (ver === 1 ? 24 : 16);
      const durLen = ver === 1 ? 8 : 4;
      if (tsOff + 4 <= mvhd.end) info.movieTimescale = dv.getUint32(tsOff, false);
      if (durOff + durLen <= mvhd.end) info.mvhdDur = { offset: durOff, version: ver };
    }

    let chosen = null;
    for (let i = 0; i < moovChildren.length; i++) {
      const trak = moovChildren[i];
      if (trak.type !== 'trak') continue;
      const ti = { isAudio: false, trackId: 0, timescale: 0, tkhdDur: null, mdhdDur: null };
      const trakChildren = readChildBoxesU8(u8, dv, trak.dataStart, trak.end);
      const tkhd = trakChildren.find((b) => b.type === 'tkhd');
      if (tkhd && tkhd.dataStart < tkhd.end) {
        const ver = u8[tkhd.dataStart];
        const idOff = tkhd.dataStart + (ver === 1 ? 20 : 12);
        const durOff = tkhd.dataStart + (ver === 1 ? 28 : 20);
        const durLen = ver === 1 ? 8 : 4;
        if (idOff + 4 <= tkhd.end) ti.trackId = dv.getUint32(idOff, false);
        if (durOff + durLen <= tkhd.end) ti.tkhdDur = { offset: durOff, version: ver };
      }
      const mdia = trakChildren.find((b) => b.type === 'mdia');
      if (mdia) {
        const mdiaChildren = readChildBoxesU8(u8, dv, mdia.dataStart, mdia.end);
        const hdlr = mdiaChildren.find((b) => b.type === 'hdlr');
        if (hdlr && hdlr.dataStart + 12 <= hdlr.end) {
          const ht = String.fromCharCode(
            u8[hdlr.dataStart + 8],
            u8[hdlr.dataStart + 9],
            u8[hdlr.dataStart + 10],
            u8[hdlr.dataStart + 11]
          );
          if (ht === 'soun') ti.isAudio = true;
        }
        const mdhd = mdiaChildren.find((b) => b.type === 'mdhd');
        if (mdhd && mdhd.dataStart < mdhd.end) {
          const ver = u8[mdhd.dataStart];
          const tsOff = mdhd.dataStart + (ver === 1 ? 20 : 12);
          const durOff = mdhd.dataStart + (ver === 1 ? 24 : 16);
          const durLen = ver === 1 ? 8 : 4;
          if (tsOff + 4 <= mdhd.end) ti.timescale = dv.getUint32(tsOff, false);
          if (durOff + durLen <= mdhd.end) ti.mdhdDur = { offset: durOff, version: ver };
        }
      }
      if (!chosen || (ti.isAudio && !chosen.isAudio)) chosen = ti;
    }

    if (chosen) {
      info.trackId = chosen.trackId;
      info.mediaTimescale = chosen.timescale;
      info.tkhdDur = chosen.tkhdDur;
      info.mdhdDur = chosen.mdhdDur;
    }
    if (!info.movieTimescale) info.movieTimescale = 1000;
    if (!info.trackId) info.trackId = 1;
    if (!info.mediaTimescale) info.mediaTimescale = info.movieTimescale;

    const mvex = moovChildren.find((b) => b.type === 'mvex');
    if (mvex) {
      info.hasMvex = true;
      const mvexChildren = readChildBoxesU8(u8, dv, mvex.dataStart, mvex.end);
      for (let i = 0; i < mvexChildren.length; i++) {
        const child = mvexChildren[i];
        if (child.type === 'mehd' && child.dataStart + 4 <= child.end) {
          const ver = u8[child.dataStart];
          const durLen = ver === 1 ? 8 : 4;
          if (child.dataStart + 4 + durLen <= child.end) {
            info.mehdDur = { offset: child.dataStart + 4, version: ver };
          }
        } else if (child.type === 'trex' && child.dataStart + 20 <= child.end) {
          const tid = dv.getUint32(child.dataStart + 4, false);
          if (tid === info.trackId || info.defaultSampleDur === 0) {
            info.defaultSampleDur = dv.getUint32(child.dataStart + 12, false);
            info.defaultSampleSize = dv.getUint32(child.dataStart + 16, false);
          }
        }
      }
    }
    return info;
  }

  function scaleDurationBigInt(val, fromTS, toTS) {
    const v = typeof val === 'bigint' ? val : BigInt(Math.max(0, Math.floor(val)));
    if (v === 0n || !fromTS || !toTS || fromTS === toTS) return v;
    const f = BigInt(fromTS);
    const t = BigInt(toTS);
    return (v * t + f / 2n) / f;
  }

  function encodeDurationField(field, val) {
    const bi = typeof val === 'bigint' ? val : BigInt(Math.max(0, Math.floor(val)));
    if (field.version === 1) {
      const b = new Uint8Array(8);
      putU64(new DataView(b.buffer), 0, bi);
      return b;
    }
    const clamped = bi > 0xffffffffn ? 0xffffffff : Number(bi);
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, clamped >>> 0, false);
    return b;
  }

  function patchInitDurationsInPlace(initU8, info, totalMediaDur) {
    if (!totalMediaDur) return;
    const mediaBi = BigInt(Math.max(0, Math.floor(totalMediaDur)));
    const movieBi = scaleDurationBigInt(mediaBi, info.mediaTimescale, info.movieTimescale);
    const pairs = [
      [info.mvhdDur, movieBi],
      [info.mehdDur, movieBi],
      [info.tkhdDur, movieBi],
      [info.mdhdDur, mediaBi],
    ];
    for (let i = 0; i < pairs.length; i++) {
      const [field, val] = pairs[i];
      if (!field) continue;
      const enc = encodeDurationField(field, val);
      if (field.offset + enc.byteLength <= initU8.byteLength) {
        initU8.set(enc, field.offset);
      }
    }
  }

  async function patchInitDurationsWritable(writable, info, totalMediaDur) {
    if (!totalMediaDur) return;
    const mediaBi = BigInt(Math.max(0, Math.floor(totalMediaDur)));
    const movieBi = scaleDurationBigInt(mediaBi, info.mediaTimescale, info.movieTimescale);
    const pairs = [
      [info.mvhdDur, movieBi],
      [info.mehdDur, movieBi],
      [info.tkhdDur, movieBi],
      [info.mdhdDur, mediaBi],
    ];
    for (let i = 0; i < pairs.length; i++) {
      const [field, val] = pairs[i];
      if (!field) continue;
      await writable.write({ type: 'write', position: field.offset, data: encodeDurationField(field, val) });
    }
  }

  function patchMoofTfhdOffsetU8(moofU8, delta) {
    if (!delta || moofU8.byteLength < 8) return;
    const dv = new DataView(moofU8.buffer, moofU8.byteOffset, moofU8.byteLength);
    const moof = readBoxHdrU8(moofU8, dv, 0, moofU8.byteLength);
    if (!moof) return;
    const children = readChildBoxesU8(moofU8, dv, moof.dataStart, moof.end);
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child.type !== 'traf') continue;
      const tBoxes = readChildBoxesU8(moofU8, dv, child.dataStart, child.end);
      for (let j = 0; j < tBoxes.length; j++) {
        const tb = tBoxes[j];
        if (tb.type === 'tfhd' && tb.dataStart + 8 <= tb.end) {
          const flags = dv.getUint32(tb.dataStart, false) & 0xffffff;
          if ((flags & 0x000001) && tb.dataStart + 16 <= tb.end) {
            const pOff = tb.dataStart + 8;
            putU64(dv, pOff, getU64(dv, pOff) + delta);
          }
        }
      }
    }
  }

  function normalizeAndIndexMoofMdat(
    moofU8,
    mdatLen,
    mdatHdrLen,
    moofOffset,
    seqNum,
    expectedBaseTime,
    hasExpectedBaseTime,
    initInfo,
    extraDelta
  ) {
    const dv = new DataView(moofU8.buffer, moofU8.byteOffset, moofU8.byteLength);
    const moofHdr = readBoxHdrU8(moofU8, dv, 0, moofU8.byteLength);
    if (!moofHdr) throw new Error('无效的 moof 头');
    const moofLen = moofU8.byteLength;
    const expectedRelDataOff = moofLen + mdatHdrLen;
    const mdatPayloadAbs = moofOffset + expectedRelDataOff;
    const mdatEndAbs = moofOffset + moofLen + mdatLen;

    let recorded = false;
    let fragDur = 0;
    let fragBaseTime = 0;
    let hasPrimaryTraf = false;

    const moofChildren = readChildBoxesU8(moofU8, dv, moofHdr.dataStart, moofHdr.end);
    for (let i = 0; i < moofChildren.length; i++) {
      const child = moofChildren[i];
      if (child.type === 'mfhd') {
        if (child.dataStart + 8 <= child.end) {
          if (dv.getUint32(child.dataStart + 4, false) !== (seqNum >>> 0)) {
            dv.setUint32(child.dataStart + 4, seqNum >>> 0, false);
          }
        }
      } else if (child.type === 'traf') {
        let trackId = 0;
        let hasBaseDataOffset = false;
        let baseDataOffsetOff = -1;
        let baseDataOffset = 0;
        let defSampleDur = initInfo.defaultSampleDur || 0;
        let hasTfdt = false;
        let tfdtVer = 0;
        let tfdtOff = -1;
        let tfdtBaseTime = 0;
        let hasFirstTrunOff = false;
        let firstTrunOffPos = -1;
        let firstTrunDataOff = 0;
        let trafDur = 0;

        const trafChildren = readChildBoxesU8(moofU8, dv, child.dataStart, child.end);
        for (let j = 0; j < trafChildren.length; j++) {
          const tb = trafChildren[j];
          if (tb.type === 'tfhd' && tb.dataStart + 8 <= tb.end) {
            const flags = dv.getUint32(tb.dataStart, false) & 0xffffff;
            trackId = dv.getUint32(tb.dataStart + 4, false);
            let c = tb.dataStart + 8;
            if (flags & 0x000001) {
              if (c + 8 <= tb.end) {
                hasBaseDataOffset = true;
                baseDataOffsetOff = c;
                baseDataOffset = getU64(dv, c);
              }
              c += 8;
            }
            if (flags & 0x000002) c += 4;
            if (flags & 0x000008) {
              if (c + 4 <= tb.end) defSampleDur = dv.getUint32(c, false);
              c += 4;
            }
          } else if (tb.type === 'tfdt' && tb.dataStart + 4 <= tb.end) {
            const ver = moofU8[tb.dataStart];
            if (ver === 1 && tb.dataStart + 12 <= tb.end) {
              hasTfdt = true;
              tfdtVer = 1;
              tfdtOff = tb.dataStart + 4;
              tfdtBaseTime = getU64(dv, tfdtOff);
            } else if (ver === 0 && tb.dataStart + 8 <= tb.end) {
              hasTfdt = true;
              tfdtVer = 0;
              tfdtOff = tb.dataStart + 4;
              tfdtBaseTime = dv.getUint32(tfdtOff, false);
            }
          } else if (tb.type === 'trun' && tb.dataStart + 8 <= tb.end) {
            const flags = dv.getUint32(tb.dataStart, false) & 0xffffff;
            const count = dv.getUint32(tb.dataStart + 4, false);
            let c = tb.dataStart + 8;
            if (flags & 0x000001) {
              if (c + 4 <= tb.end && !hasFirstTrunOff) {
                hasFirstTrunOff = true;
                firstTrunOffPos = c;
                firstTrunDataOff = dv.getInt32(c, false);
              }
              c += 4;
            }
            if (flags & 0x000004) c += 4;
            const hasDur = (flags & 0x000100) !== 0;
            const hasSize = (flags & 0x000200) !== 0;
            const hasFlags = (flags & 0x000400) !== 0;
            const hasCto = (flags & 0x000800) !== 0;
            if (!hasDur) {
              trafDur += count * defSampleDur;
            } else {
              for (let s = 0; s < count; s++) {
                if (c + 4 > tb.end) break;
                trafDur += dv.getUint32(c, false);
                c += 4;
                if (hasSize) c += 4;
                if (hasFlags) c += 4;
                if (hasCto) c += 4;
              }
            }
          }
        }

        if (hasBaseDataOffset) {
          if (hasFirstTrunOff && firstTrunDataOff >= expectedRelDataOff && firstTrunDataOff <= moofLen + mdatLen) {
            putU64(dv, baseDataOffsetOff, moofOffset);
          } else {
            const shifted = baseDataOffset + extraDelta;
            const sampleAbs = shifted + (hasFirstTrunOff ? firstTrunDataOff : 0);
            if (shifted >= 0 && sampleAbs >= mdatPayloadAbs && sampleAbs <= mdatEndAbs) {
              putU64(dv, baseDataOffsetOff, shifted);
            } else if (hasFirstTrunOff) {
              putU64(dv, baseDataOffsetOff, moofOffset);
              dv.setInt32(firstTrunOffPos, expectedRelDataOff, false);
            } else {
              putU64(dv, baseDataOffsetOff, mdatPayloadAbs);
            }
          }
        } else if (hasFirstTrunOff) {
          if (firstTrunDataOff < expectedRelDataOff || firstTrunDataOff > moofLen + mdatLen) {
            dv.setInt32(firstTrunOffPos, expectedRelDataOff, false);
          }
        }

        const isPrimary = (trackId === initInfo.trackId) || (!hasPrimaryTraf && !recorded);
        if (isPrimary) {
          if (trackId === initInfo.trackId) hasPrimaryTraf = true;
          let baseTime = tfdtBaseTime;
          if (hasExpectedBaseTime) {
            if (hasTfdt && tfdtBaseTime !== expectedBaseTime) {
              if (tfdtVer === 1) {
                putU64(dv, tfdtOff, expectedBaseTime);
                baseTime = expectedBaseTime;
              } else if (expectedBaseTime <= 0xffffffff) {
                dv.setUint32(tfdtOff, expectedBaseTime >>> 0, false);
                baseTime = expectedBaseTime;
              }
            } else if (!hasTfdt) {
              baseTime = expectedBaseTime;
            }
          } else if (!hasTfdt) {
            baseTime = 0;
          }
          fragBaseTime = baseTime;
          fragDur = trafDur;
          recorded = true;
        }
      }
    }

    return {
      moofOffset,
      size: moofLen + mdatLen,
      duration: fragDur,
      baseTime: fragBaseTime,
    };
  }

  async function rewriteDirectFileWithExactSidx(fileHandle, currentWritable, sidxSlotOffset, sidxReserveSize, initInfo, earliestPTS, frags) {
    let srcFile;
    if (fileHandle._isFallback && typeof fileHandle._snapshotBlob === 'function') {
      srcFile = fileHandle._snapshotBlob();
      if (typeof currentWritable.abort === 'function') await currentWritable.abort();
    } else {
      await currentWritable.close();
      srcFile = await fileHandle.getFile();
    }

    const sidxSize = 40 + 12 * frags.length;
    const delta = sidxSize - sidxReserveSize;
    const updatedFrags = frags.map((f) => ({
      moofOffset: f.moofOffset + delta,
      size: f.size,
      duration: f.duration,
      baseTime: f.baseTime,
    }));
    const sidxBuf = buildGlobalSidx(initInfo.trackId, initInfo.mediaTimescale, earliestPTS, 0, updatedFrags);
    const mfraBuf = buildMfra(initInfo.trackId, updatedFrags);

    const w = await fileHandle.createWritable();
    let totalWritten = 0;
    try {
      const headChunk = new Uint8Array(await srcFile.slice(0, sidxSlotOffset).arrayBuffer());
      await w.write(headChunk);
      totalWritten += headChunk.byteLength;

      await w.write(sidxBuf);
      totalWritten += sidxBuf.byteLength;

      const copyChunkSize = 2 * 1024 * 1024;
      for (let i = 0; i < frags.length; i++) {
        const f = frags[i];
        const origOff = f.moofOffset;
        const headRead = Math.min(16, f.size);
        const hdrU8 = new Uint8Array(await srcFile.slice(origOff, origOff + headRead).arrayBuffer());
        const hdrDv = new DataView(hdrU8.buffer);
        let moofSize = hdrDv.getUint32(0, false);
        if (moofSize === 1 && headRead >= 16) moofSize = getU64(hdrDv, 8);
        if (moofSize < 8 || moofSize > f.size) throw new Error('重写 sidx 时 moof 长度异常');

        const moofU8 = new Uint8Array(await srcFile.slice(origOff, origOff + moofSize).arrayBuffer());
        patchMoofTfhdOffsetU8(moofU8, delta);
        await w.write(moofU8);
        totalWritten += moofU8.byteLength;

        let remOff = origOff + moofSize;
        const remEnd = origOff + f.size;
        while (remOff < remEnd) {
          const step = Math.min(copyChunkSize, remEnd - remOff);
          const mdatPart = new Uint8Array(await srcFile.slice(remOff, remOff + step).arrayBuffer());
          await w.write(mdatPart);
          totalWritten += mdatPart.byteLength;
          remOff += step;
        }
      }

      await w.write(mfraBuf);
      totalWritten += mfraBuf.byteLength;
      await w.close();
      return totalWritten;
    } catch (err) {
      try {
        if (typeof w.abort === 'function') await w.abort();
        else await w.close();
      } catch {}
      throw err;
    }
  }

  async function buildIndexedFmp4Blob(injectedHeaderBuf, sourceBlob, splitPos, mimeType) {
    const rawHdrU8 = injectedHeaderBuf instanceof Uint8Array ? injectedHeaderBuf : new Uint8Array(injectedHeaderBuf);
    const rawHdrDv = new DataView(rawHdrU8.buffer, rawHdrU8.byteOffset, rawHdrU8.byteLength);
    const keepHdrParts = [];
    let cleanHdrLen = 0;
    let hPos = 0;
    while (hPos + 8 <= rawHdrU8.byteLength) {
      const box = readBoxHdrU8(rawHdrU8, rawHdrDv, hPos, rawHdrU8.byteLength);
      if (!box) {
        const rest = rawHdrU8.subarray(hPos);
        keepHdrParts.push(rest);
        cleanHdrLen += rest.byteLength;
        break;
      }
      if (
        box.type !== 'styp' &&
        box.type !== 'sidx' &&
        box.type !== 'mfra' &&
        box.type !== 'prft' &&
        box.type !== 'emsg'
      ) {
        const slice = rawHdrU8.subarray(box.start, box.end);
        keepHdrParts.push(slice);
        cleanHdrLen += slice.byteLength;
      }
      hPos = box.end;
    }

    let cleanHeaderU8;
    if (keepHdrParts.length === 1 && cleanHdrLen === rawHdrU8.byteLength) {
      cleanHeaderU8 = rawHdrU8.slice();
    } else {
      cleanHeaderU8 = new Uint8Array(cleanHdrLen);
      let cOff = 0;
      for (let i = 0; i < keepHdrParts.length; i++) {
        cleanHeaderU8.set(keepHdrParts[i], cOff);
        cOff += keepHdrParts[i].byteLength;
      }
    }

    const initInfo = extractInitIndexInfo(cleanHeaderU8);
    if (!initInfo.hasMvex) return null;

    const fileSize = sourceBlob.size;
    const entries = [];
    let pendingMoof = null;
    let curOff = splitPos;
    let loopCnt = 0;
    let pairCount = 0;

    while (curOff + 8 <= fileSize) {
      if (++loopCnt % 2000 === 0) await new Promise((r) => setTimeout(r, 0));
      const hdrSlice = await sourceBlob.slice(curOff, Math.min(curOff + 16, fileSize)).arrayBuffer();
      if (hdrSlice.byteLength < 8) {
        entries.push({ kind: 'raw', blob: sourceBlob.slice(curOff), size: fileSize - curOff });
        break;
      }
      const dvH = new DataView(hdrSlice);
      let sz = dvH.getUint32(0, false);
      const tp = String.fromCharCode(dvH.getUint8(4), dvH.getUint8(5), dvH.getUint8(6), dvH.getUint8(7));
      let hdrLen = 8;
      if (sz === 1) {
        if (hdrSlice.byteLength < 16) {
          entries.push({ kind: 'raw', blob: sourceBlob.slice(curOff), size: fileSize - curOff });
          break;
        }
        sz = getU64(dvH, 8);
        hdrLen = 16;
      } else if (sz === 0) {
        sz = fileSize - curOff;
      }
      if (sz < hdrLen || curOff + sz > fileSize) {
        entries.push({ kind: 'raw', blob: sourceBlob.slice(curOff), size: fileSize - curOff });
        break;
      }

      if (tp === 'styp' || tp === 'sidx' || tp === 'mfra' || tp === 'free' || tp === 'prft' || tp === 'emsg') {
      } else if (tp === 'moof') {
        if (pendingMoof) {
          entries.push({ kind: 'raw', blob: pendingMoof.u8, size: pendingMoof.u8.byteLength });
          pendingMoof = null;
        }
        const moofU8 = new Uint8Array(await sourceBlob.slice(curOff, curOff + sz).arrayBuffer());
        pendingMoof = { u8: moofU8, origOff: curOff };
      } else if (tp === 'mdat' && pendingMoof) {
        entries.push({
          kind: 'pair',
          moofU8: pendingMoof.u8,
          origMoofOff: pendingMoof.origOff,
          mdatBlob: sourceBlob.slice(curOff, curOff + sz),
          mdatLen: sz,
          mdatHdrLen: hdrLen,
        });
        pendingMoof = null;
        pairCount++;
      } else {
        entries.push({ kind: 'raw', blob: sourceBlob.slice(curOff, curOff + sz), size: sz });
      }
      curOff += sz;
    }
    if (pendingMoof) {
      entries.push({ kind: 'raw', blob: pendingMoof.u8, size: pendingMoof.u8.byteLength });
      pendingMoof = null;
    }

    if (pairCount === 0 || pairCount > 0xffff) return null;

    const sidxSize = 40 + 12 * pairCount;
    let absOffset = cleanHeaderU8.byteLength + sidxSize;
    const frags = [];
    const bodyParts = [];
    let seqNum = 1;
    let earliestPTS = 0;
    let expectedBaseTime = 0;
    let hasBaseTime = false;
    let totalMediaDur = 0;
    let leadingExtraBytes = 0;

    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.kind === 'pair') {
        const entry = normalizeAndIndexMoofMdat(
          e.moofU8,
          e.mdatLen,
          e.mdatHdrLen,
          absOffset,
          seqNum,
          expectedBaseTime,
          hasBaseTime,
          initInfo,
          absOffset - e.origMoofOff
        );
        if (!hasBaseTime) {
          earliestPTS = entry.baseTime;
          hasBaseTime = true;
        }
        expectedBaseTime = entry.baseTime + entry.duration;
        totalMediaDur += entry.duration;
        seqNum++;
        frags.push(entry);
        bodyParts.push(e.moofU8, e.mdatBlob);
        absOffset += e.moofU8.byteLength + e.mdatLen;
      } else {
        bodyParts.push(e.blob);
        if (frags.length > 0) {
          frags[frags.length - 1].size += e.size;
        } else {
          leadingExtraBytes += e.size;
        }
        absOffset += e.size;
      }
    }

    patchInitDurationsInPlace(cleanHeaderU8, initInfo, totalMediaDur);
    const sidxBuf = buildGlobalSidx(initInfo.trackId, initInfo.mediaTimescale, earliestPTS, leadingExtraBytes, frags);
    const mfraBuf = buildMfra(initInfo.trackId, frags);
    return new Blob([cleanHeaderU8, sidxBuf, ...bodyParts, mfraBuf], { type: mimeType || 'audio/mp4' });
  }

  async function download(track, fileName, { signal, onProgress, threads, concurrent, fileHandle, prepareInit, outputFormat, prepareFlacHeader } = {}) {
    if (track && track.isMv) {
      const helper = await ensureAmFFmpegHelper();
      return helper.downloadMvTrack(track, fileName, { signal, onProgress });
    }
    const ctl = new AbortController();
    const onAbort = () => ctl.abort(signal.reason);
    if (signal) {
      if (signal.aborted) throw signal.reason;
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const pieces = typeof coalescePieces === 'function' ? coalescePieces(track) : [track.init, ...track.segments];
    const elThreads = typeof document !== 'undefined' ? document.getElementById('downloadThreadCount') : null;
    const tracksParallel = elThreads ? Math.max(1, parseInt(elThreads.value, 10) || 3) : 3;
    const reqThreads = Math.max(1, Math.min(12, Number(threads || concurrent) || getDynamicConcurrency()));
    const safePerTrack = Math.max(2, Math.min(reqThreads, Math.ceil(24 / tracksParallel)));
    const concurrency = track.hasByteRanges ? Math.min(safePerTrack, Math.max(1, pieces.length - 1)) : 1;

    const isContiguous = !track.hasByteRanges || (
      pieces[0].start === 0 &&
      pieces.slice(1).every((p, idx) => p.start === pieces[idx].end + 1)
    );

    if (fileHandle && typeof fileHandle.createWritable === 'function' && isContiguous) {
      let writable = null;
      let flacWorker = null;
      let isFlacMode = false;
      const readyMap = new Map();
      let windowResolvers = [];
      const notifyWindow = () => {
        const list = windowResolvers;
        windowResolvers = [];
        for (const fn of list) fn();
      };

      try {
        let totalWritten = 0;
        let doneBytes = 0;

        const initReadyPromise = (async () => {
          let initBuf = await track.load(pieces[0], ctl.signal, 0, null);
          ctl.signal.throwIfAborted();
          const origInitLen = initBuf.byteLength;
          const alacInfo = extractAlacInfo(initBuf);

          if (outputFormat === 'flac' && alacInfo) {
            isFlacMode = true;
            flacWorker = acquireFileWorker();
            const cookieCopy = alacInfo.cookie.slice().buffer;
            const streamInfoBuf = await flacWorker.call('flac-open', { cookie: cookieCopy }, [cookieCopy]);
            ctl.signal.throwIfAborted();
            let flacHeader = null;
            if (typeof prepareFlacHeader === 'function') {
              flacHeader = await prepareFlacHeader(new Uint8Array(streamInfoBuf));
              ctl.signal.throwIfAborted();
            } else {
              const raw = new Uint8Array(42);
              raw.set([0x66, 0x4c, 0x61, 0x43, 0x80, 0x00, 0x00, 0x22], 0);
              raw.set(new Uint8Array(streamInfoBuf), 8);
              flacHeader = raw;
            }
            writable = await fileHandle.createWritable();
            await writable.write(flacHeader);
            totalWritten += flacHeader.byteLength;
            doneBytes += origInitLen;
            if (onProgress) onProgress(doneBytes, track.size > 0 ? track.size : 0);
            return { delta: 0, alacInfo };
          }

          if (typeof prepareInit === 'function') {
            initBuf = await prepareInit(initBuf);
            ctl.signal.throwIfAborted();
          }
          const alacMaxFrameOff = alacInfo ? findAlacMaxFrameBytesOffset(initBuf) : -1;
          const initInfo = extractInitIndexInfo(initBuf);
          const enableFmp4Index = Boolean(initInfo.hasMvex && track.segments && track.segments.length > 0);
          const sidxSlotOffset = initBuf.byteLength;
          const sidxReserveSize = enableFmp4Index ? (40 + 12 * track.segments.length) : 0;
          const delta = (initBuf.byteLength - origInitLen) + sidxReserveSize;

          writable = await fileHandle.createWritable();
          if (enableFmp4Index) {
            const combinedInit = new Uint8Array(initBuf.byteLength + sidxReserveSize);
            combinedInit.set(new Uint8Array(initBuf), 0);
            combinedInit.set(buildFreeBox(sidxReserveSize), initBuf.byteLength);
            await writable.write(combinedInit);
            totalWritten += combinedInit.byteLength;
          } else {
            await writable.write(new Uint8Array(initBuf));
            totalWritten += initBuf.byteLength;
          }
          doneBytes += origInitLen;
          if (onProgress) onProgress(doneBytes, track.size > 0 ? track.size : 0);
          return { delta, alacInfo, alacMaxFrameOff, initInfo, enableFmp4Index, sidxSlotOffset, sidxReserveSize };
        })();

        let next = 1;
        let nextWriteIdx = 1;
        let extraDelta = 0;
        let maxRepairedPkt = 0;
        let writeChain = Promise.resolve();
        const maxWindow = Math.max(4, concurrency * 2);

        const frags = [];
        let seqNum = 1;
        let earliestPTS = 0;
        let expectedBaseTime = 0;
        let hasBaseTime = false;
        let totalMediaDur = 0;
        let leadingExtraBytes = 0;
        let pendingMoofU8 = null;

        const waitWindow = async (idx) => {
          while (idx - nextWriteIdx >= maxWindow) {
            ctl.signal.throwIfAborted();
            await new Promise((resolve, reject) => {
              const onAbortWait = () => reject(ctl.signal.reason);
              ctl.signal.addEventListener('abort', onAbortWait, { once: true });
              windowResolvers.push(() => {
                ctl.signal.removeEventListener('abort', onAbortWait);
                resolve();
              });
            });
          }
        };

        const enqueueFlush = () => {
          writeChain = writeChain.then(async () => {
            const initMetaNow = await initReadyPromise;
            while (readyMap.has(nextWriteIdx)) {
              ctl.signal.throwIfAborted();
              const item = readyMap.get(nextWriteIdx);
              readyMap.delete(nextWriteIdx);
              nextWriteIdx++;
              notifyWindow();
              const chunkBuf = item.buf;
              if (isFlacMode) {
                const flacBuf = await flacWorker.call('flac-transcode', { buf: chunkBuf }, [chunkBuf]);
                ctl.signal.throwIfAborted();
                if (flacBuf.byteLength > 0) {
                  await writable.write(new Uint8Array(flacBuf));
                  totalWritten += flacBuf.byteLength;
                }
              } else if (initMetaNow.enableFmp4Index) {
                const chunkU8 = new Uint8Array(chunkBuf);
                const chunkDv = new DataView(chunkU8.buffer, chunkU8.byteOffset, chunkU8.byteLength);
                const outParts = [];
                let batchLen = 0;
                const pushPart = (u8Slice) => {
                  outParts.push(u8Slice);
                  batchLen += u8Slice.byteLength;
                };
                let pos = 0;
                while (pos + 8 <= chunkU8.byteLength) {
                  const box = readBoxHdrU8(chunkU8, chunkDv, pos, chunkU8.byteLength);
                  if (!box) {
                    const tail = chunkU8.subarray(pos);
                    pushPart(tail);
                    if (frags.length > 0) frags[frags.length - 1].size += tail.byteLength;
                    else leadingExtraBytes += tail.byteLength;
                    break;
                  }
                  if (
                    box.type === 'styp' ||
                    box.type === 'sidx' ||
                    box.type === 'mfra' ||
                    box.type === 'free' ||
                    box.type === 'prft' ||
                    box.type === 'emsg'
                  ) {
                    extraDelta -= box.end - box.start;
                  } else if (box.type === 'moof') {
                    if (pendingMoofU8) {
                      pushPart(pendingMoofU8);
                      pendingMoofU8 = null;
                    }
                    pendingMoofU8 = chunkU8.subarray(box.start, box.end);
                  } else if (box.type === 'mdat') {
                    const mdatSlice = chunkU8.subarray(box.start, box.end);
                    if (pendingMoofU8) {
                      const entry = normalizeAndIndexMoofMdat(
                        pendingMoofU8,
                        mdatSlice.byteLength,
                        box.dataStart - box.start,
                        totalWritten + batchLen,
                        seqNum,
                        expectedBaseTime,
                        hasBaseTime,
                        initMetaNow.initInfo,
                        extraDelta
                      );
                      if (!hasBaseTime) {
                        earliestPTS = entry.baseTime;
                        hasBaseTime = true;
                      }
                      expectedBaseTime = entry.baseTime + entry.duration;
                      totalMediaDur += entry.duration;
                      seqNum++;
                      frags.push(entry);
                      pushPart(pendingMoofU8);
                      pushPart(mdatSlice);
                      pendingMoofU8 = null;
                    } else {
                      pushPart(mdatSlice);
                      if (frags.length > 0) frags[frags.length - 1].size += mdatSlice.byteLength;
                      else leadingExtraBytes += mdatSlice.byteLength;
                    }
                  } else {
                    const boxSlice = chunkU8.subarray(box.start, box.end);
                    pushPart(boxSlice);
                    if (frags.length > 0) frags[frags.length - 1].size += boxSlice.byteLength;
                    else leadingExtraBytes += boxSlice.byteLength;
                  }
                  pos = box.end;
                }
                if (pendingMoofU8) {
                  pendingMoofU8 = pendingMoofU8.slice();
                }
                if (outParts.length === 1) {
                  await writable.write(outParts[0]);
                  totalWritten += batchLen;
                } else if (outParts.length > 1) {
                  const merged = new Uint8Array(batchLen);
                  let mOff = 0;
                  for (let p = 0; p < outParts.length; p++) {
                    merged.set(outParts[p], mOff);
                    mOff += outParts[p].byteLength;
                  }
                  await writable.write(merged);
                  totalWritten += batchLen;
                }
                extraDelta += item.extraDelta || 0;
                if ((item.maxRepairedSz || 0) > maxRepairedPkt) {
                  maxRepairedPkt = item.maxRepairedSz;
                }
              } else {
                const chunkU8 = new Uint8Array(chunkBuf);
                if (extraDelta !== 0) {
                  shiftFragmentBaseOffsetsInPlace(chunkU8, extraDelta);
                }
                await writable.write(chunkU8);
                totalWritten += chunkU8.byteLength;
                extraDelta += item.extraDelta || 0;
                if ((item.maxRepairedSz || 0) > maxRepairedPkt) {
                  maxRepairedPkt = item.maxRepairedSz;
                }
              }
            }
          });
          writeChain.catch((err) => ctl.abort(err));
        };

        const lane = async () => {
          while (next < pieces.length) {
            ctl.signal.throwIfAborted();
            const idx = next++;
            await waitWindow(idx);
            ctl.signal.throwIfAborted();
            const piece = pieces[idx];
            const needTemplate = piece.key === 'track' && !(track.keyUri && track.keyUri.includes('linear'));
            const [rawBuf, initMeta] = await Promise.all([
              track.fetchPiece(piece, ctl.signal),
              initReadyPromise,
              needTemplate ? track.template() : null,
            ]);
            ctl.signal.throwIfAborted();
            const rawLen = rawBuf.byteLength;
            const res = await track.decryptPiece(piece, rawBuf, initMeta.delta, initMeta.alacInfo, true);
            ctl.signal.throwIfAborted();
            doneBytes += rawLen;
            if (onProgress) onProgress(doneBytes, track.size > 0 ? track.size : 0);
            readyMap.set(idx, res);
            if (idx === nextWriteIdx) enqueueFlush();
          }
        };

        const [initMeta] = await Promise.all([
          initReadyPromise.catch((err) => { ctl.abort(err); throw err; }),
          ...Array.from({ length: concurrency }, () => lane().catch((err) => {
            ctl.abort(err);
            throw err;
          })),
        ]);
        enqueueFlush();
        await writeChain;
        if (pendingMoofU8) {
          await writable.write(pendingMoofU8);
          totalWritten += pendingMoofU8.byteLength;
          pendingMoofU8 = null;
        }
        let writableClosed = false;
        if (isFlacMode && flacWorker) {
          const finalStreamInfo = await flacWorker.call('flac-finish');
          await writable.write({ type: 'write', position: 8, data: new Uint8Array(finalStreamInfo) });
          releaseFileWorker(flacWorker);
          flacWorker = null;
        } else if (!isFlacMode && initMeta) {
          if (
            initMeta.alacInfo &&
            initMeta.alacMaxFrameOff >= 0 &&
            maxRepairedPkt > 0 &&
            initMeta.alacInfo.maxFrameBytes > 0 &&
            maxRepairedPkt > initMeta.alacInfo.maxFrameBytes
          ) {
            const szBuf = new Uint8Array(4);
            new DataView(szBuf.buffer).setUint32(0, maxRepairedPkt >>> 0, false);
            await writable.write({ type: 'write', position: initMeta.alacMaxFrameOff, data: szBuf });
          }

          if (initMeta.enableFmp4Index && frags.length > 0) {
            await patchInitDurationsWritable(writable, initMeta.initInfo, totalMediaDur);
            if (frags.length <= 0xffff) {
              const sidxSize = 40 + 12 * frags.length;
              const rem = initMeta.sidxReserveSize - sidxSize;
              if (rem === 0 || rem >= 8) {
                const firstOff = rem + leadingExtraBytes;
                const sidxBuf = buildGlobalSidx(
                  initMeta.initInfo.trackId,
                  initMeta.initInfo.mediaTimescale,
                  earliestPTS,
                  firstOff,
                  frags
                );
                if (rem >= 8) {
                  const slotBuf = new Uint8Array(initMeta.sidxReserveSize);
                  slotBuf.set(sidxBuf, 0);
                  slotBuf.set(buildFreeBox(rem), sidxBuf.byteLength);
                  await writable.write({ type: 'write', position: initMeta.sidxSlotOffset, data: slotBuf });
                } else {
                  await writable.write({ type: 'write', position: initMeta.sidxSlotOffset, data: sidxBuf });
                }
                const mfraBuf = buildMfra(initMeta.initInfo.trackId, frags);
                await writable.write({ type: 'write', position: totalWritten, data: mfraBuf });
                totalWritten += mfraBuf.byteLength;
              } else {
                const curW = writable;
                writable = null;
                writableClosed = true;
                totalWritten = await rewriteDirectFileWithExactSidx(
                  fileHandle,
                  curW,
                  initMeta.sidxSlotOffset,
                  initMeta.sidxReserveSize,
                  initMeta.initInfo,
                  earliestPTS,
                  frags
                );
              }
            }
          }
        }
        if (!writableClosed && writable) {
          await writable.close();
          writable = null;
        }
        return { storage: 'direct', size: totalWritten };
      } catch (err) {
        ctl.abort(err);
        readyMap.clear();
        notifyWindow();
        if (flacWorker) {
          try { await flacWorker.call('flac-close'); } catch {}
          releaseFileWorker(flacWorker);
          flacWorker = null;
        }
        if (writable) {
          try {
            if (typeof writable.abort === 'function') await writable.abort();
            else await writable.close();
          } catch {}
        }
        throw ctl.signal.reason || err;
      } finally {
        if (signal) signal.removeEventListener('abort', onAbort);
      }
    }

    const sink = await openSink(track.size || 50 * 1024 * 1024);
    let flacWorker = null;
    let isFlacMode = false;
    let doneBytes = 0;
    const legacyConcurrency = track.hasByteRanges ? Math.min(safePerTrack, Math.max(1, pieces.length - 1)) : 1;

    try {
      const initBuf = await track.load(pieces[0], ctl.signal, 0, null);
      ctl.signal.throwIfAborted();
      const alacInfo = extractAlacInfo(initBuf);
      doneBytes += initBuf.byteLength;
      if (onProgress) onProgress(doneBytes, track.size > 0 ? track.size : 0);

      let currentOffset = 0;
      if (outputFormat === 'flac' && alacInfo) {
        isFlacMode = true;
        flacWorker = acquireFileWorker();
        const cookieCopy = alacInfo.cookie.slice().buffer;
        const streamInfoBuf = await flacWorker.call('flac-open', { cookie: cookieCopy }, [cookieCopy]);
        ctl.signal.throwIfAborted();
        let flacHeader = null;
        if (typeof prepareFlacHeader === 'function') {
          flacHeader = await prepareFlacHeader(new Uint8Array(streamInfoBuf));
          ctl.signal.throwIfAborted();
        } else {
          const raw = new Uint8Array(42);
          raw.set([0x66, 0x4c, 0x61, 0x43, 0x80, 0x00, 0x00, 0x22], 0);
          raw.set(new Uint8Array(streamInfoBuf), 8);
          flacHeader = raw;
        }
        const hdrBuf = flacHeader.buffer.slice(flacHeader.byteOffset, flacHeader.byteOffset + flacHeader.byteLength);
        await sink.write(0, hdrBuf);
        currentOffset = flacHeader.byteLength;

        const readyMap = new Map();
        let next = 1;
        let nextWriteIdx = 1;
        let writeChain = Promise.resolve();
        const enqueueSinkFlush = () => {
          writeChain = writeChain.then(async () => {
            while (readyMap.has(nextWriteIdx)) {
              ctl.signal.throwIfAborted();
              const chunkBuf = readyMap.get(nextWriteIdx);
              readyMap.delete(nextWriteIdx);
              nextWriteIdx++;
              const flacBuf = await flacWorker.call('flac-transcode', { buf: chunkBuf }, [chunkBuf]);
              ctl.signal.throwIfAborted();
              if (flacBuf.byteLength > 0) {
                const len = flacBuf.byteLength;
                await sink.write(currentOffset, flacBuf);
                currentOffset += len;
              }
            }
          });
          writeChain.catch((err) => ctl.abort(err));
        };
        const flacLane = async () => {
          while (next < pieces.length) {
            ctl.signal.throwIfAborted();
            const idx = next++;
            const buf = await track.load(pieces[idx], ctl.signal, 0, alacInfo);
            ctl.signal.throwIfAborted();
            doneBytes += buf.byteLength;
            if (onProgress) onProgress(doneBytes, track.size > 0 ? track.size : 0);
            readyMap.set(idx, buf);
            if (idx === nextWriteIdx) enqueueSinkFlush();
          }
        };
        await Promise.all(Array.from({ length: legacyConcurrency }, () => flacLane().catch((err) => {
          ctl.abort(err);
          throw err;
        })));
        enqueueSinkFlush();
        await writeChain;
        const finalStreamInfo = await flacWorker.call('flac-finish');
        await sink.write(8, finalStreamInfo);
        releaseFileWorker(flacWorker);
        flacWorker = null;
      } else {
        const initOffset = pieces[0].start !== undefined ? pieces[0].start : 0;
        const alacMaxFrameOff = alacInfo ? findAlacMaxFrameBytesOffset(initBuf) : -1;
        currentOffset = initOffset + initBuf.byteLength;
        await sink.write(initOffset, initBuf);
        const readyMap = new Map();
        let next = 1;
        let nextWriteIdx = 1;
        let extraDelta = 0;
        let maxRepairedPkt = 0;
        let writeChain = Promise.resolve();
        const enqueueSinkFlush = () => {
          writeChain = writeChain.then(async () => {
            while (readyMap.has(nextWriteIdx)) {
              ctl.signal.throwIfAborted();
              const item = readyMap.get(nextWriteIdx);
              readyMap.delete(nextWriteIdx);
              nextWriteIdx++;
              const chunkBuf = item.buf;
              if (extraDelta !== 0) {
                shiftFragmentBaseOffsetsInPlace(new Uint8Array(chunkBuf), extraDelta);
              }
              const len = chunkBuf.byteLength;
              await sink.write(currentOffset, chunkBuf);
              currentOffset += len;
              extraDelta += item.extraDelta || 0;
              if ((item.maxRepairedSz || 0) > maxRepairedPkt) {
                maxRepairedPkt = item.maxRepairedSz;
              }
            }
          });
          writeChain.catch((err) => ctl.abort(err));
        };
        const lane = async () => {
          while (next < pieces.length) {
            ctl.signal.throwIfAborted();
            const idx = next++;
            const piece = pieces[idx];
            const res = await track.load(piece, ctl.signal, 0, alacInfo, true);
            ctl.signal.throwIfAborted();
            doneBytes += piece.end !== undefined ? (piece.end - piece.start + 1) : res.buf.byteLength;
            if (onProgress) onProgress(doneBytes, track.size > 0 ? track.size : 0);
            readyMap.set(idx, res);
            if (idx === nextWriteIdx) enqueueSinkFlush();
          }
        };
        await Promise.all(Array.from({ length: legacyConcurrency }, () => lane().catch((err) => {
          ctl.abort(err);
          throw err;
        })));
        enqueueSinkFlush();
        await writeChain;
        if (
          alacInfo &&
          alacMaxFrameOff >= 0 &&
          maxRepairedPkt > 0 &&
          alacInfo.maxFrameBytes > 0 &&
          maxRepairedPkt > alacInfo.maxFrameBytes
        ) {
          const szBuf = new Uint8Array(4);
          new DataView(szBuf.buffer).setUint32(0, maxRepairedPkt >>> 0, false);
          await sink.write(initOffset + alacMaxFrameOff, szBuf.buffer);
        }
      }

      const file = await sink.finish(isFlacMode ? 'audio/flac' : 'audio/mp4');
      saveFile(file, fileName, () => sink.cleanup());
      return { storage: sink.kind, size: file.size };
    } catch (err) {
      ctl.abort(err);
      if (flacWorker) {
        try { await flacWorker.call('flac-close'); } catch {}
        releaseFileWorker(flacWorker);
        flacWorker = null;
      }
      await sink.abort();
      throw ctl.signal.reason || err;
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  async function cleanupStale() {
    if (!opfsSupported()) return;
    try {
      const dir = await opfsDir();
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind !== 'file') continue;
        try {
          if (Date.now() - (await handle.getFile()).lastModified > STALE_MS) await dir.removeEntry(name);
        } catch {}
      }
    } catch {}
  }

  function supported() {
    return typeof Worker !== 'undefined' && typeof WebAssembly === 'object';
  }

  global.AmDecrypt = {
    Track,
    openTrack: (url, signal) => Track.open(url, signal),
    parseMediaPlaylist,
    download,
    cleanupStale,
    opfsSupported,
    supported,
    clearKeyCache: () => templates.clear(),
    fmp4Index: {
      buildGlobalSidx,
      buildMfra,
      buildFreeBox,
      extractInitIndexInfo,
      normalizeAndIndexMoofMdat,
      buildIndexedFmp4Blob,
    },
  };
})(typeof window !== 'undefined' ? window : globalThis);