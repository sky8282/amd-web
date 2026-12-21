import init, { process_fmp4_chunk } from './mp4_wasm.js';

const TEXT_ENCODER = new TextEncoder();
const MAX_COVER_CACHE = 8;
const coverAtomCache = new Map();
let wasmInitPromise = null;

function ensureWasm() {
    if (!wasmInitPromise) {
        wasmInitPromise = init().catch((err) => {
            wasmInitPromise = null;
            throw err;
        });
    }
    return wasmInitPromise;
}

function buildAtom(type, dataU8, dataType = 1) {
    const size = 24 + dataU8.byteLength;
    const b = new Uint8Array(size);
    const d = new DataView(b.buffer);
    d.setUint32(0, size, false);
    for (let i = 0; i < 4; i++) b[4 + i] = type.charCodeAt(i);
    d.setUint32(8, 16 + dataU8.byteLength, false);
    b.set([0x64, 0x61, 0x74, 0x61], 12);
    d.setUint32(16, dataType, false);
    d.setUint32(20, 0, false);
    b.set(dataU8, 24);
    return b;
}

function getOrBuildCoverAtom(coverBuf, coverKey) {
    if (coverKey && coverAtomCache.has(coverKey)) {
        const cached = coverAtomCache.get(coverKey);
        coverAtomCache.delete(coverKey);
        coverAtomCache.set(coverKey, cached);
        return cached;
    }
    if (!coverBuf || coverBuf.byteLength === 0) return null;
    const isPng = coverBuf[0] === 0x89 && coverBuf[1] === 0x50;
    const atom = buildAtom('covr', coverBuf, isPng ? 14 : 13);
    if (coverKey) {
        coverAtomCache.set(coverKey, atom);
        if (coverAtomCache.size > MAX_COVER_CACHE) {
            coverAtomCache.delete(coverAtomCache.keys().next().value);
        }
    }
    return atom;
}

self.onmessage = async (e) => {
    const { id, op } = e.data;
    try {
        if (op === 'inject') {
            const { buffer, metaObj, coverBuf, baseOffset, coverKey } = e.data;
            const result = injectMp4FreeformTags(buffer, metaObj, coverBuf, baseOffset, coverKey);
            self.postMessage({ id, data: result }, [result]);
        } else if (op === 'process_fmp4') {
            await ensureWasm();
            const { buffer, headerLen, totalDelta } = e.data;
            const u8 = new Uint8Array(buffer);
            const outU8 = process_fmp4_chunk(u8, headerLen, totalDelta);
            self.postMessage({ id, data: outU8.buffer }, [outU8.buffer]);
        }
    } catch (error) {
        self.postMessage({ id, error: error.message });
    }
};

function buildMp4FreeformAtom(name, value, mean = 'com.apple.iTunes') {
    const meanBytes = TEXT_ENCODER.encode(mean);
    const nameBytes = TEXT_ENCODER.encode(name);
    const valBytes = TEXT_ENCODER.encode(String(value));
    const meanSize = 12 + meanBytes.byteLength;
    const nameSize = 12 + nameBytes.byteLength;
    const dataSize = 16 + valBytes.byteLength;
    const totalSize = 8 + meanSize + nameSize + dataSize;
    const buf = new Uint8Array(totalSize);
    const dv = new DataView(buf.buffer);
    let p = 0;
    dv.setUint32(p, totalSize, false);
    buf.set([0x2d, 0x2d, 0x2d, 0x2d], p + 4);
    p += 8;
    dv.setUint32(p, meanSize, false);
    buf.set([0x6d, 0x65, 0x61, 0x6e], p + 4);
    dv.setUint32(p + 8, 0, false);
    buf.set(meanBytes, p + 12);
    p += meanSize;
    dv.setUint32(p, nameSize, false);
    buf.set([0x6e, 0x61, 0x6d, 0x65], p + 4);
    dv.setUint32(p + 8, 0, false);
    buf.set(nameBytes, p + 12);
    p += nameSize;
    dv.setUint32(p, dataSize, false);
    buf.set([0x64, 0x61, 0x74, 0x61], p + 4);
    dv.setUint32(p + 8, 1, false);
    dv.setUint32(p + 12, 0, false);
    buf.set(valBytes, p + 16);
    return buf;
}

function injectMp4FreeformTags(buffer, metaObj, coverBuf, baseOffset = 0, coverKey = '') {
    const u8 = new Uint8Array(buffer);
    const dv = new DataView(u8.buffer);

    const readBoxes = (start, end) => {
        const list = [];
        let pos = start;
        while (pos + 8 <= end) {
            let sz = dv.getUint32(pos, false);
            const tp = String.fromCharCode(u8[pos + 4], u8[pos + 5], u8[pos + 6], u8[pos + 7]);
            let hdr = 8;
            if (sz === 1) {
                if (pos + 16 > end) break;
                sz = dv.getUint32(pos + 8, false) * 4294967296 + dv.getUint32(pos + 12, false);
                hdr = 16;
            } else if (sz === 0) {
                sz = end - pos;
            }
            if (sz < hdr || pos + sz > end) break;
            list.push({ type: tp, offset: pos, size: sz, payload: pos + hdr, end: pos + sz });
            pos += sz;
        }
        return list;
    };

    const topBoxes = readBoxes(0, u8.byteLength);
    const moov = topBoxes.find(b => b.type === 'moov');
    if (!moov) {
        return buffer;
    }

    const moovBoxes = readBoxes(moov.payload, moov.end);
    const ftypBox = topBoxes.find(b => b.type === 'ftyp');
    if (ftypBox && ftypBox.payload + 8 <= ftypBox.end) {
        let hasAudio = false;
        let hasVideo = false;
        for (const trak of moovBoxes) {
            if (trak.type !== 'trak') continue;
            const mdia = readBoxes(trak.payload, trak.end).find(b => b.type === 'mdia');
            if (!mdia) continue;
            const hdlr = readBoxes(mdia.payload, mdia.end).find(b => b.type === 'hdlr');
            if (!hdlr || hdlr.payload + 12 > hdlr.end) continue;
            const handlerType = String.fromCharCode(
                u8[hdlr.payload + 8],
                u8[hdlr.payload + 9],
                u8[hdlr.payload + 10],
                u8[hdlr.payload + 11]
            );
            if (handlerType === 'soun') hasAudio = true;
            else if (handlerType === 'vide') hasVideo = true;
        }
        if (hasAudio && !hasVideo) {
            const newFtyp = new Uint8Array([
                0, 0, 0, 36,
                0x66, 0x74, 0x79, 0x70,
                0x4d, 0x34, 0x41, 0x20,
                0, 0, 0, 1,
                0x4d, 0x34, 0x41, 0x20,
                0x6d, 0x70, 0x34, 0x32,
                0x69, 0x73, 0x6f, 0x6d,
                0x69, 0x73, 0x6f, 0x35,
                0x69, 0x73, 0x6f, 0x36
            ]);
            const oldFtypLen = ftypBox.end - ftypBox.offset;
            let sameFtyp = oldFtypLen === newFtyp.byteLength;
            if (sameFtyp) {
                for (let i = 0; i < newFtyp.byteLength; i++) {
                    if (u8[ftypBox.offset + i] !== newFtyp[i]) {
                        sameFtyp = false;
                        break;
                    }
                }
            }
            if (!sameFtyp) {
                const ftypDelta = newFtyp.byteLength - oldFtypLen;
                if (ftypDelta === 0) {
                    u8.set(newFtyp, ftypBox.offset);
                } else {
                    const newBuffer = new Uint8Array(u8.byteLength + ftypDelta);
                    newBuffer.set(u8.subarray(0, ftypBox.offset), 0);
                    newBuffer.set(newFtyp, ftypBox.offset);
                    newBuffer.set(u8.subarray(ftypBox.end), ftypBox.offset + newFtyp.byteLength);

                    const newDv = new DataView(newBuffer.buffer);
                    const newReadBoxes = (start, end) => {
                        const list = [];
                        let pos = start;
                        while (pos + 8 <= end) {
                            let sz = newDv.getUint32(pos, false);
                            const tp = String.fromCharCode(newBuffer[pos + 4], newBuffer[pos + 5], newBuffer[pos + 6], newBuffer[pos + 7]);
                            let hdr = 8;
                            if (sz === 1) {
                                if (pos + 16 > end) break;
                                sz = newDv.getUint32(pos + 8, false) * 4294967296 + newDv.getUint32(pos + 12, false);
                                hdr = 16;
                            } else if (sz === 0) {
                                sz = end - pos;
                            }
                            if (sz < hdr || pos + sz > end) break;
                            list.push({ type: tp, offset: pos, size: sz, payload: pos + hdr, end: pos + sz });
                            pos += sz;
                        }
                        return list;
                    };

                    for (const moof of newReadBoxes(0, newBuffer.byteLength).filter(b => b.type === 'moof')) {
                        for (const traf of newReadBoxes(moof.payload, moof.end).filter(b => b.type === 'traf')) {
                            const tfhd = newReadBoxes(traf.payload, traf.end).find(b => b.type === 'tfhd');
                            if (tfhd) {
                                const flags = newDv.getUint32(tfhd.payload, false) & 0xFFFFFF;
                                if (flags & 0x000001) {
                                    const p = tfhd.payload + 8;
                                    const hi = newDv.getUint32(p, false);
                                    const lo = newDv.getUint32(p + 4, false);
                                    const val = hi * 4294967296 + lo + ftypDelta;
                                    newDv.setUint32(p, Math.floor(val / 4294967296), false);
                                    newDv.setUint32(p + 4, val >>> 0, false);
                                }
                            }
                        }
                    }

                    const shiftOffsetsForFtyp = (start, end) => {
                        const containerTypes = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl']);
                        for (const b of newReadBoxes(start, end)) {
                            if (containerTypes.has(b.type)) {
                                shiftOffsetsForFtyp(b.payload, b.end);
                            } else if (b.type === 'stco') {
                                const count = newDv.getUint32(b.payload + 4, false);
                                for (let i = 0; i < count; i++) {
                                    const offPos = b.payload + 8 + i * 4;
                                    if (offPos + 4 <= b.end) {
                                        const oldVal = newDv.getUint32(offPos, false);
                                        if (oldVal > baseOffset + ftypBox.offset) {
                                            newDv.setUint32(offPos, oldVal + ftypDelta, false);
                                        }
                                    }
                                }
                            } else if (b.type === 'co64') {
                                const count = newDv.getUint32(b.payload + 4, false);
                                for (let i = 0; i < count; i++) {
                                    const offPos = b.payload + 8 + i * 8;
                                    if (offPos + 8 <= b.end) {
                                        const hi = newDv.getUint32(offPos, false);
                                        const lo = newDv.getUint32(offPos + 4, false);
                                        const oldVal = hi * 4294967296 + lo;
                                        if (oldVal > baseOffset + ftypBox.offset) {
                                            const newVal = oldVal + ftypDelta;
                                            newDv.setUint32(offPos, Math.floor(newVal / 4294967296), false);
                                            newDv.setUint32(offPos + 4, newVal >>> 0, false);
                                        }
                                    }
                                }
                            }
                        }
                    };
                    shiftOffsetsForFtyp(0, newBuffer.byteLength);

                    return injectMp4FreeformTags(newBuffer.buffer, metaObj, coverBuf, baseOffset, coverKey);
                }
            }
        }
    }

    const writeBoxSize = (b, newSize) => {
        if (b.payload - b.offset === 16) {
            dv.setUint32(b.offset + 8, Math.floor(newSize / 4294967296) >>> 0, false);
            dv.setUint32(b.offset + 12, newSize >>> 0, false);
        } else {
            dv.setUint32(b.offset, newSize >>> 0, false);
        }
    };

    const sampleEntryChildOffset = (entry, isVideo) => {
        if (isVideo) return 78;
        if (entry.payload + 10 <= entry.end) {
            const ver = dv.getUint16(entry.payload + 8, false);
            if (ver === 1) return 44;
            if (ver === 2) return 64;
        }
        return 28;
    };

    const collectEntryFreeRegions = (entry, isVideo) => {
        const start = entry.payload + sampleEntryChildOffset(entry, isVideo);
        if (start >= entry.end) return { regs: [], removed: 0 };
        const children = readBoxes(start, entry.end);
        if (children.length === 0 || children[children.length - 1].end !== entry.end) {
            return { regs: [], removed: 0 };
        }
        const regs = [];
        let removed = 0;
        for (const c of children) {
            if (c.type === 'free') {
                regs.push({ start: c.offset, end: c.end });
                removed += c.end - c.offset;
            }
        }
        return { regs, removed };
    };

    let stsdDelta = 0;
    let stsdMerged = false;
    let removeRegions = [];
    const trakListDefrag = moovBoxes.filter(b => b.type === 'trak');
    for (const trak of trakListDefrag) {
        const mdia = readBoxes(trak.payload, trak.end).find(b => b.type === 'mdia');
        if (!mdia) continue;
        const mdiaChildren = readBoxes(mdia.payload, mdia.end);
        let isAudio = false;
        let isVideo = false;
        const hdlr = mdiaChildren.find(b => b.type === 'hdlr');
        if (hdlr && hdlr.payload + 12 <= hdlr.end) {
            const ht = String.fromCharCode(
                u8[hdlr.payload + 8],
                u8[hdlr.payload + 9],
                u8[hdlr.payload + 10],
                u8[hdlr.payload + 11]
            );
            if (ht === 'soun') isAudio = true;
            else if (ht === 'vide') isVideo = true;
        }
        const minf = mdiaChildren.find(b => b.type === 'minf');
        if (!minf) continue;
        const stbl = readBoxes(minf.payload, minf.end).find(b => b.type === 'stbl');
        if (!stbl) continue;
        const stsd = readBoxes(stbl.payload, stbl.end).find(b => b.type === 'stsd');
        if (stsd && stsd.payload + 8 <= stsd.end) {
            const entryCount = dv.getUint32(stsd.payload + 4, false);
            const entries = readBoxes(stsd.payload + 8, stsd.end);
            let stsdRemoved = 0;
            let mergedThis = false;

            if (entryCount > 1 && entries.length > 1) {
                const firstEntry = entries[0];
                const secondEntry = entries[1];
                const firstRes = (isAudio || isVideo) ? collectEntryFreeRegions(firstEntry, isVideo) : { regs: [], removed: 0 };
                const secondRes = (isAudio || isVideo) ? collectEntryFreeRegions(secondEntry, isVideo) : { regs: [], removed: 0 };
                if (
                    firstEntry.type === secondEntry.type &&
                    (firstEntry.size - firstRes.removed) === (secondEntry.size - secondRes.removed)
                ) {
                    mergedThis = true;
                    stsdMerged = true;
                    dv.setUint32(stsd.payload + 4, 1, false);
                    if (firstRes.removed > 0) {
                        removeRegions.push(...firstRes.regs);
                        writeBoxSize(firstEntry, firstEntry.size - firstRes.removed);
                        stsdRemoved += firstRes.removed;
                    }
                    removeRegions.push({ start: secondEntry.offset, end: stsd.end });
                    stsdRemoved += stsd.end - secondEntry.offset;
                }
            }

            if (!mergedThis && (isAudio || isVideo)) {
                for (const eb of entries) {
                    const res = collectEntryFreeRegions(eb, isVideo);
                    if (res.removed > 0) {
                        removeRegions.push(...res.regs);
                        writeBoxSize(eb, eb.size - res.removed);
                        stsdRemoved += res.removed;
                    }
                }
            }

            if (stsdRemoved > 0) {
                writeBoxSize(stsd, stsd.size - stsdRemoved);
                writeBoxSize(stbl, stbl.size - stsdRemoved);
                writeBoxSize(minf, minf.size - stsdRemoved);
                writeBoxSize(mdia, mdia.size - stsdRemoved);
                writeBoxSize(trak, trak.size - stsdRemoved);
                stsdDelta -= stsdRemoved;
            }
        }
    }

    if (stsdDelta < 0) {
        writeBoxSize(moov, moov.size + stsdDelta);
        const newBuffer = new Uint8Array(u8.byteLength + stsdDelta);
        let destOffset = 0;
        let srcOffset = 0;
        
        removeRegions.sort((a, b) => a.start - b.start);
        
        for (const region of removeRegions) {
            const len = region.start - srcOffset;
            newBuffer.set(u8.subarray(srcOffset, region.start), destOffset);
            destOffset += len;
            srcOffset = region.end;
        }
        newBuffer.set(u8.subarray(srcOffset), destOffset);
        
        const newDv = new DataView(newBuffer.buffer);
        const newReadBoxes = (start, end) => {
            const list = [];
            let pos = start;
            while (pos + 8 <= end) {
                let sz = newDv.getUint32(pos, false);
                const tp = String.fromCharCode(newBuffer[pos + 4], newBuffer[pos + 5], newBuffer[pos + 6], newBuffer[pos + 7]);
                let hdr = 8;
                if (sz === 1) {
                    if (pos + 16 > end) break;
                    sz = newDv.getUint32(pos + 8, false) * 4294967296 + newDv.getUint32(pos + 12, false);
                    hdr = 16;
                } else if (sz === 0) {
                    sz = end - pos;
                }
                if (sz < hdr || pos + sz > end) break;
                list.push({ type: tp, offset: pos, size: sz, payload: pos + hdr, end: pos + sz });
                pos += sz;
            }
            return list;
        };

        const removedSize = Math.abs(stsdDelta);

        for (const moof of newReadBoxes(0, newBuffer.byteLength).filter(b => b.type === 'moof')) {
            const trafList = newReadBoxes(moof.payload, moof.end).filter(b => b.type === 'traf');
            for (const traf of trafList) {
                const tfhd = newReadBoxes(traf.payload, traf.end).find(b => b.type === 'tfhd');
                if (tfhd) {
                    const flags = newDv.getUint32(tfhd.payload, false) & 0xFFFFFF;
                    let p = tfhd.payload + 4;
                    p += 4;
                    if (flags & 0x000001) {
                        const hi = newDv.getUint32(p, false);
                        const lo = newDv.getUint32(p + 4, false);
                        let val = hi * 4294967296 + lo;
                        val -= removedSize;
                        newDv.setUint32(p, Math.floor(val / 4294967296), false);
                        newDv.setUint32(p + 4, val >>> 0, false);
                        p += 8;
                    }
                    if (stsdMerged && (flags & 0x000002)) {
                        newDv.setUint32(p, 1, false);
                    }
                }
            }
        }
        
        const shiftOffsetsForDefrag = (start, end) => {
            const containerTypes = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl']);
            for (const b of newReadBoxes(start, end)) {
                if (containerTypes.has(b.type)) {
                    shiftOffsetsForDefrag(b.payload, b.end);
                } else if (b.type === 'stco') {
                    const count = newDv.getUint32(b.payload + 4, false);
                    for (let i = 0; i < count; i++) {
                        const offPos = b.payload + 8 + i * 4;
                        if (offPos + 4 <= b.end) {
                            const oldVal = newDv.getUint32(offPos, false);
                            if (oldVal > baseOffset + moov.offset) { 
                                newDv.setUint32(offPos, oldVal - removedSize, false);
                            }
                        }
                    }
                } else if (b.type === 'co64') {
                    const count = newDv.getUint32(b.payload + 4, false);
                    for (let i = 0; i < count; i++) {
                        const offPos = b.payload + 8 + i * 8;
                        if (offPos + 8 <= b.end) {
                            const hi = newDv.getUint32(offPos, false);
                            const lo = newDv.getUint32(offPos + 4, false);
                            const oldVal = hi * 4294967296 + lo;
                            if (oldVal > baseOffset + moov.offset) { 
                                const newVal = oldVal - removedSize;
                                newDv.setUint32(offPos, Math.floor(newVal / 4294967296), false);
                                newDv.setUint32(offPos + 4, newVal >>> 0, false);
                            }
                        }
                    }
                }
            }
        };
        shiftOffsetsForDefrag(0, newBuffer.byteLength);

        return injectMp4FreeformTags(newBuffer.buffer, metaObj, coverBuf, baseOffset, coverKey);
    }

    const mvexForMehd = moovBoxes.find(b => b.type === 'mvex');
    if (mvexForMehd && !readBoxes(mvexForMehd.payload, mvexForMehd.end).find(b => b.type === 'mehd')) {
        const mehdBuf = new Uint8Array(20);
        const mehdDv = new DataView(mehdBuf.buffer);
        mehdDv.setUint32(0, 20, false);
        mehdBuf.set([0x6d, 0x65, 0x68, 0x64], 4);
        mehdBuf[8] = 1;
        const mehdDelta = 20;

        dv.setUint32(mvexForMehd.offset, mvexForMehd.size + mehdDelta, false);
        dv.setUint32(moov.offset, moov.size + mehdDelta, false);

        const shiftOffsetsForMehd = (start, end) => {
            const containerTypes = new Set(['trak', 'mdia', 'minf', 'stbl']);
            for (const b of readBoxes(start, end)) {
                if (containerTypes.has(b.type)) {
                    shiftOffsetsForMehd(b.payload, b.end);
                } else if (b.type === 'stco') {
                    const count = dv.getUint32(b.payload + 4, false);
                    for (let i = 0; i < count; i++) {
                        const offPos = b.payload + 8 + i * 4;
                        if (offPos + 4 <= b.end) {
                            const oldVal = dv.getUint32(offPos, false);
                            if (oldVal >= baseOffset + mvexForMehd.payload) {
                                dv.setUint32(offPos, oldVal + mehdDelta, false);
                            }
                        }
                    }
                } else if (b.type === 'co64') {
                    const count = dv.getUint32(b.payload + 4, false);
                    for (let i = 0; i < count; i++) {
                        const offPos = b.payload + 8 + i * 8;
                        if (offPos + 8 <= b.end) {
                            const hi = dv.getUint32(offPos, false);
                            const lo = dv.getUint32(offPos + 4, false);
                            const oldVal = hi * 4294967296 + lo;
                            if (oldVal >= baseOffset + mvexForMehd.payload) {
                                const newVal = oldVal + mehdDelta;
                                dv.setUint32(offPos, Math.floor(newVal / 4294967296), false);
                                dv.setUint32(offPos + 4, newVal >>> 0, false);
                            }
                        }
                    }
                }
            }
        };
        shiftOffsetsForMehd(moov.payload, moov.end);

        const newBuffer = new Uint8Array(u8.byteLength + mehdDelta);
        newBuffer.set(u8.subarray(0, mvexForMehd.payload), 0);
        newBuffer.set(mehdBuf, mvexForMehd.payload);
        newBuffer.set(u8.subarray(mvexForMehd.payload), mvexForMehd.payload + mehdDelta);

        const newDv = new DataView(newBuffer.buffer);
        const newReadBoxes = (start, end) => {
            const list = [];
            let pos = start;
            while (pos + 8 <= end) {
                let sz = newDv.getUint32(pos, false);
                const tp = String.fromCharCode(newBuffer[pos + 4], newBuffer[pos + 5], newBuffer[pos + 6], newBuffer[pos + 7]);
                let hdr = 8;
                if (sz === 1) {
                    if (pos + 16 > end) break;
                    sz = newDv.getUint32(pos + 8, false) * 4294967296 + newDv.getUint32(pos + 12, false);
                    hdr = 16;
                } else if (sz === 0) {
                    sz = end - pos;
                }
                if (sz < hdr || pos + sz > end) break;
                list.push({ type: tp, offset: pos, size: sz, payload: pos + hdr, end: pos + sz });
                pos += sz;
            }
            return list;
        };

        for (const moof of newReadBoxes(0, newBuffer.byteLength).filter(b => b.type === 'moof')) {
            for (const traf of newReadBoxes(moof.payload, moof.end).filter(b => b.type === 'traf')) {
                const tfhd = newReadBoxes(traf.payload, traf.end).find(b => b.type === 'tfhd');
                if (tfhd) {
                    const flags = newDv.getUint32(tfhd.payload, false) & 0xFFFFFF;
                    if (flags & 0x000001) {
                        const p = tfhd.payload + 8;
                        const hi = newDv.getUint32(p, false);
                        const lo = newDv.getUint32(p + 4, false);
                        const val = hi * 4294967296 + lo + mehdDelta;
                        newDv.setUint32(p, Math.floor(val / 4294967296), false);
                        newDv.setUint32(p + 4, val >>> 0, false);
                    }
                }
            }
        }

        return injectMp4FreeformTags(newBuffer.buffer, metaObj, coverBuf, baseOffset, coverKey);
    }

    if (metaObj.durationInMillis) {
        const mvhd = readBoxes(moov.payload, moov.end).find(b => b.type === 'mvhd');
        let globalTs = 1000;
        if (mvhd) {
            const version = u8[mvhd.payload];
            const tsOff = mvhd.payload + (version === 1 ? 20 : 12);
            const durOff = mvhd.payload + (version === 1 ? 24 : 16);
            globalTs = dv.getUint32(tsOff, false) || 1000;
            const dur = Math.floor((metaObj.durationInMillis * globalTs) / 1000);
            if (version === 1) {
                dv.setUint32(durOff, Math.floor(dur / 4294967296), false);
                dv.setUint32(durOff + 4, dur >>> 0, false);
            } else {
                dv.setUint32(durOff, dur >>> 0, false);
            }
        }

        const mvex = readBoxes(moov.payload, moov.end).find(b => b.type === 'mvex');
        if (mvex) {
            const mehd = readBoxes(mvex.payload, mvex.end).find(b => b.type === 'mehd');
            if (mehd) {
                const version = u8[mehd.payload];
                const durOff = mehd.payload + 4;
                const dur = Math.floor((metaObj.durationInMillis * globalTs) / 1000);
                if (version === 1) {
                    dv.setUint32(durOff, Math.floor(dur / 4294967296), false);
                    dv.setUint32(durOff + 4, dur >>> 0, false);
                } else {
                    dv.setUint32(durOff, dur >>> 0, false);
                }
            }
        }

        const trakList = readBoxes(moov.payload, moov.end).filter(b => b.type === 'trak');
        for (const trak of trakList) {
            const tkhd = readBoxes(trak.payload, trak.end).find(b => b.type === 'tkhd');
            if (tkhd) {
                const version = u8[tkhd.payload];
                const durOff = tkhd.payload + (version === 1 ? 28 : 20);
                const dur = Math.floor((metaObj.durationInMillis * globalTs) / 1000);
                if (version === 1) {
                    dv.setUint32(durOff, Math.floor(dur / 4294967296), false);
                    dv.setUint32(durOff + 4, dur >>> 0, false);
                } else {
                    dv.setUint32(durOff, dur >>> 0, false);
                }
            }
            const mdia = readBoxes(trak.payload, trak.end).find(b => b.type === 'mdia');
            if (mdia) {
                const mdhd = readBoxes(mdia.payload, mdia.end).find(b => b.type === 'mdhd');
                if (mdhd) {
                    const version = u8[mdhd.payload];
                    const tsOff = mdhd.payload + (version === 1 ? 20 : 12);
                    const durOff = mdhd.payload + (version === 1 ? 24 : 16);
                    const timescale = dv.getUint32(tsOff, false) || 1000;
                    const dur = Math.floor((metaObj.durationInMillis * timescale) / 1000);
                    if (version === 1) {
                        dv.setUint32(durOff, Math.floor(dur / 4294967296), false);
                        dv.setUint32(durOff + 4, dur >>> 0, false);
                    } else {
                        dv.setUint32(durOff, dur >>> 0, false);
                    }
                }
            }
        }
    }

    const atoms = [];
    const enc = TEXT_ENCODER;

    if (metaObj.title) atoms.push(buildAtom('\xA9nam', enc.encode(metaObj.title)));
    if (metaObj.artist) atoms.push(buildAtom('\xA9ART', enc.encode(metaObj.artist)));
    if (metaObj.albumArtist) atoms.push(buildAtom('aART', enc.encode(metaObj.albumArtist)));
    if (metaObj.composer) {
        atoms.push(buildAtom('\xA9wrt', enc.encode(metaObj.composer)));
    }
    if (metaObj.work) {
        atoms.push(buildAtom('\xA9wrk', enc.encode(metaObj.work)));
    }
    if (metaObj.grouping) {
        atoms.push(buildAtom('\xA9grp', enc.encode(metaObj.grouping)));
    }
    if (metaObj.movement) {
        atoms.push(buildAtom('\xA9mvn', enc.encode(metaObj.movement)));
    }
    if (metaObj.album) atoms.push(buildAtom('\xA9alb', enc.encode(metaObj.album)));
    if (metaObj.genre) atoms.push(buildAtom('\xA9gen', enc.encode(metaObj.genre)));
    if (metaObj.releaseDate || metaObj.year) atoms.push(buildAtom('\xA9day', enc.encode(metaObj.releaseDate || metaObj.year)));
    if (metaObj.copyright) {
        atoms.push(buildAtom('cprt', enc.encode(metaObj.copyright)));
    }
    if (metaObj.comment || metaObj.description) atoms.push(buildAtom('\xA9cmt', enc.encode(metaObj.comment || metaObj.description)));
    if (metaObj.description) {
        const descStr = String(metaObj.description);
        const descChars = Array.from(descStr);
        const shortDesc = descChars.length > 255 ? descChars.slice(0, 255).join('') : descStr;
        atoms.push(buildAtom('desc', enc.encode(shortDesc)));
        atoms.push(buildAtom('ldes', enc.encode(descStr)));
    }
    if (metaObj.lyrics) atoms.push(buildAtom('\xA9lyr', enc.encode(metaObj.lyrics)));
    if (metaObj.recordLabel) atoms.push(buildMp4FreeformAtom('recordLabel', metaObj.recordLabel));
    if (metaObj.audioLocale) atoms.push(buildMp4FreeformAtom('audioLocale', metaObj.audioLocale));
    if (metaObj.codec) atoms.push(buildMp4FreeformAtom('codec', metaObj.codec));
    if (metaObj.mixer) atoms.push(buildMp4FreeformAtom('mixer', metaObj.mixer));

    if (metaObj.trackNumber || metaObj.totalTracks) {
        const tU8 = new Uint8Array(8);
        const td = new DataView(tU8.buffer);
        td.setUint16(2, metaObj.trackNumber || 0, false);
        td.setUint16(4, metaObj.totalTracks || 0, false);
        atoms.push(buildAtom('trkn', tU8, 0));
    }
    if (metaObj.discNumber || metaObj.totalDiscs) {
        const dU8 = new Uint8Array(6);
        const dd = new DataView(dU8.buffer);
        dd.setUint16(2, metaObj.discNumber || 0, false);
        dd.setUint16(4, metaObj.totalDiscs || 0, false);
        atoms.push(buildAtom('disk', dU8, 0));
    }
    const covrAtom = getOrBuildCoverAtom(coverBuf, coverKey);
    if (covrAtom) {
        atoms.push(covrAtom);
    }
    if (metaObj.isrc) atoms.push(buildMp4FreeformAtom('ISRC', metaObj.isrc));
    if (metaObj.upc) atoms.push(buildMp4FreeformAtom('UPC', metaObj.upc));
    if (metaObj.rtng) {
        atoms.push(buildAtom('rtng', new Uint8Array([metaObj.rtng]), 21));
    }
    if (metaObj.explicit) {
        atoms.push(buildMp4FreeformAtom('explicit', 'true'));
        atoms.push(buildMp4FreeformAtom('parentalWarning', 'true'));
        atoms.push(buildMp4FreeformAtom('rtng', '1'));
    }
    if (metaObj.mediaType > 0) {
        atoms.push(buildAtom('stik', new Uint8Array([metaObj.mediaType]), 21));
    }
    if (metaObj.hdVideo > 0) {
        atoms.push(buildAtom('hdvd', new Uint8Array([metaObj.hdVideo]), 21));
    }

    if (atoms.length === 0) {
        return buffer;
    }

    const delta = atoms.reduce((acc, a) => acc + a.byteLength, 0);

    const udta = readBoxes(moov.payload, moov.end).find(b => b.type === 'udta');
    let meta, ilst;
    let insertionOffset = moov.end;
    let prependData = new Uint8Array(0);

    const hdlrHeader = new Uint8Array([
        0, 0, 0, 34,
        0x68, 0x64, 0x6c, 0x72,
        0, 0, 0, 0,
        0, 0, 0, 0,
        0x6d, 0x64, 0x69, 0x72,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0
    ]);
    
    const ilstHeader = new Uint8Array(8);
    new DataView(ilstHeader.buffer).setUint32(0, 8 + delta, false);
    ilstHeader.set([0x69, 0x6c, 0x73, 0x74], 4);

    if (udta) {
        meta = readBoxes(udta.payload, udta.end).find(b => b.type === 'meta');
        if (meta) {
            ilst = readBoxes(meta.payload + 4, meta.end).find(b => b.type === 'ilst');
            if (ilst) {
                insertionOffset = ilst.end;
                const updateDv = new DataView(u8.buffer);
                updateDv.setUint32(udta.offset, udta.size + delta, false);
                updateDv.setUint32(meta.offset, meta.size + delta, false);
                updateDv.setUint32(ilst.offset, ilst.size + delta, false);
            } else {
                insertionOffset = meta.end;
                prependData = ilstHeader;
                const updateDv = new DataView(u8.buffer);
                updateDv.setUint32(udta.offset, udta.size + 8 + delta, false);
                updateDv.setUint32(meta.offset, meta.size + 8 + delta, false);
            }
        } else {
            insertionOffset = udta.end;
            const metaHeader = new Uint8Array(12);
            new DataView(metaHeader.buffer).setUint32(0, 12 + 34 + 8 + delta, false);
            metaHeader.set([0x6d, 0x65, 0x74, 0x61, 0, 0, 0, 0], 4);

            prependData = new Uint8Array(12 + 34 + 8);
            prependData.set(metaHeader, 0);
            prependData.set(hdlrHeader, 12);
            prependData.set(ilstHeader, 12 + 34);

            const updateDv = new DataView(u8.buffer);
            updateDv.setUint32(udta.offset, udta.size + prependData.byteLength + delta, false);
        }
    } else {
        insertionOffset = moov.end;
        const metaHeader = new Uint8Array(12);
        new DataView(metaHeader.buffer).setUint32(0, 12 + 34 + 8 + delta, false);
        metaHeader.set([0x6d, 0x65, 0x74, 0x61, 0, 0, 0, 0], 4);

        const udtaHeader = new Uint8Array(8);
        new DataView(udtaHeader.buffer).setUint32(0, 8 + 12 + 34 + 8 + delta, false);
        udtaHeader.set([0x75, 0x64, 0x74, 0x61], 4);

        prependData = new Uint8Array(8 + 12 + 34 + 8);
        prependData.set(udtaHeader, 0);
        prependData.set(metaHeader, 8);
        prependData.set(hdlrHeader, 8 + 12);
        prependData.set(ilstHeader, 8 + 12 + 34);
    }

    const realDelta = delta + prependData.byteLength;
    const absoluteInsertionOffset = baseOffset + insertionOffset;

    const containerTypes = new Set(['trak', 'mdia', 'minf', 'stbl']);
    const shiftOffsets = (start, end) => {
        for (const b of readBoxes(start, end)) {
            if (containerTypes.has(b.type)) {
                shiftOffsets(b.payload, b.end);
            } else if (b.type === 'stco') {
                const count = dv.getUint32(b.payload + 4, false);
                for (let i = 0; i < count; i++) {
                    const offPos = b.payload + 8 + i * 4;
                    if (offPos + 4 <= b.end) {
                        const oldVal = dv.getUint32(offPos, false);
                        if (oldVal >= absoluteInsertionOffset) dv.setUint32(offPos, oldVal + realDelta, false);
                    }
                }
            } else if (b.type === 'co64') {
                const count = dv.getUint32(b.payload + 4, false);
                for (let i = 0; i < count; i++) {
                    const offPos = b.payload + 8 + i * 8;
                    if (offPos + 8 <= b.end) {
                        const hi = dv.getUint32(offPos, false);
                        const lo = dv.getUint32(offPos + 4, false);
                        const oldVal = hi * 4294967296 + lo;
                        if (oldVal >= absoluteInsertionOffset) {
                            const newVal = oldVal + realDelta;
                            dv.setUint32(offPos, Math.floor(newVal / 4294967296), false);
                            dv.setUint32(offPos + 4, newVal >>> 0, false);
                        }
                    }
                }
            }
        }
    };

    shiftOffsets(moov.payload, moov.end);

    dv.setUint32(moov.offset, moov.size + realDelta, false);

    const out = new Uint8Array(u8.byteLength + realDelta);
    out.set(u8.subarray(0, insertionOffset), 0);
    
    let cursor = insertionOffset;
    if (prependData.byteLength > 0) {
        out.set(prependData, cursor);
        cursor += prependData.byteLength;
    }
    
    for (const a of atoms) {
        out.set(a, cursor);
        cursor += a.byteLength;
    }
    
    out.set(u8.subarray(insertionOffset), cursor);

    if (moov.end + realDelta >= out.byteLength) {
        return out.buffer;
    }

    const outDv = new DataView(out.buffer);
    const parseBoxes = (start, end) => {
        const list = [];
        let pos = start;
        while (pos + 8 <= end) {
            let sz = outDv.getUint32(pos, false);
            const tp = String.fromCharCode(out[pos + 4], out[pos + 5], out[pos + 6], out[pos + 7]);
            let hdr = 8;
            if (sz === 1) {
                if (pos + 16 > end) break;
                sz = outDv.getUint32(pos + 8, false) * 4294967296 + outDv.getUint32(pos + 12, false);
                hdr = 16;
            } else if (sz === 0) {
                sz = end - pos;
            }
            if (sz < hdr || pos + sz > end) break;
            list.push({ type: tp, offset: pos, size: sz, payload: pos + hdr, end: pos + sz });
            pos += sz;
        }
        return list;
    };

    for (const moof of parseBoxes(0, out.byteLength).filter(b => b.type === 'moof')) {
        for (const traf of parseBoxes(moof.payload, moof.end).filter(b => b.type === 'traf')) {
            const tfhd = parseBoxes(traf.payload, traf.end).find(b => b.type === 'tfhd');
                if (tfhd) {
                    const flags = outDv.getUint32(tfhd.payload, false) & 0xFFFFFF;
                    if (flags & 0x000001) {
                        let p = tfhd.payload + 8;
                        const hi = outDv.getUint32(p, false);
                        const lo = outDv.getUint32(p + 4, false);
                        let val = hi * 4294967296 + lo;
                        val += realDelta;
                        outDv.setUint32(p, Math.floor(val / 4294967296), false);
                        outDv.setUint32(p + 4, val >>> 0, false);
                    }
                }
        }
    }

    return out.buffer;
}