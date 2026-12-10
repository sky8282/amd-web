use std::sync::Arc;
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::header::CONTENT_TYPE;
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::Response;
use bytes::Bytes;
use reqwest::Client;
use serde_json::json;

use crate::state::AppState;
use crate::apple::get_bearer_token;

const WEB_ORIGIN: &str = "https://music.apple.com";
const USER_API_ORIGIN: &str = "https://amp-api.music.apple.com";
pub const USER_TOKEN_HEADER: &str = "x-media-user-token";
const MAX_LICENSE_BODY: usize = 256 * 1024;
const MAX_QUERY_LEN: usize = 4096;

pub struct Amp {
    user_client: Client,
}

impl Amp {
    pub fn new(_cache_bytes: usize) -> Self {
        let user_client = Client::builder()
            .connect_timeout(std::time::Duration::from_secs(5))
            .tcp_nodelay(true)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("Failed to build amp-api user HTTP client");
        Self { user_client }
    }
}

fn user_token(headers: &HeaderMap) -> Option<&str> {
    let token = headers.get(USER_TOKEN_HEADER)?.to_str().ok()?.trim();
    (!token.is_empty() && token.len() <= 4096 && token.bytes().all(|b| b.is_ascii_graphic())).then_some(token)
}

pub fn valid_station_id(id: &str) -> bool {
    id.len() > 3
        && id.len() <= 128
        && id.starts_with("ra.")
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

fn valid_catalog_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 512
        && !path.contains("..")
        && path.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.,:/".contains(&b))
}

fn api_url_at(origin: &str, path: &str, query: &str) -> String {
    let mut url = format!("{origin}{path}");
    if !query.is_empty() {
        url.push('?');
        url.push_str(query);
    }
    url
}

fn missing_user_token() -> Response<Body> {
    error(StatusCode::UNAUTHORIZED, "media-user-token required")
}

fn error(status: StatusCode, msg: &str) -> Response<Body> {
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json; charset=utf-8")
        .header("Cache-Control", "no-store")
        .body(Body::from(json!({ "code": 1, "msg": msg }).to_string()))
        .unwrap()
}

async fn forward_user(
    state: &AppState,
    method: reqwest::Method,
    url: String,
    user_token: &str,
    body: Option<Bytes>,
    license: Option<bool>,
) -> Response<Body> {
    let dev_token = match get_bearer_token(state, false).await {
        Ok(t) => t,
        Err(e) => return error(StatusCode::UNAUTHORIZED, &format!("developer token unavailable: {}", e)),
    };

    let mut request = state.amp.user_client
        .request(method.clone(), &url)
        .bearer_auth(&dev_token)
        .header(reqwest::header::ORIGIN, WEB_ORIGIN)
        .header(reqwest::header::REFERER, format!("{WEB_ORIGIN}/"))
        .header(reqwest::header::ACCEPT, "application/json")
        .header("Accept-Language", "zh-CN,zh-TW;q=0.9,zh;q=0.8")
        .header("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15")
        .timeout(std::time::Duration::from_secs(15));

    request = match license {
        Some(renewal) => {
            let request = request
                .header("x-apple-music-user-token", user_token)
                .header("media-user-token", user_token);
            if renewal { request.header("x-apple-renewal", "true") } else { request }
        }
        None => request.header("media-user-token", user_token),
    };

    if let Some(body_bytes) = body {
        request = request.header(CONTENT_TYPE, "application/json").body(body_bytes);
    }

    match request.send().await {
        Ok(response) => {
            let status = response.status();
            match response.bytes().await {
                Ok(resp_body) => {
                    Response::builder()
                        .status(status)
                        .header(CONTENT_TYPE, "application/json; charset=utf-8")
                        .header("Cache-Control", "no-store")
                        .body(Body::from(resp_body))
                        .unwrap()
                }
                Err(e) => {
                    error(StatusCode::BAD_GATEWAY, &format!("Failed to read Apple response: {}", e))
                }
            }
        }
        Err(e) => {
            error(StatusCode::BAD_GATEWAY, &format!("Apple request failed: {}", e))
        }
    }
}

pub async fn run_warmer(_amp: Arc<Amp>, _keepalive: std::time::Duration) {
}

pub async fn catalog_handler(State(state): State<Arc<AppState>>, Path(path): Path<String>, uri: Uri) -> Response<Body> {
    if !valid_catalog_path(&path) {
        return error(StatusCode::BAD_REQUEST, "Invalid catalog path");
    }
    let query = uri.query().unwrap_or_default();
    if query.len() > MAX_QUERY_LEN {
        return error(StatusCode::BAD_REQUEST, "Query too long");
    }
    let dev_token = match get_bearer_token(&state, false).await {
        Ok(t) => t,
        Err(_) => return error(StatusCode::UNAUTHORIZED, "Missing developer token"),
    };
    
    let url = api_url_at("https://amp-api-edge.music.apple.com", &format!("/v1/catalog/{path}"), query);
    match state.api_client.get(&url).bearer_auth(&dev_token).header(reqwest::header::ORIGIN, WEB_ORIGIN).send().await {
        Ok(resp) => {
            let status = resp.status();
            if let Ok(body) = resp.bytes().await {
                Response::builder().status(status).header(CONTENT_TYPE, "application/json; charset=utf-8").body(Body::from(body)).unwrap()
            } else {
                error(StatusCode::BAD_GATEWAY, "Failed to read response body")
            }
        },
        Err(_) => error(StatusCode::BAD_GATEWAY, "Failed to fetch from upstream")
    }
}

pub async fn editorial_handler(State(state): State<Arc<AppState>>, Path(path): Path<String>, uri: Uri) -> Response<Body> {
    if !valid_catalog_path(&path) {
        return error(StatusCode::BAD_REQUEST, "Invalid editorial path");
    }
    let query = uri.query().unwrap_or_default();
    if query.len() > MAX_QUERY_LEN {
        return error(StatusCode::BAD_REQUEST, "Query too long");
    }
    let dev_token = match get_bearer_token(&state, false).await {
        Ok(t) => t,
        Err(_) => return error(StatusCode::UNAUTHORIZED, "Missing developer token"),
    };
    
    let url = api_url_at("https://amp-api-edge.music.apple.com", &format!("/v1/editorial/{path}"), query);
    match state.api_client.get(&url).bearer_auth(&dev_token).header(reqwest::header::ORIGIN, WEB_ORIGIN).send().await {
        Ok(resp) => {
            let status = resp.status();
            if let Ok(body) = resp.bytes().await {
                Response::builder().status(status).header(CONTENT_TYPE, "application/json; charset=utf-8").body(Body::from(body)).unwrap()
            } else {
                error(StatusCode::BAD_GATEWAY, "Failed to read response body")
            }
        },
        Err(_) => error(StatusCode::BAD_GATEWAY, "Failed to fetch from upstream")
    }
}

pub async fn storefronts_handler(State(state): State<Arc<AppState>>, uri: Uri) -> Response<Body> {
    let query = uri.query().unwrap_or_default();
    if query.len() > MAX_QUERY_LEN {
        return error(StatusCode::BAD_REQUEST, "Query too long");
    }
    let dev_token = match get_bearer_token(&state, false).await {
        Ok(t) => t,
        Err(_) => return error(StatusCode::UNAUTHORIZED, "Missing developer token"),
    };
    
    let url = api_url_at("https://amp-api-edge.music.apple.com", "/v1/storefronts", query);
    match state.api_client.get(&url).bearer_auth(&dev_token).header(reqwest::header::ORIGIN, WEB_ORIGIN).send().await {
        Ok(resp) => {
            let status = resp.status();
            if let Ok(body) = resp.bytes().await {
                Response::builder().status(status).header(CONTENT_TYPE, "application/json; charset=utf-8").body(Body::from(body)).unwrap()
            } else {
                error(StatusCode::BAD_GATEWAY, "Failed to read response body")
            }
        },
        Err(_) => error(StatusCode::BAD_GATEWAY, "Failed to fetch from upstream")
    }
}

pub async fn station_assets_handler(State(state): State<Arc<AppState>>, headers: HeaderMap, uri: Uri) -> Response<Body> {
    let Some(token) = user_token(&headers) else { return missing_user_token() };
    let query = uri.query().unwrap_or_default();
    if query.is_empty() || query.len() > MAX_QUERY_LEN {
        return error(StatusCode::BAD_REQUEST, "Invalid play assets query");
    }
    let url = format!("{USER_API_ORIGIN}/v1/play/assets?{query}");
    forward_user(&state, reqwest::Method::GET, url, token, None, None).await
}

pub async fn station_next_tracks_handler(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Response<Body> {
    let Some(token) = user_token(&headers) else { return missing_user_token() };
    if !valid_station_id(&id) {
        return error(StatusCode::BAD_REQUEST, "Invalid station id");
    }
    let query = uri.query().unwrap_or_default();
    if query.len() > MAX_QUERY_LEN {
        return error(StatusCode::BAD_REQUEST, "Query too long");
    }
    let url = api_url_at(USER_API_ORIGIN, &format!("/v1/me/stations/next-tracks/{id}"), query);
    
    let final_body_opt = if body.is_empty() {
        None
    } else {
        Some(body)
    };
    
    forward_user(&state, reqwest::Method::POST, url, token, final_body_opt, None).await
}

pub async fn station_catalog_handler(
    State(state): State<Arc<AppState>>,
    Path(path): Path<String>,
    headers: HeaderMap,
    uri: Uri,
) -> Response<Body> {
    let Some(token) = user_token(&headers) else { return missing_user_token() };
    if !valid_catalog_path(&path) {
        return error(StatusCode::BAD_REQUEST, "Invalid catalog path");
    }
    let query = uri.query().unwrap_or_default();
    if query.len() > MAX_QUERY_LEN {
        return error(StatusCode::BAD_REQUEST, "Query too long");
    }
    let url = api_url_at(USER_API_ORIGIN, &format!("/v1/catalog/{path}"), query);
    forward_user(&state, reqwest::Method::GET, url, token, None, None).await
}

pub async fn station_recent_handler(State(state): State<Arc<AppState>>, headers: HeaderMap, uri: Uri) -> Response<Body> {
    let Some(token) = user_token(&headers) else { return missing_user_token() };
    let query = uri.query().unwrap_or_default();
    if query.len() > MAX_QUERY_LEN {
        return error(StatusCode::BAD_REQUEST, "Query too long");
    }
    let url = api_url_at(USER_API_ORIGIN, "/v1/me/recent/radio-stations", query);
    forward_user(&state, reqwest::Method::GET, url, token, None, None).await
}

pub async fn station_storefront_handler(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response<Body> {
    let Some(token) = user_token(&headers) else { return missing_user_token() };
    forward_user(&state, reqwest::Method::GET, format!("{USER_API_ORIGIN}/v1/me/storefront"), token, None, None).await
}

#[derive(serde::Deserialize)]
pub struct StationLicense {
    url: String,
    body: serde_json::Value,
    #[serde(default)]
    renewal: bool,
}

fn valid_license_url(raw: &str) -> bool {
    const PATHS: [&str; 7] = [
        "/WebObjects/MZPlay.woa/wa/acquireWebPlaybackLicense",
        "/WebObjects/MZPlay.woa/web/radio/versions/1/license",
        "/v1/radio/streaming-key-delivery",
        "/v1/hls/streaming-key-delivery",
        "/WebObjects/MZPlay.woa/wa/fpsRequest",
        "/WebObjects/MZPlayLocal.woa/wa/fpsRequest",
        "/WebObjects/MZPlay.woa/podcast/hls/license/streaming/start",
    ];
    reqwest::Url::parse(raw)
        .ok()
        .is_some_and(|url| url.scheme() == "https" && url.host_str().is_some_and(|h| h.ends_with("apple.com")) && PATHS.iter().any(|p| url.path().ends_with(p)))
}

pub async fn station_license_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response<Body> {
    let Some(token) = user_token(&headers) else { return missing_user_token() };
    if body.len() > MAX_LICENSE_BODY {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "License request too large");
    }
    let Ok(request) = serde_json::from_slice::<StationLicense>(&body) else {
        return error(StatusCode::BAD_REQUEST, "Invalid license request");
    };
    if !valid_license_url(&request.url) || !request.body.is_object() {
        return error(StatusCode::BAD_REQUEST, "Invalid license request");
    }
    let payload = Bytes::from(request.body.to_string());
    forward_user(&state, reqwest::Method::POST, request.url, token, Some(payload), Some(request.renewal)).await
}