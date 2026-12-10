use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn process_fmp4_chunk(buffer: &[u8], header_len: usize, total_delta: f64) -> Vec<u8> {
    let mut out = buffer.to_vec();
    let len = out.len();
    let mut p = header_len;
    
    while p + 8 <= len {
        let mut b_size = u32::from_be_bytes([out[p], out[p+1], out[p+2], out[p+3]]) as usize;
        let b_type = &out[p+4..p+8];
        let mut b_hdr = 8;
        
        if b_size == 1 {
            if p + 16 > len { break; }
            let hi = u32::from_be_bytes([out[p+8], out[p+9], out[p+10], out[p+11]]) as u64;
            let lo = u32::from_be_bytes([out[p+12], out[p+13], out[p+14], out[p+15]]) as u64;
            b_size = ((hi << 32) | lo) as usize;
            b_hdr = 16;
        } else if b_size == 0 {
            b_size = len - p;
        }
        if b_size < b_hdr || p + b_size > len { break; }
        
        if b_type == b"traf" {
            let mut tp = p + b_hdr;
            while tp + 8 <= p + b_size {
                let mut t_size = u32::from_be_bytes([out[tp], out[tp+1], out[tp+2], out[tp+3]]) as usize;
                let t_type = &out[tp+4..tp+8];
                let mut t_hdr = 8;
                
                if t_size == 1 {
                    let hi = u32::from_be_bytes([out[tp+8], out[tp+9], out[tp+10], out[tp+11]]) as u64;
                    let lo = u32::from_be_bytes([out[tp+12], out[tp+13], out[tp+14], out[tp+15]]) as u64;
                    t_size = ((hi << 32) | lo) as usize;
                    t_hdr = 16;
                } else if t_size == 0 { 
                    t_size = (p + b_size) - tp; 
                }
                
                if t_type == b"tfhd" {
                    let flags = u32::from_be_bytes([out[tp+t_hdr], out[tp+t_hdr+1], out[tp+t_hdr+2], out[tp+t_hdr+3]]) & 0xFFFFFF;
                    if (flags & 0x000001) != 0 {
                        let p_offset = tp + t_hdr + 8; 
                        let hi = u32::from_be_bytes([out[p_offset], out[p_offset+1], out[p_offset+2], out[p_offset+3]]) as u64;
                        let lo = u32::from_be_bytes([out[p_offset+4], out[p_offset+5], out[p_offset+6], out[p_offset+7]]) as u64;
                        let mut val = (hi << 32) | lo;
                        
                        if total_delta > 0.0 { 
                            val += total_delta as u64; 
                        } else { 
                            val -= (-total_delta) as u64; 
                        }
                        
                        out[p_offset..p_offset+4].copy_from_slice(&((val >> 32) as u32).to_be_bytes());
                        out[p_offset+4..p_offset+8].copy_from_slice(&(val as u32).to_be_bytes());
                        
                        if (flags & 0x000002) != 0 { 
                            out[p_offset+8..p_offset+12].copy_from_slice(&1u32.to_be_bytes()); 
                        }
                    } else {
                        if (flags & 0x000002) != 0 { 
                            out[tp+t_hdr+8..tp+t_hdr+12].copy_from_slice(&1u32.to_be_bytes()); 
                        }
                    }
                }
                tp += t_size;
            }
        }
        p += b_size;
    }
    out
}