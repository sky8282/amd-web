use dashmap::DashMap;
use reqwest::{Client, Url};
use std::net::IpAddr;
use std::sync::atomic::{AtomicUsize, AtomicBool, Ordering};
use std::time::Duration;
use tokio::sync::{RwLock, Mutex};
use lru::LruCache;
use once_cell::sync::Lazy;
use std::num::NonZeroUsize;

#[allow(dead_code)]
pub struct AppState {
    pub api_client: Client,
    pub stream_client: Client,
    pub cached_token: RwLock<String>,
    pub media_user_token: RwLock<String>,
    pub media_user_tokens: DashMap<String, String>,
    pub token_init_done: AtomicBool,
    pub m3u8_cache: DashMap<String, String>,
    pub lyric_cache: Mutex<LruCache<String, (String, String)>>,
    pub stream_text_cache: Mutex<LruCache<String, String>>,
    pub track_regions: DashMap<String, Vec<String>>,
    pub wrapper_ports: DashMap<String, String>,
    pub rr_counter: AtomicUsize,
    pub worker_nodes: Vec<String>,
    pub current_worker_idx: AtomicUsize,
    pub featured_cache: DashMap<String, (u64, serde_json::Value)>,
    pub latest_room_cache: DashMap<String, (u64, serde_json::Value)>,
    pub last_valid_regions: RwLock<Vec<String>>,
    pub manager_url: String,
    pub web_listen: String,
    pub amp: std::sync::Arc<crate::station::Amp>,
}

impl AppState {
    pub async fn new() -> Self {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(
            reqwest::header::USER_AGENT,
            reqwest::header::HeaderValue::from_static(
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15"
            ),
        );
        headers.insert(
            reqwest::header::ORIGIN,
            reqwest::header::HeaderValue::from_static("https://music.apple.com"),
        );
        headers.insert(
            reqwest::header::REFERER,
            reqwest::header::HeaderValue::from_static("https://music.apple.com/"),
        );
        headers.insert(
            reqwest::header::ACCEPT,
            reqwest::header::HeaderValue::from_static("*/*"),
        );

        let wrapper_ports = DashMap::new();
        let mut config_content = String::new();
        let mut web_listen = "0.0.0.0:3000".to_string();

        let mut proxy_enabled = false;
        let mut proxy_url = String::new();
        let mut worker_nodes_cfg = Vec::new();

        if std::path::Path::new("config.yaml").exists() {
            config_content = std::fs::read_to_string("config.yaml").unwrap_or_default();
        } else if let Ok(root_content) = std::fs::read_to_string("/root/wrapper/config.yaml") {
            let mut extracted_regions = String::new();
            let mut current_sec = String::new();

            for line in root_content.lines() {
                let clean_line = line.split('#').next().unwrap_or("").trim_end();

                if clean_line.trim().is_empty() {
                    continue;
                }

                if let Some(caps) = regex::Regex::new(r"^\s*([a-zA-Z0-9_-]+):\s*$")
                    .unwrap()
                    .captures(clean_line)
                {
                    let sec = caps[1].to_lowercase();

                    if sec != "server" && sec != "wrapper" {
                        current_sec = sec.clone();
                        extracted_regions.push_str(&format!("{}:\n", sec));
                    } else {
                        current_sec.clear();
                    }
                    continue;
                }

                if !current_sec.is_empty() {
                    if let Some(caps) = regex::Regex::new(
                        r#"(?i)listen[-_]port:\s*["']?([^"']+)["']?"#
                    )
                    .unwrap()
                    .captures(clean_line)
                    {
                        let val = &caps[1];

                        if val.contains(':') {
                            extracted_regions.push_str(
                                &format!("  listen-port: \"{}\"\n", val)
                            );
                        } else {
                            extracted_regions.push_str(
                                &format!("  listen-port: \"0.0.0.0:{}\"\n", val)
                            );
                        }
                    }
                }
            }

            config_content = format!(
                "# web界面设置\nserver:\n  web_listen: \"0.0.0.0:3000\"\n# 账号区域设置\n{}\n",
                extracted_regions
            );

            let _ = std::fs::write("config.yaml", &config_content);
        }

        let mut found = false;
        let mut current_sec = String::new();
        let mut in_worker_nodes = false;
        let mut default_wrapper_url = String::new();
        let mut default_wrapper_host = String::new();
        let mut default_wrapper_port = String::new();
        let mut manager_url = String::new();

        let normalize_http_addr = |raw: &str| -> String {
            let mut addr = raw.trim().trim_end_matches('/').to_string();
            let lower = addr.to_lowercase();
            let scheme = if lower.starts_with("https://") {
                addr = addr[8..].to_string();
                "https://"
            } else if lower.starts_with("http://") {
                addr = addr[7..].to_string();
                "http://"
            } else {
                "http://"
            };
            if !addr.contains(':') {
                addr = format!("127.0.0.1:{}", addr);
            } else if addr.starts_with("0.0.0.0:") {
                addr = addr.replace("0.0.0.0:", "127.0.0.1:");
            }
            format!("{}{}", scheme, addr)
        }; 

        for line in config_content.lines() {
            let line_raw = line.split('#').next().unwrap_or("").trim_end();

            if line_raw.trim().is_empty() {
                continue;
            }

            if let Some(caps) = regex::Regex::new(r"^\s*([a-zA-Z0-9_-]+):\s*$")
                .unwrap()
                .captures(line_raw)
            {
                current_sec = caps[1].to_lowercase();
                in_worker_nodes = false;
                continue;
            }

            let trimmed = line_raw.trim();

            if current_sec == "server" {
                if let Some(caps) = regex::Regex::new(r#"(?i)web_listen:\s*["']?([^"']+)["']?"#)
                    .unwrap()
                    .captures(line_raw)
                {
                    web_listen = caps[1].to_string();
                    in_worker_nodes = false;
                    continue;
                }
                
                if trimmed.starts_with("worker_nodes:") {
                    in_worker_nodes = true;
                    if let Some(caps) = regex::Regex::new(r#"(?i)worker_nodes:\s*["']?([^"']+)["']?"#).unwrap().captures(line_raw) {
                        let content = caps[1].trim();
                        if !content.is_empty() {
                            worker_nodes_cfg = content.split(',').map(|s| s.trim().trim_end_matches('/').to_string()).collect();
                            in_worker_nodes = false;
                        }
                    }
                    continue;
                } 
                else if in_worker_nodes && trimmed.starts_with('-') {
                    let node = trimmed
                        .trim_start_matches('-')
                        .trim()
                        .trim_matches('"')
                        .trim_matches('\'')
                        .trim_end_matches('/');
                    if !node.is_empty() {
                        worker_nodes_cfg.push(node.to_string());
                    }
                    continue;
                } 
                else if in_worker_nodes && !trimmed.starts_with('-') {
                    in_worker_nodes = false;
                }
            } else if current_sec == "proxy" {
                if let Some(caps) = regex::Regex::new(r#"(?i)enabled:\s*["']?([^"'\s]+)["']?"#)
                    .unwrap()
                    .captures(line_raw)
                {
                    proxy_enabled = matches!(
                        caps[1].to_lowercase().as_str(),
                        "true" | "yes" | "1" | "on"
                    );
                }

                if let Some(caps) = regex::Regex::new(r#"(?i)url:\s*["']?([^"']+)["']?"#)
                    .unwrap()
                    .captures(line_raw)
                {
                    proxy_url = caps[1].trim().to_string();
                }
            } else if current_sec == "wrapper" {
                if let Some(caps) = regex::Regex::new(r#"(?i)manager[-_]url:\s*["']?([^"'\s]+)["']?\s*$"#)
                    .unwrap()
                    .captures(line_raw)
                {
                    manager_url = normalize_http_addr(&caps[1]);
                } else if let Some(caps) = regex::Regex::new(r#"(?i)url:\s*["']?([^"'\s]+)["']?\s*$"#)
                    .unwrap()
                    .captures(line_raw)
                {
                    default_wrapper_url = caps[1].trim().to_string();
                } else if let Some(caps) = regex::Regex::new(r#"(?i)host:\s*["']?([^"'\s]+)["']?\s*$"#)
                    .unwrap()
                    .captures(line_raw)
                {
                    default_wrapper_host = caps[1].trim().to_string();
                } else if let Some(caps) = regex::Regex::new(r#"(?i)port:\s*["']?([^"'\s]+)["']?\s*$"#)
                    .unwrap()
                    .captures(line_raw)
                {
                    default_wrapper_port = caps[1].trim().to_string();
                }
            } else {
                if let Some(caps) = regex::Regex::new(r#"(?i)(?:url|listen[-_]port):\s*["']?([^"'\s]+)["']?\s*$"#)
                    .unwrap()
                    .captures(line_raw)
                {
                    wrapper_ports.insert(current_sec.clone(), normalize_http_addr(&caps[1]));
                }
            }
        }

        if manager_url.is_empty() {
            if let Ok(env_mgr) = std::env::var("WRAPPER_MANAGER_URL") {
                let t = env_mgr.trim();
                if !t.is_empty() {
                    manager_url = normalize_http_addr(t);
                }
            }
        }

        if !wrapper_ports.is_empty() {
            found = true;
        }

        if !found && manager_url.is_empty() {
            let fallback_addr = if !default_wrapper_url.is_empty() {
                normalize_http_addr(&default_wrapper_url)
            } else if !default_wrapper_port.is_empty() {
                let host = if default_wrapper_host.is_empty() {
                    "127.0.0.1"
                } else {
                    &default_wrapper_host
                };
                normalize_http_addr(&format!("{}:{}", host, default_wrapper_port))
            } else {
                "http://127.0.0.1:12340".to_string()
            };
            wrapper_ports.insert("us".to_string(), fallback_addr);
        }

        let proxy = if proxy_enabled && !proxy_url.is_empty() {
            match Url::parse(&proxy_url) {
                Ok(proxy_target) => {
                    println!("\x1b[1;37m{:=<65}\x1b[0m\n\x1b[1;32m[PROXY] SOCKS5 代理已启用: {}\x1b[0m", "", proxy_url);

                    Some(reqwest::Proxy::custom(move |url: &Url| {
                        let host = url.host_str().unwrap_or("");

                        let is_local = match host.parse::<IpAddr>() {
                            Ok(IpAddr::V4(ip)) => {
                                ip.is_loopback()
                                    || ip.is_private()
                                    || ip.is_link_local()
                            }
                            Ok(IpAddr::V6(ip)) => {
                                ip.is_loopback()
                                    || ip.is_unique_local()
                                    || ip.is_unicast_link_local()
                            }
                            Err(_) => {
                                host.eq_ignore_ascii_case("localhost")
                            }
                        };

                        if is_local {
                            None
                        } else {
                            Some(proxy_target.clone())
                        }
                    }))
                }
                Err(e) => {
                    eprintln!("\x1b[1;37m{:=<65}\x1b[0m\n\x1b[1;31m[PROXY] 代理地址格式错误: {} ({})\x1b[0m", "", proxy_url, e);
                    None
                }
            }
        } else {
            println!("\x1b[1;37m{:=<65}\x1b[0m\n\x1b[1;32m[PROXY] SOCKS5 代理未启用，使用直连模式\x1b[0m", "");
            None
        };

        let mut api_builder = Client::builder()
            .timeout(Duration::from_secs(15))
            .connect_timeout(Duration::from_secs(5))
            .pool_idle_timeout(Duration::from_secs(90))
            .pool_max_idle_per_host(64)
            .tcp_keepalive(Duration::from_secs(60))
            .tcp_nodelay(true)
            .danger_accept_invalid_certs(true)
            .gzip(true)
            .default_headers(headers.clone());

        if let Some(proxy) = &proxy {
            api_builder = api_builder.proxy(proxy.clone());
        } else {
            api_builder = api_builder.no_proxy();
        }

        let api_client = api_builder.build().unwrap();

        let mut stream_builder = Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .pool_idle_timeout(Duration::from_secs(120))
            .pool_max_idle_per_host(128)
            .tcp_keepalive(Duration::from_secs(60))
            .tcp_nodelay(true)
            .danger_accept_invalid_certs(true)
            .gzip(true)
            .default_headers(headers);

        if let Some(proxy) = proxy {
            stream_builder = stream_builder.proxy(proxy);
        } else {
            stream_builder = stream_builder.no_proxy();
        }

        let stream_client = stream_builder.build().unwrap();

        let state = Self {
            api_client,
            stream_client,
            cached_token: RwLock::new(
                std::env::var("AM_BEARER_TOKEN").unwrap_or_default()
            ),
            media_user_token: RwLock::new(
                std::env::var("AM_MEDIA_USER_TOKEN").unwrap_or_default()
            ),
            media_user_tokens: DashMap::new(),
            token_init_done: AtomicBool::new(false),
            m3u8_cache: DashMap::new(),
            lyric_cache: Mutex::new(
                LruCache::new(NonZeroUsize::new(100).unwrap())
            ),
            stream_text_cache: Mutex::new(
                LruCache::new(NonZeroUsize::new(200).unwrap())
            ),
            track_regions: DashMap::new(),
            wrapper_ports,
            rr_counter: AtomicUsize::new(0),
            worker_nodes: worker_nodes_cfg,
            current_worker_idx: AtomicUsize::new(0),
            featured_cache: DashMap::new(),
            latest_room_cache: DashMap::new(),
            last_valid_regions: RwLock::new(Vec::new()),
            manager_url,
            web_listen,
            amp: std::sync::Arc::new(crate::station::Amp::new(32 * 1024 * 1024)),
        };

        if !state.manager_url.is_empty() {
            if let Some(live_regions) = crate::wrapper::fetch_manager_regions(&state).await {
                let base = state.manager_url.trim_end_matches('/');
                for sf in live_regions {
                    if !state.wrapper_ports.contains_key(&sf) {
                        state.wrapper_ports.insert(sf.clone(), format!("{}/region/{}", base, sf));
                    }
                }
            }
        }

        let cache_clone = state.latest_room_cache.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(3600));
            loop {
                interval.tick().await;
                let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs();
                cache_clone.retain(|_, (timestamp, _)| now - *timestamp < 3600);
            }
        });

        state
    }

    pub async fn get_candidate_ports(
        &self,
        adam_id: &str,
        preferred_sf: &str,
        skd_uri: &str,
    ) -> Vec<String> {
        let mut valid_sfs = Vec::new();

        if !adam_id.is_empty() {
            if let Some(sfs) = self.track_regions.get(adam_id) {
                valid_sfs = sfs.clone();
            }
        } else if !skd_uri.is_empty() {
            static PID_RE: Lazy<regex::Regex> = Lazy::new(|| regex::Regex::new(r"/[pP](\d+)/").unwrap());
            if let Some(caps) = PID_RE.captures(skd_uri) {
                let pid = &caps[1];

                if let Some(sfs) = self.track_regions.get(pid) {
                    valid_sfs = sfs.clone();
                }
            }
        }

        if valid_sfs.is_empty() {
            valid_sfs = self.last_valid_regions.read().await.clone();
        }

        let mut ports = Vec::new();

        for sf in &valid_sfs {
            if let Some(p) = self.wrapper_ports.get(sf) {
                if !ports.contains(&*p) {
                    ports.push(p.clone());
                }
            }
        }

        if !ports.is_empty() {
            let idx = self.rr_counter.fetch_add(1, Ordering::Relaxed)
                % ports.len();

            let mut res = ports[idx..].to_vec();
            res.extend_from_slice(&ports[..idx]);

            return res;
        }

        if !preferred_sf.is_empty() {
            if let Some(p) = self.wrapper_ports.get(preferred_sf) {
                ports.push(p.clone());
            }
        }

        for entry in self.wrapper_ports.iter() {
            if !ports.contains(entry.value()) {
                ports.push(entry.value().clone());
            }
        }

        if ports.is_empty() {
            ports.push("http://127.0.0.1:12340".to_string());
        }

        ports
    }
    
    pub async fn safe_apple_request<F>(&self, original_url: &str, builder_fn: F) -> Result<reqwest::Response, reqwest::Error> 
    where
        F: Fn(String, &str) -> reqwest::RequestBuilder,
    {
        let max_retries = if self.worker_nodes.is_empty() { 1 } else { self.worker_nodes.len() };
        for _ in 0..max_retries {
            let idx = self.current_worker_idx.load(Ordering::Relaxed);
            let mut final_url = original_url.to_string();
            let mut target_host = "";
            
            if !self.worker_nodes.is_empty() {
                let base = &self.worker_nodes[idx];
                if final_url.contains("amp-api.music.apple.com") {
                    final_url = final_url.replace("https://amp-api.music.apple.com", base);
                    target_host = "amp-api.music.apple.com";
                } else if final_url.contains("amp-api-edge.music.apple.com") {
                    final_url = final_url.replace("https://amp-api-edge.music.apple.com", base);
                    target_host = "amp-api-edge.music.apple.com";
                } else if final_url.contains("api.music.apple.com") {
                    final_url = final_url.replace("https://api.music.apple.com", base);
                    target_host = "api.music.apple.com";
                }
            }
            
            match builder_fn(final_url, target_host).send().await {
                Ok(resp) => {
                    let status = resp.status().as_u16();
                    if [429, 502, 503, 504].contains(&status) && !self.worker_nodes.is_empty() {
                        let new_idx = (idx + 1) % self.worker_nodes.len();
                        let _ = self.current_worker_idx.compare_exchange(idx, new_idx, Ordering::Relaxed, Ordering::Relaxed);
                        continue;
                    }
                    return Ok(resp);
                }
                Err(e) => {
                    if !self.worker_nodes.is_empty() {
                        let new_idx = (idx + 1) % self.worker_nodes.len();
                        let _ = self.current_worker_idx.compare_exchange(idx, new_idx, Ordering::Relaxed, Ordering::Relaxed);
                        continue;
                    }
                    return Err(e);
                }
            }
        }
        builder_fn(original_url.to_string(), "").send().await
    }
}