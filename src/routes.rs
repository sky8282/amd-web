use axum::{
    extract::{Path, Query, State},
    http::HeaderMap,
    response::IntoResponse,
    Json,
};

fn extract_compat_key(headers: &HeaderMap) -> Option<String> {
    headers
        .get("x-compat-key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
}

pub async fn compat_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let Some(compat_key) = extract_compat_key(&headers) else {
        return (
            axum::http::StatusCode::BAD_REQUEST,
            Json(json!({"code": -1, "msg": "缺少 API Key"})),
        )
            .into_response();
    };
    match crate::wrapper::fetch_compat_status(&state, &compat_key).await {
        Ok(regions) => (
            axum::http::StatusCode::OK,
            Json(json!({"code": 0, "regions": regions})),
        )
            .into_response(),
        Err(e) => (
            axum::http::StatusCode::BAD_GATEWAY,
            Json(json!({"code": -1, "msg": e})),
        )
            .into_response(),
    }
}
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;

use crate::state::AppState;
use once_cell::sync::Lazy;

static ARTIST_RE: Lazy<regex::Regex> = Lazy::new(|| regex::Regex::new(r"music\.apple\.com/([a-z]{2})/artist/[^/]+/(\d+)").unwrap());
static LABEL_RE: Lazy<regex::Regex> = Lazy::new(|| regex::Regex::new(r"music\.apple\.com/([a-z]{2})/label/[^/]+/(\d+)").unwrap());
static OFFSET_RE: Lazy<regex::Regex> = Lazy::new(|| regex::Regex::new(r"offset=(\d+)").unwrap());

pub async fn search(
    State(state): State<Arc<AppState>>,
    Query(params): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let q = params
        .get("q")
        .cloned()
        .unwrap_or_default()
        .trim()
        .to_string();

    let sf = params
        .get("sf")
        .cloned()
        .unwrap_or_else(|| "cn".to_string())
        .to_lowercase();

    let custom_lang = params
        .get("lang")
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());

    if let Some(caps) = ARTIST_RE.captures(&q)
    {
        let artist_sf = &caps[1];
        let artist_id = &caps[2];

        if let Ok(token) = crate::apple::get_bearer_token(&state, false).await {
            let (lang_param, accept_lang) = crate::apple::resolve_lang_pair(artist_sf, custom_lang.as_deref());
            let url = format!(
                "https://amp-api.music.apple.com/v1/catalog/{}/artists/{}?l={}",
                artist_sf, artist_id, urlencoding::encode(&lang_param)
            );

            if let Ok(resp) = state
                .safe_apple_request(&url, |u, host| {
                    let mut req = state
                        .api_client
                        .get(&u)
                        .header("Authorization", format!("Bearer {}", token))
                        .header("Origin", "https://music.apple.com")
                        .header("Accept-Language", &accept_lang);
                    if !host.is_empty() {
                        req = req.header("X-Target-Host", host);
                    }
                    req
                })
                .await
            {
                if let Ok(data) = resp.json::<Value>().await {
                    if let Some(artist_data) = data
                        .get("data")
                        .and_then(|d| d.as_array())
                        .and_then(|a| a.get(0))
                    {
                        let attr = artist_data
                            .get("attributes")
                            .cloned()
                            .unwrap_or(json!({}));

                        let artwork = attr
                            .get("artwork")
                            .and_then(|a| a.get("url"))
                            .and_then(|u| u.as_str())
                            .map(|s| s.replace("{w}", "300").replace("%7Bw%7D", "300").replace("{h}", "300").replace("%7Bh%7D", "300").replace("{f}", "jpg").replace("%7Bf%7D", "jpg").replace("{c}", "").replace("%7Bc%7D", ""))
                            .unwrap_or_default();

                        return Json(json!([{
                            "id": artist_id,
                            "name": attr.get("name").unwrap_or(&json!("")),
                            "album": "",
                            "artist": "",
                            "artists": [],
                            "coverUrl": artwork,
                            "previewVideoUrl": "",
                            "type": "artist",
                            "source": format!("apple_{}", artist_sf),
                            "rawUrl": attr.get("url").unwrap_or(&json!("")),
                            "trackCount": 0
                        }]))
                        .into_response();
                    }
                }
            }
        }
    }

    if let Some(caps) = LABEL_RE.captures(&q) {
        let label_sf = &caps[1];
        let label_id = &caps[2];

        if let Ok(token) = crate::apple::get_bearer_token(&state, false).await {
            let (lang_param, accept_lang) = crate::apple::resolve_lang_pair(label_sf, custom_lang.as_deref());
            let url = format!("https://amp-api.music.apple.com/v1/catalog/{}/record-labels/{}?l={}", label_sf, label_id, urlencoding::encode(&lang_param));
            if let Ok(resp) = state.safe_apple_request(&url, |u, host| {
                let mut req = state.api_client.get(&u).header("Authorization", format!("Bearer {}", token)).header("Origin", "https://music.apple.com").header("Accept-Language", &accept_lang);
                if !host.is_empty() { req = req.header("X-Target-Host", host); }
                req
            }).await {
                if let Ok(data) = resp.json::<Value>().await {
                    if let Some(label_data) = data.get("data").and_then(|d| d.as_array()).and_then(|a| a.get(0)) {
                        let attr = label_data.get("attributes").cloned().unwrap_or(json!({}));
                        let mut artwork = attr.get("artwork").and_then(|a| a.get("url")).and_then(|u| u.as_str()).map(|s| s.replace("{w}", "300").replace("%7Bw%7D", "300").replace("{h}", "300").replace("%7Bh%7D", "300").replace("{f}", "jpg").replace("%7Bf%7D", "jpg").replace("{c}", "").replace("%7Bc%7D", "")).unwrap_or_default();
                        if artwork.is_empty() {
                            artwork = attr.get("editorialArtwork").and_then(|e| e.get("brandLogo").or_else(|| e.get("bannerUber"))).and_then(|a| a.get("url")).and_then(|u| u.as_str()).map(|s| s.replace("{w}", "300").replace("%7Bw%7D", "300").replace("{h}", "300").replace("%7Bh%7D", "300").replace("{f}", "jpg").replace("%7Bf%7D", "jpg").replace("{c}", "").replace("%7Bc%7D", "")).unwrap_or_default();
                        }
                        return Json(json!([{
                            "id": label_id,
                            "name": format!("厂牌: {}", attr.get("name").and_then(|n| n.as_str()).unwrap_or("")),
                            "album": "",
                            "artist": "",
                            "artists": [],
                            "coverUrl": artwork,
                            "previewVideoUrl": "",
                            "type": "artist",
                            "source": format!("apple_{}_label", label_sf),
                            "rawUrl": attr.get("url").unwrap_or(&json!("")),
                            "trackCount": 0
                        }])).into_response();
                    }
                }
            }
        }
    }
    
    if q.contains("music.apple.com")
        || (q.chars().all(|c| c.is_ascii_digit()) && q.len() >= 6)
        || q.starts_with("ra.")
        || q.contains(".m3u8")
    {
        if let Ok(res_data) =
            crate::apple::resolve_apple(state.clone(), &q, true, 0, false, &sf, None, false, "cn", None, None, false, None, custom_lang.clone()).await
        {
            return Json(json!([{
                "id": res_data.get("id").unwrap_or(&json!("")),
                "name": res_data.get("title").unwrap_or(&json!("")),
                "album": res_data.get("album").unwrap_or(&json!("")),
                "artist": res_data.get("artist").unwrap_or(&json!("")),
                "coverUrl": res_data.get("coverUrl").unwrap_or(&json!("")),
                "type": res_data.get("type").unwrap_or(&json!("album")),
                "source": res_data
                    .get("source")
                    .unwrap_or(&json!(format!("apple_{}", sf))),
                "rawUrl": res_data.get("rawUrl").unwrap_or(&json!(q)),
                "contentRating": res_data
                    .get("contentRating")
                    .unwrap_or(&json!("")),
                "tracks": res_data.get("tracks").unwrap_or(&json!([]))
            }]))
            .into_response();
        }
    }

    let offset = params
        .get("offset")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(0);

    if let Ok(token) = crate::apple::get_bearer_token(&state, false).await {
        let mut results = Vec::new();

        let (search_lang, search_accept_lang) = crate::apple::resolve_lang_pair(&sf, custom_lang.as_deref());
        let search_url = format!(
            "https://amp-api.music.apple.com/v1/catalog/{}/search?term={}&types=albums,artists,songs,music-videos,stations&limit=25&offset={}&include=artists,albums,composers,record-labels&extend=artists,composers&l={}",
            sf,
            urlencoding::encode(&q),
            offset,
            urlencoding::encode(&search_lang)
        );

        #[derive(serde::Deserialize)]
    struct AppleSearchResponse {
        results: Option<Value>,
    }

        if let Ok(resp) = state
            .safe_apple_request(&search_url, |u, host| {
                let mut req = state
                    .api_client
                    .get(&u)
                    .header("Authorization", format!("Bearer {}", token))
                    .header("Origin", "https://music.apple.com")
                    .header("Accept-Language", &search_accept_lang);
                if !host.is_empty() {
                    req = req.header("X-Target-Host", host);
                }
                req
            })
            .await
        {
            if let Ok(data) = resp.json::<AppleSearchResponse>().await {
                if let Some(mut results_data) = data.results {
                    if sf == "cn" {
                        let cn_artists = results_data
                            .get("artists")
                            .and_then(|a| a.get("data"))
                            .and_then(|d| d.as_array())
                            .cloned()
                            .unwrap_or_default();

                        let q_lower = q.to_lowercase();

                        let has_exact = cn_artists.iter().any(|a| {
                            a.get("attributes")
                                .and_then(|attr| attr.get("name"))
                                .and_then(|n| n.as_str())
                                .unwrap_or("")
                                .to_lowercase()
                                .contains(&q_lower)
                        });

                        if !has_exact {
                            let us_url = format!(
                                "https://amp-api.music.apple.com/v1/catalog/us/search?term={}&types=artists&limit=25",
                                urlencoding::encode(&q)
                            );

                            if let Ok(us_resp) = state
                                .safe_apple_request(&us_url, |u, host| {
                                    let mut req = state
                                        .api_client
                                        .get(&u)
                                        .header("Authorization", format!("Bearer {}", token));
                                    if !host.is_empty() {
                                        req = req.header("X-Target-Host", host);
                                    }
                                    req
                                })
                                .await
                            {
                                if let Ok(us_data) = us_resp.json::<Value>().await {
                                    if let Some(us_artists) = us_data
                                        .get("results")
                                        .and_then(|r| r.get("artists"))
                                        .and_then(|a| a.get("data"))
                                        .and_then(|d| d.as_array())
                                    {
                                        if !us_artists.is_empty() {
                                            if results_data.get("artists").is_none() {
                                                if let Some(obj) = results_data.as_object_mut() {
                                                    obj.insert(
                                                        "artists".to_string(),
                                                        json!({"data": []}),
                                                    );
                                                }
                                            }        

                                            if let Some(arr) = results_data
                                                .get_mut("artists")
                                                .and_then(|a| a.get_mut("data"))
                                                .and_then(|d| d.as_array_mut())
                                            {
                                                let mut new_arr = us_artists.clone();
                                                new_arr.extend(arr.iter().cloned());
                                                *arr = new_arr;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    for t in ["albums", "artists", "music-videos", "songs", "stations"] {
                        if let Some(items) = results_data
                            .get(t)
                            .and_then(|t| t.get("data"))
                            .and_then(|d| d.as_array())
                        {
                            for i in items {
                                let attr = i
                                    .get("attributes")
                                    .cloned()
                                    .unwrap_or(json!({}));

                                let mut raw_url = attr
                                    .get("url")
                                    .and_then(|u| u.as_str())
                                    .unwrap_or("")
                                    .to_string();

                                if sf == "cn" && raw_url.contains("/us/") {
                                    raw_url = raw_url.replace("/us/", "/cn/");
                                }

                                let artwork = attr
                                    .get("artwork")
                                    .and_then(|a| a.get("url"))
                                    .and_then(|u| u.as_str())
                                    .map(|s| s.replace("{w}", "300").replace("%7Bw%7D", "300").replace("{h}", "300").replace("%7Bh%7D", "300").replace("{f}", "jpg").replace("%7Bf%7D", "jpg").replace("{c}", "").replace("%7Bc%7D", ""))
                                    .unwrap_or_default();

                                let preview_url = attr
                                    .get("previews")
                                    .and_then(|p| p.as_array())
                                    .and_then(|p| p.get(0))
                                    .and_then(|p| p.get("url"))
                                    .and_then(|u| u.as_str())
                                    .unwrap_or("")
                                    .to_string();

                                let mut item_type = i
                                    .get("type")
                                    .and_then(|t| t.as_str())
                                    .unwrap_or("album")
                                    .to_string();

                                if item_type.ends_with('s') {
                                    item_type.pop();
                                }

                                if item_type == "music-video" {
                                    item_type = "video".to_string();
                                }

                                let artists_rel = i
                                    .get("relationships")
                                    .and_then(|r| r.get("artists"))
                                    .and_then(|a| a.get("data"))
                                    .and_then(|d| d.as_array())
                                    .cloned()
                                    .unwrap_or_default();

                                let mut parsed_artists =
                                    crate::apple::build_artists_list(
                                        attr.get("artistName")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or(""),
                                        &artists_rel,
                                        &format!("apple_{}", sf),
                                        None,
                                    );

                                if item_type == "station" {
                                    parsed_artists.clear();
                                }

                                if let Some(rl_data) = i.get("relationships").and_then(|r| r.get("record-labels")).and_then(|rl| rl.get("data")).and_then(|d| d.as_array()).and_then(|a| a.get(0)) {
                                    if let Some(lid) = rl_data.get("id").and_then(|id| id.as_str()) {
                                        let lname = rl_data.get("attributes").and_then(|a| a.get("name")).and_then(|n| n.as_str()).unwrap_or("Record Label");
                                        parsed_artists.push(json!({
                                            "id": lid,
                                            "name": format!("厂牌: {}", lname),
                                            "source": format!("apple_{}_label", sf)
                                        }));
                                    }
                                }

                                let track_count = attr
                                    .get("trackCount")
                                    .cloned()
                                    .unwrap_or(json!(
                                        if item_type == "song"
                                            || item_type == "video"
                                        {
                                            1
                                        } else {
                                            0
                                        }
                                    ));

                                results.push(json!({
                                    "id": i.get("id"),
                                    "name": attr.get("name").unwrap_or(&json!("")),
                                    "album": attr.get("albumName").unwrap_or(&json!("")),
                                    "artist": if item_type == "station" { json!("") } else { attr.get("artistName").cloned().unwrap_or(json!("")) },
                                    "artists": parsed_artists,
                                    "coverUrl": artwork,
                                    "previewVideoUrl": if item_type == "video" {
                                        preview_url
                                    } else {
                                        String::new()
                                    },
                                    "type": item_type,
                                    "source": format!("apple_{}", sf),
                                    "rawUrl": raw_url,
                                    "audioTraits": attr.get("audioTraits").unwrap_or(&json!([])),
                                    "trackCount": track_count,
                                    "releaseDate": attr.get("releaseDate").unwrap_or(&json!("")),
                                    "contentRating": attr.get("contentRating").unwrap_or(&json!(""))
                                }));
                            }
                        }
                    }
                }
            }
        }

        return Json(results).into_response();
    }

    (
        axum::http::StatusCode::INTERNAL_SERVER_ERROR,
        Json(json!({"msg": "Search Error"})),
    )
        .into_response()
}

pub async fn parse(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let compat_key = extract_compat_key(&headers);
    let q = params.get("q").cloned().unwrap_or_default();

    let sf = params
        .get("sf")
        .cloned()
        .unwrap_or_else(|| "cn".to_string());

    let lightweight = params
        .get("lightweight")
        .map(|v| v == "1")
        .unwrap_or(true);

    let min_rate = params
        .get("min_rate")
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(0);

    let force_m3u8 = params
        .get("check_m3u8")
        .map(|v| v == "1")
        .unwrap_or(false);

    let decrypt_regions = params.get("regions").map(|r| {
        r.split(',')
            .map(|s| s.trim().to_lowercase())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
    });

    let no_trans = params.get("no_trans").map(|v| v == "1").unwrap_or(false);
    let skip_lyrics = params.get("skip_lyrics").map(|v| v == "1").unwrap_or(false);
    let lyric_lang = if skip_lyrics {
        "__skip__".to_string()
    } else {
        params
            .get("lyric_lang")
            .map(|v| v.trim().to_lowercase())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| "cn".to_string())
    };
    let lyric_api = params
        .get("lyric_api")
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    let mut_token = params.get("mut").cloned();
    let is_atmos = params
        .get("quality")
        .map(|v| v.trim().eq_ignore_ascii_case("atmos"))
        .unwrap_or(false)
        || params.get("atmos").map(|v| v == "1").unwrap_or(false);
    let display_lang = params
        .get("lang")
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());

    match crate::apple::resolve_apple(
        state.clone(),
        &q,
        lightweight,
        min_rate,
        force_m3u8,
        &sf,
        decrypt_regions,
        no_trans,
        &lyric_lang,
        lyric_api,
        mut_token,
        is_atmos,
        compat_key,
        display_lang,
    )
    .await
    {
        Ok(v) => (
            axum::http::StatusCode::OK,
            Json(v),
        )
            .into_response(),

        Err(e) => (
            axum::http::StatusCode::BAD_REQUEST,
            Json(json!({"msg": e})),
        )
            .into_response(),
    }
}

pub async fn regions(
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let regions: Vec<String> =
        if let Some(live_regions) = crate::wrapper::fetch_manager_regions(&state).await {
            let base = state.manager_url.trim_end_matches('/');
            for sf in &live_regions {
                if !state.wrapper_ports.contains_key(sf) {
                    state
                        .wrapper_ports
                        .insert(sf.clone(), format!("{}/region/{}", base, sf));
                }
            }
            live_regions
        } else {
            state.wrapper_ports.iter().map(|e| e.key().clone()).collect()
        };

    let mut save_local = false;
    let mut save_lyrics = vec!["ttml".to_string(), "lrc".to_string()];
    let mut embed_lyrics_switch = true;
    let mut embed_lyrics = "lrc".to_string();

    if let Ok(c) = std::fs::read_to_string("config.yaml") {
        if let Some(caps) = regex::Regex::new(r"save_local:\s*(true|false)").unwrap().captures(&c) {
            save_local = &caps[1] == "true";
        }
        if let Some(caps) = regex::Regex::new(r"(?s)save_lyrics:\s*\[(.*?)\]").unwrap().captures(&c) {
            let items: Vec<String> = caps[1].split(',').map(|s| s.replace('"', "").replace('\'', "").trim().to_string()).collect();
            if !items.is_empty() && items[0] != "" {
                save_lyrics = items;
            }
        }
        if let Some(caps) = regex::Regex::new(r#"embed_lyrics_switch:\s*(true|false)"#).unwrap().captures(&c) {
            embed_lyrics_switch = &caps[1] == "true";
        }
        if let Some(caps) = regex::Regex::new(r#"embed_lyrics:\s*["']?(ttml|lrc)["']?"#).unwrap().captures(&c) {
            embed_lyrics = caps[1].to_string();
        }
    }

    Json(json!({
        "regions": regions,
        "lyrics_config": {
            "save_local": save_local,
            "save_lyrics": save_lyrics,
            "embed_lyrics_switch": embed_lyrics_switch,
            "embed_lyrics": embed_lyrics
        }
    }))
}

pub async fn featured(
    State(state): State<Arc<AppState>>,
    Path(module): Path<String>,
    Query(params): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let page = params
        .get("page")
        .and_then(|p| p.parse::<usize>().ok())
        .unwrap_or(1);

    let limit = params
        .get("limit")
        .and_then(|l| l.parse::<usize>().ok())
        .unwrap_or(30);

    let sf = params
        .get("sf")
        .cloned()
        .unwrap_or_else(|| "cn".to_string())
        .to_lowercase();

    let custom_lang = params
        .get("lang")
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());

    if module == "latest" {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();

        let cache_key = match custom_lang.as_deref() {
            Some(l) => format!("{}_{}", sf, l.to_lowercase()),
            None => sf.clone(),
        };

        let mut items_out = Vec::new();
        let mut fetch_needed = true;

        if let Some(c) = state.latest_room_cache.get(&cache_key) {
            if now - c.0 < 300 {
                if let Some(a) = c.1.as_array() {
                    items_out = a.clone();
                    fetch_needed = false;
                }
            }
        }

        if fetch_needed {
            if let Ok(token) =
                crate::apple::get_bearer_token(&state, false).await
            {
                let mut room_id = String::new();
                let mut lang = String::new();

                let group_url = format!(
                    "https://amp-api-edge.music.apple.com/v1/editorial/{}/groupings?art%5Burl%5D=c%2Cf&extend=artistUrl%2CeditorialArtwork%2CplainEditorialNotes&extend%5Bstation-events%5D=editorialVideo&fields%5Balbums%5D=artistName%2CartistUrl%2Cartwork%2CcontentRating%2CeditorialArtwork%2CplainEditorialNotes%2Cname%2CplayParams%2CreleaseDate%2Curl%2CtrackCount&fields%5Bartists%5D=name%2Curl%2Cartwork%2CeditorialArtwork%2CgenreNames%2CplainEditorialNotes&format%5Bresources%5D=map&include%5Balbums%5D=artists&include%5Bmusic-videos%5D=artists&include%5Bsongs%5D=artists&include%5Bstations%5D=events%2Cradio-show&name=music&omit%5Bresource%3Aartists%5D=autos&platform=web&relate%5Bsongs%5D=albums&tabs=nonsubscriber",
                    sf
                );

                if let Ok(g_resp) = state
                    .safe_apple_request(&group_url, |u, host| {
                        let mut req = state
                            .api_client
                            .get(&u)
                            .header("Authorization", format!("Bearer {}", token))
                            .header("Origin", "https://music.apple.com");
                        if !host.is_empty() {
                            req = req.header("X-Target-Host", host);
                        }
                        req
                    })
                    .await
                {
                    if let Ok(g_json) = g_resp.json::<Value>().await {
                        let mut best_score = -1;

                        fn search_json(val: &Value, sf: &str, best_score: &mut i32, room_id: &mut String, lang: &mut String) {
                            if let Some(map) = val.as_object() {
                                if map.get("type").and_then(|t| t.as_str()) == Some("editorial-elements") {
                                    if let Some(id) = map.get("id").and_then(|i| i.as_str()) {
                                        let mut current_score = 0;
                                        let mut current_lang = String::new();

                                        if let Some(attr) = map.get("attributes") {
                                            if attr.get("editorialElementKind").and_then(|k| k.as_str()) == Some("326") {
                                                current_score += 500;
                                            }
                                            if let Some(r_types) = attr.get("resourceTypes").and_then(|r| r.as_array()) {
                                                if r_types.iter().any(|t| t.as_str() == Some("albums")) {
                                                    current_score += 300;
                                                }
                                            }
                                            if let Some(name) = attr.get("name").and_then(|n| n.as_str()) {
                                                let nl = name.to_lowercase();
                                                
                                                if sf == "cn" {
                                                    if nl == "本周新发行" || nl == "新发行" {
                                                        current_score += 10000;
                                                    } else if nl.contains("本周新发行") {
                                                        current_score += 5000;
                                                    } else if nl.contains("dj") || nl.contains("混音") {
                                                        current_score -= 1000;
                                                    } else if nl.contains("新") {
                                                        current_score += 100;
                                                    }
                                                } else {
                                                    if nl.contains("新") || nl.contains("new") || nl.contains("latest") || nl.contains("nouve") || nl.contains("novedades") || nl.contains("neu") || nl.contains("nuov") || nl.contains("lança") || nl.contains("release") || nl.contains("今週のニューリリース") || nl.contains("신보") || nl.contains("nowoś") || nl.contains("uutt") {
                                                        current_score += 200;
                                                    }
                                                }
                                            }
                                        }

                                        if let Some(href) = map.get("href").and_then(|h| h.as_str()) {
                                            if let Some(idx) = href.find("?l=") {
                                                let substr = &href[idx + 3..];
                                                current_lang = substr[..substr.find('&').unwrap_or(substr.len())].to_string();
                                            }
                                        }

                                        if current_score > *best_score {
                                            *best_score = current_score;
                                            *room_id = id.to_string();
                                            *lang = current_lang;
                                        }
                                    }
                                }

                                for v in map.values() {
                                    search_json(v, sf, best_score, room_id, lang);
                                }
                            } else if let Some(arr) = val.as_array() {
                                for v in arr {
                                    search_json(v, sf, best_score, room_id, lang);
                                }
                            }
                        }

                        search_json(&g_json, &sf, &mut best_score, &mut room_id, &mut lang);

                        if custom_lang.is_some() {
                            lang = crate::apple::resolve_lang_pair(&sf, custom_lang.as_deref()).0;
                        } else if lang.is_empty() {
                            lang = crate::apple::storefront_lang_pair(&sf).0;
                        }
                    }
                }

                if !room_id.is_empty() {
                    let initial_url = format!(
                        "https://amp-api-edge.music.apple.com/v1/editorial/{}/rooms/{}?art%5Burl%5D=c%2Cf&extend=offers%2CseoDescription%2CseoTitle&extend%5Balbums%5D=artistUrl&fields%5Balbums%5D=artistName%2CartistUrl%2Cartwork%2CcontentRating%2CeditorialArtwork%2CplainEditorialNotes%2Cname%2CplayParams%2CreleaseDate%2Curl%2CtrackCount&format%5Bresources%5D=map&include%5Balbums%5D=artists%2Ccomposers%2Crecord-labels&include%5Bsongs%5D=artists%2Ccomposers%2Crecord-labels&l={}&omit%5Bresource%3Aartists%5D=autos&platform=web&relate%5Bsongs%5D=albums",
                        sf,
                        room_id,
                        lang
                    );

                    let mut fetch_url = initial_url;
                    let mut pages_fetched = 0;
                    let mut seen_ids = std::collections::HashSet::new();
                    let mut incomplete_albums = Vec::new();
                    let mut room_artist_map = HashMap::new();

                    while !fetch_url.is_empty() && pages_fetched < 10 {
                        
                        let mut next_url = String::new();

                        if let Ok(resp) = state
                            .safe_apple_request(&fetch_url, |u, host| {
                                let mut req = state
                                    .api_client
                                    .get(&u)
                                    .header("Authorization", format!("Bearer {}", token))
                                    .header("Origin", "https://music.apple.com");
                                if !host.is_empty() {
                                    req = req.header("X-Target-Host", host);
                                }
                                req
                            })
                            .await
                        {
                            if let Ok(data) = resp.json::<Value>().await {
                                if let Some(artists) = data.get("resources").and_then(|r| r.get("artists")).and_then(|a| a.as_object()) {
                                    for (k, v) in artists {
                                        if let Some(n) = v.get("attributes").and_then(|a| a.get("name")).and_then(|s| s.as_str()) {
                                            room_artist_map.insert(n.to_string(), k.to_string());
                                        }
                                    }
                                }

                                let mut process_items = |data_source: Option<&Value>| {
                                    let mut parse_item = |item: &Value, id: &str| {
                                        if !seen_ids.contains(id) {
                                            let has_attrs = item.get("attributes").map_or(false, |a| a.get("name").is_some());
                                            if has_attrs {
                                                seen_ids.insert(id.to_string());
                                                let attr = item.get("attributes").unwrap();
                                                let artwork = attr.get("artwork").and_then(|a| a.get("url")).and_then(|u| u.as_str()).map(|s| s.replace("{w}", "300").replace("%7Bw%7D", "300").replace("{h}", "300").replace("%7Bh%7D", "300").replace("{f}", "jpg").replace("%7Bf%7D", "jpg").replace("{c}", "").replace("%7Bc%7D", "")).unwrap_or_default();
                                                let alb_rel = item.get("relationships").and_then(|r| r.get("artists")).and_then(|a| a.get("data")).and_then(|d| d.as_array()).cloned().unwrap_or_default();

                                                let mut parsed_artists = crate::apple::build_artists_list(
                                                    attr.get("artistName").and_then(|s| s.as_str()).unwrap_or(""),
                                                    &alb_rel,
                                                    &format!("apple_{}", sf),
                                                    Some(&room_artist_map)
                                                );
                                                if let Some(rl_data) = item.get("relationships").and_then(|r| r.get("record-labels")).and_then(|rl| rl.get("data")).and_then(|d| d.as_array()).and_then(|a| a.get(0)) {
                                                    if let Some(lid) = rl_data.get("id").and_then(|id| id.as_str()) {
                                                        let lname = rl_data.get("attributes").and_then(|a| a.get("name")).and_then(|n| n.as_str()).unwrap_or("Record Label");
                                                        parsed_artists.push(json!({
                                                            "id": lid,
                                                            "name": format!("厂牌: {}", lname),
                                                            "source": format!("apple_{}_label", sf)
                                                        }));
                                                    }
                                                }
                                                items_out.push(json!({
                                                    "id": id,
                                                    "name": attr.get("name").unwrap_or(&json!("")),
                                                    "artist": attr.get("artistName").unwrap_or(&json!("")),
                                                    "artists": parsed_artists,
                                                    "coverUrl": artwork,
                                                    "type": "album",
                                                    "source": format!("apple_{}", sf),
                                                    "rawUrl": attr.get("url").unwrap_or(&json!("")),
                                                    "trackCount": attr.get("trackCount").unwrap_or(&json!(0)),
                                                    "releaseDate": attr.get("releaseDate").unwrap_or(&json!("")),
                                                    "contentRating": attr.get("contentRating").unwrap_or(&json!(""))
                                                }));
                                            } else {
                                                seen_ids.insert(id.to_string());
                                                incomplete_albums.push(id.to_string());
                                            }
                                        }
                                    };

                                    if let Some(arr) = data_source.and_then(|d| d.as_array()) {
                                        for item in arr {
                                            if item.get("type").and_then(|t| t.as_str()) == Some("albums") {
                                                if let Some(id) = item.get("id").and_then(|i| i.as_str()) {
                                                    parse_item(item, id);
                                                }
                                            }
                                        }
                                    } 
                                    else if let Some(obj) = data_source.and_then(|d| d.as_object()) {
                                        for (id, item) in obj {
                                            parse_item(item, id);
                                        }
                                    }
                                };

                                process_items(data.get("resources").and_then(|r| r.get("albums")));
                                process_items(data.get("data"));
                                process_items(data.get("included"));

                                if pages_fetched == 0 {
                                    if let Some(related) = data.get("data").and_then(|d| d.as_array()).and_then(|a| a.get(0)).and_then(|o| o.get("relationships")).and_then(|r| r.get("contents")).and_then(|c| c.get("links")).and_then(|l| l.get("related")).and_then(|n| n.as_str()) {
                                        next_url = related.to_string();
                                    } else {
                                        next_url = format!("/v1/editorial/{}/rooms/{}/contents?l={}&offset=0", sf, room_id, lang);
                                    }
                                } else {
                                    if let Some(n) = data.get("next").and_then(|n| n.as_str()) {
                                        next_url = n.to_string();
                                    } else if let Some(n) = data.get("links").and_then(|l| l.get("next")).and_then(|n| n.as_str()) {
                                        next_url = n.to_string();
                                    }
                                }
                            }
                        }

                        if !next_url.is_empty() {
                            let full_next = if next_url.starts_with("http") {
                                next_url
                            } else {
                                format!("https://amp-api-edge.music.apple.com{}", next_url)
                            };
                            if custom_lang.is_some() {
                                if let Ok(mut parsed) = url::Url::parse(&full_next) {
                                    let pairs: Vec<(String, String)> = parsed
                                        .query_pairs()
                                        .filter(|(k, _)| k != "l")
                                        .map(|(k, v)| (k.into_owned(), v.into_owned()))
                                        .collect();
                                    {
                                        let mut qp = parsed.query_pairs_mut();
                                        qp.clear();
                                        for (k, v) in pairs {
                                            qp.append_pair(&k, &v);
                                        }
                                        qp.append_pair("l", &lang);
                                    }
                                    fetch_url = parsed.to_string();
                                } else {
                                    fetch_url = full_next;
                                }
                            } else {
                                fetch_url = full_next;
                            }
                        } else {
                            fetch_url = String::new();
                        }

                        pages_fetched += 1;
                    }

                    if !incomplete_albums.is_empty() {
                        let state_clone = state.clone();
                        let token_arc = Arc::new(token.clone());
                        let sf_arc = Arc::new(sf.clone());
                        let lang_arc = Arc::new(lang.clone());

                        let mut handles = Vec::new();

                        for chunk in incomplete_albums.chunks(100) {
                            let ids_str = chunk.join(",");
                            let app_state = state_clone.clone();
                            let tok = token_arc.clone();
                            let sf_clone = sf_arc.clone();
                            let lang_clone = lang_arc.clone();

                            let handle = tokio::spawn(async move {
                                let batch_url = format!(
                                    "https://amp-api.music.apple.com/v1/catalog/{}/albums?ids={}&extend=editorialNotes&include=record-labels&l={}",
                                    sf_clone, ids_str, urlencoding::encode(&lang_clone)
                                );
                                let mut sub_items = Vec::new();
                                if let Ok(resp) = app_state.safe_apple_request(&batch_url, |u, host| {
                                    let mut req = app_state.api_client.get(&u).header("Authorization", format!("Bearer {}", tok)).header("Origin", "https://music.apple.com");
                                    if !host.is_empty() { req = req.header("X-Target-Host", host); }
                                    req
                                }).await {
                                    if let Ok(b_json) = resp.json::<Value>().await {
                                        if let Some(b_data) = b_json.get("data").and_then(|d| d.as_array()) {
                                            for b_item in b_data {
                                                if let Some(b_id) = b_item.get("id").and_then(|i| i.as_str()) {
                                                    let b_attr = b_item.get("attributes").cloned().unwrap_or(json!({}));
                                                    let b_artwork = b_attr.get("artwork").and_then(|a| a.get("url")).and_then(|u| u.as_str()).map(|s| s.replace("{w}", "300").replace("%7Bw%7D", "300").replace("{h}", "300").replace("%7Bh%7D", "300").replace("{f}", "jpg").replace("%7Bf%7D", "jpg").replace("{c}", "").replace("%7Bc%7D", "")).unwrap_or_default();
                                                    let b_rel = b_item.get("relationships").and_then(|r| r.get("artists")).and_then(|a| a.get("data")).and_then(|d| d.as_array()).cloned().unwrap_or_default();

                                                    sub_items.push(json!({
                                                        "id": b_id,
                                                        "name": b_attr.get("name").unwrap_or(&json!("")),
                                                        "artist": b_attr.get("artistName").unwrap_or(&json!("")),
                                                        "artists": crate::apple::build_artists_list(
                                                            b_attr.get("artistName").and_then(|s| s.as_str()).unwrap_or(""),
                                                            &b_rel,
                                                            &format!("apple_{}", sf_clone),
                                                            None
                                                        ),
                                                        "coverUrl": b_artwork,
                                                        "type": "album",
                                                        "source": format!("apple_{}", sf_clone),
                                                        "rawUrl": b_attr.get("url").unwrap_or(&json!("")),
                                                        "trackCount": b_attr.get("trackCount").unwrap_or(&json!(0)),
                                                        "releaseDate": b_attr.get("releaseDate").unwrap_or(&json!("")),
                                                        "contentRating": b_attr.get("contentRating").unwrap_or(&json!(""))
                                                    }));
                                                }
                                            }
                                        }
                                    }
                                }
                                sub_items
                            });
                            handles.push(handle);
                        }

                        for handle in handles {
                            if let Ok(mut sub_items) = handle.await {
                                items_out.append(&mut sub_items);
                            }
                        }
                    }

                    items_out.sort_by(|a, b| {
                        let date_a = a.get("releaseDate").and_then(|s| s.as_str()).unwrap_or("");
                        let date_b = b.get("releaseDate").and_then(|s| s.as_str()).unwrap_or("");
                        date_b.cmp(date_a)
                    });

                    state.latest_room_cache.insert(
                        cache_key.clone(),
                        (now, json!(items_out)),
                    );
                }
            }
        }

        let start = (page - 1) * limit;
        let end = start + limit;

        let total = state
            .latest_room_cache
            .get(&cache_key)
            .and_then(|v| v.1.as_array().map(|a| a.len()))
            .unwrap_or(items_out.len());

        let paged = items_out
            .into_iter()
            .skip(start)
            .take(limit)
            .collect::<Vec<_>>();

        return Json(json!({
            "items": paged,
            "has_more": end < total,
            "page": page
        }))
        .into_response();
    }

    let file_map: HashMap<&str, &str> = [
        ("conductors", "applemusic_所有指挥.json"),
        ("orchestras", "applemusic_所有乐团.json"),
        ("labels", "applemusic_所有厂牌.json"),
        ("sopranos", "applemusic_所有女高音.json"),
        ("mezzosopranos", "applemusic_所有女中音.json"),
        ("top-100-albums", "applemusic_所有厂牌.json"),
    ]
    .iter()
    .cloned()
    .collect();

    if let Some(filename) = file_map.get(module.as_str()) {
        let embed_path = format!("模块/{}", filename);
        let content = Asset::get(&embed_path)
            .and_then(|f| String::from_utf8(f.data.into_owned()).ok())
            .or_else(|| std::fs::read_to_string(&embed_path).ok())
            .or_else(|| std::fs::read_to_string(filename).ok());

        if let Some(content_str) = content {
            if let Ok(raw_data) = serde_json::from_str::<Vec<Value>>(&content_str) {
                let start = (page - 1) * limit;
                let end = start + limit;
                let has_more = end < raw_data.len();

                let mut page_items = Vec::new();

                for item in raw_data.into_iter().skip(start).take(limit) {
                    let url = item
                        .get("url")
                        .and_then(|u| u.as_str())
                        .unwrap_or("")
                        .to_string();

                    let item_id = url.split('/').last().unwrap_or("").to_string();

                    let mut cover = item
                        .get("cover")
                        .and_then(|c| c.as_str())
                        .unwrap_or("")
                        .to_string();

                    if cover.starts_with("http") {
                        cover = cover.replace("{w}", "300").replace("%7Bw%7D", "300").replace("{h}", "300").replace("%7Bh%7D", "300").replace("{f}", "jpg").replace("%7Bf%7D", "jpg").replace("{c}", "").replace("%7Bc%7D", "");
                    } else {
                        cover = String::new();
                    }

                    page_items.push(json!({
                        "id": item_id,
                        "name": item.get("name").unwrap_or(&json!("")),
                        "coverUrl": cover,
                        "type": "artist",
                        "source": format!("apple_{}", sf),
                        "rawUrl": url
                    }));
                }

                return Json(json!({
                    "items": page_items,
                    "has_more": has_more,
                    "page": page
                }))
                .into_response();
            }
        }
    }

    (
        axum::http::StatusCode::NOT_FOUND,
        Json(json!({"msg": "Module not found"})),
    )
        .into_response()
}

pub async fn artist(
    State(state): State<Arc<AppState>>,
    Path(path): Path<String>,
    Query(params): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let parts: Vec<&str> = path.trim_matches('/').split('/').collect();

    let mut source = parts.first().cloned().unwrap_or("apple_cn").to_string();

    let mut id = if parts.len() > 1 {
        parts[1].to_string()
    } else {
        source.clone()
    };

    if source.chars().all(char::is_numeric) {
        id = source.clone();
        source = "apple_cn".to_string();
    }

    let sf = source.split('_').nth(1).unwrap_or("cn");
    let is_label = source.ends_with("_label");

    let work_type = params.get("work_type").cloned().unwrap_or_default();

    let offset = params
        .get("offset")
        .and_then(|o| o.parse::<u64>().ok())
        .unwrap_or(0);

    let custom_lang = params
        .get("lang")
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    let (sf_lang, sf_accept_lang) = crate::apple::resolve_lang_pair(sf, custom_lang.as_deref());
    let enc_sf_lang = urlencoding::encode(&sf_lang);

    if let Ok(token) = crate::apple::get_bearer_token(&state, false).await {
        
        let format_item = |i: &Value, fallback_artist: &str| -> Value {
            let attr = i.get("attributes").cloned().unwrap_or(json!({}));

            let artwork = attr
                .get("artwork")
                .and_then(|a| a.get("url"))
                .and_then(|u| u.as_str())
                .map(|s| {
                    s.replace("{w}", "300")
                        .replace("%7Bw%7D", "300")
                        .replace("{h}", "300")
                        .replace("%7Bh%7D", "300")
                        .replace("{f}", "jpg")
                        .replace("%7Bf%7D", "jpg")
                        .replace("{c}", "")
                        .replace("%7Bc%7D", "")
                })
                .unwrap_or_default();

            let preview = attr
                .get("previews")
                .and_then(|p| p.as_array())
                .and_then(|p| p.get(0))
                .and_then(|p| p.get("url"))
                .and_then(|u| u.as_str())
                .unwrap_or("")
                .to_string();

            let mut i_type = i.get("type").and_then(|t| t.as_str()).unwrap_or("album").to_string();

            if i_type.ends_with('s') {
                i_type.pop();
            }

            if i_type == "music-video" {
                i_type = "video".to_string();
            }

            let rel = i
                .get("relationships")
                .and_then(|r| r.get("artists"))
                .and_then(|a| a.get("data"))
                .and_then(|d| d.as_array())
                .cloned()
                .unwrap_or_default();

            let base_source = format!("apple_{}", source.split('_').nth(1).unwrap_or("cn"));
            
            let artist_val = if i_type == "playlist" {
                fallback_artist
            } else {
                attr.get("artistName")
                    .or_else(|| attr.get("curatorName"))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| if i_type == "artist" { attr.get("name").and_then(|n| n.as_str()).unwrap_or("") } else { fallback_artist })
            };

            let mut artists = crate::apple::build_artists_list(artist_val, &rel, &base_source, None);

            if let Some(rl_data) = i
                .get("relationships")
                .and_then(|r| r.get("record-labels"))
                .and_then(|rl| rl.get("data"))
                .and_then(|d| d.as_array())
                .and_then(|a| a.get(0))
            {
                if let Some(lid) = rl_data.get("id").and_then(|id| id.as_str()) {
                    let lname = rl_data
                        .get("attributes")
                        .and_then(|a| a.get("name"))
                        .and_then(|n| n.as_str())
                        .unwrap_or("Record Label");
                    artists.push(json!({
                        "id": lid,
                        "name": format!("厂牌: {}", lname),
                        "source": format!("apple_{}_label", source.split('_').nth(1).unwrap_or("cn"))
                    }));
                }
            }

            let track_count = attr.get("trackCount").cloned().unwrap_or_else(|| {
                if let Some(tracks) = i.get("relationships").and_then(|r| r.get("tracks")).and_then(|t| t.get("data")).and_then(|d| d.as_array()) {
                    json!(tracks.len())
                } else {
                    json!(if i_type == "song" || i_type == "video" { 1 } else { 0 })
                }
            });

            json!({
                "id": i.get("id"),
                "name": attr.get("name").unwrap_or(&json!("")),
                "artist": artist_val,
                "artists": artists,
                "coverUrl": artwork,
                "previewVideoUrl": if i_type == "video" {
                    preview
                } else {
                    String::new()
                },
                "type": i_type,
                "source": base_source,
                "rawUrl": attr.get("url").unwrap_or(&json!("")),
                "audioTraits": attr.get("audioTraits").unwrap_or(&json!([])),
                "trackCount": track_count,
                "releaseDate": attr.get("releaseDate").unwrap_or(&json!("")),
                "contentRating": attr.get("contentRating").unwrap_or(&json!(""))
            })
        };

        if work_type == "albums" || work_type == "singles" {
            let top_url = if is_label {
                format!(
                    "https://amp-api.music.apple.com/v1/catalog/{}/record-labels/{}/view/top-releases?limit=25&offset={}&include=record-labels&l={}",
                    sf, id, offset, enc_sf_lang
                )
            } else {
                format!(
                    "https://amp-api.music.apple.com/v1/catalog/{}/artists/{}/albums?limit=100&offset={}&include=record-labels&l={}",
                    sf, id, offset, enc_sf_lang
                )
            };

            let latest_url = if is_label {
                format!(
                    "https://amp-api.music.apple.com/v1/catalog/{}/record-labels/{}/view/latest-releases?limit=25&offset={}&include=record-labels&l={}",
                    sf, id, offset, enc_sf_lang
                )
            } else {
                String::new()
            };

            let top_req = state.safe_apple_request(&top_url, |u, host| {
                let mut req = state
                    .api_client
                    .get(&u)
                    .header("Authorization", format!("Bearer {}", token))
                    .header("Origin", "https://music.apple.com");
                if !host.is_empty() {
                    req = req.header("X-Target-Host", host);
                }
                req
            });

            let (top_resp, latest_resp) = if is_label {
                let l_req = state.safe_apple_request(&latest_url, |u, host| {
                    let mut req = state
                        .api_client
                        .get(&u)
                        .header("Authorization", format!("Bearer {}", token))
                        .header("Origin", "https://music.apple.com");
                    if !host.is_empty() {
                        req = req.header("X-Target-Host", host);
                    }
                    req
                });
                let (r1, r2) = tokio::join!(top_req, l_req);
                (r1, Some(r2))
            } else {
                (top_req.await, None)
            };

            if let Ok(resp) = top_resp {
                if let Ok(mut json_data) = resp.json::<Value>().await {
                    if is_label {
                        if let Some(Ok(l_resp)) = latest_resp {
                            if let Ok(l_json) = l_resp.json::<Value>().await {
                                if let Some(l_data) = l_json.get("data").and_then(|d| d.as_array()) {
                                    if let Some(t_data) = json_data.get_mut("data").and_then(|d| d.as_array_mut()) {
                                        let mut seen: std::collections::HashSet<String> = t_data.iter().filter_map(|i| i.get("id").and_then(|v| v.as_str()).map(|s| s.to_string())).collect();
                                        for item in l_data {
                                            if let Some(iid) = item.get("id").and_then(|v| v.as_str()) {
                                                if !seen.contains(iid) {
                                                    seen.insert(iid.to_string());
                                                    t_data.push(item.clone());
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        if let Some(data_arr) = json_data.get("data").and_then(|d| d.as_array()) {
                            let ids: Vec<&str> = data_arr.iter().filter_map(|i| i.get("id").and_then(|v| v.as_str())).collect();
                            if !ids.is_empty() {
                                let batch_url = format!("https://amp-api.music.apple.com/v1/catalog/{}/albums?ids={}&include=artists,record-labels&l={}", sf, ids.join(","), enc_sf_lang);
                                if let Ok(batch_resp) = state.safe_apple_request(&batch_url, |u, host| {
                                    let mut req = state.api_client.get(&u).header("Authorization", format!("Bearer {}", token));
                                    if !host.is_empty() { req = req.header("X-Target-Host", host); }
                                    req
                                }).await {
                                    if let Ok(batch_json) = batch_resp.json::<Value>().await {
                                        if let Some(batch_data) = batch_json.get("data") {
                                            json_data["data"] = batch_data.clone();
                                        }
                                    }
                                }
                            }
                        }
                    }

                    let mut items = Vec::new();

                    if let Some(data) = json_data.get("data").and_then(|d| d.as_array()) {
                        for item in data {
                            let formatted = format_item(item, "");

                            let t_count = formatted.get("trackCount").and_then(|v| v.as_u64()).unwrap_or(0);

                            let name = formatted.get("name").and_then(|s| s.as_str()).unwrap_or("").to_lowercase();

                            let is_ep = t_count < 5 || name.contains(" - ep") || name.contains(" - single");

                            if (work_type == "singles" && is_ep) || (work_type == "albums" && !is_ep) {
                                items.push(formatted);
                            }
                        }
                    }

                    items.sort_by(|a, b| {
                        b.get("releaseDate")
                            .and_then(|s| s.as_str())
                            .unwrap_or("")
                            .cmp(a.get("releaseDate").and_then(|s| s.as_str()).unwrap_or(""))
                    });

                    let nxt = json_data
                        .get("next")
                        .and_then(|s| s.as_str())
                        .and_then(|s| OFFSET_RE.captures(s))
                        .and_then(|c| c[1].parse::<u64>().ok());

                    return Json(json!({
                        work_type.clone(): items,
                        format!("{}_next_offset", work_type): nxt
                    }))
                    .into_response();
                }
            }
        } else if work_type == "videos" {
            let url = format!(
                "https://amp-api.music.apple.com/v1/catalog/{}/artists/{}/music-videos?limit=25&offset={}&l={}",
                sf, id, offset, enc_sf_lang
            );

            if let Ok(resp) = state
                .safe_apple_request(&url, |u, host| {
                    let mut req = state
                        .api_client
                        .get(&u)
                        .header("Authorization", format!("Bearer {}", token))
                        .header("Origin", "https://music.apple.com");
                    if !host.is_empty() {
                        req = req.header("X-Target-Host", host);
                    }
                    req
                })
                .await
            {
                if let Ok(json_data) = resp.json::<Value>().await {
                    let mut items = Vec::new();

                    if let Some(data) = json_data.get("data").and_then(|d| d.as_array()) {
                        for item in data {
                            items.push(format_item(item, ""));
                        }
                    }

                    items.sort_by(|a, b| {
                        b.get("releaseDate")
                            .and_then(|s| s.as_str())
                            .unwrap_or("")
                            .cmp(a.get("releaseDate").and_then(|s| s.as_str()).unwrap_or(""))
                    });

                    let nxt = json_data
                        .get("next")
                        .and_then(|s| s.as_str())
                        .and_then(|s| OFFSET_RE.captures(s))
                        .and_then(|c| c[1].parse::<u64>().ok());

                    return Json(json!({
                        "videos": items,
                        "videos_next_offset": nxt
                    }))
                    .into_response();
                }
            }
        } else if work_type == "related_artists" {
            return Json(json!({
                "related_artists": [],
                "related_artists_next_offset": null
            }))
            .into_response();
        } else if ["latest_release", "featured_albums", "live_albums", "compilation_albums", "appears_on_albums"].contains(&work_type.as_str()) {
            let view_key = work_type.replace("_", "-");
            let url = format!(
                "https://amp-api.music.apple.com/v1/catalog/{}/artists/{}/view/{}?limit=25&offset={}&l={}",
                sf, id, view_key, offset, enc_sf_lang
            );

            if let Ok(resp) = state
                .safe_apple_request(&url, |u, host| {
                    let mut req = state
                        .api_client
                        .get(&u)
                        .header("Authorization", format!("Bearer {}", token))
                        .header("Origin", "https://music.apple.com");
                    if !host.is_empty() {
                        req = req.header("X-Target-Host", host);
                    }
                    req
                })
                .await
            {
                if let Ok(json_data) = resp.json::<Value>().await {
                    let mut items = Vec::new();

                    if let Some(data) = json_data.get("data").and_then(|d| d.as_array()) {
                        for item in data {
                            items.push(format_item(item, ""));
                        }
                    }

                    let nxt = json_data
                        .get("next")
                        .and_then(|s| s.as_str())
                        .and_then(|s| OFFSET_RE.captures(s))
                        .and_then(|c| c[1].parse::<u64>().ok());

                    return Json(json!({
                        work_type.clone(): items,
                        format!("{}_next_offset", work_type): nxt
                    }))
                    .into_response();
                }
            }
        }

        let artist_url = if is_label {
            format!("https://amp-api.music.apple.com/v1/catalog/{}/record-labels/{}?l={}", sf, id, enc_sf_lang)
        } else {
            format!("https://amp-api.music.apple.com/v1/catalog/{}/artists/{}?views=similar-artists,latest-release,featured-albums,live-albums,compilation-albums,appears-on-albums&l={}", sf, id, enc_sf_lang)
        };
        let albums_url = if is_label {
            format!("https://amp-api.music.apple.com/v1/catalog/{}/record-labels/{}/view/top-releases?limit=25&offset=0&include=record-labels&l={}", sf, id, enc_sf_lang)
        } else {
            format!("https://amp-api.music.apple.com/v1/catalog/{}/artists/{}/albums?limit=100&offset=0&include=record-labels&l={}", sf, id, enc_sf_lang)
        };
        let latest_url = if is_label {
            format!("https://amp-api.music.apple.com/v1/catalog/{}/record-labels/{}/view/latest-releases?limit=25&offset=0&include=record-labels&l={}", sf, id, enc_sf_lang)
        } else {
            String::new()
        };
        let videos_url = if is_label {
            format!("https://amp-api.music.apple.com/v1/catalog/{}/record-labels/{}/invalid-music-videos", sf, id)
        } else {
            format!("https://amp-api.music.apple.com/v1/catalog/{}/artists/{}/music-videos?limit=25&offset=0&l={}", sf, id, enc_sf_lang)
        };
        let playlists_url = if is_label {
            String::new()
        } else {
            format!("https://amp-api.music.apple.com/v1/catalog/{}/artists/{}?art%5Burl%5D=c%2Cf&extend=artistBio%2CeditorialArtwork%2CeditorialVideo%2CextendedAssetUrls%2ChasBiographyContent%2Chero%2CkeyColor%2CplainEditorialNotes%2CseoDescription%2CseoTitle&extend%5Bcanvas-shelves-header%5D=badge&extend%5Bconcerts%5D=tickets&filter%5Bcanvas-shelves-collection%3Acontents%7Btype%7D%5D=albums%2Capple-curators%2Cartists%2Cconcerts%2Cmusic-movies%2Cmusic-videos%2Cplaylists%2Csongs%2Cstations%2Cuploaded-videos%2Cvenues&format%5Bresources%5D=map&include=default-playable-content&include%5Bcanvas-shelves%5D=contents%2Cchildren&include%5Bconcerts%5D=artists%2Cvenues&include%5Bsongs%5D=albums&l={}&limit%5Bcanvas-shelves-collection%3Acontents%5D=12&limit%5Bcanvas-shelves-collection%3Acontents%7BdisplayStyle%7D%5D=artist-featured-track-lockup%3A24&omit%5Bresource%3Aartists%5D=autos&platform=web&relate%5Bcanvas-shelves-collection%5D=see-all&views=canvas", sf, id, enc_sf_lang)
        };

        let auth_val = format!("Bearer {}", token);
        let (mut artist_res, mut albums_res, videos_res, mut latest_res, playlists_res) = tokio::join!(
            state.safe_apple_request(&artist_url, |u, host| {
                let mut req = state.api_client.get(&u).header("Authorization", &auth_val).header("Origin", "https://music.apple.com").header("Accept-Language", &sf_accept_lang);
                if !host.is_empty() { req = req.header("X-Target-Host", host); }
                req
            }),
            state.safe_apple_request(&albums_url, |u, host| {
                let mut req = state.api_client.get(&u).header("Authorization", &auth_val).header("Accept-Language", &sf_accept_lang);
                if !host.is_empty() { req = req.header("X-Target-Host", host); }
                req
            }),
            state.safe_apple_request(&videos_url, |u, host| {
                let mut req = state.api_client.get(&u).header("Authorization", &auth_val).header("Accept-Language", &sf_accept_lang);
                if !host.is_empty() { req = req.header("X-Target-Host", host); }
                req
            }),
            async {
                if !latest_url.is_empty() {
                    state.safe_apple_request(&latest_url, |u, host| {
                        let mut req = state.api_client.get(&u).header("Authorization", &auth_val).header("Accept-Language", &sf_accept_lang);
                        if !host.is_empty() { req = req.header("X-Target-Host", host); }
                        req
                    }).await.map(Some)
                } else {
                    Ok(None)
                }
            },
            async {
                if !playlists_url.is_empty() {
                    state.safe_apple_request(&playlists_url, |u, host| {
                        let mut req = state.api_client.get(&u).header("Authorization", &auth_val).header("Accept-Language", &sf_accept_lang);
                        if !host.is_empty() { req = req.header("X-Target-Host", host); }
                        req
                    }).await.map(Some)
                } else {
                    Ok(None)
                }
            }
        );

        let mut is_label = is_label;
        if !is_label {
            if let Ok(ref artist_check) = artist_res {
                if artist_check.status() == 404 {
                    let fallback_artist_url = format!("https://amp-api.music.apple.com/v1/catalog/{}/record-labels/{}?l={}", sf, id, enc_sf_lang);
                    let fallback_albums_url = format!("https://amp-api.music.apple.com/v1/catalog/{}/record-labels/{}/view/top-releases?limit=25&offset=0&include=record-labels&l={}", sf, id, enc_sf_lang);
                    let fallback_latest_url = format!("https://amp-api.music.apple.com/v1/catalog/{}/record-labels/{}/view/latest-releases?limit=25&offset=0&include=record-labels&l={}", sf, id, enc_sf_lang);
                    if let Ok(fb_artist) = state.safe_apple_request(&fallback_artist_url, |u, host| {
                        let mut req = state.api_client.get(&u).header("Authorization", &auth_val).header("Origin", "https://music.apple.com");
                        if !host.is_empty() { req = req.header("X-Target-Host", host); }
                        req
                    }).await {
                        if fb_artist.status() == 200 {
                            artist_res = Ok(fb_artist);
                            is_label = true;
                            let (fb_albums, fb_latest) = tokio::join!(
                                state.safe_apple_request(&fallback_albums_url, |u, host| {
                                    let mut req = state.api_client.get(&u).header("Authorization", &auth_val);
                                    if !host.is_empty() { req = req.header("X-Target-Host", host); }
                                    req
                                }),
                                state.safe_apple_request(&fallback_latest_url, |u, host| {
                                    let mut req = state.api_client.get(&u).header("Authorization", &auth_val);
                                    if !host.is_empty() { req = req.header("X-Target-Host", host); }
                                    req
                                })
                            );
                            albums_res = fb_albums;
                            latest_res = fb_latest.map(Some);
                        }
                    }
                }
            }
        }

        if let Ok(resp) = artist_res {
            if let Ok(json_data) = resp.json::<Value>().await {
                if let Some(artist_data) = json_data
                    .get("data")
                    .and_then(|d| d.as_array())
                    .and_then(|a| a.get(0))
                {
                    let attr = artist_data.get("attributes").cloned().unwrap_or(json!({}));
                    
                    let page_artist_name = attr.get("name").and_then(|n| n.as_str()).unwrap_or("").to_string();

                    let mut final_artwork = attr.get("artwork").and_then(|a| a.get("url")).and_then(|u| u.as_str()).map(|s| s.replace("{w}", "300").replace("%7Bw%7D", "300").replace("{h}", "300").replace("%7Bh%7D", "300").replace("{f}", "jpg").replace("%7Bf%7D", "jpg").replace("{c}", "").replace("%7Bc%7D", "")).unwrap_or_default();
                    if final_artwork.is_empty() && is_label {
                        final_artwork = attr.get("editorialArtwork").and_then(|e| e.get("brandLogo").or_else(|| e.get("bannerUber"))).and_then(|a| a.get("url")).and_then(|u| u.as_str()).map(|s| s.replace("{w}", "300").replace("%7Bw%7D", "300").replace("{h}", "300").replace("%7Bh%7D", "300").replace("{f}", "jpg").replace("%7Bf%7D", "jpg").replace("{c}", "").replace("%7Bc%7D", "")).unwrap_or_default();
                    }
                    let final_desc = attr.get("editorialNotes").and_then(|e| e.get("short")).cloned().unwrap_or(json!(""));

                    let mut albums = Vec::new();
                    let mut singles = Vec::new();
                    let mut alb_nxt = None;

                    if let Ok(a_resp) = albums_res {
                        if let Ok(mut a_json) = a_resp.json::<Value>().await {
                            if is_label {
                                if let Ok(Some(l_resp)) = latest_res {
                                    if let Ok(l_json) = l_resp.json::<Value>().await {
                                        if let Some(l_data) = l_json.get("data").and_then(|d| d.as_array()) {
                                            if let Some(t_data) = a_json.get_mut("data").and_then(|d| d.as_array_mut()) {
                                                let mut seen: std::collections::HashSet<String> = t_data.iter().filter_map(|i| i.get("id").and_then(|v| v.as_str()).map(|s| s.to_string())).collect();
                                                for item in l_data {
                                                    if let Some(iid) = item.get("id").and_then(|v| v.as_str()) {
                                                        if !seen.contains(iid) {
                                                            seen.insert(iid.to_string());
                                                            t_data.push(item.clone());
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }

                                if let Some(data_arr) = a_json.get("data").and_then(|d| d.as_array()) {
                                    let ids: Vec<&str> = data_arr.iter().filter_map(|i| i.get("id").and_then(|v| v.as_str())).collect();
                                    if !ids.is_empty() {
                                        let batch_url = format!("https://amp-api.music.apple.com/v1/catalog/{}/albums?ids={}&include=artists,record-labels&l={}", sf, ids.join(","), enc_sf_lang);
                                        if let Ok(batch_resp) = state.safe_apple_request(&batch_url, |u, host| {
                                            let mut req = state.api_client.get(&u).header("Authorization", format!("Bearer {}", token));
                                            if !host.is_empty() { req = req.header("X-Target-Host", host); }
                                            req
                                        }).await {
                                            if let Ok(batch_json) = batch_resp.json::<Value>().await {
                                                if let Some(batch_data) = batch_json.get("data") {
                                                    a_json["data"] = batch_data.clone();
                                                }
                                            }
                                        }
                                    }
                                }
                            }

                            if let Some(data) = a_json.get("data").and_then(|d| d.as_array()) {
                                for item in data {
                                    let formatted = format_item(item, &page_artist_name);

                                    let t_count = formatted.get("trackCount").and_then(|v| v.as_u64()).unwrap_or(0);

                                    let name = formatted.get("name").and_then(|s| s.as_str()).unwrap_or("").to_lowercase();

                                    if t_count < 5 || name.contains(" - ep") || name.contains(" - single") {
                                        singles.push(formatted);
                                    } else {
                                        albums.push(formatted);
                                    }
                                }
                            }

                            albums.sort_by(|a, b| {
                                b.get("releaseDate")
                                    .and_then(|s| s.as_str())
                                    .unwrap_or("")
                                    .cmp(a.get("releaseDate").and_then(|s| s.as_str()).unwrap_or(""))
                            });

                            singles.sort_by(|a, b| {
                                b.get("releaseDate")
                                    .and_then(|s| s.as_str())
                                    .unwrap_or("")
                                    .cmp(a.get("releaseDate").and_then(|s| s.as_str()).unwrap_or(""))
                            });

                            alb_nxt = a_json
                                .get("next")
                                .and_then(|s| s.as_str())
                                .and_then(|s| OFFSET_RE.captures(s))
                                .and_then(|c| c[1].parse::<u64>().ok());
                        }
                    }

                    let mut playlists = Vec::new();
                    let mut stations = Vec::new();
                    if let Ok(Some(p_resp)) = playlists_res {
                        if let Ok(p_json) = p_resp.json::<Value>().await {
                            if let Some(pl_dict) = p_json.get("resources").and_then(|r| r.get("playlists")).and_then(|p| p.as_object()) {
                                for (_, pl) in pl_dict {
                                    playlists.push(format_item(pl, &page_artist_name));
                                }
                            }
                            if let Some(st_dict) = p_json.get("resources").and_then(|r| r.get("stations")).and_then(|p| p.as_object()) {
                                for (_, st) in st_dict {
                                    stations.push(format_item(st, &page_artist_name));
                                }
                            }
                        }
                    }

                    let mut videos = Vec::new();
                    let mut vid_nxt = None;

                    if let Ok(v_resp) = videos_res {
                        if let Ok(v_json) = v_resp.json::<Value>().await {
                            if let Some(data) = v_json.get("data").and_then(|d| d.as_array()) {
                                for item in data {
                                    videos.push(format_item(item, &page_artist_name));
                                }
                            }

                            videos.sort_by(|a, b| {
                                b.get("releaseDate")
                                    .and_then(|s| s.as_str())
                                    .unwrap_or("")
                                    .cmp(a.get("releaseDate").and_then(|s| s.as_str()).unwrap_or(""))
                            });

                            vid_nxt = v_json
                                .get("next")
                                .and_then(|s| s.as_str())
                                .and_then(|s| OFFSET_RE.captures(s))
                                .and_then(|c| c[1].parse::<u64>().ok());
                        }
                    }

                    let mut related = Vec::new();

                    if let Some(rel_data) = artist_data
                        .get("views")
                        .and_then(|v| v.get("similar-artists"))
                        .and_then(|s| s.get("data"))
                        .and_then(|d| d.as_array())
                    {
                        for item in rel_data.iter().take(10) {
                            related.push(format_item(item, ""));
                        }
                    } else if sf == "cn" {
                        let us_url = format!(
                            "https://amp-api.music.apple.com/v1/catalog/us/artists/{}?views=similar-artists",
                            id
                        );

                        if let Ok(u_resp) = state.safe_apple_request(&us_url, |u, host| {
                            let mut req = state.api_client.get(&u).header("Authorization", format!("Bearer {}", token));
                            if !host.is_empty() { req = req.header("X-Target-Host", host); }
                            req
                        }).await {
                            if let Ok(u_json) = u_resp.json::<Value>().await {
                                if let Some(us_items) = u_json
                                    .get("data")
                                    .and_then(|d| d.as_array())
                                    .and_then(|a| a.get(0))
                                    .and_then(|v| v.get("views"))
                                    .and_then(|v| v.get("similar-artists"))
                                    .and_then(|s| s.get("data"))
                                    .and_then(|d| d.as_array())
                                {
                                    let ids: Vec<&str> = us_items
                                        .iter()
                                        .filter_map(|i| i.get("id").and_then(|id| id.as_str()))
                                        .take(30)
                                        .collect();

                                    if !ids.is_empty() {
                                        let cn_url = format!(
                                            "https://amp-api.music.apple.com/v1/catalog/cn/artists?ids={}",
                                            ids.join(",")
                                        );

                                        if let Ok(c_resp) = state.safe_apple_request(&cn_url, |u, host| {
                                            let mut req = state.api_client.get(&u).header("Authorization", format!("Bearer {}", token));
                                            if !host.is_empty() { req = req.header("X-Target-Host", host); }
                                            req
                                        }).await {
                                            if let Ok(c_json) = c_resp.json::<Value>().await {
                                                if let Some(cn_data) = c_json.get("data").and_then(|d| d.as_array()) {
                                                    let mut c_map = HashMap::new();

                                                    for item in cn_data {
                                                        if let Some(iid) = item.get("id").and_then(|i| i.as_str()) {
                                                            c_map.insert(iid.to_string(), item.clone());
                                                        }
                                                    }

                                                    for item in us_items.iter().take(10) {
                                                        if let Some(iid) = item.get("id").and_then(|id| id.as_str()) {
                                                            if let Some(cn_item) = c_map.get(iid) {
                                                                related.push(format_item(cn_item, ""));
                                                            } else {
                                                                let mut modify = item.clone();

                                                                if let Some(u) = modify.get_mut("attributes").and_then(|a| a.get_mut("url")) {
                                                                    *u = json!(u.as_str().unwrap_or("").replace("/us/", "/cn/"));
                                                                }

                                                                related.push(format_item(&modify, ""));
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    let extract_view = |view_name: &str| -> (Vec<Value>, Option<u64>) {
                        let mut items = Vec::new();
                        let mut nxt = None;
                        if let Some(view_data) = artist_data.get("views").and_then(|v| v.get(view_name)) {
                            if let Some(data_arr) = view_data.get("data").and_then(|d| d.as_array()) {
                                for item in data_arr {
                                    items.push(format_item(item, &page_artist_name));
                                }
                            }
                            nxt = view_data.get("next").and_then(|s| s.as_str()).and_then(|s| OFFSET_RE.captures(s)).and_then(|c| c[1].parse::<u64>().ok());
                        }
                        (items, nxt)
                    };

                    let (latest_release, latest_release_nxt) = extract_view("latest-release");
                    let (featured_albums, featured_albums_nxt) = extract_view("featured-albums");
                    let (live_albums, live_albums_nxt) = extract_view("live-albums");
                    let (compilation_albums, compilation_albums_nxt) = extract_view("compilation-albums");
                    let (appears_on_albums, appears_on_albums_nxt) = extract_view("appears-on-albums");

                    return Json(json!({
                        "artist": attr.get("name").unwrap_or(&json!("")),
                        "image": final_artwork,
                        "description": final_desc,
                        "albums": albums,
                        "albums_next_offset": alb_nxt,
                        "singles": singles,
                        "singles_next_offset": alb_nxt,
                        "playlists": playlists,
                        "playlists_next_offset": null,
                        "stations": stations,
                        "stations_next_offset": null,
                        "videos": videos,
                        "videos_next_offset": vid_nxt,
                        "latest_release": latest_release,
                        "latest_release_next_offset": latest_release_nxt,
                        "featured_albums": featured_albums,
                        "featured_albums_next_offset": featured_albums_nxt,
                        "live_albums": live_albums,
                        "live_albums_next_offset": live_albums_nxt,
                        "compilation_albums": compilation_albums,
                        "compilation_albums_next_offset": compilation_albums_nxt,
                        "appears_on_albums": appears_on_albums,
                        "appears_on_albums_next_offset": appears_on_albums_nxt,
                        "related_artists": related,
                        "related_artists_next_offset": null
                    }))
                    .into_response();
                }
            }
        }
    }

    (
        axum::http::StatusCode::NOT_FOUND,
        Json(json!({"msg": "Artist or Label not found"})),
    )
        .into_response()
}

pub async fn mv_info(
    State(state): State<Arc<AppState>>,
    Query(params): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let adam_id = params
        .get("adamId")
        .cloned()
        .unwrap_or_default();

    let v_url = params
        .get("vurl")
        .cloned()
        .unwrap_or_default();

    let a_url = params
        .get("aurl")
        .cloned()
        .unwrap_or_default();

    if adam_id.is_empty() || v_url.is_empty() {
        return Json(json!({
            "msg": "缺少 MV 参数 (adamId / vurl)"
        }))
        .into_response();
    }

    if let Ok(v_info) =
        crate::apple::parse_mv_stream_for_browser(
            &state,
            &adam_id,
            &v_url,
        )
        .await
    {
        let mut a_info = json!(null);
        let mut raw_audio = String::new();

        if !a_url.is_empty() {
            if let Ok(mut a_res) =
                crate::apple::parse_mv_stream_for_browser(
                    &state,
                    &adam_id,
                    &a_url,
                )
                .await
            {
                if a_res
                    .get("isFairPlay")
                    .and_then(|b| b.as_bool())
                    .unwrap_or(false)
                {
                    raw_audio = a_url.clone();
                } else if a_res
                    .get("keyHex")
                    .and_then(|s| s.as_str())
                    .unwrap_or("")
                    .is_empty()
                {
                    if let Some(vk) = v_info.get("keyHex") {
                        if let Some(obj) = a_res.as_object_mut() {
                            obj.insert(
                                "keyHex".to_string(),
                                vk.clone(),
                            );
                        }
                    }
                }

                a_info = a_res;
            }
        }

        let mut out = json!({
            "adamId": adam_id,
            "video": v_info,
            "audio": a_info
        });

        if !raw_audio.is_empty() {
            if let Some(obj) = out.as_object_mut() {
                obj.insert(
                    "rawAudioUrl".to_string(),
                    json!(raw_audio),
                );
            }
        }

        return Json(out).into_response();
    }

    (
        axum::http::StatusCode::INTERNAL_SERVER_ERROR,
        Json(json!({"msg": "Error parsing MV info"})),
    )
        .into_response()
}

pub async fn key(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let compat_key = extract_compat_key(&headers);
    let adam_id = params
        .get("adamId")
        .cloned()
        .unwrap_or_default();

    let skd_uri = params
        .get("uri")
        .cloned()
        .unwrap_or_default();

    let qs = format!(
        "adamId={}&uri={}",
        urlencoding::encode(&adam_id),
        urlencoding::encode(&skd_uri)
    );

    let (mut code, mut body) =
        crate::wrapper::fetch_key(
            &state,
            &qs,
            &adam_id,
            &skd_uri,
            compat_key.as_deref(),
        )
        .await;

    if code != 200 && !skd_uri.is_empty() {
        static PID_RE: Lazy<regex::Regex> = Lazy::new(|| regex::Regex::new(r"/[pP](\d+)/").unwrap());
        if let Some(caps) = PID_RE.captures(&skd_uri) {
            let alt_id = &caps[1];

            if alt_id != adam_id && alt_id != "000000000" {
                let alt_qs = format!(
                    "adamId={}&uri={}",
                    alt_id,
                    urlencoding::encode(&skd_uri)
                );

                let (c, b) =
                    crate::wrapper::fetch_key(
                        &state,
                        &alt_qs,
                        alt_id,
                        &skd_uri,
                        compat_key.as_deref(),
                    )
                    .await;

                code = c;
                body = b;
            }
        }
    }

    if code == 200 {
        if let Ok(v) =
            serde_json::from_str::<Value>(&body)
        {
            return (
                axum::http::StatusCode::OK,
                Json(
                    if v.get("data").is_some() {
                        v["data"].clone()
                    } else {
                        v
                    },
                ),
            )
                .into_response();
        }
    }

    let status =
        axum::http::StatusCode::from_u16(code)
            .unwrap_or(
                axum::http::StatusCode::BAD_GATEWAY,
            );

    (
        status,
        Json(json!({
            "msg": format!("Gateway returned {}", code),
            "details": body
        })),
    )
        .into_response()
}

pub async fn get_history() -> impl IntoResponse {
    Json(json!([]))
}

pub async fn mv_license(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::extract::Json<Value>,
) -> impl IntoResponse {
    let post_data = body.0;

    if let Some(compat_key) = extract_compat_key(&headers) {
        let adam_id = post_data
            .get("adamId")
            .and_then(|a| a.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| {
                post_data
                    .get("adamId")
                    .map(|a| a.to_string())
                    .unwrap_or_default()
            });
        let challenge = post_data.get("challenge").and_then(|v| v.as_str()).unwrap_or("");
        let uri = post_data.get("uri").and_then(|v| v.as_str()).unwrap_or("");
        let drm_type = post_data.get("drm-type").and_then(|v| v.as_str()).unwrap_or("wv");

        return match crate::wrapper::fetch_compat_license(&state, &compat_key, &adam_id, challenge, uri, drm_type).await {
            Ok(lic) => Json(json!({
                "code": 0,
                "data": {
                    "license": lic
                }
            }))
            .into_response(),
            Err(e) => (
                axum::http::StatusCode::BAD_GATEWAY,
                Json(json!({
                    "code": -1,
                    "msg": e
                })),
            )
                .into_response(),
        };
    }

    let sf = post_data.get("sf").and_then(|s| s.as_str()).unwrap_or("cn");

    if let Ok(token) =
        crate::apple::get_bearer_token(&state, false).await
    {
        let mu = crate::apple::get_mut(&state, sf).await;

        let license_url =
            "https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/acquireWebPlaybackLicense";

        let key_system = post_data.get("drm-type").and_then(|d| d.as_str()).map(|s| if s == "pr" { "com.microsoft.playready" } else { "com.widevine.alpha" }).unwrap_or("com.widevine.alpha");
        let req_json = json!({
            "challenge": post_data.get("challenge"),
            "key-system": key_system,
            "uri": post_data.get("uri"),
            "adamId": post_data
                .get("adamId")
                .and_then(|a| a.as_str())
                .map(|s| s.to_string())
                .unwrap_or_else(|| {
                    post_data
                        .get("adamId")
                        .map(|a| a.to_string())
                        .unwrap_or_default()
                }),
            "isLibrary": false,
            "user-initiated": true
        });

        if let Ok(resp) = state
            .safe_apple_request(license_url, |u, host| {
                let mut req = state
                    .api_client
                    .post(&u)
                    .header("Authorization", format!("Bearer {}", token))
                    .header("x-apple-music-user-token", &mu)
                    .header("Media-User-Token", &mu)
                    .json(&req_json);
                if !host.is_empty() {
                    req = req.header("X-Target-Host", host);
                }
                req
            })
            .await
        {
            if let Ok(resp_data) =
                resp.json::<Value>().await
            {
                if let Some(lic) =
                    resp_data.get("license")
                {
                    return Json(json!({
                        "code": 0,
                        "data": {
                            "license": lic
                        }
                    }))
                    .into_response();
                } else {
                    return (
                        axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                        Json(json!({
                            "code": -1,
                            "msg": "Failed to get license",
                            "raw": resp_data
                        })),
                    )
                        .into_response();
                }
            }
        }
    }

    (
        axum::http::StatusCode::INTERNAL_SERVER_ERROR,
        Json(json!({
            "code": -1,
            "msg": "License request failed"
        })),
    )
        .into_response()
}

pub async fn similar_albums(
    State(state): State<Arc<AppState>>,
    Path((sf, id)): Path<(String, String)>,
    Query(params): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let offset = params.get("offset").and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
    let custom_lang = params.get("lang").map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    if let Ok(token) = crate::apple::get_bearer_token(&state, false).await {
        let (sf_lang, sf_accept_lang) = crate::apple::resolve_lang_pair(&sf, custom_lang.as_deref());
        let url = format!("https://amp-api.music.apple.com/v1/catalog/{}/albums/{}/view/you-might-also-like?l={}&format%5Bresources%5D=map&limit=24&offset={}&platform=web", sf, id, urlencoding::encode(&sf_lang), offset);
        if let Ok(resp) = state.safe_apple_request(&url, |u, host| {
            let mut req = state.api_client.get(&u).header("Authorization", format!("Bearer {}", token)).header("Origin", "https://music.apple.com").header("Accept-Language", &sf_accept_lang);
            if !host.is_empty() { req = req.header("X-Target-Host", host); }
            req
        }).await {
            if let Ok(data) = resp.json::<Value>().await {
                let mut results = Vec::new();
                if let Some(data_arr) = data.get("data").and_then(|d| d.as_array()) {
                    let albums_res = data.get("resources").and_then(|r| r.get("albums")).and_then(|a| a.as_object());
                    for item in data_arr {
                        if let Some(item_id) = item.get("id").and_then(|i| i.as_str()) {
                            if let Some(albums) = albums_res {
                                if let Some(album_item) = albums.get(item_id) {
                                    let attr = album_item.get("attributes").cloned().unwrap_or(json!({}));
                                    let artwork = attr.get("artwork").and_then(|a| a.get("url")).and_then(|u| u.as_str()).map(|s| s.replace("{w}", "300").replace("%7Bw%7D", "300").replace("{h}", "300").replace("%7Bh%7D", "300").replace("{f}", "jpg").replace("%7Bf%7D", "jpg").replace("{c}", "").replace("%7Bc%7D", "")).unwrap_or_default();
                                    let artist_str = attr.get("artistName").and_then(|v| v.as_str()).unwrap_or("");
                                    results.push(json!({
                                        "id": item_id,
                                        "name": attr.get("name").unwrap_or(&json!("")),
                                        "artist": artist_str,
                                        "artists": crate::apple::build_artists_list(artist_str, &[], &format!("apple_{}", sf), None),
                                        "coverUrl": artwork,
                                        "type": "album",
                                        "source": format!("apple_{}", sf),
                                        "rawUrl": attr.get("url").unwrap_or(&json!("")),
                                        "trackCount": attr.get("trackCount").unwrap_or(&json!(0)),
                                        "releaseDate": attr.get("releaseDate").unwrap_or(&json!("")),
                                        "contentRating": attr.get("contentRating").unwrap_or(&json!(""))
                                    }));
                                }
                            }
                        }
                    }
                }
                let next = data.get("next").and_then(|n| n.as_str()).and_then(|s| OFFSET_RE.captures(s)).and_then(|c| c[1].parse::<u64>().ok());
                return Json(json!({"items": results, "next_offset": next})).into_response();
            }
        }
    }
    (axum::http::StatusCode::INTERNAL_SERVER_ERROR, Json(json!({"msg": "Error"}))).into_response()
}

pub async fn parse_mv(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(params): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let compat_key = extract_compat_key(&headers);
    if compat_key.is_some() && (id.starts_with("ra.") || id.starts_with("st.")) {
        return (
            axum::http::StatusCode::BAD_REQUEST,
            Json(json!({"code": -1, "msg": "兼容模式不支持单集电台"})),
        )
            .into_response();
    }
    let sf = params.get("sf").cloned().unwrap_or_else(|| "cn".to_string());
    let client_mut = params.get("mut").cloned();
    let mut final_url = String::new();
    let mut key_server_url = String::new();

    if id.starts_with("ra.") || id.starts_with("pl.") || id.starts_with("st.") {
        if let Ok(token) = crate::apple::get_bearer_token(&state, false).await {
            let mu = if let Some(ref m) = client_mut { m.clone() } else { crate::apple::get_mut(&state, &sf).await };
            let assets_url = format!("https://amp-api.music.apple.com/v1/play/assets?id={}&kind=radioStation&format=stream&keyFormat=web", id);
            if let Ok(resp) = state.safe_apple_request(&assets_url, |u, host| {
                let mut req = state.api_client.get(&u)
                    .header("Authorization", format!("Bearer {}", token))
                    .header("Origin", "https://music.apple.com");
                if !mu.is_empty() { req = req.header("Media-User-Token", &mu); }
                if !host.is_empty() { req = req.header("X-Target-Host", host); }
                req
            }).await {
                if let Ok(json) = resp.json::<Value>().await {
                    if let Some(assets) = json.get("results").and_then(|r| r.get("assets")).and_then(|a| a.as_array()) {
                        if !assets.is_empty() {
                            if let Some(u) = assets[0].get("url").and_then(|u| u.as_str()) {
                                final_url = u.to_string();
                            }
                            if let Some(k) = assets[0].get("keyServerUrl").and_then(|k| k.as_str()) {
                                key_server_url = k.to_string();
                            }
                        }
                    }
                }
            }
        }
    }

    if final_url.is_empty() {
        if let Some(ref ck) = compat_key {
            if let Ok(mv_master_url) = crate::wrapper::fetch_compat_webplayback(&state, ck, &id).await {
                if !mv_master_url.is_empty() {
                    final_url = mv_master_url;
                }
            }
        }
    }

    if final_url.is_empty() && (compat_key.is_none() || client_mut.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false)) {
        if let Ok(mv_master_url) = crate::apple::get_webplayback_mv_url(&state, &id, &sf, client_mut.clone()).await {
            if !mv_master_url.is_empty() {
                final_url = mv_master_url;
            }
        }
    }

    if final_url.is_empty() {
        if let Ok(token) = crate::apple::get_bearer_token(&state, false).await {
            let mu = if let Some(ref m) = client_mut { m.clone() } else if compat_key.is_some() { String::new() } else { crate::apple::get_mut(&state, &sf).await };
            let url = format!("https://amp-api.music.apple.com/v1/catalog/{}/music-videos/{}?extend=extendedAssetUrls", sf, id);
            if let Ok(resp) = state.safe_apple_request(&url, |u, host| {
                let mut req = state.api_client.get(&u)
                    .header("Authorization", format!("Bearer {}", token))
                    .header("Origin", "https://music.apple.com");
                if !mu.is_empty() { req = req.header("Media-User-Token", &mu); }
                if !host.is_empty() { req = req.header("X-Target-Host", host); }
                req
            }).await {
                if let Ok(json) = resp.json::<Value>().await {
                    if let Some(attrs) = json.get("data").and_then(|d| d.as_array()).and_then(|a| a.get(0)).and_then(|i| i.get("attributes")) {
                        if let Some(hls) = attrs.get("extendedAssetUrls").and_then(|e| e.get("enhancedHls")).and_then(|h| h.as_str()) {
                            final_url = hls.to_string();
                        }
                        if final_url.is_empty() {
                            if let Some(previews) = attrs.get("previews").and_then(|p| p.as_array()) {
                                if !previews.is_empty() {
                                    final_url = previews[0].get("hlsUrl").and_then(|u| u.as_str()).unwrap_or("").to_string();
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if !final_url.is_empty() {
        if let Ok(resp) = state
            .safe_apple_request(&final_url, |u, host| {
                let mut req = state
                    .api_client
                    .get(&u)
                    .header(
                        "User-Agent",
                        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15",
                    );
                if !host.is_empty() {
                    req = req.header("X-Target-Host", host);
                }
                req
            })
            .await
        {
            if let Ok(master_body) = resp.text().await {
                return Json(json!({
                    "code": 0,
                    "data": {
                        "masterUrl": final_url,
                        "masterBody": master_body,
                        "keyServerUrl": key_server_url
                    }
                }))
                .into_response();
            }
        }
    }

    (
        axum::http::StatusCode::NOT_FOUND,
        Json(json!({
            "code": -1,
            "msg": "No MV URL"
        })),
    )
        .into_response()
}

#[derive(rust_embed::RustEmbed)]
#[folder = "."]
#[include = "index.html"]
#[include = "assets/**"]
#[include = "模块/**"]
#[exclude = "target/**"]
#[exclude = "rust写元数据/**"]
struct Asset;

pub fn get_embedded_text(path: &str) -> Option<String> {
    Asset::get(path)
        .and_then(|f| String::from_utf8(f.data.into_owned()).ok())
        .or_else(|| std::fs::read_to_string(path).ok())
}

pub async fn serve_static(
    axum::extract::Path(path): axum::extract::Path<String>,
) -> impl axum::response::IntoResponse {
    let rel = path.trim_start_matches('/');

    let target_path = if rel.starts_with("assets/") || rel == "index.html" {
        rel.to_string()
    } else {
        format!("assets/{}", rel)
    };

    let mut candidates = vec![
        target_path.clone(),
        rel.to_string(),
    ];

    if let Some(file_name) = std::path::Path::new(rel)
        .file_name()
        .and_then(|n| n.to_str())
    {
        candidates.push(format!("assets/{}", file_name));
    }

    for path in candidates {
        if let Some(content) = Asset::get(&path) {
            let data = content.data.into_owned();
            let ext = std::path::Path::new(&path)
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_lowercase();

            let ctype = match ext.as_str() {
                "html" => "text/html; charset=utf-8",
                "js" | "mjs" => "application/javascript; charset=utf-8",
                "css" => "text/css; charset=utf-8",
                "wasm" => "application/wasm",
                "json" => "application/json; charset=utf-8",
                "ico" => "image/x-icon",
                "png" => "image/png",
                "jpg" | "jpeg" => "image/jpeg",
                "svg" => "image/svg+xml",
                "webp" => "image/webp",
                "mp4" => "video/mp4",
                "m4v" => "video/x-m4v",
                _ => "application/octet-stream",
            };

            let cache_control = if ext == "wasm"
                || ext == "mjs"
                || rel.contains("mv")
            {
                "public, max-age=604800"
            } else {
                "no-store, no-cache, must-revalidate, max-age=0"
            };

            return axum::response::Response::builder()
                .status(axum::http::StatusCode::OK)
                .header(
                    axum::http::header::CONTENT_TYPE,
                    ctype,
                )
                .header(
                    axum::http::header::CACHE_CONTROL,
                    cache_control,
                )
                .body(axum::body::Body::from(data))
                .unwrap()
                .into_response();
        }
    }

    axum::response::Response::builder()
        .status(axum::http::StatusCode::NOT_FOUND)
        .body(axum::body::Body::from("Not Found"))
        .unwrap()
        .into_response()
}

pub async fn serve_index() -> impl axum::response::IntoResponse {
    serve_static(
        axum::extract::Path(
            "index.html".to_string(),
        ),
    )
    .await
}

pub async fn collection(
    State(state): State<Arc<AppState>>,
    Query(params): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let mut_token = params.get("mut").cloned().unwrap_or_default();
    let limit = params.get("limit").and_then(|v| v.parse::<u32>().ok()).unwrap_or(100);
    let offset = params.get("offset").and_then(|v| v.parse::<u32>().ok()).unwrap_or(0);
    let custom_lang = params.get("lang").map(|v| v.trim().to_string()).filter(|v| !v.is_empty());

    if mut_token.is_empty() {
        return (
            axum::http::StatusCode::BAD_REQUEST,
            Json(json!({"msg": "Missing Media-User-Token"})),
        )
            .into_response();
    }

    if let Ok(token) = crate::apple::get_bearer_token(&state, false).await {
        let (lang_param, accept_lang) = crate::apple::resolve_lang_target(custom_lang.as_deref())
            .map(|(_, l, a)| (l, a))
            .unwrap_or_else(|| crate::apple::storefront_lang_pair("cn"));
        let url = format!(
            "https://amp-api.music.apple.com/v1/me/library/albums?art%5Burl%5D=f&fields%5Balbums%5D=artistName,artistUrl,artwork,contentRating,editorialArtwork,name,playParams,releaseDate,url&fields%5Bartists%5D=name,url&format%5Bresources%5D=map&includeOnly=catalog,artists&include%5Balbums%5D=artists&include%5Blibrary-albums%5D=artists&l={}&limit={}&meta=sorts&offset={}&platform=web",
            urlencoding::encode(&lang_param), limit, offset
        );

        if let Ok(resp) = state
            .safe_apple_request(&url, |u, host| {
                let mut req = state
                    .api_client
                    .get(&u)
                    .header("Authorization", format!("Bearer {}", token))
                    .header("Media-User-Token", &mut_token)
                    .header("Origin", "https://music.apple.com")
                    .header("Accept-Language", &accept_lang);
                if !host.is_empty() { req = req.header("X-Target-Host", host); }
                req
            })
            .await
        {
            if let Ok(data) = resp.json::<Value>().await {
                let mut results = Vec::new();
                if let Some(albums) = data
                    .get("resources")
                    .and_then(|r| r.get("albums"))
                    .and_then(|a| a.as_object())
                {
                    for (_, item) in albums {
                        let attr = item.get("attributes").cloned().unwrap_or(json!({}));
                        let artwork_url = attr
                            .get("artwork")
                            .and_then(|a| a.get("url"))
                            .and_then(|u| u.as_str())
                            .unwrap_or("")
                            .to_string();

                        results.push(json!({
                            "id": item.get("id").unwrap_or(&json!("")),
                            "name": attr.get("name").unwrap_or(&json!("")),
                            "artistName": attr.get("artistName").unwrap_or(&json!("")),
                            "releaseDate": attr.get("releaseDate").unwrap_or(&json!("")),
                            "url": attr.get("url").unwrap_or(&json!("")),
                            "artistUrl": attr.get("artistUrl").unwrap_or(&json!("")),
                            "artwork": artwork_url,
                            "contentRating": attr.get("contentRating").unwrap_or(&json!(null))
                        }));
                    }
                }
                return Json(results).into_response();
            }
        }
    }

    (
        axum::http::StatusCode::INTERNAL_SERVER_ERROR,
        Json(json!({"msg": "Error fetching collection"})),
    )
        .into_response()
}

pub async fn qobuz_pdf(
        State(state): State<Arc<AppState>>,
        Query(params): Query<HashMap<String, String>>,
    ) -> impl IntoResponse {
        let q = params.get("q").cloned().unwrap_or_default();
        let target_year = params.get("y").cloned().unwrap_or_default();
        let target_tracks = params.get("t").and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
        let am_id = params.get("id").cloned().unwrap_or_default();
    let mut token = String::new();
    let mut proxy = true;
    if let Ok(c) = std::fs::read_to_string("config.yaml") {
        if let Some(caps) = regex::Regex::new(r#"(?m)^\s*token:\s*["']?(.*?)["']?\s*$"#).unwrap().captures(&c) {
            token = caps[1].trim().to_string();
        }
        if let Some(caps) = regex::Regex::new(r#"(?m)^\s*proxy_images_pdfs:\s*(true|false)"#).unwrap().captures(&c) {
            proxy = &caps[1] == "true";
        }
    }
    if q == "all" {
        let mut cache_json = json!({});
        if let Ok(cache_str) = std::fs::read_to_string("Qobuz_PDF.json") {
            if let Ok(parsed) = serde_json::from_str::<Value>(&cache_str) {
                cache_json = parsed;
            }
        }
        return Json(json!({"cache": cache_json, "proxy": proxy})).into_response();
    }
    if q.is_empty() {
        return Json(json!({"hasPdf": false})).into_response();
    }

    if !am_id.is_empty() {
        if let Ok(cache_str) = std::fs::read_to_string("Qobuz_PDF.json") {
            if let Ok(cache_json) = serde_json::from_str::<Value>(&cache_str) {
                if let Some(pdf_url) = cache_json.get(&am_id).and_then(|v| v.as_str()) {
                    return Json(json!({"hasPdf": true, "pdfUrl": pdf_url, "proxy": proxy})).into_response();
                }
            }
        }
    }
        
    if token.is_empty() {
        return Json(json!({"hasPdf": false})).into_response();
    }
        
    let search_url = format!("https://www.qobuz.com/api.json/0.2/catalog/search?query={}&limit=10&offset=0", urlencoding::encode(&q));
        
    let qobuz_client = state.api_client.clone();
    
    match qobuz_client.get(&search_url)
        .header("X-User-Auth-Token", &token)
        .header("X-App-Id", "798273057")
        .header("Accept", "*/*")
        .header("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.3 Safari/605.1.15")
        .send().await 
    {
        Ok(resp) => {
            if let Ok(data) = resp.json::<Value>().await {
                if let Some(albums) = data.get("albums").and_then(|a| a.get("items")).and_then(|i| i.as_array()) {
                    if !albums.is_empty() {
                        let mut handles = Vec::new();
                        for (index, album) in albums.iter().take(10).enumerate() {
                            let album_id = match album.get("id") {
                                Some(Value::String(s)) => s.to_string(),
                                Some(Value::Number(n)) => n.to_string(),
                                _ => continue,
                            };
                            
                            if !album_id.is_empty() {
                                let client = qobuz_client.clone();
                                let tok = token.clone();
                                handles.push(tokio::spawn(async move {
                                    let info_url = format!("https://www.qobuz.com/api.json/0.2/album/get?album_id={}", album_id);
                                    if let Ok(info_resp) = client.get(&info_url)
                                        .header("X-User-Auth-Token", &tok)
                                        .header("X-App-Id", "798273057")
                                        .header("Accept", "*/*")
                                        .header("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.3 Safari/605.1.15")
                                        .send().await 
                                    {
                                        if let Ok(info) = info_resp.json::<Value>().await {
                                            return Some((index, album_id, info));
                                        }
                                    }
                                    None
                                }));
                            }
                        }

                        let mut found_pdf_url = String::new();
                        for handle in handles {
                            if let Ok(Some((_index, _album_id, info))) = handle.await {
                                let q_tracks = info.get("tracks_count").and_then(|v| v.as_u64()).unwrap_or(0);
                                let q_date = info.get("release_date_original").or_else(|| info.get("release_date_stream")).and_then(|s| s.as_str()).unwrap_or("");
                                let q_year = if q_date.len() >= 4 { &q_date[0..4] } else { "" };
                                
                                let year_match = target_year.is_empty() || q_year == target_year;
                                let track_match = target_tracks == 0 || q_tracks == target_tracks;
                                
                                if year_match && track_match {
                                    let mut check_items = Vec::new();
                                    if let Some(ext) = info.get("extras").and_then(|e| e.as_array()) {
                                        check_items.extend(ext.iter());
                                    }
                                    if let Some(goo) = info.get("goodies").and_then(|e| e.as_array()) {
                                        check_items.extend(goo.iter());
                                    }
                                    
                                    for item in check_items {
                                        let u = item.get("url").and_then(|s| s.as_str()).unwrap_or("");
                                        let t = item.get("type").and_then(|s| s.as_str()).unwrap_or("");
                                        if u.ends_with(".pdf") || t == "pdf" {
                                            found_pdf_url = u.to_string();
                                            break;
                                        }
                                    }
                                }
                                
                                if !found_pdf_url.is_empty() {
                                    break;
                                }
                            }
                        }
                        
                        if !found_pdf_url.is_empty() {
                            if !am_id.is_empty() {
                                let mut cache_json = json!({});
                                if let Ok(cache_str) = std::fs::read_to_string("Qobuz_PDF.json") {
                                    if let Ok(parsed) = serde_json::from_str::<Value>(&cache_str) {
                                        cache_json = parsed;
                                    }
                                }
                                if let Some(obj) = cache_json.as_object_mut() {
                                    obj.insert(am_id, json!(found_pdf_url));
                                }
                                let _ = std::fs::write("Qobuz_PDF.json", serde_json::to_string_pretty(&cache_json).unwrap_or_default());
                            }
                            return Json(json!({"hasPdf": true, "pdfUrl": found_pdf_url, "proxy": proxy})).into_response();
                        }
                    }
                }
            }
        },
        Err(_) => {
        }
    }
    Json(json!({"hasPdf": false})).into_response()
}

pub async fn recommendations(
    State(state): State<Arc<AppState>>,
    Query(params): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let mut_token = params.get("mut").cloned().unwrap_or_default();
    let custom_lang = params.get("lang").map(|v| v.trim().to_string()).filter(|v| !v.is_empty());

    if mut_token.is_empty() {
        return (
            axum::http::StatusCode::BAD_REQUEST,
            Json(json!({"msg": "Missing Media-User-Token"})),
        )
            .into_response();
    }

    if let Ok(token) = crate::apple::get_bearer_token(&state, false).await {
        let (lang_param, accept_lang) = crate::apple::resolve_lang_target(custom_lang.as_deref())
            .map(|(_, l, a)| (l, a))
            .unwrap_or_else(|| crate::apple::storefront_lang_pair("cn"));
        let url = format!(
            "https://amp-api.music.apple.com/v1/me/recommendations?art%5Burl%5D=f&displayFilter%5Bkind%5D=MusicCircleCoverShelf%2CMusicConcertsEmptyShelf%2CMusicCoverGrid%2CMusicCoverShelf%2CMusicNotesHeroShelf%2CMusicSocialCardShelf%2CMusicSuperHeroShelf&extend=editorialArtwork%2CeditorialVideo%2CplainEditorialCard%2CplainEditorialNotes&extend%5Bplaylists%5D=artistNames&extend%5Bstations%5D=airTime%2CsupportsAirTimeUpdates&fields%5Bartists%5D=name%2Cartwork%2Curl&format%5Bresources%5D=map&include%5Balbums%5D=artists&include%5Blibrary-playlists%5D=catalog&include%5Bpersonal-recommendation%5D=primary-content&include%5Bstations%5D=radio-show&l={}&meta%5Bstations%5D=inflectionPoints&name=listen-now&omit%5Bresource%5D=autos&platform=web&timezone=%2B08%3A00&types=activities%2Calbums%2Capple-curators%2Cartists%2Cconcerts%2Ccurators%2Ceditorial-items%2Clibrary-albums%2Clibrary-playlists%2Cmusic-movies%2Cmusic-videos%2Cplaylists%2Csocial-profiles%2Csocial-upsells%2Csongs%2Cstations%2Ctv-episodes%2Ctv-shows%2Cuploaded-audios%2Cuploaded-videos&with=friendsMix%2Clibrary%2Csocial",
            urlencoding::encode(&lang_param)
        );

        if let Ok(resp) = state
            .safe_apple_request(&url, |u, host| {
                let mut req = state
                    .api_client
                    .get(&u)
                    .header("Authorization", format!("Bearer {}", token))
                    .header("Media-User-Token", &mut_token)
                    .header("Origin", "https://music.apple.com")
                    .header("Accept-Language", &accept_lang);
                if !host.is_empty() { req = req.header("X-Target-Host", host); }
                req
            })
            .await
        {
            if let Ok(data) = resp.json::<Value>().await {
                return Json(data).into_response();
            }
        }
    }

    (
        axum::http::StatusCode::INTERNAL_SERVER_ERROR,
        Json(json!({"msg": "Error fetching recommendations"})),
    )
        .into_response()
}