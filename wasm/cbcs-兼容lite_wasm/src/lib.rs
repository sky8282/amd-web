mod lite;

use alac::{Decoder, StreamInfo};
use std::alloc::{alloc, dealloc, Layout};
use std::cell::RefCell;
use std::slice;

// ==================== 编译期生成 AES-128 S-Box 与 32-bit T-Table ====================

const fn gf_mul(mut a: u8, mut b: u8) -> u8 {
    let mut p = 0u8;
    let mut i = 0;
    while i < 8 {
        if (b & 1) != 0 {
            p ^= a;
        }
        let hi = a & 0x80;
        a <<= 1;
        if hi != 0 {
            a ^= 0x1b;
        }
        b >>= 1;
        i += 1;
    }
    p
}

const fn make_sboxes() -> ([u8; 256], [u8; 256]) {
    let mut exp = [0u8; 512];
    let mut log = [0u8; 256];
    let mut x = 1u8;
    let mut i = 0usize;
    while i < 255 {
        exp[i] = x;
        exp[i + 255] = x;
        log[x as usize] = i as u8;
        x = gf_mul(x, 3);
        i += 1;
    }

    let mut sbox = [0u8; 256];
    let mut inv_sbox = [0u8; 256];
    let mut j = 0usize;
    while j < 256 {
        let inv = if j == 0 { 0 } else { exp[255 - log[j] as usize] };
        let s = inv
            ^ inv.rotate_left(1)
            ^ inv.rotate_left(2)
            ^ inv.rotate_left(3)
            ^ inv.rotate_left(4)
            ^ 0x63;
        sbox[j] = s;
        inv_sbox[s as usize] = j as u8;
        j += 1;
    }
    (sbox, inv_sbox)
}

const SBOX_PAIR: ([u8; 256], [u8; 256]) = make_sboxes();
const SBOX: [u8; 256] = SBOX_PAIR.0;
const INV_SBOX: [u8; 256] = SBOX_PAIR.1;

const fn make_td() -> ([u32; 256], [u32; 256], [u32; 256], [u32; 256]) {
    let mut td0 = [0u32; 256];
    let mut td1 = [0u32; 256];
    let mut td2 = [0u32; 256];
    let mut td3 = [0u32; 256];
    let mut i = 0usize;
    while i < 256 {
        let y = INV_SBOX[i];
        let m9 = gf_mul(y, 9) as u32;
        let m11 = gf_mul(y, 11) as u32;
        let m13 = gf_mul(y, 13) as u32;
        let m14 = gf_mul(y, 14) as u32;
        td0[i] = (m14 << 24) | (m9 << 16) | (m13 << 8) | m11;
        td1[i] = (m11 << 24) | (m14 << 16) | (m9 << 8) | m13;
        td2[i] = (m13 << 24) | (m11 << 16) | (m14 << 8) | m9;
        td3[i] = (m9 << 24) | (m13 << 16) | (m11 << 8) | m14;
        i += 1;
    }
    (td0, td1, td2, td3)
}

const TD_TABLES: ([u32; 256], [u32; 256], [u32; 256], [u32; 256]) = make_td();
const TD0: [u32; 256] = TD_TABLES.0;
const TD1: [u32; 256] = TD_TABLES.1;
const TD2: [u32; 256] = TD_TABLES.2;
const TD3: [u32; 256] = TD_TABLES.3;

thread_local! {
    static KEY_CACHE: RefCell<([u8; 16], [u32; 44], bool)> =
        const { RefCell::new(([0u8; 16], [0u32; 44], false)) };
}

fn expand_decrypt_key(key: &[u8; 16]) -> [u32; 44] {
    const RCON: [u8; 10] = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36];
    let mut rk = [0u8; 176];
    rk[..16].copy_from_slice(key);

    let mut r = 0usize;
    let mut i = 16usize;
    while i < 176 {
        let mut t0 = rk[i - 4];
        let mut t1 = rk[i - 3];
        let mut t2 = rk[i - 2];
        let mut t3 = rk[i - 1];
        if (i & 15) == 0 {
            let tmp = t0;
            t0 = SBOX[t1 as usize] ^ RCON[r];
            r += 1;
            t1 = SBOX[t2 as usize];
            t2 = SBOX[t3 as usize];
            t3 = SBOX[tmp as usize];
        }
        rk[i] = rk[i - 16] ^ t0;
        rk[i + 1] = rk[i - 15] ^ t1;
        rk[i + 2] = rk[i - 14] ^ t2;
        rk[i + 3] = rk[i - 13] ^ t3;
        i += 4;
    }

    let mut dk = [0u32; 44];
    for j in 0..4 {
        let o10 = 160 + j * 4;
        dk[j] = u32::from_be_bytes([rk[o10], rk[o10 + 1], rk[o10 + 2], rk[o10 + 3]]);
        let o0 = j * 4;
        dk[40 + j] = u32::from_be_bytes([rk[o0], rk[o0 + 1], rk[o0 + 2], rk[o0 + 3]]);
    }
    for round in 1..10 {
        let src_base = (10 - round) * 16;
        let dst_base = round * 4;
        for j in 0..4 {
            let o = src_base + j * 4;
            dk[dst_base + j] = TD0[SBOX[rk[o] as usize] as usize]
                ^ TD1[SBOX[rk[o + 1] as usize] as usize]
                ^ TD2[SBOX[rk[o + 2] as usize] as usize]
                ^ TD3[SBOX[rk[o + 3] as usize] as usize];
        }
    }
    dk
}

fn get_cached_dk(key: &[u8; 16]) -> [u32; 44] {
    KEY_CACHE.with(|cell| {
        let mut guard = cell.borrow_mut();
        if guard.2 && guard.0 == *key {
            return guard.1;
        }
        let dk = expand_decrypt_key(key);
        guard.0 = *key;
        guard.1 = dk;
        guard.2 = true;
        dk
    })
}

#[inline(always)]
fn decrypt_block_cbc(blk: &mut [u8], dk: &[u32; 44], iv: &mut [u32; 4]) {
    let c0 = u32::from_be_bytes([blk[0], blk[1], blk[2], blk[3]]);
    let c1 = u32::from_be_bytes([blk[4], blk[5], blk[6], blk[7]]);
    let c2 = u32::from_be_bytes([blk[8], blk[9], blk[10], blk[11]]);
    let c3 = u32::from_be_bytes([blk[12], blk[13], blk[14], blk[15]]);

    let mut s0 = c0 ^ dk[0];
    let mut s1 = c1 ^ dk[1];
    let mut s2 = c2 ^ dk[2];
    let mut s3 = c3 ^ dk[3];

    let mut k = 4usize;
    while k < 40 {
        let t0 = TD0[(s0 >> 24) as usize]
            ^ TD1[((s3 >> 16) & 0xff) as usize]
            ^ TD2[((s2 >> 8) & 0xff) as usize]
            ^ TD3[(s1 & 0xff) as usize]
            ^ dk[k];
        let t1 = TD0[(s1 >> 24) as usize]
            ^ TD1[((s0 >> 16) & 0xff) as usize]
            ^ TD2[((s3 >> 8) & 0xff) as usize]
            ^ TD3[(s2 & 0xff) as usize]
            ^ dk[k + 1];
        let t2 = TD0[(s2 >> 24) as usize]
            ^ TD1[((s1 >> 16) & 0xff) as usize]
            ^ TD2[((s0 >> 8) & 0xff) as usize]
            ^ TD3[(s3 & 0xff) as usize]
            ^ dk[k + 2];
        let t3 = TD0[(s3 >> 24) as usize]
            ^ TD1[((s2 >> 16) & 0xff) as usize]
            ^ TD2[((s1 >> 8) & 0xff) as usize]
            ^ TD3[(s0 & 0xff) as usize]
            ^ dk[k + 3];
        s0 = t0;
        s1 = t1;
        s2 = t2;
        s3 = t3;
        k += 4;
    }

    let p0 = (((INV_SBOX[(s0 >> 24) as usize] as u32) << 24)
        | ((INV_SBOX[((s3 >> 16) & 0xff) as usize] as u32) << 16)
        | ((INV_SBOX[((s2 >> 8) & 0xff) as usize] as u32) << 8)
        | (INV_SBOX[(s1 & 0xff) as usize] as u32))
        ^ dk[40]
        ^ iv[0];
    let p1 = (((INV_SBOX[(s1 >> 24) as usize] as u32) << 24)
        | ((INV_SBOX[((s0 >> 16) & 0xff) as usize] as u32) << 16)
        | ((INV_SBOX[((s3 >> 8) & 0xff) as usize] as u32) << 8)
        | (INV_SBOX[(s2 & 0xff) as usize] as u32))
        ^ dk[41]
        ^ iv[1];
    let p2 = (((INV_SBOX[(s2 >> 24) as usize] as u32) << 24)
        | ((INV_SBOX[((s1 >> 16) & 0xff) as usize] as u32) << 16)
        | ((INV_SBOX[((s0 >> 8) & 0xff) as usize] as u32) << 8)
        | (INV_SBOX[(s3 & 0xff) as usize] as u32))
        ^ dk[42]
        ^ iv[2];
    let p3 = (((INV_SBOX[(s3 >> 24) as usize] as u32) << 24)
        | ((INV_SBOX[((s2 >> 16) & 0xff) as usize] as u32) << 16)
        | ((INV_SBOX[((s1 >> 8) & 0xff) as usize] as u32) << 8)
        | (INV_SBOX[(s0 & 0xff) as usize] as u32))
        ^ dk[43]
        ^ iv[3];

    blk[0..4].copy_from_slice(&p0.to_be_bytes());
    blk[4..8].copy_from_slice(&p1.to_be_bytes());
    blk[8..12].copy_from_slice(&p2.to_be_bytes());
    blk[12..16].copy_from_slice(&p3.to_be_bytes());

    iv[0] = c0;
    iv[1] = c1;
    iv[2] = c2;
    iv[3] = c3;
}

fn decrypt_cbcs_range(buf: &mut [u8], dk: &[u32; 44], iv_bytes: &[u8; 16], crypt: u32, skip: u32) {
    if buf.len() < 16 {
        return;
    }
    let mut iv = [
        u32::from_be_bytes([iv_bytes[0], iv_bytes[1], iv_bytes[2], iv_bytes[3]]),
        u32::from_be_bytes([iv_bytes[4], iv_bytes[5], iv_bytes[6], iv_bytes[7]]),
        u32::from_be_bytes([iv_bytes[8], iv_bytes[9], iv_bytes[10], iv_bytes[11]]),
        u32::from_be_bytes([iv_bytes[12], iv_bytes[13], iv_bytes[14], iv_bytes[15]]),
    ];

    if crypt == 0 || skip == 0 {
        for blk in buf.chunks_exact_mut(16) {
            decrypt_block_cbc(blk, dk, &mut iv);
        }
        return;
    }

    let skip_bytes = (skip as usize).saturating_mul(16);
    let mut pos = 0usize;
    let end = buf.len();
    while pos + 16 <= end {
        let mut c = 0u32;
        while c < crypt && pos + 16 <= end {
            decrypt_block_cbc(&mut buf[pos..pos + 16], dk, &mut iv);
            pos += 16;
            c += 1;
        }
        pos = pos.saturating_add(skip_bytes);
    }
}

// ==================== fMP4 Box 解析与原地解密 ====================

#[derive(Clone, Copy)]
struct BoxHdr {
    start: usize,
    data_start: usize,
    end: usize,
    btype: [u8; 4],
}

#[inline]
fn read_u16(b: &[u8], o: usize) -> u16 {
    u16::from_be_bytes([b[o], b[o + 1]])
}

#[inline]
fn read_u32(b: &[u8], o: usize) -> u32 {
    u32::from_be_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]])
}

#[inline]
fn read_i32(b: &[u8], o: usize) -> i32 {
    i32::from_be_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]])
}

fn read_box_header(b: &[u8], pos: usize, end: usize) -> Option<BoxHdr> {
    if pos + 8 > end {
        return None;
    }
    let size32 = read_u32(b, pos);
    let btype = [b[pos + 4], b[pos + 5], b[pos + 6], b[pos + 7]];
    let (size, hdr) = if size32 == 1 {
        if pos + 16 > end {
            return None;
        }
        let hi = read_u32(b, pos + 8) as u64;
        let lo = read_u32(b, pos + 12) as u64;
        let sz = usize::try_from((hi << 32) | lo).ok()?;
        (sz, 16usize)
    } else if size32 == 0 {
        (end - pos, 8usize)
    } else {
        (size32 as usize, 8usize)
    };
    if size < hdr {
        return None;
    }
    let box_end = pos.checked_add(size)?;
    if box_end > end {
        return None;
    }
    Some(BoxHdr {
        start: pos,
        data_start: pos + hdr,
        end: box_end,
        btype,
    })
}

struct SencData {
    ivs: Vec<Option<[u8; 16]>>,
    sub_ranges: Vec<(usize, usize)>,
    subsamples: Vec<(u16, u32)>,
}

fn parse_senc_box(b: &[u8], data_start: usize, end: usize) -> Option<SencData> {
    if data_start + 8 > end {
        return None;
    }
    let flags = read_u32(b, data_start) & 0x00ff_ffff;
    let sample_count = read_u32(b, data_start + 4) as usize;
    let has_subsamples = (flags & 0x02) != 0;
    let body_start = data_start + 8;
    let body_len = end - body_start;

    if sample_count == 0 {
        return None;
    }

    let iv_size = if !has_subsamples {
        if body_len == 0 {
            return None;
        } else if body_len == sample_count.checked_mul(16)? {
            16usize
        } else if body_len == sample_count.checked_mul(8)? {
            8usize
        } else {
            return None;
        }
    } else {
        let mut matched: Option<usize> = None;
        for cand in [0usize, 16, 8] {
            let mut p = body_start;
            let mut ok = true;
            for _ in 0..sample_count {
                p = match p.checked_add(cand) {
                    Some(v) => v,
                    None => {
                        ok = false;
                        break;
                    }
                };
                if p + 2 > end {
                    ok = false;
                    break;
                }
                let sub_count = read_u16(b, p) as usize;
                p = match p.checked_add(2).and_then(|v| v.checked_add(sub_count * 6)) {
                    Some(v) if v <= end => v,
                    _ => {
                        ok = false;
                        break;
                    }
                };
            }
            if ok && p == end {
                matched = Some(cand);
                break;
            }
        }
        matched?
    };

    let mut ivs = Vec::with_capacity(sample_count);
    let mut sub_ranges = if has_subsamples {
        Vec::with_capacity(sample_count)
    } else {
        Vec::new()
    };
    let mut subsamples = Vec::new();

    let mut p = body_start;
    for _ in 0..sample_count {
        let iv = if iv_size > 0 {
            let mut arr = [0u8; 16];
            arr[..iv_size].copy_from_slice(&b[p..p + iv_size]);
            p += iv_size;
            Some(arr)
        } else {
            None
        };
        ivs.push(iv);

        if has_subsamples {
            let sub_count = read_u16(b, p) as usize;
            p += 2;
            let start_idx = subsamples.len();
            for _ in 0..sub_count {
                let clear = read_u16(b, p);
                let enc = read_u32(b, p + 2);
                p += 6;
                subsamples.push((clear, enc));
            }
            sub_ranges.push((start_idx, sub_count));
        }
    }

    Some(SencData {
        ivs,
        sub_ranges,
        subsamples,
    })
}

struct TrunData {
    has_data_offset: bool,
    data_offset: i32,
    sizes: Vec<u32>,
}

struct SeigEntry {
    is_protected: u8,
    crypt_blocks: u32,
    skip_blocks: u32,
    constant_iv: Option<[u8; 16]>,
}

struct SbgpRun {
    count: u32,
    index: u32,
}

fn parse_sgpd_seig(b: &[u8], data_start: usize, end: usize) -> Option<Vec<SeigEntry>> {
    if data_start + 8 > end || &b[data_start + 4..data_start + 8] != b"seig" {
        return None;
    }
    let ver = b[data_start];
    let mut c = data_start + 8;
    let mut default_len = 0usize;
    if ver >= 1 {
        if c + 4 > end {
            return None;
        }
        default_len = read_u32(b, c) as usize;
        c += 4;
    }
    if ver >= 2 {
        if c + 4 > end {
            return None;
        }
        c += 4;
    }
    if c + 4 > end {
        return None;
    }
    let count = read_u32(b, c) as usize;
    c += 4;
    let mut entries = Vec::with_capacity(count.min(256));
    for _ in 0..count {
        let d_len = if ver >= 1 {
            if default_len == 0 {
                if c + 4 > end {
                    break;
                }
                let l = read_u32(b, c) as usize;
                c += 4;
                l
            } else {
                default_len
            }
        } else {
            if c + 20 > end {
                break;
            }
            if b[c + 2] != 0 && b[c + 3] == 0 && c + 21 <= end {
                21 + (b[c + 20] as usize)
            } else {
                20
            }
        };
        if c.saturating_add(d_len) > end {
            break;
        }
        let mut entry = SeigEntry {
            is_protected: 0,
            crypt_blocks: 0,
            skip_blocks: 0,
            constant_iv: None,
        };
        if d_len >= 20 {
            entry.crypt_blocks = ((b[c + 1] >> 4) & 0x0f) as u32;
            entry.skip_blocks = (b[c + 1] & 0x0f) as u32;
            entry.is_protected = b[c + 2];
            let iv_size = b[c + 3];
            if entry.is_protected != 0 && iv_size == 0 && d_len >= 21 {
                let c_len = b[c + 20] as usize;
                if c_len > 0 && 21 + c_len <= d_len {
                    let mut civ = [0u8; 16];
                    let n = c_len.min(16);
                    civ[..n].copy_from_slice(&b[c + 21..c + 21 + n]);
                    entry.constant_iv = Some(civ);
                }
            }
        }
        entries.push(entry);
        c += d_len;
    }
    Some(entries)
}

fn parse_sbgp_seig(b: &[u8], data_start: usize, end: usize) -> Option<Vec<SbgpRun>> {
    if data_start + 8 > end || &b[data_start + 4..data_start + 8] != b"seig" {
        return None;
    }
    let ver = b[data_start];
    let mut c = data_start + 8;
    if ver == 1 {
        if c + 4 > end {
            return None;
        }
        c += 4;
    }
    if c + 4 > end {
        return None;
    }
    let count = read_u32(b, c) as usize;
    c += 4;
    let mut runs = Vec::with_capacity(count.min(256));
    for _ in 0..count {
        if c + 8 > end {
            break;
        }
        runs.push(SbgpRun {
            count: read_u32(b, c),
            index: read_u32(b, c + 4),
        });
        c += 8;
    }
    Some(runs)
}

fn resolve_sample_seig<'a>(
    runs: &[SbgpRun],
    frag_seig: &'a [SeigEntry],
    sample_idx: usize,
) -> Option<&'a SeigEntry> {
    if runs.is_empty() || frag_seig.is_empty() {
        return None;
    }
    let mut pos = 0u64;
    let target = sample_idx as u64;
    for r in runs {
        let next = pos + (r.count as u64);
        if target < next {
            if r.index == 0 {
                return None;
            }
            let idx = if r.index > 0x10000 {
                (r.index - 0x10001) as usize
            } else {
                (r.index - 1) as usize
            };
            return frag_seig.get(idx);
        }
        pos = next;
    }
    None
}

fn decrypt_moof_mdat_pair(
    bytes: &mut [u8],
    moof: BoxHdr,
    mdat: BoxHdr,
    dk: &[u32; 44],
    default_iv: &[u8; 16],
    crypt: u32,
    skip: u32,
) {
    let mut mdat_cursor = mdat.data_start;
    let mut pos = moof.data_start;

    while pos + 8 <= moof.end {
        let Some(child) = read_box_header(bytes, pos, moof.end) else {
            break;
        };

        if child.btype == *b"traf" {
            let mut default_sample_size = 0u32;
            let mut truns: Vec<TrunData> = Vec::new();
            let mut senc: Option<SencData> = None;
            let mut sbgp_runs: Vec<SbgpRun> = Vec::new();
            let mut frag_seig: Vec<SeigEntry> = Vec::new();
            let mut enc_boxes: Vec<usize> = Vec::new();

            let mut tp = child.data_start;
            while tp + 8 <= child.end {
                let Some(tb) = read_box_header(bytes, tp, child.end) else {
                    break;
                };

                if tb.btype == *b"tfhd" && tb.data_start + 8 <= tb.end {
                    let flags = read_u32(bytes, tb.data_start) & 0x00ff_ffff;
                    let mut c = tb.data_start + 8;
                    if (flags & 0x000001) != 0 {
                        c += 8;
                    }
                    if (flags & 0x000002) != 0 {
                        c += 4;
                    }
                    if (flags & 0x000008) != 0 {
                        c += 4;
                    }
                    if (flags & 0x000010) != 0 && c + 4 <= tb.end {
                        default_sample_size = read_u32(bytes, c);
                    }
                } else if tb.btype == *b"trun" && tb.data_start + 8 <= tb.end {
                    let flags = read_u32(bytes, tb.data_start) & 0x00ff_ffff;
                    let count = read_u32(bytes, tb.data_start + 4) as usize;
                    let mut c = tb.data_start + 8;
                    let mut has_data_offset = false;
                    let mut data_offset = 0i32;
                    if (flags & 0x000001) != 0 && c + 4 <= tb.end {
                        has_data_offset = true;
                        data_offset = read_i32(bytes, c);
                        c += 4;
                    }
                    if (flags & 0x000004) != 0 {
                        c += 4;
                    }
                    let has_dur = (flags & 0x000100) != 0;
                    let has_size = (flags & 0x000200) != 0;
                    let has_flags = (flags & 0x000400) != 0;
                    let has_cto = (flags & 0x000800) != 0;

                    let mut sizes = Vec::with_capacity(count);
                    for _ in 0..count {
                        if has_dur {
                            c += 4;
                        }
                        if has_size {
                            if c + 4 > tb.end {
                                break;
                            }
                            sizes.push(read_u32(bytes, c));
                            c += 4;
                        } else {
                            sizes.push(default_sample_size);
                        }
                        if has_flags {
                            c += 4;
                        }
                        if has_cto {
                            c += 4;
                        }
                    }
                    truns.push(TrunData {
                        has_data_offset,
                        data_offset,
                        sizes,
                    });
                } else if tb.btype == *b"senc" {
                    senc = parse_senc_box(bytes, tb.data_start, tb.end);
                    enc_boxes.push(tb.start);
                } else if tb.btype == *b"saiz" || tb.btype == *b"saio" {
                    enc_boxes.push(tb.start);
                } else if tb.btype == *b"sbgp" && tb.data_start + 8 <= tb.end {
                    let gt = &bytes[tb.data_start + 4..tb.data_start + 8];
                    if gt == b"seig" {
                        if let Some(runs) = parse_sbgp_seig(bytes, tb.data_start, tb.end) {
                            sbgp_runs = runs;
                        }
                        enc_boxes.push(tb.start);
                    } else if gt == b"seam" {
                        enc_boxes.push(tb.start);
                    }
                } else if tb.btype == *b"sgpd" && tb.data_start + 8 <= tb.end {
                    let gt = &bytes[tb.data_start + 4..tb.data_start + 8];
                    if gt == b"seig" {
                        if let Some(entries) = parse_sgpd_seig(bytes, tb.data_start, tb.end) {
                            frag_seig = entries;
                        }
                        enc_boxes.push(tb.start);
                    } else if gt == b"seam" {
                        enc_boxes.push(tb.start);
                    }
                } else if tb.btype == *b"uuid" && tb.data_start + 16 <= tb.end {
                    if bytes[tb.data_start..tb.data_start + 4] == [0xa2, 0x39, 0x4f, 0x52] {
                        senc = parse_senc_box(bytes, tb.data_start + 16, tb.end);
                        enc_boxes.push(tb.start);
                    }
                }

                tp = tb.end;
            }

            let mut sample_idx = 0usize;
            for trun in &truns {
                let mut cursor = mdat_cursor;
                if trun.has_data_offset {
                    let cand = (moof.start as i64) + (trun.data_offset as i64);
                    if cand >= (mdat.data_start as i64) && cand <= (mdat.end as i64) {
                        cursor = cand as usize;
                    }
                }

                for &sz_u32 in &trun.sizes {
                    let sz = sz_u32 as usize;
                    if cursor.saturating_add(sz) > mdat.end {
                        break;
                    }

                    let mut sample_encrypted = true;
                    let mut sample_iv = *default_iv;
                    let mut s_crypt = crypt;
                    let mut s_skip = skip;
                    if let Some(se) = resolve_sample_seig(&sbgp_runs, &frag_seig, sample_idx) {
                        if se.is_protected == 0 {
                            sample_encrypted = false;
                        } else {
                            if let Some(civ) = se.constant_iv {
                                sample_iv = civ;
                            }
                            if se.crypt_blocks > 0 || se.skip_blocks > 0 {
                                s_crypt = se.crypt_blocks;
                                s_skip = se.skip_blocks;
                            }
                        }
                    }

                    if sample_encrypted {
                        if let Some(iv) = senc
                            .as_ref()
                            .and_then(|s| s.ivs.get(sample_idx))
                            .and_then(|opt| *opt)
                        {
                            sample_iv = iv;
                        }

                        let has_sub_mode = senc.as_ref().map_or(false, |s| !s.sub_ranges.is_empty());
                        if has_sub_mode {
                            if let Some((sub_start, sub_cnt)) = senc
                                .as_ref()
                                .and_then(|s| s.sub_ranges.get(sample_idx).copied())
                            {
                                let s_ref = senc.as_ref().unwrap();
                                let mut sub_pos = cursor;
                                let sample_end = cursor + sz;
                                for j in 0..sub_cnt {
                                    let (clear_b, enc_b) = s_ref.subsamples[sub_start + j];
                                    sub_pos = sub_pos.saturating_add(clear_b as usize);
                                    let enc_len = enc_b as usize;
                                    if enc_len >= 16 && sub_pos.saturating_add(enc_len) <= sample_end {
                                        decrypt_cbcs_range(
                                            &mut bytes[sub_pos..sub_pos + enc_len],
                                            dk,
                                            &sample_iv,
                                            s_crypt,
                                            s_skip,
                                        );
                                    }
                                    sub_pos = sub_pos.saturating_add(enc_len);
                                }
                            }
                        } else {
                            decrypt_cbcs_range(
                                &mut bytes[cursor..cursor + sz],
                                dk,
                                &sample_iv,
                                s_crypt,
                                s_skip,
                            );
                        }
                    }

                    cursor += sz;
                    sample_idx += 1;
                }
                mdat_cursor = cursor;
            }

            for box_start in enc_boxes {
                bytes[box_start + 4..box_start + 8].copy_from_slice(b"free");
            }
        }

        pos = child.end;
    }
}

fn patch_sample_entry_in_place(bytes: &mut [u8], entry: BoxHdr) {
    let mut child_offset = 28usize;
    if entry.btype == *b"encv" {
        child_offset = 78;
    } else if entry.data_start + 10 <= entry.end {
        let ver = read_u16(bytes, entry.data_start + 8);
        if ver == 1 {
            child_offset = 44;
        } else if ver == 2 {
            child_offset = 64;
        }
    }

    let mut pos = entry.data_start + child_offset;
    let mut orig_fmt: Option<[u8; 4]> = None;

    while pos + 8 <= entry.end {
        let Some(child) = read_box_header(bytes, pos, entry.end) else {
            break;
        };
        if child.btype == *b"sinf" {
            let mut sp = child.data_start;
            while sp + 8 <= child.end {
                let Some(sb) = read_box_header(bytes, sp, child.end) else {
                    break;
                };
                if sb.btype == *b"frma" && sb.data_start + 4 <= sb.end {
                    orig_fmt = Some([
                        bytes[sb.data_start],
                        bytes[sb.data_start + 1],
                        bytes[sb.data_start + 2],
                        bytes[sb.data_start + 3],
                    ]);
                    break;
                }
                sp = sb.end;
            }
            bytes[child.start + 4..child.start + 8].copy_from_slice(b"free");
        }
        pos = child.end;
    }

    if let Some(fmt) = orig_fmt {
        bytes[entry.start + 4..entry.start + 8].copy_from_slice(&fmt);
    }
}

fn patch_init_container_in_place(bytes: &mut [u8], start: usize, end: usize) {
    let mut pos = start;
    while pos + 8 <= end {
        let Some(b) = read_box_header(bytes, pos, end) else {
            break;
        };

        if b.btype == *b"pssh" {
            bytes[b.start + 4..b.start + 8].copy_from_slice(b"free");
        } else if (b.btype == *b"sbgp" || b.btype == *b"sgpd") && b.data_start + 8 <= b.end {
            if &bytes[b.data_start + 4..b.data_start + 8] == b"seig"
                || &bytes[b.data_start + 4..b.data_start + 8] == b"seam"
            {
                bytes[b.start + 4..b.start + 8].copy_from_slice(b"free");
            }
        } else if b.btype == *b"stsd" && b.data_start + 8 <= b.end {
            let entry_count = read_u32(bytes, b.data_start + 4);
            let mut ep = b.data_start + 8;
            for _ in 0..entry_count {
                if ep + 8 > b.end {
                    break;
                }
                let Some(eb) = read_box_header(bytes, ep, b.end) else {
                    break;
                };
                if eb.btype == *b"enca" || eb.btype == *b"encv" {
                    patch_sample_entry_in_place(bytes, eb);
                }
                ep = eb.end;
            }
        } else if b.btype == *b"moov"
            || b.btype == *b"trak"
            || b.btype == *b"mdia"
            || b.btype == *b"minf"
            || b.btype == *b"stbl"
        {
            patch_init_container_in_place(bytes, b.data_start, b.end);
        }

        pos = b.end;
    }
}

// ==================== WASM 导出接口 ====================

#[no_mangle]
pub extern "C" fn cbcs_alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return std::ptr::null_mut();
    }
    match Layout::from_size_align(len, 16) {
        Ok(layout) => unsafe { alloc(layout) },
        Err(_) => std::ptr::null_mut(),
    }
}

#[no_mangle]
pub unsafe extern "C" fn cbcs_free(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len, 16) {
        dealloc(ptr, layout);
    }
}

#[no_mangle]
pub unsafe extern "C" fn cbcs_patch_init(buf_ptr: *mut u8, buf_len: usize) -> i32 {
    if buf_ptr.is_null() || buf_len < 8 {
        return 0;
    }
    let bytes = slice::from_raw_parts_mut(buf_ptr, buf_len);
    patch_init_container_in_place(bytes, 0, buf_len);
    1
}

fn patch_moof_tfhd(bytes: &mut [u8], moof: BoxHdr, total_delta: i32) {
    if total_delta == 0 {
        return;
    }
    let mut pos = moof.data_start;
    while pos + 8 <= moof.end {
        let Some(child) = read_box_header(bytes, pos, moof.end) else {
            break;
        };
        if child.btype == *b"traf" {
            let mut tp = child.data_start;
            while tp + 8 <= child.end {
                let Some(tb) = read_box_header(bytes, tp, child.end) else {
                    break;
                };
                if tb.btype == *b"tfhd" && tb.data_start + 8 <= tb.end {
                    let flags = read_u32(bytes, tb.data_start) & 0x00ff_ffff;
                    if (flags & 0x000001) != 0 {
                        let p_offset = tb.data_start + 8;
                        if p_offset + 8 <= tb.end {
                            let hi = read_u32(bytes, p_offset) as u64;
                            let lo = read_u32(bytes, p_offset + 4) as u64;
                            let val = (hi << 32) | lo;
                            let new_val = if total_delta > 0 {
                                val.wrapping_add(total_delta as u64)
                            } else {
                                val.wrapping_sub(total_delta.unsigned_abs() as u64)
                            };
                            bytes[p_offset..p_offset + 4]
                                .copy_from_slice(&((new_val >> 32) as u32).to_be_bytes());
                            bytes[p_offset + 4..p_offset + 8]
                                .copy_from_slice(&(new_val as u32).to_be_bytes());
                        }
                        if (flags & 0x000002) != 0 && p_offset + 12 <= tb.end {
                            bytes[p_offset + 8..p_offset + 12]
                                .copy_from_slice(&1u32.to_be_bytes());
                        }
                    } else if (flags & 0x000002) != 0 && tb.data_start + 12 <= tb.end {
                        bytes[tb.data_start + 8..tb.data_start + 12]
                            .copy_from_slice(&1u32.to_be_bytes());
                    }
                }
                tp = tb.end;
            }
        }
        pos = child.end;
    }
}

#[no_mangle]
pub unsafe extern "C" fn cbcs_decrypt_fragment(
    buf_ptr: *mut u8,
    buf_len: usize,
    key_ptr: *const u8,
    iv_ptr: *const u8,
    crypt_blocks: u32,
    skip_blocks: u32,
    total_delta: i32,
) -> i32 {
    if buf_ptr.is_null() || buf_len < 8 {
        return 0;
    }
    let bytes = slice::from_raw_parts_mut(buf_ptr, buf_len);
    let has_key = !key_ptr.is_null() && !iv_ptr.is_null();
    let (dk, iv) = if has_key {
        let mut key = [0u8; 16];
        key.copy_from_slice(slice::from_raw_parts(key_ptr, 16));
        let mut iv = [0u8; 16];
        iv.copy_from_slice(slice::from_raw_parts(iv_ptr, 16));
        (get_cached_dk(&key), iv)
    } else {
        ([0u32; 44], [0u8; 16])
    };

    let mut pos = 0usize;
    let mut pending_moof: Option<BoxHdr> = None;

    while pos + 8 <= buf_len {
        let Some(b) = read_box_header(bytes, pos, buf_len) else {
            break;
        };
        if b.btype == *b"moof" {
            if let Some(prev) = pending_moof.replace(b) {
                if total_delta != 0 {
                    patch_moof_tfhd(bytes, prev, total_delta);
                }
            }
        } else if b.btype == *b"mdat" {
            if let Some(moof) = pending_moof.take() {
                if has_key {
                    decrypt_moof_mdat_pair(bytes, moof, b, &dk, &iv, crypt_blocks, skip_blocks);
                }
                if total_delta != 0 {
                    patch_moof_tfhd(bytes, moof, total_delta);
                }
            }
        }
        pos = b.end;
    }
    if let Some(moof) = pending_moof.take() {
        if total_delta != 0 {
            patch_moof_tfhd(bytes, moof, total_delta);
        }
    }
    1
}

fn decrypt_lite_moof_mdat_pair(
    bytes: &mut [u8],
    moof: BoxHdr,
    mdat: BoxHdr,
    tmpl: &lite::LiteTemplate,
) {
    let mut mdat_cursor = mdat.data_start;
    let mut pos = moof.data_start;

    while pos + 8 <= moof.end {
        let Some(child) = read_box_header(bytes, pos, moof.end) else {
            break;
        };

        if child.btype == *b"traf" {
            let mut default_sample_size = 0u32;
            let mut truns: Vec<TrunData> = Vec::new();
            let mut senc: Option<SencData> = None;
            let mut sbgp_runs: Vec<SbgpRun> = Vec::new();
            let mut frag_seig: Vec<SeigEntry> = Vec::new();
            let mut enc_boxes: Vec<usize> = Vec::new();

            let mut tp = child.data_start;
            while tp + 8 <= child.end {
                let Some(tb) = read_box_header(bytes, tp, child.end) else {
                    break;
                };

                if tb.btype == *b"tfhd" && tb.data_start + 8 <= tb.end {
                    let flags = read_u32(bytes, tb.data_start) & 0x00ff_ffff;
                    let mut c = tb.data_start + 8;
                    if (flags & 0x000001) != 0 {
                        c += 8;
                    }
                    if (flags & 0x000002) != 0 {
                        c += 4;
                    }
                    if (flags & 0x000008) != 0 {
                        c += 4;
                    }
                    if (flags & 0x000010) != 0 && c + 4 <= tb.end {
                        default_sample_size = read_u32(bytes, c);
                    }
                } else if tb.btype == *b"trun" && tb.data_start + 8 <= tb.end {
                    let flags = read_u32(bytes, tb.data_start) & 0x00ff_ffff;
                    let count = read_u32(bytes, tb.data_start + 4) as usize;
                    let mut c = tb.data_start + 8;
                    let mut has_data_offset = false;
                    let mut data_offset = 0i32;
                    if (flags & 0x000001) != 0 && c + 4 <= tb.end {
                        has_data_offset = true;
                        data_offset = read_i32(bytes, c);
                        c += 4;
                    }
                    if (flags & 0x000004) != 0 {
                        c += 4;
                    }
                    let has_dur = (flags & 0x000100) != 0;
                    let has_size = (flags & 0x000200) != 0;
                    let has_flags = (flags & 0x000400) != 0;
                    let has_cto = (flags & 0x000800) != 0;

                    let mut sizes = Vec::with_capacity(count);
                    for _ in 0..count {
                        if has_dur {
                            c += 4;
                        }
                        if has_size {
                            if c + 4 > tb.end {
                                break;
                            }
                            sizes.push(read_u32(bytes, c));
                            c += 4;
                        } else {
                            sizes.push(default_sample_size);
                        }
                        if has_flags {
                            c += 4;
                        }
                        if has_cto {
                            c += 4;
                        }
                    }
                    truns.push(TrunData {
                        has_data_offset,
                        data_offset,
                        sizes,
                    });
                } else if tb.btype == *b"senc" {
                    senc = parse_senc_box(bytes, tb.data_start, tb.end);
                    enc_boxes.push(tb.start);
                } else if tb.btype == *b"saiz" || tb.btype == *b"saio" {
                    enc_boxes.push(tb.start);
                } else if tb.btype == *b"sbgp" && tb.data_start + 8 <= tb.end {
                    let gt = &bytes[tb.data_start + 4..tb.data_start + 8];
                    if gt == b"seig" {
                        if let Some(runs) = parse_sbgp_seig(bytes, tb.data_start, tb.end) {
                            sbgp_runs = runs;
                        }
                        enc_boxes.push(tb.start);
                    } else if gt == b"seam" {
                        enc_boxes.push(tb.start);
                    }
                } else if tb.btype == *b"sgpd" && tb.data_start + 8 <= tb.end {
                    let gt = &bytes[tb.data_start + 4..tb.data_start + 8];
                    if gt == b"seig" {
                        if let Some(entries) = parse_sgpd_seig(bytes, tb.data_start, tb.end) {
                            frag_seig = entries;
                        }
                        enc_boxes.push(tb.start);
                    } else if gt == b"seam" {
                        enc_boxes.push(tb.start);
                    }
                } else if tb.btype == *b"uuid" && tb.data_start + 16 <= tb.end {
                    if bytes[tb.data_start..tb.data_start + 4] == [0xa2, 0x39, 0x4f, 0x52] {
                        senc = parse_senc_box(bytes, tb.data_start + 16, tb.end);
                        enc_boxes.push(tb.start);
                    }
                }

                tp = tb.end;
            }

            let mut sample_idx = 0usize;
            for trun in &truns {
                let mut cursor = mdat_cursor;
                if trun.has_data_offset {
                    let cand = (moof.start as i64) + (trun.data_offset as i64);
                    if cand >= (mdat.data_start as i64) && cand <= (mdat.end as i64) {
                        cursor = cand as usize;
                    }
                }

                for &sz_u32 in &trun.sizes {
                    let sz = sz_u32 as usize;
                    if cursor.saturating_add(sz) > mdat.end {
                        break;
                    }

                    let mut sample_encrypted = true;
                    if let Some(se) = resolve_sample_seig(&sbgp_runs, &frag_seig, sample_idx) {
                        sample_encrypted = se.is_protected != 0;
                    }

                    if sample_encrypted {
                        let has_sub_mode = senc.as_ref().map_or(false, |s| !s.sub_ranges.is_empty());
                        if has_sub_mode {
                            if let Some((sub_start, sub_cnt)) = senc
                                .as_ref()
                                .and_then(|s| s.sub_ranges.get(sample_idx).copied())
                            {
                                let s_ref = senc.as_ref().unwrap();
                                let mut sub_pos = cursor;
                                let sample_end = cursor + sz;
                                for j in 0..sub_cnt {
                                    let (clear_b, enc_b) = s_ref.subsamples[sub_start + j];
                                    sub_pos = sub_pos.saturating_add(clear_b as usize);
                                    let enc_len = enc_b as usize;
                                    if enc_len >= 16 && sub_pos.saturating_add(enc_len) <= sample_end {
                                        tmpl.decrypt_sample(&mut bytes[sub_pos..sub_pos + enc_len]);
                                    }
                                    sub_pos = sub_pos.saturating_add(enc_len);
                                }
                            }
                        } else if sz >= 16 {
                            tmpl.decrypt_sample(&mut bytes[cursor..cursor + sz]);
                        }
                    }

                    cursor += sz;
                    sample_idx += 1;
                }
                mdat_cursor = cursor;
            }

            for box_start in enc_boxes {
                bytes[box_start + 4..box_start + 8].copy_from_slice(b"free");
            }
        }

        pos = child.end;
    }
}

#[no_mangle]
pub unsafe extern "C" fn lite_create_template(
    ctx_ptr: *const u8,
    ctx_len: usize,
    state_ptr: *const u8,
    state_len: usize,
    rcx: u32,
    rax: u32,
    rdx: u32,
    r9: u32,
    rbp: u32,
) -> usize {
    if ctx_ptr.is_null() || state_ptr.is_null() {
        return 0;
    }
    let ctx_bytes = slice::from_raw_parts(ctx_ptr, ctx_len);
    let state_bytes = slice::from_raw_parts(state_ptr, state_len);
    match lite::LiteTemplate::from_raw(ctx_bytes, state_bytes, rcx, rax, rdx, r9, rbp) {
        Some(tmpl) => Box::into_raw(Box::new(tmpl)) as usize,
        None => 0,
    }
}

#[no_mangle]
pub unsafe extern "C" fn lite_free_template(handle: usize) {
    if handle != 0 {
        drop(Box::from_raw(handle as *mut lite::LiteTemplate));
    }
}

#[no_mangle]
pub unsafe extern "C" fn lite_decrypt_fragment(
    buf_ptr: *mut u8,
    buf_len: usize,
    handle: usize,
    total_delta: i32,
) -> i32 {
    if buf_ptr.is_null() || buf_len < 8 || handle == 0 {
        return 0;
    }
    let bytes = slice::from_raw_parts_mut(buf_ptr, buf_len);
    let tmpl = &*(handle as *const lite::LiteTemplate);

    let mut pos = 0usize;
    let mut pending_moof: Option<BoxHdr> = None;

    while pos + 8 <= buf_len {
        let Some(b) = read_box_header(bytes, pos, buf_len) else {
            break;
        };
        if b.btype == *b"moof" {
            if let Some(prev) = pending_moof.replace(b) {
                if total_delta != 0 {
                    patch_moof_tfhd(bytes, prev, total_delta);
                }
            }
        } else if b.btype == *b"mdat" {
            if let Some(moof) = pending_moof.take() {
                decrypt_lite_moof_mdat_pair(bytes, moof, b, tmpl);
                if total_delta != 0 {
                    patch_moof_tfhd(bytes, moof, total_delta);
                }
            }
        }
        pos = b.end;
    }
    if let Some(moof) = pending_moof.take() {
        if total_delta != 0 {
            patch_moof_tfhd(bytes, moof, total_delta);
        }
    }
    1
}

fn repair_alac_packet_copy(
    packet: &[u8],
    repaired: &mut Vec<u8>,
    channels: usize,
    bits: u8,
    max_block: u32,
) -> bool {
    if packet.len() < 4 || (channels != 1 && channels != 2) {
        return false;
    }
    let tag = (packet[0] >> 5) & 7;
    if (channels == 1 && tag != 0) || (channels == 2 && tag != 1) {
        return false;
    }
    if (packet[0] & 0x01) != 0 || packet[1] != 0 || (packet[2] & 0xec) != 0 {
        return false;
    }
    if (packet[2] & 0x02) == 0 {
        return false;
    }
    let has_size = (packet[2] & 0x10) != 0;
    let (samples, header_bits) = if has_size {
        if packet.len() < 7 {
            return false;
        }
        let s = (((packet[2] & 1) as u32) << 31)
            | ((packet[3] as u32) << 23)
            | ((packet[4] as u32) << 15)
            | ((packet[5] as u32) << 7)
            | ((packet[6] as u32) >> 1);
        if s == 0 || s > max_block {
            return false;
        }
        (s as usize, 55usize)
    } else {
        (max_block as usize, 23usize)
    };
    let end_bit = header_bits + samples * channels * (bits as usize);
    let len_with_end = (end_bit + 10) / 8;
    let len_without_end = (end_bit + 7) / 8;
    if packet.len() != len_with_end && packet.len() != len_without_end {
        return false;
    }
    repaired.clear();
    repaired.extend_from_slice(packet);
    repaired.resize(len_with_end, 0);
    for b in 0..3 {
        let bit = end_bit + b;
        repaired[bit / 8] |= 0x80 >> (bit % 8);
    }
    for bit in (end_bit + 3)..(len_with_end * 8) {
        repaired[bit / 8] &= !(0x80 >> (bit % 8));
    }
    true
}

struct Md5State {
    state: [u32; 4],
    buf: [u8; 64],
    buf_len: usize,
    total_bytes: u64,
}

impl Md5State {
    fn new() -> Self {
        Self {
            state: [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476],
            buf: [0u8; 64],
            buf_len: 0,
            total_bytes: 0,
        }
    }

    fn compress(state: &mut [u32; 4], block: &[u8; 64]) {
        const K: [u32; 64] = [
            0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
            0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
            0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
            0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
            0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
            0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
            0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
            0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
        ];
        const S: [u32; 64] = [
            7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
            5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
            4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
            6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
        ];
        let mut m = [0u32; 16];
        for i in 0..16 {
            let o = i * 4;
            m[i] = u32::from_le_bytes([block[o], block[o + 1], block[o + 2], block[o + 3]]);
        }
        let [mut a, mut b, mut c, mut d] = *state;
        for i in 0..64 {
            let (f, g) = match i {
                0..=15 => ((b & c) | (!b & d), i),
                16..=31 => ((d & b) | (!d & c), (5 * i + 1) & 15),
                32..=47 => (b ^ c ^ d, (3 * i + 5) & 15),
                _ => (c ^ (b | !d), (7 * i) & 15),
            };
            let tmp = d;
            d = c;
            c = b;
            b = b.wrapping_add(
                a.wrapping_add(f)
                    .wrapping_add(K[i])
                    .wrapping_add(m[g])
                    .rotate_left(S[i]),
            );
            a = tmp;
        }
        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
    }

    fn update(&mut self, mut input: &[u8]) {
        self.total_bytes += input.len() as u64;
        if self.buf_len > 0 {
            let take = (64 - self.buf_len).min(input.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&input[..take]);
            self.buf_len += take;
            input = &input[take..];
            if self.buf_len == 64 {
                let blk = self.buf;
                Self::compress(&mut self.state, &blk);
                self.buf_len = 0;
            }
        }
        while input.len() >= 64 {
            let blk: [u8; 64] = input[..64].try_into().unwrap();
            Self::compress(&mut self.state, &blk);
            input = &input[64..];
        }
        if !input.is_empty() {
            self.buf[..input.len()].copy_from_slice(input);
            self.buf_len = input.len();
        }
    }

    fn finalize(&mut self) -> [u8; 16] {
        let bit_len = self.total_bytes.wrapping_mul(8);
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;
        if self.buf_len > 56 {
            self.buf[self.buf_len..64].fill(0);
            let blk = self.buf;
            Self::compress(&mut self.state, &blk);
            self.buf_len = 0;
        }
        self.buf[self.buf_len..56].fill(0);
        self.buf[56..64].copy_from_slice(&bit_len.to_le_bytes());
        let blk = self.buf;
        Self::compress(&mut self.state, &blk);
        let mut out = [0u8; 16];
        for i in 0..4 {
            out[i * 4..i * 4 + 4].copy_from_slice(&self.state[i].to_le_bytes());
        }
        out
    }
}

fn crc8(bytes: &[u8]) -> u8 {
    let mut crc = 0u8;
    for &byte in bytes {
        crc ^= byte;
        for _ in 0..8 {
            crc = if crc & 0x80 != 0 { (crc << 1) ^ 0x07 } else { crc << 1 };
        }
    }
    crc
}

fn crc16(bytes: &[u8]) -> u16 {
    let mut crc = 0u16;
    for &byte in bytes {
        crc ^= (byte as u16) << 8;
        for _ in 0..8 {
            crc = if crc & 0x8000 != 0 { (crc << 1) ^ 0x8005 } else { crc << 1 };
        }
    }
    crc
}

fn utf8_uint(out: &mut Vec<u8>, n: u64) {
    let count = if n < 0x80 {
        1
    } else if n < 0x800 {
        2
    } else if n < 0x10000 {
        3
    } else if n < 0x200000 {
        4
    } else if n < 0x4000000 {
        5
    } else if n < 0x80000000 {
        6
    } else {
        7
    };
    if count == 1 {
        out.push(n as u8);
        return;
    }
    let first_bits = if count == 7 { 0 } else { 7 - count };
    out.push((!0u8 << (8 - count)) | (((n >> (6 * (count - 1))) as u8) & ((1 << first_bits) - 1)));
    for i in (0..count - 1).rev() {
        out.push(0x80 | (((n >> (6 * i)) as u8) & 0x3f));
    }
}

struct BitWriter<'a> {
    out: &'a mut Vec<u8>,
    held: u8,
    used: u8,
}

impl<'a> BitWriter<'a> {
    fn new(out: &'a mut Vec<u8>) -> Self {
        Self { out, held: 0, used: 0 }
    }

    fn write(&mut self, value: u64, bits: u8) {
        for shift in (0..bits).rev() {
            self.held = (self.held << 1) | ((value >> shift) as u8 & 1);
            self.used += 1;
            if self.used == 8 {
                self.out.push(self.held);
                self.held = 0;
                self.used = 0;
            }
        }
    }

    fn write_zeros(&mut self, mut count: u64) {
        while count > 0 {
            if self.used == 0 && count >= 8 {
                self.out.push(0);
                count -= 8;
            } else {
                let take = ((8 - self.used) as u64).min(count) as u8;
                self.held <<= take;
                self.used += take;
                if self.used == 8 {
                    self.out.push(self.held);
                    self.held = 0;
                    self.used = 0;
                }
                count -= take as u64;
            }
        }
    }

    fn finish(&mut self) {
        if self.used != 0 {
            self.out.push(self.held << (8 - self.used));
            self.held = 0;
            self.used = 0;
        }
    }
}

#[derive(Clone, Copy)]
enum SubPlan {
    Constant,
    Verbatim,
    Fixed { order: usize, method: u8, p: u8, ks: [u8; 16] },
}

fn plan_subframe(data: &[i64], sub_bits: u8, scratch: &mut Vec<u64>) -> (SubPlan, u64) {
    let n = data.len();
    if data.iter().all(|&x| x == data[0]) {
        return (SubPlan::Constant, 8 + sub_bits as u64);
    }
    let verbatim_bits = 8 + (n as u64) * (sub_bits as u64);
    let mut best_bits = verbatim_bits;
    let mut best_plan = SubPlan::Verbatim;

    let max_order = 4.min(n.saturating_sub(1));
    for order in 0..=max_order {
        scratch.clear();
        let mut ok = true;
        for i in order..n {
            let r = match order {
                0 => data[i],
                1 => data[i] - data[i - 1],
                2 => data[i] - 2 * data[i - 1] + data[i - 2],
                3 => data[i] - 3 * data[i - 1] + 3 * data[i - 2] - data[i - 3],
                _ => data[i] - 4 * data[i - 1] + 6 * data[i - 2] - 4 * data[i - 3] + data[i - 4],
            };
            if r <= i32::MIN as i64 || r > i32::MAX as i64 {
                ok = false;
                break;
            }
            let folded = if r < 0 { ((-r) as u64) * 2 - 1 } else { (r as u64) * 2 };
            scratch.push(folded);
        }
        if !ok {
            continue;
        }
        let p_cands = [0u8, 4u8];
        let p_cnt = if n % 16 == 0 && (n >> 4) > order { 2 } else { 1 };
        for &p in &p_cands[..p_cnt] {
            let num_parts = 1usize << p;
            let part_samples = n >> p;
            let mut ks = [0u8; 16];
            let mut res_bits = 0u64;
            let mut max_k = 0u8;
            let base_bits = 8 + (order as u64) * (sub_bits as u64) + 6;
            let mut overflow = false;
            for part in 0..num_parts {
                let start = if part == 0 { 0 } else { part * part_samples - order };
                let end = (part + 1) * part_samples - order;
                let slice = &scratch[start..end];
                let sum: u64 = slice.iter().fold(0u64, |acc, &v| acc.saturating_add(v));
                let avg = sum / (slice.len() as u64).max(1);
                let est = if avg == 0 { 0 } else { (63 - avg.leading_zeros()).min(30) as u8 };
                let mut part_best = u64::MAX;
                let mut chosen_k = est;
                for k in est.saturating_sub(1)..=(est + 2).min(30) {
                    let mut c = 0u64;
                    for &f in slice {
                        c = c.saturating_add((f >> k) + 1 + k as u64);
                        if c >= part_best || base_bits.saturating_add(res_bits).saturating_add(c) >= best_bits {
                            break;
                        }
                    }
                    if c < part_best {
                        part_best = c;
                        chosen_k = k;
                    }
                }
                if part_best == u64::MAX {
                    overflow = true;
                    break;
                }
                ks[part] = chosen_k;
                if chosen_k > max_k {
                    max_k = chosen_k;
                }
                res_bits = res_bits.saturating_add(part_best);
            }
            if overflow {
                continue;
            }
            let method = if max_k >= 15 { 1u8 } else { 0u8 };
            let param_bits = if method == 1 { 5u64 } else { 4u64 };
            let total = base_bits
                .saturating_add((num_parts as u64) * param_bits)
                .saturating_add(res_bits);
            if total < best_bits {
                best_bits = total;
                best_plan = SubPlan::Fixed { order, method, p, ks };
            }
        }
    }
    (best_plan, best_bits)
}

fn write_subframe(writer: &mut BitWriter<'_>, data: &[i64], sub_bits: u8, plan: SubPlan) {
    let n = data.len();
    match plan {
        SubPlan::Constant => {
            writer.write(0x00, 8);
            writer.write(data[0] as u64, sub_bits);
        }
        SubPlan::Verbatim => {
            writer.write(0x02, 8);
            for &v in data {
                writer.write(v as u64, sub_bits);
            }
        }
        SubPlan::Fixed { order, method, p, ks } => {
            writer.write(((8 + order) << 1) as u64, 8);
            for i in 0..order {
                writer.write(data[i] as u64, sub_bits);
            }
            writer.write(method as u64, 2);
            writer.write(p as u64, 4);
            let num_parts = 1usize << p;
            let part_samples = n >> p;
            let param_bits = if method == 1 { 5u8 } else { 4u8 };
            for part in 0..num_parts {
                let k = ks[part];
                writer.write(k as u64, param_bits);
                let start = if part == 0 { order } else { part * part_samples };
                let end = (part + 1) * part_samples;
                let mask = if k == 0 { 0 } else { (1u64 << k) - 1 };
                for i in start..end {
                    let r = match order {
                        0 => data[i],
                        1 => data[i] - data[i - 1],
                        2 => data[i] - 2 * data[i - 1] + data[i - 2],
                        3 => data[i] - 3 * data[i - 1] + 3 * data[i - 2] - data[i - 3],
                        _ => data[i] - 4 * data[i - 1] + 6 * data[i - 2] - 4 * data[i - 3] + data[i - 4],
                    };
                    let folded = if r < 0 { ((-r) as u64) * 2 - 1 } else { (r as u64) * 2 };
                    writer.write_zeros(folded >> k);
                    writer.write(1, 1);
                    if k > 0 {
                        writer.write(folded & mask, k);
                    }
                }
            }
        }
    }
}

struct FlacCtx {
    decoder: Decoder,
    pcm: Vec<i32>,
    repair: Vec<u8>,
    frame: Vec<u8>,
    out: Vec<u8>,
    ch_bufs: Vec<Vec<i64>>,
    mid_buf: Vec<i64>,
    side_buf: Vec<i64>,
    folded_scratch: Vec<u64>,
    md5_chunk: Vec<u8>,
    md5: Md5State,
    channels: usize,
    bits: u8,
    rate: u32,
    max_block: u32,
    total_samples: u64,
    min_block: u16,
    max_block_seen: u16,
    min_frame: u32,
    max_frame: u32,
}

thread_local! {
    static FLAC_CTX: RefCell<Option<FlacCtx>> = const { RefCell::new(None) };
}

impl FlacCtx {
    fn build_streaminfo(&self, md5_digest: [u8; 16]) -> [u8; 34] {
        let mut info = [0u8; 34];
        let min_b = if self.total_samples == 0 {
            self.max_block.min(65535) as u16
        } else {
            self.min_block
        };
        let max_b = if self.total_samples == 0 {
            self.max_block.min(65535) as u16
        } else {
            self.max_block_seen
        };
        let min_f = if self.total_samples == 0 { 0 } else { self.min_frame };
        let max_f = if self.total_samples == 0 { 0 } else { self.max_frame };
        info[0..2].copy_from_slice(&min_b.to_be_bytes());
        info[2..4].copy_from_slice(&max_b.to_be_bytes());
        info[4] = ((min_f >> 16) & 0xff) as u8;
        info[5] = ((min_f >> 8) & 0xff) as u8;
        info[6] = (min_f & 0xff) as u8;
        info[7] = ((max_f >> 16) & 0xff) as u8;
        info[8] = ((max_f >> 8) & 0xff) as u8;
        info[9] = (max_f & 0xff) as u8;
        let packed: u64 = ((self.rate as u64 & 0xF_FFFF) << 44)
            | ((((self.channels - 1) as u64) & 0x7) << 41)
            | ((((self.bits - 1) as u64) & 0x1F) << 36)
            | (self.total_samples & 0xF_FFFF_FFFF);
        info[10..18].copy_from_slice(&packed.to_be_bytes());
        info[18..34].copy_from_slice(&md5_digest);
        info
    }

    fn decode_packet(&mut self, packet: &[u8]) -> Option<usize> {
        if let Ok(pcm) = self.decoder.decode_packet(packet, &mut self.pcm) {
            return Some(pcm.len());
        }
        if !repair_alac_packet_copy(packet, &mut self.repair, self.channels, self.bits, self.max_block) {
            return None;
        }
        self.decoder
            .decode_packet(&self.repair, &mut self.pcm)
            .ok()
            .map(<[i32]>::len)
    }

    fn encode_packet(&mut self, packet: &[u8]) -> bool {
        let Some(pcm_len) = self.decode_packet(packet) else {
            return false;
        };
        let samples = pcm_len / self.channels;
        if !(1..=65535).contains(&samples) {
            return false;
        }
        let shift = 32 - self.bits as u32;
        let bps = ((self.bits + 7) / 8) as usize;
        self.md5_chunk.clear();
        for &v in &self.pcm[..pcm_len] {
            let le = (v >> shift).to_le_bytes();
            self.md5_chunk.extend_from_slice(&le[..bps]);
        }
        self.md5.update(&self.md5_chunk);

        for c in 0..self.channels {
            self.ch_bufs[c].clear();
        }
        for f in 0..samples {
            let base = f * self.channels;
            for c in 0..self.channels {
                self.ch_bufs[c].push((self.pcm[base + c] >> shift) as i64);
            }
        }

        self.frame.clear();
        if self.channels == 2 && self.bits <= 24 {
            self.mid_buf.clear();
            self.side_buf.clear();
            for i in 0..samples {
                let l = self.ch_bufs[0][i];
                let r = self.ch_bufs[1][i];
                self.mid_buf.push((l + r) >> 1);
                self.side_buf.push(l - r);
            }
            let (p_l, c_l) = plan_subframe(&self.ch_bufs[0], self.bits, &mut self.folded_scratch);
            let (p_r, c_r) = plan_subframe(&self.ch_bufs[1], self.bits, &mut self.folded_scratch);
            let (p_m, c_m) = plan_subframe(&self.mid_buf, self.bits, &mut self.folded_scratch);
            let (p_s, c_s) = plan_subframe(&self.side_buf, self.bits + 1, &mut self.folded_scratch);
            let c_ind = c_l + c_r;
            let c_ls = c_l + c_s;
            let c_rs = c_s + c_r;
            let c_ms = c_m + c_s;
            let assign = if c_ms <= c_ind && c_ms <= c_ls && c_ms <= c_rs {
                0x0Au8
            } else if c_ls <= c_ind && c_ls <= c_rs {
                0x08u8
            } else if c_rs <= c_ind {
                0x09u8
            } else {
                0x01u8
            };
            self.frame.extend_from_slice(&[0xff, 0xf9, 0x70, assign << 4]);
            utf8_uint(&mut self.frame, self.total_samples);
            self.frame.extend_from_slice(&((samples - 1) as u16).to_be_bytes());
            self.frame.push(crc8(&self.frame));
            let mut writer = BitWriter::new(&mut self.frame);
            match assign {
                0x0A => {
                    write_subframe(&mut writer, &self.mid_buf, self.bits, p_m);
                    write_subframe(&mut writer, &self.side_buf, self.bits + 1, p_s);
                }
                0x08 => {
                    write_subframe(&mut writer, &self.ch_bufs[0], self.bits, p_l);
                    write_subframe(&mut writer, &self.side_buf, self.bits + 1, p_s);
                }
                0x09 => {
                    write_subframe(&mut writer, &self.side_buf, self.bits + 1, p_s);
                    write_subframe(&mut writer, &self.ch_bufs[1], self.bits, p_r);
                }
                _ => {
                    write_subframe(&mut writer, &self.ch_bufs[0], self.bits, p_l);
                    write_subframe(&mut writer, &self.ch_bufs[1], self.bits, p_r);
                }
            }
            writer.finish();
        } else {
            self.frame.extend_from_slice(&[0xff, 0xf9, 0x70, ((self.channels as u8 - 1) << 4)]);
            utf8_uint(&mut self.frame, self.total_samples);
            self.frame.extend_from_slice(&((samples - 1) as u16).to_be_bytes());
            self.frame.push(crc8(&self.frame));
            let mut plans = [SubPlan::Verbatim; 8];
            for c in 0..self.channels {
                let (plan, _) = plan_subframe(&self.ch_bufs[c], self.bits, &mut self.folded_scratch);
                plans[c] = plan;
            }
            let mut writer = BitWriter::new(&mut self.frame);
            for c in 0..self.channels {
                write_subframe(&mut writer, &self.ch_bufs[c], self.bits, plans[c]);
            }
            writer.finish();
        }
        let crc = crc16(&self.frame);
        self.frame.extend_from_slice(&crc.to_be_bytes());

        let s16 = samples as u16;
        let flen = self.frame.len() as u32;
        self.min_block = self.min_block.min(s16);
        self.max_block_seen = self.max_block_seen.max(s16);
        self.min_frame = self.min_frame.min(flen);
        self.max_frame = self.max_frame.max(flen);
        self.total_samples += samples as u64;
        self.out.extend_from_slice(&self.frame);
        true
    }
}

#[no_mangle]
pub unsafe extern "C" fn flac_open(cookie_ptr: *const u8, cookie_len: usize) -> i32 {
    if cookie_ptr.is_null() || cookie_len < 24 {
        return 0;
    }
    let cookie = slice::from_raw_parts(cookie_ptr, cookie_len);
    let Ok(info) = StreamInfo::from_cookie(cookie) else {
        return 0;
    };
    let bits = info.bit_depth();
    let channels = info.channels() as usize;
    let rate = info.sample_rate();
    let capacity = info.max_samples_per_packet() as usize;
    let max_block = info.max_frames_per_packet();
    if !matches!(bits, 16 | 20 | 24 | 32)
        || !(1..=8).contains(&channels)
        || rate == 0
        || rate > 655_350
        || capacity == 0
        || capacity > 8 * 65535
    {
        return 0;
    }
    let mut ctx = FlacCtx {
        decoder: Decoder::new(info),
        pcm: vec![0; capacity],
        repair: Vec::new(),
        frame: Vec::with_capacity(capacity * 4),
        out: Vec::new(),
        ch_bufs: (0..channels).map(|_| Vec::with_capacity(max_block as usize)).collect(),
        mid_buf: Vec::with_capacity(max_block as usize),
        side_buf: Vec::with_capacity(max_block as usize),
        folded_scratch: Vec::with_capacity(max_block as usize),
        md5_chunk: Vec::with_capacity(capacity * 4),
        md5: Md5State::new(),
        channels,
        bits,
        rate,
        max_block,
        total_samples: 0,
        min_block: u16::MAX,
        max_block_seen: 0,
        min_frame: u32::MAX,
        max_frame: 0,
    };
    let placeholder = ctx.build_streaminfo([0u8; 16]);
    ctx.out.extend_from_slice(&placeholder);
    FLAC_CTX.with(|cell| {
        *cell.borrow_mut() = Some(ctx);
    });
    1
}

#[no_mangle]
pub unsafe extern "C" fn flac_transcode_fragment(buf_ptr: *const u8, buf_len: usize) -> i32 {
    if buf_ptr.is_null() || buf_len < 8 {
        return 0;
    }
    let bytes = slice::from_raw_parts(buf_ptr, buf_len);
    FLAC_CTX.with(|cell| {
        let mut guard = cell.borrow_mut();
        let Some(ctx) = guard.as_mut() else {
            return 0;
        };
        ctx.out.clear();
        let mut pos = 0usize;
        let mut pending_moof: Option<BoxHdr> = None;
        while pos + 8 <= buf_len {
            let Some(b) = read_box_header(bytes, pos, buf_len) else {
                break;
            };
            if b.btype == *b"moof" {
                pending_moof = Some(b);
            } else if b.btype == *b"mdat" {
                if let Some(moof) = pending_moof.take() {
                    let mut mdat_cursor = b.data_start;
                    let mut mp = moof.data_start;
                    while mp + 8 <= moof.end {
                        let Some(child) = read_box_header(bytes, mp, moof.end) else {
                            break;
                        };
                        if child.btype == *b"traf" {
                            let mut default_sample_size = 0u32;
                            let mut truns: Vec<TrunData> = Vec::new();
                            let mut tp = child.data_start;
                            while tp + 8 <= child.end {
                                let Some(tb) = read_box_header(bytes, tp, child.end) else {
                                    break;
                                };
                                if tb.btype == *b"tfhd" && tb.data_start + 8 <= tb.end {
                                    let flags = read_u32(bytes, tb.data_start) & 0x00ff_ffff;
                                    let mut c = tb.data_start + 8;
                                    if (flags & 0x000001) != 0 { c += 8; }
                                    if (flags & 0x000002) != 0 { c += 4; }
                                    if (flags & 0x000008) != 0 { c += 4; }
                                    if (flags & 0x000010) != 0 && c + 4 <= tb.end {
                                        default_sample_size = read_u32(bytes, c);
                                    }
                                } else if tb.btype == *b"trun" && tb.data_start + 8 <= tb.end {
                                    let flags = read_u32(bytes, tb.data_start) & 0x00ff_ffff;
                                    let count = read_u32(bytes, tb.data_start + 4) as usize;
                                    let mut c = tb.data_start + 8;
                                    let mut has_data_offset = false;
                                    let mut data_offset = 0i32;
                                    if (flags & 0x000001) != 0 && c + 4 <= tb.end {
                                        has_data_offset = true;
                                        data_offset = read_i32(bytes, c);
                                        c += 4;
                                    }
                                    if (flags & 0x000004) != 0 { c += 4; }
                                    let has_dur = (flags & 0x000100) != 0;
                                    let has_size = (flags & 0x000200) != 0;
                                    let has_flags = (flags & 0x000400) != 0;
                                    let has_cto = (flags & 0x000800) != 0;
                                    let mut sizes = Vec::with_capacity(count);
                                    for _ in 0..count {
                                        if has_dur { c += 4; }
                                        if has_size {
                                            if c + 4 > tb.end { break; }
                                            sizes.push(read_u32(bytes, c));
                                            c += 4;
                                        } else {
                                            sizes.push(default_sample_size);
                                        }
                                        if has_flags { c += 4; }
                                        if has_cto { c += 4; }
                                    }
                                    truns.push(TrunData { has_data_offset, data_offset, sizes });
                                }
                                tp = tb.end;
                            }
                            for trun in &truns {
                                let mut cursor = mdat_cursor;
                                if trun.has_data_offset {
                                    let cand = (moof.start as i64) + (trun.data_offset as i64);
                                    if cand >= (b.data_start as i64) && cand <= (b.end as i64) {
                                        cursor = cand as usize;
                                    }
                                }
                                for &sz_u32 in &trun.sizes {
                                    let sz = sz_u32 as usize;
                                    if cursor.saturating_add(sz) > b.end {
                                        break;
                                    }
                                    if !ctx.encode_packet(&bytes[cursor..cursor + sz]) {
                                        return 0;
                                    }
                                    cursor += sz;
                                }
                                mdat_cursor = cursor;
                            }
                        }
                        mp = child.end;
                    }
                }
            }
            pos = b.end;
        }
        1
    })
}

#[no_mangle]
pub extern "C" fn flac_finish() -> i32 {
    FLAC_CTX.with(|cell| {
        let mut guard = cell.borrow_mut();
        let Some(ctx) = guard.as_mut() else {
            return 0;
        };
        let digest = ctx.md5.finalize();
        let info = ctx.build_streaminfo(digest);
        ctx.out.clear();
        ctx.out.extend_from_slice(&info);
        1
    })
}

#[no_mangle]
pub extern "C" fn flac_out_ptr() -> *const u8 {
    FLAC_CTX.with(|cell| {
        cell.borrow()
            .as_ref()
            .map_or(std::ptr::null(), |c| c.out.as_ptr())
    })
}

#[no_mangle]
pub extern "C" fn flac_out_len() -> usize {
    FLAC_CTX.with(|cell| cell.borrow().as_ref().map_or(0, |c| c.out.len()))
}

#[no_mangle]
pub extern "C" fn flac_close() {
    FLAC_CTX.with(|cell| {
        *cell.borrow_mut() = None;
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_fips197_aes128_decrypt() {
        let key: [u8; 16] = [
            0x2b, 0x7e, 0x15, 0x16, 0x28, 0xae, 0xd2, 0xa6,
            0xab, 0xf7, 0x15, 0x88, 0x09, 0xcf, 0x4f, 0x3c,
        ];
        let mut block: [u8; 16] = [
            0x39, 0x25, 0x84, 0x1d, 0x02, 0xdc, 0x09, 0xfb,
            0xdc, 0x11, 0x85, 0x97, 0x19, 0x6a, 0x0b, 0x32,
        ];
        let expected: [u8; 16] = [
            0x32, 0x43, 0xf6, 0xa8, 0x88, 0x5a, 0x30, 0x8d,
            0x31, 0x31, 0x98, 0xa2, 0xe0, 0x37, 0x07, 0x34,
        ];
        let dk = expand_decrypt_key(&key);
        decrypt_cbcs_range(&mut block, &dk, &[0u8; 16], 0, 0);
        assert_eq!(block, expected);
    }
}