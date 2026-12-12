import { parseMedia, fetchResource, parseMaster, recommendedAudio } from '/assets/mv/hls.mjs?v=0.0.2';
import { BrowserCaptions } from '/assets/mv/captions.mjs';
import { requestLicense } from '/assets/mv/station.mjs';

function sanitizeBuffer(buffer, extractedKidRef = { value: null, hasWV: false }) {
    if (!buffer) return buffer;
    const PR_SYS_ID = [0x9a, 0x04, 0xf0, 0x79, 0x98, 0x40, 0x42, 0x86, 0xab, 0x92, 0xe6, 0x5b, 0xe0, 0x88, 0x5f, 0x95];
    const WV_SYS_ID = [0xed, 0xef, 0x8b, 0xa9, 0x79, 0xd6, 0x4a, 0xce, 0xa3, 0xc8, 0x27, 0xdc, 0xd5, 0x1d, 0x21, 0xed];
    
    const u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    
    for (let i = 0; i < u8.length - 15; i++) {
        if (u8[i] === 0x9a && u8[i+1] === 0x04 && u8[i+2] === 0xf0 && u8[i+3] === 0x79) {
            let match = true;
            for (let j = 4; j < 16; j++) {
                if (u8[i+j] !== PR_SYS_ID[j]) { match = false; break; }
            }
            if (match) {
                if (i >= 8 && u8[i-8] === 0x70 && u8[i-7] === 0x73 && u8[i-6] === 0x73 && u8[i-5] === 0x68) {
                    u8[i-8] = 0x66;
                    u8[i-7] = 0x72;
                    u8[i-6] = 0x65;
                    u8[i-5] = 0x65;
                } else if (i >= 16 && u8[i-16] === 0x70 && u8[i-15] === 0x73 && u8[i-14] === 0x73 && u8[i-13] === 0x68) {
                    u8[i-16] = 0x66;
                    u8[i-15] = 0x72;
                    u8[i-14] = 0x65;
                    u8[i-13] = 0x65;
                }
                
                for (let j = 0; j < 16; j++) {
                    u8[i+j] = 0x00;
                }
            }
        }
        
        if (u8[i] === 0xed && u8[i+1] === 0xef && u8[i+2] === 0x8b && u8[i+3] === 0xa9) {
            let match = true;
            for (let j = 4; j < 16; j++) {
                if (u8[i+j] !== WV_SYS_ID[j]) { match = false; break; }
            }
            if (match) {
                extractedKidRef.hasWV = true;
                if (!extractedKidRef.value && i + 20 <= u8.length) {
                    for (let k = i + 16; k < Math.min(u8.length - 18, i + 40); k++) {
                        if (u8[k] === 0x12 && u8[k+1] === 0x10) {
                            extractedKidRef.value = Array.from(u8.subarray(k + 2, k + 18))
                                .map(b => b.toString(16).padStart(2, '0'))
                                .join('');
                            break;
                        }
                    }
                }
            }
        }
    }
    return u8;
}

function createPlayReadyObjectB64(kidHex) {
    const kidBytes = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
        kidBytes[i] = parseInt(kidHex.substring(i * 2, i * 2 + 2), 16);
    }
    let binaryString = '';
    for (let i = 0; i < 16; i++) {
        binaryString += String.fromCharCode(kidBytes[i]);
    }
    const kidB64 = btoa(binaryString);
    const wrm = `<WRMHEADER xmlns="http://schemas.microsoft.com/DRM/2007/03/PlayReadyHeader" version="4.0.0.0"><DATA><KID>${kidB64}</KID></DATA></WRMHEADER>`;
    
    const utf16le = new Uint8Array(wrm.length * 2);
    for (let i = 0; i < wrm.length; i++) {
        utf16le[i * 2] = wrm.charCodeAt(i) & 0xff;
        utf16le[i * 2 + 1] = wrm.charCodeAt(i) >> 8;
    }
    
    const proSize = 10 + utf16le.length;
    const pro = new Uint8Array(proSize);
    pro[0] = proSize & 0xff;
    pro[1] = (proSize >> 8) & 0xff;
    pro[2] = (proSize >> 16) & 0xff;
    pro[3] = (proSize >> 24) & 0xff;
    pro[4] = 1; 
    pro[5] = 0;
    pro[6] = 1; 
    pro[7] = 0;
    pro[8] = utf16le.length & 0xff;
    pro[9] = (utf16le.length >> 8) & 0xff;
    pro.set(utf16le, 10);
    
    let proBinaryString = '';
    for (let i = 0; i < proSize; i++) {
        proBinaryString += String.fromCharCode(pro[i]);
    }
    return 'data:text/plain;base64,' + btoa(proBinaryString);
}

function sanitizeAndInjectPSSH(buffer, kidHex) {
    const info = { value: kidHex, hasWV: false };
    let u8 = sanitizeBuffer(buffer, info);
    
    if (info.hasWV || !info.value || info.value.length !== 32) {
        return { buffer: u8, kidHex: info.value };
    }

    const kidBytes = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
        kidBytes[i] = parseInt(info.value.substring(i * 2, i * 2 + 2), 16);
    }
    const pssh = new Uint8Array([
        0x00, 0x00, 0x00, 0x34, 
        0x70, 0x73, 0x73, 0x68, 
        0x00, 0x00, 0x00, 0x00, 
        0xed, 0xef, 0x8b, 0xa9, 0x79, 0xd6, 0x4a, 0xce, 
        0xa3, 0xc8, 0x27, 0xdc, 0xd5, 0x1d, 0x21, 0xed,
        0x00, 0x00, 0x00, 0x14, 
        0x08, 0x01, 0x12, 0x10, 
        ...kidBytes
    ]);
    const newBuffer = new Uint8Array(u8.length + pssh.length);
    newBuffer.set(u8, 0);
    newBuffer.set(pssh, u8.length);
    
    return { buffer: newBuffer, kidHex: info.value };
}

export class Core {
  constructor() {
    this.worker = new Worker('/assets/mv/worker.js?v=0.0.3', { type: 'module' }); this.pending = new Map(); this.next = 0;
    this.worker.onmessage = ({ data }) => {
      const p = this.pending.get(data.id); if (!p) return;
      this.pending.delete(data.id); data.error ? p.reject(new Error(data.error)) : p.resolve(data.result);
    };
    this.worker.onerror = e => this.close(new Error(e.message || 'MV worker failed'));
  }
  call(method, ...args) {
    if (!this.worker) return Promise.reject(new Error('MV worker is closed'));
    return new Promise((resolve, reject) => {
      const id = ++this.next; this.pending.set(id, { resolve, reject });
      let transfer = [];
      if (args.length > 0 && args[args.length - 1] && args[args.length - 1].__transfer) {
          transfer = args.pop().__transfer;
      }
      this.worker.postMessage({ id, method, args }, transfer);
    });
  }
  close(error = new DOMException('Cancelled', 'AbortError')) {
    this.worker?.terminate(); this.worker = null;
    for (const p of this.pending.values()) p.reject(error); this.pending.clear();
  }
}

async function json(url, options) {
  const res = await fetch(url, options); const data = await res.json();
  if (!res.ok || data.code !== 0) throw new Error(data.msg || `HTTP ${res.status}`);
  return data.data;
}

function getCompatApiKey() {
  try {
    const sel = globalThis.document?.getElementById('regionSelect');
    if (sel && sel.dataset && sel.dataset.mode === 'local') return '';
    return (globalThis.localStorage?.getItem('set_compat_api_key') || '').trim();
  } catch {
    return '';
  }
}

export async function fetchMaster(id, sf, signal, mut = '') {
  const mutParam = mut ? `&mut=${encodeURIComponent(mut)}` : '';
  const compatKey = getCompatApiKey();
  const options = compatKey ? { signal, headers: { 'X-Compat-Key': compatKey } } : { signal };
  return json(`/parse/mv/${id}?sf=${sf}${mutParam}`, options);
}

export function mime(track, video) {
  const codecs = video ? (track.CODECS || '').split(',').filter(c => /^(avc|hvc|hev|dvh|dvhe|av01)/.test(c)).join(',') : track.codec;
  return `${video ? 'video' : 'audio'}/mp4; codecs="${codecs}"`;
}

async function prepareMV(core, id, track, name, signal, sf = 'cn', forPlayback = false) {
  const res = await fetch(track.url, { signal });
  if (!res.ok) throw new Error('Playlist HTTP ' + res.status);
  const text = await res.text();
  const playlist = parseMedia(text, track.url);

  let prUri = null;
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/URI="(data:[^"]+)"/i);
    if (m) { prUri = m[1]; break; }
  }
  if (prUri) {
    for (let seg of playlist.segments) {
      if (!seg.key) seg.key = prUri;
    }
  }

  const initRef = JSON.stringify(playlist.init);
  if (playlist.segments.some(s => JSON.stringify(s.init) !== initRef)) throw new Error('Changing initialization segments are not supported');
  const rawPromise = fetchResource(playlist.init, signal);
  const firstRawPromise = fetchResource(playlist.segments[0], signal);
  const keys = new Map();
  await Promise.all(Array.from(new Set(playlist.segments.map(s => s.key).filter(Boolean))).map(async uri => {
    const challenge = await core.call('challenge', uri);
    try {
      const challengeB64 = btoa(unescape(encodeURIComponent(challenge.challenge)));
      const reqBody = { adamId: id, sf: sf, uri: uri, challenge: challengeB64, 'drm-type': 'pr' };
      const compatKey = getCompatApiKey();
      const licHeaders = compatKey
        ? { 'Content-Type': 'application/json', 'X-Compat-Key': compatKey }
        : { 'Content-Type': 'application/json' };
      const licenseRes = await fetch('/mv/license', {
        method: 'POST', signal, headers: licHeaders,
        body: JSON.stringify(reqBody)
      });
      const responseText = await licenseRes.text();
      let data;
      try {
        data = JSON.parse(responseText);
      } catch(e) {
        throw new Error(`解析 License JSON 失败。服务器返回内容: ${responseText.substring(0, 100)}`);
      }
      if (!licenseRes.ok || data.code !== 0) throw new Error(data.msg || data.error || `HTTP ${licenseRes.status}`);
      const actualLicense = data.data ? data.data.license : data.license;
      const licenseXml = decodeURIComponent(escape(atob(actualLicense)));
      keys.set(uri, await core.call('license', challenge.session, licenseXml));
    } finally { if (!signal.aborted) await core.call('closeSession', challenge.session); }
  }));
  const [raw, firstRaw] = await Promise.all([rawPromise, firstRawPromise]);
  const init = await core.call('init', name, raw, name === 'video' ? 1 : 100);
  let firstClear = null;
  if (forPlayback) {
    const firstRawCopy = new Uint8Array(firstRaw);
    firstClear = await core.call('fragment', name, firstRawCopy, keys.get(playlist.segments[0].key) || new Uint8Array(16), false, 0, { __transfer: [firstRawCopy.buffer] });
  }
  return { ...playlist, keys, init, name, track, firstRaw, firstClear };
}

async function preparePairMV(core, id, video, audio, signal, sf = 'cn', forPlayback = false) {
  return Promise.all([prepareMV(core, id, video, 'video', signal, sf, forPlayback), prepareMV(core, id, audio, 'audio', signal, sf, forPlayback)]);
}

async function fragmentMV(core, stream, segment, signal, mux = false, sequence = 0) {
  if (segment === stream.segments[0] && !mux) return stream.firstClear;
  const raw = segment === stream.segments[0] ? stream.firstRaw : await fetchResource(segment, signal);
  return core.call('fragment', stream.name, raw, stream.keys.get(segment.key) || new Uint8Array(16), mux, sequence);
}

async function prepareRadio(core, id, track, name, signal, sf = 'cn', forPlayback = false, asset = null, isRadio = false) {
  const res = await fetch(track.url, { signal });
  if (!res.ok) throw new Error('Playlist HTTP ' + res.status);
  const playlistText = await res.text();
  const playlist = parseMedia(playlistText, track.url);
  
  let appleSkdUri = "";
  let playReadyUri = "";
  for (const line of playlistText.split(/\r?\n/)) {
      const skdMatch = line.match(/URI="(skd:\/\/[^"]+)"/);
      if (skdMatch && !skdMatch[1].includes('P000000')) {
          if (!appleSkdUri) appleSkdUri = skdMatch[1];
      }
      const prMatch = line.match(/URI="(data:[^"]+)"/i);
      if (prMatch) {
          if (!playReadyUri) playReadyUri = prMatch[1];
      }
  }
  if (!appleSkdUri) {
      const fallbackMatch = playlistText.match(/URI="(skd:\/\/[^"]+)"/);
      if (fallbackMatch) appleSkdUri = fallbackMatch[1];
  }

  if (playReadyUri && !isRadio) {
      for (let seg of playlist.segments) {
          if (!seg.key) seg.key = playReadyUri;
      }
  } else if (appleSkdUri) {
      for (let seg of playlist.segments) {
          if (!seg.key) seg.key = appleSkdUri;
      }
  }

  const initResource = playlist.init || playlist.segments[0];
  const rawInitData = await fetchResource(initResource, signal);
  let rawInit = new Uint8Array(rawInitData);
  
  let kidHex = null;
  if (appleSkdUri) {
      const kidMatch = appleSkdUri.match(/skd:\/\/(?:.*\/)?([A-Fa-f0-9]{32})/i);
      if (kidMatch) kidHex = kidMatch[1];
  }

  const extractedInfo = { value: kidHex, hasWV: false };
  if (isRadio) {
      rawInit = sanitizeBuffer(rawInit, extractedInfo);
      if (!kidHex && extractedInfo.value) {
          kidHex = extractedInfo.value;
      }
  }

  let initPsshB64 = "";
  if (kidHex && kidHex.length === 32) {
      initPsshB64 = createPlayReadyObjectB64(kidHex);
  }

  const keys = new Map();
  await Promise.all(Array.from(new Set(playlist.segments.map(s => s.key).filter(Boolean))).map(async uri => {
    let cleanAdamId = String(id).replace(/^[a-zA-Z]+\./, '');
    if (track && track.url && track.url.includes('linear')) {
        cleanAdamId = '0';
    } else if (playlist && playlist.init && playlist.init.url) {
        const m = /\/(?:aod|vod)\/\d+\/\d+\/(\d+)\//.exec(playlist.init.url);
        if (m) cleanAdamId = m[1];
    }

    let targetChallengeUri = uri;
    targetChallengeUri = targetChallengeUri || appleSkdUri;

    let extractKid = targetChallengeUri.match(/skd:\/\/(?:.*\/)?([A-Fa-f0-9]{32})/i);
    let finalKidHex = extractKid ? extractKid[1] : (kidHex || "0123456789abcdef0123456789abcdef");
    
    const kBytes = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
        kBytes[i] = parseInt(finalKidHex.substring(i * 2, i * 2 + 2), 16);
    }
    const wvPssh = new Uint8Array([
        0x00, 0x00, 0x00, 0x34, 
        0x70, 0x73, 0x73, 0x68, 
        0x00, 0x00, 0x00, 0x00, 
        0xed, 0xef, 0x8b, 0xa9, 0x79, 0xd6, 0x4a, 0xce, 
        0xa3, 0xc8, 0x27, 0xdc, 0xd5, 0x1d, 0x21, 0xed,
        0x00, 0x00, 0x00, 0x14, 
        0x08, 0x01, 0x12, 0x10, 
        ...kBytes
    ]);
    let wvPsshB64 = btoa(String.fromCharCode.apply(null, wvPssh));

    try {
        const fetchAdamId = (String(id).startsWith('ra.') || String(id).startsWith('station')) ? id : cleanAdamId;
        const keyRes = await fetch(`/api/mv_info?adamId=${encodeURIComponent(fetchAdamId)}&vurl=${encodeURIComponent(track.url)}`);
        if (keyRes.ok) {
            const keyData = await keyRes.json();
            let resKeyHex = '';
            if (name === 'audio' && keyData.audio && keyData.audio.keyHex) {
                resKeyHex = keyData.audio.keyHex;
            } else if (name === 'video' && keyData.video && keyData.video.keyHex) {
                resKeyHex = keyData.video.keyHex;
            } else if (keyData.video && keyData.video.keyHex) {
                resKeyHex = keyData.video.keyHex;
            } else if (keyData.audio && keyData.audio.keyHex) {
                resKeyHex = keyData.audio.keyHex;
            } else if (typeof keyData === 'string') {
                resKeyHex = keyData;
            }
            if (resKeyHex && resKeyHex.length === 32) {
                const keyBytes = new Uint8Array(16);
                for (let i = 0; i < 16; i++) {
                    keyBytes[i] = parseInt(resKeyHex.substring(i * 2, i * 2 + 2), 16);
                }
                keys.set(uri, keyBytes);
                return;
            }
        }
    } catch (e) {}

    if (isRadio) {
        throw new Error("电台解密必须依赖后端 Widevine CDM，但后端 /key 接口请求失败或未返回有效密钥。请检查后端节点运行状态及 Token 权限。");
    }

    let cleanChallengeUri = targetChallengeUri;

    if (!(cleanChallengeUri && cleanChallengeUri.toLowerCase().startsWith('data:'))) {
        if (initPsshB64) {
            cleanChallengeUri = initPsshB64;
        } else if (appleSkdUri) {
            let fallbackKidHex = "0123456789abcdef0123456789abcdef";
            const kidMatch = appleSkdUri.match(/skd:\/\/(?:.*\/)?([A-Fa-f0-9]{32})/i);
            if (kidMatch) {
                fallbackKidHex = kidMatch[1];
            }
            cleanChallengeUri = createPlayReadyObjectB64(fallbackKidHex);
        }
    } 
    
    if (cleanChallengeUri && cleanChallengeUri.includes('base64,') && !cleanChallengeUri.startsWith('data:text/plain;base64,')) {
        const cleanMatch = cleanChallengeUri.match(/base64,([^"]+)/);
        if (cleanMatch) cleanChallengeUri = 'data:text/plain;base64,' + cleanMatch[1];
    }
    
    const challenge = await core.call('challenge', cleanChallengeUri);
    
    try {
      let challengeB64 = '';
      if (challenge.challenge instanceof Uint8Array) {
        const chunks = [];
        for (let i = 0; i < challenge.challenge.length; i += 8192) {
          chunks.push(String.fromCharCode.apply(null, challenge.challenge.subarray(i, i + 8192)));
        }
        challengeB64 = btoa(chunks.join(''));
      } else if (typeof challenge.challenge === 'string') {
        const str = challenge.challenge.trim();
        if (/^[a-zA-Z0-9+/]*={0,2}$/.test(str) && str.length % 4 === 0 && str.length > 0) {
            challengeB64 = str;
        } else {
            try {
                challengeB64 = btoa(unescape(encodeURIComponent(str)));
            } catch (e) {
                let binary = '';
                for (let i = 0; i < str.length; i++) {
                    binary += String.fromCharCode(str.charCodeAt(i) & 0xff);
                }
                challengeB64 = btoa(binary);
            }
        }
      }

      let licenseXml = "";
      let fetchSuccess = false;
      let requestUri = (uri && uri.toLowerCase().startsWith('data:')) ? uri : (appleSkdUri || uri);
      
      const useAdamId = isRadio ? cleanAdamId : id;
      const reqBody = { adamId: useAdamId, sf: sf, uri: requestUri, challenge: challengeB64, 'drm-type': 'pr' };

      try {
        const compatKey = getCompatApiKey();
        const licHeaders = compatKey
          ? { 'Content-Type': 'application/json', 'X-Compat-Key': compatKey }
          : { 'Content-Type': 'application/json' };
        const licenseRes = await fetch('/mv/license', {
          method: 'POST', signal, headers: licHeaders,
          body: JSON.stringify(reqBody)
        });
        const responseText = await licenseRes.text();
        let data;
        try {
          data = JSON.parse(responseText);
        } catch(e) {
        }

        if (licenseRes.ok && data && data.code === 0) {
          const actualLicense = data.data ? data.data.license : data.license;
          licenseXml = decodeURIComponent(escape(atob(actualLicense)));
          fetchSuccess = true;
        }
      } catch (e) {
      }

      if (!fetchSuccess && asset && asset.keyServerUrl) {
        try {
          const rawLicense = await requestLicense(asset, { adamId: useAdamId, challenge: challengeB64, uri: requestUri, drm: 'playready', signal });
          licenseXml = decodeURIComponent(escape(atob(rawLicense)));
          fetchSuccess = true;
        } catch (e) {
        }
      }

      if (!fetchSuccess && !isRadio) {
          throw new Error(`[DRM Fatal] Track ${name} Failed to obtain PlayReady license.`);
      }

      keys.set(uri, await core.call('license', challenge.session, licenseXml));
    } finally { if (!signal.aborted) await core.call('closeSession', challenge.session); }
  }));

  const firstRawData = await fetchResource(playlist.segments[0], signal);
  let firstRaw = new Uint8Array(firstRawData);
  if (isRadio) {
      firstRaw = sanitizeBuffer(firstRaw);
  }

  const init = await core.call('init', name, rawInit, 1);
  
  let firstClear = null;
  if (forPlayback) {
    const firstRawCopy = new Uint8Array(firstRaw);
    firstClear = await core.call('fragment', name, firstRawCopy, keys.get(playlist.segments[0].key) || new Uint8Array(16), false, 0, { __transfer: [firstRawCopy.buffer] });
  }
  return { ...playlist, keys, init, name, track, firstRaw, firstClear, isRadio };
}

async function preparePairRadio(core, id, video, audio, signal, sf = 'cn', forPlayback = false, asset = null, isRadio = false) {
  const trueIsRadio = isRadio && !video;
  const tasks = [];
  if (video) tasks.push(prepareRadio(core, id, video, 'video', signal, sf, forPlayback, asset, trueIsRadio));
  if (audio) tasks.push(prepareRadio(core, id, audio, 'audio', signal, sf, forPlayback, asset, trueIsRadio));
  return Promise.all(tasks);
}

async function fragmentRadio(core, stream, segment, signal, mux = false, sequence = 0) {
  if (segment === stream.segments[0] && !mux) return stream.firstClear;
  const raw = segment === stream.segments[0] ? stream.firstRaw : await fetchResource(segment, signal);
  const rawData = segment === stream.segments[0] ? raw : new Uint8Array(raw);
  if (segment !== stream.segments[0] && stream.isRadio) {
      sanitizeBuffer(rawData);
  }
  return core.call('fragment', stream.name, rawData, stream.keys.get(segment.key) || new Uint8Array(16), mux, sequence, { __transfer: [rawData.buffer] });
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const done = () => { signal.removeEventListener('abort', abort); resolve(); };
    const timer = setTimeout(done, ms);
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
  });
}

function event(target, name, signal, action) {
  return new Promise((resolve, reject) => {
    const cleanup = () => { target.removeEventListener(name, ok); target.removeEventListener('error', fail); signal.removeEventListener('abort', abort); };
    const ok = () => { cleanup(); resolve(); };
    const fail = () => { cleanup(); reject(new Error('MediaSource decoding failed')); };
    const abort = () => { cleanup(); reject(signal.reason); };
    if (signal.aborted) return abort();
    target.addEventListener(name, ok, { once: true }); target.addEventListener('error', fail, { once: true }); signal.addEventListener('abort', abort, { once: true });
    try { action?.(); } catch (e) { cleanup(); reject(e); }
  });
}

function contains(buffer, time) {
  for (let i = 0; i < buffer.length; i++) if (time >= buffer.start(i) - 0.05 && time < buffer.end(i) - 0.05) return buffer.end(i);
  return null;
}

export class Playback {
  constructor(video, onStatus, onError) {
    this.video = video; this.onStatus = onStatus; this.onError = onError;
    this.controller = new AbortController(); this.core = new Core();
  }
  async start(id, videoTrack, audioTrack, captionMetadata = []) {
    const signal = this.controller.signal, video = this.video;
    const types = [mime(videoTrack, true), mime(audioTrack, false)];
    if (!globalThis.MediaSource || types.some(t => !MediaSource.isTypeSupported(t))) throw new Error('Selected codec is not supported by this browser; select another video/audio track or download it.');
    this.streams = await preparePairMV(this.core, id, videoTrack, audioTrack, signal, 'cn', true);
    this.source = new MediaSource(); this.url = URL.createObjectURL(this.source);
    await event(this.source, 'sourceopen', signal, () => { video.src = this.url; });
    this.source.duration = Math.max(...this.streams.map(s => s.duration));
    this.buffers = types.map(t => this.source.addSourceBuffer(t));
    this.done = [false, false];
    for (let i = 0; i < 2; i++) await event(this.buffers[i], 'updateend', signal, () => this.buffers[i].appendBuffer(this.streams[i].init));
    this.captions = new BrowserCaptions(video, this.streams[0].init, captionMetadata.filter(m => m['GROUP-ID'] === videoTrack['CLOSED-CAPTIONS']));
    this.onStatus('buffering');
    this.mediaError = () => this.fail(new Error(video.error?.message || 'Video decoding failed'));
    video.addEventListener('error', this.mediaError);
    this.streams.forEach((s, i) => this.pump(s, i).catch(e => { if (!signal.aborted) this.fail(e); }));
    video.play().catch(() => this.onStatus('pressPlay'));
  }
  fail(error) { this.stop(); this.onError(error); }
  async pump(stream, index) {
    const signal = this.controller.signal, buffer = this.buffers[index]; let next = 0;
    while (!signal.aborted) {
      const now = this.video.currentTime;
      const end = contains(buffer.buffered, now);
      if (end === null && now < stream.duration - 0.1) {
        next = stream.segments.findIndex(s => s.start + s.duration > now + 0.01);
        this.done[index] = false;
      }
      if (buffer.buffered.length && buffer.buffered.end(buffer.buffered.length - 1) > now + 60) {
        await event(buffer, 'updateend', signal, () => buffer.remove(now + 45, Infinity));
      }
      if (next < 0 || next >= stream.segments.length || (end !== null && end - now > 25)) {
        this.done[index] = next >= stream.segments.length;
        if (this.done.every(Boolean) && this.source.readyState === 'open' && this.buffers.every(b => !b.updating)) this.source.endOfStream();
        await delay(150, signal); continue;
      }
      const segment = stream.segments[next];
      if (now > 35 && buffer.buffered.length && buffer.buffered.start(0) < now - 35) {
        await event(buffer, 'updateend', signal, () => buffer.remove(0, now - 30));
      }
      const data = await fragmentMV(this.core, stream, segment, signal);
      signal.throwIfAborted();
      await event(buffer, 'updateend', signal, () => buffer.appendBuffer(data));
      if (index === 0 && this.captions) this.captions.append(data, next, segment.start, segment.start + segment.duration);
      if (!this.started && this.buffers.every(b => b.buffered.length)) {
        this.started = true;
        const start = Math.max(...this.buffers.map(b => b.buffered.start(0)));
        if (this.video.currentTime < start) this.video.currentTime = start;
      }
      next++; this.onStatus('playing');
    }
  }
  stop() {
    this.controller.abort(); this.core.close();
    this.captions?.destroy();
    this.video.removeEventListener('error', this.mediaError);
    this.video.pause(); this.video.removeAttribute('src'); this.video.load();
    if (this.url) URL.revokeObjectURL(this.url);
  }
}

function moofCount(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); let count = 0;
  for (let p = 0; p + 8 <= bytes.length;) {
    let size = view.getUint32(p); if (size === 1) size = Number(view.getBigUint64(p + 8));
    if (size < 8 || p + size > bytes.length) throw new Error('Invalid output fragment');
    if (view.getUint32(p + 4) === 0x6d6f6f66) count++; p += size;
  }
  return count;
}

function fixCaptionSamples(data, initData) {
  try {
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const initDv = new DataView(initData.buffer, initData.byteOffset, initData.byteLength);
    let captionTrackId = null;
    for (let i = 0; i < initData.length - 8;) {
      let size = initDv.getUint32(i);
      if (size === 1) size = Number(initDv.getBigUint64(i + 8));
      if (size === 0) size = initData.length - i;
      if (initDv.getUint32(i + 4) === 0x6D6F6F76) {
        for (let j = i + 8; j < i + size - 8;) {
          let tSize = initDv.getUint32(j);
          if (initDv.getUint32(j + 4) === 0x7472616B) {
            let isC608 = false, trackId = null;
            for (let k = j + 8; k < j + tSize - 8;) {
              let bSize = initDv.getUint32(k);
              let bType = initDv.getUint32(k + 4);
              if (bType === 0x746B6864) {
                trackId = initDv.getUint32(k + (initData[k + 8] === 1 ? 28 : 20));
              } else if (bType === 0x6D646961) {
                for (let m = k + 8; m < k + bSize - 8;) {
                  let mSize = initDv.getUint32(m);
                  if (initDv.getUint32(m + 4) === 0x6D696E66) {
                    for (let n = m + 8; n < m + mSize - 8;) {
                      let nSize = initDv.getUint32(n);
                      if (initDv.getUint32(n + 4) === 0x7374626C) {
                        for (let o = n + 8; o < n + nSize - 8;) {
                          let oSize = initDv.getUint32(o);
                          if (initDv.getUint32(o + 4) === 0x73747364) {
                            for (let p = o + 16; p < o + oSize - 8;) {
                              let pSize = initDv.getUint32(p);
                              if (initDv.getUint32(p + 4) === 0x63363038) isC608 = true;
                              p += (pSize === 0 ? o + oSize - p : pSize);
                            }
                          }
                          o += (oSize === 0 ? n + nSize - o : oSize);
                        }
                      }
                      n += (nSize === 0 ? m + mSize - n : nSize);
                    }
                  }
                  m += (mSize === 0 ? k + bSize - m : mSize);
                }
              }
              k += (bSize === 0 ? j + tSize - k : bSize);
            }
            if (isC608 && trackId !== null) { captionTrackId = trackId; break; }
          }
          j += (tSize === 0 ? i + size - j : tSize);
        }
      }
      i += size;
    }

    if (captionTrackId === null) return;

    let moofStart = -1, moofEnd = -1;
    for (let i = 0; i < data.length - 8;) {
      let size = dv.getUint32(i);
      if (size === 1) size = Number(dv.getBigUint64(i + 8));
      if (size === 0) size = data.length - i;
      if (dv.getUint32(i + 4) === 0x6D6F6F66) { moofStart = i; moofEnd = i + size; break; }
      i += size;
    }

    if (moofStart === -1) return;

    for (let i = moofStart + 8; i < moofEnd - 8;) {
      let trafSize = dv.getUint32(i);
      if (trafSize === 0) trafSize = moofEnd - i;
      if (dv.getUint32(i + 4) === 0x74726166) {
        let isTargetTrack = false, defaultSampleSize = 0, base = moofStart;
        for (let j = i + 8; j < i + trafSize - 8;) {
          let boxSize = dv.getUint32(j);
          if (boxSize === 0) boxSize = i + trafSize - j;
          const boxType = dv.getUint32(j + 4);
          if (boxType === 0x74666864) {
            if (dv.getUint32(j + 12) === captionTrackId) isTargetTrack = true;
            const flags = dv.getUint32(j + 8) & 0xffffff;
            let p = j + 16;
            if (flags & 1) {
              const hi = dv.getUint32(p); const lo = dv.getUint32(p + 4);
              base = hi * 4294967296 + lo; p += 8;
            }
            if (flags & 2) p += 4;
            if (flags & 8) p += 4;
            if (flags & 16) defaultSampleSize = dv.getUint32(p);
          }
          j += boxSize;
        }
        if (isTargetTrack) {
          for (let j = i + 8; j < i + trafSize - 8;) {
            let boxSize = dv.getUint32(j);
            if (boxSize === 0) boxSize = i + trafSize - j;
            if (dv.getUint32(j + 4) === 0x7472756E) {
              const flags = dv.getUint32(j + 8) & 0xffffff;
              const count = dv.getUint32(j + 12);
              let p = j + 16;
              let offset = base;
              if (flags & 1) { offset += dv.getInt32(p); p += 4; }
              if (flags & 4) p += 4;
              for (let s = 0; s < count; s++) {
                let sampleSize = defaultSampleSize;
                if (flags & 0x100) p += 4;
                if (flags & 0x200) { sampleSize = dv.getUint32(p); p += 4; }
                if (flags & 0x400) p += 4;
                if (flags & 0x800) p += 4;

                if (sampleSize >= 8 && offset >= 0 && offset + sampleSize <= data.length) {
                  let isMalformed = false;
                  let allZeros = true;
                  for (let z = 0; z < sampleSize; z++) {
                    if (data[offset + z] !== 0) { allZeros = false; break; }
                  }
                  if (allZeros) {
                    isMalformed = true;
                  } else {
                    const sampleBoxType = dv.getUint32(offset + 4);
                    if (sampleBoxType === 0x63646174 || sampleBoxType === 0x63647432) {
                      let payloadZeros = true;
                      for (let z = 8; z < sampleSize; z++) {
                        if (data[offset + z] !== 0) { payloadZeros = false; break; }
                      }
                      if (payloadZeros) isMalformed = true;
                    }
                  }

                  if (isMalformed) {
                    dv.setUint32(offset, sampleSize);
                    dv.setUint32(offset + 4, 0x63646174);
                    data.fill(0x80, offset + 8, offset + sampleSize);
                  }
                }
                offset += sampleSize;
              }
            }
            j += boxSize;
          }
        }
      }
      i += trafSize;
    }
  } catch (e) {
  }
}

const PREFIX = 'am-hook-mv-', STALE_MS = 24 * 3600e3;

function hold(uuid) {
  if (!navigator.locks) return Promise.resolve(() => {});
  let release; const held = new Promise(r => { release = r; });
  return new Promise(resolve => {
    navigator.locks.request(PREFIX + uuid, () => { resolve(release); return held; }).catch(() => resolve(() => {}));
  });
}

export async function collectGarbage() {
  if (!navigator.storage?.getDirectory) return;
  try {
    const root = await navigator.storage.getDirectory();
    const held = navigator.locks ? new Set((await navigator.locks.query()).held.map(l => l.name)) : null;
    const garbage = [];
    for await (const [name, handle] of root.entries()) {
      const match = name.match(/^am-hook-mv-(.+?)\.f?mp4$/);
      if (!match || held?.has(PREFIX + match[1])) continue;
      if (!held && Date.now() - (await handle.getFile()).lastModified < STALE_MS) continue;
      garbage.push(name);
    }
    for (const name of garbage) await root.removeEntry(name).catch(() => {});
  } catch {}
}

export async function downloadMV(id, video, audio, { signal, onProgress, onDefrag, fileHandle, sf, threads, concurrent }) {
  if (!navigator.storage?.getDirectory) throw new Error('OPFS requires HTTPS or localhost and a supported browser');
  await collectGarbage();
  const root = await navigator.storage.getDirectory();
  const uuid = crypto.randomUUID(), fragmented = PREFIX + uuid + '.fmp4', name = PREFIX + uuid + '.mp4';
  const unlock = await hold(uuid);
  let handle;
  try { handle = await root.getFileHandle(fragmented, { create: true }); } catch (e) { unlock(); throw e; }
  const core = new Core(); let writer, destWriter, complete = false, stopped = false;
  let finalName = name;
  let windowResolvers = [];
  const notifyWindow = () => {
    const list = windowResolvers;
    windowResolvers = [];
    for (const fn of list) fn();
  };
  const abort = () => { stopped = true; notifyWindow(); core.close(); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    writer = await handle.createWritable();
    const streams = await preparePairMV(core, id, video, audio, signal, sf, false);
    
    const isMux = streams.length > 1;
    let init;
    if (isMux) {
        init = await core.call('muxInit', 'video', 'audio', Math.max(...streams.map(s => s.duration)));
    } else {
        init = streams[0].init;
    }
    
    await writer.write(init);
    const queue = streams.flatMap(s => s.segments.map(segment => ({ stream: s, segment })))
      .sort((a, b) => a.segment.start - b.segment.start || (a.stream.name === 'video' ? -1 : 1));
    let sequence = 1, bytes = init.length, done = 0;
    const PREFETCH = Math.max(2, Math.min(10, Number(threads || concurrent) || 6));
    const maxWindow = Math.max(6, PREFETCH * 2);
    const rawQueue = new Array(queue.length);
    let fetchIdx = 0;
    let consumedIdx = 0;
    const waitWindow = () => new Promise((resolve) => {
      const onAbortWait = () => resolve();
      signal.addEventListener('abort', onAbortWait, { once: true });
      windowResolvers.push(() => {
        signal.removeEventListener('abort', onAbortWait);
        resolve();
      });
    });
    const prefetchWorker = async () => {
      while (!stopped && !signal.aborted) {
        while (fetchIdx - consumedIdx >= maxWindow && !stopped && !signal.aborted) {
          await waitWindow();
        }
        if (stopped || signal.aborted || fetchIdx >= queue.length) break;
        const i = fetchIdx++;
        const { stream, segment } = queue[i];
        rawQueue[i] = segment === stream.segments[0]
          ? Promise.resolve(stream.firstRaw)
          : fetchResource(segment, signal);
        try { await rawQueue[i]; } catch {}
      }
    };
    const prefetchers = Array.from({ length: Math.min(PREFETCH, queue.length) }, () => prefetchWorker());
    for (let i = 0; i < queue.length; i++) {
      signal.throwIfAborted();
      const { stream, segment } = queue[i];
      const rawPromise = rawQueue[i] || (fetchIdx = Math.max(fetchIdx, i + 1), segment === stream.segments[0] ? Promise.resolve(stream.firstRaw) : fetchResource(segment, signal));
      rawQueue[i] = null;
      const raw = await rawPromise;
      consumedIdx = i + 1;
      notifyWindow();
      const isFirst = segment === stream.segments[0];
      const rawData = isFirst ? new Uint8Array(raw) : raw;

      const data = await core.call('fragment', stream.name, rawData, stream.keys.get(segment.key) || new Uint8Array(16), true, sequence, { __transfer: [rawData.buffer] });

      if (stream.name === 'video') {
        fixCaptionSamples(data, stream.init);
      }

      sequence += moofCount(data); await writer.write(data); bytes += data.length;
      onProgress(++done / queue.length, bytes);
    }
    await Promise.allSettled(prefetchers);
    signal.throwIfAborted(); await writer.close(); writer = null;
    onDefrag?.();
    let opfsFile;
    try {
      await core.call('defrag', fragmented, name);
      signal.throwIfAborted();
      opfsFile = await (await root.getFileHandle(name)).getFile();
    } catch (e) {
      signal.throwIfAborted();
      finalName = fragmented;
      opfsFile = await (await root.getFileHandle(fragmented)).getFile();
    }
    if (fileHandle) {
      destWriter = await fileHandle.createWritable();
      await opfsFile.stream().pipeTo(destWriter, { signal });
      destWriter = null;
      await root.removeEntry(finalName).catch(() => {});
      unlock();
      complete = true;
      let localFile = null;
      try { localFile = await fileHandle.getFile(); } catch (e) {}
      return { complete, file: localFile, dispose: () => {} };
    }
    complete = true;
    return { complete, file: opfsFile, dispose: () => root.removeEntry(finalName).catch(() => {}).finally(unlock) };
  } finally {
    stopped = true; notifyWindow();
    signal.removeEventListener('abort', abort); core.close();
    if (writer) await writer.abort().catch(() => {});
    if (destWriter) await destWriter.abort().catch(() => {});
    if (!complete || finalName !== fragmented) {
      await root.removeEntry(fragmented).catch(() => {});
    }
    if (!complete) { await root.removeEntry(name).catch(() => {}); unlock(); }
  }
}
export { parseMaster, recommendedAudio };

export async function openRadio(asset, { signal }) {
  const res = await fetch(asset.url, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.text();
  return parseMaster(body, asset.url);
}

export function radioAudioFor(track, audios) {
  return recommendedAudio(track, audios) || audios[0] || null;
}

export class RadioPlayback extends Playback {
  async start({ asset, stationId, videoTrack, audioTrack, captionMetadata = [] }) {
    const signal = this.controller.signal, video = this.video;
    const tracks = [];
    if (videoTrack) tracks.push({ track: videoTrack, isVideo: true, name: 'video' });
    if (audioTrack) tracks.push({ track: audioTrack, isVideo: false, name: 'audio' });
    
    const types = tracks.map(t => mime(t.track, t.isVideo));
    if (!globalThis.MediaSource || types.some(t => !MediaSource.isTypeSupported(t))) throw new Error('Selected codec is not supported by this browser; select another video/audio track or download it.');
    
    const isRealRadio = !videoTrack;
    this.streams = await Promise.all(tracks.map(t => prepareRadio(this.core, stationId, t.track, t.name, signal, 'cn', true, asset, isRealRadio)));
    this.source = new MediaSource(); this.url = URL.createObjectURL(this.source);
    await event(this.source, 'sourceopen', signal, () => { video.src = this.url; });
    this.source.duration = Math.max(...this.streams.map(s => s.duration));
    this.buffers = types.map(t => this.source.addSourceBuffer(t));
    this.done = this.buffers.map(() => false);
    for (let i = 0; i < this.buffers.length; i++) await event(this.buffers[i], 'updateend', signal, () => this.buffers[i].appendBuffer(this.streams[i].init));
    
    const videoStream = this.streams.find(s => s.name === 'video');
    if (videoStream && videoTrack && videoTrack['CLOSED-CAPTIONS']) {
      this.captions = new BrowserCaptions(video, videoStream.init, captionMetadata.filter(m => m['GROUP-ID'] === videoTrack['CLOSED-CAPTIONS']));
    }
    
    this.onStatus('buffering');
    this.mediaError = () => this.fail(new Error(video.error?.message || 'Video decoding failed'));
    video.addEventListener('error', this.mediaError);
    this.streams.forEach((s, i) => this.pump(s, i).catch(e => { if (!signal.aborted) this.fail(e); }));
    video.play().catch(() => this.onStatus('pressPlay'));
  }
  
  async pump(stream, index) {
    const signal = this.controller.signal, buffer = this.buffers[index]; let next = 0;
    while (!signal.aborted) {
      const now = this.video.currentTime;
      const end = contains(buffer.buffered, now);
      if (end === null && now < stream.duration - 0.1) {
        next = stream.segments.findIndex(s => s.start + s.duration > now + 0.01);
        this.done[index] = false;
      }
      if (buffer.buffered.length && buffer.buffered.end(buffer.buffered.length - 1) > now + 60) {
        await event(buffer, 'updateend', signal, () => buffer.remove(now + 45, Infinity));
      }
      if (next < 0 || next >= stream.segments.length || (end !== null && end - now > 25)) {
        this.done[index] = next >= stream.segments.length;
        if (this.done.every(Boolean) && this.source.readyState === 'open' && this.buffers.every(b => !b.updating)) this.source.endOfStream();
        await delay(150, signal); continue;
      }
      const segment = stream.segments[next];
      if (now > 35 && buffer.buffered.length && buffer.buffered.start(0) < now - 35) {
        await event(buffer, 'updateend', signal, () => buffer.remove(0, now - 30));
      }
      const data = await fragmentRadio(this.core, stream, segment, signal);
      signal.throwIfAborted();
      await event(buffer, 'updateend', signal, () => buffer.appendBuffer(data));
      if (index === 0 && this.captions) this.captions.append(data, next, segment.start, segment.start + segment.duration);
      if (!this.started && this.buffers.every(b => b.buffered.length)) {
        this.started = true;
        const start = Math.max(...this.buffers.map(b => b.buffered.start(0)));
        if (this.video.currentTime < start) this.video.currentTime = start;
      }
      next++; this.onStatus('playing');
    }
  }
}

export async function downloadRadio({ asset, stationId, videoTrack, audioTrack, signal, onProgress, onDefrag, tags, threads, concurrent }) {
  if (!navigator.storage?.getDirectory) throw new Error('OPFS requires HTTPS or localhost and a supported browser');
  await collectGarbage();
  const root = await navigator.storage.getDirectory();
  const uuid = crypto.randomUUID(), fragmented = PREFIX + uuid + '.fmp4', name = PREFIX + uuid + '.mp4';
  const unlock = await hold(uuid);
  let handle;
  try { handle = await root.getFileHandle(fragmented, { create: true }); } catch (e) { unlock(); throw e; }
  const core = new Core(); let writer, complete = false, stopped = false;
  let finalName = name;
  let windowResolvers = [];
  const notifyWindow = () => {
    const list = windowResolvers;
    windowResolvers = [];
    for (const fn of list) fn();
  };
  const abort = () => { stopped = true; notifyWindow(); core.close(); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    writer = await handle.createWritable();
    
    const streams = await preparePairRadio(core, stationId, videoTrack, audioTrack, signal, 'cn', false, asset, true);
    
    const isMux = streams.length > 1;
    let init;
    if (isMux) {
        const vName = streams.find(s => s.name === 'video') ? 'video' : 'video';
        const aName = streams.find(s => s.name === 'audio') ? 'audio' : 'audio';
        init = await core.call('muxInit', vName, aName, Math.max(...streams.map(s => s.duration)));
    } else {
        init = streams[0].init;
    }
    
    await writer.write(init);
    
    const queue = streams.flatMap(s => s.segments.map(segment => ({ stream: s, segment })))
      .sort((a, b) => a.segment.start - b.segment.start || (a.stream.name === 'video' ? -1 : 1));
    let sequence = 1, bytes = init.length, done = 0;
    const PREFETCH = Math.max(2, Math.min(10, Number(threads || concurrent) || 6));
    const maxWindow = Math.max(6, PREFETCH * 2);
    const rawQueue = new Array(queue.length);
    let fetchIdx = 0;
    let consumedIdx = 0;
    const waitWindow = () => new Promise((resolve) => {
      const onAbortWait = () => resolve();
      signal.addEventListener('abort', onAbortWait, { once: true });
      windowResolvers.push(() => {
        signal.removeEventListener('abort', onAbortWait);
        resolve();
      });
    });
    const prefetchWorker = async () => {
      while (!stopped && !signal.aborted) {
        while (fetchIdx - consumedIdx >= maxWindow && !stopped && !signal.aborted) {
          await waitWindow();
        }
        if (stopped || signal.aborted || fetchIdx >= queue.length) break;
        const i = fetchIdx++;
        const { stream, segment } = queue[i];
        rawQueue[i] = segment === stream.segments[0]
          ? Promise.resolve(stream.firstRaw)
          : fetchResource(segment, signal);
        try { await rawQueue[i]; } catch {}
      }
    };
    const prefetchers = Array.from({ length: Math.min(PREFETCH, queue.length) }, () => prefetchWorker());
    for (let i = 0; i < queue.length; i++) {
      signal.throwIfAborted();
      const { stream, segment } = queue[i];
      const rawPromise = rawQueue[i] || (fetchIdx = Math.max(fetchIdx, i + 1), segment === stream.segments[0] ? Promise.resolve(stream.firstRaw) : fetchResource(segment, signal));
      rawQueue[i] = null;
      const raw = await rawPromise;
      consumedIdx = i + 1;
      notifyWindow();
      const isFirst = segment === stream.segments[0];
      const rawData = isFirst ? new Uint8Array(raw) : raw;

      if (!isFirst && stream.isRadio) {
          sanitizeBuffer(rawData);
      }

      const data = await core.call('fragment', stream.name, rawData, stream.keys.get(segment.key) || new Uint8Array(16), isMux, sequence, { __transfer: [rawData.buffer] });

      if (stream.name === 'video') {
        fixCaptionSamples(data, stream.init);
      }

      sequence += moofCount(data); await writer.write(data); bytes += data.length;
      onProgress(++done / queue.length, bytes);
    }
    await Promise.allSettled(prefetchers);
    signal.throwIfAborted(); await writer.close(); writer = null;
    onDefrag?.();
    
    let tagBuf = null;
    if (tags) {
      try { tagBuf = await tags(); } catch(e) {}
    }
    
    let opfsFile;
    try {
      await core.call('defrag', fragmented, name, tagBuf);
      signal.throwIfAborted();
      opfsFile = await (await root.getFileHandle(name)).getFile();
    } catch (e) {
      signal.throwIfAborted();
      finalName = fragmented;
      opfsFile = await (await root.getFileHandle(fragmented)).getFile();
    }
    
    complete = true;
    return { complete, file: opfsFile, dispose: () => root.removeEntry(finalName).catch(() => {}).finally(unlock) };
  } finally {
    stopped = true; notifyWindow();
    signal.removeEventListener('abort', abort); core.close();
    if (writer) await writer.abort().catch(() => {});
    if (!complete || finalName !== fragmented) {
      await root.removeEntry(fragmented).catch(() => {});
    }
    if (!complete) { await root.removeEntry(name).catch(() => {}); unlock(); }
  }
}