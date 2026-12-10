use crate::state::AppState;
use axum::{extract::{Query, State}, response::IntoResponse, http::{StatusCode, header}};
use serde::Deserialize;
use url::Url;

#[derive(Deserialize)]
pub struct ProxyParams { 
    url: String, 
    skd: Option<String>, 
    #[serde(rename = "adamId")]
    adam_id: Option<String> 
}

#[derive(Deserialize)]
pub struct ProxySegParams { url: String, range: Option<String> }

use once_cell::sync::Lazy;
use regex::Regex;

static SKD_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"URI="(skd://[^"]+)""#).unwrap());
static URI_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"URI="([^"]+)""#).unwrap());

pub async fn proxy_m3u8(State(state): State<std::sync::Arc<AppState>>, Query(params): Query<ProxyParams>) -> impl IntoResponse {
    let t_url = params.url; 
    let f_skd = params.skd.unwrap_or_default();
    if t_url.is_empty() || t_url == "undefined" || t_url == "null" || !t_url.starts_with("http") {
        return axum::response::Response::builder().status(StatusCode::BAD_REQUEST).body(axum::body::Body::from(format!("Invalid or missing url parameter: {}", t_url))).unwrap().into_response();
    }

    let base_url = match Url::parse(&t_url) {
        Ok(u) => u,
        Err(_) => {
            return axum::response::Response::builder().status(StatusCode::BAD_REQUEST).body(axum::body::Body::from("Invalid URL format")).unwrap().into_response();
        }
    };

    let mut text = String::new();
    let cached_text = state.stream_text_cache.lock().await.get(&t_url).cloned();
    if let Some(c) = cached_text { 
        text = c; 
    } else {
        if let Ok(r) = state.api_client.get(&t_url).send().await {
            if let Ok(t) = r.text().await { 
                text = t.clone(); 
                state.stream_text_cache.lock().await.put(t_url.clone(), t); 
            }
        }
    }
    if text.is_empty() {
        return axum::response::Response::builder().status(StatusCode::BAD_GATEWAY).body(axum::body::Body::from("Upstream error")).unwrap().into_response();
    }

    let mut stream_real_skd = String::new();
    for line in text.lines() {
        if line.starts_with("#EXT-X-KEY") || line.starts_with("#EXT-X-SESSION-KEY") {
            if let Some(m_skd) = SKD_RE.captures(line) {
                if !crate::apple::is_fake_skd(&m_skd[1]) { stream_real_skd = m_skd[1].to_string(); break; }
            }
        }
    }

    let effective_skd = if !stream_real_skd.is_empty() { stream_real_skd.clone() } else { f_skd.clone() };
    let mut has_real_track_key = false;
    use std::fmt::Write;

    let mut new_lines = String::with_capacity(text.len() + 1024);
    let mut target_duration_idx = None;
    let mut has_injected_pssh = false;

    for line in text.lines() {
        if line.starts_with("#EXT-X-KEY") || line.starts_with("#EXT-X-SESSION-KEY") {
            if line.contains("URI=\"data:") || line.contains("com.microsoft.playready") || line.contains("edef8ba9-79d6-4ace-a3c8-27dcd51d21ed") { continue; }
            let orig_uri = URI_RE.captures(line).map_or(String::new(), |c| c[1].to_string());
            
            let target_skd = if crate::apple::is_fake_skd(&orig_uri) {
                if !stream_real_skd.is_empty() { orig_uri } else { has_real_track_key = true; if !effective_skd.is_empty() { effective_skd.clone() } else { orig_uri } }
            } else {
                has_real_track_key = true;
                orig_uri
            };
            
            if target_skd.starts_with("skd://linear/") && !has_injected_pssh {
                if let Some(caps) = regex::Regex::new(r#"skd://linear/([A-Fa-f0-9]{32})"#).unwrap().captures(&target_skd) {
                    let kid_hex = &caps[1];
                    if let Ok(kid_bytes) = hex::decode(kid_hex) {
                        let mut pssh = vec![
                            0x00, 0x00, 0x00, 0x32, 0x70, 0x73, 0x73, 0x68, 0x00, 0x00, 0x00, 0x00,
                            0xED, 0xEF, 0x8B, 0xA9, 0x79, 0xD6, 0x4A, 0xCE, 0xA3, 0xC8, 0x27, 0xDC, 0xD5, 0x1D, 0x21, 0xED,
                            0x00, 0x00, 0x00, 0x12, 0x12, 0x10
                        ];
                        pssh.extend_from_slice(&kid_bytes);
                        use base64::Engine;
                        let b64 = base64::engine::general_purpose::STANDARD.encode(&pssh);
                        let widevine_uri = format!("data:text/plain;base64,{}", b64);
                        
                        let _ = writeln!(new_lines, "#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"{}\",KEYFORMAT=\"com.microsoft.playready\",KEYFORMATVERSIONS=\"1\"", widevine_uri);
                        has_injected_pssh = true;
                    }
                }
            }

            let _ = writeln!(new_lines, "#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"{}\",KEYFORMAT=\"com.apple.streamingkeydelivery\",KEYFORMATVERSIONS=\"1\"", target_skd);
            continue;
        }
        
        if line.starts_with('#') {
            let replaced = URI_RE.replace_all(line, |c: &regex::Captures| {
                let rel = &c[1];
                if rel.starts_with("skd://") || rel.starts_with("data:") || rel.starts_with("key:") { return c[0].to_string(); }
                if let Ok(abs) = base_url.join(rel) {
                    if abs.as_str().contains(".m3u8") {
                        let mut p = format!("/proxy/{}?url={}", urlencoding::encode(abs.as_str().split('/').last().unwrap_or("stream.m3u8")), urlencoding::encode(abs.as_str()));
                        if !effective_skd.is_empty() { p = format!("{}&skd={}", p, urlencoding::encode(&effective_skd)); }
                        if let Some(ref aid) = params.adam_id { p = format!("{}&adamId={}", p, urlencoding::encode(aid)); }
                        return format!("URI=\"{}\"", p);
                    }
                    return format!("URI=\"{}\"", abs);
                }
                c[0].to_string()
            });
            
            if replaced.starts_with("#EXT-X-TARGETDURATION") {
                target_duration_idx = Some(new_lines.len() + replaced.len() + 1);
            }
            let _ = writeln!(new_lines, "{}", replaced);
            
        } else if !line.trim().is_empty() {
            let rel = line.trim();
            if let Ok(abs) = base_url.join(rel) {
                if abs.as_str().contains(".m3u8") {
                    let mut p = format!("/proxy/{}?url={}", urlencoding::encode(abs.as_str().split('/').last().unwrap_or("stream.m3u8")), urlencoding::encode(abs.as_str()));
                    if !effective_skd.is_empty() { p = format!("{}&skd={}", p, urlencoding::encode(&effective_skd)); }
                    if let Some(ref aid) = params.adam_id { p = format!("{}&adamId={}", p, urlencoding::encode(aid)); }
                    let _ = writeln!(new_lines, "{}", p);
                } else { let _ = writeln!(new_lines, "{}", abs); }
            } else { let _ = writeln!(new_lines, "{}", line); }
        } else {
            let _ = writeln!(new_lines, "{}", line);
        }
    }

    if !effective_skd.is_empty() && !has_real_track_key {
        let inject = format!("#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"{}\",KEYFORMAT=\"com.apple.streamingkeydelivery\",KEYFORMATVERSIONS=\"1\"\n", effective_skd);
        if let Some(idx) = target_duration_idx {
            new_lines.insert_str(idx, &inject);
        } else {
            let fallback = if new_lines.starts_with("#EXTM3U") { "#EXTM3U\n".len() } else { 0 };
            new_lines.insert_str(fallback, &inject);
        }
    }
    
    axum::response::Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/vnd.apple.mpegurl")
        .body(axum::body::Body::from(new_lines))
        .unwrap()
        .into_response()
}

pub async fn proxy_seg(State(state): State<std::sync::Arc<AppState>>, Query(params): Query<ProxySegParams>) -> impl IntoResponse {
    println!("[PROXY_SEG DEBUG] 开始请求分片: {}", params.url);
    let mut req = state.stream_client.get(&params.url).header("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15");
    
    if let Some(rng) = params.range { 
        req = req.header("Range", format!("bytes={}", rng)); 
    }
    
    match req.send().await {
        Ok(r) => {
            let status = r.status();
            if !status.is_success() { 
                println!("[PROXY_SEG ERROR] 分片上游返回异常状态码: {} URL: {}", status, params.url); 
            } else {
                println!("[PROXY_SEG DEBUG] 分片请求成功: {} URL: {}", status, params.url);
            }
            let mut builder = axum::response::Response::builder()
                .status(status)
                .header(header::ACCESS_CONTROL_EXPOSE_HEADERS, "Content-Length, Content-Range, Accept-Ranges");
            if let Some(ct) = r.headers().get(header::CONTENT_TYPE) { builder = builder.header(header::CONTENT_TYPE, ct); }
            if let Some(cl) = r.headers().get(header::CONTENT_LENGTH) { builder = builder.header(header::CONTENT_LENGTH, cl); }
            if let Some(cr) = r.headers().get(header::CONTENT_RANGE) { builder = builder.header(header::CONTENT_RANGE, cr); }
            if let Some(ar) = r.headers().get(header::ACCEPT_RANGES) { builder = builder.header(header::ACCEPT_RANGES, ar); }
            
            return builder.body(axum::body::Body::from_stream(r.bytes_stream())).unwrap().into_response();
        }
        Err(e) => {
            println!("[PROXY_SEG ERROR] 请求分片上游失败: {} URL: {}", e, params.url);
        }
    }
    
    axum::response::Response::builder()
        .status(StatusCode::BAD_GATEWAY)
        .body(axum::body::Body::from("Upstream err"))
        .unwrap()
        .into_response()
}

pub async fn proxy_qobuz_pdf(
    State(state): State<std::sync::Arc<AppState>>,
    Query(params): Query<std::collections::HashMap<String, String>>,
) -> impl IntoResponse {
    let url = params.get("url").cloned().unwrap_or_default();
    if url.is_empty() {
        return axum::response::Response::builder().status(StatusCode::BAD_REQUEST).body(axum::body::Body::empty()).unwrap().into_response();
    }
    match state.stream_client.get(&url).send().await {
        Ok(r) => {
            let status = r.status();
            let mut builder = axum::response::Response::builder().status(status);
            builder = builder.header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*");
            if let Some(ct) = r.headers().get(header::CONTENT_TYPE) { builder = builder.header(header::CONTENT_TYPE, ct); }
            if let Some(cl) = r.headers().get(header::CONTENT_LENGTH) { builder = builder.header(header::CONTENT_LENGTH, cl); }
            builder.body(axum::body::Body::from_stream(r.bytes_stream())).unwrap().into_response()
        }
        Err(_) => {
            axum::response::Response::builder().status(StatusCode::BAD_GATEWAY).body(axum::body::Body::empty()).unwrap().into_response()
        }
    }
}