(function (global) {
  'use strict';

  const FIXED_KEY_URI = 'skd://itunes.apple.com/P000000000/s1/e1';
  const WORKER_URL = '/assets/hook-worker.js?v=0.0.2';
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
          const delta = initBuf.byteLength - origInitLen;
          const alacMaxFrameOff = alacInfo ? findAlacMaxFrameBytesOffset(initBuf) : -1;
          writable = await fileHandle.createWritable();
          await writable.write(new Uint8Array(initBuf));
          totalWritten += initBuf.byteLength;
          doneBytes += origInitLen;
          if (onProgress) onProgress(doneBytes, track.size > 0 ? track.size : 0);
          return { delta, alacInfo, alacMaxFrameOff };
        })();

        let next = 1;
        let nextWriteIdx = 1;
        let extraDelta = 0;
        let maxRepairedPkt = 0;
        let writeChain = Promise.resolve();
        const maxWindow = Math.max(4, concurrency * 2);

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
        if (isFlacMode && flacWorker) {
          const finalStreamInfo = await flacWorker.call('flac-finish');
          await writable.write({ type: 'write', position: 8, data: new Uint8Array(finalStreamInfo) });
          releaseFileWorker(flacWorker);
          flacWorker = null;
        } else if (
          !isFlacMode &&
          initMeta &&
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
        await writable.close();
        writable = null;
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
  };
})(typeof window !== 'undefined' ? window : globalThis);