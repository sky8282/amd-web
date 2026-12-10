#![allow(non_snake_case, unused_variables, unused_parens, dead_code)]

const CTX_SIZE: usize = 0x8000;
const CTX_WORDS: usize = CTX_SIZE / 4;
const STATE_SIZE: usize = 0x2000;
const ST_SIZE: usize = 2048;

const ST_SLOTS: [usize; 263] = [
    0x30, 0x40, 0x48, 0x50, 0x58, 0x5a, 0x60, 0x68, 0x70, 0x72, 0x78, 0x80, 0x88, 0x90, 0x96,
    0x98, 0xa0, 0xb0, 0xc0, 0xc8, 0xd0, 0xd8, 0xe0, 0xe8, 0xf0, 0xf8, 0x100, 0x104, 0x108,
    0x112, 0x118, 0x120, 0x130, 0x144, 0x150, 0x152, 0x158, 0x160, 0x168, 0x170, 0x178,
    0x180, 0x188, 0x190, 0x192, 0x198, 0x1a0, 0x1a8, 0x1b0, 0x1b8, 0x1c0, 0x200, 0x208,
    0x210, 0x216, 0x218, 0x220, 0x224, 0x228, 0x230, 0x232, 0x238, 0x240, 0x248, 0x250,
    0x256, 0x258, 0x260, 0x264, 0x268, 0x270, 0x280, 0x288, 0x290, 0x298, 0x2a0, 0x2a8,
    0x2b0, 0x2b8, 0x2c0, 0x2c8, 0x2d0, 0x2d8, 0x2e0, 0x2e8, 0x2f0, 0x2f8, 0x300, 0x304,
    0x308, 0x310, 0x318, 0x320, 0x328, 0x330, 0x336, 0x338, 0x340, 0x344, 0x348, 0x350,
    0x352, 0x358, 0x360, 0x368, 0x370, 0x376, 0x378, 0x380, 0x384, 0x388, 0x390, 0x392,
    0x398, 0x3b0, 0x3b8, 0x3c0, 0x3c8, 0x3d0, 0x3e0, 0x3e8, 0x3f8, 0x400, 0x408, 0x410,
    0x416, 0x418, 0x420, 0x424, 0x428, 0x430, 0x432, 0x440, 0x448, 0x450, 0x460, 0x468,
    0x470, 0x478, 0x480, 0x488, 0x490, 0x4d8, 0x4e0, 0x4e8, 0x4f0, 0x4f8, 0x500, 0x508,
    0x510, 0x512, 0x518, 0x520, 0x528, 0x530, 0x536, 0x538, 0x540, 0x548, 0x550, 0x552,
    0x558, 0x560, 0x568, 0x570, 0x576, 0x578, 0x580, 0x584, 0x588, 0x590, 0x592, 0x598,
    0x5a0, 0x5a8, 0x5b0, 0x5b8, 0x5c0, 0x5c8, 0x5d8, 0x5e8, 0x5f0, 0x5f8, 0x600, 0x608,
    0x610, 0x616, 0x618, 0x620, 0x624, 0x628, 0x638, 0x640, 0x648, 0x656, 0x658, 0x660,
    0x664, 0x668, 0x670, 0x672, 0x678, 0x680, 0x688, 0x690, 0x696, 0x698, 0x6a8, 0x6b0,
    0x6b8, 0x6c0, 0x6c8, 0x6d8, 0x6e0, 0x6e8, 0x6f0, 0x6f8, 0x700, 0x708, 0x720, 0x728,
    0x736, 0x740, 0x752, 0x760, 0x768, 0x770, 0x778, 0x780, 0x792, 0x816, 0x824, 0x872,
    0x912, 0x944, 0x952, 0x960, 0x992, 0x1040, 0x1088, 0x1328, 0x1360, 0x1368, 0x1384,
    0x1408, 0x1416, 0x1424, 0x1432, 0x1440, 0x1448, 0x1456, 0x1480, 0x1512, 0x1528,
    0x1536, 0x1552, 0x1560, 0x1568, 0x1576, 0x1632, 0x1704, 0x1720, 0x1760,
];

struct CtxTable {
    b: Box<[u8]>,
    w: Box<[u32]>,
}

struct R1Entry {
    rdx: u32,
    rcx: u32,
    rax: u32,
    r9: u32,
    rbp: u32,
}

pub struct LiteTemplate {
    ctx: CtxTable,
    st_init: Box<[u32; ST_SIZE]>,
    r1: R1Entry,
}

struct Round1Regs {
    rdi: u32,
    rsi: u32,
    rdx: u32,
    rcx: u32,
    r8: u32,
    r9: u32,
    rax: u32,
    rbx: u32,
    r10: u32,
    r11: u32,
    r12: u32,
    r13: u32,
    r14: u32,
    r15: u32,
    rbp: u32,
}

struct Round1Mid {
    rax: u32,
    r11: u32,
    r12: u32,
    r13: u32,
    r15: u32,
    r8: u32,
    r14: u32,
    rbx: u32,
    r10: u32,
    rcx: u32,
}

struct Round1Tail {
    rdi: u32,
    rsi: u32,
    rdx: u32,
    rcx: u32,
    r8: u32,
    r9: u32,
    rax: u32,
    rbx: u32,
    r10: u32,
    r11: u32,
    r12: u32,
    r13: u32,
    r14: u32,
    r15: u32,
}

struct Round2Vars {
    cp12: [u32; 3],
    v171: u32,
    v187: u32,
    v189: u32,
}

struct Round3Vals {
    pt: [(u32, u8); 16],
}

#[inline(always)]
fn t4(ctx: &CtxTable, off: usize, idx: u32) -> u32 {
    ctx.w[(off >> 2) + ((idx & 0xFF) as usize)]
}

#[inline(always)]
fn ctxb(ctx: &CtxTable, off: usize) -> u32 {
    ctx.b[off] as u32
}

impl LiteTemplate {
    pub fn from_raw(
        ctx_bytes: &[u8],
        state_bytes: &[u8],
        rcx: u32,
        rax: u32,
        rdx: u32,
        r9: u32,
        rbp: u32,
    ) -> Option<Self> {
        if ctx_bytes.len() < CTX_SIZE || state_bytes.len() < STATE_SIZE {
            return None;
        }
        let mut b = vec![0u8; CTX_SIZE].into_boxed_slice();
        b.copy_from_slice(&ctx_bytes[..CTX_SIZE]);
        let mut w = vec![0u32; CTX_WORDS].into_boxed_slice();
        for i in 0..CTX_WORDS {
            let o = i * 4;
            w[i] = u32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]]);
        }
        let mut st_vec = vec![0u32; ST_SIZE];
        for &off in &ST_SLOTS {
            if off >= ST_SIZE {
                continue;
            }
            let pos = STATE_SIZE - off;
            st_vec[off] = u32::from_le_bytes([
                state_bytes[pos],
                state_bytes[pos + 1],
                state_bytes[pos + 2],
                state_bytes[pos + 3],
            ]);
        }
        let st_init: Box<[u32; ST_SIZE]> = st_vec.into_boxed_slice().try_into().ok()?;
        Some(Self {
            ctx: CtxTable { b, w },
            st_init,
            r1: R1Entry { rdx, rcx, rax, r9, rbp },
        })
    }

    pub fn decrypt_sample(&self, sample: &mut [u8]) {
        let n = sample.len() / 16;
        if n == 0 {
            return;
        }
        let ct = &mut sample[..n * 16];
        let mut st = *self.st_init;
        let mut regs = Round1Regs {
            rdi: 0,
            rsi: 0,
            rdx: self.r1.rdx,
            rcx: self.r1.rcx,
            r8: 0,
            r9: self.r1.r9,
            rax: self.r1.rax,
            rbx: 0,
            r10: 0,
            r11: 0,
            r12: 0,
            r13: 0,
            r14: 0,
            r15: 0,
            rbp: self.r1.rbp,
        };
        for bi in 0..n {
            regs.rdi = 0x1EB2C6B4u32 ^ ((bi as u32) << 4);
            regs.rsi = 0x8u32.wrapping_add((bi as u32) << 4);
            self.decrypt_block(&mut st, & regs, ct, bi);
        }
    }

    fn decrypt_block(&self, st: &mut [u32; ST_SIZE], regs: &Round1Regs, ct: &mut [u8], bi: usize) {
        let ctx = &self.ctx;
        let mid = round1_mid(ctx, st, ct, regs);
        let r2 = round1_tail(
            ctx,
            st,
            mid.rax,
            mid.r13 & 0xFF,
            mid.r15 & 0xFF,
            mid.r8 & 0xFF,
            mid.r14 & 0xFF,
        );
        let r2v = round2_sub6400(
            ctx, st, r2.rdi, r2.rsi, r2.rdx, r2.rcx, r2.r8, r2.r9, r2.rax, r2.rbx, r2.r10,
            r2.r11, r2.r13, r2.r14, r2.r15, 0,
        );

        let cp12 = r2v.cp12;
        let r8p = cp12[2] ^ st[0x5B8] ^ cp12[1];
        let v6 = t4(ctx, 0x46a0, st[0x390] ^ 0x2B)
            ^ st[0x5F0]
            ^ t4(ctx, 0x4ac0, ((r8p >> 24) & 0xFF) ^ 0x29)
            ^ t4(ctx, 0x2ff0, ((st[0x298] >> 16) & 0xFF) ^ 0xD6);
        let v9 = t4(ctx, 0x4ac0, cp12[0])
            ^ st[0x540]
            ^ t4(ctx, 0x2ff0, ((r2v.v171 >> 16) & 0xFF) ^ 0x69);
        let v11 = t4(ctx, 0x3950, (st[0x298] & 0xFF) ^ 0x57)
            ^ st[0x538]
            ^ t4(ctx, 0x46a0, ((r8p >> 8) & 0xFF) ^ 0x2F);

        let r3v = round3_sub8000(
            ctx,
            st,
            st[0x270],
            r2v.v189,
            r8p & 0xFF,
            (r8p >> 16) & 0xFFFF,
            st[0x280],
            v6,
            (r8p >> 16) & 0xFF,
            v9,
            r2v.v187 & 0xFF,
            v11,
            r2v.v189,
        );

        let mut blk = [0u8; 16];
        reconstruct_block(&r3v.pt, &mut blk);
        ct[bi * 16..bi * 16 + 16].copy_from_slice(&blk);

        st[0x108] = st[0x180];
        st[0x220] = st[0x220].wrapping_add(0x10);
    }
}

fn reconstruct_block(pt: &[(u32, u8); 16], blk: &mut [u8; 16]) {
    let mut base = pt[0].0;
    for &(off, _) in pt {
        if off < base {
            base = off;
        }
    }
    for &(off, val) in pt {
        let idx = off.wrapping_sub(base) as usize;
        if idx < 16 {
            blk[idx] = val;
        }
    }
}

fn round1_mid(ctx: &CtxTable, st: &mut [u32; ST_SIZE], ct: &[u8], regs: &Round1Regs) -> Round1Mid {
    let rdi_2 = regs.rdi;
    let rsi_2 = regs.rsi;
    let rcx_2 = regs.rcx;
    let rax_2 = regs.rax;
    let rcx_3 = ctxb(ctx, (0x2ee0u32.wrapping_add((rcx_2 & 255u32))) as usize);
    let rcx_8 = ((rcx_3 << 16u32)) ^ 0x4D0000u32;
    let rax_6 = ((((rax_2 ^ 14u32)) << 8u32)).wrapping_sub(0x51010000u32);
    let rax_7 = rax_6 ^ 0xAEFF4300u32;
    let rax_8 = ct[(((regs.rsi & 0xFFFFF000u32)) ^ ((rsi_2 & 0xFFFu32))) as usize] as u32;
    let r10_3 = ctxb(ctx, (14573u32) as usize);
    let rax_9 = ctxb(ctx, (rax_8.wrapping_add(0x4180u32)) as usize);
    let rax_10 = r10_3 ^ rax_9;
    st[304] = rax_10;
    let rsi_7 = rdi_2 | 9u32;
    let rsi_8 = rsi_7 ^ 0x1EB2C6B4u32;
    st[344] = rsi_8;
    let rsi_9 = ct[(((regs.rsi & 0xFFFFF000u32)) ^ ((((rsi_7 ^ 0x6B4u32)) & 0xFFFu32))) as usize] as u32;
    let rbx_3 = ctxb(ctx, (rsi_9.wrapping_add(0x4180u32)) as usize);
    let rbx_4 = r10_3 ^ rbx_3;
    st[360] = rbx_4;
    let rax_15 = rax_10 << 16u32;
    let rsi_14 = rbx_4 << 8u32;
    let rax_23 = rdi_2 | 10u32;
    let rax_24 = rax_23 ^ 0x1EB2C6B4u32;
    st[424] = rax_24;
    let rax_25 = ct[(((regs.rsi & 0xFFFFF000u32)) ^ ((((rax_23 ^ 0x6B4u32)) & 0xFFFu32))) as usize] as u32;
    let rax_26 = ctxb(ctx, (rax_25.wrapping_add(0x4180u32)) as usize);
    let rax_27 = r10_3 ^ rax_26;
    st[368] = rax_27;
    let rax_32 = ((((rsi_14 ^ rax_15)) ^ r10_3)) ^ rax_26;
    let rcx_30 = st[1280];
    let rcx_31 = ctxb(ctx, (0x2ee0u32.wrapping_add((rcx_30 & 255u32))) as usize);
    let rcx_32 = rcx_31 ^ 77u32;
    let rcx_36 = ((rax_7 | rcx_8)) | rcx_32;
    let rax_36 = rax_32 << 8u32;
    let rcx_40 = rcx_36 << 8u32;
    let rdx_30 = rdi_2 | 11u32;
    let rdx_31 = rdx_30 ^ 0x1EB2C6B4u32;
    st[416] = rdx_31;
    let rdx_32 = ct[(((regs.rsi & 0xFFFFF000u32)) ^ ((((rdx_30 ^ 0x6B4u32)) & 0xFFFu32))) as usize] as u32;
    let rdx_33 = ctxb(ctx, (rdx_32.wrapping_add(0x4180u32)) as usize);
    let rdx_34 = r10_3 ^ rdx_33;
    st[384] = rdx_34;
    st[144] = rdx_34;
    let rdx_42 = st[1320];
    let rdx_43 = ctxb(ctx, (0x2ee0u32.wrapping_add((rdx_42 & 255u32))) as usize);
    st[72] = rdx_43;
    let rdx_51 = ((((((((rax_36 ^ rcx_40)) ^ r10_3)) ^ rdx_33)) ^ rdx_43)) ^ 0x73D12507u32;
    st[80] = rdx_51;
    let rax_45 = ((rdx_51 >> 8u32)) & 255u32;
    st[600] = rax_45;
    st[536] = rdx_51;
    let rax_48 = rdi_2 | 6u32;
    let rax_49 = rax_48 ^ 0x1EB2C6B0u32;
    let rax_51 = rdi_2 | 3u32;
    let r15_4 = ((rax_51 ^ 0x26D4F0D0u32)).wrapping_sub(1u32);
    let rax_54 = rdi_2 | 14u32;
    let r9_4 = ((rax_54 ^ 0x2127AA1u32)).wrapping_sub(8u32);
    let rax_57 = rdi_2 | 5u32;
    let rax_60 = ((rax_57 ^ 0x9118200u32)).wrapping_sub(1u32);
    st[176] = rax_60;
    let rax_62 = rdi_2 | 13u32;
    let rdi_6 = ((rax_62 ^ 0x2353E412u32)).wrapping_sub(1u32);
    let rax_65 = rdi_2 | 15u32;
    let r12_4 = ((rax_65 ^ 0x6DB6E3C0u32)).wrapping_sub(6u32);
    let rcx_65 = st[776];
    let rax_68 = ctxb(ctx, (0x2ee0u32.wrapping_add((rcx_65 & 255u32))) as usize);
    let rcx_69 = rdi_2 | 12u32;
    let rcx_70 = rcx_69 ^ 0x1EB2C6B0u32;
    st[448] = rcx_70;
    let rcx_71 = ct[(((regs.rsi & 0xFFFFF000u32)) ^ ((((rcx_69 ^ 0x6B0u32)) & 0xFFFu32))) as usize] as u32;
    let rcx_72 = ctxb(ctx, (rcx_71.wrapping_add(0x4180u32)) as usize);
    let rcx_73 = r10_3 ^ rcx_72;
    st[1088] = rcx_73;
    let rsi_26 = st[1672];
    let rdx_57 = ctxb(ctx, (0x2ee0u32.wrapping_add((rsi_26 & 255u32))) as usize);
    let rdi_7 = rdi_6 ^ 0x3DE122A3u32;
    st[440] = rdi_7;
    let rsi_29 = ct[(((regs.rsi & 0xFFFFF000u32)) ^ ((((rdi_6 ^ 0x2A3u32)) & 0xFFFu32))) as usize] as u32;
    let rbx_5 = ctxb(ctx, (rsi_29.wrapping_add(0x4180u32)) as usize);
    let rbx_6 = r10_3 ^ rbx_5;
    st[584] = rbx_6;
    let rcx_78 = rcx_73 << 16u32;
    let rsi_34 = rbx_6 << 8u32;
    let rsi_39 = st[1312];
    let rax_84 = ctxb(ctx, (0x2ee0u32.wrapping_add((rsi_39 & 255u32))) as usize);
    let r14_4 = rdi_2 | 4u32;
    let r14_5 = r14_4 ^ 0x1EB2C6B0u32;
    st[408] = r14_5;
    let rdx_71 = rdi_2 ^ 0x1EB2C6B4u32;
    st[120] = rdx_71;
    let rsi_45 = rdi_2 | 7u32;
    let rsi_46 = rsi_45 ^ 0x1EB2C6B0u32;
    st[608] = rsi_46;
    let r15_5 = r15_4 ^ 0x38663665u32;
    st[528] = r15_5;
    let r11_4 = rdi_2 | 1u32;
    let r11_5 = r11_4 ^ 0x1EB2C6B4u32;
    st[560] = r11_5;
    let rbx_8 = rdi_2 | 2u32;
    st[432] = rax_49;
    let rbx_9 = rbx_8 ^ 0x1EB2C6B4u32;
    st[152] = rbx_9;
    let r9_5 = r9_4 ^ 0x1CA0BC19u32;
    st[696] = r9_5;
    let rdx_72 = ct[(((regs.rsi & 0xFFFFF000u32)) ^ ((((rsi_45 ^ 0x6B0u32)) & 0xFFFu32))) as usize] as u32;
    let rdx_73 = ctxb(ctx, (rdx_72.wrapping_add(0x4180u32)) as usize);
    let rdx_74 = r10_3 ^ rdx_73;
    st[96] = rdx_74;
    let rdx_75 = ct[(((regs.rsi & 0xFFFFF000u32)) ^ ((((rax_48 ^ 0x6B0u32)) & 0xFFFu32))) as usize] as u32;
    let rdx_76 = ctxb(ctx, (rdx_75.wrapping_add(0x4180u32)) as usize);
    let rdx_77 = r10_3 ^ rdx_76;
    st[552] = rdx_77;
    let r8_4 = st[176];
    let r8_5 = r8_4 ^ 0x17A344B1u32;
    st[176] = r8_5;
    let r12_5 = r12_4 ^ 0x73042576u32;
    st[736] = r12_5;
    let rdx_78 = ct[(((regs.rsi & 0xFFFFF000u32)) ^ ((((rdi_2 ^ 0x6B4u32)) & 0xFFFu32))) as usize] as u32;
    let rdx_79 = ctxb(ctx, (rdx_78.wrapping_add(0x4180u32)) as usize);
    let rdx_80 = r10_3 ^ rdx_79;
    st[88] = rdx_80;
    let rdx_81 = ct[(((regs.rsi & 0xFFFFF000u32)) ^ ((((r15_4 ^ 0x665u32)) & 0xFFFu32))) as usize] as u32;
    let rdx_82 = ctxb(ctx, (rdx_81.wrapping_add(0x4180u32)) as usize);
    let rdx_83 = r10_3 ^ rdx_82;
    st[336] = rdx_83;
    let rdx_84 = ct[(((regs.rsi & 0xFFFFF000u32)) ^ ((((r14_4 ^ 0x6B0u32)) & 0xFFFu32))) as usize] as u32;
    let r15_6 = ctxb(ctx, (rdx_84.wrapping_add(0x4180u32)) as usize);
    let r15_7 = r10_3 ^ r15_6;
    st[568] = ((((st[568] & 0xFFFFFF00u32)) ^ r10_3)) ^ r15_6;
    let rdx_85 = ct[(((regs.rsi & 0xFFFFF000u32)) ^ ((((r11_4 ^ 0x6B4u32)) & 0xFFFu32))) as usize] as u32;
    let rdx_86 = ctxb(ctx, (rdx_85.wrapping_add(0x4180u32)) as usize);
    let rdx_87 = r10_3 ^ rdx_86;
    st[104] = rdx_87;
    let rdx_88 = ct[(((regs.rsi & 0xFFFFF000u32)) ^ ((((r9_4 ^ 0xC19u32)) & 0xFFFu32))) as usize] as u32;
    let rbx_11 = ctxb(ctx, (rdx_88.wrapping_add(0x4180u32)) as usize);
    let rbx_12 = r10_3 ^ rbx_11;
    st[576] = rbx_12;
    let rdx_89 = ct[(((regs.rsi & 0xFFFFF000u32)) ^ ((((r8_4 ^ 0x4B1u32)) & 0xFFFu32))) as usize] as u32;
    let rdx_90 = ctxb(ctx, (rdx_89.wrapping_add(0x4180u32)) as usize);
    let rdx_91 = r10_3 ^ rdx_90;
    st[512] = rdx_91;
    let rdx_92 = st[152];
    let rdx_93 = ct[(((rdx_92 & 0xFFFu32)) ^ ((regs.rsi & 0xFFFFF000u32))) as usize] as u32;
    let rdx_94 = ctxb(ctx, (rdx_93.wrapping_add(0x4180u32)) as usize);
    let rdx_95 = r10_3 ^ rdx_94;
    st[112] = rdx_95;
    let rdx_96 = ct[(((regs.rsi & 0xFFFFF000u32)) ^ ((((r12_4 ^ 0x576u32)) & 0xFFFu32))) as usize] as u32;
    let r10_4 = ctxb(ctx, (rdx_96.wrapping_add(0x4180u32)) as usize) ^ r10_3;
    st[672] = ((st[672] & 0xFFFFFF00u32)) ^ r10_4;
    let rdx_103 = ((((rsi_34 ^ rcx_78)) ^ r10_3)) ^ rbx_11;
    let rsi_60 = st[1096];
    let rcx_91 = ctxb(ctx, (0x2ee0u32.wrapping_add((rsi_60 & 255u32))) as usize);
    st[592] = rcx_91;
    let rdx_107 = rdx_103 << 8u32;
    let rcx_96 = ((((((((((rdx_57 << 8u32)) ^ ((rax_68 << 16u32)))) ^ rax_84)) << 8u32)) ^ rcx_91)) ^ 0x4D4D4D4Du32;
    let rax_102 = ((((((((((((((rdx_57 << 8u32)) ^ ((rax_68 << 16u32)))) ^ rax_84)) << 8u32)) ^ rdx_107)) ^ r10_4)) ^ rcx_91)) ^ 0x7FBB09E7u32;
    Round1Mid {
        rax: rax_102,
        r11: r11_5,
        r12: r12_5,
        r13: rdx_77,
        r15: r15_7,
        r8: rdx_91,
        r14: r10_4,
        rbx: rbx_12,
        r10: r10_4,
        rcx: rcx_96,
    }
}

fn round1_tail(
    ctx: &CtxTable,
    st: &mut [u32; ST_SIZE],
    eax: u32,
    r13: u32,
    r15: u32,
    r8: u32,
    r14: u32,
) -> Round1Tail {
    let rcx_3 = ((eax >> 8u32)) & 255u32;
    st[616] = rcx_3;
    let rcx_4 = st[760];
    let rax_4 = ctxb(ctx, (0x2ee0u32.wrapping_add((rcx_4 & 255u32))) as usize);
    let rdx_3 = st[1712];
    let rcx_8 = ctxb(ctx, (0x2ee0u32.wrapping_add((rdx_3 & 255u32))) as usize);
    let rdx_6 = r15 & 255u32;
    let rax_13 = r8 & 255u32;
    let rdx_10 = rdx_6 << 16u32;
    let rax_17 = rax_13 << 8u32;
    let rdx_17 = r13 & 255u32;
    let rdx_21 = ((rdx_17 ^ rax_17)) ^ rdx_10;
    let rsi_3 = st[1128];
    let rax_26 = ctxb(ctx, (0x2ee0u32.wrapping_add((rsi_3 & 255u32))) as usize);
    let rsi_4 = st[1288];
    let r8_2 = ctxb(ctx, (0x2ee0u32.wrapping_add((rsi_4 & 255u32))) as usize);
    let rdx_25 = rdx_21 << 8u32;
    let rbx_8 = st[96] & 255u32;
    let rax_44 = ((((((rdx_25 ^ ((((((((rcx_8 << 8u32)) ^ ((rax_4 << 16u32)))) ^ rax_26)) << 8u32)))) ^ r8_2)) ^ rbx_8)) ^ 0x6B88AC52u32;
    let rcx_29 = ((rdx_17 ^ rax_26)) ^ 172u32;
    let rax_45 = st[88] & 255u32;
    let rdx_34 = st[888];
    let rsi_14 = ctxb(ctx, (0x2ee0u32.wrapping_add((rdx_34 & 255u32))) as usize);
    let rdx_35 = st[1736];
    let rdi_40 = ctxb(ctx, (0x2ee0u32.wrapping_add((rdx_35 & 255u32))) as usize);
    let rdx_38 = st[104] & 255u32;
    let rdi_46 = st[1304];
    let rsi_28 = ctxb(ctx, (0x2ee0u32.wrapping_add((rdi_46 & 255u32))) as usize);
    let rax_49 = rax_45 << 16u32;
    let rdx_42 = rdx_38 << 8u32;
    let rcx_59 = st[112] & 255u32;
    let rdx_49 = ((rdx_42 ^ rax_49)) ^ rcx_59;
    let rcx_60 = st[1680];
    let r10_2 = ctxb(ctx, (0x2ee0u32.wrapping_add((rcx_60 & 255u32))) as usize);
    let rdx_53 = rdx_49 << 8u32;
    let r8_3 = st[336] & 255u32;
    let r12_3 = eax >> 16u32;
    let r12_4 = r12_3 & 255u32;
    let rbx_10 = ((r8_2 ^ rbx_8)) ^ 77u32;
    let r12_5 = r12_4 ^ 246u32;
    let rbx_11 = t4(ctx, 14672, rbx_10);
    let rbx_12 = rbx_11 ^ t4(ctx, 12272, r12_5);
    let rax_73 = ((((((((((((((rdi_40 << 8u32)) ^ ((rsi_14 << 16u32)))) ^ rsi_28)) << 8u32)) ^ rdx_53)) ^ r10_2)) ^ r8_3)) ^ 0x29F2108Du32;
    let rsi_53 = ((rcx_59 ^ rsi_28)) ^ 16u32;
    let rax_75 = ((((((((((((rdi_40 << 8u32)) ^ ((rsi_14 << 16u32)))) ^ rsi_28)) << 8u32)) >> 24u32)) ^ ((rdx_53 >> 24u32)))) ^ 77u32;
    let rdi_55 = st[64];
    Round1Tail {
        rdi: rdi_55,
        rsi: rsi_53,
        rdx: rax_73,
        rcx: rcx_60,
        r8: r8_3,
        r9: rax_44,
        rax: rax_75,
        rbx: rbx_12,
        r10: r10_2,
        r11: eax,
        r12: r12_5,
        r13: rax_44,
        r14,
        r15: rcx_29,
    }
}

fn round2_sub6400(
    ctx: &CtxTable,
    st: &mut [u32; ST_SIZE],
    a1: u32,
    a2: u32,
    a3: u32,
    a4: u32,
    a5: u32,
    a6: u32,
    v6: u32,
    v7: u32,
    v9: u32,
    v10: u32,
    v11: u32,
    v12: u32,
    v13: u32,
    v14: u32,
) -> Round2Vars {
    let cp12: [u32; 3];
    let v14_2 = t4(ctx, 19136, v6) ^ v7;
    let v15 = ((((st[1568] ^ t4(ctx, 12272, (((((v11 >> 16u32)) & 255u32)) ^ 197u32)))) ^ t4(ctx, 18080, (a2 ^ 93u32)))) ^ t4(ctx, 19136, (((st[536] >> 24u32)) ^ 115u32));
    let v16 = ((((((st[1704] ^ t4(ctx, 12272, (((((st[80] >> 16u32)) & 255u32)) ^ 209u32)))) ^ t4(ctx, 14672, (((((a5 ^ v9)) & 255u32)) ^ 77u32)))) ^ t4(ctx, 18080, (v13 ^ 225u32)))) ^ t4(ctx, 19136, (((v10 >> 24u32)) ^ 50u32));
    st[656] = ((v16 >> 8u32)) & 255u32;
    st[80] = v16;
    let v17 = ((st[1552] ^ t4(ctx, 12272, (((((a3 >> 16u32)) & 255u32)) ^ 191u32)))) ^ t4(ctx, 19136, (((a6 >> 24u32)) ^ 38u32));
    let v18 = t4(ctx, 14672, (((((st[592] ^ v12)) & 255u32)) ^ 77u32)) ^ v15;
    st[536] = v18 & 255u32;
    st[592] = ((v18 >> 8u32)) & 255u32;
    let v19 = ctxb(ctx, (0x2ee0u32.wrapping_add((st[768] & 255u32))) as usize) ^ 77u32;
    let v20 = v19 << 16u32;
    let v21a = ctxb(ctx, (0x2ee0u32.wrapping_add((st[1648] & 255u32))) as usize) ^ 77u32;
    let v21 = v21a << 8u32;
    let v22 = ctxb(ctx, (0x2ee0u32.wrapping_add((st[1160] & 255u32))) as usize) ^ 77u32;
    let v24 = ((v21 ^ v20)) ^ v22;
    let v25 = v24 << 8u32;
    let v26 = ctxb(ctx, (0x2ee0u32.wrapping_add((st[1152] & 255u32))) as usize) ^ 77u32;
    let v28 = ((((((v25 ^ t4(ctx, 18080, (st[600] ^ 37u32)))) ^ v14_2)) ^ v26)) ^ 0x3F9C9Au32;
    let v29 = ((((((t4(ctx, 18080, (st[600] ^ 37u32)) & 255u32)) ^ (((((v25 ^ v26)) ^ 26u32)).wrapping_sub(128u32)))) ^ v14_2)) & 255u32;
    let v30 = ((((((((t4(ctx, 18080, (st[600] ^ 37u32)) & 0xFFFFu32)) ^ (((((v25 ^ v26)) ^ 0x1C9Au32)).wrapping_sub(0x8000u32)))) ^ v14_2)) >> 8u32)) & 255u32;
    let v31 = ((t4(ctx, 14672, (((((st[144] ^ st[72])) & 255u32)) ^ 77u32)) ^ t4(ctx, 18080, (st[616] ^ 68u32)))) ^ v17;
    st[72] = v31 & 255u32;
    let v32 = ((((((st[1760] ^ t4(ctx, 12272, (((((v31 >> 16u32)) & 255u32)) ^ 223u32)))) ^ t4(ctx, 14672, (((v16 & 255u32)) ^ 14u32)))) ^ t4(ctx, 18080, (v30 ^ 227u32)))) ^ t4(ctx, 19136, (((v18 >> 24u32)) ^ 84u32));
    let v33 = ((((st[1560] ^ t4(ctx, 12272, (((((v18 >> 16u32)) & 255u32)) ^ 85u32)))) ^ t4(ctx, 18080, (((((v31 >> 8u32)) & 255u32)) ^ 89u32)))) ^ t4(ctx, 19136, (((v16 >> 24u32)) ^ 58u32));
    st[144] = v32 & 255u32;
    let v35 = ((v32 >> 8u32)) & 255u32;
    st[648] = v32;
    let v36 = t4(ctx, 14672, (v29 ^ 40u32)) ^ v33;
    st[616] = v36 & 255u32;
    let v37 = ((((st[1720] ^ t4(ctx, 12272, (((((v28 >> 16u32)) & 255u32)) ^ 41u32)))) ^ t4(ctx, 18080, (st[656] ^ 143u32)))) ^ t4(ctx, 19136, (((v31 >> 24u32)) ^ 23u32));
    let v38 = ctxb(ctx, (0x2ee0u32.wrapping_add((st[704] & 255u32))) as usize) ^ 77u32;
    let v39 = ctxb(ctx, (0x2ee0u32.wrapping_add((st[1688] & 255u32))) as usize) ^ 77u32;
    let v40 = v38 << 16u32;
    let v41 = v39 << 8u32;
    let v43a = ctxb(ctx, (0x2ee0u32.wrapping_add((st[1120] & 255u32))) as usize) ^ 77u32;
    let v43 = ((v41 ^ v40)) ^ v43a;
    let v45 = ctxb(ctx, (0x2ee0u32.wrapping_add((st[1248] & 255u32))) as usize) ^ 77u32;
    let v47 = t4(ctx, 14672, (st[536] ^ 101u32)) ^ v37;
    let v48 = ((((((((((((v43 << 8u32)) ^ t4(ctx, 12272, (((((st[80] >> 16u32)) & 255u32)) ^ 188u32)))) ^ t4(ctx, 14672, (st[72] ^ 245u32)))) ^ t4(ctx, 18080, (st[592] ^ 203u32)))) ^ t4(ctx, 19136, (((v28 >> 24u32)) ^ 107u32)))) ^ v45)) ^ 0x4B35704Fu32;
    let v49 = v48 & 255u32;
    let v50 = ((v48 >> 8u32)) & 255u32;
    let v51 = ((v48 >> 16u32)) & 255u32;
    st[72] = ((st[1632] ^ t4(ctx, 18080, (((((v36 >> 8u32)) & 255u32)) ^ 132u32)))) ^ t4(ctx, 19136, (((v47 >> 24u32)) ^ 91u32));
    let v52 = ctxb(ctx, (0x2ee0u32.wrapping_add((st[880] & 255u32))) as usize) ^ 77u32;
    let v53 = ctxb(ctx, (0x2ee0u32.wrapping_add((st[1752] & 255u32))) as usize) ^ 77u32;
    let v54 = v52 << 16u32;
    let v55 = v53 << 8u32;
    let v57a = ctxb(ctx, (0x2ee0u32.wrapping_add((st[1136] & 255u32))) as usize) ^ 77u32;
    let v57 = ((v55 ^ v54)) ^ v57a;
    let v58 = v57 << 8u32;
    let v59a = ctxb(ctx, (0x2ee0u32.wrapping_add((st[1256] & 255u32))) as usize) ^ 77u32;
    let v62 = ((((((((v58 ^ t4(ctx, 12272, (((((v36 >> 16u32)) & 255u32)) ^ 4u32)))) ^ t4(ctx, 14672, (((v47 & 255u32)) ^ 125u32)))) ^ t4(ctx, 19136, (((v48 >> 24u32)) ^ 32u32)))) ^ v59a)) ^ 0xE982105u32;
    let v63 = ((v47 >> 8u32)) & 255u32;
    let v64 = ((st[1416] ^ t4(ctx, 12272, (((((v47 >> 16u32)) & 255u32)) ^ 209u32)))) ^ t4(ctx, 19136, (((v32 >> 24u32)) ^ 84u32));
    let v65 = t4(ctx, 18080, (v35 ^ 13u32)) ^ v62;
    let v66 = v65 & 255u32;
    st[600] = ((v65 >> 8u32)) & 255u32;
    let v67 = ((((((st[1384] ^ t4(ctx, 12272, (((((st[648] >> 16u32)) & 255u32)) ^ 239u32)))) ^ t4(ctx, 14672, (v49 ^ 253u32)))) ^ t4(ctx, 18080, (v63 ^ 216u32)))) ^ t4(ctx, 19136, (((v36 >> 24u32)) ^ 60u32));
    let v68 = ctxb(ctx, (0x2ee0u32.wrapping_add((st[1728] & 255u32))) as usize) ^ 77u32;
    let v69a = ctxb(ctx, (0x2ee0u32.wrapping_add((st[688] & 255u32))) as usize) ^ 77u32;
    let v69 = v69a << 16u32;
    let v70 = v68 << 8u32;
    let v73 = ctxb(ctx, (0x2ee0u32.wrapping_add((st[1104] & 255u32))) as usize) ^ 77u32;
    let v74 = ((v70 ^ v69)) ^ v73;
    let v75 = v74 << 8u32;
    let v76a = ctxb(ctx, (0x2ee0u32.wrapping_add((st[1144] & 255u32))) as usize) ^ 77u32;
    let v77 = ((t4(ctx, 14672, (st[616] ^ 50u32)) ^ t4(ctx, 18080, (v50 ^ 15u32)))) ^ v64;
    let v78 = ((st[72] ^ t4(ctx, 12272, (v51 ^ 35u32)))) ^ t4(ctx, 14672, (st[144] ^ 178u32));
    let v79 = ((((((((((v75 ^ t4(ctx, 12272, (((((v67 >> 16u32)) & 255u32)) ^ 42u32)))) ^ t4(ctx, 14672, (((v78 & 255u32)) ^ 80u32)))) ^ t4(ctx, 18080, (((((v77 >> 8u32)) & 255u32)) ^ 147u32)))) ^ t4(ctx, 19136, (((v65 >> 24u32)) ^ 101u32)))) ^ v76a)) ^ 0x767BE3DAu32;
    let v80 = v77 & 255u32;
    let v82 = ((((st[1512] ^ t4(ctx, 12272, (((((v77 >> 16u32)) & 255u32)) ^ 136u32)))) ^ t4(ctx, 18080, (((((v78 >> 8u32)) & 255u32)) ^ 139u32)))) ^ t4(ctx, 19136, (((v67 >> 24u32)) ^ 73u32));
    let v83 = ((st[1536] ^ t4(ctx, 12272, (((((v65 >> 16u32)) & 255u32)) ^ 142u32)))) ^ t4(ctx, 19136, (((v78 >> 24u32)) ^ 110u32));
    st[680] = v79;
    st[536] = v79 & 255u32;
    st[72] = ((v79 >> 8u32)) & 255u32;
    st[80] = v79;
    let v84 = t4(ctx, 18080, (((((v67 >> 8u32)) & 255u32)) ^ 237u32)) ^ v83;
    let v85 = t4(ctx, 14672, (v66 ^ 183u32)) ^ v82;
    let v86 = ((v78 >> 16u32)) & 255u32;
    let v87 = ((((st[1480] ^ t4(ctx, 14672, (((v67 & 255u32)) ^ 111u32)))) ^ t4(ctx, 18080, (st[600] ^ 94u32)))) ^ t4(ctx, 19136, (((v77 >> 24u32)) ^ 83u32));
    let v88 = ((v85 >> 16u32)) & 255u32;
    st[720] = v85 & 255u32;
    st[624] = ((v85 >> 8u32)) & 255u32;
    st[144] = v85;
    let v89 = t4(ctx, 14672, (v80 ^ 13u32)) ^ v84;
    let v90 = t4(ctx, 12272, (v86 ^ 250u32)) ^ v87;
    st[616] = v90 & 255u32;
    st[648] = ((v90 >> 8u32)) & 255u32;
    st[640] = v89 & 255u32;
    st[656] = ((v89 >> 8u32)) & 255u32;
    let v92 = ctxb(ctx, (0x2ee0u32.wrapping_add((st[1664] & 255u32))) as usize) ^ 77u32;
    let v93a = ctxb(ctx, (0x2ee0u32.wrapping_add((st[848] & 255u32))) as usize) ^ 77u32;
    let v93 = v93a << 16u32;
    let v94 = v92 << 8u32;
    let v85lo = ctxb(ctx, (0x2ee0u32.wrapping_add((st[976] & 255u32))) as usize) ^ 77u32;
    let v97 = ctxb(ctx, (0x2ee0u32.wrapping_add((st[832] & 255u32))) as usize) ^ 77u32;
    let v98 = ((v94 ^ v93)) ^ v97;
    let v99 = v98 << 8u32;
    let v100a = ctxb(ctx, (0x2ee0u32.wrapping_add((st[744] & 255u32))) as usize) ^ 77u32;
    let v101 = t4(ctx, 12272, (((((v89 >> 16u32)) & 255u32)) ^ 117u32));
    let v102 = v101 & 1u32;
    let v104 = ((v102 ^ 0xFFFFFFFEu32)).wrapping_add(0x2C2A63E0u32);
    let X = ctxb(ctx, (0x2ee0u32.wrapping_add((st[968] & 255u32))) as usize);
    st[600] = ((((X >> 7u32)) << 7u32)) | ((X ^ 77u32));
    st[592] = ((((v85lo ^ 107u32)) << 16u32)).wrapping_sub(0x6B0000u32);
    let v85_2 = st[80] >> 24u32;
    let v105 = st[680] >> 16u32;
    st[144] = ((st[144] >> 24u32)) ^ 84u32;
    st[80] = v85_2 ^ 29u32;
    st[72] = st[72] ^ 156u32;
    st[680] = ((((v90 >> 16u32)) & 255u32)) ^ 19u32;
    let v106 = ((v89 >> 24u32)) ^ 30u32;
    let v107 = ((st[1592] ^ t4(ctx, 19136, (((v90 >> 24u32)) ^ 44u32)))) ^ 0x4CAEE99Au32;
    let v109 = (1u32.wrapping_sub(v102)) & v107;
    let mut v110 = 0x2C2A63E0u32.wrapping_sub(v102);
    if v109 != ((((v109 & 0x700AC381u32)) << 1u32)) {
        v110 = v104;
    }
    let v111 = ((((st[1544] ^ t4(ctx, 12272, (((v105 & 255u32)) ^ 109u32)))) ^ t4(ctx, 18080, (st[624] ^ 93u32)))) ^ t4(ctx, 19136, v106);
    let v112 = ((((((((v99 ^ t4(ctx, 12272, (v88 ^ 141u32)))) ^ t4(ctx, 14672, (st[640] ^ 178u32)))) ^ t4(ctx, 19136, st[80]))) ^ v100a)) ^ 0x5E27D07Au32;
    let v113 = ((((((((v101 & 0xFFFFFFFEu32)) ^ (((v107.wrapping_add(v110)).wrapping_sub((((((v107 << 1u32)).wrapping_add((v110 << 1u32))).wrapping_sub(0x5854C7BEu32)) & 0xD1231AA6u32))).wrapping_add(0x3C672974u32)))) ^ t4(ctx, 14672, (st[720] ^ 172u32)))) ^ t4(ctx, 18080, st[72]))) ^ 0xEC2C248u32;
    st[80] = ((v113 >> 8u32)) & 255u32;
    let v115 = t4(ctx, 18080, (st[648] ^ 176u32)) ^ v112;
    let v116 = t4(ctx, 14672, (st[616] ^ 25u32)) ^ v111;
    let v117 = ((st[1368] ^ t4(ctx, 12272, st[680]))) ^ t4(ctx, 19136, st[144]);
    let v118 = v116 & 255u32;
    st[72] = v116;
    st[648] = ((v116 >> 8u32)) & 255u32;
    let v119 = ((t4(ctx, 14672, (st[536] ^ 104u32)) ^ t4(ctx, 18080, (st[656] ^ 123u32)))) ^ v117;
    st[656] = ((v115 >> 8u32)) & 255u32;
    let v121 = ((((((st[1432] ^ t4(ctx, 12272, (((((v115 >> 16u32)) & 255u32)) ^ 49u32)))) ^ t4(ctx, 14672, (((v113 & 255u32)) ^ 206u32)))) ^ t4(ctx, 18080, (((((v119 >> 8u32)) & 255u32)) ^ 162u32)))) ^ t4(ctx, 19136, (((v116 >> 24u32)) ^ 91u32));
    let v122 = ((st[1392] ^ t4(ctx, 12272, (((((v113 >> 16u32)) & 255u32)) ^ 14u32)))) ^ t4(ctx, 19136, (((v119 >> 24u32)) ^ 15u32));
    st[144] = v121;
    let v123 = v121 & 255u32;
    let v124 = ((v121 >> 8u32)) & 255u32;
    st[616] = v121;
    let v125 = ((t4(ctx, 14672, (((v115 & 255u32)) ^ 200u32)) ^ t4(ctx, 18080, (st[648] ^ 147u32)))) ^ v122;
    st[536] = v125 & 255u32;
    let v126 = ((v125 >> 16u32)) & 255u32;
    st[680] = ((v125 >> 8u32)) & 255u32;
    let v121_2 = ctxb(ctx, (0x2ee0u32.wrapping_add((st[1640] & 255u32))) as usize) ^ 77u32;
    let v128 = (st[592].wrapping_add(0x1F6B0000u32)) ^ 0x1F6B0000u32;
    let v121_3 = v121_2 << 8u32;
    let v129 = ctxb(ctx, (0x2ee0u32.wrapping_add((st[784] & 255u32))) as usize) ^ 77u32;
    let v130 = ((v121_3 | v129)) | (((((v128 ^ 0xCC30000u32)).wrapping_add(0xA219u32)) ^ 0xCC3A219u32));
    let v131 = v130 << 8u32;
    let v132a = ctxb(ctx, (0x2ee0u32.wrapping_add((st[1048] & 255u32))) as usize) ^ 77u32;
    let v133 = ((((((((((v131 ^ t4(ctx, 12272, (((((v119 >> 16u32)) & 255u32)) ^ 68u32)))) ^ t4(ctx, 14672, (v118 ^ 53u32)))) ^ t4(ctx, 18080, (st[80] ^ 195u32)))) ^ t4(ctx, 19136, (((v115 >> 24u32)) ^ 53u32)))) ^ v132a)) ^ 0x73A6AD9Du32;
    st[640] = ((v133 >> 8u32)) & 255u32;
    let v134 = ((((((st[1624] ^ t4(ctx, 12272, (((((st[72] >> 16u32)) & 255u32)) ^ 23u32)))) ^ t4(ctx, 14672, (((v119 & 255u32)) ^ 157u32)))) ^ t4(ctx, 18080, (st[656] ^ 175u32)))) ^ t4(ctx, 19136, (((v113 >> 24u32)) ^ 107u32));
    let v135 = ((t4(ctx, 14672, (((v133 & 255u32)) ^ 47u32)) ^ t4(ctx, 18080, (v124 ^ 22u32)))) ^ t4(ctx, 19136, (((v125 >> 24u32)) ^ 58u32));
    st[656] = v135;
    let v121_5 = t4(ctx, 12272, (((((v134 >> 16u32)) & 255u32)) ^ 223u32));
    st[592] = v121_5;
    let v136 = ((st[1528] ^ v121_5)) ^ v135;
    st[72] = v136;
    st[648] = v136 & 255u32;
    st[728] = ((v136 >> 8u32)) & 255u32;
    st[720] = v136;
    let v121_6 = ctxb(ctx, (0x2ee0u32.wrapping_add((st[856] & 255u32))) as usize) ^ 77u32;
    let v137 = ctxb(ctx, (0x2ee0u32.wrapping_add((st[1656] & 255u32))) as usize) ^ 77u32;
    let v121_7 = v121_6 << 16u32;
    let v138 = v137 << 8u32;
    let v140 = ctxb(ctx, (0x2ee0u32.wrapping_add((st[864] & 255u32))) as usize) ^ 77u32;
    let v141 = ((v138 ^ v121_7)) ^ v140;
    let v142 = v141 << 8u32;
    let v143 = ctxb(ctx, (0x2ee0u32.wrapping_add((st[808] & 255u32))) as usize) ^ 77u32;
    let v145 = ((((t4(ctx, 12272, (v126 ^ 118u32)) ^ t4(ctx, 14672, (v123 ^ 108u32)))) ^ t4(ctx, 18080, (((((v134 >> 8u32)) & 255u32)) ^ 109u32)))) ^ t4(ctx, 19136, (((v133 >> 24u32)) ^ 24u32));
    st[752] = v145;
    let v121_10 = ((((v142 ^ v143)) ^ v145)) ^ 0x6F83A9D4u32;
    st[816] = v121_10;
    st[624] = (((((((v142 ^ v143)) ^ 84u32)).wrapping_sub(128u32)) ^ v145)) & 255u32;
    st[792] = (((((((((v142 ^ v143)) ^ 0x29D4u32)).wrapping_sub(0x8000u32)) ^ v145)) >> 8u32)) & 255u32;
    st[80] = v121_10;
    let v146 = t4(ctx, 18080, (st[680] ^ 155u32));
    let v147 = t4(ctx, 18080, (st[640] ^ 210u32));
    let v121_11 = ((st[600] & 255u32)) << 16u32;
    let v148a = ctxb(ctx, (0x2ee0u32.wrapping_add((st[1768] & 255u32))) as usize) ^ 77u32;
    let v148 = v148a << 8u32;
    let v150 = ctxb(ctx, (0x2ee0u32.wrapping_add((st[800] & 255u32))) as usize) ^ 77u32;
    let v151 = ((v148 ^ v121_11)) ^ v150;
    let v152 = ((ctxb(ctx, (0x2ee0u32.wrapping_add((st[920] & 255u32))) as usize) ^ 19u32)).wrapping_sub(94u32);
    let v153 = ctxb(ctx, (0x2ee0u32.wrapping_add((st[1056] & 255u32))) as usize) ^ 77u32;
    let v155 = t4(ctx, 12272, (((((st[144] >> 16u32)) & 255u32)) ^ 191u32)) ^ t4(ctx, 19136, (((v134 >> 24u32)) ^ 24u32));
    let v156 = ((t4(ctx, 12272, (((((v133 >> 16u32)) & 255u32)) ^ 176u32)) ^ t4(ctx, 14672, (((v134 & 255u32)) ^ 128u32)))) ^ t4(ctx, 19136, (((st[616] >> 24u32)) ^ 7u32));
    let v158 = ((st[1360] ^ v146)) ^ v156;
    st[144] = v158;
    let v159 = ((st[1456] ^ v146)) ^ v156;
    let v121_13 = ((st[1440] ^ v147)) ^ v155;
    let v160 = v147 & 0x4000000u32;
    let v161 = st[1408] ^ v155;
    let v162 = v160 & ((v161 ^ 0x40000000u32));
    st[600] = v152 << 16u32;
    let v163 = st[536] ^ 254u32;
    st[872] = ((((v153 ^ 136u32)) << 16u32)).wrapping_sub(0x880000u32);
    let v164 = v151 << 8u32;
    let v165 = t4(ctx, 14672, v163);
    st[616] = v165;
    let v166 = st[720] >> 16u32;
    st[72] = ((st[72] >> 24u32)) ^ 17u32;
    let v167 = v121_13 ^ v165;
    st[824] = ((v158 >> 24u32)) ^ 30u32;
    st[80] = st[80] >> 16u32;
    st[944] = st[144] >> 16u32;
    let v169 = v162 == ((v162 << 1u32));
    let mut v170 = v160.wrapping_add(0x749E7A7u32);
    if !v169 {
        v170 = 0x749E7A7u32.wrapping_sub(v160);
    }
    st[640] = v159;
    st[536] = v159 & 255u32;
    st[912] = ((v159 >> 8u32)) & 255u32;
    let v171 = ((((((v147 & 0xFBFFFFFFu32)) ^ (((v170.wrapping_add((v161 ^ 0x439AFBDBu32))).wrapping_sub((((((v170 << 1u32)).wrapping_add((((v161 ^ 0x439AFBDBu32)) << 1u32))).wrapping_sub(0xE93CF4Eu32)) & 0x9298E69Cu32))).wrapping_add(0x42028BA7u32)))) ^ st[616])) ^ 0x5B24BB10u32;
    st[720] = ((((((st[616] & 255u32)) ^ (((((v147 & 0xFBFFFFFFu32)) ^ 0x51C08C90u32)).wrapping_sub(128u32)))) ^ (((v170.wrapping_add((v161 ^ 219u32))).wrapping_sub((((((v170 << 1u32)).wrapping_add((((v161 ^ 219u32)) << 1u32))).wrapping_sub(78u32)) & 156u32))).wrapping_sub(89u32)))) & 255u32;
    st[664] = v167;
    st[616] = ((v167 >> 8u32)) & 255u32;
    let v172 = st[144];
    let v173 = ((((t4(ctx, 12272, (((v166 & 255u32)) ^ 245u32)) ^ t4(ctx, 14672, (((v172 & 255u32)) ^ 58u32)))) ^ t4(ctx, 18080, (((((v171 >> 8u32)) & 255u32)) ^ 138u32)))) ^ t4(ctx, 19136, (((st[816] >> 24u32)) ^ 4u32));
    st[816] = ((v172 >> 8u32)) & 255u32;
    let v174 = ctxb(ctx, (0x2ee0u32.wrapping_add((st[904] & 255u32))) as usize) ^ 77u32;
    let v176 = ((((v164 ^ st[752])) ^ v174)) ^ 0x520EDFF7u32;
    st[752] = v176;
    st[960] = v176 & 255u32;
    st[680] = v176;
    st[952] = ((v176 >> 8u32)) & 255u32;
    st[144] = ((st[1576] ^ t4(ctx, 18080, (st[728] ^ 23u32)))) ^ t4(ctx, 19136, st[824]);
    cp12 = [st[72], st[592], st[656]];
    let v177 = ctxb(ctx, (0x2ee0u32.wrapping_add((st[1784] & 255u32))) as usize) ^ 77u32;
    let v178 = (st[872].wrapping_add(0x3880000u32)) ^ 0x3880000u32;
    let v179 = v177 << 8u32;
    let v181 = ctxb(ctx, (0x2ee0u32.wrapping_add((st[1168] & 255u32))) as usize) ^ 77u32;
    let v182 = ((v179 | v181)) | (((((v178 ^ 0x2F6F0000u32)).wrapping_add(0x1615u32)) ^ 0x2F6F1615u32));
    let v183 = v182 << 8u32;
    let v185 = ctxb(ctx, (0x2ee0u32.wrapping_add((st[1064] & 255u32))) as usize) ^ 77u32;
    let v187 = ((((v183 ^ v173)) ^ v185)) ^ 0x176239CEu32;
    let v188 = ((((st[1328] ^ t4(ctx, 12272, (((st[944] & 255u32)) ^ 221u32)))) ^ t4(ctx, 18080, (st[792] ^ 214u32)))) ^ t4(ctx, 19136, (((v171 >> 24u32)) ^ 48u32));
    st[592] = v187;
    st[72] = ((((((v182 & 0xFFFFFFu32)) ^ ((v173 >> 8u32)))) ^ 57u32)) & 255u32;
    st[656] = v187;
    let v189 = t4(ctx, 14672, (st[648] ^ 220u32)) ^ v188;
    st[648] = v189 & 255u32;
    st[728] = ((v189 >> 8u32)) & 255u32;
    Round2Vars { cp12, v171, v187, v189 }
}

fn round3_sub8000(
    ctx: &CtxTable,
    st: &mut [u32; ST_SIZE],
    a2: u32,
    a3: u32,
    a4: u32,
    a5: u32,
    a6: u32,
    v6: u32,
    v8: u32,
    v9: u32,
    v10: u32,
    v11: u32,
    v12: u32,
) -> Round3Vals {
    let v13 = t4(ctx, 14672, (a2 ^ 102u32)) ^ v9;
    let v14 = t4(ctx, 14672, (st[960] ^ 69u32)) ^ v6;
    st[624] = v14;
    st[960] = v14 & 255u32;
    st[912] = ((v14 >> 8u32)) & 255u32;
    let v16 = t4(ctx, 18080, (st[816] ^ 193u32)) ^ v13;
    let v17 = ((((((st[1448] ^ t4(ctx, 12272, (((((a6 >> 16u32)) & 255u32)) ^ 57u32)))) ^ t4(ctx, 14672, (a4 ^ 147u32)))) ^ t4(ctx, 18080, (st[952] ^ 160u32)))) ^ t4(ctx, 19136, (((st[664] >> 24u32)) ^ 94u32));
    let v18 = ((st[144] ^ t4(ctx, 12272, (((st[80] & 255u32)) ^ 149u32)))) ^ t4(ctx, 14672, (st[720] ^ 223u32));
    st[144] = v18;
    let v19 = ((((st[216] ^ t4(ctx, 12272, (((((v18 >> 16u32)) & 255u32)) ^ 117u32)))) ^ t4(ctx, 18080, (st[72] ^ 70u32)))) ^ t4(ctx, 19136, (((a3 >> 24u32)) ^ 84u32));
    let v20 = ((((((st[200] ^ t4(ctx, 12272, (((((v12 >> 16u32)) & 255u32)) ^ 196u32)))) ^ t4(ctx, 14672, (v10 ^ 124u32)))) ^ t4(ctx, 18080, (((((st[144] >> 8u32)) & 255u32)) ^ 173u32)))) ^ t4(ctx, 19136, (((v16 >> 24u32)) ^ 21u32));
    let v21 = ((t4(ctx, 12272, (((((st[752] >> 16u32)) & 255u32)) ^ 24u32)) ^ t4(ctx, 19136, (((st[640] >> 24u32)) ^ 47u32)))) ^ v11;
    st[80] = v21;
    st[640] = v21 & 255u32;
    let v22 = ((v21 >> 8u32)) & 255u32;
    st[664] = v16;
    let v24 = v16 & 255u32;
    st[720] = ((v16 >> 8u32)) & 255u32;
    let v25 = ctxb(ctx, (((st[1000] & 255u32)).wrapping_add(0x2EE0u32)) as usize) ^ 77u32;
    let v26 = ctxb(ctx, (((st[1776] & 255u32)).wrapping_add(0x2EE0u32)) as usize) ^ 77u32;
    let v27 = v25 << 16u32;
    let v28 = v26 << 8u32;
    let v30e = ctxb(ctx, (((st[1264] & 255u32)).wrapping_add(0x2EE0u32)) as usize) ^ 77u32;
    let v30 = ((v28 ^ v27)) ^ v30e;
    let v31 = v30 << 8u32;
    let v32 = ctxb(ctx, (((st[1272] & 255u32)).wrapping_add(0x2EE0u32)) as usize) ^ 77u32;
    let v34 = ((((((((((v31 ^ t4(ctx, 12272, (v8 ^ 132u32)))) ^ t4(ctx, 14672, (st[536] ^ 79u32)))) ^ t4(ctx, 18080, (st[616] ^ 164u32)))) ^ t4(ctx, 19136, (((st[680] >> 24u32)) ^ 57u32)))) ^ v32)) ^ 0x60E5E5A6u32;
    let inner = (((((((((((((v31 ^ v32)) ^ 38u32)).wrapping_sub(128u32)) & 255u32)) ^ ((t4(ctx, 12272, (v8 ^ 132u32)) & 255u32)))) ^ ((t4(ctx, 14672, (st[536] ^ 79u32)) & 255u32)))) ^ ((t4(ctx, 18080, (st[616] ^ 164u32)) & 255u32)))) ^ ((t4(ctx, 19136, (((st[680] >> 24u32)) ^ 57u32)) & 255u32));
    st[72] = ((((((st[200] ^ t4(ctx, 12272, (((((v17 >> 16u32)) & 255u32)) ^ 215u32)))) ^ t4(ctx, 14672, (inner ^ 20u32)))) ^ t4(ctx, 18080, (v22 ^ 181u32)))) ^ t4(ctx, 19136, (((v14 >> 24u32)) ^ 93u32));
    let v35 = st[1424];
    let v36 = st[144] & 255u32;
    let v37 = st[144];
    st[144] = ((((t4(ctx, 12272, (((((v34 >> 16u32)) & 255u32)) ^ 243u32)) ^ t4(ctx, 18080, (st[912] ^ 39u32)))) ^ t4(ctx, 19136, (((v21 >> 24u32)) ^ 13u32)))) ^ v35;
    let v38 = t4(ctx, 14672, (st[960] ^ 200u32)) ^ t4(ctx, 18080, (((((v34 >> 8u32)) & 255u32)) ^ 154u32));
    let v39 = ((t4(ctx, 12272, (((((st[656] >> 16u32)) & 255u32)) ^ 116u32)) ^ t4(ctx, 19136, (((v37 >> 24u32)) ^ 93u32)))) ^ v35;
    let v40 = v17 & 255u32;
    let v41 = ((v17 >> 8u32)) & 255u32;
    let v43 = (st[600].wrapping_sub(0x26A20000u32)) ^ 0xD95E0000u32;
    let v44_ = ctxb(ctx, (((st[1800] & 255u32)).wrapping_add(0x2EE0u32)) as usize) ^ 77u32;
    let v44 = v44_ << 8u32;
    let v46 = ctxb(ctx, (((st[1024] & 255u32)).wrapping_add(0x2EE0u32)) as usize) ^ 77u32;
    let v47 = ((v44 | v46)) | (((((v43 ^ 0x134D0000u32)).wrapping_add(0x894Cu32)) ^ 0x134D894Cu32));
    let v48 = v47 << 8u32;
    let v50 = ctxb(ctx, (((st[896] & 255u32)).wrapping_add(0x2EE0u32)) as usize) ^ 77u32;
    let v53 = ((((((((v48 ^ t4(ctx, 14672, (v36 ^ 246u32)))) ^ t4(ctx, 18080, (st[728] ^ 124u32)))) ^ t4(ctx, 19136, (((st[592] >> 24u32)) ^ 124u32)))) ^ v50)) ^ 0x66DF5819u32;
    let v54 = ((((((((v48 ^ t4(ctx, 12272, (((((st[624] >> 16u32)) & 255u32)) ^ 239u32)))) ^ t4(ctx, 18080, (v41 ^ 251u32)))) ^ t4(ctx, 19136, (((v34 >> 24u32)) ^ 11u32)))) ^ v50)) ^ 0x66DF5819u32;
    let v55 = ((st[216] ^ t4(ctx, 19136, (((v17 >> 24u32)) ^ 15u32)))) ^ 0x46AEA1u32;
    let v56 = t4(ctx, 12272, (((((st[80] >> 16u32)) & 255u32)) ^ 112u32)) ^ 0x2F5CCE55u32;
    let v58 = st[144] ^ t4(ctx, 14672, (v40 ^ 56u32));
    let v60 = t4(ctx, 14672, (v24 ^ 191u32)) ^ v19;
    let v61 = ((t4(ctx, 14672, (st[648] ^ 158u32)) ^ t4(ctx, 18080, (st[720] ^ 151u32)))) ^ v39;
    let v63 = t4(ctx, 12272, (((((st[664] >> 16u32)) & 255u32)) ^ 163u32)) ^ v53;
    let v64 = t4(ctx, 14672, (st[640] ^ 40u32)) ^ v54;
    let v65 = ((((st[72] ^ v20)) ^ 0x31D443C4u32)).wrapping_add((st[72] ^ 0x4AB8AF80u32));
    let A68 = ((((v63 ^ v64)) ^ 0x482D8CA3u32)).wrapping_add((v64 ^ 0xDC927ABu32));
    let v70 = (((0u32.wrapping_sub(((((0x5E8B473Eu32.wrapping_mul(v65)).wrapping_add(0x5E8B473Eu32.wrapping_mul((v20 ^ 0xB547507Fu32)))).wrapping_sub(0x2174B8C2u32)) & 0x54603596u32))).wrapping_sub(0x50BA5C61u32.wrapping_mul(v65))).wrapping_sub(0x50BA5C61u32.wrapping_mul((v20 ^ 0xB547507Fu32)))).wrapping_sub(0x268A4196u32);
    let C71 = ((((((((((v55.wrapping_add(v56)).wrapping_sub((((v55 & v56)) << 1u32))).wrapping_sub(((((((v55 << 1u32)).wrapping_add((v56 << 1u32))).wrapping_sub((((v55 & v56)) << 2u32))).wrapping_sub(0x80000000u32)) & 0x2492A88Cu32))).wrapping_add(0x12495446u32)) ^ v38)) ^ v60)) ^ 0xC81D1646u32)).wrapping_add((((((((v55.wrapping_add(v56)).wrapping_sub((((v55 & v56)) << 1u32))).wrapping_sub(((((((v55 << 1u32)).wrapping_add((v56 << 1u32))).wrapping_sub((((v55 & v56)) << 2u32))).wrapping_sub(0x80000000u32)) & 0x2492A88Cu32))).wrapping_add(0x12495446u32)) ^ v38)) ^ 0x304816C7u32));
    let v73 = (((0x46E2AE9Au32.wrapping_mul(((((((((v58 ^ v61)) ^ 0x686D45AEu32)).wrapping_add((v58 ^ 0x38F593EDu32))).wrapping_add((v61 ^ 0xC70A6C12u32))).wrapping_add(1u32)) & 0xDEFDFEBAu32))).wrapping_sub(((((0x46E2AE9Au32.wrapping_mul(((((((((v58 ^ v61)) ^ 0x686D45AEu32)).wrapping_add((v58 ^ 0x38F593EDu32))).wrapping_add((v61 ^ 0xC70A6C12u32))).wrapping_add(1u32)) ^ 0x5EFDFEBAu32))).wrapping_sub(0x723AA2CCu32.wrapping_mul(((((((((v58 ^ v61)) ^ 0x686D45AEu32)).wrapping_add((v58 ^ 0x38F593EDu32))).wrapping_add((v61 ^ 0xC70A6C12u32))).wrapping_add(1u32)) & 0xDEFDFEBAu32)))).wrapping_add(0x7BDE581Cu32)) & 0xDE38E6A0u32))).wrapping_sub(0x5C8EA8B3u32.wrapping_mul(((((((((v58 ^ v61)) ^ 0x686D45AEu32)).wrapping_add((v58 ^ 0x38F593EDu32))).wrapping_add((v61 ^ 0xC70A6C12u32))).wrapping_add(1u32)) ^ 0x5EFDFEBAu32)))).wrapping_sub(0x52F460A2u32);
    let v74 = ((((0x5DB1C2B7u32.wrapping_sub(0x724B610Au32.wrapping_mul((A68 & 0xF5B3FF42u32)))).wrapping_sub((((((0x1B693DECu32.wrapping_mul((A68 & 0xF5B3FF42u32))).wrapping_sub(0x724B610Au32.wrapping_mul((A68 ^ 0x75B3FF42u32)))).wrapping_sub(0x724B610Au32.wrapping_mul((v63 ^ 0xF236D854u32)))).wrapping_add(0x6CA998Au32)) & 0x3498EBE4u32))).wrapping_sub(0x3925B085u32.wrapping_mul((A68 ^ 0x75B3FF42u32)))).wrapping_sub(0x3925B085u32.wrapping_mul((v63 ^ 0xF236D854u32)))) ^ v73;
    let Q76 = ((((0x2224B987u32.wrapping_mul(C71)).wrapping_add(0x2224B987u32.wrapping_mul((v60 ^ 0xF2E4DD8Au32)))).wrapping_add((v74 ^ 0x755006A2u32))).wrapping_sub((v70 ^ 0xD5CFE534u32))).wrapping_add(0x2224B986u32);
    let v76 = ((((Q76 & 0xFF97FBB7u32)) << 1u32)).wrapping_add((Q76 ^ 0x7F97FBB7u32));
    let R77 = v73 ^ 0x6F1C7350u32;
    let v77 = (((((((((0x2224B987u32.wrapping_mul(C71)).wrapping_add(0x2224B987u32.wrapping_mul((v60 ^ 0xF2E4DD8Au32)))).wrapping_add(R77)).wrapping_sub((((((0x4449730Eu32.wrapping_mul(C71)).wrapping_add(0x4449730Eu32.wrapping_mul((v60 ^ 0xF2E4DD8Au32)))).wrapping_add((R77 << 1u32))).wrapping_add(0x4449730Eu32)) & 0xF7C8BC42u32))).wrapping_sub(0x61F6E858u32)) ^ v70)) ^ v74)) ^ 0x24844248u32;
    let S78 = v77.wrapping_add((((v70 ^ v74)) ^ 0x5F601C69u32));
    let v79 = (((v76.wrapping_sub(((((((v76 << 1u32)).wrapping_sub((((S78 & 0xDEAF75E7u32)) << 2u32))).wrapping_sub((((S78 ^ 0x5EAF75E7u32)) << 1u32))).wrapping_sub(0x41D10BA0u32)) & 0xF5AA9D60u32))).wrapping_sub((((S78 & 0xDEAF75E7u32)) << 1u32))).wrapping_sub((S78 ^ 0x5EAF75E7u32))).wrapping_add(0x59ECC8E0u32);
    let v80 = v79 ^ v64;
    st[144] = ((((((v76.wrapping_sub(((((((v76 << 1u32)).wrapping_sub((((S78 & 0xDEAF75E7u32)) << 2u32))).wrapping_sub((((S78 ^ 0x5EAF75E7u32)) << 1u32))).wrapping_add(96u32)) & 96u32))).wrapping_sub((((S78 & 0xDEAF75E7u32)) << 1u32))).wrapping_sub((S78 ^ 0x5EAF75E7u32))).wrapping_sub(32u32)) ^ v64)) & 255u32;
    st[536] = ((((((((v76.wrapping_sub(((((((v76 << 1u32)).wrapping_sub((((S78 & 0xDEAF75E7u32)) << 2u32))).wrapping_sub((((S78 ^ 0x5EAF75E7u32)) << 1u32))).wrapping_sub(0xBA0u32)) & 0x9D60u32))).wrapping_sub((((S78 & 0xDEAF75E7u32)) << 1u32))).wrapping_sub((S78 ^ 0x5EAF75E7u32))).wrapping_sub(0x3720u32)) ^ v64)) >> 8u32)) & 255u32;
    st[80] = v80;
    let V81 = v77.wrapping_add((v79 ^ 0x852AB14Fu32));
    let v81 = (V81.wrapping_sub(((((V81 << 1u32)).wrapping_add(2u32)) & 0x856BCD44u32))).wrapping_add(0x42B5E6A3u32);
    let W82 = v77.wrapping_add((v79 ^ 79u32));
    let v82 = ((((W82.wrapping_sub(((((W82 << 1u32)).wrapping_add(2u32)) & 68u32))).wrapping_sub(93u32)) ^ v58)) & 255u32;
    st[592] = ((((v81 ^ v58)) >> 8u32)) & 255u32;
    let v83 = v81 ^ v58;
    let v84 = (((((((v81 ^ 0x42B5E6A2u32)).wrapping_add((v70 ^ 0xD5CFE534u32))).wrapping_sub(((((((((((v81 ^ 0x42B5E6A2u32)) << 1u32)).wrapping_add((((v70 ^ 0xD5CFE534u32)) << 1u32))).wrapping_sub(0x4449730Eu32.wrapping_mul(C71))).wrapping_sub((v76 << 1u32))).wrapping_sub(0x4449730Eu32.wrapping_mul((v60 ^ 0xF2E4DD8Au32)))).wrapping_sub(0x45197B9Eu32)) & 0xB83FD2B4u32))).wrapping_sub(0x2224B987u32.wrapping_mul(C71))).wrapping_sub(v76)).wrapping_sub(0x2224B987u32.wrapping_mul((v60 ^ 0xF2E4DD8Au32)))).wrapping_sub(0x466CD475u32);
    let v85 = ((((((((S78 & 0xDEAF75E7u32)) << 1u32)).wrapping_add((S78 ^ 0x5EAF75E7u32))).wrapping_add((v84 ^ 0xA3E016A5u32))).wrapping_sub(((((((((S78 & 0xDEAF75E7u32)) << 2u32)).wrapping_add((((S78 ^ 0x5EAF75E7u32)) << 1u32))).wrapping_add((((v84 ^ 0xA3E016A5u32)) << 1u32))).wrapping_add(0x42A11434u32)) & 0xC3F87424u32))).wrapping_add(0x34CC42Cu32)) ^ st[72];
    st[72] = v85 & 255u32;
    st[600] = ((v85 >> 8u32)) & 255u32;
    let v86 = ((((((v55.wrapping_add(v56)).wrapping_sub((((v55 & v56)) << 1u32))).wrapping_sub(((((((v55 << 1u32)).wrapping_add((v56 << 1u32))).wrapping_sub((((v55 & v56)) << 2u32))).wrapping_sub(0x80000000u32)) & 0x2492A88Cu32))).wrapping_add(0x12495446u32)) ^ v38)) ^ v84;
    let v87 = v86 & 255u32;
    let v88 = t4(ctx, 13328, (((v80 >> 24u32)) ^ 52u32)) ^ t4(ctx, 20208, (((((v86 >> 8u32)) & 255u32)) ^ 116u32));
    let v89 = ctxb(ctx, (((st[1016] & 255u32)).wrapping_add(0x2EE0u32)) as usize) ^ 77u32;
    let v90 = v89 << 16u32;
    let v92_ = ctxb(ctx, (((st[1888] & 255u32)).wrapping_add(0x2EE0u32)) as usize) ^ 77u32;
    let v92 = v92_ << 8u32;
    let v93 = ctxb(ctx, (((st[1496] & 255u32)).wrapping_add(0x2EE0u32)) as usize) ^ 77u32;
    let v95 = ((v92 ^ v90)) ^ v93;
    let v96 = v95 << 8u32;
    let v97 = ctxb(ctx, (((st[1352] & 255u32)).wrapping_add(0x2EE0u32)) as usize) ^ 77u32;
    let t_v99_1 = t4(ctx, 15728, (((((v85 >> 16u32)) & 255u32)) ^ 253u32));
    let t_v99_2 = t4(ctx, 17040, (v82 ^ 241u32));
    let v99 = ((((((((v96 ^ t_v99_1)) ^ t_v99_2)) ^ v88)) ^ v97)) ^ 0x66D9AF56u32;
    let v82_2 = ((((((v99 >> 16u32)) & 255u32)) ^ st[400])) & 255u32;
    let v100 = ctxb(ctx, (((st[1072] & 255u32)).wrapping_add(0x2EE0u32)) as usize) ^ 77u32;
    let v101 = ctxb(ctx, (((st[1792] & 255u32)).wrapping_add(0x2EE0u32)) as usize) ^ 77u32;
    let v102 = v100 << 16u32;
    let v103 = v101 << 8u32;
    let v105a = ctxb(ctx, (((st[1400] & 255u32)).wrapping_add(0x2EE0u32)) as usize) ^ 77u32;
    let v105 = ((v103 ^ v102)) ^ v105a;
    let v106 = v105 << 8u32;
    let v108 = ctxb(ctx, (((st[1296] & 255u32)).wrapping_add(0x2EE0u32)) as usize) ^ 77u32;
    let v110 = ((((((((((v106 ^ t4(ctx, 13328, (((v83 >> 24u32)) ^ 228u32)))) ^ t4(ctx, 15728, (((((st[80] >> 16u32)) & 255u32)) ^ 160u32)))) ^ t4(ctx, 17040, (v87 ^ 122u32)))) ^ t4(ctx, 20208, (st[600] ^ 26u32)))) ^ v108)) ^ 0x14D1BB74u32;
    let v111 = ((((t4(ctx, 13328, (((v85 >> 24u32)) ^ 131u32)) ^ t4(ctx, 15728, (((((v86 >> 16u32)) & 255u32)) ^ 58u32)))) ^ t4(ctx, 17040, (st[144] ^ 224u32)))) ^ t4(ctx, 20208, (st[592] ^ 235u32));
    let v112 = ((((t4(ctx, 13328, (((v86 >> 24u32)) ^ 117u32)) ^ t4(ctx, 15728, (((((v83 >> 16u32)) & 255u32)) ^ 167u32)))) ^ t4(ctx, 17040, (st[72] ^ 31u32)))) ^ t4(ctx, 20208, (st[536] ^ 56u32));
    let pt0 = ctxb(ctx, (0x5300u32.wrapping_add((((((st[376] & 255u32)) ^ ((v99 >> 24u32)))) ^ 14u32))) as usize) ^ 118u32;
    let v113 = ctxb(ctx, (((st[1240] & 255u32)).wrapping_add(0x2EE0u32)) as usize);
    st[144] = ctxb(ctx, (((st[1472] & 255u32)).wrapping_add(0x2EE0u32)) as usize);
    let v114 = ctxb(ctx, (((st[1600] & 255u32)).wrapping_add(0x2EE0u32)) as usize);
    let v115 = ctxb(ctx, (((st[1904] & 255u32)).wrapping_add(0x2EE0u32)) as usize);
    let v116 = ctxb(ctx, (((st[1920] & 255u32)).wrapping_add(0x2EE0u32)) as usize);
    st[72] = ctxb(ctx, (((st[1376] & 255u32)).wrapping_add(0x2EE0u32)) as usize);
    let v117 = ctxb(ctx, (((st[1856] & 255u32)).wrapping_add(0x2EE0u32)) as usize);
    let v118 = ctxb(ctx, (((st[840] & 255u32)).wrapping_add(0x2EE0u32)) as usize);
    let v126 = ((((((((((((v115 << 8u32)) ^ ((v118 << 16u32)))) ^ v116)) << 8u32)) ^ v112)) ^ v117)) ^ 0x1DA80A92u32;
    let v132 = ((((v114 << 8u32)) ^ ((v113 << 16u32)))) ^ 0x4D4D00u32;
    let st48x = st[72] ^ 77u32;
    let v133 = (((((st48x ^ 175u32)).wrapping_add(0x2E7F0B00u32)) ^ 0x2E7F0BAFu32)) | v132;
    let v134 = v133 << 8u32;
    let st90x = st[144] ^ 77u32;
    let v135 = v134 | (((((st90x ^ 74u32)).wrapping_add(0x58DE3E00u32)) ^ 0x58DE3E4Au32));
    let v136 = ((v111 ^ v135)) ^ 0x59F80B3u32;
    let pt: [(u32, u8); 16] = [
        (st[120], pt0 as u8),
        (st[560], (ctxb(ctx, (0x5300u32.wrapping_add((v82_2 ^ 147u32))) as usize) ^ 118u32) as u8),
        (st[152], (ctxb(ctx, (0x5300u32.wrapping_add((((((st[280] & 255u32)) ^ ((((((((((((t_v99_1 >> 8u32)) ^ ((t_v99_2 >> 8u32)))) ^ ((v88 >> 8u32)))) ^ v93)) ^ 175u32)) & 255u32)))) ^ 35u32))) as usize) ^ 118u32) as u8),
        (st[528], (ctxb(ctx, (0x5300u32.wrapping_add((((((st[992] & 255u32)) ^ ((((((((((t_v99_1 ^ t_v99_2)) ^ v88)) ^ v97)) ^ 86u32)) & 255u32)))) ^ 44u32))) as usize) ^ 118u32) as u8),
        (st[408], (ctxb(ctx, (0x5300u32.wrapping_add((((((st[352] & 255u32)) ^ ((v110 >> 24u32)))) ^ 124u32))) as usize) ^ 118u32) as u8),
        (st[176], (ctxb(ctx, (0x5300u32.wrapping_add((((((((v110 >> 16u32)) & 255u32)) ^ ((st[392] & 255u32)))) ^ 155u32))) as usize) ^ 118u32) as u8),
        (st[432], (ctxb(ctx, (0x5300u32.wrapping_add((((((((v110 >> 8u32)) & 255u32)) ^ ((st[224] & 255u32)))) ^ 55u32))) as usize) ^ 118u32) as u8),
        (st[608], (ctxb(ctx, (0x5300u32.wrapping_add((((((st[288] & 255u32)) ^ ((v110 & 255u32)))) ^ 14u32))) as usize) ^ 118u32) as u8),
        (st[544], (ctxb(ctx, (0x5300u32.wrapping_add((((((st[256] & 255u32)) ^ ((v126 >> 24u32)))) ^ 56u32))) as usize) ^ 118u32) as u8),
        (st[344], (ctxb(ctx, (0x5300u32.wrapping_add((((((((v126 >> 16u32)) & 255u32)) ^ ((st[208] & 255u32)))) ^ 175u32))) as usize) ^ 118u32) as u8),
        (st[424], (ctxb(ctx, (0x5300u32.wrapping_add((((((st[248] & 255u32)) ^ ((((((((v112 >> 8u32)) ^ v116)) ^ 10u32)) & 255u32)))) ^ 203u32))) as usize) ^ 118u32) as u8),
        (st[416], (ctxb(ctx, (0x5300u32.wrapping_add((((((st[264] & 255u32)) ^ ((((((v112 ^ v117)) ^ 146u32)) & 255u32)))) ^ 165u32))) as usize) ^ 118u32) as u8),
        (st[448], (ctxb(ctx, (0x5300u32.wrapping_add((((((st[240] & 255u32)) ^ ((v136 >> 24u32)))) ^ 109u32))) as usize) ^ 118u32) as u8),
        (st[440], (ctxb(ctx, (0x5300u32.wrapping_add((((((((v136 >> 16u32)) & 255u32)) ^ ((st[232] & 255u32)))) ^ 213u32))) as usize) ^ 118u32) as u8),
        (st[696], (ctxb(ctx, (0x5300u32.wrapping_add((((((((v136 >> 8u32)) & 255u32)) ^ ((st[1040] & 255u32)))) ^ 12u32))) as usize) ^ 118u32) as u8),
        (st[736], (ctxb(ctx, (0x5300u32.wrapping_add((((((st[192] & 255u32)) ^ ((((((v111 ^ v135)) ^ 179u32)) & 255u32)))) ^ 201u32))) as usize) ^ 118u32) as u8),
    ];
    for (dst, src) in [
        (288usize, 96usize),
        (208, 360),
        (256, 304),
        (352, 568),
        (400, 104),
        (280, 112),
        (248, 368),
        (376, 88),
        (224, 552),
        (192, 672),
        (232, 584),
        (240, 1088),
        (392, 512),
        (1040, 576),
        (992, 336),
    ] {
        st[dst] = (st[dst] & 0xFFFFFF00u32) ^ (st[src] & 255u32);
    }
    Round3Vals { pt }
}