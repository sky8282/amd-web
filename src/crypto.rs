use aes::Aes128;
use cbc::Decryptor;
use cbc::cipher::{BlockDecryptMut, KeyIvInit};
use cmac::{Cmac, Mac};
use rand::rngs::OsRng;
use rand::RngCore;
use rsa::pkcs1::DecodeRsaPrivateKey;
use rsa::pss::BlindedSigningKey;
use rsa::signature::RandomizedSigner;
use rsa::{Oaep, RsaPrivateKey};
use rsa::signature::SignatureEncoding;
use sha1::Sha1;
use std::error::Error;
use base64::Engine;

pub const DEFAULT_PRIVATE_KEY_PEM: &str = "-----BEGIN RSA PRIVATE KEY-----\n\
MIIEpAIBAAKCAQEA2bO3yvFwNnIHsbDl3MTjKdDsiBWsuZWOGVxInFWAVMp+nffG\n\
YlquTKpJurEry95yprcRB3hYhvA5ghsACidcWPDEPVqqRZ7YXLevyUA+Sn2Jxpvt\n\
OcwyFHbSwruNxprWOkHCT774O4L/wJUt5x2C4iFCrJByjw0omN8u+EHdavvH7ZPn\n\
b3/EZp/cpZa9/+HOkutvBHBvaPp18F8JQhzUQ9MwLuDFTr+QLDB5+Y57Je2tNYDK\n\
xD1K+Ed5Ja0A4OKhPKIwPwPre0nt5scjLba3LSAKtKxiGqFtWO4U7Tf1YrdjJv2o\n\
9o8Sf8qcnbpzvQ4KwFqehuJnB7+W7mdJJw12PQIDAQABAoIBACE32wOMc6LbI3Fp\n\
nKljIYZv6qeZJxHqUBRukGXKZhqKC2fvNsYrMA1irn1eK2CgQL5PkLmjE18DqMLB\n\
e/AQsXagxlDWVMTqx/jdzmTW+KpFHZDAmiIHllypBN/R3oA/gBDDl/KzIQ1zn7Kz\n\
EJ4DUsVObe4G3HQXfepVo8Udx7tbB7X6wHe2kEgFyY3lPdvubik0C4t4ipSD79y7\n\
SfW7XVA5XUQmqN4U2kWM0uSwzd4BA7hqyScJsygf6KgpMWPS2xFZEZQRUpYcBH48\n\
E7YqNrrlYP3yaQ+9Jx56kKS0mvv3vUXS7AfUbU8CiHwD9I3BGwswEUueOGGVeXbx\n\
tFF8s8ECgYEA97BDcL/bt+r3qJF0dxtMB5ZngJbFx9RdsblYepVpblr2UfxnFttO\n\
PoNSKa4W36HuDsun49dkaoABJWdtZs2Hy6q+xvEgozvhMaBVE3spnWnzCT1yTMYL\n\
G02uDEl0dPiTg116bVElaswtqMXvnnpbOTMTe7Ig9sWiUW/GH9RM+N8CgYEA4QHb\n\
+OA0BfczbVQP9B+plt4mAuu4BDm4GPwq1yXOWo3Ct8Ik+HeY1hqOObpfyQMAza+E\n\
e/kP6W8vXpiElGrmiUbTXK4Rzmf+yYeOrvl3D80bFq4GtDNAIQD3jpj6zjlT+Gzw\n\
I501gRx5iPl4fSccRSdpoeri7F9ANtc6EEGFyGMCgYEAjMznWYXHGkL47BtbkIW0\n\
769BQSj0X4dKh8gsEusylugglDSeSbD7RrASGd175T7A/CorU2rTC3OesyubVlBJ\n\
/K4gaykRe5mDh1l0Y3GlE3XyEXObsSb3k1rSMOvkxsWz3X5bJR923MIaxpFWiMlX\n\
aCmvzqZQ9NceUZrvjpJ5+xMCgYAJa8KCESEcftUwZqykVA8Nug9tX+E8jA4hPa2t\n\
hG+3augUOZTCsn87t7Dsydjo2a9W7Vpmtm7sHzOkik5CyJcOeGCxKLimI8SPO5XF\n\
zbwmdTgFIxQ0x1CQETJMTityJwRVCnqjgxmSZlbQXWGmG9UbMCNEHEmUDAjsQuaz\n\
d4racQKBgQDR1Y2kalvleYGrhwcA8LTnIh0rYEfAt9YxNmTi5qDKf5QPvUP2v+WO\n\
fSB5coUqR8LBweHE5V8JgFt74fdLBqZV/k2z/dI0r+EQWmpZ2uPEC0Khk/Sb9iRD\n\
fH7at3PMusrkwZCGZ8beFEAr6icXclV08nPCNGB6WckacfzpAj8Azg==\n\
-----END RSA PRIVATE KEY-----";

pub const DEFAULT_CLIENT_ID_B64: &str = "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";

pub fn pb_encode_varint(mut val: u64) -> Vec<u8> {
    let mut out = Vec::new();
    while val > 0x7F { out.push(((val & 0x7F) | 0x80) as u8); val >>= 7; }
    out.push((val & 0x7F) as u8);
    out
}

pub fn pb_encode_varint_field(field_no: u64, val: u64) -> Vec<u8> {
    let mut out = pb_encode_varint((field_no << 3) | 0);
    out.extend(pb_encode_varint(val));
    out
}

pub fn pb_encode_bytes_field(field_no: u64, data: &[u8]) -> Vec<u8> {
    let mut out = pb_encode_varint((field_no << 3) | 2);
    out.extend(pb_encode_varint(data.len() as u64));
    out.extend_from_slice(data);
    out
}

pub fn pb_parse_fields(buf: &[u8]) -> Vec<(u64, u8, Vec<u8>)> {
    let mut fields = Vec::new(); let mut pos = 0; let n = buf.len();
    while pos < n {
        let mut tag = 0u64; let mut shift = 0;
        loop {
            if pos >= n { break; } let b = buf[pos]; pos += 1;
            tag |= ((b & 0x7F) as u64) << shift; if b & 0x80 == 0 { break; } shift += 7;
        }
        let field_no = tag >> 3; let wire_type = (tag & 0x07) as u8;
        if wire_type == 0 {
            let mut val = 0u64; let mut shift = 0;
            loop {
                if pos >= n { break; } let b = buf[pos]; pos += 1;
                val |= ((b & 0x7F) as u64) << shift; if b & 0x80 == 0 { break; } shift += 7;
            }
            fields.push((field_no, wire_type, val.to_le_bytes().to_vec()));
        } else if wire_type == 2 {
            let mut length = 0u64; let mut shift = 0;
            loop {
                if pos >= n { break; } let b = buf[pos]; pos += 1;
                length |= ((b & 0x7F) as u64) << shift; if b & 0x80 == 0 { break; } shift += 7;
            }
            if pos + length as usize <= n {
                fields.push((field_no, wire_type, buf[pos..pos + length as usize].to_vec()));
                pos += length as usize;
            } else { break; }
        } else if wire_type == 1 {
            if pos + 8 <= n { fields.push((field_no, wire_type, buf[pos..pos+8].to_vec())); pos += 8; } else { break; }
        } else if wire_type == 5 {
            if pos + 4 <= n { fields.push((field_no, wire_type, buf[pos..pos+4].to_vec())); pos += 4; } else { break; }
        } else { break; }
    }
    fields
}

pub fn crypto_rsa_sign_pss_sha1(pem: &str, data: &[u8]) -> Result<Vec<u8>, Box<dyn Error + Send + Sync>> {
    let priv_key = RsaPrivateKey::from_pkcs1_pem(pem)?;
    let signing_key = BlindedSigningKey::<Sha1>::new(priv_key);
    Ok(signing_key.sign_with_rng(&mut OsRng, data).to_vec())
}

pub fn crypto_rsa_decrypt_oaep_sha1(pem: &str, cipher: &[u8]) -> Result<Vec<u8>, Box<dyn Error + Send + Sync>> {
    let priv_key = RsaPrivateKey::from_pkcs1_pem(pem)?;
    Ok(priv_key.decrypt(Oaep::new::<Sha1>(), cipher)?)
}

pub fn crypto_aes_cmac(key: &[u8], msg: &[u8]) -> Result<Vec<u8>, Box<dyn Error + Send + Sync>> {
    let mut mac = Cmac::<Aes128>::new_from_slice(key).map_err(|e| e.to_string())?;
    mac.update(msg);
    Ok(mac.finalize().into_bytes().to_vec())
}

pub fn crypto_aes_cbc_decrypt(key: &[u8], iv: &[u8], cipher: &[u8]) -> Result<Vec<u8>, Box<dyn Error + Send + Sync>> {
    let mut buf = cipher.to_vec();
    let pt_len = Decryptor::<Aes128>::new(key.into(), iv.into())
        .decrypt_padded_mut::<cbc::cipher::block_padding::Pkcs7>(&mut buf)
        .map_err(|e| e.to_string())?
        .len();
    buf.truncate(pt_len);
    Ok(buf)
}

pub fn build_go_license_request(kid_b64: &str) -> (Vec<u8>, Vec<u8>) {
    let kid_bytes = base64::engine::general_purpose::STANDARD.decode(kid_b64).unwrap_or_default();
    let mut wv_cenc_header = pb_encode_varint_field(1, 1);
    wv_cenc_header.extend(pb_encode_bytes_field(2, &kid_bytes));
    wv_cenc_header.extend(pb_encode_bytes_field(3, b""));
    wv_cenc_header.extend(pb_encode_bytes_field(6, b""));

    let hex_chars = b"ABCDEF0123456789";
    let mut session_id = String::new();
    let mut rng = rand::thread_rng();
    for _ in 0..16 { session_id.push(hex_chars[(rng.next_u32() % 16) as usize] as char); }
    session_id.push_str("01");
    session_id.push_str("00000000000000");
    let session_id_bytes = session_id.into_bytes();

    let mut cenc_id_msg = pb_encode_bytes_field(1, &wv_cenc_header);
    cenc_id_msg.extend(pb_encode_varint_field(2, 1));
    cenc_id_msg.extend(pb_encode_bytes_field(3, &session_id_bytes));
    let content_id_msg = pb_encode_bytes_field(1, &cenc_id_msg);

    let req_time = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs();
    let nonce = rng.next_u32();

    let mut license_req_msg = pb_encode_bytes_field(1, &base64::engine::general_purpose::STANDARD.decode(DEFAULT_CLIENT_ID_B64).unwrap());
    license_req_msg.extend(pb_encode_bytes_field(2, &content_id_msg));
    license_req_msg.extend(pb_encode_varint_field(3, 1));
    license_req_msg.extend(pb_encode_varint_field(4, req_time));
    license_req_msg.extend(pb_encode_varint_field(6, 21));
    license_req_msg.extend(pb_encode_varint_field(7, nonce as u64));

    let signature = crypto_rsa_sign_pss_sha1(DEFAULT_PRIVATE_KEY_PEM, &license_req_msg).unwrap_or_default();

    let mut signed_license_req = pb_encode_varint_field(1, 1);
    signed_license_req.extend(pb_encode_bytes_field(2, &license_req_msg));
    signed_license_req.extend(pb_encode_bytes_field(3, &signature));
    
    (signed_license_req, license_req_msg)
}

pub fn parse_go_license_keys(license_req_msg: &[u8], license_resp_bytes: &[u8], target_kid_bytes: &[u8]) -> Result<String, String> {
    let mut lic_msg_bytes = Vec::new();
    let mut enc_session_key = Vec::new();
    for (fno, wtype, val) in pb_parse_fields(license_resp_bytes) {
        if fno == 2 && wtype == 2 { lic_msg_bytes = val; }
        else if fno == 4 && wtype == 2 { enc_session_key = val; }
    }
    if lic_msg_bytes.is_empty() || enc_session_key.is_empty() { return Err("License 响应缺少 Msg 或 SessionKey 字段".to_string()); }

    let session_key = crypto_rsa_decrypt_oaep_sha1(DEFAULT_PRIVATE_KEY_PEM, &enc_session_key).map_err(|e| e.to_string())?;
    let mut enc_key_data = b"\x01ENCRYPTION\x00".to_vec();
    enc_key_data.extend_from_slice(license_req_msg);
    enc_key_data.extend_from_slice(b"\x00\x00\x00\x80");
    let enc_key_cmac = crypto_aes_cmac(&session_key, &enc_key_data).map_err(|e| e.to_string())?;

    let mut fallback_key = None;
    for (fno, wtype, val) in pb_parse_fields(&lic_msg_bytes) {
        if fno == 3 && wtype == 2 {
            let mut k_id = Vec::new(); let mut k_iv = Vec::new(); let mut k_cipher = Vec::new(); let mut k_type = 1;
            for (kfno, kwtype, kval) in pb_parse_fields(&val) {
                if kfno == 1 && kwtype == 2 { k_id = kval; }
                else if kfno == 2 && kwtype == 2 { k_iv = kval; }
                else if kfno == 3 && kwtype == 2 { k_cipher = kval; }
                else if kfno == 4 && kwtype == 0 {
                    let mut b = [0u8; 8];
                    let len = kval.len().min(8);
                    b[..len].copy_from_slice(&kval[..len]);
                    k_type = u64::from_le_bytes(b);
                }
            }
            if k_type == 2 && !k_iv.is_empty() && !k_cipher.is_empty() {
                if let Ok(dec) = crypto_aes_cbc_decrypt(&enc_key_cmac, &k_iv, &k_cipher) {
                    let mut unpadded = dec.clone();
                    if let Some(&pad_len) = dec.last() {
                        if pad_len > 0 && (pad_len as usize) <= dec.len() {
                            unpadded.truncate(dec.len() - (pad_len as usize));
                        }
                    }
                    let key_hex = hex::encode(&unpadded);
                    if !target_kid_bytes.is_empty() && k_id == target_kid_bytes { return Ok(key_hex); }
                    if fallback_key.is_none() { fallback_key = Some(key_hex); }
                }
            }
        }
    }
    if let Some(fk) = fallback_key { return Ok(fk); }
    Err("未能在 License 中找到 CONTENT 类型的解密密钥".to_string())
}