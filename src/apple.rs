use crate::state::AppState;
use crate::crypto::*;
use crate::wrapper::{check_m3u8, fetch_tokens};
use serde_json::{Value, json};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use html_escape::decode_html_entities;
use regex::Regex;
use dashmap::DashMap;
use base64::Engine;
use once_cell::sync::Lazy;

pub fn is_jwt_valid(t: &str) -> bool {
    let mut parts = t.split('.');
    let _ = parts.next();
    if let Some(p2) = parts.next() {
        if parts.next().is_some() && parts.next().is_none() {
            let mut payload = p2.replace('-', "+").replace('_', "/");
            while payload.len() % 4 != 0 { payload.push('='); }
            if let Ok(dec) = base64::engine::general_purpose::STANDARD.decode(&payload) {
                if let Ok(v) = serde_json::from_slice::<Value>(&dec) {
                    if let Some(exp) = v.get("exp").and_then(|e| e.as_u64()) {
                        if std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() >= exp - 60 {
                            return false;
                        }
                    }
                    return true;
                }
            }
        }
    }
    false
}

static DEV_TOKEN_RE_1: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)developerToken:\s*["']?(eyJ[a-zA-Z0-9_.-]+)["']?"#).unwrap());
static MUT_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)(?:mediaUserToken|media-user-token|mutoken):\s*["']?([A-Za-z0-9+/=_.-]{40,})["']?"#).unwrap());
static DEV_TOKEN_RE_2: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)developerToken:.*").unwrap());
static JWT_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+)").unwrap());
static JS_PATH_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"/assets/[a-zA-Z0-9._~-]+\.js").unwrap());
static RESOLVE_TID_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"_A(\d+)_").unwrap());
static RESOLVE_NUM_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(\d{6,15})").unwrap());

pub async fn sync_config() -> String {
    let config_path = "config.yaml";
    let mut c = tokio::fs::read_to_string(config_path).await.unwrap_or_default();
    
    if c.is_empty() {
        c = format!(
            "# web界面设置:\nserver:\n  web_listen: \"0.0.0.0:3000\"\n\n# wrapper路径:\npath: /root/wrapper\n\n# 账号区域设置:\ncn:\n  listen-port: \"0.0.0.0:7111\"\n\n# Bearer Token:\ndeveloperToken: \"\"\n"
        );
    }

    let mut wrapper_path = "/root/wrapper".to_string();
    if let Some(caps) = regex::Regex::new(r#"(?m)^\s*path:\s*["']?([^"'\s]+)["']?"#).unwrap().captures(&c) {
        wrapper_path = caps[1].to_string();
    }

    let wrapper_config_path = format!("{}/config.yaml", wrapper_path);
    let mut new_regions = Vec::new();
    if let Ok(w_config) = tokio::fs::read_to_string(&wrapper_config_path).await {
        let mut current_root_key = String::new();
        for line in w_config.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') { continue; }
            
            if !line.starts_with(' ') && !line.starts_with('\t') && trimmed.ends_with(':') {
                let key = trimmed.trim_end_matches(':');
                if key != "server" && key != "wrapper" && key != "restart_patterns" {
                    current_root_key = key.to_string();
                } else {
                    current_root_key.clear();
                }
            } else if trimmed.starts_with("listen-port:") && !current_root_key.is_empty() {
                let reg_pattern = format!("\n{}:", current_root_key);
                let reg_pattern_start = format!("{}:", current_root_key);
                if !c.contains(&reg_pattern) && !c.starts_with(&reg_pattern_start) {
                    new_regions.push(format!("{}:\n  {}", current_root_key, trimmed));
                }
            }
        }
    }

    if !new_regions.is_empty() {
        let mut to_insert = String::new();
        for r in new_regions {
            to_insert.push_str(&r);
            to_insert.push_str("\n");
        }
        
        let s1 = "\n\n# Bearer Token:";
        let s2 = "\n# Bearer Token:";
        let s3 = "\n\ndeveloperToken:";
        let s4 = "\ndeveloperToken:";
        
        if let Some(pos) = c.find(s1) {
            c.replace_range(pos..pos + s1.len(), &format!("\n{}\n# Bearer Token:", to_insert));
        } else if let Some(pos) = c.find(s2) {
            c.replace_range(pos..pos + s2.len(), &format!("\n{}\n# Bearer Token:", to_insert));
        } else if let Some(pos) = c.find(s3) {
            c.replace_range(pos..pos + s3.len(), &format!("\n{}\n\ndeveloperToken:", to_insert));
        } else if let Some(pos) = c.find(s4) {
            c.replace_range(pos..pos + s4.len(), &format!("\n{}\n\ndeveloperToken:", to_insert));
        } else if let Some(pos) = c.find("# Bearer Token:") {
            c.insert_str(pos, &format!("{}\n", to_insert));
        } else if let Some(pos) = c.find("developerToken:") {
            c.insert_str(pos, &format!("{}\n", to_insert));
        } else {
            c.push_str("\n");
            c.push_str(&to_insert);
        }
        
        let _ = tokio::fs::write(config_path, &c).await;
        std::thread::sleep(std::time::Duration::from_millis(500));
        
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            if let Ok(exe) = std::env::current_exe() {
                let _ = std::process::Command::new(exe).args(std::env::args().skip(1)).exec();
            }
        }
        #[cfg(not(unix))]
        {
            if let Ok(exe) = std::env::current_exe() {
                let _ = std::process::Command::new(exe).args(std::env::args().skip(1)).spawn();
            }
        }
        std::process::exit(0);
    }
    
    let _ = std::fs::write(config_path, &c);
    c
}

pub async fn get_bearer_token(state: &AppState, force: bool) -> Result<String, String> {
    if force {
        *state.cached_token.write().await = String::new();
        state.token_init_done.store(false, Ordering::Relaxed);
    } else {
        let t = state.cached_token.read().await.clone();
        if !t.is_empty() && is_jwt_valid(&t) && state.token_init_done.load(Ordering::Relaxed) { return Ok(t); }
        if !t.is_empty() && !is_jwt_valid(&t) {
            println!("\x1b[1;31m[TOKEN] 内存中的 Bearer Token 已过期，准备重新获取...\x1b[0m");
            *state.cached_token.write().await = String::new();
        }
    }
    state.token_init_done.store(true, Ordering::Relaxed);
    
    let mut tok = state.cached_token.read().await.clone();
    let config_path = "config.yaml";
    let mut c = sync_config().await;
    
    if tok.is_empty() && !force {
        if let Some(caps) = DEV_TOKEN_RE_1.captures(&c) {
            if is_jwt_valid(&caps[1]) {
                tok = caps[1].to_string();
                *state.cached_token.write().await = tok.clone();
                println!("\x1b[1;32m[TOKEN] 从 config.yaml 读取 Bearer Token 成功\x1b[0m");
            } else {
                println!("\x1b[1;31m[TOKEN] config.yaml 的 Bearer Token 已失效，准备重新获取...\x1b[0m");
            }
        }
    }
    
    if state.media_user_token.read().await.is_empty() {
        if let Some(caps) = MUT_RE.captures(&c) {
            *state.media_user_token.write().await = caps[1].to_string();
            println!("\x1b[1;32m[TOKEN] 从 config.yaml 获取 media-user-token 成功\x1b[0m");
        }
    }

    let ports: Vec<(String, String)> = state.wrapper_ports.iter().map(|e| (e.key().clone(), e.value().clone())).collect();
    for (sf, addr) in ports {
        if !state.media_user_tokens.contains_key(&sf) || (tok.is_empty() && !force) {
            if let Some(data) = fetch_tokens(&addr).await {
                if let Some(mu) = data.get("music_token").and_then(|v| v.as_str()) {
                    if !state.media_user_tokens.contains_key(&sf) {
                        state.media_user_tokens.insert(sf.clone(), mu.to_string());
                        if state.media_user_token.read().await.is_empty() { *state.media_user_token.write().await = mu.to_string(); }
                        println!("\x1b[1;32m[TOKEN] 从 Hiro 获取 {} 区域 media-user-token 成功\x1b[0m", sf);
                    }
                }
                if tok.is_empty() && !force {
                    for key in ["bearer_token", "developer_token", "token", "developerToken"] {
                        if let Some(t_str) = data.get(key).and_then(|v| v.as_str()) {
                            if t_str.contains("eyJ") && is_jwt_valid(t_str) {
                                tok = t_str.to_string();
                                *state.cached_token.write().await = tok.clone();
                                
                                if DEV_TOKEN_RE_2.is_match(&c) {
                                    c = DEV_TOKEN_RE_2.replace(&c, format!("developerToken: \"{}\"", tok).as_str()).to_string();
                                } else {
                                    c.push_str(&format!("\ndeveloperToken: \"{}\"\n", tok));
                                }
                                let _ = std::fs::write(config_path, &c);
                                
                                println!("\x1b[1;32m[TOKEN] 从 Hiro 获取 {} 区域 Bearer Token 成功，已写入 config.yaml\x1b[0m", sf);
                                break;
                            }
                        }
                    }
                }
            }
        }
    }

    if !tok.is_empty() { return Ok(tok); }
    println!("\x1b[1;31m[TOKEN] Bearer Token 缺失或无效，重新获取中...\x1b[0m");
    
    if let Ok(resp) = state.safe_apple_request("https://beta.music.apple.com/us/browse", |u, host| {
        let mut req = state.api_client.get(&u).header("User-Agent", "Mozilla/5.0");
        if !host.is_empty() { req = req.header("X-Target-Host", host); }
        req
    }).await {
        if let Ok(html) = resp.text().await {
            let dec = urlencoding::decode(&html).unwrap_or_default().into_owned();
            if let Some(caps) = JWT_RE.captures(&dec) {
                tok = caps[1].to_string();
                *state.cached_token.write().await = tok.clone();
                
                if DEV_TOKEN_RE_2.is_match(&c) {
                    c = DEV_TOKEN_RE_2.replace(&c, format!("developerToken: \"{}\"", tok).as_str()).to_string();
                } else {
                    c.push_str(&format!("\ndeveloperToken: \"{}\"\n", tok));
                }
                let _ = std::fs::write(config_path, &c);
                
                println!("\x1b[1;32m[TOKEN] 获取 Bearer Token 成功，已写入 config.yaml\x1b[0m");
                return Ok(tok);
            }
            
            let mut js_paths: Vec<_> = JS_PATH_RE.find_iter(&html).map(|m| m.as_str()).collect();
            js_paths.sort_by_key(|p| if p.contains("index") { 0 } else { 1 });
            for path in js_paths.into_iter().take(5) {
                let js_url = format!("https://beta.music.apple.com{}", path);
                if let Ok(resp) = state.safe_apple_request(&js_url, |u, host| {
                    let mut req = state.api_client.get(&u);
                    if !host.is_empty() { req = req.header("X-Target-Host", host); }
                    req
                }).await {
                    if let Ok(js) = resp.text().await {
                        if let Some(caps) = JWT_RE.captures(&js) {
                            tok = caps[1].to_string();
                            *state.cached_token.write().await = tok.clone();
                            
                            if DEV_TOKEN_RE_2.is_match(&c) {
                                c = DEV_TOKEN_RE_2.replace(&c, format!("developerToken: \"{}\"", tok).as_str()).to_string();
                            } else {
                                c.push_str(&format!("\ndeveloperToken: \"{}\"\n", tok));
                            }
                            let _ = std::fs::write(config_path, &c);
                            
                            println!("\x1b[1;32m[TOKEN] 获取 Bearer Token 成功，已写入 config.yaml\x1b[0m");
                            return Ok(tok);
                        }
                    }
                }
            }
        }
    }
    Err("未能在 Wrapper 或前端页面 Meta 标签中找到有效的 Bearer Token".to_string())
}

pub async fn get_mut(state: &AppState, sf: &str) -> String {
    let _ = get_bearer_token(state, false).await;
    let sf_lower = sf.to_lowercase();
    if let Some(t) = state.media_user_tokens.get(&sf_lower) {
        return t.clone();
    }
    if let Some(addr) = state.wrapper_ports.get(&sf_lower).map(|v| v.clone()) {
        if let Some(data) = fetch_tokens(&addr).await {
            if let Some(mu) = data
                .get("music_token")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                state.media_user_tokens.insert(sf_lower, mu.to_string());
                if state.media_user_token.read().await.is_empty() {
                    *state.media_user_token.write().await = mu.to_string();
                }
                return mu.to_string();
            }
        }
    }
    if let Some(entry) = state.media_user_tokens.iter().next() {
        return entry.value().clone();
    }
    state.media_user_token.read().await.clone()
}

pub fn is_fake_skd(s: &str) -> bool {
    if s.is_empty() { return true; }
    let u = s.to_uppercase(); u.contains("P000000") || u.contains("/S1/")
}

#[derive(Clone, Debug)]
struct TimedToken {
    start: f64,
    end: f64,
    text: String,
    is_bg: bool,
    has_space_after: bool,
    has_break_punct_after: bool,
}

struct SpanFrame {
    tag_start: usize,
    content_start: usize,
    begin: Option<f64>,
    end: Option<f64>,
    has_timed_child: bool,
    is_bg: bool,
    bg_group: usize,
}

struct LeafSpan {
    start_byte: usize,
    end_byte: usize,
    inner_start: usize,
    inner_end: usize,
    begin_sec: f64,
    end_sec: f64,
    is_bg: bool,
    bg_group: usize,
}

fn lyric_lang_param_for(sf: &str) -> &'static str {
    match sf {
        "jp" | "ja" => "ja-JP,ja;q=0.9",
        "kr" | "ko" => "ko-KR,ko;q=0.9",
        "tw" => "zh-Hant-TW,zh-Hant;q=0.9",
        "hk" => "zh-Hant-HK,zh-Hant;q=0.9",
        "mo" => "zh-Hant-MO,zh-Hant;q=0.9",
        "cn" => "zh-Hans-CN,zh-Hans;q=0.9",
        "de" => "de-DE,de;q=0.9",
        "es" | "mx" => "es-ES,es;q=0.9",
        "fr" => "fr-FR,fr;q=0.9",
        "it" => "it-IT,it;q=0.9",
        "ru" => "ru-RU,ru;q=0.9",
        "br" => "pt-BR,pt;q=0.9",
        "pt" => "pt-PT,pt;q=0.9",
        "nl" => "nl-NL,nl;q=0.9",
        "se" | "sv" => "sv-SE,sv;q=0.9",
        "tr" => "tr-TR,tr;q=0.9",
        "id" => "id-ID,id;q=0.9",
        "th" => "th-TH,th;q=0.9",
        "vn" | "vi" => "vi-VN,vi;q=0.9",
        _ => "en-US,en;q=0.9",
    }
}

#[derive(Clone, Debug)]
struct StorefrontLangInfo {
    default_tag: String,
    supported_tags: Vec<String>,
}

static STOREFRONT_LANGS: Lazy<std::collections::HashMap<String, StorefrontLangInfo>> = Lazy::new(|| {
    let mut map = std::collections::HashMap::new();
    let raw = crate::routes::get_embedded_text("assets/storefronts.json")
        .or_else(|| crate::routes::get_embedded_text("storefronts.json"));
    if let Some(text) = raw {
        if let Ok(v) = serde_json::from_str::<Value>(&text) {
            if let Some(arr) = v.get("data").and_then(|d| d.as_array()) {
                for item in arr {
                    let Some(id) = item
                        .get("id")
                        .and_then(|s| s.as_str())
                        .map(|s| s.trim().to_ascii_lowercase())
                        .filter(|s| !s.is_empty())
                    else {
                        continue;
                    };
                    let Some(attr) = item.get("attributes") else {
                        continue;
                    };
                    let default_tag = attr
                        .get("defaultLanguageTag")
                        .and_then(|s| s.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let supported_tags: Vec<String> = attr
                        .get("supportedLanguageTags")
                        .and_then(|a| a.as_array())
                        .map(|a| {
                            a.iter()
                                .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                                .filter(|s| !s.is_empty())
                                .collect()
                        })
                        .unwrap_or_default();
                    if !default_tag.is_empty() || !supported_tags.is_empty() {
                        map.insert(id, StorefrontLangInfo { default_tag, supported_tags });
                    }
                }
            }
        }
    }
    map
});

fn build_accept_lang(tag: &str) -> String {
    let primary = tag.split('-').next().unwrap_or(tag);
    if primary.eq_ignore_ascii_case(tag) {
        format!("{};q=0.9", tag)
    } else {
        format!("{},{};q=0.9", tag, primary)
    }
}

fn match_supported_lang(sf: &str, desired_tag: &str) -> Option<String> {
    let info = STOREFRONT_LANGS.get(&sf.to_ascii_lowercase())?;
    if let Some(t) = info.supported_tags.iter().find(|t| t.eq_ignore_ascii_case(desired_tag)) {
        return Some(t.clone());
    }
    let desired_lower = desired_tag.to_ascii_lowercase();
    if desired_lower.starts_with("zh") {
        let want_hant = desired_lower.contains("hant")
            || desired_lower.ends_with("-tw")
            || desired_lower.ends_with("-hk")
            || desired_lower.ends_with("-mo");
        let want_hans = desired_lower.contains("hans")
            || desired_lower.ends_with("-cn")
            || desired_lower == "zh";
        if want_hant {
            return info.supported_tags.iter().find(|t| {
                let tl = t.to_ascii_lowercase();
                tl.contains("hant") || tl.ends_with("-tw") || tl.ends_with("-hk") || tl.ends_with("-mo")
            }).cloned();
        }
        if want_hans {
            return info.supported_tags.iter().find(|t| {
                let tl = t.to_ascii_lowercase();
                tl.contains("hans") || tl.ends_with("-cn")
            }).cloned();
        }
        return None;
    }
    let primary = desired_lower.split('-').next().unwrap_or("");
    if !primary.is_empty() {
        if let Some(t) = info.supported_tags.iter().find(|t| {
            t.to_ascii_lowercase().split('-').next() == Some(primary)
        }) {
            return Some(t.clone());
        }
    }
    None
}

fn find_storefront_for_tag(desired_tag: &str) -> Option<(String, String)> {
    let mut fallback: Option<(String, String)> = None;
    for (sf, info) in STOREFRONT_LANGS.iter() {
        if let Some(matched) = match_supported_lang(sf, desired_tag) {
            if info.default_tag.eq_ignore_ascii_case(&matched) {
                return Some((sf.clone(), matched));
            }
            if fallback.is_none() {
                fallback = Some((sf.clone(), matched));
            }
        }
    }
    fallback
}

pub fn storefront_lang_pair(sf: &str) -> (String, String) {
    let sf_lower = sf.to_ascii_lowercase();
    if let Some(info) = STOREFRONT_LANGS.get(&sf_lower) {
        if !info.default_tag.is_empty() {
            return (info.default_tag.clone(), build_accept_lang(&info.default_tag));
        }
    }
    let accept = lyric_lang_param_for(&sf_lower);
    let lang = accept.split(',').next().unwrap_or("en-US");
    (lang.to_string(), accept.to_string())
}

pub fn resolve_lang_target(custom_lang: Option<&str>) -> Option<(String, String, String)> {
    let raw = custom_lang.map(str::trim).filter(|s| !s.is_empty())?;
    let first = raw
        .split(|c| c == ',' || c == '，')
        .map(str::trim)
        .find(|s| !s.is_empty())?;
    let norm = first.replace('_', "-");
    let lower = norm.to_ascii_lowercase();
    let mapped: Option<(&str, &str)> = match lower.as_str() {
        "cn" | "zh" | "zh-cn" | "zh-hans" | "zh-hans-cn" => Some(("cn", "zh-Hans-CN")),
        "tw" | "zh-tw" | "zh-hant" | "zh-hant-tw" => Some(("tw", "zh-Hant-TW")),
        "hk" | "zh-hk" | "zh-hant-hk" => Some(("hk", "zh-Hant-HK")),
        "mo" | "zh-mo" | "zh-hant-mo" => Some(("mo", "zh-Hant-MO")),
        "en" | "us" | "en-us" => Some(("us", "en-US")),
        "gb" | "uk" | "en-gb" => Some(("gb", "en-GB")),
        "au" | "en-au" => Some(("au", "en-AU")),
        "ca" | "en-ca" => Some(("ca", "en-CA")),
        "jp" | "ja" | "ja-jp" => Some(("jp", "ja")),
        "kr" | "ko" | "ko-kr" => Some(("kr", "ko")),
        "de" | "de-de" => Some(("de", "de-DE")),
        "fr" | "fr-fr" => Some(("fr", "fr-FR")),
        "es" | "es-es" => Some(("es", "es-ES")),
        "mx" | "es-mx" => Some(("mx", "es-MX")),
        "it" | "it-it" => Some(("it", "it")),
        "ru" | "ru-ru" => Some(("ru", "ru")),
        "br" | "pt-br" => Some(("br", "pt-BR")),
        "pt" | "pt-pt" => Some(("pt", "pt-PT")),
        "nl" | "nl-nl" => Some(("nl", "nl")),
        "se" | "sv" | "sv-se" => Some(("se", "sv")),
        "tr" | "tr-tr" => Some(("tr", "tr")),
        "id" | "id-id" => Some(("id", "id")),
        "th" | "th-th" => Some(("th", "th")),
        "vn" | "vi" | "vi-vn" => Some(("vn", "vi")),
        _ => None,
    };
    if let Some((target_sf, raw_tag)) = mapped {
        let final_tag = match_supported_lang(target_sf, raw_tag).unwrap_or_else(|| raw_tag.to_string());
        return Some((target_sf.to_string(), final_tag.clone(), build_accept_lang(&final_tag)));
    }
    if !norm.contains('-') {
        if let Some(matched) = match_supported_lang(&lower, &lower) {
            return Some((lower, matched.clone(), build_accept_lang(&matched)));
        }
        if let Some((found_sf, matched)) = find_storefront_for_tag(&norm) {
            return Some((found_sf, matched.clone(), build_accept_lang(&matched)));
        }
        if let Some(info) = STOREFRONT_LANGS.get(&lower) {
            if !info.default_tag.is_empty() {
                return Some((lower, info.default_tag.clone(), build_accept_lang(&info.default_tag)));
            }
        }
        return None;
    }
    if let Some((found_sf, matched)) = find_storefront_for_tag(&norm) {
        return Some((found_sf, matched.clone(), build_accept_lang(&matched)));
    }
    None
}

pub fn resolve_lang_pair(sf: &str, custom_lang: Option<&str>) -> (String, String) {
    let sf_lower = sf.to_ascii_lowercase();
    if let Some(raw) = custom_lang.map(str::trim).filter(|s| !s.is_empty()) {
        if STOREFRONT_LANGS.contains_key(&sf_lower) {
            for part in raw.split(|c| c == ',' || c == '，') {
                let p = part.trim();
                if p.is_empty() {
                    continue;
                }
                if let Some((_, desired_tag, _)) = resolve_lang_target(Some(p)) {
                    if let Some(native_tag) = match_supported_lang(&sf_lower, &desired_tag) {
                        return (native_tag.clone(), build_accept_lang(&native_tag));
                    }
                }
            }
            return storefront_lang_pair(&sf_lower);
        }
    }
    storefront_lang_pair(&sf_lower)
}

fn lyric_target_prefix_for(sf: &str) -> &'static str {
    match sf {
        "jp" | "ja" => "ja",
        "kr" | "ko" => "ko",
        "fr" => "fr",
        "de" => "de",
        "es" | "mx" => "es",
        "it" => "it",
        "ru" => "ru",
        "br" | "pt" => "pt",
        "nl" => "nl",
        "se" | "sv" => "sv",
        "tr" => "tr",
        "id" => "id",
        "th" => "th",
        "vn" | "vi" => "vi",
        _ => "en",
    }
}

fn parse_time_seconds(time_str: &str) -> Option<f64> {
    let cleaned = time_str.trim().trim_end_matches('s');
    if cleaned.contains(':') {
        let parts: Vec<&str> = cleaned.split(':').collect();
        if parts.len() >= 2 {
            let s: f64 = parts[parts.len() - 1].parse().ok()?;
            let mut m: f64 = parts[parts.len() - 2].parse().ok()?;
            if parts.len() > 2 {
                let h: f64 = parts[parts.len() - 3].parse().ok()?;
                m += h * 60.0;
            }
            return Some(m * 60.0 + s);
        }
        None
    } else {
        cleaned.parse::<f64>().ok()
    }
}

fn format_time_parts(secs: f64) -> (u64, u64, u64) {
    let total_cs = (secs.max(0.0) * 100.0).round() as u64;
    let m = total_cs / 6000;
    let rem = total_cs % 6000;
    (m, rem / 100, rem % 100)
}

fn format_line_time(secs: f64) -> String {
    let (m, s, cs) = format_time_parts(secs);
    format!("[{:02}:{:02}.{:02}]", m, s, cs)
}

fn format_word_time(secs: f64) -> String {
    let (m, s, cs) = format_time_parts(secs);
    format!("<{:02}:{:02}.{:02}>", m, s, cs)
}

pub fn convert_time_with_offset(time_str: &str, offset_sec: f64) -> String {
    match parse_time_seconds(time_str) {
        Some(secs) => format_line_time((secs + offset_sec).max(0.0)),
        None => "[00:00.00]".to_string(),
    }
}

fn is_cjk(c: char) -> bool {
    ('\u{4E00}'..='\u{9FFF}').contains(&c)
        || ('\u{3400}'..='\u{4DBF}').contains(&c)
        || ('\u{3040}'..='\u{30FF}').contains(&c)
        || ('\u{AC00}'..='\u{D7AF}').contains(&c)
}

fn is_phrase_break_punct(c: char) -> bool {
    matches!(
        c,
        ',' | '，' | '、' | ';' | '；' | ':' | '：' | '!' | '！' | '?' | '？' | '…' | '—' | '。'
    )
}

fn is_open_punct(c: char) -> bool {
    matches!(c, '(' | '（' | '[' | '【' | '《' | '「' | '『' | '“' | '‘' | '‹' | '«')
}

fn is_trail_punct(c: char) -> bool {
    matches!(
        c,
        ')' | '）'
            | ']'
            | '】'
            | '》'
            | '」'
            | '』'
            | '”'
            | '’'
            | '›'
            | '»'
            | ','
            | '，'
            | '.'
            | '。'
            | '、'
            | ';'
            | '；'
            | ':'
            | '：'
            | '!'
            | '！'
            | '?'
            | '？'
            | '…'
            | '—'
            | '~'
            | '～'
    )
}

fn find_tag_close(bytes: &[u8], start: usize) -> Option<usize> {
    let mut i = start;
    let mut quote: u8 = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if quote != 0 {
            if b == quote {
                quote = 0;
            }
        } else if b == b'"' || b == b'\'' {
            quote = b;
        } else if b == b'>' {
            return Some(i);
        }
        i += 1;
    }
    None
}

static TRANS_DIV_ANY_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?is)<div[^>]*ttm:role="x-translation"[^>]*>(.*?)</div>"#).unwrap());
static LANG_ATTR_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)xml:lang="([^"]+)""#).unwrap());
static TRANS_OLD_SCOPE_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?is)<translations[^>]*>(.*?)</translations>").unwrap());
static TRANS_OLD_NODE_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?is)<translation[^>]*>(.*?)</translation>").unwrap());
static P_PATTERN: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?is)<p\b([^>]*)>(.*?)</p>").unwrap());
static BEGIN_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)begin="([^"]+)""#).unwrap());
static END_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)end="([^"]+)""#).unwrap());
static TAG_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"<[^>]+>").unwrap());
static KEY_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)itunes:key="([^"]+)""#).unwrap());
static MULTI_SPACE_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r" +").unwrap());
static HAS_TRANS_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)(<text[^>]*for=|ttm:role="x-translation")"#).unwrap());
static NETEASE_TS_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^(?:\[-?\d{1,3}:\d{2}(?:[.:]\d{1,4})?(?:-\d+)?\]\s*)+").unwrap());
static WORD_TS_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"<-?\d{1,3}:\d{2}(?:[.:]\d{1,4})?(?:-\d+)?>").unwrap());
static LRC_META_TAG_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\[[A-Za-z][A-Za-z0-9_-]*:[^\]]*\]$").unwrap());
static LRC_LINE_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\[(\d{2,}):(\d{2})(?:[.:](\d{1,3}))?\](.*)").unwrap());
static AUDIO_TAG_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?is)<audio\b([^>]*)>").unwrap());
static ROLE_SPATIAL_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)\brole\s*=\s*["']spatial["']"#).unwrap());
static LYRIC_OFFSET_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)\blyricOffset\s*=\s*["']([^"']+)["']"#).unwrap());

fn extract_spatial_lyric_offset(ttml: &str) -> f64 {
    for cap in AUDIO_TAG_RE.captures_iter(ttml) {
        let attrs = &cap[1];
        if ROLE_SPATIAL_RE.is_match(attrs) {
            if let Some(off_cap) = LYRIC_OFFSET_RE.captures(attrs) {
                if let Ok(val) = off_cap[1].trim().trim_end_matches('s').parse::<f64>() {
                    if val.is_finite() {
                        return val;
                    }
                }
            }
        }
    }
    0.0
}

fn has_ttm_role(attrs: &str, role: &str) -> bool {
    let lower = attrs.to_ascii_lowercase();
    let needle_dq = format!("ttm:role=\"{}\"", role);
    let needle_sq = format!("ttm:role='{}'", role);
    lower.contains(&needle_dq) || lower.contains(&needle_sq)
}

fn has_outer_parens(text: &str) -> bool {
    let chars: Vec<char> = text.trim().chars().collect();
    if chars.len() < 2 {
        return false;
    }
    let open = chars[0];
    let close = match open {
        '(' => ')',
        '（' => '）',
        _ => return false,
    };
    if *chars.last().unwrap() != close {
        return false;
    }
    let mut depth = 0usize;
    for (idx, &ch) in chars.iter().enumerate() {
        if ch == open {
            depth += 1;
        } else if ch == close {
            depth -= 1;
            if depth == 0 {
                return idx == chars.len() - 1;
            }
        }
    }
    false
}

fn ensure_bg_parens(text: &str) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() || has_outer_parens(trimmed) {
        trimmed.to_string()
    } else {
        format!("({})", trimmed)
    }
}

fn insert_cp_in_leading_paren(text: &str) -> String {
    let trimmed = text.trim_start();
    if trimmed.is_empty() {
        return text.to_string();
    }
    let leading_ws = &text[..text.len() - trimmed.len()];
    let first = trimmed.chars().next().unwrap();
    if first == '(' || first == '（' {
        let open_len = first.len_utf8();
        let rest = trimmed[open_len..].trim_start();
        if rest.starts_with("CP：") || rest.starts_with("CP:") {
            text.to_string()
        } else {
            format!("{}{}CP：{}", leading_ws, &trimmed[..open_len], rest)
        }
    } else if trimmed.starts_with("CP：") || trimmed.starts_with("CP:") {
        text.to_string()
    } else {
        format!("{}CP：{}", leading_ws, trimmed)
    }
}

fn format_bg_cp(text: &str) -> String {
    insert_cp_in_leading_paren(&ensure_bg_parens(text))
}

fn decode_plain_xml(xml: &str) -> String {
    let stripped = TAG_RE.replace_all(xml, "");
    let decoded = decode_html_entities(&stripped);
    MULTI_SPACE_RE.replace_all(&decoded, " ").trim().to_string()
}

fn split_role_spans(xml: &str, role: &str) -> (String, Vec<String>, bool) {
    let bytes = xml.as_bytes();
    let n = bytes.len();
    let mut i = 0;
    let mut main_out = String::with_capacity(xml.len());
    let mut extracted = Vec::new();
    let mut first_role_before_main = false;
    let mut seen_main_text = false;
    let mut cursor = 0;

    let mut depth = 0usize;
    let mut capture_depth: Option<usize> = None;
    let mut capture_outer_start = 0usize;
    let mut capture_inner_start = 0usize;

    while i < n {
        if bytes[i] == b'<' {
            if i + 5 <= n
                && bytes[i + 1..i + 5].eq_ignore_ascii_case(b"span")
                && (i + 5 == n
                    || bytes[i + 5].is_ascii_whitespace()
                    || bytes[i + 5] == b'>'
                    || bytes[i + 5] == b'/')
            {
                if let Some(gt) = find_tag_close(bytes, i + 5) {
                    let self_closing = gt > i + 5 && bytes[gt - 1] == b'/';
                    if !self_closing {
                        depth += 1;
                        if capture_depth.is_none() && has_ttm_role(&xml[i + 5..gt], role) {
                            let before_chunk = &xml[cursor..i];
                            if !TAG_RE.replace_all(before_chunk, "").trim().is_empty() {
                                seen_main_text = true;
                            }
                            if extracted.is_empty() && !seen_main_text {
                                first_role_before_main = true;
                            }
                            main_out.push_str(before_chunk);
                            capture_depth = Some(depth);
                            capture_outer_start = i;
                            capture_inner_start = gt + 1;
                        }
                    }
                    i = gt + 1;
                    continue;
                }
            } else if i + 6 <= n
                && bytes[i + 1..i + 6].eq_ignore_ascii_case(b"/span")
                && (i + 6 == n || bytes[i + 6].is_ascii_whitespace() || bytes[i + 6] == b'>')
            {
                if let Some(gt) = find_tag_close(bytes, i + 6) {
                    if let Some(cd) = capture_depth {
                        if depth == cd {
                            extracted.push(xml[capture_inner_start..i].to_string());
                            cursor = gt + 1;
                            capture_depth = None;
                        }
                    }
                    if depth > 0 {
                        depth -= 1;
                    }
                    i = gt + 1;
                    continue;
                }
            }
        }
        i += 1;
    }

    if capture_depth.is_some() {
        main_out.push_str(&xml[capture_outer_start..]);
    } else if cursor < n {
        main_out.push_str(&xml[cursor..]);
    }

    (main_out, extracted, first_role_before_main)
}

fn split_paren_bg(text: &str, bg_first: bool) -> Option<(String, String)> {
    let trimmed = text.trim();
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() < 3 {
        return None;
    }
    if !bg_first {
        let last = *chars.last()?;
        let open = match last {
            ')' => '(',
            '）' => '（',
            _ => return None,
        };
        let mut depth = 0usize;
        let mut open_idx = None;
        for (idx, &ch) in chars.iter().enumerate().rev() {
            if ch == last {
                depth += 1;
            } else if ch == open {
                depth -= 1;
                if depth == 0 {
                    open_idx = Some(idx);
                    break;
                }
            }
        }
        let oi = open_idx?;
        if oi == 0 || oi + 2 > chars.len() - 1 {
            return None;
        }
        let main_part: String = chars[..oi].iter().collect();
        let bg_part: String = chars[oi..].iter().collect();
        if !main_part.trim().is_empty() && !bg_part.trim().is_empty() {
            return Some((main_part.trim().to_string(), bg_part.trim().to_string()));
        }
    } else {
        let first = chars[0];
        let close = match first {
            '(' => ')',
            '（' => '）',
            _ => return None,
        };
        let mut depth = 0usize;
        let mut close_idx = None;
        for (idx, &ch) in chars.iter().enumerate() {
            if ch == first {
                depth += 1;
            } else if ch == close {
                depth -= 1;
                if depth == 0 {
                    close_idx = Some(idx);
                    break;
                }
            }
        }
        let ci = close_idx?;
        if ci <= 1 || ci + 1 >= chars.len() {
            return None;
        }
        let bg_part: String = chars[..=ci].iter().collect();
        let main_part: String = chars[ci + 1..].iter().collect();
        if !main_part.trim().is_empty() && !bg_part.trim().is_empty() {
            return Some((main_part.trim().to_string(), bg_part.trim().to_string()));
        }
    }
    None
}

fn extract_ttml_line(xml_content: &str, mark_bg_prefix: bool, offset_sec: f64) -> (String, Vec<TimedToken>) {
    if xml_content.is_empty() {
        return (String::new(), Vec::new());
    }

    let bytes = xml_content.as_bytes();
    let n = bytes.len();
    let mut i = 0;
    let mut stack: Vec<SpanFrame> = Vec::new();
    let mut leaf_spans: Vec<LeafSpan> = Vec::new();
    let mut bg_group_counter = 0usize;

    while i < n {
        if bytes[i] == b'<' {
            if i + 5 <= n
                && bytes[i + 1..i + 5].eq_ignore_ascii_case(b"span")
                && (i + 5 == n
                    || bytes[i + 5].is_ascii_whitespace()
                    || bytes[i + 5] == b'>'
                    || bytes[i + 5] == b'/')
            {
                if let Some(gt) = find_tag_close(bytes, i + 5) {
                    let self_closing = gt > i + 5 && bytes[gt - 1] == b'/';
                    if !self_closing {
                        let attrs = &xml_content[i + 5..gt];
                        let begin = BEGIN_RE
                            .captures(attrs)
                            .and_then(|c| c.get(1))
                            .and_then(|m| parse_time_seconds(m.as_str()))
                            .map(|s| (s + offset_sec).max(0.0));
                        let end = END_RE
                            .captures(attrs)
                            .and_then(|c| c.get(1))
                            .and_then(|m| parse_time_seconds(m.as_str()))
                            .map(|s| (s + offset_sec).max(0.0));
                        let parent_bg_group = stack.last().map(|f| f.bg_group).unwrap_or(0);
                        let is_this_bg = has_ttm_role(attrs, "x-bg");
                        let bg_group = if is_this_bg && parent_bg_group == 0 {
                            bg_group_counter += 1;
                            bg_group_counter
                        } else {
                            parent_bg_group
                        };
                        stack.push(SpanFrame {
                            tag_start: i,
                            content_start: gt + 1,
                            begin,
                            end,
                            has_timed_child: false,
                            is_bg: bg_group > 0,
                            bg_group,
                        });
                    }
                    i = gt + 1;
                    continue;
                }
            } else if i + 6 <= n
                && bytes[i + 1..i + 6].eq_ignore_ascii_case(b"/span")
                && (i + 6 == n || bytes[i + 6].is_ascii_whitespace() || bytes[i + 6] == b'>')
            {
                if let Some(gt) = find_tag_close(bytes, i + 6) {
                    if let Some(frame) = stack.pop() {
                        if let (Some(b), Some(e)) = (frame.begin, frame.end) {
                            if !frame.has_timed_child {
                                if let Some(parent) = stack.last_mut() {
                                    parent.has_timed_child = true;
                                }
                                leaf_spans.push(LeafSpan {
                                    start_byte: frame.tag_start,
                                    end_byte: gt + 1,
                                    inner_start: frame.content_start,
                                    inner_end: i,
                                    begin_sec: b,
                                    end_sec: e,
                                    is_bg: frame.is_bg,
                                    bg_group: frame.bg_group,
                                });
                            } else if let Some(parent) = stack.last_mut() {
                                parent.has_timed_child = true;
                            }
                        } else if frame.has_timed_child {
                            if let Some(parent) = stack.last_mut() {
                                parent.has_timed_child = true;
                            }
                        }
                    }
                    i = gt + 1;
                    continue;
                }
            }
        }
        i += 1;
    }

    if leaf_spans.is_empty() {
        if mark_bg_prefix {
            let (main_xml, bg_xmls, bg_first) = split_role_spans(xml_content, "x-bg");
            if !bg_xmls.is_empty() {
                let main_plain = decode_plain_xml(&main_xml);
                let bg_parts: Vec<String> = bg_xmls
                    .iter()
                    .map(|b| decode_plain_xml(b))
                    .filter(|s| !s.is_empty())
                    .map(|s| format_bg_cp(&s))
                    .collect();
                let bg_plain = bg_parts.join(" ");
                let combined = if main_plain.is_empty() {
                    bg_plain
                } else if bg_plain.is_empty() {
                    main_plain
                } else if bg_first {
                    format!("{} {}", bg_plain, main_plain)
                } else {
                    format!("{} {}", main_plain, bg_plain)
                };
                return (combined, Vec::new());
            }
        }
        return (decode_plain_xml(xml_content), Vec::new());
    }

    leaf_spans.sort_by_key(|s| s.start_byte);

    let mut bg_bounds: std::collections::HashMap<usize, (usize, usize)> = std::collections::HashMap::new();
    if mark_bg_prefix {
        for (idx, span) in leaf_spans.iter().enumerate() {
            if span.is_bg {
                let inner_plain = TAG_RE.replace_all(&xml_content[span.inner_start..span.inner_end], "");
                let inner_decoded = decode_html_entities(&inner_plain);
                if !inner_decoded.trim().is_empty() {
                    bg_bounds
                        .entry(span.bg_group)
                        .and_modify(|(_, last)| *last = idx)
                        .or_insert((idx, idx));
                }
            }
        }
    }

    let mut out = String::new();
    let mut tokens: Vec<TimedToken> = Vec::new();
    let mut last_end = String::new();
    let mut cursor = 0;

    for (idx, span) in leaf_spans.iter().enumerate() {
        if span.start_byte > cursor {
            let gap_plain = TAG_RE.replace_all(&xml_content[cursor..span.start_byte], "");
            let gap_decoded = decode_html_entities(&gap_plain);
            if let Some(prev) = tokens.last_mut() {
                if gap_decoded.chars().any(|c| c.is_whitespace()) {
                    prev.has_space_after = true;
                }
                if gap_decoded
                    .chars()
                    .any(|c| is_phrase_break_punct(c) || c == '.')
                {
                    prev.has_break_punct_after = true;
                }
            }
            out.push_str(&gap_decoded);
        }
        let inner_plain = TAG_RE.replace_all(&xml_content[span.inner_start..span.inner_end], "");
        let inner_decoded = decode_html_entities(&inner_plain).into_owned();
        if let Some(prev) = tokens.last_mut() {
            if inner_decoded
                .chars()
                .next()
                .map(|c| c.is_whitespace())
                .unwrap_or(false)
            {
                prev.has_space_after = true;
            }
        }
        let mut display_text = inner_decoded.clone();
        if mark_bg_prefix && span.is_bg {
            if let Some(&(first_idx, last_idx)) = bg_bounds.get(&span.bg_group) {
                if idx == first_idx {
                    if out.ends_with('(') {
                        out.pop();
                        display_text = insert_cp_in_leading_paren(&format!("({}", display_text.trim_start()));
                    } else if out.ends_with('（') {
                        out.pop();
                        display_text = insert_cp_in_leading_paren(&format!("（{}", display_text.trim_start()));
                    } else if out.trim_end().ends_with('(') || out.trim_end().ends_with('（') {
                        display_text = insert_cp_in_leading_paren(&display_text);
                    } else if display_text.trim_start().starts_with('(')
                        || display_text.trim_start().starts_with('（')
                    {
                        display_text = insert_cp_in_leading_paren(&display_text);
                    } else {
                        let trimmed = display_text.trim_start();
                        let lead_len = display_text.len() - trimmed.len();
                        let prefixed = insert_cp_in_leading_paren(trimmed);
                        display_text = format!("{}({}", &display_text[..lead_len], prefixed);
                    }
                }
                if idx == last_idx {
                    let close_in_self = display_text.trim_end().ends_with(')')
                        || display_text.trim_end().ends_with('）');
                    let next_slice_end = if idx + 1 < leaf_spans.len() {
                        leaf_spans[idx + 1].start_byte
                    } else {
                        xml_content.len()
                    };
                    let after_plain = TAG_RE.replace_all(&xml_content[span.end_byte..next_slice_end], "");
                    let after_decoded = decode_html_entities(&after_plain);
                    let close_in_after = after_decoded.trim_start().starts_with(')')
                        || after_decoded.trim_start().starts_with('）');
                    if !close_in_self && !close_in_after {
                        let trimmed_end = display_text.trim_end();
                        let trail = &display_text[trimmed_end.len()..];
                        display_text = format!("{}){}", trimmed_end, trail);
                    }
                }
            }
        }
        let b_tag = format_word_time(span.begin_sec);
        let e_tag = format_word_time(span.end_sec);
        out.push_str(&b_tag);
        out.push_str(&display_text);
        last_end = e_tag;
        let has_space_after = inner_decoded
            .chars()
            .last()
            .map(|c| c.is_whitespace())
            .unwrap_or(false);
        let has_break_punct_after = inner_decoded
            .trim_end()
            .chars()
            .last()
            .map(|c| is_phrase_break_punct(c) || c == '.')
            .unwrap_or(false);
        tokens.push(TimedToken {
            start: span.begin_sec,
            end: span.end_sec,
            text: inner_decoded,
            is_bg: span.is_bg,
            has_space_after,
            has_break_punct_after,
        });
        cursor = span.end_byte;
    }

    if cursor < xml_content.len() {
        let tail_plain = TAG_RE.replace_all(&xml_content[cursor..], "");
        let tail_decoded = decode_html_entities(&tail_plain);
        if let Some(prev) = tokens.last_mut() {
            if tail_decoded.chars().any(|c| c.is_whitespace()) {
                prev.has_space_after = true;
            }
            if tail_decoded
                .chars()
                .any(|c| is_phrase_break_punct(c) || c == '.')
            {
                prev.has_break_punct_after = true;
            }
        }
        out.push_str(&tail_decoded);
    }

    let collapsed = MULTI_SPACE_RE.replace_all(&out, " ").trim().to_string();
    let final_text = if !tokens.is_empty() {
        format!("{}{}", collapsed, last_end)
    } else {
        collapsed
    };
    (final_text, tokens)
}

fn split_translation_phrases(text: &str) -> Vec<(String, String)> {
    let chars: Vec<char> = text.chars().collect();
    let has_cjk = chars.iter().any(|&c| is_cjk(c));
    let mut phrases: Vec<(String, String)> = Vec::new();
    let mut body = String::new();
    let mut i = 0;

    while i < chars.len() {
        let c = chars[i];
        let is_cjk_space_break = if has_cjk && c.is_whitespace() {
            if c == '\u{3000}' {
                true
            } else {
                let mut sp_end = i;
                while sp_end < chars.len() && chars[sp_end].is_whitespace() {
                    sp_end += 1;
                }
                let sp_len = sp_end - i;
                let prev_cjk = body.chars().rev().find(|ch| !ch.is_whitespace()).map(is_cjk).unwrap_or(false);
                let next_cjk = chars.get(sp_end).copied().map(is_cjk).unwrap_or(false);
                sp_len >= 2 || (prev_cjk && next_cjk)
            }
        } else {
            false
        };

        if is_phrase_break_punct(c) || is_cjk_space_break {
            let mut sep = String::new();
            while i < chars.len() && (is_phrase_break_punct(chars[i]) || chars[i].is_whitespace()) {
                sep.push(chars[i]);
                i += 1;
            }
            if !body.trim().is_empty() {
                phrases.push((std::mem::take(&mut body), sep));
            } else {
                body.push_str(&sep);
            }
        } else {
            body.push(c);
            i += 1;
        }
    }

    if !body.is_empty() {
        if body.trim().is_empty() && !phrases.is_empty() {
            if let Some(last) = phrases.last_mut() {
                last.1.push_str(&body);
            }
        } else {
            phrases.push((body, String::new()));
        }
    }

    phrases
}

fn tokenize_translation_units(text: &str) -> Vec<(String, f64)> {
    let chars: Vec<char> = text.chars().collect();
    let mut units: Vec<(String, f64)> = Vec::new();
    let mut prefix = String::new();
    let mut i = 0;

    while i < chars.len() {
        let c = chars[i];
        if is_open_punct(c) {
            prefix.push(c);
            i += 1;
        } else if is_cjk(c) {
            let mut unit = std::mem::take(&mut prefix);
            unit.push(c);
            i += 1;
            while i < chars.len() && (is_trail_punct(chars[i]) || chars[i].is_whitespace()) {
                unit.push(chars[i]);
                i += 1;
            }
            units.push((unit, 1.0));
        } else if c.is_alphanumeric() || c == '\'' || c == '-' {
            let mut unit = std::mem::take(&mut prefix);
            let mut word_body = String::new();
            while i < chars.len() && (chars[i].is_alphanumeric() || chars[i] == '\'' || chars[i] == '-') {
                unit.push(chars[i]);
                word_body.push(chars[i]);
                i += 1;
            }
            while i < chars.len() && (is_trail_punct(chars[i]) || chars[i].is_whitespace()) {
                unit.push(chars[i]);
                i += 1;
            }
            let w = token_weight(&word_body);
            units.push((unit, w));
        } else {
            if let Some(last) = units.last_mut() {
                last.0.push(c);
            } else {
                prefix.push(c);
            }
            i += 1;
        }
    }

    if !prefix.is_empty() {
        if let Some(last) = units.last_mut() {
            last.0.push_str(&prefix);
        } else {
            units.push((prefix, 1.0));
        }
    }

    units
}

fn estimate_latin_syllables(word: &str) -> f64 {
    let mut syllables = 0usize;
    let mut prev_vowel = false;
    let mut letter_count = 0usize;
    let mut last_char = '\0';
    for c in word.chars() {
        if c.is_ascii_alphabetic() {
            let lc = c.to_ascii_lowercase();
            let is_v = matches!(lc, 'a' | 'e' | 'i' | 'o' | 'u' | 'y');
            if is_v && !prev_vowel {
                syllables += 1;
            }
            prev_vowel = is_v;
            letter_count += 1;
            last_char = lc;
        } else if !matches!(c, '\'' | '-') {
            prev_vowel = false;
        }
    }
    if last_char == 'e' && syllables > 1 && letter_count > 2 {
        syllables -= 1;
    }
    if syllables == 0 && letter_count > 0 {
        syllables = 1;
    }
    syllables as f64
}

fn token_weight(text: &str) -> f64 {
    let mut cjk_count = 0usize;
    let mut alnum_count = 0usize;
    for c in text.chars() {
        if is_cjk(c) {
            cjk_count += 1;
        } else if c.is_alphanumeric() {
            alnum_count += 1;
        }
    }
    let latin_w = if alnum_count > 0 {
        let syl = estimate_latin_syllables(text);
        let root_w = (alnum_count as f64).sqrt().max(1.0);
        if syl > 0.0 {
            0.65 * syl + 0.35 * root_w
        } else {
            root_w
        }
    } else {
        0.0
    };
    if cjk_count > 0 {
        (cjk_count as f64) + latin_w
    } else if latin_w > 0.0 {
        latin_w
    } else {
        1.0
    }
}

fn is_intra_latin_join(cur: &TimedToken, nxt: &TimedToken) -> bool {
    if cur.has_space_after || cur.has_break_punct_after {
        return false;
    }
    if (nxt.start - cur.end) >= 0.15 {
        return false;
    }
    let cur_has_cjk = cur.text.chars().any(is_cjk);
    let nxt_has_cjk = nxt.text.chars().any(is_cjk);
    if cur_has_cjk || nxt_has_cjk {
        return false;
    }
    let cur_has_latin = cur.text.chars().any(|c| c.is_alphanumeric());
    let nxt_has_latin = nxt.text.chars().any(|c| c.is_alphanumeric());
    cur_has_latin && nxt_has_latin
}

fn compute_token_weights(tokens: &[TimedToken]) -> Vec<f64> {
    let n = tokens.len();
    if n == 0 {
        return Vec::new();
    }

    let mut text_weights = vec![0.0f64; n];
    let mut i = 0usize;
    while i < n {
        let mut j = i + 1;
        while j < n && is_intra_latin_join(&tokens[j - 1], &tokens[j]) {
            j += 1;
        }
        if j == i + 1 {
            text_weights[i] = token_weight(&tokens[i].text);
        } else {
            let mut combined = String::new();
            let mut group_durs = Vec::with_capacity(j - i);
            for tok in &tokens[i..j] {
                combined.push_str(tok.text.trim());
                group_durs.push((tok.end - tok.start).max(0.04));
            }
            let word_w = token_weight(&combined);
            let sum_d: f64 = group_durs.iter().sum::<f64>().max(1e-9);
            for (offset, &d) in group_durs.iter().enumerate() {
                text_weights[i + offset] = word_w * (d / sum_d);
            }
        }
        i = j;
    }

    let damped_durs: Vec<f64> = tokens
        .iter()
        .map(|t| (t.end - t.start).max(0.02).powf(0.55))
        .collect();

    let sum_tw: f64 = text_weights.iter().sum::<f64>().max(1e-9);
    let sum_dd: f64 = damped_durs.iter().sum::<f64>().max(1e-9);

    let mut blended = Vec::with_capacity(n);
    for idx in 0..n {
        let w = 0.55 * (text_weights[idx] / sum_tw) + 0.45 * (damped_durs[idx] / sum_dd);
        blended.push(w.max(1e-6));
    }
    blended
}

fn boundary_split_bonus(tokens: &[TimedToken], idx: usize) -> f64 {
    let cur = &tokens[idx];
    let nxt = &tokens[idx + 1];
    if is_intra_latin_join(cur, nxt) {
        return -1.5;
    }
    let gap = (nxt.start - cur.end).max(0.0);
    let mut bonus = 0.0;
    if cur.has_break_punct_after {
        bonus += 0.35;
    }
    if gap >= 0.08 {
        bonus += (gap * 0.85).min(0.65);
    }
    bonus
}

fn dp_split_phrases(
    phrases: &[(String, String)],
    tokens: &[TimedToken],
    weights: &[f64],
) -> Option<Vec<usize>> {
    let m = phrases.len();
    let n = tokens.len();
    if m <= 1 || n < m || n > 128 {
        return None;
    }

    let phrase_weights: Vec<f64> = phrases
        .iter()
        .map(|(b, _)| token_weight(b).max(1.0))
        .collect();
    let total_pw: f64 = phrase_weights.iter().sum::<f64>().max(1e-9);
    let mut phrase_frac = Vec::with_capacity(m);
    let mut prefix_pf = Vec::with_capacity(m + 1);
    prefix_pf.push(0.0);
    let mut acc_p = 0.0;
    for &w in &phrase_weights {
        let f = w / total_pw;
        phrase_frac.push(f);
        acc_p += f;
        prefix_pf.push(acc_p);
    }

    let total_tw: f64 = weights.iter().sum::<f64>().max(1e-9);
    let mut prefix_tw = Vec::with_capacity(n + 1);
    prefix_tw.push(0.0);
    let mut acc_t = 0.0;
    for &w in weights {
        acc_t += w / total_tw;
        prefix_tw.push(acc_t);
    }

    let mut split_bonuses = Vec::with_capacity(n.saturating_sub(1));
    for idx in 0..n.saturating_sub(1) {
        split_bonuses.push(boundary_split_bonus(tokens, idx));
    }

    let inf = f64::INFINITY;
    let mut dp = vec![vec![inf; n + 1]; m + 1];
    let mut parent = vec![vec![0usize; n + 1]; m + 1];
    dp[0][0] = 0.0;

    for seg in 1..=m {
        let min_end = seg;
        let max_end = n - (m - seg);
        let target_seg_f = phrase_frac[seg - 1];
        let target_cum_f = prefix_pf[seg];
        for end in min_end..=max_end {
            let min_prev = seg - 1;
            let max_prev = end - 1;
            let split_term = if seg < m {
                -split_bonuses[end - 1]
            } else {
                0.0
            };
            let cum_err = (prefix_tw[end] - target_cum_f).powi(2) * 2.0;
            for prev in min_prev..=max_prev {
                let prev_cost = dp[seg - 1][prev];
                if !prev_cost.is_finite() {
                    continue;
                }
                let seg_f = prefix_tw[end] - prefix_tw[prev];
                let seg_err = (seg_f - target_seg_f).powi(2) * 3.0;
                let cost = prev_cost + seg_err + cum_err + split_term;
                if cost < dp[seg][end] {
                    dp[seg][end] = cost;
                    parent[seg][end] = prev;
                }
            }
        }
    }

    if !dp[m][n].is_finite() {
        return None;
    }

    let mut ends = vec![0usize; m];
    let mut cur = n;
    for seg in (1..=m).rev() {
        ends[seg - 1] = cur;
        cur = parent[seg][cur];
    }
    Some(ends)
}

fn interpolate_curve_time(p: f64, curve: &[(f64, f64, f64, f64)]) -> f64 {
    if curve.is_empty() {
        return 0.0;
    }
    let p_clamped = p.clamp(0.0, 1.0);
    if p_clamped >= 1.0 {
        return curve.last().unwrap().3;
    }
    for &(ns, ne, ts, te) in curve {
        if p_clamped < ne {
            let span = (ne - ns).max(1e-9);
            let ratio = ((p_clamped - ns) / span).clamp(0.0, 1.0);
            let dur = (te - ts).max(0.0);
            let curved_ratio = if dur > 0.8 {
                let gamma = (1.0 + ((dur - 0.8) * 0.25).min(0.45)).min(1.45);
                ratio.powf(gamma)
            } else {
                ratio
            };
            return ts + curved_ratio * dur;
        }
    }
    curve.last().unwrap().3
}

fn map_phrase_to_chunk(
    body: &str,
    trailing_sep: &str,
    chunk: &[TimedToken],
    chunk_weights: &[f64],
    next_chunk_start: Option<f64>,
    prepend_cp: bool,
    last_emitted_t: &mut f64,
    out: &mut String,
) {
    let units = tokenize_translation_units(body);
    if units.is_empty() || chunk.is_empty() {
        if prepend_cp {
            out.push_str(&insert_cp_in_leading_paren(body));
        } else {
            out.push_str(body);
        }
        out.push_str(trailing_sep);
        return;
    }

    let total_w: f64 = chunk_weights.iter().sum::<f64>().max(1e-9);
    let mut curve: Vec<(f64, f64, f64, f64)> = Vec::with_capacity(chunk.len());
    let mut acc_w = 0.0;
    for (tok, &w) in chunk.iter().zip(chunk_weights.iter()) {
        let ns = acc_w / total_w;
        acc_w += w;
        let ne = acc_w / total_w;
        curve.push((ns, ne, tok.start, tok.end.max(tok.start)));
    }

    let chunk_end = chunk.last().unwrap().end.max(*last_emitted_t);
    let total_u: f64 = units.iter().map(|u| u.1).sum::<f64>().max(1e-9);

    let mut unit_starts: Vec<f64> = Vec::with_capacity(units.len());
    let mut acc_u = 0.0;
    for &(_, u_w) in &units {
        unit_starts.push(acc_u / total_u);
        acc_u += u_w;
    }

    let mut snap_targets: std::collections::HashMap<usize, f64> = std::collections::HashMap::new();
    for k in 0..chunk.len().saturating_sub(1) {
        let gap = chunk[k + 1].start - chunk[k].end;
        if gap >= 0.25 {
            let p_gap = curve[k].1;
            let mut best_u: Option<(usize, f64)> = None;
            for u_idx in 1..units.len() {
                let dist = (unit_starts[u_idx] - p_gap).abs();
                let u_frac = units[u_idx].1 / total_u;
                let radius = (u_frac * 0.55).max(0.05).min(0.14);
                if dist <= radius {
                    if best_u.map(|(_, bd)| dist < bd).unwrap_or(true) {
                        best_u = Some((u_idx, dist));
                    }
                }
            }
            if let Some((u_idx, _)) = best_u {
                snap_targets.entry(u_idx).or_insert(chunk[k + 1].start);
            }
        }
    }

    for (u_idx, (u_text, _)) in units.into_iter().enumerate() {
        let raw_t = if let Some(&snap_t) = snap_targets.get(&u_idx) {
            snap_t
        } else {
            interpolate_curve_time(unit_starts[u_idx], &curve)
        };
        let t = raw_t.max(*last_emitted_t).min(chunk_end);
        *last_emitted_t = t;
        out.push_str(&format_word_time(t));
        if prepend_cp && u_idx == 0 {
            out.push_str(&insert_cp_in_leading_paren(&u_text));
        } else {
            out.push_str(&u_text);
        }
    }

    if !trailing_sep.is_empty() {
        let has_pause_after = next_chunk_start
            .map(|ns| ns - chunk_end >= 0.05)
            .unwrap_or(false);
        if has_pause_after {
            let sep_t = chunk_end.max(*last_emitted_t);
            *last_emitted_t = sep_t;
            out.push_str(&format_word_time(sep_t));
            out.push_str(trailing_sep);
        } else {
            out.push_str(trailing_sep);
        }
    }
}

fn align_plain_to_tokens(
    trans_text: &str,
    valid_tokens: &[TimedToken],
    prepend_cp: bool,
    emit_final_end: bool,
) -> String {
    let trimmed_trans = trans_text.trim();
    if trimmed_trans.is_empty() {
        return String::new();
    }

    if valid_tokens.is_empty() {
        return if prepend_cp {
            format_bg_cp(trimmed_trans)
        } else {
            trimmed_trans.to_string()
        };
    }

    let prepared = if prepend_cp {
        ensure_bg_parens(trimmed_trans)
    } else {
        trimmed_trans.to_string()
    };

    let weights = compute_token_weights(valid_tokens);
    let phrases = split_translation_phrases(&prepared);
    let mut out = String::new();
    let mut last_emitted_t = 0.0f64;

    if let Some(ends) = dp_split_phrases(&phrases, valid_tokens, &weights) {
        let mut start_idx = 0usize;
        for (seg_idx, (body, sep)) in phrases.iter().enumerate() {
            let end_idx = ends[seg_idx];
            let chunk = &valid_tokens[start_idx..end_idx];
            let chunk_w = &weights[start_idx..end_idx];
            let next_start = if end_idx < valid_tokens.len() {
                Some(valid_tokens[end_idx].start)
            } else {
                None
            };
            map_phrase_to_chunk(
                body,
                sep,
                chunk,
                chunk_w,
                next_start,
                prepend_cp && seg_idx == 0,
                &mut last_emitted_t,
                &mut out,
            );
            start_idx = end_idx;
        }
    } else {
        map_phrase_to_chunk(
            &prepared,
            "",
            valid_tokens,
            &weights,
            None,
            prepend_cp,
            &mut last_emitted_t,
            &mut out,
        );
    }

    if emit_final_end {
        let final_end = valid_tokens.last().unwrap().end.max(last_emitted_t);
        out.push_str(&format_word_time(final_end));
    }
    out
}

fn align_translation_xml_to_ttml(trans_xml: &str, orig_tokens: &[TimedToken]) -> String {
    let valid_tokens: Vec<TimedToken> = orig_tokens
        .iter()
        .filter(|t| !t.text.trim().is_empty() && t.end >= t.start)
        .cloned()
        .collect();

    let (trans_main_xml, trans_bg_xmls, trans_bg_first) = split_role_spans(trans_xml, "x-bg");
    let mut trans_main_plain = decode_plain_xml(&trans_main_xml);
    let mut trans_bg_plain = trans_bg_xmls
        .iter()
        .map(|b| decode_plain_xml(b))
        .filter(|s| !s.is_empty())
        .collect::<Vec<String>>()
        .join(" ");

    if valid_tokens.is_empty() {
        if trans_bg_plain.is_empty() {
            return trans_main_plain;
        }
        let bg_cp = format_bg_cp(&trans_bg_plain);
        if trans_main_plain.is_empty() {
            return bg_cp;
        }
        return if trans_bg_first {
            format!("{} {}", bg_cp, trans_main_plain)
        } else {
            format!("{} {}", trans_main_plain, bg_cp)
        };
    }

    let orig_main: Vec<TimedToken> = valid_tokens.iter().filter(|t| !t.is_bg).cloned().collect();
    let orig_bg: Vec<TimedToken> = valid_tokens.iter().filter(|t| t.is_bg).cloned().collect();
    let orig_bg_first = valid_tokens.first().map(|t| t.is_bg).unwrap_or(false);

    if orig_main.is_empty() && !orig_bg.is_empty() {
        let full_bg = if !trans_bg_plain.is_empty() && !trans_main_plain.is_empty() {
            if trans_bg_first {
                format!("{} {}", trans_bg_plain, trans_main_plain)
            } else {
                format!("{} {}", trans_main_plain, trans_bg_plain)
            }
        } else if !trans_bg_plain.is_empty() {
            trans_bg_plain
        } else {
            trans_main_plain
        };
        return align_plain_to_tokens(&full_bg, &orig_bg, true, true);
    }

    if orig_bg.is_empty() {
        if !trans_bg_plain.is_empty() {
            let combined = if trans_main_plain.is_empty() {
                return align_plain_to_tokens(&trans_bg_plain, &orig_main, true, true);
            } else if trans_bg_first {
                format!("{} {}", format_bg_cp(&trans_bg_plain), trans_main_plain)
            } else {
                format!("{} {}", trans_main_plain, format_bg_cp(&trans_bg_plain))
            };
            return align_plain_to_tokens(&combined, &orig_main, false, true);
        }
        return align_plain_to_tokens(&trans_main_plain, &orig_main, false, true);
    }

    let bg_first = if !trans_bg_plain.is_empty() {
        trans_bg_first
    } else {
        orig_bg_first
    };

    if trans_bg_plain.is_empty() && !trans_main_plain.is_empty() {
        if let Some((m_part, b_part)) = split_paren_bg(&trans_main_plain, bg_first) {
            trans_main_plain = m_part;
            trans_bg_plain = b_part;
        }
    }

    if trans_bg_plain.is_empty() {
        return align_plain_to_tokens(&trans_main_plain, &orig_main, false, true);
    }
    if trans_main_plain.is_empty() {
        return align_plain_to_tokens(&trans_bg_plain, &orig_bg, true, true);
    }

    let main_start = orig_main.first().unwrap().start;
    let main_end = orig_main.last().unwrap().end;
    let bg_start = orig_bg.first().unwrap().start;
    let bg_end = orig_bg.last().unwrap().end;

    if bg_first {
        let emit_first_end = main_start - bg_end >= 0.05 || main_start < bg_end;
        let bg_aligned = align_plain_to_tokens(&trans_bg_plain, &orig_bg, true, emit_first_end);
        let main_aligned = align_plain_to_tokens(&trans_main_plain, &orig_main, false, true);
        format!("{} {}", bg_aligned, main_aligned)
    } else {
        let emit_first_end = bg_start - main_end >= 0.05 || bg_start < main_end;
        let main_aligned = align_plain_to_tokens(&trans_main_plain, &orig_main, false, emit_first_end);
        let bg_aligned = align_plain_to_tokens(&trans_bg_plain, &orig_bg, true, true);
        format!("{} {}", main_aligned, bg_aligned)
    }
}

pub fn parse_ttml_to_lrc_with_offset(ttml: &str, target_lang: &str, no_trans: bool, offset_sec: f64) -> String {
    let mut lines: Vec<String> = Vec::new();
    let sf_lang = if target_lang.trim().is_empty() {
        "cn".to_string()
    } else {
        target_lang.trim().to_lowercase()
    };
    let target_prefix = lyric_target_prefix_for(&sf_lang);
    let is_hant = matches!(sf_lang.as_str(), "tw" | "hk" | "mo");
    let is_cn = sf_lang == "cn";

    let mut trans_scope = String::new();
    let mut any_scope = String::new();

    for caps in TRANS_DIV_ANY_RE.captures_iter(ttml) {
        let block_xml = caps.get(0).map(|m| m.as_str()).unwrap_or("");
        let block_content = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let lang_match = LANG_ATTR_RE
            .captures(block_xml)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str().to_lowercase());
        match lang_match {
            None => {
                if any_scope.is_empty() {
                    any_scope = block_content.to_string();
                }
            }
            Some(lang_val) => {
                if is_hant && (lang_val.contains("hant") || matches!(lang_val.as_str(), "zh-tw" | "zh-hk" | "zh-mo")) {
                    trans_scope = block_content.to_string();
                    break;
                } else if is_cn && (lang_val.contains("hans") || matches!(lang_val.as_str(), "zh-cn" | "zh")) {
                    trans_scope = block_content.to_string();
                    break;
                } else if !is_hant && !is_cn && lang_val.starts_with(target_prefix) {
                    trans_scope = block_content.to_string();
                    break;
                }
            }
        }
    }

    if trans_scope.is_empty() {
        if let Some(old_caps) = TRANS_OLD_SCOPE_RE.captures(ttml) {
            let inner_translations = old_caps.get(1).map(|m| m.as_str()).unwrap_or("");
            for caps in TRANS_OLD_NODE_RE.captures_iter(inner_translations) {
                let node_xml = caps.get(0).map(|m| m.as_str()).unwrap_or("");
                let node_content = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                let lang_match = LANG_ATTR_RE
                    .captures(node_xml)
                    .and_then(|c| c.get(1))
                    .map(|m| m.as_str().to_lowercase());
                match lang_match {
                    None => {
                        if any_scope.is_empty() {
                            any_scope = node_content.to_string();
                        }
                    }
                    Some(lang_val) => {
                        if is_hant && (lang_val.contains("hant") || matches!(lang_val.as_str(), "zh-tw" | "zh-hk" | "zh-mo")) {
                            trans_scope = node_content.to_string();
                            break;
                        } else if is_cn && (lang_val.contains("hans") || matches!(lang_val.as_str(), "zh-cn" | "zh")) {
                            trans_scope = node_content.to_string();
                            break;
                        } else if !is_hant && !is_cn && lang_val.starts_with(target_prefix) {
                            trans_scope = node_content.to_string();
                            break;
                        }
                    }
                }
            }
        }
    }

    if trans_scope.is_empty() {
        trans_scope = any_scope;
    }

    let mut is_replacement = false;
    if !trans_scope.is_empty() && ttml.contains(r#"type="replacement""#) {
        let prefix_50: String = trans_scope.chars().take(50).collect();
        let repl_pat = format!(
            r#"(?is)<translation[^>]*type="replacement"[^>]*>.*?{}"#,
            regex::escape(&prefix_50)
        );
        if let Ok(re) = Regex::new(&repl_pat) {
            if re.is_match(ttml) {
                is_replacement = true;
            }
        }
    }

    let main_ttml_step1 = TRANS_DIV_ANY_RE.replace_all(ttml, "");
    let main_ttml = TRANS_OLD_SCOPE_RE.replace_all(&main_ttml_step1, "");

    for cap in P_PATTERN.captures_iter(&main_ttml) {
        let attrs = &cap[1];
        let mut content = cap[2].to_string();

        let timestamp = BEGIN_RE
            .captures(attrs)
            .and_then(|c| c.get(1))
            .map(|m| convert_time_with_offset(m.as_str(), offset_sec))
            .unwrap_or_default();

        let (cleaned_content, inline_trans_list, _) = split_role_spans(&content, "x-translation");
        content = cleaned_content;
        let mut trans_raw_xml = inline_trans_list.join(" ");

        let (original_text, orig_tokens) = extract_ttml_line(&content, true, offset_sec);

        if !no_trans && trans_raw_xml.trim().is_empty() && !trans_scope.is_empty() {
            if let Some(key_m) = KEY_RE.captures(attrs) {
                let itunes_key = &key_m[1];
                let needle_a = format!(r#"itunes:key="{}""#, itunes_key);
                let needle_b = format!(r#"for="{}""#, itunes_key);
                let pos = trans_scope.find(&needle_a).or_else(|| trans_scope.find(&needle_b));
                if let Some(idx) = pos {
                    if let Some(gt_rel) = trans_scope[idx..].find('>') {
                        let content_start = idx + gt_rel + 1;
                        let rest = &trans_scope[content_start..];
                        let end_rel = match (rest.find("</p>"), rest.find("</text>")) {
                            (Some(a), Some(b)) => Some(a.min(b)),
                            (a, b) => a.or(b),
                        };
                        if let Some(e_idx) = end_rel {
                            trans_raw_xml = rest[..e_idx].to_string();
                        }
                    }
                }
            }
        }

        let trans_text = if !no_trans && !trans_raw_xml.trim().is_empty() {
            let (t_text, t_toks) = extract_ttml_line(&trans_raw_xml, true, offset_sec);
            if !t_toks.is_empty() || orig_tokens.is_empty() {
                t_text
            } else {
                align_translation_xml_to_ttml(&trans_raw_xml, &orig_tokens)
            }
        } else {
            String::new()
        };

        if !no_trans && is_replacement && !trans_text.is_empty() {
            lines.push(format!("{}{}", timestamp, trans_text));
        } else {
            if !original_text.is_empty() {
                lines.push(format!("{}{}", timestamp, original_text));
            }
            if !no_trans && !trans_text.is_empty() {
                lines.push(format!("{}{}", timestamp, trans_text));
            }
        }
    }
    lines.join("\n")
}

fn is_netease_credit_key(key: &str) -> bool {
    const CREDIT_KEYS: &[&str] = &[
        "作词", "作詞", "词", "詞", "填词", "填詞", "作曲", "曲", "编曲", "編曲",
        "词曲", "詞曲", "译词", "譯詞", "翻译", "翻譯", "歌词", "歌詞", "改编", "改編",
        "制作人", "製作人", "制作", "製作", "联合制作人", "执行制作人", "配唱制作人", "人声制作人",
        "监制", "監製", "总监制", "總監製", "出品", "出品人", "出品方", "统筹", "統籌",
        "企划", "企劃", "策划", "策劃", "文案", "宣发", "宣發", "宣传", "宣傳",
        "推广", "推廣", "发行", "發行", "发行方", "發行方", "版权", "版權", "版权方", "版權方",
        "唱片公司", "厂牌", "廠牌", "封面", "封面设计", "视觉", "視覺", "鸣谢", "鳴謝", "特别鸣谢",
        "演唱", "原唱", "翻唱", "主唱", "歌手", "艺人", "藝人", "歌曲", "歌名", "歌曲名", "专辑", "專輯",
        "乐队", "樂隊", "乐团", "樂團", "演奏", "指挥", "指揮", "独奏", "獨奏", "合奏", "合唱",
        "和声", "和聲", "和音", "合声", "合聲", "合音", "伴唱", "和声编写", "和聲編寫", "和声设计",
        "人声", "人聲", "声乐指导", "配唱", "吉他", "木吉他", "电吉他", "箱琴", "贝斯", "貝斯",
        "鼓", "架子鼓", "爵士鼓", "打击乐", "打擊樂", "钢琴", "鋼琴", "键盘", "鍵盤", "合成器",
        "弦乐", "弦樂", "弦乐编写", "弦樂編寫", "弦乐监制", "弦乐团", "弦樂團",
        "小提琴", "中提琴", "大提琴", "低音提琴", "管弦乐", "管乐", "管樂", "萨克斯", "小号", "长笛",
        "录音", "錄音", "录音师", "錄音師", "录音室", "錄音室", "录音棚", "錄音棚",
        "人声录音", "人声录音师", "人声录音室", "乐器录音",
        "混音", "混音师", "混音師", "混音室", "混音棚", "缩混", "縮混", "分轨混音",
        "母带", "母帶", "母带师", "母帶師", "母带处理", "母帶處理", "母带工程", "母带工程师",
        "母带后期", "母带制作", "母带室", "母带棚",
        "后期", "後期", "音频编辑", "音頻編輯", "人声编辑", "修音", "调音", "贴唱",
        "校对", "校對", "时间轴", "時間軸", "打轴", "打軸",
        "op", "sp", "isrc", "pgm", "midi", "by", "a&r", "bgm",
        "lyric", "lyrics", "lyrics by", "lyricist", "composer", "composed by",
        "arranger", "arranged by", "arrangement", "music", "music by",
        "written by", "writer", "producer", "produced by", "executive producer", "co-producer",
        "vocal", "vocals", "backing vocals", "guitar", "bass", "drums", "piano", "keyboard", "keyboards", "strings",
        "mixing", "mixed by", "mix", "mastering", "mastered by", "master",
        "recording", "recorded by", "studio", "engineer", "recording engineer", "mixing engineer", "mastering engineer",
        "publisher", "label", "copyright", "artist", "singer", "title", "album", "translator", "translation",
    ];
    const CREDIT_ZH_SUFFIXES: &[&str] = &[
        "统筹", "統籌", "制作人", "製作人", "制作", "製作", "监制", "監製", "总监", "總監",
        "策划", "策劃", "企划", "企劃", "出品", "出品人", "出品方", "发行", "發行", "发行方", "發行方",
        "版权", "版權", "版权方", "版權方", "宣发", "宣發", "宣传", "宣傳", "推广", "推廣",
        "营销", "營銷", "运营", "運營", "设计", "設計", "摄影", "攝影",
        "录制", "錄製", "录音", "錄音", "录音师", "錄音師", "录音室", "錄音室", "录音棚", "錄音棚",
        "混音", "混音师", "混音師", "混音室", "混音棚", "缩混", "縮混",
        "母带", "母帶", "母带师", "母帶師", "后期", "後期", "工程师", "工程師", "工程",
        "编写", "編寫", "编排", "編排", "编曲", "編曲", "编程", "編程",
        "作词", "作詞", "作曲", "填词", "填詞", "配唱", "和声", "和聲", "合声", "合聲",
        "伴唱", "人声", "人聲", "编辑", "編輯", "处理", "處理", "指导", "指導", "顾问", "顧問",
        "助理", "团队", "團隊", "公司", "工作室", "厂牌", "廠牌",
        "吉他", "贝斯", "貝斯", "钢琴", "鋼琴", "键盘", "鍵盤", "合成器",
        "弦乐", "弦樂", "管乐", "管樂", "打击乐", "打擊樂", "提琴",
        "乐团", "樂團", "乐队", "樂隊", "乐手", "樂手", "演奏", "独奏", "獨奏", "合奏", "合唱", "指挥", "指揮",
        "校对", "校對", "翻译", "翻譯", "打轴", "打軸", "时间轴", "時間軸", "鸣谢", "鳴謝",
        "作者", "演唱", "主唱", "主创", "主創",
    ];
    const CREDIT_EN_TOKENS: &[&str] = &[
        "lyric", "lyrics", "lyricist", "composer", "composed", "arranger", "arranged", "arrangement",
        "music", "written", "writer", "songwriter", "producer", "produced", "production",
        "executive", "co", "coordinator", "coordination", "director", "manager", "supervisor",
        "assistant", "associate", "associated", "performer", "performance", "personnel",
        "vocal", "vocals", "vocalist", "lead", "backing", "background", "choir",
        "guitar", "acoustic", "electric", "bass", "drum", "drums", "drummer", "percussion",
        "piano", "keyboard", "keyboards", "synth", "synthesizer", "strings", "violin", "viola", "cello",
        "orchestra", "conductor", "programming", "programmer", "midi", "pgm",
        "mix", "mixer", "mixing", "mixed", "master", "mastering", "mastered",
        "record", "recording", "recorded", "studio", "engineer", "engineering",
        "audio", "sound", "edit", "editor", "editing",
        "publisher", "publishing", "label", "records", "company", "copyright",
        "artist", "singer", "title", "album", "translator", "translation",
        "design", "artwork", "cover", "photography", "marketing", "promotion", "distribution",
        "a&r", "op", "sp", "isrc", "by", "of", "and",
    ];
    let is_single_credit = |s: &str| -> bool {
        if CREDIT_KEYS.contains(&s) {
            return true;
        }
        let char_len = s.chars().count();
        if char_len <= 16 && s.chars().any(is_cjk) {
            if CREDIT_ZH_SUFFIXES.iter().any(|&suf| s.ends_with(suf)) {
                return true;
            }
        }
        if char_len <= 40 && s.is_ascii() {
            let words: Vec<&str> = s
                .split(|c: char| c.is_ascii_whitespace() || c == '-')
                .filter(|w| !w.is_empty())
                .collect();
            if !words.is_empty()
                && words.iter().all(|w| CREDIT_EN_TOKENS.contains(w))
                && words.iter().any(|w| !matches!(*w, "by" | "of" | "and" | "co"))
            {
                return true;
            }
        }
        false
    };
    let normalized = key.trim().to_lowercase();
    if normalized.is_empty() {
        return false;
    }
    if is_single_credit(&normalized) {
        return true;
    }
    let parts: Vec<&str> = normalized
        .split(|c: char| matches!(c, '/' | '／' | '、' | '&' | '+' | '·' | ',' | '，'))
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    parts.len() > 1 && parts.iter().all(|p| is_single_credit(p))
}

fn is_netease_placeholder_line(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() || LRC_META_TAG_RE.is_match(trimmed) {
        return true;
    }
    if trimmed.starts_with('{') && trimmed.ends_with('}') && trimmed.contains("\"c\"") {
        return true;
    }
    let stripped_line_ts = NETEASE_TS_RE.replace(trimmed, "");
    let stripped_word_ts = WORD_TS_RE.replace_all(&stripped_line_ts, "");
    let content = stripped_word_ts.trim();
    if content.is_empty() {
        return true;
    }
    if !content.chars().any(|c| c.is_alphanumeric() || is_cjk(c)) {
        return true;
    }
    let lower = content.to_lowercase();
    const PLACEHOLDER_EXACT: &[&str] = &[
        "纯音乐",
        "純音樂",
        "instrumental",
        "no lyrics",
    ];
    if PLACEHOLDER_EXACT.contains(&lower.as_str()) {
        return true;
    }
    const PLACEHOLDER_CONTAINS: &[&str] = &[
        "纯音乐，请欣赏",
        "纯音乐,请欣赏",
        "纯音乐 请欣赏",
        "純音樂，請欣賞",
        "純音樂,請欣賞",
        "純音樂 請欣賞",
        "此歌曲为没有填词的纯音乐",
        "此歌曲為沒有填詞的純音樂",
        "该歌曲为纯音乐",
        "该歌曲暂未收录歌词",
        "暂无歌词",
        "暫無歌詞",
        "无歌词",
        "無歌詞",
        "未经著作权人书面许可",
        "未經著作權人書面許可",
    ];
    if PLACEHOLDER_CONTAINS.iter().any(|p| lower.contains(p)) {
        return true;
    }
    if let Some((key, _)) = content.split_once(|c| c == ':' || c == '：') {
        if is_netease_credit_key(key) {
            return true;
        }
    }
    const PREFIX_CREDITS: &[&str] = &[
        "作词 ",
        "作詞 ",
        "作曲 ",
        "编曲 ",
        "編曲 ",
        "制作人 ",
        "製作人 ",
        "lyrics by ",
        "composed by ",
        "written by ",
        "arranged by ",
        "produced by ",
        "mixed by ",
        "mastered by ",
        "music by ",
        "recorded by ",
    ];
    if PREFIX_CREDITS.iter().any(|p| lower.starts_with(p)) {
        return true;
    }
    false
}

fn count_actual_lyric_lines(lrc: &str) -> usize {
    let mut count = 0usize;
    let mut seen_ts: std::collections::HashSet<i64> = std::collections::HashSet::new();
    for line in lrc.lines() {
        if is_netease_placeholder_line(line) {
            continue;
        }
        let trimmed = line.trim();
        if let Some(caps) = LRC_LINE_RE.captures(trimmed) {
            let m: i64 = caps.get(1).and_then(|v| v.as_str().parse().ok()).unwrap_or(0);
            let s: i64 = caps.get(2).and_then(|v| v.as_str().parse().ok()).unwrap_or(0);
            let ms_raw = caps.get(3).map(|v| v.as_str()).unwrap_or("00");
            let mut ms_padded = ms_raw.to_string();
            while ms_padded.len() < 3 {
                ms_padded.push('0');
            }
            let ms: i64 = ms_padded[..3].parse().unwrap_or(0);
            let time_ms = m * 60000 + s * 1000 + ms;
            if seen_ts.insert(time_ms) {
                count += 1;
            }
        } else {
            count += 1;
        }
    }
    count
}

fn has_valid_lyrics(lrc: &str) -> bool {
    count_actual_lyric_lines(lrc) > 5
}

fn filter_valid_lyrics(raw: &str) -> String {
    let cleaned_chars: String = raw
        .chars()
        .filter(|&c| !matches!(c, '\r' | '\u{FEFF}' | '\u{200B}' | '\u{200C}' | '\u{200D}' | '\u{2060}'))
        .collect();
    let kept_lines: Vec<&str> = cleaned_chars
        .lines()
        .map(|l| l.trim())
        .filter(|l| {
            if l.is_empty() {
                return false;
            }
            if LRC_META_TAG_RE.is_match(l) {
                return true;
            }
            let without_line_ts = NETEASE_TS_RE.replace(l, "");
            let without_word_ts = WORD_TS_RE.replace_all(&without_line_ts, "");
            !without_word_ts.trim().is_empty()
        })
        .collect();
    let merged = kept_lines.join("\n");
    if merged.is_empty() || !has_valid_lyrics(&merged) {
        return String::new();
    }
    merged
}

async fn fetch_lyrics_from_api(state: &AppState, api_url: &str, title: &str, artist: &str, album: &str, target_lang: &str) -> String {
    let trimmed = api_url.trim();
    if trimmed.is_empty() || title.trim().is_empty() {
        return String::new();
    }
    let normalized = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("https://{}", trimmed)
    };
    let mut parsed = match url::Url::parse(&normalized) {
        Ok(u) => u,
        Err(_) => return String::new(),
    };
    if parsed.path().is_empty() || parsed.path() == "/" {
        parsed.set_path("/rest/ttml.view");
    }
    let existing_pairs: Vec<(String, String)> = parsed
        .query_pairs()
        .filter(|(k, _)| !matches!(k.as_ref(), "title" | "artist" | "album" | "headers"))
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    {
        let mut qp = parsed.query_pairs_mut();
        qp.clear();
        for (k, v) in existing_pairs {
            qp.append_pair(&k, &v);
        }
        qp.append_pair("title", title.trim());
        if !artist.trim().is_empty() {
            qp.append_pair("artist", artist.trim());
        }
        if !album.trim().is_empty() {
            qp.append_pair("album", album.trim());
        }
        qp.append_pair("headers", target_lang);
    }

    if let Ok(resp) = state
        .api_client
        .get(parsed.as_str())
        .header("User-Agent", "Mozilla/5.0")
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(body) = resp.text().await {
                let raw = match serde_json::from_str::<Value>(&body) {
                    Ok(v) if v.get("subsonic-response").is_some() => v
                        .pointer("/subsonic-response/lyrics/value")
                        .or_else(|| v.pointer("/subsonic-response/lyricsList/lyrics/0/value"))
                        .and_then(|s| s.as_str())
                        .unwrap_or("")
                        .to_string(),
                    _ => body,
                };
                return filter_valid_lyrics(&raw);
            }
        }
    }
    String::new()
}

fn split_lyrics_pair(lrc: String) -> (String, String) {
    if lrc.is_empty() {
        return (String::new(), String::new());
    }
    let is_ttml = lrc.contains("<p begin=") || lrc.contains("ttm:role=") || WORD_TS_RE.is_match(&lrc);
    if is_ttml {
        (lrc.clone(), lrc)
    } else {
        (lrc, String::new())
    }
}

fn is_lyrics_already_target_lang(lrc: &str, target_lang: &str) -> bool {
    let mut han = 0usize;
    let mut kana = 0usize;
    let mut hangul = 0usize;
    let mut latin = 0usize;
    for line in lrc.lines() {
        let s1 = NETEASE_TS_RE.replace(line.trim(), "");
        let s2 = WORD_TS_RE.replace_all(&s1, "");
        for c in s2.chars() {
            if ('\u{4E00}'..='\u{9FFF}').contains(&c) || ('\u{3400}'..='\u{4DBF}').contains(&c) {
                han += 1;
            } else if ('\u{3040}'..='\u{30FF}').contains(&c) {
                kana += 1;
            } else if ('\u{AC00}'..='\u{D7AF}').contains(&c) {
                hangul += 1;
            } else if c.is_ascii_alphabetic() {
                latin += 1;
            }
        }
    }
    match target_lang {
        "cn" | "tw" | "hk" | "mo" => han >= 6 && kana == 0 && hangul == 0,
        "jp" | "ja" => kana >= 6,
        "kr" | "ko" => hangul >= 6,
        "en" | "us" | "gb" | "au" | "ca" => latin >= 20 && han == 0 && kana == 0 && hangul == 0,
        _ => false,
    }
}

pub async fn get_lyrics(state: &AppState, song_id: &str, storefront: &str, no_trans: bool, lyric_lang: &str, lyric_api: Option<&str>, title: &str, artist: &str, album: &str, has_apple_lyrics: bool, is_atmos: bool, client_mut: Option<&str>, compat_key: Option<&str>) -> (String, String) {
    let target_lang = if lyric_lang.trim().is_empty() { "cn".to_string() } else { lyric_lang.trim().to_lowercase() };
    let api_trimmed = lyric_api.map(|s| s.trim()).unwrap_or("");
    let compat_trimmed = compat_key.map(|s| s.trim()).unwrap_or("");
    let client_mut_trimmed = client_mut.map(|s| s.trim()).unwrap_or("");
    let cache_key = format!("{}_{}_{}_{}_{}_{}", song_id, no_trans, target_lang, api_trimmed, is_atmos, !compat_trimmed.is_empty());
    if let Some(c) = state.lyric_cache.lock().await.get(&cache_key) { return c.clone(); }

    if !api_trimmed.is_empty() {
        let api_lrc = fetch_lyrics_from_api(state, api_trimmed, title, artist, album, &target_lang).await;
        if !api_lrc.is_empty() {
            let res = split_lyrics_pair(api_lrc);
            state.lyric_cache.lock().await.put(cache_key, res.clone());
            return res;
        }
    }

    if !has_apple_lyrics {
        return (String::new(), String::new());
    }

    let parse_compat_raw = |raw: &str| -> (String, String) {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return (String::new(), String::new());
        }
        if trimmed.contains("<tt") || trimmed.contains("<p ") {
            let offset_sec = if is_atmos { extract_spatial_lyric_offset(trimmed) } else { 0.0 };
            let final_lrc = filter_valid_lyrics(&parse_ttml_to_lrc_with_offset(trimmed, &target_lang, no_trans, offset_sec));
            return split_lyrics_pair(final_lrc);
        }
        split_lyrics_pair(filter_valid_lyrics(trimmed))
    };

    let lang_param = lyric_lang_param_for(&target_lang);
    let wrapper_lang = lang_param.split(',').next().unwrap_or("zh-Hans-CN");

    if !compat_trimmed.is_empty() && client_mut_trimmed.is_empty() {
        if let Some(raw) = crate::wrapper::fetch_compat_lyrics(state, compat_trimmed, song_id, wrapper_lang, true).await {
            let res = parse_compat_raw(&raw);
            if !res.0.is_empty() {
                state.lyric_cache.lock().await.put(cache_key, res.clone());
                return res;
            }
        }
        return (String::new(), String::new());
    }

    let token = get_bearer_token(state, false).await.unwrap_or_default();
    let mut sf_list = Vec::new();
    if !storefront.is_empty() { sf_list.push(storefront.to_string()); }
    if !sf_list.contains(&target_lang) { sf_list.push(target_lang.clone()); }
    if storefront == "tw" || storefront == "hk" {
        if storefront == "tw" && !sf_list.contains(&"hk".to_string()) { sf_list.push("hk".to_string()); }
        if storefront == "hk" && !sf_list.contains(&"tw".to_string()) { sf_list.push("tw".to_string()); }
        if !sf_list.contains(&"cn".to_string()) { sf_list.push("cn".to_string()); }
    } else if storefront == "cn" {
        if !sf_list.contains(&"hk".to_string()) { sf_list.push("hk".to_string()); }
        if !sf_list.contains(&"tw".to_string()) { sf_list.push("tw".to_string()); }
    } else {
        if !sf_list.contains(&"cn".to_string()) { sf_list.push("cn".to_string()); }
        if !sf_list.contains(&"hk".to_string()) { sf_list.push("hk".to_string()); }
        if !sf_list.contains(&"tw".to_string()) { sf_list.push("tw".to_string()); }
    }
    if !sf_list.contains(&"us".to_string()) { sf_list.push("us".to_string()); }
    
    let lrc_types = ["syllable-lyrics", "lyrics"];
    let mut fallback_lrc = String::new();
    let mut fallback_ttml = String::new();
    let encoded_lang = urlencoding::encode(lang_param);
    
    for sf in sf_list {
        let mu_tok = if !client_mut_trimmed.is_empty() {
            client_mut_trimmed.to_string()
        } else {
            get_mut(state, &sf).await
        };
        for ltype in lrc_types {
            let url = format!("https://amp-api.music.apple.com/v1/catalog/{}/songs/{}/{}?l={}&extend=ttmlLocalizations", sf, song_id, ltype, encoded_lang);
            if let Ok(resp) = state.safe_apple_request(&url, |u, host| {
                let mut req = state.api_client.get(&u).header("Authorization", format!("Bearer {}", token)).header("Origin", "https://music.apple.com").header("Accept-Language", lang_param);
                if !mu_tok.is_empty() { req = req.header("Media-User-Token", &mu_tok); }
                if !host.is_empty() { req = req.header("X-Target-Host", host); }
                req
            }).await {
                if let Ok(json) = resp.json::<Value>().await {
                    if let Some(data) = json.get("data").and_then(|d| d.as_array()) {
                        if !data.is_empty() {
                            let attrs = data[0].get("attributes").cloned().unwrap_or(json!({}));
                            let ttml_val = attrs.get("ttmlLocalizations").filter(|v| !v.is_null()).or_else(|| attrs.get("ttml"));
                            let ttml = match ttml_val {
                                Some(Value::String(s)) => s.clone(),
                                Some(Value::Object(map)) => {
                                    let picked = map.get(&target_lang).or_else(|| map.get("cn")).or_else(|| map.get("en")).or_else(|| map.values().next());
                                    picked.and_then(|v| v.as_str()).unwrap_or("").to_string()
                                }
                                _ => String::new(),
                            };
                            if !ttml.is_empty() {
                                let offset_sec = if is_atmos { extract_spatial_lyric_offset(&ttml) } else { 0.0 };
                                let final_lrc = filter_valid_lyrics(&parse_ttml_to_lrc_with_offset(&ttml, &target_lang, no_trans, offset_sec));
                                if !final_lrc.is_empty() {
                                    let (lrc_out, ttml_out) = split_lyrics_pair(final_lrc);
                                    let has_trans = HAS_TRANS_RE.is_match(&ttml);
                                    if no_trans || has_trans || sf == target_lang || is_lyrics_already_target_lang(&lrc_out, &target_lang) {
                                        state.lyric_cache.lock().await.put(cache_key.clone(), (lrc_out.clone(), ttml_out.clone()));
                                        return (lrc_out, ttml_out);
                                    }
                                    if fallback_lrc.is_empty() { fallback_lrc = lrc_out; fallback_ttml = ttml_out; }
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    if !fallback_lrc.is_empty() {
        state.lyric_cache.lock().await.put(cache_key, (fallback_lrc.clone(), fallback_ttml.clone()));
        return (fallback_lrc, fallback_ttml);
    }
    if !compat_trimmed.is_empty() {
        if let Some(raw) = crate::wrapper::fetch_compat_lyrics(state, compat_trimmed, song_id, wrapper_lang, true).await {
            let res = parse_compat_raw(&raw);
            if !res.0.is_empty() {
                state.lyric_cache.lock().await.put(cache_key, res.clone());
                return res;
            }
        }
    }
    (String::new(), String::new())
}

static COPYRIGHT_PROBE_CACHE: Lazy<DashMap<String, Vec<String>>> = Lazy::new(DashMap::new);

pub async fn filter_copyright_regions(state: Arc<AppState>, track_ids: &[String], candidate_sfs: &[String], known_sf: &str) {
    let clean_ids: Vec<String> = track_ids.iter().filter(|t| t.chars().all(char::is_numeric)).cloned().collect();
    if clean_ids.is_empty() || candidate_sfs.is_empty() { return; }

    let mut sorted_cands = candidate_sfs.to_vec();
    sorted_cands.sort();
    sorted_cands.dedup();
    let cand_key = sorted_cands.join(",");

    let mut missing_ids = Vec::new();
    let mut merged_valid = Vec::new();

    if state.track_regions.len() > 10000 {
        state.track_regions.clear();
    }
    if COPYRIGHT_PROBE_CACHE.len() > 10000 {
        COPYRIGHT_PROBE_CACHE.clear();
    }

    for tid in &clean_ids {
        let pkey = format!("{}|{}", tid, cand_key);
        if let Some(cached) = COPYRIGHT_PROBE_CACHE.get(&pkey) {
            let ordered = cached.clone();
            state.track_regions.insert(tid.clone(), ordered.clone());
            for s in ordered {
                if !merged_valid.contains(&s) {
                    merged_valid.push(s);
                }
            }
        } else {
            missing_ids.push(tid.clone());
        }
    }

    if missing_ids.is_empty() {
        if !merged_valid.is_empty() {
            *state.last_valid_regions.write().await = merged_valid;
        }
        return;
    }

    let avail_map = Arc::new(DashMap::new());
    for tid in &missing_ids {
        avail_map.insert(tid.clone(), Vec::new());
    }

    let mut tasks = Vec::new();
    let token = get_bearer_token(&state, false).await.unwrap_or_default();
    let id_chunks: Arc<Vec<String>> = Arc::new(
        missing_ids
            .chunks(100)
            .map(|c| c.join(","))
            .collect(),
    );
    let semaphore = Arc::new(tokio::sync::Semaphore::new(16));

    for sf in candidate_sfs.to_vec() {
        if sf == known_sf {
            for tid in &missing_ids {
                if let Some(mut sfs) = avail_map.get_mut(tid) {
                    if !sfs.contains(&sf) {
                        sfs.push(sf.clone());
                    }
                }
            }
            continue;
        }
        let sf_clone = sf.clone();
        let state_clone = state.clone();
        let tok = token.clone();
        let chunks_arc = id_chunks.clone();
        let avail_map_clone = avail_map.clone();
        let permit = semaphore.clone();

        tasks.push(tokio::spawn(async move {
            let Ok(_acquired) = permit.acquire().await else { return; };
            let mu = tokio::time::timeout(
                std::time::Duration::from_secs(5),
                get_mut(&state_clone, &sf_clone),
            )
            .await
            .unwrap_or_default();
            for chunk_ids in chunks_arc.iter() {
                let _ = tokio::time::timeout(std::time::Duration::from_secs(8), async {
                    let url = format!("https://amp-api.music.apple.com/v1/catalog/{}/songs?ids={}", sf_clone, chunk_ids);
                    if let Ok(resp) = state_clone.safe_apple_request(&url, |u, host| {
                        let mut req = state_clone.api_client.get(&u).header("Authorization", format!("Bearer {}", tok)).header("Origin", "https://music.apple.com");
                        if !mu.is_empty() { req = req.header("Media-User-Token", &mu); }
                        if !host.is_empty() { req = req.header("X-Target-Host", host); }
                        req
                    }).await {
                        if let Ok(json) = resp.json::<Value>().await {
                            if let Some(data) = json.get("data").and_then(|d| d.as_array()) {
                                for item in data {
                                    if let Some(tid) = item.get("id").and_then(|i| i.as_str()) {
                                        if let Some(mut sfs) = avail_map_clone.get_mut(tid) {
                                            if !sfs.contains(&sf_clone) {
                                                sfs.push(sf_clone.clone());
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }).await;
            }
        }));
    }
    for t in tasks {
        let _ = t.await;
    }

    for entry in avail_map.iter() {
        let tid = entry.key();
        let sfs = entry.value();
        let mut ordered = Vec::new();
        for cand in candidate_sfs {
            if sfs.contains(cand) {
                ordered.push(cand.clone());
            }
        }
        if ordered.is_empty() {
            ordered = if candidate_sfs.contains(&known_sf.to_string()) {
                vec![known_sf.to_string()]
            } else {
                vec![candidate_sfs[0].clone()]
            };
        }
        let pkey = format!("{}|{}", tid, cand_key);
        COPYRIGHT_PROBE_CACHE.insert(pkey, ordered.clone());
        state.track_regions.insert(tid.clone(), ordered.clone());
        for s in ordered {
            if !merged_valid.contains(&s) {
                merged_valid.push(s);
            }
        }
    }
    if !merged_valid.is_empty() {
        *state.last_valid_regions.write().await = merged_valid;
    }
}

pub async fn get_webplayback_mv_url(state: &AppState, adam_id: &str, sf: &str, client_mut: Option<String>) -> Result<String, String> {
    let token = get_bearer_token(state, false).await?;
    let mu = if let Some(m) = client_mut { m } else { get_mut(state, sf).await };
    
    if mu.is_empty() {
        return Err(format!("下载 MV/曲目 需要 {} 区域的 media-user-token，请确认配置", sf));
    }
    
    let endpoints = [
        "https://play.music.apple.com/WebObjects/MZPlay.woa/wa/webPlayback",
        "https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/webPlayback"
    ];
    let country_code = sf.to_uppercase();
    let payloads = [
        json!({"stationId": adam_id, "countryCode": country_code}),
        json!({"radioId": adam_id, "countryCode": country_code}),
        json!({"salableAdamId": adam_id, "countryCode": country_code}),
        json!({"adamId": adam_id, "countryCode": country_code}),
        json!({"salableAdamId": adam_id}),
        json!({"adamId": adam_id})
    ];
    
    let mut last_resp = json!({});
    for url in &endpoints {
        for payload in &payloads {
            if let Ok(resp) = state.safe_apple_request(*url, |u, host| {
                let mut req = state.api_client.post(&u)
                    .header("Authorization", format!("Bearer {}", token))
                    .header("x-apple-music-user-token", &mu)
                    .header("Media-User-Token", &mu)
                    .header("Origin", "https://music.apple.com")
                    .header("Referer", "https://music.apple.com/")
                    .header("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15")
                    .json(payload);
                if !host.is_empty() {
                    req = req.header("X-Target-Host", host);
                }
                req
            }).await {
                
                if let Ok(data) = resp.json::<Value>().await {
                    last_resp = data.clone();
                    if let Some(song_list) = data.get("songList").and_then(|s| s.as_array()) {
                        if !song_list.is_empty() {
                            if let Some(hls) = song_list[0].get("hls-playlist-url").and_then(|h| h.as_str()) {
                                return Ok(hls.to_string());
                            }
                        }
                    }
                }
            }
        }
    }
    let err_msg = last_resp.get("customerMessage").or_else(|| last_resp.get("failureType")).and_then(|s| s.as_str()).unwrap_or(&format!("status={}", last_resp.get("status").unwrap_or(&json!("")))).to_string();
    Err(format!("webPlayback 未返回播放列表 ({}, adamId={})", err_msg, adam_id))
}

static MV_GID_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"GROUP-ID="([^"]+)""#).unwrap());
static MV_URI_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"URI="([^"]+)""#).unwrap());
static MV_RES_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"RESOLUTION=(\d+)x(\d+)").unwrap());
static MV_BW_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?:AVERAGE-)?BANDWIDTH=(\d+)").unwrap());
static MV_CODEC_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"CODECS="([^"]+)""#).unwrap());
static MV_AUD_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"AUDIO="([^"]+)""#).unwrap());
static MV_FPS_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"FRAME-RATE=([\d.]+)").unwrap());
static MV_BYTERANGE_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"BYTERANGE="([^"]+)""#).unwrap());
static ARTIST_SPLIT_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s*[&,，、]\s*").unwrap());
static ALBUM_META_CACHE: Lazy<DashMap<String, (Value, Option<Value>)>> = Lazy::new(DashMap::new);

pub fn parse_mv_master_variants(master_text: &str, master_url: &str, adam_id: &str) -> Vec<Value> {
    let lines: Vec<&str> = master_text.lines().map(|l| l.trim()).filter(|l| !l.is_empty()).collect();
    let mut audio_groups: std::collections::HashMap<String, (i32, String)> = std::collections::HashMap::new();

    let parsed_master = url::Url::parse(master_url).ok();

    for line in &lines {
        if line.starts_with("#EXT-X-MEDIA:") && line.contains("TYPE=AUDIO") {
            let gid = MV_GID_RE.captures(line).map_or("".to_string(), |c| c[1].to_string());
            let uri = MV_URI_RE.captures(line).map_or("".to_string(), |c| c[1].to_string());
            if !gid.is_empty() && !uri.is_empty() {
                let a_url = if let Some(ref base) = parsed_master { base.join(&uri).map(|u| u.to_string()).unwrap_or(uri.clone()) } else { uri.clone() };
                let mut score = 1;
                if gid.to_lowercase().contains("aac") || gid.to_lowercase().contains("stereo") { score = 3; } else if gid.to_lowercase().contains("256") { score = 2; }
                if !audio_groups.contains_key(&gid) || score >= audio_groups[&gid].0 { audio_groups.insert(gid, (score, a_url)); }
            }
        }
    }

    let mut default_audio_url = String::new();
    if !audio_groups.is_empty() {
        let mut sorted: Vec<_> = audio_groups.values().collect();
        sorted.sort_by(|a, b| b.0.cmp(&a.0));
        default_audio_url = sorted[0].1.clone();
    }

    let mut variants = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for (idx, line) in lines.iter().enumerate() {
        if line.starts_with("#EXT-X-STREAM-INF:") && idx + 1 < lines.len() {
            let nxt = lines[idx + 1];
            if nxt.starts_with('#') { continue; }

            let v_url = if let Some(ref base) = parsed_master { base.join(nxt).map(|u| u.to_string()).unwrap_or(nxt.to_string()) } else { nxt.to_string() };

            let res_m = MV_RES_RE.captures(line);
            let bw_m = MV_BW_RE.captures(line);
            let codec_m = MV_CODEC_RE.captures(line);
            let aud_m = MV_AUD_RE.captures(line);
            let fps_m = MV_FPS_RE.captures(line);
            
            let bw = bw_m.map_or(0, |c| c[1].parse::<u64>().unwrap_or(0));
            let codecs = codec_m.map_or("avc1".to_string(), |c| c[1].to_string());
            let width = res_m.as_ref().map_or(0, |c| c[1].parse::<u64>().unwrap_or(0));
            let height = res_m.as_ref().map_or(0, |c| c[2].parse::<u64>().unwrap_or(0));
            
            if width == 0 && height == 0 && !codecs.contains("hev1") && !codecs.contains("hvc1") && !codecs.contains("avc1") { continue; }
            
            let mut a_url = default_audio_url.clone();
            if let Some(am) = aud_m { if let Some(g) = audio_groups.get(&am[1].to_string()) { a_url = g.1.clone(); } }
            
            let dedup_key = format!("{}x{}|{}", width, height, bw);
            if seen.contains(&dedup_key) { continue; }
            seen.insert(dedup_key);
            
            let v_codec_tag = if codecs.to_lowercase().contains("hev1") || codecs.to_lowercase().contains("hvc1") { "HEVC/H.265" } else { "AVC/H.264" };
            let fps_str = fps_m.map_or("".to_string(), |c| format!(" {}fps", &c[1]));
            let label = format!("MV 视频 {}p ({}x{}, {}{}, {} kbps)", height, width, height, v_codec_tag, fps_str, bw / 1000);
            let dl_url = format!("/api/mv_info?adamId={}&vurl={}&aurl={}", urlencoding::encode(adam_id), urlencoding::encode(&v_url), urlencoding::encode(&a_url));
            
            variants.push(json!({ "codecs": codecs, "bandwidth": bw, "label": label, "m3u8Url": dl_url, "priority": height * 100000000 + bw }));
        }
    }
    variants.sort_by(|a, b| b.get("priority").and_then(|v| v.as_u64()).unwrap_or(0).cmp(&a.get("priority").and_then(|v| v.as_u64()).unwrap_or(0)));
    variants
}

pub async fn acquire_mv_decryption_key(state: &AppState, adam_id: &str, wv_uri: &str) -> Result<String, String> {
    let (uri_prefix, actual_kid) = if wv_uri.contains(',') {
        let parts: Vec<&str> = wv_uri.splitn(2, ',').collect();
        (parts[0], parts[1])
    } else { ("data:;base64", wv_uri) };

    let (signed_req_bytes, req_msg_bytes) = build_go_license_request(actual_kid);
    let challenge_b64 = base64::engine::general_purpose::STANDARD.encode(&signed_req_bytes);
    let target_kid_bytes = base64::engine::general_purpose::STANDARD.decode(actual_kid).unwrap_or_default();

    let token = get_bearer_token(state, false).await?;
    let mu = state.media_user_token.read().await.clone();
    
    let req_json = json!({
        "challenge": challenge_b64, "key-system": "com.widevine.alpha", "uri": format!("{},{}", uri_prefix, actual_kid),
        "adamId": adam_id, "isLibrary": false, "user-initiated": true
    });
            
    let mut license_url = "https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/acquireWebPlaybackLicense".to_string();
    if adam_id.starts_with("ra.") || adam_id.starts_with("station") {
        license_url = "https://linear.tv.apple.com/v1/radio/streaming-key-delivery".to_string();
    }

    if let Ok(resp) = state.safe_apple_request(&license_url, |u, host| {
        let mut req = state.api_client.post(&u).header("Authorization", format!("Bearer {}", token)).header("x-apple-music-user-token", &mu).header("Media-User-Token", &mu).json(&req_json);
        if !host.is_empty() { req = req.header("X-Target-Host", host); }
        req
    }).await {
        if let Ok(resp_data) = resp.json::<Value>().await {
            if resp_data.get("errorCode").and_then(|v| v.as_u64()).unwrap_or(0) != 0 || resp_data.get("status").and_then(|v| v.as_u64()).unwrap_or(0) != 0 || resp_data.get("license").is_none() {
                return Err(format!("苹果拒绝下发 MV License: {}", resp_data));
            }
            if let Some(lic_str) = resp_data.get("license").and_then(|l| l.as_str()) {
                let license_resp_bytes = base64::engine::general_purpose::STANDARD.decode(lic_str).unwrap_or_default();
                return parse_go_license_keys(&req_msg_bytes, &license_resp_bytes, &target_kid_bytes);
            }
        }
    }
    Err("请求 License 失败".to_string())
}

pub async fn parse_mv_stream_for_browser(state: &AppState, adam_id: &str, playlist_url: &str) -> Result<Value, String> {
    if let Ok(resp) = state.safe_apple_request(playlist_url, |u, host| {
        let mut req = state.api_client.get(&u).header("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15");
        if !host.is_empty() { req = req.header("X-Target-Host", host); }
        req
    }).await {
        if let Ok(text) = resp.text().await {
            let lines: Vec<&str> = text.lines().map(|l| l.trim()).filter(|l| !l.is_empty()).collect();
            let parsed_base_opt = url::Url::parse(playlist_url).ok();
            let mut wv_uri = String::new();
            let mut init_item = json!(null);
            let mut segments = Vec::new();
            let mut next_offset = 0;
            let mut pending_range = None;
            let mut current_encrypted = true;
            let mut is_bumper_key = false;
            let mut is_fairplay = false;
            
            let parse_byterange = |val: &str, fallback_off: u64| -> (String, u64) {
                let val_repl = val.replace('"', "");
                let parts: Vec<&str> = val_repl.trim().split('@').collect();
                let length = parts[0].parse::<u64>().unwrap_or(0);
                let start = if parts.len() > 1 { parts[1].parse::<u64>().unwrap_or(fallback_off) } else { fallback_off };
                let end = start + length - 1;
                (format!("{}-{}", start, end), end + 1)
            };
            
            for l in &lines {
                if l.starts_with("#EXT-X-KEY:") {
                    if l.contains("URI=\"skd://") { is_fairplay = true; }
                    if l.contains("METHOD=NONE") { current_encrypted = false; is_bumper_key = false; }
                    else {
                        current_encrypted = true;
                        if l.contains("czEvZTE") || l.contains("P000000") || l.to_lowercase().contains("/s1/") { is_bumper_key = true; }
                        else {
                            is_bumper_key = false;
                            if l.contains("com.microsoft.playready") || l.contains("URI=\"data:") {
                                if let Some(m) = MV_URI_RE.captures(l) { wv_uri = m[1].to_string(); }
                            }
                        }
                    }
                } else if l.starts_with("#EXT-X-MAP:") {
                    let m_uri = MV_URI_RE.captures(l);
                    let m_rng = MV_BYTERANGE_RE.captures(l);
                    if let Some(mu) = m_uri {
                        let mut abs_u_str = mu[1].to_string();
                        if let Some(ref base) = parsed_base_opt {
                            if let Ok(mut abs_u) = base.join(&mu[1]) {
                                if let Some(q) = base.query() { if abs_u.query().is_none() { abs_u.set_query(Some(q)); } }
                                abs_u_str = abs_u.to_string();
                            }
                        }
                        let mut rng_str = json!(null);
                        if let Some(mr) = m_rng {
                            let (r, nxt) = parse_byterange(&mr[1], 0);
                            rng_str = json!(r); next_offset = nxt;
                        }
                        init_item = json!({"url": abs_u_str, "range": rng_str});
                    }
                } else if l.starts_with("#EXT-X-BYTERANGE:") {
                    let (r, nxt) = parse_byterange(l.splitn(2, ':').nth(1).unwrap_or(""), next_offset);
                    pending_range = Some(r); next_offset = nxt;
                } else if !l.starts_with('#') {
                    let mut abs_u_str = l.to_string();
                    if let Some(ref base) = parsed_base_opt {
                        if let Ok(mut abs_u) = base.join(l) {
                            if let Some(q) = base.query() { if abs_u.query().is_none() { abs_u.set_query(Some(q)); } }
                            abs_u_str = abs_u.to_string();
                        }
                    }
                    if !is_bumper_key {
                        segments.push(json!({"url": abs_u_str, "range": pending_range.take(), "encrypted": current_encrypted}));
                    }
                    pending_range = None;
                }
            }
            if init_item.is_null() || segments.is_empty() { return Err("MV 子流 M3U8 缺少有效的 Init 段或媒体分片".to_string()); }
            let key_hex = if !wv_uri.is_empty() { acquire_mv_decryption_key(state, adam_id, &wv_uri).await.unwrap_or_default() } else { String::new() };
            return Ok(json!({"keyHex": key_hex, "init": init_item, "segments": segments, "isFairPlay": is_fairplay}));
        }
    }
    Err("解析 M3U8 失败".to_string())
}

async fn fetch_m3u8_text_cached(state: &AppState, target_url: &str) -> Option<String> {
    if let Some(cached) = state.stream_text_cache.lock().await.get(target_url).cloned() {
        return Some(cached);
    }
    if let Ok(resp) = state.safe_apple_request(target_url, |u, host| {
        let mut req = state.api_client.get(&u).header("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15");
        if !host.is_empty() { req = req.header("X-Target-Host", host); }
        req
    }).await {
        if resp.status().is_success() {
            if let Ok(text) = resp.text().await {
                if !text.is_empty() {
                    state.stream_text_cache.lock().await.put(target_url.to_string(), text.clone());
                    return Some(text);
                }
            }
        }
    }
    None
}

pub async fn check_hires(state: &AppState, tid: &str, used_sf: &str, master_url: &str, variants: &mut Vec<Value>, compat_key: Option<&str>) -> Result<String, String> {
    let max_sr = variants.iter().filter(|v| v.get("codecs").and_then(|c| c.as_str()).unwrap_or("").to_lowercase() == "alac")
        .filter_map(|v| v.get("sampleRate").and_then(|s| s.as_u64())).max().unwrap_or(0);

    if max_sr <= 48000 {
        let mut w_m3u8 = String::new();
        for _ in 0..3 {
            w_m3u8 = check_m3u8(state, tid, used_sf, compat_key).await;
            if w_m3u8.starts_with("http") { break; }
            tokio::time::sleep(std::time::Duration::from_millis(800)).await;
        }

        let mut new_master = master_url.to_string();

        if w_m3u8.starts_with("http") && w_m3u8 != master_url {
            if let Some(w_text) = fetch_m3u8_text_cached(state, &w_m3u8).await {
                let w_variants = parse_master_variants(state, &w_text, &w_m3u8, 0, false, tid).await;
                if !w_variants.is_empty() {
                    *variants = w_variants;
                    new_master = w_m3u8.clone();
                }
            }
        }
        return Ok(new_master);
    }
    Ok(master_url.to_string())
}

static BD_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"AUDIO-BITDEPTH=(\d+)").unwrap());
static CH_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"AUDIO-CHANNELS="([^"]+)""#).unwrap());
static AUD_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"AUDIO="([^"]+)""#).unwrap());
static SR_FALLBACK_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\b(192000|176400|96000|88200|48000|44100)\b").unwrap());
static BD_FALLBACK_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?:[-_/]|AUDIO="[^"]*?)(24|16)(?:[-_/."]|$)"#).unwrap());
static SR_CHECK_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"AUDIO-SAMPLERATE=(\d+)").unwrap());
static SKD_SESSION_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"#EXT-X-SESSION-KEY:.*?URI="(skd://[^"]+)""#).unwrap());
static SKD_URI_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"URI="(skd://[^"]+)""#).unwrap());

pub async fn parse_master_variants(state: &AppState, master_text: &str, master_url: &str, require_above_sr: u64, _is_mv: bool, tid: &str) -> Vec<Value> {
    let mut variants = Vec::new();
    let lines: Vec<&str> = master_text.lines().map(|l| l.trim()).filter(|l| !l.is_empty()).collect();
    let mut seen = std::collections::HashSet::new();
    let mut skd_uri = String::new();

    let parsed_master_url = url::Url::parse(master_url).ok();

    if require_above_sr > 0 {
        let mut max_sr = 0;
        for caps in SR_CHECK_RE.captures_iter(master_text) {
            if let Ok(sr) = caps[1].parse::<u64>() { if sr > max_sr { max_sr = sr; } }
        }
        if max_sr == 0 {
            for caps in SR_FALLBACK_RE.captures_iter(master_text) {
                if let Ok(sr) = caps[1].parse::<u64>() { if sr > max_sr { max_sr = sr; } }
            }
        }
        if max_sr <= require_above_sr { return vec![]; }
    }

    for caps in SKD_SESSION_RE.captures_iter(master_text) {
        if !is_fake_skd(&caps[1]) { skd_uri = caps[1].to_string(); break; }
    }
    
    if skd_uri.is_empty() {
        let mut target_stream = String::new();
        for (idx, line) in lines.iter().enumerate() {
            if line.starts_with("#EXT-X-STREAM-INF:") && idx + 1 < lines.len() {
                let nxt = lines[idx + 1];
                if !nxt.starts_with('#') {
                    let candidate = if let Some(ref base) = parsed_master_url {
                        if let Ok(abs) = base.join(nxt) { abs.to_string() } else { nxt.to_string() }
                    } else { 
                        nxt.to_string() 
                    };
                    if target_stream.is_empty() || line.to_lowercase().contains("alac") { target_stream = candidate; }
                }
            }
        }
        if !target_stream.is_empty() {
            if let Some(sub_text) = fetch_m3u8_text_cached(state, &target_stream).await {
                for caps in SKD_URI_RE.captures_iter(&sub_text) {
                    if !is_fake_skd(&caps[1]) { skd_uri = caps[1].to_string(); break; }
                }
            }
        }
    }

    for (idx, line) in lines.iter().enumerate() {
        if line.starts_with("#EXT-X-STREAM-INF:") && idx + 1 < lines.len() {
            let nxt = lines[idx + 1];
            if nxt.starts_with('#') { continue; }
            let abs_url = if let Some(ref base) = parsed_master_url { if let Ok(u) = base.join(nxt) { u.to_string() } else { nxt.to_string() } } else { nxt.to_string() };
            let clean_tid = tid.strip_prefix("ra.").unwrap_or(tid);
            let mut proxy_url = format!("/proxy/{}?url={}&adamId={}", urlencoding::encode(abs_url.split('/').last().unwrap_or("stream.m3u8")), urlencoding::encode(&abs_url), urlencoding::encode(clean_tid));
            if !skd_uri.is_empty() { proxy_url = format!("{}&skd={}", proxy_url, urlencoding::encode(&skd_uri)); }
            
            let codecs = line.split("CODECS=\"")
                .nth(1)
                .and_then(|s| s.split('"').next())
                .unwrap_or("mp4a.40.2")
                .to_string();

            let bw = line.split("BANDWIDTH=")
                .nth(1)
                .and_then(|s| s.split(',').next())
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(0);
                
            let mut sr_val = line.split("AUDIO-SAMPLERATE=")
                .nth(1)
                .and_then(|s| s.split(',').next())
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(0);
            let mut bd_val = BD_RE.captures(line).map_or(0, |c| c[1].parse::<u64>().unwrap_or(0));
            let ch_str = CH_RE.captures(line).map_or("2".to_string(), |c| c[1].to_string());
            
            if let Some(aud_m) = AUD_RE.captures(line) {
                let a_parts: Vec<&str> = aud_m[1].split('-').collect();
                if (a_parts.len() == 3 || a_parts.len() == 4 || a_parts.len() == 5 || a_parts.len() == 6) && a_parts.last().unwrap().chars().all(char::is_numeric) && a_parts[a_parts.len()-2].chars().all(char::is_numeric) {
                    if sr_val == 0 { sr_val = a_parts[a_parts.len()-2].parse().unwrap_or(0); }
                    if bd_val == 0 { bd_val = a_parts.last().unwrap().parse().unwrap_or(0); }
                }
            }
            if sr_val == 0 || bd_val == 0 {
                let combined = format!("{} {}", line, nxt);
                if sr_val == 0 { if let Some(c) = SR_FALLBACK_RE.captures(&combined) { sr_val = c[1].parse().unwrap_or(0); } }
                if bd_val == 0 { if let Some(c) = BD_FALLBACK_RE.captures(&combined) { bd_val = c[1].parse().unwrap_or(0); } }
            }
            
            let key = format!("{}|{}|{}|{}", codecs, bd_val, sr_val, bw);
            if seen.contains(&key) { continue; }
            seen.insert(key);
            
            let lc = codecs.to_lowercase();
            let (label, priority) = if lc == "alac" {
                let extra = if bd_val > 0 && sr_val > 0 { format!(" ({}bit/{}kHz)", bd_val, sr_val as f64 / 1000.0) } else { "".to_string() };
                (format!("ALAC 无损{}", extra), 200000000 + (bd_val * 10000000) + (sr_val * 100) + (bw / 1000))
            } else if lc == "ec-3" || lc == "ec3" {
                (format!("Dolby Atmos 全景声 ({}ch)", ch_str), 100000000 + bw)
            } else {
                (format!("{} ({} kbps)", codecs, bw / 1000), bw)
            };
            
            variants.push(json!({ "codecs": codecs, "bandwidth": bw, "sampleRate": sr_val, "bitDepth": bd_val, "label": label, "m3u8Url": proxy_url, "priority": priority }));
        }
    }
    variants.sort_by(|a, b| b.get("priority").and_then(|v| v.as_u64()).unwrap_or(0).cmp(&a.get("priority").and_then(|v| v.as_u64()).unwrap_or(0)));
    variants
}

pub fn build_artists_list(artist_str: &str, artists_rel: &[Value], source: &str, known_map: Option<&std::collections::HashMap<String, String>>) -> Vec<Value> {
    let mut id_map = std::collections::HashMap::new();
    if let Some(km) = known_map {
        for (k, v) in km { id_map.insert(k.trim().to_lowercase(), v.clone()); }
    }
    let mut rel_list = Vec::new();
    for a in artists_rel {
        let aid = a.get("id").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        let aname = a.get("attributes").and_then(|attr| attr.get("name")).and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        if !aid.is_empty() && !aname.is_empty() { id_map.insert(aname.to_lowercase(), aid.clone()); }
        if !aid.is_empty() || !aname.is_empty() { rel_list.push((aid, aname)); }
    }
    
    let raw_parts: Vec<&str> = ARTIST_SPLIT_RE.split(artist_str).map(|s| s.trim()).filter(|s| !s.is_empty()).collect();
    if !raw_parts.is_empty() {
        let mut out = Vec::new();
        for (idx, part) in raw_parts.iter().enumerate() {
            let mut aid = id_map.get(&part.to_lowercase()).cloned().unwrap_or_default();
            if aid.is_empty() && raw_parts.len() == rel_list.len() && !rel_list[idx].0.is_empty() { aid = rel_list[idx].0.clone(); }
            out.push(json!({ "id": aid, "name": part, "source": source }));
        }
        return out;
    }
    
    rel_list.into_iter().filter(|(_, aname)| !aname.is_empty()).map(|(aid, aname)| json!({ "id": aid, "name": aname, "source": source })).collect()
}

pub async fn resolve_apple(state: Arc<AppState>, q: &str, lightweight: bool, min_rate: i64, force_m3u8: bool, default_sf: &str, decrypt_regions: Option<Vec<String>>, no_trans: bool, lyric_lang: &str, lyric_api: Option<String>, client_mut: Option<String>, is_atmos: bool, compat_key: Option<String>, display_lang: Option<String>) -> Result<Value, String> {
    let raw_q = q.trim();
    let compat_key_ref = compat_key.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let tid = RESOLVE_TID_RE.captures(raw_q).or_else(|| RESOLVE_NUM_RE.captures(raw_q)).map_or("0".to_string(), |c| c[1].to_string());
    if raw_q.starts_with("http") && raw_q.contains(".m3u8") {
        let mut variants = Vec::new();
        if let Some(m_text) = fetch_m3u8_text_cached(&state, raw_q).await {
            variants = parse_master_variants(&state, &m_text, raw_q, 0, false, &tid).await;
        }
        return Ok(json!({
            "id": tid, "type": "song", "source": format!("apple_{}", default_sf), "title": "", "name": "", "artist": "", "artists": [], "coverUrl": "", "previewVideoUrl": "", "rawUrl": raw_q, "trackCount": 1, "audioTraits": [],
            "tracks": [{ "id": tid, "trackNumber": 1, "track_number": 1, "disk_number": 1, "title": "", "name": "", "artist": "", "album": "", "coverUrl": "", "lyrics": "", "previewUrl": "", "variants": variants, "m3u8Url": if !variants.is_empty() { variants[0]["m3u8Url"].clone() } else { json!("") }, "label": if !variants.is_empty() { variants[0]["label"].clone() } else { json!("") } }]
        }));
    }
    
    let mut sf = default_sf.to_string(); let mut kind = "songs".to_string(); let mut item_id = raw_q.to_string();
    let mut has_explicit_kind = false;
    
    if !raw_q.chars().all(|c| c.is_ascii_digit()) {
        if let Ok(u) = url::Url::parse(raw_q) {
            let parts: Vec<&str> = u.path_segments().map(|c| c.collect::<Vec<_>>()).unwrap_or_default().into_iter().filter(|p| !p.is_empty()).collect();
            if parts.len() >= 2 && parts.len() <= 11 {
                sf = parts[0].to_string();
                if parts[1] == "album" { kind = "albums".to_string(); has_explicit_kind = true; }
                else if parts[1] == "music-video" { kind = "music-videos".to_string(); has_explicit_kind = true; }
                else if parts[1] == "song" { kind = "songs".to_string(); has_explicit_kind = true; }
                else if parts[1] == "playlist" { kind = "playlists".to_string(); has_explicit_kind = true; }
                else if parts[1] == "station" { kind = "stations".to_string(); has_explicit_kind = true; }
                item_id = parts.last().unwrap().to_string();
            }
            if let Some(i) = u.query_pairs().find(|(k, _)| k == "i") {
                if i.1.chars().all(char::is_numeric) { kind = "songs".to_string(); item_id = i.1.to_string(); has_explicit_kind = true; }
            }
        }
    }
    if !item_id.chars().all(|c| c.is_ascii_digit()) && !item_id.starts_with("pl.") && !item_id.starts_with("ra.") {
        if let Some(c) = RESOLVE_NUM_RE.captures(raw_q) { item_id = c[1].to_string(); } else { return Err(format!("无法从输入中提取数字或歌单 ID: {}", raw_q)); }
    }
    
    let mut token = get_bearer_token(&state, false).await?;
    let is_en_region = ["us", "gb", "ca", "au", "nz", "ie"].contains(&sf.as_str());
    let mut sfs = vec![sf.clone()];
    if is_en_region {
        for s in ["us", "gb", "ca", "au"] { if !sfs.contains(&s.to_string()) { sfs.push(s.to_string()); } }
    } else {
        for s in ["cn", "tw", "hk", "us", "jp", "gb"] { if !sfs.contains(&s.to_string()) { sfs.push(s.to_string()); } }
    }
    let kinds = if has_explicit_kind { vec![kind.clone()] } else { vec!["songs".to_string(), "albums".to_string(), "music-videos".to_string(), "stations".to_string()] };
    
    let mut root = Value::Null; let mut used_sf = sf.clone(); let mut used_kind = kind.clone(); let mut last_err = String::new();
    
    for s in sfs {
            let mu = if let Some(ref m) = client_mut { m.clone() } else if compat_key_ref.is_some() { String::new() } else { get_mut(&state, &s).await };
            let (lang_param, accept_lang) = resolve_lang_pair(&s, display_lang.as_deref());
            let enc_lang = urlencoding::encode(&lang_param);
            for k in &kinds {
                let query_list: Vec<String> = if k == "stations" {
                    vec![
                        format!("include=radio-show,station-genres&extend=extendedAssetUrls,editorialNotes&l={}", enc_lang),
                        format!("include=radio-show&extend=extendedAssetUrls,editorialNotes&l={}", enc_lang),
                        format!("l={}", enc_lang),
                    ]
                } else if k == "playlists" {
                    vec![format!("include=tracks,curator&extend=extendedAssetUrls,editorialNotes&l={}", enc_lang)]
                } else if k == "music-videos" {
                    vec![format!("include=albums,artists&extend=extendedAssetUrls,editorialNotes&l={}", enc_lang)]
                } else {
                    vec![format!("include=tracks,artists,albums,record-labels&extend=extendedAssetUrls,editorialNotes&l={}", enc_lang)]
                };
                for (q_idx, q_str) in query_list.iter().enumerate() {
                    let url = format!("https://amp-api.music.apple.com/v1/catalog/{}/{}/{}?{}", s, k, item_id, q_str);
                    if let Ok(resp) = state.safe_apple_request(&url, |u, host| {
                        let mut req = state.api_client.get(&u).header("Authorization", format!("Bearer {}", token)).header("Origin", "https://music.apple.com").header("Referer", "https://music.apple.com/").header("Accept-Language", &accept_lang);
                        if !mu.is_empty() { req = req.header("Media-User-Token", &mu); }
                        if !host.is_empty() { req = req.header("X-Target-Host", host); }
                        req
                    }).await {
                        if resp.status() == 401 {
                            println!("\x1b[1;31m[TOKEN] 检测到 Bearer Token 已失效 (HTTP 401)，正在重新获取并更新缓存...\x1b[0m");
                            token = get_bearer_token(&state, true).await?;
                            continue;
                        }
                        if resp.status() == 400 && q_idx + 1 < query_list.len() {
                            continue;
                        }
                        if let Ok(json) = resp.json::<Value>().await {
                            if let Some(arr) = json.get("data").and_then(|d| d.as_array()) {
                                if !arr.is_empty() { root = arr[0].clone(); used_sf = s.clone(); used_kind = k.clone(); break; }
                            }
                        }
                    } else {
                        last_err = format!("AMP API HTTP Error ({}/{}/{})", s, k, item_id);
                    }
                    break;
                }
                if !root.is_null() { break; }
            }
        if !root.is_null() { break; }
    }
    if root.is_null() { return Err(format!("Apple Music 未找到该曲目/专辑/MV ({})。请确认链接中的 ID ({}) 是否正确。", last_err, item_id)); }
    
    let mut raw_tracks = if used_kind == "albums" || used_kind == "playlists" { 
        root.get("relationships").and_then(|r| r.get("tracks")).and_then(|t| t.get("data")).and_then(|d| d.as_array()).cloned().unwrap_or_default() 
    } else { 
        vec![root.clone()] 
    };
    
    let mut is_tracks_station = false;
    if used_kind == "stations" || item_id.starts_with("ra.") {
        let attr = root.get("attributes");
        let play_params = attr.and_then(|a| a.get("playParams"));
        let format = play_params.and_then(|p| p.get("format")).and_then(|f| f.as_str()).unwrap_or("");
        
        if format == "tracks" || format.is_empty() {
            is_tracks_station = true;
        }
        
        let is_live = attr.and_then(|a| a.get("isLive")).and_then(|v| v.as_bool()).unwrap_or(false);
        let sub_type = attr.and_then(|a| a.get("streamingRadioSubType")).and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
        
        if is_live || sub_type == "episode" || format == "stream" {
            is_tracks_station = false;
        }
    }

    if !lightweight && !is_tracks_station && (used_kind == "stations" || item_id.starts_with("ra.")) && compat_key_ref.is_some() {
        return Err("兼容模式不支持单集电台".to_string());
    }
    
    if is_tracks_station {
        let mu_tok = if let Some(ref m) = client_mut { m.clone() } else if compat_key_ref.is_some() { String::new() } else { get_mut(&state, &used_sf).await };
        if !mu_tok.is_empty() {
            let next_url = format!("https://amp-api.music.apple.com/v1/me/stations/next-tracks/{}?limit=10", item_id);
            
            if let Ok(resp) = state.safe_apple_request(&next_url, |u, host| {
                let mut req = state.api_client.post(&u)
                    .header("Authorization", format!("Bearer {}", token))
                    .header("media-user-token", &mu_tok)
                    .header("Origin", "https://music.apple.com")
                    .header("Referer", "https://music.apple.com/")
                    .header("Accept", "application/json")
                    .header("Accept-Language", "zh-CN,zh-TW;q=0.9,zh;q=0.8")
                    .header("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15")
                    .json(&json!({}));
                if !host.is_empty() { req = req.header("X-Target-Host", host); }
                req
            }).await {
                if let Ok(body_str) = resp.text().await {
                    if let Ok(json) = serde_json::from_str::<Value>(&body_str) {
                        if let Some(data) = json.get("data").and_then(|d| d.as_array()) {
                            if !data.is_empty() {
                                raw_tracks = data.clone();
                            }
                        }
                    }
                }
            }
            
            if raw_tracks.len() == 1 && raw_tracks[0].get("type").and_then(|v| v.as_str()) == Some("stations") {
                return Err(format!("电台解析失败：该电台为单曲模式(Tracks)，但 Apple API 返回了空列表。这通常是因为填写的 Media-User-Token 所属账号没有有效的 Apple Music 订阅，或当前区域不支持该电台。"));
            }
        } else {
            return Err("解析单曲模式电台需要有效的 Media-User-Token。请在设置中配置。".to_string());
        }
    }
    
    if compat_key_ref.is_none() {
        let all_tids: Vec<String> = raw_tracks.iter().filter_map(|t| t.get("id").and_then(|i| i.as_str()).map(|s| s.to_string())).collect();
        let wrapper_regions: Vec<String> = state.wrapper_ports.iter().map(|e| e.key().clone()).collect();
        let cand_sfs = if let Some(dr) = decrypt_regions { dr.into_iter().filter(|r| wrapper_regions.contains(r)).collect() } else if wrapper_regions.contains(&used_sf) { vec![used_sf.clone()] } else if !wrapper_regions.is_empty() { vec![wrapper_regions[0].clone()] } else { vec![] };
        let final_cand_sfs = if cand_sfs.is_empty() { wrapper_regions } else { cand_sfs };
        if !all_tids.is_empty() && !final_cand_sfs.is_empty() { filter_copyright_regions(state.clone(), &all_tids, &final_cand_sfs, &used_sf).await; }
    }

    let mut extra_map = std::collections::HashMap::new();
    if !lightweight {
        let missing_ids: Vec<_> = raw_tracks.iter().filter(|t| {
            let t_type = t.get("type").and_then(|v| v.as_str()).unwrap_or("");
            t_type != "music-videos" && t_type != "stations" && t_type != "station" && t.get("attributes").and_then(|a| a.get("extendedAssetUrls")).and_then(|e| e.get("enhancedHls")).is_none()
        }).filter_map(|t| t.get("id").and_then(|i| i.as_str())).collect();
        if !missing_ids.is_empty() {
            let ids_str = missing_ids.into_iter().take(100).collect::<Vec<_>>().join(",");
            let (lang_param, accept_lang) = resolve_lang_pair(&used_sf, display_lang.as_deref());
            let enc_lang = urlencoding::encode(&lang_param);
            let batch_url = format!("https://amp-api.music.apple.com/v1/catalog/{}/songs?ids={}&extend=extendedAssetUrls&l={}", used_sf, ids_str, enc_lang);
            let mu_tok = if let Some(ref m) = client_mut { m.clone() } else if compat_key_ref.is_some() { String::new() } else { get_mut(&state, &used_sf).await };
            if let Ok(resp) = state.safe_apple_request(&batch_url, |u, host| {
                let mut req = state.api_client.get(&u).header("Authorization", format!("Bearer {}", token)).header("Origin", "https://music.apple.com").header("Accept-Language", &accept_lang);
                if !mu_tok.is_empty() { req = req.header("Media-User-Token", &mu_tok); }
                if !host.is_empty() { req = req.header("X-Target-Host", host); }
                req
            }).await {
                if let Ok(json) = resp.json::<Value>().await {
                    if let Some(data) = json.get("data").and_then(|d| d.as_array()) {
                        for item in data { if let Some(tid) = item.get("id").and_then(|i| i.as_str()) { extra_map.insert(tid.to_string(), item.get("attributes").cloned().unwrap_or(json!({}))); } }
                    }
                }
            }
        }
    }

    let root_attr = root.get("attributes").cloned().unwrap_or(json!({}));
    let alb_rel_list = root.get("relationships").and_then(|r| r.get("albums")).and_then(|a| a.get("data")).and_then(|d| d.as_array()).cloned().unwrap_or_default();
    let mut alb_rel_attr = alb_rel_list.get(0).and_then(|v| v.get("attributes")).cloned().unwrap_or(json!({}));
    let mut alb_rel_rl_data = None;
    
    if (used_kind == "songs" || used_kind == "music-videos") && !alb_rel_list.is_empty() {
        if let Some(alb_id) = alb_rel_list[0].get("id").and_then(|i| i.as_str()) {
            let (lang_param, accept_lang) = resolve_lang_pair(&used_sf, display_lang.as_deref());
            let enc_lang = urlencoding::encode(&lang_param);
            let alb_cache_key = format!("{}|{}|{}", used_sf, alb_id, enc_lang);
            if let Some(cached) = ALBUM_META_CACHE.get(&alb_cache_key) {
                let (c_attr, c_rl) = cached.clone();
                alb_rel_attr = c_attr;
                alb_rel_rl_data = c_rl;
            } else {
                let alb_url = format!("https://amp-api.music.apple.com/v1/catalog/{}/albums/{}?extend=editorialNotes&include=record-labels&l={}", used_sf, alb_id, enc_lang);
                if let Ok(resp) = state.safe_apple_request(&alb_url, |u, host| {
                    let mut req = state.api_client.get(&u).header("Authorization", format!("Bearer {}", token)).header("Accept-Language", &accept_lang);
                    if !host.is_empty() { req = req.header("X-Target-Host", host); }
                    req
                }).await {
                    if let Ok(json) = resp.json::<Value>().await {
                        if let Some(data) = json.get("data").and_then(|d| d.as_array()) {
                            if !data.is_empty() {
                                alb_rel_attr = data[0].get("attributes").cloned().unwrap_or(alb_rel_attr);
                                alb_rel_rl_data = data[0].get("relationships").and_then(|r| r.get("record-labels")).and_then(|rl| rl.get("data")).and_then(|d| d.as_array()).and_then(|a| a.get(0)).cloned();
                                if ALBUM_META_CACHE.len() > 2000 {
                                    ALBUM_META_CACHE.clear();
                                }
                                ALBUM_META_CACHE.insert(alb_cache_key, (alb_rel_attr.clone(), alb_rel_rl_data.clone()));
                            }
                        }
                    }
                }
            }
        }
    }

    let radio_show_attr = root
        .get("relationships")
        .and_then(|r| r.get("radio-show"))
        .and_then(|rs| rs.get("data"))
        .and_then(|d| d.as_array())
        .and_then(|a| a.get(0))
        .and_then(|v| v.get("attributes"))
        .cloned()
        .unwrap_or(json!({}));

    fn pick_ed_notes(attr_val: &Value) -> Option<&str> {
        let notes = attr_val.get("editorialNotes")?;
        for key in ["standard", "short", "tagline"] {
            if let Some(s) = notes.get(key).and_then(|v| v.as_str()) {
                if !s.trim().is_empty() {
                    return Some(s);
                }
            }
        }
        None
    }

    let raw_ed_notes = pick_ed_notes(&root_attr)
        .or_else(|| pick_ed_notes(&alb_rel_attr))
        .or_else(|| pick_ed_notes(&radio_show_attr))
        .unwrap_or("");
    let clean_ed_notes = TAG_RE.replace_all(raw_ed_notes, "").lines().map(|l| l.trim()).filter(|l| !l.is_empty()).collect::<Vec<_>>().join("\n");
    let resolved_upc = root_attr.get("upc").or_else(|| alb_rel_attr.get("upc")).cloned().unwrap_or(json!(""));
    let resolved_copyright = root_attr.get("copyright").or_else(|| alb_rel_attr.get("copyright")).cloned().unwrap_or(json!(""));
    let artwork = root_attr.get("artwork").and_then(|a| a.get("url")).and_then(|u| u.as_str()).map(|s| s.replace("{w}", "300").replace("%7Bw%7D", "300").replace("{h}", "300").replace("%7Bh%7D", "300").replace("{f}", "jpg").replace("%7Bf%7D", "jpg").replace("{c}", "").replace("%7Bc%7D", "")).unwrap_or_default();
    let root_previews = root_attr.get("previews").and_then(|p| p.as_array()).cloned().unwrap_or_default();
    let root_preview_url = if !root_previews.is_empty() { root_previews[0].get("url").and_then(|u| u.as_str()).unwrap_or("").to_string() } else { "".to_string() };
    let track_count = root_attr.get("trackCount").and_then(|v| v.as_u64()).unwrap_or(raw_tracks.len() as u64);

    let station_show_name = root_attr
        .get("showName")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .or_else(|| radio_show_attr.get("name").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()))
        .unwrap_or("")
        .to_string();
    let station_host_name = radio_show_attr
        .get("hostName")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let station_provider_name = root_attr
        .get("stationProviderName")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let station_artist_name = root_attr
        .get("artistName")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let root_air_date = root_attr
        .get("airDate")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let root_episode_number = root_attr
        .get("episodeNumber")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let root_duration_ms = root_attr
        .get("durationInMillis")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let album_track_count = alb_rel_attr
        .get("trackCount")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let mv_track_number = root_attr
        .get("trackNumber")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let mv_disc_number = root_attr
        .get("discNumber")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let root_rel_artist_name = root
        .get("relationships")
        .and_then(|r| r.get("artists"))
        .and_then(|a| a.get("data"))
        .and_then(|d| d.as_array())
        .and_then(|a| a.get(0))
        .and_then(|v| v.get("attributes"))
        .and_then(|a| a.get("name"))
        .and_then(|n| n.as_str())
        .unwrap_or("");
    let root_artist_str = root_attr
        .get("artistName")
        .or_else(|| root_attr.get("curatorName"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(root_rel_artist_name)
        .to_string();
    let root_album_artist = if used_kind == "music-videos" {
        alb_rel_attr
            .get("artistName")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&root_artist_str)
            .to_string()
    } else {
        root_artist_str.clone()
    };
    let root_release_date = root_attr
        .get("releaseDate")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .or_else(|| root_attr.get("airDate").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()))
        .or_else(|| alb_rel_attr.get("releaseDate").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()))
        .unwrap_or("")
        .to_string();

    let root_album_name = if used_kind == "songs" {
        root_attr.get("albumName").or_else(|| alb_rel_attr.get("name")).or_else(|| root_attr.get("name")).cloned().unwrap_or(json!(""))
    } else if used_kind == "music-videos" {
        root_attr.get("albumName").or_else(|| alb_rel_attr.get("name")).cloned().unwrap_or(json!(""))
    } else {
        root_attr.get("name").cloned().unwrap_or(json!(""))
    };
    
    let mut label_suffix = String::new();
    let mut label_id_val = String::new();
    let mut label_name_val = String::new();
    let rl_data_opt = root.get("relationships").and_then(|r| r.get("record-labels")).and_then(|rl| rl.get("data")).and_then(|d| d.as_array()).and_then(|a| a.get(0))
        .or_else(|| alb_rel_list.get(0).and_then(|a| a.get("relationships")).and_then(|r| r.get("record-labels")).and_then(|rl| rl.get("data")).and_then(|d| d.as_array()).and_then(|a| a.get(0)))
        .or_else(|| alb_rel_rl_data.as_ref());

    if let Some(rl_data) = rl_data_opt {
        if let Some(id) = rl_data.get("id").and_then(|i| i.as_str()) {
            label_suffix = format!(" ({})", id);
            label_id_val = id.to_string();
        }
        if let Some(name) = rl_data.get("attributes").and_then(|a| a.get("name")).and_then(|n| n.as_str()) {
            label_name_val = name.to_string();
        }
    }
    let mut resolved_root_label = root_attr.get("recordLabel").or_else(|| alb_rel_attr.get("recordLabel")).and_then(|v| v.as_str()).unwrap_or("").to_string();
    if resolved_root_label.is_empty() {
        if !label_name_val.is_empty() {
            resolved_root_label = format!("{}{}", label_name_val, label_suffix);
        }
    } else if !label_suffix.is_empty() && !resolved_root_label.contains(&label_suffix) {
        resolved_root_label.push_str(&label_suffix);
    }
    let root_genre = root_attr.get("genreNames").and_then(|v| v.as_array()).map(|a| a.iter().filter_map(|s| s.as_str()).collect::<Vec<_>>().join(" / ")).unwrap_or_default();
    let root_record_label = json!(resolved_root_label);
    let root_audio_locale = root_attr.get("audioLocale").or_else(|| alb_rel_attr.get("audioLocale")).cloned().unwrap_or(json!(""));

    let mut tracks = Vec::new();
    for (idx, t) in raw_tracks.iter().enumerate() {
        let tid = t.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let mut ttype = t.get("type").and_then(|v| v.as_str()).unwrap_or(&used_kind).to_string();
        if ttype.ends_with('s') { ttype.pop(); }
        if ttype == "music-video" { ttype = "video".to_string(); }
        let path_type = if ttype == "video" { "music-video" } else if ttype == "station" { "station" } else { "song" };
        let mut attr = t.get("attributes").cloned().unwrap_or(json!({}));
        if let Some(ea) = extra_map.get(tid) { attr = ea.clone(); }
        
        let mut master_url = attr.get("extendedAssetUrls").and_then(|e| e.get("enhancedHls")).and_then(|h| h.as_str()).unwrap_or("").to_string();

        if master_url.is_empty() && (ttype == "station" || ttype == "stations" || tid.starts_with("ra.")) {
            if let Some(play_params) = attr.get("playParams") {
                let mut query = String::new();
                if let Some(obj) = play_params.as_object() {
                    for (k, v) in obj {
                        if let Some(v_str) = v.as_str() {
                            query.push_str(&format!("{}={}&", k, urlencoding::encode(v_str)));
                        } else if let Some(v_num) = v.as_u64() {
                            query.push_str(&format!("{}={}&", k, v_num));
                        }
                    }
                }
                query.push_str("keyFormat=web");
                
                let assets_url = format!("https://amp-api.music.apple.com/v1/play/assets?{}", query);
                let mu_tok = if let Some(ref m) = client_mut { m.clone() } else if compat_key_ref.is_some() { String::new() } else { get_mut(&state, &used_sf).await };
                
                if !mu_tok.is_empty() {
                    if let Ok(resp) = state.safe_apple_request(&assets_url, |u, host| {
                        let mut req = state.api_client.get(&u)
                            .header("Authorization", format!("Bearer {}", token))
                            .header("media-user-token", &mu_tok)
                            .header("Origin", "https://music.apple.com")
                            .header("Referer", "https://music.apple.com/")
                            .header("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15");
                        if !host.is_empty() { req = req.header("X-Target-Host", host); }
                        req
                    }).await {
                        if let Ok(json) = resp.json::<Value>().await {
                            if let Some(assets) = json.get("results").and_then(|r| r.get("assets")).and_then(|a| a.as_array()) {
                                if !assets.is_empty() {
                                    if let Some(url) = assets[0].get("url").and_then(|u| u.as_str()) {
                                        master_url = url.to_string();
                                    }
                                }
                            }
                        }
                    }
                }
            }

            if master_url.is_empty() {
                if let Ok(web_url) = get_webplayback_mv_url(&state, tid, &used_sf, client_mut.clone()).await {
                    if !web_url.is_empty() {
                        master_url = web_url;
                    }
                }
            }
        }

        let previews = attr.get("previews").and_then(|p| p.as_array()).cloned().unwrap_or_default();
        let preview_url = if !previews.is_empty() { previews[0].get("url").and_then(|u| u.as_str()).unwrap_or("").to_string() } else { "".to_string() };
        let preview_hls_url = if !previews.is_empty() { previews[0].get("hlsUrl").and_then(|u| u.as_str()).unwrap_or("").to_string() } else { "".to_string() };
        
        let t_name = attr.get("name").cloned().unwrap_or_else(|| json!(format!("Track {}", tid)));
        let t_num = attr.get("trackNumber").cloned().unwrap_or(json!(idx + 1));
        let t_title_str = t_name.as_str().unwrap_or("");
        let t_artist_str = attr.get("artistName").or_else(|| root_attr.get("artistName")).and_then(|v| v.as_str()).unwrap_or("");
        let t_album_str = attr.get("albumName").unwrap_or(&root_album_name).as_str().unwrap_or("");
        let has_apple_lyrics = attr.get("hasLyrics").and_then(|b| b.as_bool()).unwrap_or(true);
        let skip_lyrics = lyric_lang == "__skip__";
        let need_lyrics = !lightweight && !skip_lyrics && (lyric_api.is_some() || has_apple_lyrics);

        let mut variants = Vec::new();
        let mut t_lyrics = String::new();
        let mut t_ttml = String::new();
        if !lightweight {
            if ttype == "music-videos" || used_kind == "music-videos" {
                let mv_master_url = if let Some(ck) = compat_key_ref {
                    crate::wrapper::fetch_compat_webplayback(&state, ck, tid).await.unwrap_or_else(|_| if !master_url.is_empty() { master_url.clone() } else { preview_hls_url.clone() })
                } else {
                    get_webplayback_mv_url(&state, tid, &used_sf, client_mut.clone()).await.unwrap_or_else(|_| if !master_url.is_empty() { master_url.clone() } else { preview_hls_url.clone() })
                };
                if !mv_master_url.is_empty() {
                    if let Some(mv_text) = fetch_m3u8_text_cached(&state, &mv_master_url).await {
                        variants = parse_mv_master_variants(&mv_text, &mv_master_url, tid);
                    }
                }
                if variants.is_empty() && !preview_url.is_empty() {
                    let direct_dl_url = format!("/proxy_seg?url={}", urlencoding::encode(&preview_url));
                    variants.push(json!({"codecs": "avc1", "bandwidth": 5000000, "label": "MV 视频 (官方直链 MP4/M4V)", "m3u8Url": direct_dl_url, "priority": 1}));
                }
            } else {
                let track_traits = attr.get("audioTraits").and_then(|t| t.as_array()).cloned().unwrap_or_default();
                let root_traits = root_attr.get("audioTraits").and_then(|t| t.as_array()).cloned().unwrap_or_default();
                let has_hires_trait = if !track_traits.is_empty() { track_traits.iter().any(|v| v.as_str() == Some("hi-res-lossless")) } else { root_traits.iter().any(|v| v.as_str() == Some("hi-res-lossless")) };
                let is_hires_target = if min_rate == -1 { false } else { has_hires_trait };

                let resolve_variants_fut = async {
                    let mut m_url = master_url.clone();
                    let mut local_variants = Vec::new();
                    if force_m3u8 || (m_url.is_empty() && is_hires_target) {
                        let w_m3u8 = check_m3u8(&state, tid, &used_sf, compat_key_ref).await;
                        if w_m3u8.starts_with("http") { m_url = w_m3u8; }
                    }
                    let mut m_text = String::new();
                    if !m_url.is_empty() {
                        if let Some(text) = fetch_m3u8_text_cached(&state, &m_url).await {
                            m_text = text;
                            let req_sr = if !force_m3u8 && is_hires_target { 48000 } else { 0 };
                            local_variants = parse_master_variants(&state, &m_text, &m_url, req_sr, false, tid).await;
                        }
                    }
                    if !force_m3u8 && is_hires_target {
                        m_url = check_hires(&state, tid, &used_sf, &m_url, &mut local_variants, compat_key_ref).await?;
                        if local_variants.is_empty() && !m_text.is_empty() {
                            local_variants = parse_master_variants(&state, &m_text, &m_url, 0, false, tid).await;
                        }
                    }
                    Ok::<(String, Vec<Value>), String>((m_url, local_variants))
                };

                if need_lyrics && !is_atmos {
                    let lyrics_fut = get_lyrics(&state, tid, &used_sf, no_trans, lyric_lang, lyric_api.as_deref(), t_title_str, t_artist_str, t_album_str, has_apple_lyrics, false, client_mut.as_deref(), compat_key_ref);
                    let (var_res, lrc_pair) = tokio::join!(resolve_variants_fut, lyrics_fut);
                    let (new_master, new_variants) = var_res?;
                    master_url = new_master;
                    variants = new_variants;
                    t_lyrics = lrc_pair.0;
                    t_ttml = lrc_pair.1;
                } else {
                    let (new_master, new_variants) = resolve_variants_fut.await?;
                    master_url = new_master;
                    variants = new_variants;
                    if need_lyrics {
                        let has_atmos_variant = variants.iter().any(|v| {
                            let c = v.get("codecs").and_then(|s| s.as_str()).unwrap_or("").to_lowercase();
                            c == "ec-3" || c == "ec3"
                        });
                        let use_spatial_offset = is_atmos && has_atmos_variant;
                        let lrc_pair = get_lyrics(&state, tid, &used_sf, no_trans, lyric_lang, lyric_api.as_deref(), t_title_str, t_artist_str, t_album_str, has_apple_lyrics, use_spatial_offset, client_mut.as_deref(), compat_key_ref).await;
                        t_lyrics = lrc_pair.0;
                        t_ttml = lrc_pair.1;
                    }
                }
            }
        }
        
        let t_genre = attr.get("genreNames").or_else(|| root_attr.get("genreNames")).and_then(|v| v.as_array()).map(|a| a.iter().filter_map(|s| s.as_str()).collect::<Vec<_>>().join(" / ")).unwrap_or_default();
        let mut t_record_label_str = attr.get("recordLabel").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if t_record_label_str.is_empty() {
            t_record_label_str = resolved_root_label.clone();
        } else if !label_suffix.is_empty() && !t_record_label_str.contains(&label_suffix) {
            t_record_label_str.push_str(&label_suffix);
        }
        let t_record_label = json!(t_record_label_str);
        let t_audio_locale = attr.get("audioLocale").or_else(|| root_attr.get("audioLocale")).or_else(|| alb_rel_attr.get("audioLocale")).cloned().unwrap_or(json!(""));
        let mut track_val = json!({
            "id": tid, "type": ttype, "rawUrl": format!("https://music.apple.com/{}/{}/{}", used_sf, path_type, tid), "masterUrl": master_url, "trackNumber": t_num, "track_number": t_num, "disk_number": attr.get("discNumber").unwrap_or(&json!(1)), "title": t_name, "name": t_name, "artist": attr.get("artistName").unwrap_or(&json!("")), "album": attr.get("albumName").unwrap_or(&root_album_name), "coverUrl": artwork, "audioTraits": attr.get("audioTraits").unwrap_or(&json!([])), "lyrics": t_lyrics, "ttml": t_ttml, "previewUrl": preview_url, "variants": variants, "m3u8Url": if !variants.is_empty() { variants[0]["m3u8Url"].clone() } else { json!("") }, "label": if !variants.is_empty() { variants[0]["label"].clone() } else { json!("") }, "isrc": attr.get("isrc").unwrap_or(&json!("")), "upc": resolved_upc, "releaseDate": attr.get("releaseDate").or_else(|| attr.get("airDate")).or_else(|| root_attr.get("releaseDate")).or_else(|| root_attr.get("airDate")).or_else(|| alb_rel_attr.get("releaseDate")).unwrap_or(&json!("")), "contentRating": attr.get("contentRating").unwrap_or(&json!("")), "genre": t_genre, "copyright": resolved_copyright, "recordLabel": t_record_label, "audioLocale": t_audio_locale, "editorialNotes": clean_ed_notes,
            "composerName": attr.get("composerName").unwrap_or(&json!("")),
            "workName": attr.get("workName").unwrap_or(&json!("")),
            "movementName": attr.get("movementName").unwrap_or(&json!("")),
            "attribution": attr.get("attribution").unwrap_or(&json!(""))
        });
        if let Some(obj) = track_val.as_object_mut() {
            obj.insert("albumArtist".to_string(), json!(root_album_artist));
            obj.insert("albumTrackCount".to_string(), json!(album_track_count));
            obj.insert("mvTrackNumber".to_string(), json!(attr.get("trackNumber").and_then(|v| v.as_u64()).unwrap_or(0)));
            obj.insert("mvDiscNumber".to_string(), json!(attr.get("discNumber").and_then(|v| v.as_u64()).unwrap_or(0)));
            obj.insert("durationInMillis".to_string(), json!(attr.get("durationInMillis").and_then(|v| v.as_u64()).unwrap_or(root_duration_ms)));
            obj.insert("airDate".to_string(), json!(attr.get("airDate").and_then(|v| v.as_str()).unwrap_or(&root_air_date)));
            obj.insert("episodeNumber".to_string(), json!(attr.get("episodeNumber").and_then(|v| v.as_u64()).unwrap_or(root_episode_number)));
            obj.insert("stationProviderName".to_string(), json!(attr.get("stationProviderName").and_then(|v| v.as_str()).unwrap_or(&station_provider_name)));
            obj.insert("stationArtistName".to_string(), json!(attr.get("artistName").and_then(|v| v.as_str()).unwrap_or(&station_artist_name)));
            obj.insert("showName".to_string(), json!(station_show_name));
            obj.insert("hostName".to_string(), json!(station_host_name));
        }
        tracks.push(track_val);
    }

    let mut item_type = root.get("type").and_then(|v| v.as_str()).unwrap_or(&used_kind).to_string();
    if item_type.ends_with('s') { item_type.pop(); }
    if item_type == "music-video" { item_type = "video".to_string(); }

    let artists_data = root.get("relationships").and_then(|r| r.get("artists")).and_then(|a| a.get("data")).and_then(|d| d.as_array()).cloned().unwrap_or_default();
    let mut parsed_artists = build_artists_list(&root_artist_str, &artists_data, &format!("apple_{}", used_sf), None);
    if item_type == "station" {
        parsed_artists.clear();
    }
    if !label_id_val.is_empty() {
        let display_name = if !label_name_val.is_empty() { label_name_val.clone() } else { "Record Label".to_string() };
        parsed_artists.push(json!({
            "id": label_id_val,
            "name": format!("厂牌: {}", display_name),
            "source": format!("apple_{}_label", used_sf)
        }));
    }

    let mut root_val = json!({
        "id": item_id, "type": item_type, "source": format!("apple_{}", used_sf), "title": root_attr.get("name").unwrap_or(&json!("")), "name": root_attr.get("name").unwrap_or(&json!("")), "album": root_album_name, "artist": if item_type == "station" { json!("") } else { json!(root_artist_str) }, "artists": parsed_artists, "coverUrl": artwork, "previewVideoUrl": if item_type == "video" { json!(root_preview_url) } else { json!("") }, "rawUrl": root_attr.get("url").unwrap_or(&json!(format!("https://music.apple.com/{}/{}/{}", used_sf, used_kind, item_id))), "trackCount": track_count, "upc": resolved_upc, "copyright": resolved_copyright, "recordLabel": root_record_label, "audioLocale": root_audio_locale, "genre": root_genre, "editorialNotes": clean_ed_notes, "releaseDate": root_release_date, "contentRating": root_attr.get("contentRating").unwrap_or(&json!("")), "audioTraits": root_attr.get("audioTraits").unwrap_or(&json!([])), "tracks": tracks,
        "composerName": root_attr.get("composerName").unwrap_or(&json!("")),
        "workName": root_attr.get("workName").unwrap_or(&json!("")),
        "attribution": root_attr.get("attribution").unwrap_or(&json!(""))
    });
    if let Some(obj) = root_val.as_object_mut() {
        obj.insert("albumArtist".to_string(), json!(root_album_artist));
        obj.insert("albumTrackCount".to_string(), json!(album_track_count));
        obj.insert("mvTrackNumber".to_string(), json!(mv_track_number));
        obj.insert("mvDiscNumber".to_string(), json!(mv_disc_number));
        obj.insert("durationInMillis".to_string(), json!(root_duration_ms));
        obj.insert("isrc".to_string(), root_attr.get("isrc").unwrap_or(&json!("")).clone());
        obj.insert("airDate".to_string(), json!(root_air_date));
        obj.insert("episodeNumber".to_string(), json!(root_episode_number));
        obj.insert("stationProviderName".to_string(), json!(station_provider_name));
        obj.insert("stationArtistName".to_string(), json!(station_artist_name));
        obj.insert("showName".to_string(), json!(station_show_name));
        obj.insert("hostName".to_string(), json!(station_host_name));
    }
    Ok(root_val)
}