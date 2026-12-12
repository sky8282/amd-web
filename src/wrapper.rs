use crate::state::AppState;
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine as _;
use dashmap::mapref::entry::Entry;
use dashmap::DashMap;
use once_cell::sync::Lazy;
use reqwest::Client;
use serde_json::{json, Value};
use std::time::Duration;
use tokio::sync::watch;

const FIXED_KEY_URI: &str = "skd://itunes.apple.com/P000000000/s1/e1";
const DEFAULT_COMPAT_BASE: &str = "https://wm.wol.moe";
const PREFETCH_KEY_HEX: &str = "32b8ade1769e26b1ffb8986352793fc6";
const PREFETCH_IV_HEX: &str = "01fd9a7b55fb7021ec2a7421e38a21f7";

const WRAPPER_M3U8_PATH: &str = "/m3u8";
const WRAPPER_KEY_PATH: &str = "/key";
const WRAPPER_TOKEN_PATH: &str = "/token";
const WRAPPER_STATUS_PATH: &str = "/status";
const WRAPPER_LYRICS_PATH: &str = "/lyrics";
const WRAPPER_WEBPB_PATH: &str = "/webplayback";
const WRAPPER_LICENSE_PATH: &str = "/license";

fn parse_compat_endpoint(raw: &str) -> (String, String) {
    let trimmed = raw.trim();
    if trimmed.contains("://") {
        if let Ok(mut parsed) = url::Url::parse(trimmed) {
            let token = parsed.username().to_string();
            let _ = parsed.set_username("");
            let _ = parsed.set_password(None);
            let base = parsed.as_str().trim_end_matches('/').to_string();
            if !token.is_empty() && !base.is_empty() {
                return (base, token);
            }
        }
    }
    (DEFAULT_COMPAT_BASE.to_string(), trimmed.to_string())
}

pub async fn fetch_compat_status(state: &AppState, compat_key: &str) -> Result<Vec<String>, String> {
    let (base, token) = parse_compat_endpoint(compat_key);
    if token.is_empty() {
        return Err("API Key 不能为空".to_string());
    }
    let url = format!("{}{}", base, WRAPPER_STATUS_PATH);
    let resp = state
        .stream_client
        .get(&url)
        .header("Authorization", format!("Bearer {}", token))
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| format!("请求兼容接口失败: {}", e))?;

    let status = resp.status();
    let body = resp
        .text()
        .await
        .map_err(|e| format!("读取响应失败: {}", e))?;

    if !status.is_success() {
        return Err(format!("兼容接口返回 HTTP {}: {}", status.as_u16(), body));
    }

    let v: Value = serde_json::from_str(&body)
        .map_err(|_| format!("兼容接口返回非 JSON: {}", body))?;
    if v.get("code").and_then(|c| c.as_i64()).unwrap_or(-1) != 0 {
        let msg = pick_str(&v, &["msg", "error", "message"]).unwrap_or("API Key 无效或服务异常");
        return Err(msg.to_string());
    }

    let mut regions = Vec::new();
    if let Some(arr) = v
        .get("data")
        .and_then(|d| d.get("regions"))
        .and_then(|r| r.as_array())
    {
        for item in arr {
            if let Some(s) = item.as_str() {
                let sf = s.trim().to_lowercase();
                if !sf.is_empty() && !regions.contains(&sf) {
                    regions.push(sf);
                }
            }
        }
    }
    if regions.is_empty() {
        return Err("兼容接口未返回可用区域".to_string());
    }
    Ok(regions)
}

pub async fn fetch_compat_lyrics(
    state: &AppState,
    compat_key: &str,
    adam_id: &str,
    lang: &str,
    syllable: bool,
) -> Option<String> {
    let adam_str = adam_id.trim();
    if adam_str.is_empty() {
        return None;
    }
    let (base, token) = parse_compat_endpoint(compat_key);
    if token.is_empty() {
        return None;
    }
    let syl = if syllable { "1" } else { "0" };
    let mut url = format!(
        "{}{}?adamId={}&syllable={}",
        base,
        WRAPPER_LYRICS_PATH,
        urlencoding::encode(adam_str),
        syl
    );
    let clean_lang = lang.trim();
    if !clean_lang.is_empty() {
        url.push_str(&format!("&language={}", urlencoding::encode(clean_lang)));
    }

    let resp = state
        .stream_client
        .get(&url)
        .header("Authorization", format!("Bearer {}", token))
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body = resp.text().await.ok()?;
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with('<') {
        return Some(trimmed.to_string());
    }
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        if v.get("code").and_then(|c| c.as_i64()).unwrap_or(0) != 0 {
            return None;
        }
        if let Some(s) = v.get("data").and_then(|d| d.as_str()).map(str::trim) {
            if !s.is_empty() {
                return Some(s.to_string());
            }
        }
        if let Some(arr) = v.get("data").and_then(|d| d.as_array()) {
            if let Some(attrs) = arr.first().and_then(|i| i.get("attributes")) {
                if let Some(s) = pick_str(attrs, &["ttml", "lrc", "lyrics", "ttmlLocalizations"]) {
                    return Some(s.to_string());
                }
            }
        }
        let root = v.get("data").unwrap_or(&v);
        if let Some(lrc) = pick_str(root, &["ttml", "syllableLyrics", "syllable_lyrics", "lyrics", "lrc", "content", "data"]) {
            return Some(lrc.to_string());
        }
        if let Some(lrc) = pick_str(&v, &["ttml", "lyrics", "lrc"]) {
            return Some(lrc.to_string());
        }
        return None;
    }
    Some(trimmed.to_string())
}

fn extract_webplayback_master_url(v: &Value) -> Option<String> {
    if let Some(s) = v.as_str().map(str::trim) {
        if s.contains(".m3u8") {
            return Some(s.to_string());
        }
        if let Ok(parsed) = serde_json::from_str::<Value>(s) {
            return extract_webplayback_master_url(&parsed);
        }
        return None;
    }
    if let Some(u) = pick_str(v, &["hls-playlist-url", "m3u8"]) {
        return Some(u.to_string());
    }
    if let Some(u) = pick_str(v, &["url"]) {
        if u.to_lowercase().contains(".m3u8") {
            return Some(u.to_string());
        }
    }
    if let Some(first) = v.get("songList").and_then(|s| s.as_array()).and_then(|a| a.first()) {
        if let Some(u) = pick_str(first, &["hls-playlist-url"]) {
            return Some(u.to_string());
        }
        if let Some(assets) = first.get("assets").and_then(|a| a.as_array()) {
            for a in assets {
                if let Some(u) = pick_str(a, &["URL", "url"]) {
                    if u.to_lowercase().contains(".m3u8") {
                        return Some(u.to_string());
                    }
                }
            }
            if let Some(u) = assets.first().and_then(|a| pick_str(a, &["URL", "url"])) {
                return Some(u.to_string());
            }
        }
    }
    None
}

pub async fn fetch_compat_webplayback(state: &AppState, compat_key: &str, adam_id: &str) -> Result<String, String> {
    let adam_str = adam_id.trim();
    if adam_str.is_empty() {
        return Err("adamId 为空".to_string());
    }
    let (base, token) = parse_compat_endpoint(compat_key);
    if token.is_empty() {
        return Err("兼容模式 API Key 为空".to_string());
    }
    let url = format!("{}{}?adamId={}", base, WRAPPER_WEBPB_PATH, urlencoding::encode(adam_str));
    let resp = state
        .stream_client
        .get(&url)
        .header("Authorization", format!("Bearer {}", token))
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(|e| format!("wrapper /webplayback 请求失败: {}", e))?;

    let status = resp.status();
    let body = resp.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("wrapper /webplayback HTTP {}: {}", status.as_u16(), body.trim()));
    }
    let outer: Value = serde_json::from_str(&body).map_err(|_| format!("wrapper /webplayback 返回非 JSON: {}", body.trim()))?;
    if outer.get("code").and_then(|c| c.as_i64()).unwrap_or(0) != 0 {
        let msg = pick_str(&outer, &["msg", "error", "message"]).unwrap_or(body.trim());
        return Err(msg.to_string());
    }
    let root = outer.get("data").unwrap_or(&outer);
    extract_webplayback_master_url(root)
        .or_else(|| extract_webplayback_master_url(&outer))
        .ok_or_else(|| "wrapper /webplayback 未返回可用播放列表".to_string())
}

pub async fn fetch_compat_license(
    state: &AppState,
    compat_key: &str,
    adam_id: &str,
    challenge_b64: &str,
    uri: &str,
    drm_type: &str,
) -> Result<String, String> {
    let (base, token) = parse_compat_endpoint(compat_key);
    if token.is_empty() {
        return Err("兼容模式 API Key 为空".to_string());
    }
    let mut payload = json!({
        "adamId": adam_id.trim(),
        "challenge": challenge_b64,
        "uri": uri
    });
    let dt = drm_type.trim();
    if !dt.is_empty() {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("drm-type".to_string(), json!(dt));
        }
    }
    let url = format!("{}{}", base, WRAPPER_LICENSE_PATH);
    let resp = state
        .stream_client
        .post(&url)
        .header("Authorization", format!("Bearer {}", token))
        .json(&payload)
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(|e| format!("wrapper /license 请求失败: {}", e))?;

    let status = resp.status();
    let body = resp.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("wrapper /license HTTP {}: {}", status.as_u16(), body.trim()));
    }
    let outer: Value = serde_json::from_str(&body).map_err(|_| format!("wrapper /license 返回非 JSON: {}", body.trim()))?;
    if outer.get("code").and_then(|c| c.as_i64()).unwrap_or(0) != 0 {
        let msg = pick_str(&outer, &["msg", "error", "message"]).unwrap_or(body.trim());
        return Err(msg.to_string());
    }
    if let Some(s) = outer.get("data").and_then(|d| d.as_str()).map(str::trim) {
        if !s.is_empty() {
            return Ok(s.to_string());
        }
    }
    let root = outer.get("data").unwrap_or(&outer);
    if let Some(lic) = pick_str(root, &["license", "ckc", "data"]) {
        return Ok(lic.to_string());
    }
    if let Some(lic) = pick_str(&outer, &["license"]) {
        return Ok(lic.to_string());
    }
    Err(format!("wrapper /license 响应缺少 license: {}", body.trim()))
}

static WRAPPER_HTTP: Lazy<Client> = Lazy::new(|| {
    Client::builder()
        .no_proxy()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(60))
        .pool_idle_timeout(Duration::from_secs(90))
        .pool_max_idle_per_host(32)
        .tcp_nodelay(true)
        .build()
        .expect("Failed to build wrapper HTTP client")
});

static M3U8_URL_RE: Lazy<regex::Regex> =
    Lazy::new(|| regex::Regex::new(r#"(https?://[^\s"'<>]+\.m3u8[^\s"'<>]*)"#).unwrap());

static DEVICE_ID_CACHE: Lazy<DashMap<String, String>> = Lazy::new(DashMap::new);
static KEY_CACHE: Lazy<DashMap<String, String>> = Lazy::new(DashMap::new);
static KEY_INFLIGHT: Lazy<DashMap<String, watch::Receiver<Option<(u16, String)>>>> = Lazy::new(DashMap::new);
static M3U8_INFLIGHT: Lazy<DashMap<String, watch::Receiver<Option<String>>>> = Lazy::new(DashMap::new);

struct KeyInflightGuard {
    key: String,
    tx: watch::Sender<Option<(u16, String)>>,
}

impl KeyInflightGuard {
    fn finish(self, res: (u16, String)) -> (u16, String) {
        let _ = self.tx.send(Some(res.clone()));
        res
    }
}

impl Drop for KeyInflightGuard {
    fn drop(&mut self) {
        KEY_INFLIGHT.remove(&self.key);
    }
}

struct M3u8InflightGuard {
    key: String,
    tx: watch::Sender<Option<String>>,
}

impl M3u8InflightGuard {
    fn finish(self, res: String) -> String {
        let _ = self.tx.send(Some(res.clone()));
        res
    }
}

impl Drop for M3u8InflightGuard {
    fn drop(&mut self) {
        M3U8_INFLIGHT.remove(&self.key);
    }
}

static CONFIG_DEVICE_ID: Lazy<String> = Lazy::new(|| {
    if let Ok(env_id) = std::env::var("WRAPPER_DEVICE_ID") {
        let t = env_id.trim();
        if !t.is_empty() {
            return t.to_string();
        }
    }
    if let Ok(content) = std::fs::read_to_string("config.yaml") {
        if let Some(caps) = regex::Regex::new(r#"(?mi)^\s*device_id:\s*["']?([^"'\s#]+)["']?"#)
            .unwrap()
            .captures(&content)
        {
            return caps[1].trim().to_string();
        }
    }
    String::new()
});

fn normalize_base_url(addr: &str) -> String {
    let trimmed = addr.trim().trim_end_matches('/');
    let lower = trimmed.to_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        trimmed.to_string()
    } else if trimmed.starts_with("0.0.0.0:") {
        format!("http://{}", trimmed.replacen("0.0.0.0:", "127.0.0.1:", 1))
    } else if trimmed.contains(':') {
        format!("http://{}", trimmed)
    } else {
        format!("http://127.0.0.1:{}", trimmed)
    }
}

fn pick_str<'a>(v: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for k in keys {
        if let Some(s) = v.get(*k).and_then(|x| x.as_str()).map(str::trim) {
            if !s.is_empty() {
                return Some(s);
            }
        }
    }
    None
}

fn decode_16bytes_to_hex(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let clean = s
        .strip_prefix("0x")
        .or_else(|| s.strip_prefix("0X"))
        .unwrap_or(s);
    if clean.len() == 32 && clean.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Some(clean.to_lowercase());
    }
    for decoded in [
        STANDARD.decode(s),
        STANDARD_NO_PAD.decode(s),
        URL_SAFE.decode(s),
        URL_SAFE_NO_PAD.decode(s),
    ] {
        if let Ok(bytes) = decoded {
            if bytes.len() == 16 {
                return Some(hex::encode(bytes));
            }
        }
    }
    None
}

pub async fn fetch_manager_regions(state: &AppState) -> Option<Vec<String>> {
    let base = state.manager_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return None;
    }
    let url = format!("{}/api/regions", base);
    let resp = WRAPPER_HTTP
        .get(&url)
        .timeout(Duration::from_secs(3))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body = resp.text().await.ok()?;
    let v: Value = serde_json::from_str(&body).ok()?;
    let arr = v.get("regions").and_then(|r| r.as_array())?;
    let mut out = Vec::new();
    for item in arr {
        if let Some(s) = item.as_str() {
            let sf = s.trim().to_lowercase();
            if !sf.is_empty() && !out.contains(&sf) {
                out.push(sf);
            }
        }
    }
    Some(out)
}

fn pick_device_id(v: &Value) -> Option<String> {
    for k in ["device_id", "deviceId", "deviceID", "guid", "did", "deviceGuid", "device_guid"] {
        if let Some(val) = v.get(k) {
            if let Some(s) = val.as_str().map(str::trim) {
                if !s.is_empty() {
                    return Some(s.to_string());
                }
            } else if let Some(n) = val.as_i64() {
                return Some(n.to_string());
            } else if let Some(n) = val.as_u64() {
                return Some(n.to_string());
            }
        }
    }
    None
}

async fn fetch_compat_device_id(state: &AppState, base: &str, token: &str) -> Option<String> {
    let url = format!("{}{}", base, WRAPPER_TOKEN_PATH);
    let resp = state
        .stream_client
        .get(&url)
        .header("Authorization", format!("Bearer {}", token))
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .ok()?;
    let hdr_did = resp
        .headers()
        .get("x-device-id")
        .or_else(|| resp.headers().get("device-id"))
        .and_then(|h| h.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    if !resp.status().is_success() {
        return hdr_did;
    }
    let body = resp.text().await.ok()?;
    let v = serde_json::from_str::<Value>(&body).ok()?;
    if v.get("code").and_then(|c| c.as_i64()).unwrap_or(0) != 0 {
        return hdr_did;
    }
    let root = v.get("data").unwrap_or(&v);
    pick_device_id(root)
        .or_else(|| pick_device_id(&v))
        .or(hdr_did)
}

async fn resolve_compat_device_id(
    state: &AppState,
    base: &str,
    token: &str,
    hdr_did: &str,
    root: &Value,
    outer: &Value,
) -> String {
    let cache_key = format!("compat|{}|{}", base, token);
    if !hdr_did.is_empty() {
        DEVICE_ID_CACHE.insert(cache_key, hdr_did.to_string());
        return hdr_did.to_string();
    }
    if let Some(did) = pick_device_id(root).or_else(|| pick_device_id(outer)) {
        DEVICE_ID_CACHE.insert(cache_key, did.clone());
        return did;
    }
    if !CONFIG_DEVICE_ID.is_empty() {
        return CONFIG_DEVICE_ID.clone();
    }
    if let Some(cached) = DEVICE_ID_CACHE.get(&cache_key) {
        if !cached.is_empty() {
            return cached.clone();
        }
    }
    if let Some(did) = fetch_compat_device_id(state, base, token).await {
        if !did.is_empty() {
            DEVICE_ID_CACHE.insert(cache_key, did.clone());
            return did;
        }
    }
    String::new()
}

pub async fn check_m3u8(state: &AppState, adam_id: &str, sf: &str, compat_key: Option<&str>) -> String {
    let adam_str = adam_id.trim();
    if adam_str.is_empty() {
        return String::new();
    }

    let compat_clean = compat_key.map(str::trim).filter(|s| !s.is_empty());
    let cache_key = match compat_clean {
        Some(ck) => format!("compat|{}|{}", ck, adam_str),
        None => adam_str.to_string(),
    };

    let guard = loop {
        if let Some(cached) = state.m3u8_cache.get(&cache_key) {
            return cached.clone();
        }
        let existing = match M3U8_INFLIGHT.entry(cache_key.clone()) {
            Entry::Occupied(e) => Some(e.get().clone()),
            Entry::Vacant(e) => {
                let (tx, rx) = watch::channel(None);
                e.insert(rx);
                break M3u8InflightGuard {
                    key: cache_key.clone(),
                    tx,
                };
            }
        };
        if let Some(mut rx) = existing {
            if let Ok(val) = rx.wait_for(|v| v.is_some()).await {
                if let Some(res) = val.as_ref().cloned() {
                    return res;
                }
            }
        }
    };

    let found = check_m3u8_uncached(state, adam_str, sf, compat_clean, &cache_key).await;
    guard.finish(found)
}

async fn check_m3u8_uncached(
    state: &AppState,
    adam_str: &str,
    sf: &str,
    compat_clean: Option<&str>,
    cache_key: &str,
) -> String {
    let extract_m3u8 = |text: &str| -> Option<String> {
        let trimmed = text.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("none") {
            return None;
        }
        if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
            if v.get("code").and_then(|c| c.as_i64()).unwrap_or(0) != 0 {
                return None;
            }
            let root = v.get("data").unwrap_or(&v);
            if let Some(m3u8) = pick_str(root, &["m3u8", "url", "hlsUrl", "streamUrl"]) {
                if m3u8.contains(".m3u8") {
                    return Some(m3u8.to_string());
                }
            }
        }
        if let Some(caps) = M3U8_URL_RE.captures(trimmed) {
            return Some(caps[1].to_string());
        }
        if trimmed.contains(".m3u8") {
            return Some(trimmed.to_string());
        }
        None
    };

    let mut found = String::new();

    if let Some(ck) = compat_clean {
        let (base, token) = parse_compat_endpoint(ck);
        if !token.is_empty() {
            let url = format!(
                "{}{}?adamId={}",
                base,
                WRAPPER_M3U8_PATH,
                urlencoding::encode(adam_str)
            );
            if let Ok(resp) = state
                .stream_client
                .get(&url)
                .header("Authorization", format!("Bearer {}", token))
                .timeout(Duration::from_secs(30))
                .send()
                .await
            {
                if resp.status().is_success() {
                    if let Ok(text) = resp.text().await {
                        if let Some(m3u8) = extract_m3u8(&text) {
                            found = m3u8;
                        }
                    }
                }
            }
        }
    } else {
        for addr in state.get_candidate_ports(adam_str, sf, "").await {
            let base = normalize_base_url(&addr);
            let url = format!(
                "{}{}?adamId={}",
                base,
                WRAPPER_M3U8_PATH,
                urlencoding::encode(adam_str)
            );

            let Ok(resp) = WRAPPER_HTTP
                .get(&url)
                .timeout(Duration::from_secs(30))
                .send()
                .await
            else {
                continue;
            };
            if !resp.status().is_success() {
                continue;
            }
            let Ok(text) = resp.text().await else {
                continue;
            };
            if let Some(m3u8) = extract_m3u8(&text) {
                found = m3u8;
                break;
            }
        }
    }

    if !found.is_empty() {
        if state.m3u8_cache.len() > 2000 {
            state.m3u8_cache.clear();
        }
        state.m3u8_cache.insert(cache_key.to_string(), found.clone());
    }

    found
}

pub async fn fetch_key(
    state: &AppState,
    query: &str,
    adam_id: &str,
    skd_uri: &str,
    compat_key: Option<&str>,
) -> (u16, String) {
    let compat_clean = compat_key.map(str::trim).filter(|s| !s.is_empty());

    if skd_uri == FIXED_KEY_URI {
        let out = json!({
            "mode": "cbcs",
            "key": PREFETCH_KEY_HEX,
            "iv": PREFETCH_IV_HEX,
            "skd_uri": skd_uri,
            "is_prefetch": true
        });
        return (200, out.to_string());
    }

    let cache_key = match compat_clean {
        Some(ck) => format!("compat|{}|{}|{}", ck, adam_id, skd_uri),
        None => {
            if !skd_uri.is_empty() {
                skd_uri.to_string()
            } else {
                adam_id.to_string()
            }
        }
    };

    let guard = loop {
        if let Some(cached) = KEY_CACHE.get(&cache_key) {
            return (200, cached.clone());
        }
        let existing = match KEY_INFLIGHT.entry(cache_key.clone()) {
            Entry::Occupied(e) => Some(e.get().clone()),
            Entry::Vacant(e) => {
                let (tx, rx) = watch::channel(None);
                e.insert(rx);
                break KeyInflightGuard {
                    key: cache_key.clone(),
                    tx,
                };
            }
        };
        if let Some(mut rx) = existing {
            if let Ok(val) = rx.wait_for(|v| v.is_some()).await {
                if let Some(res) = val.as_ref().cloned() {
                    return res;
                }
            }
        }
    };

    let res = fetch_key_uncached(state, query, adam_id, skd_uri, compat_clean, &cache_key).await;
    guard.finish(res)
}

async fn fetch_key_uncached(
    state: &AppState,
    query: &str,
    adam_id: &str,
    skd_uri: &str,
    compat_clean: Option<&str>,
    cache_key: &str,
) -> (u16, String) {
    if let Some(ck) = compat_clean {
        let (base, token) = parse_compat_endpoint(ck);
        if token.is_empty() {
            return (400, json!({ "msg": "兼容模式 API Key 为空" }).to_string());
        }
        let url = format!("{}{}?{}", base, WRAPPER_KEY_PATH, query);
        let resp = match state
            .stream_client
            .get(&url)
            .header("Authorization", format!("Bearer {}", token))
            .timeout(Duration::from_secs(60))
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => return (502, e.to_string()),
        };
        let status = resp.status().as_u16();
        let hdr_did = resp
            .headers()
            .get("x-device-id")
            .or_else(|| resp.headers().get("device-id"))
            .and_then(|h| h.to_str().ok())
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        let body = match resp.text().await {
            Ok(b) => b,
            Err(e) => return (502, e.to_string()),
        };
        if status != 200 {
            return (status, body);
        }
        let Ok(v) = serde_json::from_str::<Value>(&body) else {
            return (502, format!("wrapper 返回非 JSON: {}", body));
        };
        if let Some(code) = v.get("code").and_then(|c| c.as_i64()) {
            if code != 0 {
                let err_code = if (400..=599).contains(&code) {
                    code as u16
                } else {
                    500
                };
                let err_msg = pick_str(&v, &["msg", "error", "message"])
                    .unwrap_or(&body)
                    .to_string();
                return (err_code, err_msg);
            }
        }
        let root = v.get("data").unwrap_or(&v);
        let direct_str = v.get("data").and_then(|d| d.as_str()).map(str::trim).filter(|s| !s.is_empty());
        let mut matched_key_hex = None;
        for k in ["aesKey", "aes_key", "key", "contentKey", "content_key", "data"] {
            if let Some(raw_key) = root.get(k).and_then(|x| x.as_str()).map(str::trim) {
                if let Some(key_hex) = decode_16bytes_to_hex(raw_key) {
                    matched_key_hex = Some(key_hex);
                    break;
                }
            }
        }
        if matched_key_hex.is_none() {
            if let Some(raw_key) = direct_str {
                matched_key_hex = decode_16bytes_to_hex(raw_key);
            }
        }
        if let Some(key_hex) = matched_key_hex {
            let iv_hex = pick_str(root, &["aesIv", "aes_iv", "iv"])
                .and_then(decode_16bytes_to_hex)
                .unwrap_or_default();
            let out = json!({
                "mode": "cbcs",
                "key": key_hex,
                "iv": iv_hex,
                "skd_uri": pick_str(root, &["skd_uri", "uri"]).unwrap_or(skd_uri),
                "is_prefetch": false
            });
            let out_str = out.to_string();
            if KEY_CACHE.len() > 2000 {
                KEY_CACHE.clear();
            }
            KEY_CACHE.insert(cache_key.to_string(), out_str.clone());
            return (200, out_str);
        }
        if root.get("ctx").and_then(|x| x.as_str()).map(str::trim).filter(|s| !s.is_empty()).is_some()
            && root.get("state").and_then(|x| x.as_str()).map(str::trim).filter(|s| !s.is_empty()).is_some()
        {
            let mut obj = serde_json::Map::new();
            obj.insert("mode".to_string(), json!("lite"));
            obj.insert("ctx".to_string(), root["ctx"].clone());
            obj.insert("state".to_string(), root["state"].clone());
            for reg in ["rcx", "rax", "rdx", "r9", "rbp"] {
                if let Some(val) = root.get(reg) {
                    if !val.is_null() {
                        obj.insert(reg.to_string(), val.clone());
                    }
                }
            }
            let uri = pick_str(root, &["keyUri", "skd_uri", "uri"]).unwrap_or(skd_uri);
            obj.insert("skd_uri".to_string(), json!(uri));
            obj.insert("is_prefetch".to_string(), json!(false));
            let out_str = Value::Object(obj).to_string();
            if KEY_CACHE.len() > 2000 {
                KEY_CACHE.clear();
            }
            KEY_CACHE.insert(cache_key.to_string(), out_str.clone());
            return (200, out_str);
        }
        if let Some(content_key) = pick_str(root, &["contentKey", "content_key", "ckc", "license"]) {
            let device_id = resolve_compat_device_id(state, &base, &token, &hdr_did, root, &v).await;
            if device_id.is_empty() {
                return (502, format!("兼容接口未返回 16 字节明文 key 且缺少 device_id (len={}): {}", content_key.len(), body));
            }
            return match crate::rinha::derive_key(content_key, &device_id, skd_uri).await {
                Ok(res) => {
                    let out_str = serde_json::to_string(&res).unwrap_or_default();
                    if KEY_CACHE.len() > 2000 {
                        KEY_CACHE.clear();
                    }
                    KEY_CACHE.insert(cache_key.to_string(), out_str.clone());
                    (200, out_str)
                }
                Err(e) => (500, format!("rinha 派生密钥失败: {}", e)),
            };
        }
        return (502, format!("wrapper 响应缺少 aesKey / contentKey 字段: {}", body));
    }

    let mut last_code = 502;
    let mut last_err = "Unknown Error".to_string();

    for addr in state.get_candidate_ports(adam_id, "", skd_uri).await {
        let base = normalize_base_url(&addr);
        let url = format!("{}{}?{}", base, WRAPPER_KEY_PATH, query);

        let resp = match WRAPPER_HTTP
            .get(&url)
            .timeout(Duration::from_secs(60))
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => {
                last_code = 502;
                last_err = e.to_string();
                continue;
            }
        };

        let status = resp.status().as_u16();
        let body = match resp.text().await {
            Ok(b) => b,
            Err(e) => {
                last_code = 502;
                last_err = e.to_string();
                continue;
            }
        };

        if status != 200 {
            last_code = status;
            last_err = body;
            continue;
        }

        let Ok(v) = serde_json::from_str::<Value>(&body) else {
            last_code = 502;
            last_err = format!("wrapper 返回非 JSON: {}", body);
            continue;
        };

        if let Some(code) = v.get("code").and_then(|c| c.as_i64()) {
            if code != 0 {
                last_code = if (400..=599).contains(&code) {
                    code as u16
                } else {
                    500
                };
                last_err = pick_str(&v, &["msg", "error", "message"])
                    .unwrap_or(&body)
                    .to_string();
                continue;
            }
        }

        let root = v.get("data").unwrap_or(&v);

        if let Some(raw_key) = pick_str(root, &["aesKey", "aes_key", "key"]) {
            if let Some(key_hex) = decode_16bytes_to_hex(raw_key) {
                let iv_hex = pick_str(root, &["aesIv", "aes_iv", "iv"])
                    .and_then(decode_16bytes_to_hex)
                    .unwrap_or_default();
                let mut out = json!({
                    "mode": "cbcs",
                    "key": key_hex,
                    "iv": iv_hex,
                    "skd_uri": pick_str(root, &["skd_uri", "uri"]).unwrap_or(skd_uri),
                    "is_prefetch": root.get("is_prefetch").and_then(|b| b.as_bool()).unwrap_or(false)
                });
                if let Some(obj) = out.as_object_mut() {
                    if let Some(c) = root.get("crypt").and_then(|val| val.as_i64()) {
                        obj.insert("crypt".to_string(), json!(c));
                    }
                    if let Some(s) = root.get("skip").and_then(|val| val.as_i64()) {
                        obj.insert("skip".to_string(), json!(s));
                    }
                }
                let out_str = out.to_string();
                if KEY_CACHE.len() > 2000 {
                    KEY_CACHE.clear();
                }
                KEY_CACHE.insert(cache_key.to_string(), out_str.clone());
                return (200, out_str);
            }
        }

        last_code = 502;
        last_err = format!("py-key 响应缺少有效明文 key/iv 字段: {}", body);
    }

    (last_code, last_err)
}

pub async fn fetch_tokens(addr: &str) -> Option<Value> {
    let base = normalize_base_url(addr);
    let url = format!("{}{}", base, WRAPPER_TOKEN_PATH);

    let resp = WRAPPER_HTTP
        .get(&url)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body = resp.text().await.ok()?;
    let v = serde_json::from_str::<Value>(&body).ok()?;
    if v.get("code").and_then(|c| c.as_i64()).unwrap_or(0) != 0 {
        return None;
    }
    Some(v.get("data").cloned().unwrap_or(v))
}