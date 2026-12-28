import * as state from './state.js';
import * as ui from './ui.js';

export let isDownloadCancelled = false;
export function cancelDownload() {
    isDownloadCancelled = true;
}

const downloadQueue = [];
let isDownloading = false;

export function removeFromQueue(queueId) {
    const idx = downloadQueue.findIndex(q => q.id === String(queueId));
    if (idx !== -1) {
        const [removed] = downloadQueue.splice(idx, 1);
        if (removed && removed.buttonElement) removed.buttonElement.disabled = false;
        ui.updateQueueUI(downloadQueue);
    }
}

async function enqueueDownloadTask(title, buttonElement, taskFn) {
    try {
        await getDirectoryHandle();
    } catch (err) {
        if (buttonElement) buttonElement.disabled = false;
        alert(err.message || '取消了文件夹授权');
        return;
    }

    const taskObj = {
        id: String(Date.now() + Math.random()),
        title,
        buttonElement,
        taskFn
    };

    if (isDownloading) {
        downloadQueue.push(taskObj);
        ui.updateQueueUI(downloadQueue);
        return;
    }

    isDownloading = true;
    let current = taskObj;
    while (current) {
        ui.updateQueueUI(downloadQueue);
        try {
            await current.taskFn();
        } finally {
            if (current.buttonElement) current.buttonElement.disabled = false;
        }
        current = downloadQueue.shift();
        ui.updateQueueUI(downloadQueue);
    }
    isDownloading = false;
    setTimeout(() => {
        if (!isDownloading && downloadQueue.length === 0) {
            ui.hideStatusToast();
        }
    }, 2500);
}

export let validWrapperRegions = [];
export let checkedDecryptRegions = new Set();
export let allRegionDecryptEnabled = false;

export function setWrapperRegionsConfig(regions) {
    validWrapperRegions = Array.isArray(regions)
        ? regions.map(r => {
            if (typeof r === 'string') {
                const sf = r.toLowerCase();
                return { sf, mode: 'local', key: 'local:' + sf };
            }
            const sf = String(r.sf || '').toLowerCase();
            const mode = r.mode === 'compat' ? 'compat' : 'local';
            return { sf, mode, key: r.key || `${mode}:${sf}` };
        }).filter(r => r.sf)
        : [];
    checkedDecryptRegions = new Set(validWrapperRegions.map(r => r.key));
}

export function toggleDecryptRegion(regionKey, checked) {
    const k = String(regionKey || '').toLowerCase();
    if (checked) checkedDecryptRegions.add(k);
    else checkedDecryptRegions.delete(k);
}

export function setAllRegionDecrypt(enabled) {
    allRegionDecryptEnabled = Boolean(enabled);
}

export function getCurrentRegionMode() {
    const sel = document.getElementById('regionSelect');
    return sel && sel.dataset && sel.dataset.mode ? sel.dataset.mode : 'local';
}

export function getActiveDecryptRegions() {
    const current = getCurrentRegion();
    const mode = getCurrentRegionMode();
    const modeRegions = validWrapperRegions.filter(r => r.mode === mode);
    const pool = modeRegions.length > 0 ? modeRegions : validWrapperRegions;
    if (!allRegionDecryptEnabled) {
        const matched = pool.find(r => r.sf === current);
        return matched ? [matched.sf] : (pool.length > 0 ? [pool[0].sf] : [current]);
    }
    const list = Array.from(new Set(
        pool.filter(r => checkedDecryptRegions.has(r.key)).map(r => r.sf)
    ));
    if (list.length === 0) {
        const matched = pool.find(r => r.sf === current);
        return matched ? [matched.sf] : (pool.length > 0 ? [pool[0].sf] : [current]);
    }
    return list;
}

export function getCurrentRegion() {
    const sel = document.getElementById('regionSelect');
    return sel ? (sel.dataset.value || sel.value || 'cn') : 'cn';
}

export function getCompatApiKey() {
    const sel = document.getElementById('regionSelect');
    if (sel && sel.dataset && sel.dataset.mode === 'local') return '';
    return (localStorage.getItem('set_compat_api_key') || '').trim();
}

export function getMetaLang() {
    const el = document.getElementById('set_meta_lang');
    const val = el ? el.value : localStorage.getItem('set_meta_lang');
    return String(val || '').trim();
}

export async function fetchModulePageData(moduleKey, page = 1) {
    const apiUrl = {
        latest: '/api/featured/latest',
        conductors: '/api/featured/conductors',
        orchestras: '/api/featured/orchestras',
        labels: '/api/featured/labels',
        sopranos: '/api/featured/sopranos',
        mezzosopranos: '/api/featured/mezzosopranos',
        'top-100-albums': '/api/featured/top-100-albums'
    }[moduleKey];

    const sf = getCurrentRegion();
    const metaLang = getMetaLang();
    const langParam = metaLang ? ('&lang=' + encodeURIComponent(metaLang)) : '';
    const response = await fetch(apiUrl + '?page=' + page + '&limit=' + state.ITEMS_PER_LOAD + '&sf=' + encodeURIComponent(sf) + langParam);
    if (!response.ok) throw new Error(`服务器返回错误 ${response.status}`);
    const data = await response.json();
    if (data && data.items) {
        data.items.forEach(item => {
            if (item.type === 'station' || (item.rawUrl && item.rawUrl.includes('/station/'))) {
                item.artist = 'Apple Music Station';
            }
        });
    }
    return data;
}

export async function getAlbumDetails(item, lightweight = true, minRate = 0, forceM3u8 = false, quality = '') {
    if (!item || (!item.id && !item.rawUrl)) {
        throw new Error("无效的专辑项目，缺少id或链接");
    }
    const sourceMatch = typeof item.source === 'string' ? item.source.match(/^apple_([a-z]{2})(?:_|$)/i) : null;
    const sf = sourceMatch ? sourceMatch[1].toLowerCase() : getCurrentRegion();
    const lwParam = lightweight ? '1' : '0';
    const activeRegions = getActiveDecryptRegions().join(',');
    const enableTrans = document.getElementById('set_lyric_trans')?.checked ?? true;
    const lyricLang = (document.getElementById('set_lyric_lang')?.value || localStorage.getItem('set_lyric_lang') || 'cn').trim().toLowerCase() || 'cn';
    const lyricApi = (document.getElementById('set_lyric_api')?.value ?? localStorage.getItem('set_lyric_api') ?? '').trim();
    const embedLrcOn = (document.getElementById('set_embed_lyrics_switch')?.checked ?? true) && (document.getElementById('meta_lyrics')?.checked !== false);
    const saveLrcOn = document.getElementById('set_save_local')?.checked ?? false;
    const skipLyrics = !lightweight && !embedLrcOn && !saveLrcOn;
    const clientMut = localStorage.getItem('set_media_user_token') || '';
    const metaLang = getMetaLang();
    const extraParams = '\x26sf=' + encodeURIComponent(sf) + (activeRegions ? ('\x26regions=' + encodeURIComponent(activeRegions)) : '') + (minRate !== 0 ? ('\x26min_rate=' + minRate) : '') + (forceM3u8 ? '\x26check_m3u8=1' : '') + (skipLyrics ? '\x26skip_lyrics=1' : '') + (!enableTrans ? '\x26no_trans=1' : '') + '\x26lyric_lang=' + encodeURIComponent(lyricLang) + (lyricApi ? ('\x26lyric_api=' + encodeURIComponent(lyricApi)) : '') + (clientMut ? ('\x26mut=' + encodeURIComponent(clientMut)) : '') + (quality ? ('\x26quality=' + encodeURIComponent(quality)) : '') + (metaLang ? ('\x26lang=' + encodeURIComponent(metaLang)) : '');
    const compatKey = getCompatApiKey();
    const fetchOpts = compatKey ? { headers: { 'X-Compat-Key': compatKey } } : undefined;
    const response = await fetch('/api/parse?q=' + encodeURIComponent(item.rawUrl || item.id) + '\x26lightweight=' + lwParam + extraParams, fetchOpts);
    if (!response.ok) throw new Error(`获取详情时服务器返回错误 ${response.status}`);
    const data = await response.json();
    if (data.error || data.msg) throw new Error(data.error || data.msg);
    
    const realTitle = data.title || data.name || (item.name !== '直接链接' ? item.name : '') || '';
    const realArtist = (item.type === 'playlist' && item.artist) ? item.artist : (data.artist || item.artist || '');
    const artistSource = data.source || item.source || ('apple_' + sf);
    const splitArtists = (str) => String(str || '').split(/\s*[&,，、]\s*/).filter(Boolean).map(name => ({ id: '', name, source: artistSource }));
    const realArtists = (Array.isArray(data.artists) && data.artists.length > 1)
        ? data.artists
        : ((realArtist && /[&,，、]/.test(realArtist))
            ? splitArtists(realArtist).map(a => {
                const existing = [...(data.artists || []), ...(item.artists || [])].find(x => x && x.id && x.name && x.name.toLowerCase() === a.name.toLowerCase());
                return existing ? { ...a, id: existing.id } : a;
            })
            : ((Array.isArray(data.artists) && data.artists.length > 0)
                ? data.artists
                : ((Array.isArray(item.artists) && item.artists.length > 0)
                    ? item.artists
                    : (realArtist ? splitArtists(realArtist) : []))));
    const firstTrack = Array.isArray(data.tracks) && data.tracks.length > 0 ? data.tracks[0] : null;
    const ret = {
        ...item,
        _detailLoaded: true,
        id: data.id || item.id,
        type: data.type || item.type,
        source: data.source || item.source || ('apple_' + sf),
        name: realTitle,
        title: realTitle,
        album: data.album || (firstTrack && firstTrack.album) || item.album || '',
        artist: realArtist,
        albumArtist: data.albumArtist || (firstTrack && firstTrack.albumArtist) || item.albumArtist || '',
        artists: realArtists,
        coverUrl: data.coverUrl || item.coverUrl || '',
        previewVideoUrl: data.previewVideoUrl || item.previewVideoUrl || '',
        audioTraits: data.audioTraits || item.audioTraits || [],
        trackCount: data.trackCount || (data.tracks ? data.tracks.length : item.trackCount) || 0,
        albumTrackCount: data.albumTrackCount || (firstTrack && firstTrack.albumTrackCount) || item.albumTrackCount || 0,
        mvTrackNumber: data.mvTrackNumber || (firstTrack && firstTrack.mvTrackNumber) || item.mvTrackNumber || 0,
        mvDiscNumber: data.mvDiscNumber || (firstTrack && firstTrack.mvDiscNumber) || item.mvDiscNumber || 0,
        durationInMillis: data.durationInMillis || (firstTrack && firstTrack.durationInMillis) || item.durationInMillis || 0,
        releaseDate: data.releaseDate || item.releaseDate || '',
        airDate: data.airDate || (firstTrack && firstTrack.airDate) || item.airDate || '',
        episodeNumber: data.episodeNumber || (firstTrack && firstTrack.episodeNumber) || item.episodeNumber || 0,
        stationProviderName: data.stationProviderName || (firstTrack && firstTrack.stationProviderName) || item.stationProviderName || '',
        stationArtistName: data.stationArtistName || (firstTrack && firstTrack.stationArtistName) || item.stationArtistName || '',
        showName: data.showName || (firstTrack && firstTrack.showName) || item.showName || '',
        hostName: data.hostName || (firstTrack && firstTrack.hostName) || item.hostName || '',
        contentRating: data.contentRating || item.contentRating || '',
        isrc: data.isrc || (firstTrack && firstTrack.isrc) || item.isrc || '',
        upc: data.upc || item.upc || '',
        copyright: data.copyright || item.copyright || '',
        genre: data.genre || item.genre || '',
        recordLabel: data.recordLabel || item.recordLabel || '',
        audioLocale: data.audioLocale || item.audioLocale || '',
        composerName: data.composerName || (firstTrack && firstTrack.composerName) || item.composerName || '',
        workName: data.workName || (firstTrack && firstTrack.workName) || item.workName || '',
        attribution: data.attribution || (firstTrack && firstTrack.attribution) || item.attribution || '',
        editorialNotes: data.editorialNotes || item.editorialNotes || '',
        description: data.editorialNotes || data.description || item.editorialNotes || item.description || '',
        playParams: data.playParams || (data.attributes && data.attributes.playParams) || (firstTrack && (firstTrack.playParams || (firstTrack.attributes && firstTrack.attributes.playParams))) || item.playParams || null,
        attributes: data.attributes || item.attributes || null,
        stationHash: data.stationHash || (data.attributes && data.attributes.stationHash) || (firstTrack && (firstTrack.stationHash || (firstTrack.attributes && firstTrack.attributes.stationHash))) || item.stationHash || null,
        tracks: data.tracks || [],
        fullTitle: realTitle,
        fullArtist: realArtist
    };
    
    const isStation = ret.type === 'station' || (ret.rawUrl && ret.rawUrl.includes('/station/'));
    if (isStation) {
        ret.artist = 'Apple Music Station';
        ret.fullArtist = 'Apple Music Station';
        ret.artists = [{ id: '', name: 'Apple Music Station', source: artistSource }];
    }
    
    return ret;
}

export async function checkQobuzPdf(item) {
    let ret = { ...item };
    try {
        if (ret.type === 'album') {
            let usArtist = '';
            let usName = '';
            try {
                const queryId = ret.id || ret.rawUrl;
                if (queryId) {
                    const usResp = await fetch('/api/parse?q=' + encodeURIComponent(queryId) + '\x26lightweight=1\x26sf=us');
                    if (usResp.ok) {
                        const usData = await usResp.json();
                        usArtist = usData.artist || '';
                        usName = usData.title || usData.name || '';
                    }
                }
            } catch (e) {
            }

            let searchArtist = usArtist || ret.artist || (ret.artists && ret.artists[0] ? ret.artists[0].name : '');
            searchArtist = searchArtist.split(/[&,]/)[0].replace(/\(.*?\)|\（.*?\）/g, ' ').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
            let rawName = usName || ret.name || '';
            let cleanAlbumName = rawName.replace(/\(.*?\)|\（.*?\）/g, ' ').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
            
            let queryStr = searchArtist ? (searchArtist + ' - ' + cleanAlbumName) : cleanAlbumName;
            ret.hasPdf = false;
            
            const releaseYear = ret.releaseDate ? String(ret.releaseDate).substring(0, 4) : '';
            const trackCount = ret.trackCount || (ret.tracks ? ret.tracks.length : 0);
            
            const qobuzQ = encodeURIComponent(queryStr);
            const amId = encodeURIComponent(ret.id || '');
            const qRes = await fetch('/api/qobuz_pdf?q=' + qobuzQ + '&y=' + releaseYear + '&t=' + trackCount + '&id=' + amId);
            
            if (qRes.ok) {
                const qData = await qRes.json();
                if (qData.hasPdf) {
                    ret.hasPdf = true;
                    ret.pdfUrl = qData.pdfUrl;
                    ret.proxyPdf = qData.proxy;
                }
            }
        }
    } catch(e) {
        ret.hasPdf = false;
    }
    return ret;
}

export async function loadMoreArtistWorks(typeKey) {
    const pagination = state.artistModalPaginationState;
    const workState = pagination[typeKey];
    if (!workState || !workState.next || workState.isLoading) return;

    workState.isLoading = true;
    const loadingDiv = document.getElementById(`artist-modal-loading-${typeKey}`);
    if (loadingDiv) loadingDiv.style.display = 'block';

    try {
        const metaLang = getMetaLang();
        const langParam = metaLang ? ('&lang=' + encodeURIComponent(metaLang)) : '';
        const response = await fetch('/api/artist/' + pagination.source + '/' + pagination.artistId + '?work_type=' + typeKey + '&offset=' + workState.next + langParam);
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const data = await response.json();
        const items = data[typeKey] || [];
        workState.next = data[`${typeKey}_next_offset`] || null;

        if (items.length > 0) {
            state.storeItems(items);
            const grid = document.getElementById(`artist-modal-grid-${typeKey}`);
            if (grid) {
                ui.renderCoverWall(items, grid, true);
                if (loadingDiv) grid.appendChild(loadingDiv);
            }
        }
    } catch (e) {
        workState.next = null;
    } finally {
        workState.isLoading = false;
        if (loadingDiv) loadingDiv.style.display = 'none';
    }
}

function createFallbackFileHandle(name) {
    let chunks = [];
    let fileBlob = null;
    const toU8 = async (data) => {
        if (data instanceof Uint8Array) return data;
        if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        if (data instanceof ArrayBuffer) return new Uint8Array(data);
        if (typeof Blob !== 'undefined' && data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
        return new Uint8Array(0);
    };
    const writeAt = (pos, src) => {
        let totalLen = 0;
        for (let i = 0; i < chunks.length; i++) totalLen += chunks[i].byteLength;
        if (pos >= totalLen) {
            if (pos > totalLen) chunks.push(new Uint8Array(pos - totalLen));
            chunks.push(src.slice());
            return;
        }
        let cursor = 0;
        let srcOff = 0;
        for (let i = 0; i < chunks.length && srcOff < src.byteLength; i++) {
            const c = chunks[i];
            const cEnd = cursor + c.byteLength;
            if (pos + srcOff < cEnd) {
                const startInC = (pos + srcOff) - cursor;
                const copyLen = Math.min(c.byteLength - startInC, src.byteLength - srcOff);
                c.set(src.subarray(srcOff, srcOff + copyLen), startInC);
                srcOff += copyLen;
            }
            cursor = cEnd;
        }
        if (srcOff < src.byteLength) {
            chunks.push(src.slice(srcOff));
        }
    };
    return {
        name,
        kind: 'file',
        _isFallback: true,
        _snapshotBlob() {
            return new Blob(chunks);
        },
        async createWritable() {
            chunks = [];
            let stream;
            if (typeof WritableStream !== 'undefined') {
                stream = new WritableStream({
                    async write(chunk) { chunks.push(await toU8(chunk)); },
                    close() {
                        fileBlob = new Blob(chunks);
                        if (!name.endsWith('.tmp')) {
                            const url = URL.createObjectURL(fileBlob);
                            const a = document.createElement('a');
                            a.href = url;
                            a.download = name;
                            a.click();
                            setTimeout(() => URL.revokeObjectURL(url), 5000);
                        }
                    }
                });
            } else {
                stream = {};
            }
            stream.write = async (chunk) => {
                if (chunk && typeof chunk === 'object' && chunk.type === 'write' && typeof chunk.position === 'number' && chunk.data) {
                    writeAt(chunk.position, await toU8(chunk.data));
                    return;
                }
                chunks.push(await toU8(chunk));
            };
            stream.abort = async () => {
                chunks = [];
            };
            stream.close = async () => {
                fileBlob = new Blob(chunks);
                if (!name.endsWith('.tmp')) {
                    const url = URL.createObjectURL(fileBlob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = name;
                    a.click();
                    setTimeout(() => URL.revokeObjectURL(url), 5000);
                }
            };
            return stream;
        },
        async getFile() {
            return new File(fileBlob ? [fileBlob] : [], name);
        },
        async move(newName) {
            this.name = newName;
            if (fileBlob) {
                const url = URL.createObjectURL(fileBlob);
                const a = document.createElement('a');
                a.href = url;
                a.download = newName;
                a.click();
                setTimeout(() => URL.revokeObjectURL(url), 5000);
            }
        }
    };
}

function createFallbackDirHandle(name = 'root') {
    const children = new Map();
    const files = new Map();
    return {
        name,
        kind: 'directory',
        async getDirectoryHandle(dirName, options = {}) {
            if (!children.has(dirName)) {
                children.set(dirName, createFallbackDirHandle(dirName));
            }
            return children.get(dirName);
        },
        async getFileHandle(fileName, options = {}) {
            if (!options.create && !files.has(fileName)) {
                throw new Error('NotFoundError');
            }
            if (!files.has(fileName)) {
                files.set(fileName, createFallbackFileHandle(fileName));
            }
            return files.get(fileName);
        },
        async removeEntry(fileName) {
            files.delete(fileName);
            children.delete(fileName);
        }
    };
}

let globalDirHandle = null;
const dirPromises = new WeakMap();

async function getSubDir(parent, name) {
    if (!name) return parent;
    
    if (!dirPromises.has(parent)) {
        dirPromises.set(parent, new Map());
    }
    const parentPromises = dirPromises.get(parent);
    
    if (parentPromises.has(name)) {
        return await parentPromises.get(name);
    }
    
    const promise = parent.getDirectoryHandle(name, { create: true }).then(handle => {
        parentPromises.delete(name);
        return handle;
    }).catch(err => {
        parentPromises.delete(name);
        throw err;
    });
    
    parentPromises.set(name, promise);
    return await promise;
}

async function getDirectoryHandle() {
    if (!globalDirHandle) {
        if (typeof window.showDirectoryPicker !== 'function') {
            globalDirHandle = createFallbackDirHandle();
            return globalDirHandle;
        }
        try {
            globalDirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
        } catch (e) {
            throw new Error("必须授权本地文件夹才能进行下载与保存！");
        }
    }
    return globalDirHandle;
}

let cachedCoverUrl = '';
let cachedCoverPromise = null;

function getResolvedCoverUrl(url) {
    if (!url) return '';
    const res = document.getElementById('set_cover_res')?.value || '2000';
    return url.replace(/\d+x\d+/, `${res}x${res}`);
}

function fetchCoverBuffer(url) {
    const hdUrl = getResolvedCoverUrl(url);
    if (!hdUrl) return Promise.resolve(null);
    if (cachedCoverUrl === hdUrl && cachedCoverPromise) {
        return cachedCoverPromise;
    }
    cachedCoverUrl = hdUrl;
    cachedCoverPromise = fetch(hdUrl)
        .then(r => r.ok ? r.arrayBuffer() : null)
        .catch(() => {
            cachedCoverPromise = null;
            return null;
        });
    return cachedCoverPromise;
}

const metadataWorker = new Worker('/assets/metadata.js', { type: 'module' });
let workerMsgId = 0;
const workerCallbacks = new Map();
const MAX_WORKER_COVER_CACHE = 8;
const workerCoverKeys = new Set();

metadataWorker.onmessage = (e) => {
    const { id, data, error } = e.data;
    if (workerCallbacks.has(id)) {
        const { resolve, reject } = workerCallbacks.get(id);
        workerCallbacks.delete(id);
        if (error) reject(new Error(error));
        else resolve(data);
    }
};

function injectMp4FreeformTags(buffer, metaObj, coverBuf, baseOffset = 0) {
    const coverKey = metaObj && metaObj.coverUrl ? getResolvedCoverUrl(metaObj.coverUrl) : '';
    let coverToSend = coverBuf;
    if (coverKey) {
        if (workerCoverKeys.has(coverKey)) {
            workerCoverKeys.delete(coverKey);
            workerCoverKeys.add(coverKey);
            coverToSend = null;
        } else if (coverBuf && coverBuf.byteLength > 0) {
            workerCoverKeys.add(coverKey);
            if (workerCoverKeys.size > MAX_WORKER_COVER_CACHE) {
                workerCoverKeys.delete(workerCoverKeys.values().next().value);
            }
        }
    }
    return new Promise((resolve, reject) => {
        const id = ++workerMsgId;
        workerCallbacks.set(id, { resolve, reject });
        metadataWorker.postMessage({
            id, op: 'inject', buffer, metaObj, coverBuf: coverToSend, baseOffset, coverKey
        }, [buffer]); 
    });
}

function processFmp4Chunk(buffer, headerLen, totalDelta) {
    return new Promise((resolve, reject) => {
        const id = ++workerMsgId;
        workerCallbacks.set(id, { resolve, reject });
        metadataWorker.postMessage({
            id, op: 'process_fmp4', buffer, headerLen, totalDelta
        }, [buffer]);
    });
}

function buildFlacHeader(streamInfo34, metaObj, coverBuf) {
    const te = new TextEncoder();
    const comments = [];
    const addTag = (k, v) => {
        if (v !== undefined && v !== null && String(v).trim() !== '') {
            comments.push(te.encode(`${k}=${String(v)}`));
        }
    };
    if (metaObj) {
        addTag('TITLE', metaObj.title);
        addTag('ARTIST', metaObj.artist);
        addTag('ALBUMARTIST', metaObj.albumArtist);
        addTag('ALBUM', metaObj.album);
        addTag('COMPOSER', metaObj.composer);
        addTag('WORK', metaObj.work);
        addTag('MOVEMENTNAME', metaObj.movement);
        if (metaObj.trackNumber) addTag('TRACKNUMBER', metaObj.trackNumber);
        if (metaObj.totalTracks) {
            addTag('TRACKTOTAL', metaObj.totalTracks);
            addTag('TOTALTRACKS', metaObj.totalTracks);
        }
        if (metaObj.discNumber) addTag('DISCNUMBER', metaObj.discNumber);
        if (metaObj.totalDiscs) {
            addTag('DISCTOTAL', metaObj.totalDiscs);
            addTag('TOTALDISCS', metaObj.totalDiscs);
        }
        addTag('DATE', metaObj.releaseDate || metaObj.year);
        addTag('YEAR', metaObj.year);
        addTag('GENRE', metaObj.genre);
        addTag('COPYRIGHT', metaObj.copyright);
        addTag('UPC', metaObj.upc);
        addTag('BARCODE', metaObj.upc);
        addTag('ISRC', metaObj.isrc);
        addTag('LABEL', metaObj.recordLabel);
        addTag('ORGANIZATION', metaObj.recordLabel);
        addTag('LANGUAGE', metaObj.audioLocale);
        addTag('CODEC', metaObj.codec);
        addTag('LYRICS', metaObj.lyrics);
        if (metaObj.explicit) addTag('ITUNESADVISORY', '1');
        addTag('COMMENT', metaObj.comment);
    }

    const vendor = te.encode('am-flac');
    let vcLen = 4 + vendor.byteLength + 4;
    for (const c of comments) vcLen += 4 + c.byteLength;
    const vcPayload = new Uint8Array(vcLen);
    const vcDv = new DataView(vcPayload.buffer);
    let p = 0;
    vcDv.setUint32(p, vendor.byteLength, true); p += 4;
    vcPayload.set(vendor, p); p += vendor.byteLength;
    vcDv.setUint32(p, comments.length, true); p += 4;
    for (const c of comments) {
        vcDv.setUint32(p, c.byteLength, true); p += 4;
        vcPayload.set(c, p); p += c.byteLength;
    }

    let picPayload = null;
    if (coverBuf && coverBuf.byteLength > 0) {
        const isPng = coverBuf.byteLength >= 4 && coverBuf[0] === 0x89 && coverBuf[1] === 0x50 && coverBuf[2] === 0x4e && coverBuf[3] === 0x47;
        const mime = te.encode(isPng ? 'image/png' : 'image/jpeg');
        const picLen = 32 + mime.byteLength + coverBuf.byteLength;
        if (picLen <= 0xffffff) {
            picPayload = new Uint8Array(picLen);
            const picDv = new DataView(picPayload.buffer);
            let q = 0;
            picDv.setUint32(q, 3, false); q += 4;
            picDv.setUint32(q, mime.byteLength, false); q += 4;
            picPayload.set(mime, q); q += mime.byteLength;
            picDv.setUint32(q, 0, false); q += 4;
            picDv.setUint32(q, 0, false); q += 4;
            picDv.setUint32(q, 0, false); q += 4;
            picDv.setUint32(q, 0, false); q += 4;
            picDv.setUint32(q, 0, false); q += 4;
            picDv.setUint32(q, coverBuf.byteLength, false); q += 4;
            picPayload.set(coverBuf, q);
        }
    }

    const blocks = [
        { type: 0, payload: streamInfo34 },
        { type: 4, payload: vcPayload }
    ];
    if (picPayload) blocks.push({ type: 6, payload: picPayload });

    let totalLen = 4;
    for (const blk of blocks) totalLen += 4 + blk.payload.byteLength;
    const out = new Uint8Array(totalLen);
    out.set([0x66, 0x4c, 0x61, 0x43], 0);
    let off = 4;
    for (let i = 0; i < blocks.length; i++) {
        const blk = blocks[i];
        const isLast = i === blocks.length - 1;
        const len = blk.payload.byteLength;
        out[off] = (isLast ? 0x80 : 0x00) | (blk.type & 0x7f);
        out[off + 1] = (len >>> 16) & 0xff;
        out[off + 2] = (len >>> 8) & 0xff;
        out[off + 3] = len & 0xff;
        out.set(blk.payload, off + 4);
        off += 4 + len;
    }
    return out;
}

function normalizeReleaseDate(dateStr) {
    const s = String(dateStr || '').trim();
    const idx = s.indexOf('T');
    return idx > 0 ? s.slice(0, idx) : s;
}

function cleanNotesText(raw) {
    return String(raw || '')
        .replace(/<[^>]*>/g, '')
        .split(/\r?\n/)
        .map(s => s.trim())
        .filter(Boolean)
        .join('\n');
}

function getTrackHeight(videoTrack) {
    if (!videoTrack) return 0;
    if (videoTrack.resolution && videoTrack.resolution.height) return Number(videoTrack.resolution.height) || 0;
    if (videoTrack.height) return Number(videoTrack.height) || 0;
    const m = String(videoTrack.RESOLUTION || videoTrack.resolution || '').match(/(\d+)x(\d+)/i);
    return m ? parseInt(m[2], 10) : 0;
}

function applyStreamMediaMeta(metaObj, selectedVideo, selectedAudio) {
    if (selectedVideo) {
        if (!metaObj.mediaType) metaObj.mediaType = 6;
        if (!metaObj.hdVideo) {
            const h = getTrackHeight(selectedVideo);
            if (h >= 2160) metaObj.hdVideo = 3;
            else if (h >= 1080) metaObj.hdVideo = 2;
            else if (h >= 720) metaObj.hdVideo = 1;
        }
    }
    if (selectedAudio) {
        const audioInfo = `${selectedAudio.codec || ''} ${selectedAudio.CODECS || ''} ${selectedAudio.codecs || ''} ${selectedAudio['GROUP-ID'] || ''} ${selectedAudio.groupId || ''}`.toLowerCase();
        if (document.getElementById('meta_codec')?.checked !== false && !metaObj.codec) {
            if (audioInfo.includes('ec-3') || audioInfo.includes('ec3') || audioInfo.includes('atmos')) {
                metaObj.codec = 'ec-3';
            } else if (audioInfo.includes('ac-3') || audioInfo.includes('ac3')) {
                metaObj.codec = 'ac-3';
            } else if (audioInfo.includes('alac')) {
                metaObj.codec = 'alac';
            } else if (audioInfo.includes('mp4a') || audioInfo.includes('aac')) {
                metaObj.codec = 'aac';
            }
        }
        if (!metaObj.mixer && (audioInfo.includes('atmos') || audioInfo.includes('ec-3') || audioInfo.includes('ec3'))) {
            metaObj.mixer = 'atmos';
        }
    }
    return metaObj;
}

function buildStationMetaObj(fullItem, trackData, selectedVideo, selectedAudio) {
    const t = trackData || {};
    const title = String(fullItem.name || fullItem.title || t.title || t.name || 'Apple Music Station').trim();
    const showName = String(fullItem.showName || t.showName || '').trim();
    const hostName = String(fullItem.hostName || t.hostName || '').trim();
    const providerName = String(fullItem.stationProviderName || t.stationProviderName || '').trim();
    const rawArtist = String(fullItem.stationArtistName || t.stationArtistName || '').trim();

    const artistName = rawArtist || hostName || showName || providerName || 'Apple Music Station';
    const albumArtist = showName || hostName || providerName || artistName;
    const albumName = showName || providerName || title;
    const relDate = normalizeReleaseDate(fullItem.airDate || t.airDate || fullItem.releaseDate || t.releaseDate || '');
    const desc = cleanNotesText(fullItem.editorialNotes || fullItem.description || t.editorialNotes || t.description || '');
    const comment = desc ? `©Copyright Apple Music：${desc}` : '';
    const ratingStr = String(fullItem.contentRating || t.contentRating || '').toLowerCase();
    const episodeNum = Number(fullItem.episodeNumber || t.episodeNumber || 0);
    const durMs = Number(fullItem.durationInMillis || t.durationInMillis || 0);

    const metaObj = {};
    if (document.getElementById('meta_title')?.checked !== false) metaObj.title = title;
    if (document.getElementById('meta_artist')?.checked !== false) metaObj.artist = artistName;
    if (document.getElementById('meta_albumArtist')?.checked !== false) metaObj.albumArtist = albumArtist;
    if (document.getElementById('meta_album')?.checked !== false) metaObj.album = albumName;
    if (document.getElementById('meta_genre')?.checked !== false) metaObj.genre = 'Episode';
    if (document.getElementById('meta_year')?.checked !== false && relDate) {
        metaObj.releaseDate = relDate;
        metaObj.year = relDate.slice(0, 4);
    }
    if (document.getElementById('meta_copyright')?.checked !== false) {
        metaObj.copyright = String(fullItem.copyright || t.copyright || '').trim();
    }
    if (document.getElementById('meta_label')?.checked !== false) {
        metaObj.recordLabel = providerName;
    }
    if (document.getElementById('meta_audioLocale')?.checked !== false) {
        metaObj.audioLocale = String(fullItem.audioLocale || t.audioLocale || '').trim();
    }
    if (document.getElementById('meta_track')?.checked !== false) {
        metaObj.trackNumber = episodeNum > 0 ? episodeNum : 1;
        metaObj.totalTracks = episodeNum > 0 ? 0 : 1;
    }
    if (document.getElementById('meta_disc')?.checked !== false) {
        metaObj.discNumber = 1;
        metaObj.totalDiscs = 1;
    }
    if (document.getElementById('meta_explicit')?.checked !== false) {
        if (ratingStr === 'explicit') {
            metaObj.rtng = 1;
            metaObj.explicit = true;
            metaObj.parentalWarning = true;
        } else if (ratingStr === 'clean') {
            metaObj.rtng = 2;
        }
    }
    if (desc) {
        metaObj.comment = comment;
        metaObj.description = desc;
    }
    if (durMs > 0) metaObj.durationInMillis = durMs;
    metaObj.mediaType = selectedVideo ? 6 : 1;
    if (document.getElementById('meta_cover')?.checked !== false) {
        metaObj.coverUrl = fullItem.coverUrl || t.coverUrl || '';
    }
    return applyStreamMediaMeta(metaObj, selectedVideo, selectedAudio);
}

function buildMvMetaObj(mvItem, trackData, parentMeta, trackCtx, selectedVideo, selectedAudio) {
    const m = mvItem || {};
    const t = trackData || {};
    const ctx = trackCtx || {};
    const tl = ctx.trackLight || {};

    let title = String(m.name || m.title || t.title || t.name || tl.title || tl.name || '').trim();
    let artistName = String(m.artist || m.fullArtist || t.artist || tl.artist || '').trim();
    let albumArtist = String(m.albumArtist || t.albumArtist || artistName).trim();
    let composer = String(m.composerName || t.composerName || '').trim();
    let work = String(m.workName || t.workName || '').trim();
    let albumTitle = String(m.album || t.album || '').trim();
    let relDate = normalizeReleaseDate(m.releaseDate || t.releaseDate || '');
    let copyright = String(m.copyright || t.copyright || '').trim();
    let recordLabel = String(m.recordLabel || t.recordLabel || '').trim();
    let audioLocale = String(m.audioLocale || t.audioLocale || '').trim();
    let isrc = String(m.isrc || t.isrc || tl.isrc || '').trim();
    let upc = String(m.upc || t.upc || '').trim();
    let desc = cleanNotesText(m.editorialNotes || m.description || t.editorialNotes || t.description || '');
    let trackNumber = Number(m.mvTrackNumber || t.mvTrackNumber || 0);
    let totalTracks = Number(m.albumTrackCount || t.albumTrackCount || 0);
    let discNumber = Number(m.mvDiscNumber || t.mvDiscNumber || 0);
    let totalDiscs = 0;

    if (parentMeta) {
        if (parentMeta.type === 'playlist') {
            if (!albumTitle) albumTitle = String(tl.album || '').trim();
            if (!trackNumber) trackNumber = Number(tl.trackNumber || tl.track_number || 0);
            if (!discNumber) discNumber = Number(tl.discNumber || tl.disk_number || tl.disc_number || 0);
            if (!composer) composer = String(tl.composerName || '').trim();
            if (!work) work = String(tl.workName || '').trim();
            if (!audioLocale) audioLocale = String(tl.audioLocale || '').trim();
            if (!relDate) relDate = normalizeReleaseDate(tl.releaseDate || '');
        } else {
            if (tl.album) albumTitle = String(tl.album).trim();
            else if (!albumTitle) albumTitle = String(parentMeta.name || parentMeta.title || '').trim();
            discNumber = Number(ctx.discNum || tl.discNumber || tl.disk_number || tl.disc_number || discNumber || 1);
            totalDiscs = Number(ctx.totalDiscs || 1);
            trackNumber = Number(ctx.trackNum || tl.trackNumber || tl.track_number || trackNumber || 1);
            totalTracks = Number(ctx.tracksOnDisc || parentMeta.trackCount || totalTracks || 0);
            if (parentMeta.artist) albumArtist = String(parentMeta.artist).trim();
            if (parentMeta.copyright) copyright = String(parentMeta.copyright).trim();
            if (parentMeta.upc) upc = String(parentMeta.upc).trim();
            if (parentMeta.recordLabel) recordLabel = String(parentMeta.recordLabel).trim();
            if (!composer) composer = String(tl.composerName || '').trim();
            if (!work) work = String(tl.workName || '').trim();
            if (!audioLocale) audioLocale = String(tl.audioLocale || parentMeta.audioLocale || '').trim();
            if (!relDate) relDate = normalizeReleaseDate(parentMeta.releaseDate || '');
            if (!desc) desc = cleanNotesText(parentMeta.editorialNotes || parentMeta.description || '');
        }
    }

    const comment = desc ? `©Copyright Apple Music：${desc}` : '';
    const ratingStr = String(m.contentRating || t.contentRating || tl.contentRating || '').toLowerCase();
    const durMs = Number(m.durationInMillis || t.durationInMillis || tl.durationInMillis || 0);

    const metaObj = {};
    if (document.getElementById('meta_title')?.checked !== false) metaObj.title = title;
    if (document.getElementById('meta_artist')?.checked !== false) metaObj.artist = artistName;
    if (document.getElementById('meta_albumArtist')?.checked !== false) metaObj.albumArtist = albumArtist;
    if (document.getElementById('meta_composer')?.checked !== false) {
        metaObj.composer = composer;
        metaObj.work = work;
        metaObj.grouping = work;
    }
    if (document.getElementById('meta_album')?.checked !== false) metaObj.album = albumTitle;
    if (document.getElementById('meta_genre')?.checked !== false) metaObj.genre = 'Music Video';
    if (document.getElementById('meta_year')?.checked !== false && relDate) {
        metaObj.releaseDate = relDate;
        metaObj.year = relDate.slice(0, 4);
    }
    if (document.getElementById('meta_copyright')?.checked !== false) metaObj.copyright = copyright;
    if (document.getElementById('meta_label')?.checked !== false) metaObj.recordLabel = recordLabel;
    if (document.getElementById('meta_audioLocale')?.checked !== false) metaObj.audioLocale = audioLocale;
    if (document.getElementById('meta_isrc')?.checked !== false) metaObj.isrc = isrc;
    if (document.getElementById('meta_upc')?.checked !== false) metaObj.upc = upc;
    if (document.getElementById('meta_track')?.checked !== false && (trackNumber > 0 || totalTracks > 0)) {
        metaObj.trackNumber = trackNumber;
        metaObj.totalTracks = totalTracks;
    }
    if (document.getElementById('meta_disc')?.checked !== false && (discNumber > 0 || totalDiscs > 0)) {
        metaObj.discNumber = discNumber;
        metaObj.totalDiscs = totalDiscs;
    }
    if (document.getElementById('meta_explicit')?.checked !== false) {
        if (ratingStr === 'explicit') {
            metaObj.rtng = 1;
            metaObj.explicit = true;
            metaObj.parentalWarning = true;
        } else if (ratingStr === 'clean') {
            metaObj.rtng = 2;
        }
    }
    if (desc) {
        metaObj.comment = comment;
        metaObj.description = desc;
    }
    if (durMs > 0) metaObj.durationInMillis = durMs;
    metaObj.mediaType = 6;
    if (document.getElementById('meta_cover')?.checked !== false) {
        metaObj.coverUrl = m.coverUrl || t.coverUrl || tl.coverUrl || (parentMeta && parentMeta.coverUrl) || '';
    }
    return applyStreamMediaMeta(metaObj, selectedVideo, selectedAudio);
}

async function writeMp4WithMetadata(srcFile, finalFileHandle, metaObj, coverBuf, isVideo) {
    const mimeType = isVideo ? 'video/mp4' : 'audio/mp4';
    let outBlob = srcFile;
    try {
        const fileSize = srcFile.size;
        let pos = 0;
        let moovOffset = -1;
        let moovSize = 0;
        let mdatOffset = -1;
        let splitPos = -1;
        let hasMoof = false;

        while (pos + 8 <= fileSize) {
            const hdrBuf = await srcFile.slice(pos, Math.min(pos + 16, fileSize)).arrayBuffer();
            if (hdrBuf.byteLength < 8) break;
            const dv = new DataView(hdrBuf);
            let size = dv.getUint32(0, false);
            const type = String.fromCharCode(dv.getUint8(4), dv.getUint8(5), dv.getUint8(6), dv.getUint8(7));
            if (size === 1) {
                if (hdrBuf.byteLength < 16) break;
                size = dv.getUint32(8, false) * 4294967296 + dv.getUint32(12, false);
            } else if (size === 0) {
                size = fileSize - pos;
            }
            if (size < 8) break;
            if (type === 'moov') {
                moovOffset = pos;
                moovSize = size;
            } else if (type === 'mdat' && mdatOffset === -1) {
                mdatOffset = pos;
            } else if (type === 'moof') {
                hasMoof = true;
                if (splitPos === -1) splitPos = pos;
            }
            pos += size;
        }

        if (!hasMoof && moovOffset !== -1 && moovSize > 0) {
            const tagMeta = { ...metaObj, durationInMillis: 0 };
            const moovBuf = await srcFile.slice(moovOffset, moovOffset + moovSize).arrayBuffer();
            const isMoovAfterMdat = mdatOffset !== -1 && moovOffset > mdatOffset;
            const newMoovBuf = await injectMp4FreeformTags(moovBuf, tagMeta, coverBuf, isMoovAfterMdat ? Infinity : moovOffset);
            outBlob = new Blob([
                srcFile.slice(0, moovOffset),
                newMoovBuf,
                srcFile.slice(moovOffset + moovSize)
            ], { type: mimeType });
        } else if (hasMoof && splitPos > 0) {
            const headerBuf = await srcFile.slice(0, splitPos).arrayBuffer();
            const injectedHeader = await injectMp4FreeformTags(headerBuf, metaObj, coverBuf, 0);
            let indexedBlob = null;
            if (window.AmDecrypt && window.AmDecrypt.fmp4Index && typeof window.AmDecrypt.fmp4Index.buildIndexedFmp4Blob === 'function') {
                indexedBlob = await window.AmDecrypt.fmp4Index.buildIndexedFmp4Blob(injectedHeader, srcFile, splitPos, mimeType);
            }
            if (indexedBlob) {
                outBlob = indexedBlob;
            } else {
                const totalDelta = injectedHeader.byteLength - splitPos;
                if (totalDelta === 0) {
                    outBlob = new Blob([injectedHeader, srcFile.slice(splitPos)], { type: mimeType });
                } else {
                    const parts = [injectedHeader];
                    let curOff = splitPos;
                    let loopCnt = 0;
                    while (curOff < fileSize) {
                        if (++loopCnt % 2000 === 0) await new Promise(r => setTimeout(r, 0));
                        const hdrSlice = await srcFile.slice(curOff, Math.min(curOff + 16, fileSize)).arrayBuffer();
                        if (hdrSlice.byteLength < 8) {
                            parts.push(srcFile.slice(curOff));
                            break;
                        }
                        const dvH = new DataView(hdrSlice);
                        let sz = dvH.getUint32(0, false);
                        const tp = String.fromCharCode(dvH.getUint8(4), dvH.getUint8(5), dvH.getUint8(6), dvH.getUint8(7));
                        let hdrLen = 8;
                        if (sz === 1) {
                            sz = dvH.getUint32(8, false) * 4294967296 + dvH.getUint32(12, false);
                            hdrLen = 16;
                        } else if (sz === 0) {
                            sz = fileSize - curOff;
                        }
                        if (sz < hdrLen) {
                            parts.push(srcFile.slice(curOff));
                            break;
                        }
                        if (tp === 'moof') {
                            const moofBuf = await srcFile.slice(curOff, curOff + sz).arrayBuffer();
                            parts.push(await processFmp4Chunk(moofBuf, hdrLen, totalDelta));
                        } else {
                            parts.push(srcFile.slice(curOff, curOff + sz));
                        }
                        curOff += sz;
                    }
                    outBlob = new Blob(parts, { type: mimeType });
                }
            }
        }
    } catch (e) {
        outBlob = srcFile;
    }

    const destWriter = await finalFileHandle.createWritable();
    if (outBlob.stream) {
        await outBlob.stream().pipeTo(destWriter);
    } else {
        const chunkSize = outBlob.size > 100 * 1024 * 1024 ? 8 * 1024 * 1024 : 2 * 1024 * 1024;
        for (let i = 0; i < outBlob.size; i += chunkSize) {
            await destWriter.write(await outBlob.slice(i, i + chunkSize).arrayBuffer());
        }
        await destWriter.close();
    }
}

async function downloadSingleTrackInternal(item, trackData, trackTitle, dlUrl, progressPrefix = '', buttonElement = null, isSingleOrVideoMode = false, preloadedTrack = null) {
    const isVideo = dlUrl.includes('/api/mv_info') || dlUrl.includes('/proxy_seg') || item.type === 'video' || item.type === 'music-video';
    const isCurrentStationReq = (item.type === 'station' || (item.rawUrl && item.rawUrl.includes('/station/'))) && !isVideo;
    const isSingleFileStationReq = isCurrentStationReq && ((item.tracks && item.tracks.length === 1) || item.trackCount === 1);
    if (isSingleFileStationReq && getCompatApiKey()) {
        throw new Error('兼容模式不支持单集电台下载');
    }

    const safeStr = (str) => String(str || '').replace(/[\\/:*?"<>|\r\n]+/g, '_').trim().replace(/[\s._]+$/g, '');
    let artistName = safeStr(item.artist || item.fullArtist || trackData.artist || '未知歌手');
    let rawAlbumName = item.type === 'song' ? (trackData.album || item.album || item.name || item.fullTitle) : (item.name || item.fullTitle || item.album || trackData.album);
    
    if (isCurrentStationReq) {
        artistName = 'Apple Music Station';
        if (isSingleFileStationReq) {
            rawAlbumName = '单集广播';
        } else {
            rawAlbumName = item.name || item.title || '未知电台';
        }
    }
    
    let albumName = safeStr(rawAlbumName || '未知专辑');
    
    let rawTitle = trackTitle || item.fullTitle || item.title || item.name || 'Apple_Music_Track';
    const calcDiscNumber = trackData.diskNumber || trackData.disk_number || trackData.discNumber || 1;
    const calcTrackNumber = trackData.trackNumber || trackData.track_number || 1;
    const calcTotalTracks = trackData.totalTracksInDisc || trackData.trackCount || item.trackCount || (item.tracks ? item.tracks.length : 1);
    
    const yearStr = (item.releaseDate || trackData.releaseDate || '').substring(0, 10);
    const upcStr = trackData.upc || item.upc || '';
    const isrcStr = trackData.isrc || item.isrc || '';
    const isExp = trackData.contentRating === 'explicit';
    const isAlbumExplicit = item.contentRating === 'explicit' || (item.tracks && item.tracks.some(t => t.contentRating === 'explicit'));
    
    const convertFlacEnabled = (document.getElementById('set_convert_flac')?.checked ?? (localStorage.getItem('set_convert_flac') === 'true')) === true;
    let codecStr = '';
    if (trackData.variants && trackData.variants.length > 0) {
        const variant = trackData.variants.find(v => v.m3u8Url === dlUrl) || trackData.variants[0];
        codecStr = (variant.codecs || '').toUpperCase();
        if (codecStr === 'EC-3' || codecStr === 'EC3') codecStr = 'ATMOS';
        else if (codecStr.includes('ALAC')) codecStr = 'ALAC';
        else if (codecStr.includes('AAC') || codecStr.includes('MP4A')) codecStr = 'AAC';
    }
    const isFlacTarget = !isVideo && convertFlacEnabled && codecStr === 'ALAC';
    const isAtmosTrack = !isVideo && (codecStr === 'ATMOS' || codecStr.includes('EC-3') || codecStr.includes('EC3'));
    const displayCodecStr = isFlacTarget ? 'FLAC' : codecStr;
    
    const trackFmt = document.getElementById('set_track_format')?.value || "{disc}-{track}. {title}";
    let customTrackName = trackFmt
        .replace(/{disc}/gi, String(calcDiscNumber))
        .replace(/{track}/gi, String(calcTrackNumber).padStart(2, '0'))
        .replace(/{title}/gi, trackData.title || item.title || rawTitle)
        .replace(/{artist}/gi, artistName)
        .replace(/{album}/gi, albumName)
        .replace(/{year}/gi, yearStr)
        .replace(/{upc}/gi, upcStr)
        .replace(/{isrc}/gi, isrcStr)
        .replace(/{codec}/gi, displayCodecStr)
        .replace(/{trackCount}/gi, String(calcTotalTracks));

    if (isExp) {
        customTrackName = customTrackName.replace(/\{explicit\}/gi, 'E');
    } else {
        customTrackName = customTrackName.replace(/\(\s*\{explicit\}\s*\)/gi, '').replace(/\{explicit\}/gi, '').trim();
    }

    let safeName = safeStr(customTrackName) || 'Apple_Music_Track';
    const ext = isVideo ? '.mp4' : (isFlacTarget ? '.flac' : '.m4a');
    const finalFileName = safeName.endsWith(ext) ? safeName : (safeName + ext);
    const tmpFileName = finalFileName + '.tmp';

    let isWritingMetadata = false;

    if (window.__amRealNetworkBytes === undefined) {
        window.__amRealNetworkBytes = 0;
        window.__amRealNetworkSpeedStr = '0.0 KB/s';
        window.__amActiveTrackDownloads = 0;
        const speedWindowMs = 2000;
        const speedSamples = [{ t: Date.now(), total: 0 }];
        let hadTraffic = false;

        setInterval(() => {
            const now = Date.now();
            const curTotal = window.__amRealNetworkBytes;
            speedSamples.push({ t: now, total: curTotal });

            while (speedSamples.length > 2 && now - speedSamples[1].t >= speedWindowMs) {
                speedSamples.shift();
            }

            let startIdx = 0;
            while (startIdx < speedSamples.length - 2 && speedSamples[startIdx].total === speedSamples[startIdx + 1].total) {
                startIdx++;
            }

            const first = speedSamples[startIdx];
            const diff = Math.max(0, curTotal - first.total);
            const dt = Math.max((now - first.t) / 1000, 0.5);
            const bps = diff / dt;

            window.__amRealNetworkSpeedStr = bps >= 1048576
                ? (bps / 1048576).toFixed(2) + ' MB/s'
                : (bps / 1024).toFixed(1) + ' KB/s';

            if (window.__amActiveTrackDownloads > 0) {
                if (bps > 0) hadTraffic = true;
                if (hadTraffic) {
                    ui.updateToastProgress({ status: 'running', speed: window.__amRealNetworkSpeedStr });
                }
            } else {
                hadTraffic = false;
            }
        }, 250);
    }

    const calcSpeed = () => {
        return window.__amRealNetworkSpeedStr;
    };

    const onProgressUpdate = (text, isFinished = false, pct = undefined, speed = undefined) => {
        const safePct = (pct !== undefined && !isNaN(pct)) ? Number(pct) : 0;
        
        ui.updateToastProgress({
            status: isFinished ? 'finished' : 'running',
            trackName: rawTitle,
            coverUrl: trackData.coverUrl || item.coverUrl,
            percent: safePct,
            speed: speed !== undefined ? speed : window.__amRealNetworkSpeedStr
        });
    };

    const rootDirHandle = await getDirectoryHandle();
    
    const calcTotalDiscs = item.tracks && item.tracks.length > 0 ? Math.max(1, ...item.tracks.map(t => t.disk_number || t.disc_number || t.discNumber || 1)) : 1;
    let targetDirHandle = rootDirHandle;
    
    const folderFmt = document.getElementById('set_folder_format')?.value || "{artist}/{album}";
    let tempFolderFmt = folderFmt
        .replace(/{artist}/gi, artistName)
        .replace(/{album}/gi, albumName)
        .replace(/{year}/gi, yearStr)
        .replace(/{upc}/gi, upcStr)
        .replace(/{isrc}/gi, isrcStr)
        .replace(/{codec}/gi, displayCodecStr)
        .replace(/{trackCount}/gi, String(calcTotalTracks));

    if (isAlbumExplicit) {
        tempFolderFmt = tempFolderFmt.replace(/\{explicit\}/gi, 'E');
    } else {
        tempFolderFmt = tempFolderFmt.replace(/\(\s*\{explicit\}\s*\)/gi, '').replace(/\{explicit\}/gi, '').trim();
    }

    const folderParts = tempFolderFmt
        .split('/')
        .map(safeStr)
        .filter(Boolean);
    if (isAtmosTrack && folderParts.length > 0 && !folderParts[folderParts.length - 1].startsWith('AC3 - ')) {
        folderParts[folderParts.length - 1] = 'AC3 - ' + folderParts[folderParts.length - 1];
    }
        
    for (const part of folderParts) {
        targetDirHandle = await getSubDir(targetDirHandle, part);
    }
    
    if (isVideo) {
        targetDirHandle = await getSubDir(targetDirHandle, 'video');
    } else if (calcTotalDiscs > 1) {
        targetDirHandle = await getSubDir(targetDirHandle, `CD${calcDiscNumber}`);
    }

    try {
        const existingHandle = await targetDirHandle.getFileHandle(finalFileName);
        const existingFile = await existingHandle.getFile();
        if (existingFile && existingFile.size > 0) {
            onProgressUpdate(`已跳过 (本地已存在)`, true);
            return;
        }
    } catch (e) {
    }

    const tmpFileHandle = await targetDirHandle.getFileHandle(finalFileName, { create: true });
    let blobWritePromise = Promise.resolve();

    if (dlUrl.startsWith('/proxy_seg') || /\.(mp4|m4v)(\?|$)/i.test(dlUrl)) {
        const writable = await tmpFileHandle.createWritable();
        const resp = await fetch(dlUrl);
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const total = parseInt(resp.headers.get('content-length') || '0', 10);
        const reader = resp.body.getReader();
        let doneBytes = 0;

        let lastUiUpdate = 0;
        while (true) {
            if (isDownloadCancelled) throw new Error();
            const { done, value } = await reader.read();
            if (done) {
                break;
            }
            await writable.write(value);
            doneBytes += value.byteLength;
            window.__amRealNetworkBytes += value.byteLength;
            
            let pct = total ? Math.round((doneBytes / total) * 100) : 0;
            const now = Date.now();
            if (now - lastUiUpdate >= 300 || doneBytes === total) {
                onProgressUpdate(`写入硬盘: ${pct}%`, false, pct, calcSpeed(doneBytes));
                lastUiUpdate = now;
            }
        }
        await writable.close();
        return;
    }

    if (!window.__am_click_hook_installed) {
        const origAnchorClick = HTMLAnchorElement.prototype.click;
        const origHtmlClick = window.HTMLElement ? window.HTMLElement.prototype.click : null;
        window.__am_blob_tasks = {};
        
        const router = function () {
            if (this.tagName === 'A' && this.href && this.href.startsWith('blob:') && this.download) {
                const taskKey = Object.keys(window.__am_blob_tasks).find(k => this.download.includes(k) || k.includes(this.download));
                if (taskKey) {
                    window.__am_blob_tasks[taskKey](this.href);
                    return;
                }
            }
            if (origAnchorClick && this instanceof HTMLAnchorElement) return origAnchorClick.apply(this, arguments);
            if (origHtmlClick) return origHtmlClick.apply(this, arguments);
        };
        
        HTMLAnchorElement.prototype.click = router;
        if (window.HTMLElement) window.HTMLElement.prototype.click = router;
        window.__am_click_hook_installed = true;
    }
    
    if (!window.__amDiskWriteChain) {
        window.__amDiskWriteChain = Promise.resolve();
    }
    const enqueueDiskWrite = (fn) => {
        const run = window.__amDiskWriteChain.then(fn, fn);
        window.__amDiskWriteChain = run.then(() => {}, () => {});
        return run;
    };

    let metaObj = {}; 
    blobWritePromise = new Promise((resolve) => {
        window.__am_blob_tasks[tmpFileName] = (blobOrUrl, immediateCleanup) => enqueueDiskWrite(async () => {
            let sourceFileHandle = null;
            try {
                isWritingMetadata = true;
                onProgressUpdate('写入元数据与保存硬盘中...', false, 100, '正在写入硬盘');
                let sourceBlob = blobOrUrl;
                if (typeof blobOrUrl === 'string') {
                    const blobResp = await fetch(blobOrUrl);
                    sourceFileHandle = await targetDirHandle.getFileHandle(tmpFileName + '.source', { create: true });
                    const tempWriter = await sourceFileHandle.createWritable();
                    if (blobResp.body && blobResp.body.pipeTo) {
                        await blobResp.body.pipeTo(tempWriter);
                    } else {
                        const reader = blobResp.body.getReader();
                        while (true) {
                            const { done, value } = await reader.read();
                            if (done) break;
                            await tempWriter.write(value);
                        }
                        await tempWriter.close();
                    }
                    sourceBlob = await sourceFileHandle.getFile();
                    URL.revokeObjectURL(blobOrUrl);
                }

                const fileSize = sourceBlob.size;
                let coverBuf = null;
                if (!isVideo && metaObj.coverUrl) {
                    try {
                        const buf = await fetchCoverBuffer(metaObj.coverUrl);
                        if (buf) coverBuf = new Uint8Array(buf);
                    } catch (e) {
                    }
                }

                let finalBlobToWrite = sourceBlob;
                if (!isVideo && !isFlacTarget && fileSize > 0) {
                    try {
                        const headSize = Math.min(fileSize, 8 * 1024 * 1024);
                        const u8 = new Uint8Array(await sourceBlob.slice(0, headSize).arrayBuffer());
                        const dv = new DataView(u8.buffer);
                        let pos = 0;
                        let splitPos = -1;
                        let isFmp4 = false;
                        let moovOffset = -1;
                        let moovSize = 0;
                        let loopCounter = 0;

                        while (pos + 8 <= u8.byteLength) {
                            if (++loopCounter % 5000 === 0) await new Promise(r => setTimeout(r, 0));
                            let size = dv.getUint32(pos, false);
                            const type = String.fromCharCode(u8[pos+4], u8[pos+5], u8[pos+6], u8[pos+7]);
                            if (size === 1) {
                                if (pos + 16 > u8.byteLength) break;
                                size = dv.getUint32(pos + 8, false) * 4294967296 + dv.getUint32(pos + 12, false);
                            } else if (size === 0) {
                                size = fileSize - pos;
                            }
                            
                            if (type === 'moof' || type === 'mdat') {
                                if (type === 'moof') isFmp4 = true;
                                splitPos = pos;
                                break;
                            }
                            if (type === 'moov') {
                                moovOffset = pos;
                                moovSize = size;
                            }
                            pos += size;
                        }

                        if (isFmp4 && splitPos > 0) {
                            const headerBuf = await sourceBlob.slice(0, splitPos).arrayBuffer();
                            const injectedHeader = await injectMp4FreeformTags(headerBuf, metaObj, coverBuf, 0);
                            let indexedBlob = null;
                            if (window.AmDecrypt && window.AmDecrypt.fmp4Index && typeof window.AmDecrypt.fmp4Index.buildIndexedFmp4Blob === 'function') {
                                indexedBlob = await window.AmDecrypt.fmp4Index.buildIndexedFmp4Blob(injectedHeader, sourceBlob, splitPos, sourceBlob.type || 'audio/mp4');
                            }
                            if (indexedBlob) {
                                finalBlobToWrite = indexedBlob;
                            } else {
                                const totalDelta = injectedHeader.byteLength - splitPos;
                                if (totalDelta === 0) {
                                    finalBlobToWrite = new Blob([injectedHeader, sourceBlob.slice(splitPos)], { type: sourceBlob.type || 'audio/mp4' });
                                } else {
                                    const parts = [injectedHeader];
                                    let currentOffset = splitPos;
                                    let fmp4LoopCounter = 0;
                                    while (currentOffset < fileSize) {
                                        if (++fmp4LoopCounter % 2000 === 0) await new Promise(r => setTimeout(r, 0));
                                        const headerSlice = await sourceBlob.slice(currentOffset, currentOffset + 8).arrayBuffer();
                                        if (headerSlice.byteLength < 8) {
                                            parts.push(sourceBlob.slice(currentOffset));
                                            break;
                                        }
                                        const dvHeader = new DataView(headerSlice);
                                        let size = dvHeader.getUint32(0, false);
                                        const type = String.fromCharCode(dvHeader.getUint8(4), dvHeader.getUint8(5), dvHeader.getUint8(6), dvHeader.getUint8(7));
                                        let headerLen = 8;
                                        if (size === 1) {
                                            const extSlice = await sourceBlob.slice(currentOffset + 8, currentOffset + 16).arrayBuffer();
                                            const extDv = new DataView(extSlice);
                                            size = extDv.getUint32(0, false) * 4294967296 + extDv.getUint32(4, false);
                                            headerLen = 16;
                                        } else if (size === 0) {
                                            size = fileSize - currentOffset;
                                        }
                                        if (type === 'moof') {
                                            const moofBuf = await sourceBlob.slice(currentOffset, currentOffset + size).arrayBuffer();
                                            const processedMoofBuf = await processFmp4Chunk(moofBuf, headerLen, totalDelta);
                                            parts.push(processedMoofBuf);
                                        } else {
                                            parts.push(sourceBlob.slice(currentOffset, currentOffset + size));
                                        }
                                        currentOffset += size;
                                    }
                                    finalBlobToWrite = new Blob(parts, { type: sourceBlob.type || 'audio/mp4' });
                                }
                            }
                        } else if (moovOffset !== -1) {
                            const moovBlob = sourceBlob.slice(moovOffset, moovOffset + moovSize);
                            const moovBuf = await moovBlob.arrayBuffer();
                            
                            const newMoovBuf = await injectMp4FreeformTags(moovBuf, metaObj, coverBuf, Infinity);
                            
                            let freeHeader;
                            if (moovSize > 0xFFFFFFFF) {
                                freeHeader = new Uint8Array(16);
                                const hdDv = new DataView(freeHeader.buffer);
                                hdDv.setUint32(0, 1, false);
                                freeHeader.set([0x66, 0x72, 0x65, 0x65], 4);
                                hdDv.setUint32(8, Math.floor(moovSize / 4294967296), false);
                                hdDv.setUint32(12, moovSize >>> 0, false);
                            } else {
                                freeHeader = new Uint8Array(8);
                                new DataView(freeHeader.buffer).setUint32(0, moovSize, false);
                                freeHeader.set([0x66, 0x72, 0x65, 0x65], 4);
                            }
                            
                            const oldMoovBody = sourceBlob.slice(moovOffset + freeHeader.byteLength, moovOffset + moovSize);
                            
                            finalBlobToWrite = new Blob([
                                sourceBlob.slice(0, moovOffset),
                                freeHeader,
                                oldMoovBody,
                                sourceBlob.slice(moovOffset + moovSize),
                                newMoovBuf
                            ], { type: sourceBlob.type || 'audio/mp4' });
                        } else {
                            let currentOffset = 0;
                            const parts = [];
                            while (currentOffset < fileSize) {
                                const chunkSize = 8 * 1024 * 1024;
                                const sliceBuf = await sourceBlob.slice(currentOffset, currentOffset + chunkSize).arrayBuffer();
                                if (currentOffset === 0) {
                                    const injected = await injectMp4FreeformTags(sliceBuf, metaObj, coverBuf, 0);
                                    parts.push(injected);
                                } else {
                                    parts.push(sliceBuf);
                                }
                                currentOffset += chunkSize;
                            }
                            finalBlobToWrite = new Blob(parts, { type: sourceBlob.type || 'audio/mp4' });
                        }
                    } catch (err) {
                    }
                }

                const writable = await tmpFileHandle.createWritable();
                if (finalBlobToWrite.stream) {
                    await finalBlobToWrite.stream().pipeTo(writable);
                } else {
                    const dynamicChunkSize = finalBlobToWrite.size > 100 * 1024 * 1024 ? 8 * 1024 * 1024 : 2 * 1024 * 1024;
                    for (let i = 0; i < finalBlobToWrite.size; i += dynamicChunkSize) {
                        await writable.write(await finalBlobToWrite.slice(i, i + dynamicChunkSize).arrayBuffer());
                    }
                    await writable.close();
                }

                if (typeof immediateCleanup === 'function') immediateCleanup();
                onProgressUpdate('封装完成', false, 100, '已完成');
            } catch (e) {
            } finally {
                delete window.__am_blob_tasks[tmpFileName];
                if (sourceFileHandle) {
                    try { await targetDirHandle.removeEntry(tmpFileName + '.source'); } catch (e) {}
                }
                resolve();
            }
        });
    });

    window.__amActiveTrackDownloads = (window.__amActiveTrackDownloads || 0) + 1;
    try {
        const track = preloadedTrack || await window.AmDecrypt.openTrack(dlUrl);

        const rawNotes = trackData.editorialNotes || item.editorialNotes || trackData.description || item.description || '';
        const cleanComment = String(rawNotes).replace(/\x3c[^\x3e]+\x3e/g, '').split(/\r?\n/).map(s => s.trim()).filter(Boolean).join('\n');

        const apiDurMs = trackData.durationInMillis || trackData.duration || (trackData.attributes && trackData.attributes.durationInMillis) || (item.attributes && item.attributes.durationInMillis) || item.durationInMillis || item.duration || 0;
        const fallbackDurMs = track && track.duration ? Math.round(track.duration * 1000) : 0;
        const durMs = apiDurMs || fallbackDurMs;

        const composerStr = trackData.attribution || item.attribution || trackData.composerName || item.composerName || trackData.composer || item.composer || '';
        const workStr = trackData.workName || item.workName || '';
        
        const lyricsConfig = {
            save_local: document.getElementById('set_save_local')?.checked ?? false,
            save_lyrics: (document.getElementById('set_save_lyrics')?.value || "ttml, lrc").split(',').map(s=>s.trim().toLowerCase()),
            embed_lyrics_switch: document.getElementById('set_embed_lyrics_switch')?.checked ?? true,
            embed_lyrics: (document.getElementById('set_embed_lyrics')?.value || "ttml").trim().toLowerCase()
        };
        
        let rawLrcText = trackData.lyrics || item.lyrics || '';
        let rawTtmlText = trackData.ttml || item.ttml || '';
        
        let normalLrcText = rawLrcText ? rawLrcText.replace(/<\d{2}:\d{2}\.\d{2,3}>/g, '') : '';
        let isRealTtml = rawTtmlText && (rawTtmlText.includes('<p begin=') || rawTtmlText.includes('ttm:role=') || /<\d{2}:\d{2}\.\d{2,3}>/.test(rawTtmlText));
        let validTtmlText = isRealTtml ? rawTtmlText : '';

        let embedLyricsText = '';
        if (lyricsConfig.embed_lyrics_switch !== false) {
            if (lyricsConfig.embed_lyrics === 'ttml') {
                embedLyricsText = validTtmlText || normalLrcText;
            } else {
                embedLyricsText = normalLrcText || validTtmlText;
            }
        }

        if (isSingleFileStationReq) {
            metaObj = buildStationMetaObj(item, trackData, null, null);
            if (!metaObj.durationInMillis && durMs > 0) metaObj.durationInMillis = durMs;
        } else {
            metaObj = {};
            if (document.getElementById('meta_title')?.checked !== false) metaObj.title = trackData.title || trackTitle || safeName;
            if (document.getElementById('meta_artist')?.checked !== false) metaObj.artist = trackData.artist || item.artist || item.fullArtist;
            if (document.getElementById('meta_albumArtist')?.checked !== false) metaObj.albumArtist = trackData.artist || item.artist || item.fullArtist;
            if (document.getElementById('meta_composer')?.checked !== false) {
                metaObj.composer = composerStr;
                metaObj.work = workStr && composerStr ? `${workStr} (${composerStr})` : workStr;
                metaObj.movement = trackData.movementName || item.movementName || '';
            }
            if (document.getElementById('meta_album')?.checked !== false) {
                let metaAlbum = isCurrentStationReq ? (item.name || item.title || '未知电台') : (trackData.album || item.album || item.name || item.fullTitle);
                if (isAtmosTrack && metaAlbum && !metaAlbum.startsWith('AC3 - ')) {
                    metaAlbum = 'AC3 - ' + metaAlbum;
                }
                metaObj.album = metaAlbum;
            }
            if (document.getElementById('meta_track')?.checked !== false) {
                metaObj.trackNumber = trackData.trackNumber || trackData.track_number || 1;
                metaObj.totalTracks = calcTotalTracks;
            }
            if (document.getElementById('meta_disc')?.checked !== false) {
                metaObj.discNumber = calcDiscNumber;
                metaObj.totalDiscs = calcTotalDiscs;
            }
            if (document.getElementById('meta_year')?.checked !== false) {
                metaObj.releaseDate = item.releaseDate || trackData.releaseDate || '';
                metaObj.year = (item.releaseDate || trackData.releaseDate || '').substring(0, 4);
            }
            if (document.getElementById('meta_genre')?.checked !== false) metaObj.genre = trackData.genre || item.genre || '';
            if (document.getElementById('meta_copyright')?.checked !== false) {
                metaObj.copyright = trackData.copyright || item.copyright || '';
            }
            if (document.getElementById('meta_upc')?.checked !== false) metaObj.upc = trackData.upc || item.upc || '';
            if (document.getElementById('meta_isrc')?.checked !== false) metaObj.isrc = trackData.isrc || item.isrc || '';
            if (document.getElementById('meta_label')?.checked !== false) metaObj.recordLabel = trackData.recordLabel || item.recordLabel || '';
            if (document.getElementById('meta_audioLocale')?.checked !== false) metaObj.audioLocale = trackData.audioLocale || item.audioLocale || '';
            if (document.getElementById('meta_codec')?.checked !== false) {
                if (isFlacTarget) metaObj.codec = 'Free Lossless Audio Codec';
                else if (codecStr === 'ALAC') metaObj.codec = 'Apple Lossless Audio Codec';
                else if (codecStr === 'ATMOS' || codecStr.includes('EC-3') || codecStr.includes('EC3') || codecStr.includes('AC-3') || codecStr.includes('AC3')) metaObj.codec = 'AC-3, E-AC-3, E-AC-3 JOC';
                else if (codecStr === 'AAC') metaObj.codec = 'Advanced Audio Coding';
            }
            if (codecStr === 'ATMOS' || codecStr.includes('EC-3') || codecStr.includes('EC3')) {
                metaObj.mixer = 'atmos';
            }
            if (document.getElementById('meta_lyrics')?.checked !== false) {
                metaObj.lyrics = embedLyricsText;
            }
            if (document.getElementById('meta_explicit')?.checked !== false) {
                if (trackData.contentRating === 'explicit') {
                    metaObj.explicit = true;
                    metaObj.parentalWarning = true;
                    metaObj.rtng = 1;
                }
            }
            metaObj.comment = cleanComment;
            metaObj.description = cleanComment;
            metaObj.durationInMillis = durMs;
            if (!isVideo && document.getElementById('meta_cover')?.checked !== false) {
                metaObj.coverUrl = trackData.coverUrl || item.coverUrl;
                metaObj.picture = trackData.coverUrl || item.coverUrl;
                metaObj.cover = trackData.coverUrl || item.coverUrl;
                metaObj.artwork = trackData.coverUrl || item.coverUrl;
            }
        }

        if (track && typeof track === 'object') {
            Object.assign(track, metaObj);
            track.filename = tmpFileName;
            track.fileName = tmpFileName;
            track.name = safeName;
            track.metadata = metaObj;
            track.tags = metaObj;
            track.meta = metaObj;
        }

        const m3u8SegmentsInput = document.getElementById('set_m3u8_segments');
        const m3u8Threads = m3u8SegmentsInput ? parseInt(m3u8SegmentsInput.value, 10) || 6 : 6;

        let lastDecryptUiUpdate = 0;
        let usedDirectWrite = false;
        
        if (isSingleFileStationReq) {
            const { downloadRadio, fetchMaster } = await import('/assets/mv/engine.mjs');
            const { parseMaster } = await import('/assets/mv/hls.mjs');
            
            let mvId = trackData.id || item.id;
            const sf = item.source ? item.source.replace('apple_', '') : getCurrentRegion();
            
            let asset = null;
            let audioTrack = null;
            
            try {
                const fm = await fetchMaster(mvId, sf, new AbortController().signal);
                
                let targetUrl = fm.masterUrl;
                if (fm.masterBody.includes('#EXT-X-STREAM-INF')) {
                    try {
                        const master = parseMaster(fm.masterBody, fm.masterUrl);
                        audioTrack = master.audios[0] || master.videos[0];
                        if (audioTrack && audioTrack.url) {
                            targetUrl = audioTrack.url;
                        }
                    } catch(e) {
                        const lines = fm.masterBody.split(/\r?\n/);
                        let bestBw = -1;
                        for (let i = 0; i < lines.length; i++) {
                            if (lines[i].startsWith('#EXT-X-STREAM-INF:')) {
                                const bwMatch = lines[i].match(/BANDWIDTH=(\d+)/);
                                const bw = bwMatch ? parseInt(bwMatch[1], 10) : 0;
                                const nextLine = lines[i+1]?.trim();
                                if (nextLine && !nextLine.startsWith('#') && bw > bestBw) {
                                    bestBw = bw;
                                    targetUrl = new URL(nextLine, fm.masterUrl).href;
                                }
                            }
                        }
                        audioTrack = { url: targetUrl };
                    }
                } else {
                    audioTrack = { url: targetUrl };
                }
                
                if (!audioTrack) audioTrack = { url: targetUrl };
                asset = { url: fm.masterUrl, keyServerUrl: fm.keyServerUrl || 'https://linear.tv.apple.com/v1/radio/streaming-key-delivery' };
            } catch(e) {
                asset = {
                    url: dlUrl,
                    keyServerUrl: 'https://linear.tv.apple.com/v1/radio/streaming-key-delivery'
                };
                audioTrack = { url: dlUrl };
            }
            
            applyStreamMediaMeta(metaObj, null, audioTrack);
            const resultObj = await downloadRadio({
                asset: asset,
                stationId: mvId,
                videoTrack: null,
                audioTrack: audioTrack,
                threads: m3u8Threads,
                concurrent: m3u8Threads,
                signal: new AbortController().signal,
                onProgress: (value, bytes) => {
                    if (isDownloadCancelled) throw new Error();
                    if (isWritingMetadata) return;
                    const now = Date.now();
                    if (now - lastDecryptUiUpdate >= 300 || value === 1) {
                        let pct = Math.round(value * 100);
                        let progressText = `解密: ${pct}%`;
                        
                        onProgressUpdate(progressText, false, pct, calcSpeed());
                        lastDecryptUiUpdate = now;
                    }
                },
                onDefrag: () => {
                    if (isDownloadCancelled) throw new Error();
                    onProgressUpdate('正在封装电台...', false, 99, '正在封装电台');
                }
            });

            if (resultObj && resultObj.file) {
                if (window.__am_blob_tasks && window.__am_blob_tasks[tmpFileName]) {
                    window.__am_blob_tasks[tmpFileName](resultObj.file, () => {
                        if (typeof resultObj.dispose === 'function') resultObj.dispose();
                    });
                } else {
                    const destWriter = await tmpFileHandle.createWritable();
                    await resultObj.file.stream().pipeTo(destWriter);
                    if (typeof resultObj.dispose === 'function') resultObj.dispose();
                }
            }
        } else {
            const dlResult = await window.AmDecrypt.download(track, tmpFileName, {
                filename: tmpFileName,
                fileName: tmpFileName,
                fileHandle: tmpFileHandle,
                metadata: metaObj,
                tags: metaObj,
                meta: metaObj,
                threads: m3u8Threads,
                connections: m3u8Threads,
                concurrent: m3u8Threads,
                outputFormat: isFlacTarget ? 'flac' : 'm4a',
                prepareFlacHeader: isFlacTarget ? async (streamInfo34) => {
                    let coverBuf = null;
                    if (metaObj.coverUrl) {
                        try {
                            const buf = await fetchCoverBuffer(metaObj.coverUrl);
                            if (buf) coverBuf = new Uint8Array(buf);
                        } catch (e) {}
                    }
                    return buildFlacHeader(streamInfo34, metaObj, coverBuf);
                } : null,
                prepareInit: (!isVideo && !isFlacTarget) ? async (cleanInitBuf) => {
                    let coverBuf = null;
                    const coverKey = getResolvedCoverUrl(metaObj.coverUrl);
                    if (coverKey && !workerCoverKeys.has(coverKey)) {
                        try {
                            const buf = await fetchCoverBuffer(metaObj.coverUrl);
                            if (buf) coverBuf = new Uint8Array(buf);
                        } catch (e) {}
                    }
                    return await injectMp4FreeformTags(cleanInitBuf, metaObj, coverBuf, 0);
                } : null,
                onProgress: (arg1, arg2) => {
                    if (isDownloadCancelled) throw new Error();
                    if (isWritingMetadata) return;
                    
                    let loadedBytes = 0;
                    let totalBytes = 0;
                    let pct = 0;

                    if (typeof arg1 === 'object' && arg1 !== null) {
                        loadedBytes = arg1.loaded || arg1.bytes || arg1.doneBytes || 0;
                        totalBytes = arg1.total || arg1.totalBytes || 0;
                        pct = arg1.percent ? Math.round(arg1.percent * 100) : (totalBytes > 0 ? Math.round((loadedBytes / totalBytes) * 100) : 0);
                    } else if (arg1 <= 1 && arg1 >= 0 && typeof arg2 === 'number' && arg2 > 1) {
                        loadedBytes = arg2;
                        pct = Math.round(arg1 * 100);
                    } else {
                        loadedBytes = arg1 || 0;
                        totalBytes = arg2 || 0;
                        pct = totalBytes > 0 ? Math.round((loadedBytes / totalBytes) * 100) : 0;
                    }

                    const now = Date.now();
                    
                    if (now - lastDecryptUiUpdate >= 300 || (totalBytes > 0 && loadedBytes === totalBytes)) {
                        let progressText = (totalBytes > 0 || pct > 0) ? `解密: ${pct}%` : `已下载: ${(loadedBytes / 1048576).toFixed(1)} MB`;
                        
                        const currentSpeed = calcSpeed() || '0.00 KB/s';
                        onProgressUpdate(progressText, false, pct, currentSpeed);
                        lastDecryptUiUpdate = now;
                    }
                }
            });
        if (dlResult && dlResult.storage === 'direct') {
                usedDirectWrite = true;
                delete window.__am_blob_tasks[tmpFileName];
                onProgressUpdate('封装完成', false, 100);
            }
        }
        
        if (!usedDirectWrite) {
            await blobWritePromise;
        }

        const checkFile = await tmpFileHandle.getFile();
        if (!checkFile || checkFile.size === 0) {
            await targetDirHandle.removeEntry(finalFileName);
            throw new Error(`文件大小校验失败：最终写入体积为 0 字节，底层处理可能已崩溃。`);
        }

        if (lyricsConfig.save_local && !isVideo) {
            let nameWithoutExt = finalFileName.replace(/\.(m4a|mp4|flac)$/i, '');
            const wantLrc = lyricsConfig.save_lyrics.includes('lrc');
            const wantTtml = lyricsConfig.save_lyrics.includes('ttml');

            try {
                if ((wantLrc || (wantTtml && !validTtmlText)) && normalLrcText) {
                    const lrcHandle = await targetDirHandle.getFileHandle(nameWithoutExt + '.lrc', { create: true });
                    const lrcWritable = await lrcHandle.createWritable();
                    await lrcWritable.write(new TextEncoder().encode(normalLrcText));
                    await lrcWritable.close();
                }
                if (wantTtml && validTtmlText) {
                    const ttmlHandle = await targetDirHandle.getFileHandle(nameWithoutExt + '.ttml', { create: true });
                    const ttmlWritable = await ttmlHandle.createWritable();
                    await ttmlWritable.write(new TextEncoder().encode(validTtmlText));
                    await ttmlWritable.close();
                }
            } catch (e) {
            }
        }

    } catch (err) {
        try { await targetDirHandle.removeEntry(finalFileName); } catch (e) {}
        throw err;
    } finally {
        window.__amActiveTrackDownloads = Math.max(0, (window.__amActiveTrackDownloads || 1) - 1);
    }
}

export async function startBrowserDownload(item, trackTitle, trackId, buttonElement) {
    if (!trackId) {
        alert('缺少曲目ID，无法请求流媒体。');
        return;
    }
    if (buttonElement) buttonElement.disabled = true;

    const matchedTrack = Array.isArray(item.tracks) ? item.tracks.find(t => String(t.id) === String(trackId)) : null;
    const isVideoTrack = matchedTrack && (matchedTrack.type === 'video' || matchedTrack.type === 'music-video');
    const isVideoUrl = item.rawUrl && item.rawUrl.includes('music-video');

    if (item.type === 'video' || item.type === 'music-video' || isVideoUrl || isVideoTrack || item.type === 'station') {
        const mvItem = isVideoTrack ? Object.assign({}, matchedTrack, {
            artist: matchedTrack.artist || item.artist,
            coverUrl: matchedTrack.coverUrl || item.coverUrl,
            source: item.source || 'apple_cn',
            _detailLoaded: false,
            _parentItem: item
        }) : item;
        return startAlbumBrowserDownload(mvItem, buttonElement, 'hires');
    }

    let quality = 'hires';
    if (item.type !== 'playlist' && item.type !== 'station') {
        quality = await new Promise(resolve => {
            const trackModalContent = document.querySelector('#track-modal .modal-content');
            const targetContainer = (trackModalContent && trackModalContent.offsetParent) ? trackModalContent : document.body;
            const originalOverflow = targetContainer.style.overflow;
    
            const overlay = document.createElement('div');
            overlay.style.position = targetContainer === document.body ? 'fixed' : 'absolute';
        overlay.style.top = targetContainer === document.body ? '0' : `${targetContainer.scrollTop}px`;
        overlay.style.left = '0';
        overlay.style.width = '100%';
        overlay.style.height = targetContainer === document.body ? '100%' : `${targetContainer.clientHeight}px`;
        overlay.style.backgroundColor = 'rgba(0,0,0,0.85)';
        overlay.style.display = 'flex';
        overlay.style.justifyContent = 'center';
        overlay.style.alignItems = 'center';
        overlay.style.zIndex = '10000';
        overlay.style.borderRadius = targetContainer === document.body ? '0' : '12px';
        
        const box = document.createElement('div');
        box.style.background = 'var(--card-bg)';
        box.style.padding = '25px';
        box.style.borderRadius = '12px';
        box.style.textAlign = 'center';
        box.style.color = 'white';
        box.style.minWidth = '220px';
        box.style.boxShadow = '0 4px 15px rgba(0,0,0,0.5)';
        
        const title = document.createElement('h3');
        title.textContent = '请选择下载音质';
        title.style.marginTop = '0';
        title.style.marginBottom = '20px';
        box.appendChild(title);
        
        const btnContainer = document.createElement('div');
        btnContainer.style.display = 'flex';
        btnContainer.style.flexDirection = 'column';
        btnContainer.style.gap = '10px';
        btnContainer.style.alignItems = 'center';
        
        const traitsArray = item.audioTraits ? (Array.isArray(item.audioTraits) ? item.audioTraits : String(item.audioTraits).split('/').map(s => s.trim())) : [];
        const isHiRes = traitsArray.includes('hi-res-lossless') || item.isHiRes || item.isHires;
        const isLossless = traitsArray.includes('lossless') || isHiRes;
        const isAtmos = traitsArray.includes('atmos') || item.isAtmos;
        const isPlaylist = item.type === 'playlist';

        const qualities = [];
        if (isPlaylist || isHiRes || (!isLossless && !isHiRes && !isAtmos)) {
            qualities.push({ label: 'Hi-Res', val: 'hires' });
        }
        if (isPlaylist || isLossless || (!isLossless && !isHiRes && !isAtmos)) {
            qualities.push({ label: 'Lossless', val: 'lossless' });
        }
        if (isPlaylist || isAtmos || (!isLossless && !isHiRes && !isAtmos)) {
            qualities.push({ label: 'Atmos', val: 'atmos' });
        }
        qualities.push({ label: '取消', val: null });
        
        qualities.forEach(q => {
            const btn = document.createElement('button');
            btn.textContent = q.label;
            btn.className = q.val === null ? 'download-view-back-btn' : 'download-view-item';
            btn.style.width = '160px';
            btn.style.padding = '8px 10px';
            btn.onclick = (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (targetContainer !== document.body) {
                    targetContainer.style.overflow = originalOverflow;
                }
                if (overlay.parentNode) {
                    overlay.parentNode.removeChild(overlay);
                }
                resolve(q.val);
            };
            btnContainer.appendChild(btn);
        });
        
        box.appendChild(btnContainer);
        overlay.appendChild(box);

        if (targetContainer !== document.body) {
                targetContainer.style.overflow = 'hidden';
            }
            targetContainer.appendChild(overlay);
        });

        if (!quality) {
            if (buttonElement) buttonElement.disabled = false;
            return;
        }
    }

    const albumTitle = item.name || item.title || trackTitle;
    await enqueueDownloadTask(trackTitle, buttonElement, async () => {
        isDownloadCancelled = false;
        ui.showStatusToast({ name: albumTitle, completedTracks: 0, totalTracks: 1 });
        try {
            ui.updateToastProgress({ status: 'running', albumName: albumTitle, completedTracks: 0, totalTracks: 1, trackName: trackTitle, percent: 0, speed: '解析中...' });
            const matchedTrack = Array.isArray(item.tracks) ? item.tracks.find(t => String(t.id) === String(trackId)) : null;
            
            const targetMinRate = quality === 'hires' ? 88200 : -1;
            const trackHeavy = await getAlbumDetails({ id: trackId, rawUrl: trackId }, false, targetMinRate, false, quality);
            const heavyTrack = trackHeavy.tracks[0];
            if (matchedTrack) {
                heavyTrack.isrc = heavyTrack.isrc || matchedTrack.isrc || '';
                heavyTrack.upc = heavyTrack.upc || matchedTrack.upc || item.upc || '';
                heavyTrack.copyright = heavyTrack.copyright || matchedTrack.copyright || item.copyright || '';
                heavyTrack.recordLabel = heavyTrack.recordLabel || matchedTrack.recordLabel || item.recordLabel || '';
                heavyTrack.audioLocale = heavyTrack.audioLocale || matchedTrack.audioLocale || item.audioLocale || '';
                heavyTrack.editorialNotes = heavyTrack.editorialNotes || matchedTrack.editorialNotes || item.editorialNotes || '';
                heavyTrack.genre = heavyTrack.genre || matchedTrack.genre || item.genre || '';
                heavyTrack.releaseDate = heavyTrack.releaseDate || matchedTrack.releaseDate || item.releaseDate || '';
            }
            
            const heavyTraits = heavyTrack.audioTraits || [];
            const isTrkHiRes = heavyTraits.includes('hi-res-lossless');
            const isTrkLossless = heavyTraits.includes('lossless') || isTrkHiRes;
            const isTrkAtmos = heavyTraits.includes('atmos');
            
            if (!isTrkLossless && !isTrkHiRes && !isTrkAtmos && item.type !== 'video' && item.type !== 'music-video' && item.type !== 'station') {
                throw new Error('该曲目仅有 AAC 音质，不支持下载。');
            }
            
            const m3u8Url = selectStreamUrl(heavyTrack, quality, item.type !== 'playlist' && item.type !== 'station') || heavyTrack.m3u8Url || '';
            
            if (!m3u8Url || m3u8Url.includes('url=undefined')) {
                throw new Error('该曲目没有可用的流媒体地址，请检查地区权限或Token。');
            }

            await downloadSingleTrackInternal(item, heavyTrack, trackTitle, m3u8Url, '', buttonElement, true);
            ui.updateToastProgress({ status: 'finished', albumName: albumTitle, completedTracks: 1, totalTracks: 1, trackName: trackTitle, percent: 100, speed: '已完成' });
        } catch (error) {
            ui.updateToastProgress({ status: 'error', error: error.message || String(error) });
        }
    });
}

function selectStreamUrl(heavyTrack, quality = 'hires', strictHires = true) {
    const variants = heavyTrack.variants || [];
    if (variants.length > 0) {
        if (quality === 'atmos') {
            const atmosVar = variants.find(v => v.codecs && (v.codecs.toLowerCase() === 'ec-3' || v.codecs.toLowerCase() === 'ec3'));
            if (!atmosVar || !atmosVar.m3u8Url) {
                return null;
            }
            return atmosVar.m3u8Url;
        }
        const alacVariants = variants.filter(v => v.codecs && v.codecs.toLowerCase() === 'alac');
        if (alacVariants.length > 0) {
            if (quality === 'hires') {
                const isSupposedToBeHires = heavyTrack.audioTraits && heavyTrack.audioTraits.includes('hi-res-lossless');
                const hiresVar = alacVariants.find(v => (v.sampleRate && v.sampleRate >= 88200) || (v.label && /(88\.2|96|176\.4|192)kHz/i.test(v.label)));
                if (strictHires && isSupposedToBeHires && !hiresVar) {
                    return null;
                }
                const pickedHires = hiresVar || alacVariants[0];
                if (pickedHires && pickedHires.m3u8Url) return pickedHires.m3u8Url;
            } else if (quality === 'lossless') {
                const stdVars = alacVariants.filter(v => (v.sampleRate && v.sampleRate <= 48000) || (v.label && /(44\.1|48)kHz/i.test(v.label)));
                const pickedLossless = stdVars.length > 0 ? stdVars[0] : alacVariants[alacVariants.length - 1];
                if (pickedLossless && pickedLossless.m3u8Url) return pickedLossless.m3u8Url;
            }
        }
    }
    return heavyTrack.m3u8Url || '';
}

function selectMvTracks(master, targetMvRes, targetMvAudio, recommendedAudio) {
    const videos = Array.isArray(master?.videos) ? master.videos : [];
    const audios = Array.isArray(master?.audios) ? master.audios : [];
    const getHeight = (v) => {
        if (v?.resolution?.height) return Number(v.resolution.height) || 0;
        const m = String(v?.RESOLUTION || '').match(/(\d+)x(\d+)/i);
        return m ? parseInt(m[2], 10) : 0;
    };
    const eligible = videos.filter(v => {
        const h = getHeight(v);
        return h > 0 && h <= targetMvRes;
    });
    const pool = eligible.length > 0 ? eligible : videos;
    let selectedVideo = null;
    if (pool.length > 0) {
        const maxH = Math.max(...pool.map(getHeight));
        const topRes = pool.filter(v => getHeight(v) === maxH);
        const codecOf = (v) => String(v?.CODECS || v?.codecs || '').toLowerCase();
        const suppOf = (v) => String(v?.['SUPPLEMENTAL-CODECS'] || '').toLowerCase();
        const rangeOf = (v) => String(v?.['VIDEO-RANGE'] || '').toLowerCase();
        selectedVideo =
            topRes.find(v => suppOf(v).includes('dvh1') || suppOf(v).includes('dvhe') || codecOf(v).includes('dvh1.08') || codecOf(v).includes('dvhe.08')) ||
            topRes.find(v => codecOf(v).includes('dvh1') || codecOf(v).includes('dvhe')) ||
            topRes.find(v => rangeOf(v) === 'pq' || rangeOf(v) === 'hlg') ||
            topRes[0];
    }

    const matchAudio = (a) => {
        const info = `${a?.['GROUP-ID'] || a?.groupId || ''} ${a?.codec || a?.CODECS || ''} ${a?.NAME || ''}`.toLowerCase();
        if (targetMvAudio === 'atmos') return info.includes('atmos') || info.includes('ec-3') || info.includes('ec3') || info.includes('joc');
        if (targetMvAudio === 'ac3') return (info.includes('ac-3') || info.includes('ac3')) && !info.includes('ec-3') && !info.includes('ec3');
        if (targetMvAudio === 'aac') return info.includes('aac') || info.includes('stereo') || info.includes('mp4a');
        return false;
    };
    const selectedAudio = audios.find(matchAudio) || (selectedVideo ? recommendedAudio(selectedVideo, audios) : audios[0]) || null;
    return { selectedVideo, selectedAudio };
}

export async function startAlbumBrowserDownload(item, buttonElement, quality = 'hires') {
    if (buttonElement) buttonElement.disabled = true;

    const isVideoUrl = item.rawUrl && item.rawUrl.includes('music-video');
        const isMvItem = item.type === 'video' || item.type === 'music-video' || isVideoUrl;
        
        const isStationReq = (item.type === 'station' || (item.rawUrl && item.rawUrl.includes('/station/'))) && !isMvItem;
        if (isStationReq && (!item.tracks || item.tracks.length === 0) && !item.playParams) {
            try {
                Object.assign(item, await getAlbumDetails(item, true));
            } catch (e) {}
        }
        
        const isSingleFileStation = isStationReq && ((item.tracks && item.tracks.length === 1) || item.trackCount === 1);

        if (isSingleFileStation && getCompatApiKey()) {
            if (buttonElement) buttonElement.disabled = false;
            alert('兼容模式不支持单集电台下载');
            return;
        }

        if (isMvItem || isSingleFileStation) {
        await enqueueDownloadTask(item.name || (isSingleFileStation ? '电台下载' : 'MV 下载'), buttonElement, async () => {
            isDownloadCancelled = false;
            ui.showStatusToast({ name: item.name || (isSingleFileStation ? '电台节目' : 'MV 视频'), completedTracks: 0, totalTracks: 1, coverUrl: item.coverUrl });
            
            let finalFileHandle = null;
            let createdTargetFile = false;
            let targetDirHandle = null;
            let finalFileName = '';
            let resultObj = null;
            
            try {
                ui.updateToastProgress({ status: 'running', trackName: isSingleFileStation ? '正在获取电台信息...' : '正在获取视频信息...', percent: 0, speed: '0.00 KB/s' });
                
                const hasBasicMvInfo = Boolean(item._detailLoaded && item.id && !String(item.id).startsWith('direct_'));
                const fullItem = hasBasicMvInfo ? item : await getAlbumDetails(item, true);
                const mvTitle = fullItem.name || fullItem.title || item.name || (isSingleFileStation ? '电台' : 'MV 视频');
                
                ui.updateToastProgress({ status: 'running', albumName: mvTitle, completedTracks: 0, totalTracks: 1, trackName: '正在请求本地文件夹权限...', percent: 0 });
                const rootDirHandle = await getDirectoryHandle();
                
                let artistName = String(fullItem.artist || fullItem.fullArtist || '未知歌手').replace(/[\\/:*?"<>|\r\n]+/g, '_').trim().replace(/[\s._]+$/g, '') || '未知歌手';
                const artistDirHandle = await rootDirHandle.getDirectoryHandle(artistName, { create: true });
                targetDirHandle = await artistDirHandle.getDirectoryHandle(isSingleFileStation ? '单集广播' : 'video', { create: true });
                
                let safeName = String(fullItem.name || fullItem.title || (isSingleFileStation ? '电台' : 'MV')).replace(/[\\/:*?"<>|\r\n]+/g, '_').trim().replace(/[\s.]+$/g, '');
                
                let mvId = fullItem.id;
                if (!mvId || mvId.startsWith('direct_')) {
                    const m = (fullItem.rawUrl || '').match(/\/(\d+)\/?$/);
                    if (m) mvId = m[1];
                }
                
                const initialGuessName = `${safeName}.${isSingleFileStation ? 'm4a' : 'mp4'}`;
                finalFileName = initialGuessName;
                
                try {
                    const existingHandle = await targetDirHandle.getFileHandle(initialGuessName);
                    const existingFile = await existingHandle.getFile();
                    if (existingFile && existingFile.size > 0) {
                        ui.updateToastProgress({ status: 'finished', albumName: mvTitle, completedTracks: 1, totalTracks: 1, trackName: initialGuessName, percent: '已跳过 (本地已存在)', speed: '' });
                        return;
                    }
                } catch (e) {}

               ui.updateToastProgress({ status: 'running', trackName: isSingleFileStation ? '正在解析电台流...' : '正在解析视频流...', percent: 0, speed: '解析中...' });
                
                const targetMvRes = parseInt(document.getElementById('set_mv_res')?.value || '2160', 10);
                const targetMvAudio = document.getElementById('set_mv_audio')?.value || 'atmos';
                const m3u8SegmentsInput = document.getElementById('set_m3u8_segments');
                const m3u8Threads = m3u8SegmentsInput ? parseInt(m3u8SegmentsInput.value, 10) || 6 : 6;
                const sf = fullItem.source ? fullItem.source.replace('apple_', '') : getCurrentRegion();
                
                let mvLastTime = Date.now();
                let mvLastBytes = 0;
                let mvSpeedEma = 0;
                
                const progressCb = (value, bytes) => {
                    if (isDownloadCancelled) throw new Error();
                    const now = Date.now();
                    const dt = (now - mvLastTime) / 1000;
                    if (dt >= 0.5 || value === 1) {
                        const diff = Math.max(0, bytes - mvLastBytes);
                        const instantBps = diff / dt;
                        mvSpeedEma = mvSpeedEma === 0 ? instantBps : mvSpeedEma * 0.6 + instantBps * 0.4;
                        const speedStr = mvSpeedEma >= 1048576 ? (mvSpeedEma / 1048576).toFixed(2) + ' MB/s' : (mvSpeedEma / 1024).toFixed(1) + ' KB/s';
                        mvLastTime = now;
                        mvLastBytes = bytes;
                        ui.updateToastProgress({
                            status: 'running',
                            trackName: finalFileName,
                            speed: speedStr,
                            percent: Math.round(value * 100),
                            size: (bytes / 1048576).toFixed(1) + ' MB',
                            coverUrl: fullItem.coverUrl || item.coverUrl
                        });
                    }
                };
                
                const defragCb = () => {
                    if (isDownloadCancelled) throw new Error();
                    ui.updateToastProgress({
                        status: 'running',
                        trackName: finalFileName,
                        speed: '正在封装',
                        percent: '正在封装'
                    });
                };

                if (isSingleFileStation) {
                    const { downloadRadio, fetchMaster } = await import('/assets/mv/engine.mjs');
                    const { parseMaster, recommendedAudio } = await import('/assets/mv/hls.mjs');
                    
                    let masterUrlStr = '';
                    let masterBodyStr = '';
                    let keyServerUrlStr = '';
            
                    try {
                        const clientMut = localStorage.getItem('set_media_user_token') || '';
                        const fm = await fetchMaster(mvId, sf, new AbortController().signal, clientMut);
                        masterUrlStr = fm.masterUrl;
                        masterBodyStr = fm.masterBody;
                        keyServerUrlStr = fm.keyServerUrl;
                    } catch (e) {
                    }
                    
                    if (!masterBodyStr) {
                        throw new Error("未能获取电台 m3u8 流媒体数据");
                    }
                    
                    let selectedVideo = null;
                    let selectedAudio = null;
                    let overrideMasterUrl = masterUrlStr;
                    
                    if (masterBodyStr.includes('#EXT-X-STREAM-INF')) {
                        try {
                            const master = parseMaster(masterBodyStr, masterUrlStr);
                            const hasVideo = master.videos && master.videos.some(v => {
                                const c = String(v.CODECS || v.codecs || '').toLowerCase();
                                return c.includes('avc') || c.includes('hvc') || c.includes('hev') || c.includes('dvh');
                            });
                            
                            if (hasVideo) {
                                ({ selectedVideo, selectedAudio } = selectMvTracks(master, targetMvRes, targetMvAudio, recommendedAudio));
                            } else {
                                selectedAudio = (master.audios && master.audios[0]) || (master.videos && master.videos[0]);
                            }
                            if (selectedAudio && selectedAudio.url) {
                                overrideMasterUrl = selectedAudio.url;
                            }
                        } catch (e) {
                            selectedAudio = null;
                        }
                        
                        if (!selectedAudio || overrideMasterUrl === masterUrlStr) {
                            const lines = masterBodyStr.split(/\r?\n/);
                            let bestBandwidth = -1;
                            for (let i = 0; i < lines.length; i++) {
                                if (lines[i].startsWith('#EXT-X-STREAM-INF:')) {
                                    const bwMatch = lines[i].match(/BANDWIDTH=(\d+)/);
                                    const bw = bwMatch ? parseInt(bwMatch[1], 10) : 0;
                                    let nextLine = lines[i+1]?.trim();
                                    while (nextLine && nextLine.startsWith('#')) {
                                        i++;
                                        nextLine = lines[i+1]?.trim();
                                    }
                                    if (nextLine && bw > bestBandwidth) {
                                        bestBandwidth = bw;
                                        overrideMasterUrl = new URL(nextLine, masterUrlStr).href;
                                    }
                                }
                            }
                            selectedAudio = { url: overrideMasterUrl };
                        }
                    } else {
                        selectedAudio = { url: masterUrlStr };
                    }
                    
                    if (!selectedVideo && !selectedAudio) {
                        selectedAudio = { url: overrideMasterUrl };
                    }
            
                    finalFileName = `${safeName}.${selectedVideo ? 'mp4' : 'm4a'}`;
                    if (finalFileName !== initialGuessName) {
                        try {
                            const existingHandle = await targetDirHandle.getFileHandle(finalFileName);
                            const existingFile = await existingHandle.getFile();
                            if (existingFile && existingFile.size > 0) {
                                ui.updateToastProgress({ status: 'finished', albumName: mvTitle, completedTracks: 1, totalTracks: 1, trackName: finalFileName, percent: '已跳过 (本地已存在)', speed: '' });
                                return;
                            }
                        } catch (e) {}
                    }
                    finalFileHandle = await targetDirHandle.getFileHandle(finalFileName, { create: true });
                    createdTargetFile = true;

                    const coverKey = getResolvedCoverUrl(fullItem.coverUrl);
                    const coverPromise = (coverKey && !workerCoverKeys.has(coverKey))
                        ? fetchCoverBuffer(fullItem.coverUrl).catch(() => null)
                        : Promise.resolve(null);
            
                    let asset = { 
                        url: overrideMasterUrl,
                        keyServerUrl: keyServerUrlStr || 'https://linear.tv.apple.com/v1/radio/streaming-key-delivery'
                    };
                    
                    mvLastTime = Date.now();
                    mvLastBytes = 0;
                    resultObj = await downloadRadio({
                        asset: asset, 
                        stationId: mvId, 
                        videoTrack: selectedVideo, 
                        audioTrack: selectedAudio, 
                        threads: m3u8Threads,
                        concurrent: m3u8Threads,
                        signal: new AbortController().signal,
                        onProgress: progressCb,
                        onDefrag: defragCb
                    });
                    
                    if (resultObj && resultObj.file) {
                        ui.updateToastProgress({ status: 'running', trackName: finalFileName, speed: '写入元数据', percent: 99 });
                        const rawCover = document.getElementById('meta_cover')?.checked !== false ? await coverPromise : null;
                        const coverBuf = rawCover ? new Uint8Array(rawCover) : null;
                        const stationMeta = buildStationMetaObj(fullItem, fullItem.tracks && fullItem.tracks[0], selectedVideo, selectedAudio);
                        await writeMp4WithMetadata(resultObj.file, finalFileHandle, stationMeta, coverBuf, Boolean(selectedVideo));
                    }
                } else {
                    const { fetchMaster, downloadMV } = await import('/assets/mv/engine.mjs');
                    const { parseMaster, recommendedAudio } = await import('/assets/mv/hls.mjs');

                    const clientMut = localStorage.getItem('set_media_user_token') || '';
                    const fm = await fetchMaster(mvId, sf, new AbortController().signal, clientMut);
                    const master = parseMaster(fm.masterBody, fm.masterUrl);

                    let { selectedVideo, selectedAudio } = selectMvTracks(master, targetMvRes, targetMvAudio, recommendedAudio);
                    const isVideoOut = Boolean(selectedVideo && (selectedVideo.kind === 'video' || selectedVideo.RESOLUTION));

                    finalFileName = `${safeName}.${isVideoOut ? 'mp4' : 'm4a'}`;
                    if (finalFileName !== initialGuessName) {
                        try {
                            const existingHandle = await targetDirHandle.getFileHandle(finalFileName);
                            const existingFile = await existingHandle.getFile();
                            if (existingFile && existingFile.size > 0) {
                                ui.updateToastProgress({ status: 'finished', albumName: mvTitle, completedTracks: 1, totalTracks: 1, trackName: finalFileName, percent: '已跳过 (本地已存在)', speed: '' });
                                return;
                            }
                        } catch (e) {}
                    }
                    finalFileHandle = await targetDirHandle.getFileHandle(finalFileName, { create: true });
                    createdTargetFile = true;

                    const mvCoverUrl = fullItem.coverUrl || item.coverUrl || '';
                    const mvCoverKey = getResolvedCoverUrl(mvCoverUrl);
                    const mvCoverPromise = (document.getElementById('meta_cover')?.checked !== false && mvCoverKey && !workerCoverKeys.has(mvCoverKey))
                        ? fetchCoverBuffer(mvCoverUrl).catch(() => null)
                        : Promise.resolve(null);

                    mvLastTime = Date.now();
                    mvLastBytes = 0;
                    resultObj = await downloadMV(mvId, selectedVideo, selectedAudio, {
                        signal: new AbortController().signal,
                        sf: sf,
                        threads: m3u8Threads,
                        connections: m3u8Threads,
                        concurrent: m3u8Threads,
                        onProgress: progressCb,
                        onDefrag: defragCb
                    });

                    if (resultObj && resultObj.file) {
                        ui.updateToastProgress({ status: 'running', trackName: finalFileName, speed: '写入元数据', percent: 99 });
                        const rawCover = await mvCoverPromise;
                        const coverBuf = rawCover ? new Uint8Array(rawCover) : null;
                        let parentCtx = null;
                        const parentMeta = item._parentItem || null;
                        if (parentMeta && Array.isArray(parentMeta.tracks)) {
                            const pTracks = parentMeta.tracks;
                            const foundIdx = pTracks.findIndex(t => String(t.id) === String(mvId));
                            if (foundIdx !== -1) {
                                const matchedT = pTracks[foundIdx];
                                const dNum = matchedT.disk_number || matchedT.disc_number || matchedT.discNumber || 1;
                                const tDiscs = Math.max(1, ...pTracks.map(t => t.disk_number || t.disc_number || t.discNumber || 1));
                                let tracksOnDisc = 0;
                                let discPos = 0;
                                for (let k = 0; k < pTracks.length; k++) {
                                    const td = pTracks[k].disk_number || pTracks[k].disc_number || pTracks[k].discNumber || 1;
                                    if (td === dNum) {
                                        tracksOnDisc++;
                                        if (k === foundIdx) discPos = tracksOnDisc;
                                    }
                                }
                                parentCtx = {
                                    trackLight: matchedT,
                                    discNum: dNum,
                                    totalDiscs: tDiscs,
                                    trackNum: matchedT.trackNumber || matchedT.track_number || discPos || 1,
                                    tracksOnDisc
                                };
                            }
                        }
                        const mvMeta = buildMvMetaObj(fullItem, fullItem.tracks && fullItem.tracks[0], parentMeta, parentCtx, selectedVideo, selectedAudio);
                        await writeMp4WithMetadata(resultObj.file, finalFileHandle, mvMeta, coverBuf, isVideoOut);
                    }
                }
                
                ui.updateToastProgress({ status: 'finished', albumName: mvTitle, completedTracks: 1, totalTracks: 1, trackName: finalFileName, speed: '封装完成', percent: 100, coverUrl: fullItem.coverUrl || item.coverUrl });
            } catch (error) {
                ui.updateToastProgress({ status: 'error', error: error.message || String(error) });
                if (createdTargetFile && targetDirHandle && finalFileName) {
                    try { await targetDirHandle.removeEntry(finalFileName); } catch(e) {}
                }
            } finally {
                if (resultObj && typeof resultObj.dispose === 'function') {
                    resultObj.dispose();
                }
            }
        });
        return;
    }

    await enqueueDownloadTask(item.name || '未知专辑', buttonElement, async () => {
        isDownloadCancelled = false;
        ui.showStatusToast({ name: item.name || '正在解析...', completedTracks: 0, totalTracks: 0, coverUrl: item.coverUrl });

        try {
            ui.updateToastProgress({ status: 'running', trackName: '正在获取专辑曲目列表...', percent: 0, speed: '解析中...' });
            const fullItem = (Array.isArray(item.tracks) && item.tracks.length > 0 && Array.isArray(item.audioTraits))
                ? item
                : await getAlbumDetails(item, true);

            state.storeItems([fullItem]);

            const albumTitle = fullItem.name || item.name || '未知专辑';
            const tracks = fullItem.tracks || [];
            if (tracks.length === 0) {
                if (fullItem.previewVideoUrl) {
                    ui.updateToastProgress({ status: 'running', albumName: albumTitle, completedTracks: 0, totalTracks: 1, trackName: albumTitle, percent: 0 });
                    const directUrl = `/proxy_seg?url=${encodeURIComponent(fullItem.previewVideoUrl)}`;
                    await downloadSingleTrackInternal(fullItem, {}, albumTitle, directUrl);
                    ui.updateToastProgress({ status: 'finished', albumName: albumTitle, completedTracks: 1, totalTracks: 1, trackName: albumTitle, percent: 100, speed: '已完成' });
                    return;
                }
                throw new Error('未找到可下载的曲目列表');
            }

            const dlMvEnabled = document.getElementById('set_dl_album_mv')?.checked ?? true;
            let filteredTracks = tracks;
            if (!dlMvEnabled) {
                filteredTracks = tracks.filter(t => t.type !== 'video' && t.type !== 'music-video');
                if (filteredTracks.length === 0) throw new Error('取消了 MV 下载，且专辑中没有音频曲目。');
            }
            
            let allVideo = true;
            for (const t of filteredTracks) {
                if (t.type !== 'video' && t.type !== 'music-video') {
                    allVideo = false;
                    break;
                }
            }

            ui.updateToastProgress({ status: 'running', albumName: albumTitle, completedTracks: 0, totalTracks: filteredTracks.length });

            const isSingleOrVideoRelease = fullItem.type === 'single' || fullItem.type === 'epSingle' || fullItem.type === 'song' || fullItem.type === 'video' || fullItem.type === 'music-video' || fullItem.type === 'station';
            const isPlaylist = fullItem.type === 'playlist';
            const isAlbumHires = quality === 'hires' && Array.isArray(fullItem.audioTraits) && fullItem.audioTraits.includes('hi-res-lossless');

            let albumDirHandleForError = null;
            const prefetchedHeavyById = new Map();
            try {
                const rootDirHandle = await getDirectoryHandle();
                const safeStr = (str) => String(str || '').replace(/[\\/:*?"<>|\r\n]+/g, '_').trim().replace(/[\s._]+$/g, '');
                const artistName = safeStr(fullItem.artist || '未知歌手');
                const rawAlbumName = fullItem.type === 'song' ? (fullItem.album || fullItem.name || fullItem.fullTitle) : (fullItem.name || fullItem.fullTitle || fullItem.album);
                const albumName = safeStr(rawAlbumName || '未知专辑');
                
                const isAlbumExplicit = fullItem.contentRating === 'explicit' || (fullItem.tracks && fullItem.tracks.some(t => t.contentRating === 'explicit'));
                const yearStr = (fullItem.releaseDate || '').substring(0, 10);
                const upcStr = fullItem.upc || '';
                const calcTotalTracks = fullItem.trackCount || (fullItem.tracks ? fullItem.tracks.length : 1);
                
                const folderFmt = document.getElementById('set_folder_format')?.value || "{artist}/{album}";
                let codecStr = '';
                const firstAudioTrack = filteredTracks.find(t => t.type !== 'video' && t.type !== 'music-video');
                if (firstAudioTrack && /\{codec\}/i.test(folderFmt)) {
                    const isTrackHires = isPlaylist ? 
                        (quality === 'hires' && (firstAudioTrack.audioTraits || []).includes('hi-res-lossless')) : 
                        (isAlbumHires && (!firstAudioTrack.audioTraits || firstAudioTrack.audioTraits.length === 0 || firstAudioTrack.audioTraits.includes('hi-res-lossless')));
                    const targetMinRate = isTrackHires ? 88200 : -1;
                    const queryTarget = firstAudioTrack.rawUrl || firstAudioTrack.id;
                    const trackHeavyInfo = await getAlbumDetails({ id: firstAudioTrack.id, rawUrl: queryTarget }, false, targetMinRate, false, quality);
                    prefetchedHeavyById.set(String(firstAudioTrack.id), trackHeavyInfo);
                    const heavyTrack = trackHeavyInfo.tracks ? trackHeavyInfo.tracks[0] : trackHeavyInfo;
                    
                    if (heavyTrack && heavyTrack.variants && heavyTrack.variants.length > 0) {
                        const selectedUrl = selectStreamUrl(heavyTrack, quality, !isPlaylist) || heavyTrack.m3u8Url;
                        const variant = heavyTrack.variants.find(v => v.m3u8Url === selectedUrl) || heavyTrack.variants[0];
                        codecStr = (variant.codecs || '').toUpperCase();
                        if (codecStr === 'EC-3' || codecStr === 'EC3') codecStr = 'ATMOS';
                        else if (codecStr.includes('ALAC')) {
                            const convertFlac = (document.getElementById('set_convert_flac')?.checked ?? (localStorage.getItem('set_convert_flac') === 'true')) === true;
                            codecStr = convertFlac ? 'FLAC' : 'ALAC';
                        }
                        else if (codecStr.includes('AAC') || codecStr.includes('MP4A')) codecStr = 'AAC';
                    }
                }
                let tempFolderFmt = folderFmt
                    .replace(/{artist}/gi, artistName)
                    .replace(/{album}/gi, albumName)
                    .replace(/{year}/gi, yearStr)
                    .replace(/{upc}/gi, upcStr)
                    .replace(/{isrc}/gi, firstAudioTrack ? (firstAudioTrack.isrc || '') : '')
                    .replace(/{codec}/gi, codecStr)
                    .replace(/{trackCount}/gi, String(calcTotalTracks));

                if (isAlbumExplicit) {
                    tempFolderFmt = tempFolderFmt.replace(/\{explicit\}/gi, 'E');
                } else {
                    tempFolderFmt = tempFolderFmt.replace(/\(\s*\{explicit\}\s*\)/gi, '').replace(/\{explicit\}/gi, '').trim();
                }

                const folderParts = tempFolderFmt
                    .split('/')
                    .map(safeStr)
                    .filter(Boolean);
                if (quality === 'atmos' && folderParts.length > 0 && !folderParts[folderParts.length - 1].startsWith('AC3 - ')) {
                    folderParts[folderParts.length - 1] = 'AC3 - ' + folderParts[folderParts.length - 1];
                }
                
                let currentDir = rootDirHandle;
                for (const part of folderParts) {
                    currentDir = await getSubDir(currentDir, part);
                }
                albumDirHandleForError = currentDir;
                const dlMetaJsonEnabled = document.getElementById('set_dl_meta_json')?.checked ?? true;
                if (dlMetaJsonEnabled && !isSingleOrVideoRelease && albumDirHandleForError) {
                    try {
                        const metaHandle = await albumDirHandleForError.getFileHandle('metadata.json', { create: true });
                        const metaWritable = await metaHandle.createWritable();
                        await metaWritable.write(new TextEncoder().encode(JSON.stringify(fullItem, null, 2)));
                        await metaWritable.close();
                    } catch (e) {
                    }
                }
            } catch (e) {
                console.error(e);
            }

            const bgAssetTasks = [];
            const dlCoverEnabled = document.getElementById('set_dl_cover')?.checked ?? true;
            if (dlCoverEnabled && fullItem.coverUrl && !isSingleOrVideoRelease) {
                bgAssetTasks.push((async () => {
                    try {
                        const coverBuf = await fetchCoverBuffer(fullItem.coverUrl);
                        if (isDownloadCancelled || !coverBuf || !albumDirHandleForError) return;
                        const coverHandle = await albumDirHandleForError.getFileHandle('cover.jpg', { create: true });
                        const coverWritable = await coverHandle.createWritable();
                        await coverWritable.write(coverBuf);
                        await coverWritable.close();
                    } catch (e) {
                    }
                })());
            } else if (fullItem.coverUrl) {
                fetchCoverBuffer(fullItem.coverUrl);
            }

            const dlPdfEnabled = document.getElementById('set_dl_pdf')?.checked ?? true;
            if (fullItem.type === 'album' && albumDirHandleForError && (dlPdfEnabled || typeof fullItem.hasPdf === 'undefined')) {
                bgAssetTasks.push((async () => {
                    try {
                        if (typeof fullItem.hasPdf === 'undefined') {
                            Object.assign(fullItem, await checkQobuzPdf(fullItem));
                            state.storeItems([fullItem]);
                            const stableId = fullItem.source + '-' + fullItem.id;
                            document.querySelectorAll('div[data-stable-id="' + stableId + '"]').forEach(el => {
                                el.innerHTML = ui.createCoverItemHTML(fullItem);
                            });
                        }
                        if (isDownloadCancelled || !dlPdfEnabled || !fullItem.hasPdf || !fullItem.pdfUrl) return;
                        const pdfAborter = new AbortController();
                        const pdfTimeout = setTimeout(() => {
                            pdfAborter.abort();
                        }, 15000);
                        const dlTarget = fullItem.proxyPdf ? ('/api/proxy_qobuz_pdf?url=' + encodeURIComponent(fullItem.pdfUrl)) : fullItem.pdfUrl;
                        const pdfResp = await fetch(dlTarget, { signal: pdfAborter.signal });
                        clearTimeout(pdfTimeout);
                        if (isDownloadCancelled || !pdfResp.ok) return;
                        const pdfBuf = await pdfResp.arrayBuffer();
                        let pdfFileName = fullItem.pdfUrl.split('/').pop().split('?')[0];
                        if (!pdfFileName.toLowerCase().endsWith('.pdf')) pdfFileName += '.pdf';
                        const pdfHandle = await albumDirHandleForError.getFileHandle(pdfFileName, { create: true });
                        const pdfWritable = await pdfHandle.createWritable();
                        await pdfWritable.write(pdfBuf);
                        await pdfWritable.close();
                    } catch (e) {
                    }
                })());
            }

            let successCount = 0;
            let pendingIndices = Array.from({ length: filteredTracks.length }, (_, i) => i);
            let failedIndices = [];
            let retryCount = 0;
            let preloadIndex = 0;
            const threadInputEl = document.getElementById('downloadThreadCount');
            // 下载线程数，受 app.js 控制
            let userThreads = threadInputEl ? Math.min(15, Math.max(1, parseInt(threadInputEl.value, 10) || 3)) : 3;
            if (allVideo) userThreads = 1;
            const CONCURRENCY_LIMIT = userThreads;
            const PRELOAD_CONCURRENCY = userThreads;

            const discCounts = {};
            const trackDiscIndex = filteredTracks.map(t => {
                const d = t.disk_number || t.disc_number || t.discNumber || 1;
                discCounts[d] = (discCounts[d] || 0) + 1;
                return discCounts[d];
            });
            const totalDiscs = Math.max(1, ...filteredTracks.map(t => t.disk_number || t.disc_number || t.discNumber || 1));

            const preCheckTrackFmt = document.getElementById('set_track_format')?.value || "{disc}-{track}. {title}";
            const preCheckFolderFmt = document.getElementById('set_folder_format')?.value || "{artist}/{album}";
            if (
                albumDirHandleForError &&
                fullItem.type !== 'station' &&
                fullItem.type !== 'song' &&
                !/\{codec\}/i.test(preCheckTrackFmt) &&
                !/\{isrc\}/i.test(preCheckFolderFmt)
            ) {
                const safeStr = (str) => String(str || '').replace(/[\\/:*?"<>|\r\n]+/g, '_').trim().replace(/[\s._]+$/g, '');
                const preArtist = safeStr(fullItem.artist || fullItem.fullArtist || '未知歌手');
                const preAlbum = safeStr(fullItem.name || fullItem.fullTitle || fullItem.album || '未知专辑');
                const convertFlacEnabled = (document.getElementById('set_convert_flac')?.checked ?? (localStorage.getItem('set_convert_flac') === 'true')) === true;
                const needIsrc = /\{isrc\}/i.test(preCheckTrackFmt);
                const discDirMap = new Map();
                const existsFlags = await Promise.all(pendingIndices.map(async (idx) => {
                    const t = filteredTracks[idx];
                    if (!t || t.type === 'video' || t.type === 'music-video') return false;
                    const isrcVal = t.isrc || fullItem.isrc || '';
                    if (needIsrc && !isrcVal) return false;
                    let ext = '.m4a';
                    if (convertFlacEnabled && quality !== 'atmos') {
                        const traits = Array.isArray(t.audioTraits) ? t.audioTraits : [];
                        const isLosslessEligible = traits.includes('lossless') || traits.includes('hi-res-lossless') || (!isPlaylist && isAlbumHires);
                        if (!isLosslessEligible) return false;
                        ext = '.flac';
                    }
                    const dNum = t.diskNumber || t.disk_number || t.discNumber || 1;
                    const tNum = trackDiscIndex[idx];
                    const tTotal = discCounts[dNum] || fullItem.trackCount || filteredTracks.length;
                    const yearVal = (fullItem.releaseDate || t.releaseDate || '').substring(0, 10);
                    const upcVal = t.upc || fullItem.upc || '';
                    const cleanName = t.title || t.name || fullItem.fullTitle || fullItem.name || ('Track_' + String(tNum).padStart(2, '0'));
                    const rawTitleVal = (filteredTracks.length > 1 || totalDiscs > 1) ? (String(tNum).padStart(2, '0') + '. ' + cleanName) : cleanName;
                    let customName = preCheckTrackFmt
                        .replace(/{disc}/gi, String(dNum))
                        .replace(/{track}/gi, String(tNum).padStart(2, '0'))
                        .replace(/{title}/gi, t.title || t.name || fullItem.title || rawTitleVal)
                        .replace(/{artist}/gi, preArtist)
                        .replace(/{album}/gi, preAlbum)
                        .replace(/{year}/gi, yearVal)
                        .replace(/{upc}/gi, upcVal)
                        .replace(/{isrc}/gi, isrcVal)
                        .replace(/{trackCount}/gi, String(tTotal));
                    if (t.contentRating === 'explicit') {
                        customName = customName.replace(/\{explicit\}/gi, 'E');
                    } else {
                        customName = customName.replace(/\(\s*\{explicit\}\s*\)/gi, '').replace(/\{explicit\}/gi, '').trim();
                    }
                    const safeName = safeStr(customName) || 'Apple_Music_Track';
                    const fileName = safeName.endsWith(ext) ? safeName : (safeName + ext);
                    try {
                        let dirHandle = albumDirHandleForError;
                        if (totalDiscs > 1) {
                            if (!discDirMap.has(dNum)) {
                                discDirMap.set(dNum, albumDirHandleForError.getDirectoryHandle(`CD${dNum}`).catch(() => null));
                            }
                            dirHandle = await discDirMap.get(dNum);
                            if (!dirHandle) return false;
                        }
                        const fh = await dirHandle.getFileHandle(fileName);
                        const f = await fh.getFile();
                        return !!(f && f.size > 0);
                    } catch (e) {
                        return false;
                    }
                }));
                const remaining = [];
                for (let k = 0; k < pendingIndices.length; k++) {
                    if (existsFlags[k]) {
                        successCount++;
                    } else {
                        remaining.push(pendingIndices[k]);
                    }
                }
                pendingIndices = remaining;
                if (successCount > 0) {
                    ui.updateToastProgress({
                        status: 'running',
                        albumName: albumTitle,
                        completedTracks: successCount,
                        totalTracks: filteredTracks.length,
                        trackName: `已跳过 ${successCount} 首本地已存在曲目`,
                        percent: Math.round((successCount / filteredTracks.length) * 100)
                    });
                }
            }

            const preloadTasks = new Array(filteredTracks.length);

            const prepareTrackAt = (i) => {
                if (!preloadTasks[i]) {
                    preloadTasks[i] = (async () => {
                        const trackLight = filteredTracks[i];
                        const isVideoTrack = trackLight.type === 'video' || trackLight.type === 'music-video';
                        
                        const discNum = trackLight.disk_number || trackLight.disc_number || trackLight.discNumber || 1;
                        const reorderedTrackNum = trackDiscIndex[i];
                        const queryTarget = trackLight.rawUrl || trackLight.id;
                        
                        if (isVideoTrack) {
                            const trackHeavy = await getAlbumDetails({ id: trackLight.id, rawUrl: queryTarget, type: trackLight.type }, true);
                            const heavyTrack = trackHeavy.tracks ? trackHeavy.tracks[0] : trackHeavy;
                            heavyTrack.disk_number = discNum;
                            heavyTrack.trackNumber = reorderedTrackNum;
                            return { heavyTrack, trackHeavy, isVideoTrack: true, dlUrl: '' };
                        }
                        
                        let isTrackHires = false;
                        if (isPlaylist) {
                            const traitsToCheck = (Array.isArray(trackLight.audioTraits) && trackLight.audioTraits.length > 0) ? trackLight.audioTraits : [];
                            isTrackHires = quality === 'hires' && traitsToCheck.includes('hi-res-lossless');
                        } else {
                            isTrackHires = isAlbumHires && (!Array.isArray(trackLight.audioTraits) || trackLight.audioTraits.length === 0 || trackLight.audioTraits.includes('hi-res-lossless'));
                        }
                        const targetMinRate = isTrackHires ? 88200 : -1;
                        
                        const cachedHeavy = prefetchedHeavyById.get(String(trackLight.id));
                        if (cachedHeavy) prefetchedHeavyById.delete(String(trackLight.id));
                        const trackHeavy = cachedHeavy || await getAlbumDetails({ id: trackLight.id, rawUrl: queryTarget }, false, targetMinRate, false, quality);
                        const heavyTrack = trackHeavy.tracks[0];
                        heavyTrack.disk_number = discNum;
                        heavyTrack.trackNumber = reorderedTrackNum;
                        heavyTrack.track_number = reorderedTrackNum;
                        heavyTrack.totalTracksInDisc = discCounts[discNum];
                        heavyTrack.isrc = heavyTrack.isrc || trackLight.isrc || '';
                        heavyTrack.upc = heavyTrack.upc || trackLight.upc || fullItem.upc || '';
                        heavyTrack.copyright = heavyTrack.copyright || trackLight.copyright || fullItem.copyright || '';
                        heavyTrack.recordLabel = heavyTrack.recordLabel || trackLight.recordLabel || fullItem.recordLabel || '';
                        heavyTrack.audioLocale = heavyTrack.audioLocale || trackLight.audioLocale || fullItem.audioLocale || '';
                        heavyTrack.editorialNotes = heavyTrack.editorialNotes || trackLight.editorialNotes || fullItem.editorialNotes || '';
                        heavyTrack.genre = heavyTrack.genre || trackLight.genre || fullItem.genre || '';
                        heavyTrack.releaseDate = heavyTrack.releaseDate || trackLight.releaseDate || fullItem.releaseDate || '';
                        if (!heavyTrack.coverUrl && fullItem.coverUrl) {
                            heavyTrack.coverUrl = fullItem.coverUrl;
                        }
                        
                        const dlUrl = selectStreamUrl(heavyTrack, quality, !isPlaylist && fullItem.type !== 'station');
                        
                        let preloadedTrack = null;
                        if (dlUrl && !dlUrl.startsWith('/proxy_seg') && !/\.(mp4|m4v)(\?|$)/i.test(dlUrl) && window.AmDecrypt) {
                            preloadedTrack = await window.AmDecrypt.openTrack(dlUrl);
                        }
                        return { heavyTrack, dlUrl, preloadedTrack };
                    })();
                }
                return preloadTasks[i];
            };

            while (retryCount <= 3) {
                if (isDownloadCancelled) break;
                if (retryCount > 0 && failedIndices.length > 0) {
                    ui.updateToastProgress({
                        status: 'running',
                        albumName: albumTitle,
                        trackName: '检测到有曲目下载失败,正在重新下载失败的曲目...',
                        percent: 0,
                        speed: '解析中...'
                    });
                    pendingIndices = [...failedIndices];
                    failedIndices = [];
                }

                const kickPreload = () => {
                    if (isDownloadCancelled) return;
                    const lookahead = Math.min(6, pendingIndices.length);
                    for (let k = 0; k < lookahead; k++) {
                        const nextIdx = pendingIndices[k];
                        if (!preloadTasks[nextIdx]) {
                            prepareTrackAt(nextIdx).catch(() => {});
                        }
                    }
                };

                const downloadWorker = async () => {
                    while (pendingIndices.length > 0) {
                        if (isDownloadCancelled) break;
                        
                        const i = pendingIndices.shift();
                        kickPreload();
                        const trackLight = filteredTracks[i];
                        const reorderedTrackNum = trackDiscIndex[i];

                        const trackNum = String(reorderedTrackNum).padStart(2, '0');
                        const cleanName = trackLight.title || trackLight.name || fullItem.fullTitle || fullItem.name || ('Track_' + trackNum);
                        const trackTitle = (filteredTracks.length > 1 || totalDiscs > 1) ? (trackNum + '. ' + cleanName) : cleanName;

                        ui.updateToastProgress({
                            status: 'running',
                            albumName: albumTitle,
                            completedTracks: successCount,
                            totalTracks: filteredTracks.length,
                            trackName: trackTitle,
                            percent: 0,
                            speed: '解析中...'
                        });

                        try {
                            const { heavyTrack, trackHeavy, dlUrl, preloadedTrack, isVideoTrack } = await prepareTrackAt(i);
                            
                            const isCurrentItemStation = (fullItem.type === 'station' || (fullItem.rawUrl && fullItem.rawUrl.includes('/station/'))) && !isVideoTrack;
                            const pParams = fullItem.playParams || (fullItem.attributes && fullItem.attributes.playParams) || (heavyTrack.playParams || (heavyTrack.attributes && heavyTrack.attributes.playParams));
                            const isSingleFileStation = isCurrentItemStation && ((fullItem.tracks && fullItem.tracks.length === 1) || fullItem.trackCount === 1);

                            if (isSingleFileStation && getCompatApiKey()) {
                                throw new Error('兼容模式不支持单集电台下载');
                            }

                            if (isVideoTrack || isSingleFileStation) {
                                let mvFinalFileName = '';
                                let mvCreatedFile = false;
                                try {
                                    const { parseMaster, recommendedAudio } = await import('/assets/mv/hls.mjs');
                                    const { fetchMaster, downloadMV } = await import('/assets/mv/engine.mjs');
                                    
                                    let mvId = heavyTrack.id;
                                    if (!mvId || mvId.startsWith('direct_')) {
                                        const m = (heavyTrack.rawUrl || '').match(/\/(\d+)\/?$/);
                                        if (m) mvId = m[1];
                                    }
                                    
                                    const sf = fullItem.source ? fullItem.source.replace('apple_', '') : getCurrentRegion();
                                    
                                    let masterUrlStr = '';
                                    let masterBodyStr = '';
                                    
                                    if (isSingleFileStation) {
                                        masterUrlStr = dlUrl || heavyTrack.masterUrl || heavyTrack.m3u8Url || heavyTrack.url || '';
                                        if (masterUrlStr) {
                                            try {
                                                const r = await fetch(masterUrlStr);
                                                if (r.ok) masterBodyStr = await r.text();
                                            } catch (e) {
                                            }
                                        }
                                        if (!masterBodyStr) throw new Error("未能获取电台 m3u8 流媒体数据");
                                    } else {
                                        masterUrlStr = heavyTrack.masterUrl || '';
                                        if (masterUrlStr && masterUrlStr.includes('.m3u8')) {
                                            try {
                                                const r = await fetch(masterUrlStr);
                                                if (r.ok) masterBodyStr = await r.text();
                                            } catch(e) {
                                            }
                                        }
                                        if (!masterBodyStr) {
                                            const fm = await fetchMaster(mvId, sf, new AbortController().signal);
                                            masterUrlStr = fm.masterUrl;
                                            masterBodyStr = fm.masterBody;
                                        }
                                        if (!masterBodyStr) {
                                            throw new Error("获取 master playlist 失败");
                                        }
                                    }

                                    const master = parseMaster(masterBodyStr, masterUrlStr);
                                    const targetMvRes = parseInt(document.getElementById('set_mv_res')?.value || '2160', 10);
                                    const targetMvAudio = document.getElementById('set_mv_audio')?.value || 'atmos';
                                    
                                    let { selectedVideo, selectedAudio } = selectMvTracks(master, targetMvRes, targetMvAudio, recommendedAudio);
                                    if (!selectedVideo && !isSingleFileStation) {
                                        throw new Error("解析视频流失败，未找到视频轨");
                                    }
                                
                                const safeName = String(trackTitle).replace(/[\\/:*?"<>|\r\n]+/g, '_').trim().replace(/[\s.]+$/g, '');
                                const isVideoMux = selectedVideo && (selectedVideo.kind === 'video' || selectedVideo.RESOLUTION);
                                mvFinalFileName = `${safeName}.${isVideoMux ? 'mp4' : 'm4a'}`;

                                let mvExists = false;
                                try {
                                    const existingHandle = await albumDirHandleForError.getFileHandle(mvFinalFileName);
                                    const existingFile = await existingHandle.getFile();
                                    if (existingFile && existingFile.size > 0) mvExists = true;
                                } catch (e) {}

                                if (!mvExists) {
                                    const finalFileHandle = await albumDirHandleForError.getFileHandle(mvFinalFileName, { create: true });
                                    mvCreatedFile = true;
                                    
                                    let mvLastTime = Date.now();
                                    let mvLastBytes = 0;
                                    let mvSpeedEma = 0;
                                    
                                    const m3u8SegmentsInput = document.getElementById('set_m3u8_segments');
                                    const m3u8Threads = m3u8SegmentsInput ? parseInt(m3u8SegmentsInput.value, 10) || 6 : 6;

                                    const mvCoverUrl = (trackHeavy && trackHeavy.coverUrl) || heavyTrack.coverUrl || trackLight.coverUrl || fullItem.coverUrl || '';
                                    const mvCoverKey = getResolvedCoverUrl(mvCoverUrl);
                                    const mvCoverPromise = (document.getElementById('meta_cover')?.checked !== false && mvCoverKey && !workerCoverKeys.has(mvCoverKey))
                                        ? fetchCoverBuffer(mvCoverUrl).catch(() => null)
                                        : Promise.resolve(null);

                                    let resultObj = null;
                                    try {
                                        resultObj = await downloadMV(mvId, selectedVideo, selectedAudio, {
                                            signal: new AbortController().signal,
                                            sf: sf,
                                            threads: m3u8Threads,
                                            connections: m3u8Threads,
                                            concurrent: m3u8Threads,
                                            onProgress: (value, bytes) => {
                                                if (isDownloadCancelled) throw new Error();
                                                const now = Date.now();
                                                const dt = (now - mvLastTime) / 1000;
                                                if (dt >= 0.5 || value === 1) {
                                                    const diff = Math.max(0, bytes - mvLastBytes);
                                                    const instantBps = diff / dt;
                                                    mvSpeedEma = mvSpeedEma === 0 ? instantBps : mvSpeedEma * 0.6 + instantBps * 0.4;
                                                    const speedStr = mvSpeedEma >= 1048576 ? (mvSpeedEma / 1048576).toFixed(2) + ' MB/s' : (mvSpeedEma / 1024).toFixed(1) + ' KB/s';
                                                    mvLastTime = now;
                                                    mvLastBytes = bytes;
                                                    ui.updateToastProgress({
                                                        status: 'running',
                                                        trackName: trackTitle,
                                                        speed: speedStr,
                                                        percent: Math.round(value * 100)
                                                    });
                                                }
                                            },
                                            onDefrag: () => {
                                                if (isDownloadCancelled) throw new Error('用户取消下载');
                                                ui.updateToastProgress({
                                                    status: 'running',
                                                    trackName: trackTitle,
                                                    speed: '正在封装视频...',
                                                    percent: 99
                                                });
                                            }
                                        });
                                        if (resultObj && resultObj.file) {
                                            ui.updateToastProgress({
                                                status: 'running',
                                                trackName: trackTitle,
                                                speed: '写入元数据...',
                                                percent: 99
                                            });
                                            const rawCover = await mvCoverPromise;
                                            const coverBuf = rawCover ? new Uint8Array(rawCover) : null;
                                            const dNum = heavyTrack.disk_number || trackLight.disk_number || trackLight.disc_number || trackLight.discNumber || 1;
                                            const metaToWrite = isSingleFileStation
                                                ? buildStationMetaObj(fullItem, heavyTrack, selectedVideo, selectedAudio)
                                                : buildMvMetaObj(trackHeavy || heavyTrack, heavyTrack, fullItem, {
                                                    trackLight,
                                                    discNum: dNum,
                                                    totalDiscs,
                                                    trackNum: reorderedTrackNum,
                                                    tracksOnDisc: discCounts[dNum] || 0
                                                }, selectedVideo, selectedAudio);
                                            await writeMp4WithMetadata(resultObj.file, finalFileHandle, metaToWrite, coverBuf, Boolean(isVideoMux));
                                        }
                                    } finally {
                                        if (resultObj && typeof resultObj.dispose === 'function') {
                                            resultObj.dispose();
                                        }
                                    }
                                }
                                    ui.updateToastProgress({
                                        status: 'running',
                                        trackName: trackTitle,
                                        speed: '视频封装完成',
                                        percent: 100
                                    });
                                } catch (mvErr) {
                                    if (mvCreatedFile && mvFinalFileName && albumDirHandleForError) {
                                        try { await albumDirHandleForError.removeEntry(mvFinalFileName); } catch (e) {}
                                    }
                                    throw mvErr;
                                }
                            } else {
                                if (!dlUrl) {
                                    failedIndices.push(i);
                                    preloadTasks[i] = null;
                                    continue;
                                }
                                await downloadSingleTrackInternal(fullItem, heavyTrack, trackTitle, dlUrl, '', null, isSingleOrVideoRelease, preloadedTrack);
                            }
                            
                            if (!isDownloadCancelled) {
                                successCount++;
                                ui.updateToastProgress({
                                    status: 'running',
                                    albumName: albumTitle,
                                    completedTracks: successCount,
                                    totalTracks: filteredTracks.length
                                });
                            }
                        } catch (err) {
                            if (isDownloadCancelled) throw err;
                            failedIndices.push(i);
                            preloadTasks[i] = null;
                        }
                    }
                };

                const workers = [];
                const activeLimit = Math.min(CONCURRENCY_LIMIT, pendingIndices.length);
                for (let w = 0; w < activeLimit; w++) {
                    workers.push(downloadWorker());
                }
                await Promise.all(workers);

                if (failedIndices.length === 0) break;
                retryCount++;
            }

            if (failedIndices.length > 0 && albumDirHandleForError) {
                try {
                    const errorHandle = await albumDirHandleForError.getFileHandle('error.txt', { create: true });
                    const errorWritable = await errorHandle.createWritable();
                    let errorContent = "";
                    for (const idx of failedIndices) {
                        const t = filteredTracks[idx];
                        errorContent += (t.rawUrl || t.id) + "\n";
                    }
                    await errorWritable.write(new TextEncoder().encode(errorContent));
                    await errorWritable.close();
                } catch (e) {
                }
            }

            if (isDownloadCancelled) {
                throw new Error('下载已被用户强制取消');
            }

            if (bgAssetTasks.length > 0) {
                await Promise.allSettled(bgAssetTasks);
            }

            ui.updateToastProgress({
                status: 'finished',
                albumName: albumTitle,
                completedTracks: successCount,
                totalTracks: filteredTracks.length,
                trackName: '全部曲目下载完成',
                percent: 100,
                speed: '已完成'
            });
        } catch (error) {
            ui.updateToastProgress({ status: 'error', error: error.message || String(error) });
        }
    });
}