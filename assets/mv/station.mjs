const STORAGE_KEY = 'set_media_user_token';
const listeners = new Set();
export function userToken() {
  try { return localStorage.getItem(STORAGE_KEY) || ''; } catch { return ''; }
}

export function setUserToken(value) {
  const token = String(value || '').trim();
  try {
    if (token) localStorage.setItem(STORAGE_KEY, token); else localStorage.removeItem(STORAGE_KEY);
  } catch {}
  for (const fn of listeners) fn(token);
}

export function onTokenChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function cleanToken(raw) {
  let value = String(raw || '').trim();
  const cookie = value.match(/(?:^|;\s*)media-user-token=([^;]+)/i);
  if (cookie) value = cookie[1];
  return value.replace(/^["']|["']$/g, '').trim();
}

export class TokenError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'TokenError';
    this.status = status;
  }
}

async function call(path, { method = 'GET', body, token = userToken(), signal } = {}) {
  if (!token) throw new TokenError('缺少 Media-User-Token', 401);
  const headers = { 'X-Media-User-Token': token };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  
  let targetPath = path;
  let res;
  
  try {
    res = await fetch(targetPath, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal });
  } catch (e) {
      console.error(`[DEBUG] 访问本地路由 ${targetPath} 网络错误:`, e);
      throw e;
  }

  let data = await res.json().catch(() => null);

  if (!res.ok) {
      const detail = data && ((data.errors && data.errors[0] && (data.errors[0].detail || data.errors[0].title)) || data.msg || data.message);
      console.error(`[DEBUG] ${targetPath} 接口报错 HTTP ${res.status}:`, data);
      if (res.status === 401 || res.status === 403) throw new TokenError(detail || `Token被拒绝 (HTTP ${res.status})`, res.status);
      throw new Error(detail || `请求失败 (HTTP ${res.status})`);
  }
  
  if (!data) throw new Error(`HTTP ${res.status} 无响应数据`);
  return data;
}

export async function tokenStorefront(token, signal) {
  const data = await call('/v1/me/storefront', { token, signal });
  const sf = (data.data || [])[0];
  if (!sf) throw new Error('empty response');
  return { id: sf.id, name: (sf.attributes && sf.attributes.name) || sf.id };
}

export async function ensureToken() {
  return userToken();
}

export async function withToken(fn) {
  let token = await ensureToken();
  if (!token) throw new TokenError('缺少 Media-User-Token', 401);
  return fn(token);
}

export function stationKind(res) {
  const a = (res && res.attributes) || {};
  const p = a.playParams || {};
  if (!res || res.type !== 'stations') return null;
  const video = a.mediaKind === 'video' || p.mediaType === 1;
  if (p.format === 'tracks') return { kind: 'tracks', video: false };
  if (a.isLive) return { kind: 'live', video };
  if (String(a.streamingRadioSubType || '').toLowerCase() === 'episode') return { kind: 'episode', video };
  return { kind: p.format === 'stream' ? 'stream' : 'tracks', video };
}

export async function nextTracks(id, { limit, token, signal } = {}) {
  const query = limit ? `?limit=${limit}` : '';
  const data = await call(`/v1/me/stations/next-tracks/${encodeURIComponent(id)}${query}`, { method: 'POST', token, signal });
  return (data.data || []).filter((r) => r && r.attributes);
}

export async function personalStation(cc, { l, token, signal } = {}) {
  const query = new URLSearchParams({ 'filter[identity]': 'personal', extend: 'editorialArtwork', 'art[url]': 'c,f' });
  if (l) query.set('l', l);
  const data = await call(`/v1/user/catalog/${encodeURIComponent(cc)}/stations?${query}`, { token, signal });
  return (data.data || []).find((r) => r && r.attributes) || null;
}

export async function recentStations({ l, limit = 30, token, signal } = {}) {
  const query = new URLSearchParams({ limit: String(limit), 'include[stations]': 'radio-show', 'omit[resource]': 'autos', 'art[url]': 'c,f' });
  if (l) query.set('l', l);
  const data = await call(`/v1/me/recent/radio-stations?${query}`, { token, signal });
  return (data.data || []).filter((r) => r && r.type === 'stations' && r.attributes);
}

export async function playAssets(playParams, { token, signal } = {}) {
  const baseParams = playParams || {};
  const baseId = baseParams.id;
  
  const tryFetch = async (params) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null) query.set(key, String(value));
    }
    query.set('keyFormat', 'web');
    const data = await call(`/v1/play/assets?${query}`, { token, signal });
    const assets = (data.results && data.results.assets) || [];
    if (assets.length && assets[0].url) return assets[0];
    throw new Error('未找到电台流媒体资源');
  };

  try {
    return await tryFetch(baseParams);
  } catch (error) {
    if (!error.message || !error.message.includes('404') || !baseId) throw error;
    
    const fallbacks = [
      { ...baseParams, kind: 'episode', format: null, isLive: null },
      { ...baseParams, kind: 'episode', format: 'stream', isLive: null },
      { ...baseParams, kind: 'radioStation', format: null, isLive: null },
      { ...baseParams, kind: 'radioStation', format: 'stream', isLive: null },
      { ...baseParams, kind: 'radioStation', format: null, isLive: 'true' },
      { ...baseParams, kind: 'radioStation', format: 'stream', isLive: 'true' },
      { ...baseParams, kind: 'uploadedAudio', format: null, isLive: null },
      { ...baseParams, kind: 'song', format: null, isLive: null }
    ];

    let lastErr = error;
    for (const fb of fallbacks) {
      if (fb.kind === baseParams.kind && fb.format === baseParams.format && fb.isLive === baseParams.isLive) continue;
      try {
        return await tryFetch(fb);
      } catch (e) {
        if (e.message && e.message.includes('404')) {
          lastErr = e;
          continue;
        }
        throw e;
      }
    }
    throw lastErr;
  }
}

const KEY_SYSTEMS = { widevine: 'com.widevine.alpha', playready: 'com.microsoft.playready' };

export function licenseFormat(url) {
  const path = (() => { try { return new URL(url).pathname; } catch { return ''; } })();
  if (path.endsWith('/podcast/hls/license/streaming/start')) return 'podcast';
  if (/\/(?:fpsRequest|v1\/(?:hls|radio)\/(?:anonymous\/)?streaming-key-delivery)$/.test(path)) return 'streaming';
  return 'radio';
}

export function licenseBody(format, { adamId, challenge, uri, drm, queryParameters = {} }) {
  const keySystem = KEY_SYSTEMS[drm];
  if (format === 'streaming') {
    return { 'streaming-request': { version: 1, 'streaming-keys': [{ 'lease-action': 'start', id: 1, challenge, uri, 'key-system': keySystem, ...queryParameters }] } };
  }
  if (format === 'podcast') return { version: 1, 'license-requests': [{ id: 1, 'adam-id': adamId, challenge, uri, 'key-system': keySystem }] };
  return { adamId, isLibrary: false, 'user-initiated': true, challenge, uri, 'key-system': keySystem };
}

export function licenseOf(format, data) {
  const entry = format === 'streaming' ? data && data['streaming-response'] && (data['streaming-response']['streaming-keys'] || [])[0]
    : format === 'podcast' ? data && (data['license-responses'] || [])[0] : data;
  if (!entry) throw new Error('未获取到 License 数据');
  if (entry.status !== undefined && Number(entry.status) !== 0) throw new Error(`获取 License 失败 (Status: ${entry.status})`);
  if (!entry.license) throw new Error('未获取到 License 数据');
  return entry.license;
}

export async function requestLicense(asset, { adamId, challenge, uri, drm, signal }) {
  const url = asset.keyServerUrl;
  if (!url) throw new Error('未找到 Key Server 地址');
  let format = licenseFormat(url);
  const body = licenseBody(format, { adamId, challenge, uri, drm, queryParameters: asset.keyServerQueryParameters || {} });
  // 修改路径为正确的后端路由： /station/license
  const data = await call('/station/license', { method: 'POST', body: { url, body, renewal: drm === 'widevine' }, signal });
  return licenseOf(format, data);
}

export async function getStationInfo(id, sf = 'cn', { token, signal } = {}) {
  const query = new URLSearchParams({ 'ids': id });
  const data = await call(`/v1/user/catalog/${encodeURIComponent(sf)}/stations?${query}`, { token, signal });
  return (data && data.data) ? data.data[0] : null;
}