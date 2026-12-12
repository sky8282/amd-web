mod crypto;
mod apple;
mod proxy;
mod rinha;
mod wrapper;
mod routes;
mod state;
mod station;

use axum::{routing::{get, post}, Router};
use tower_http::cors::CorsLayer;
use std::sync::Arc;
use state::AppState;

#[tokio::main]
async fn main() {
    let state = Arc::new(AppState::new().await);
    let mut reg_str = String::new();
    for entry in state.wrapper_ports.iter() {
        reg_str.push_str(&format!("{} = {}, ", entry.key(), entry.value()));
    }
    let reg_str = reg_str.trim_end_matches(", ");
    let bind_addr = state.web_listen.clone();
    println!("\x1b[1;32m网页服务 http://{}\n密钥服务 {}\x1b[0m", bind_addr, reg_str);
    
    if let Err(e) = apple::get_bearer_token(&state, false).await {
        println!("\x1b[1;31m[TOKEN] 启动预获取 Token 失败: {}\x1b[0m", e);
    }
    println!("{:=<65}", "");

    let cors = CorsLayer::permissive();

    let app = Router::new()
        .route("/v1/catalog/*path", get(station::catalog_handler))
        .route("/v1/editorial/*path", get(station::editorial_handler))
        .route("/v1/storefronts", get(station::storefronts_handler))
        .route("/v1/play/assets", get(station::station_assets_handler))
        .route("/v1/me/stations/next-tracks/:id", post(station::station_next_tracks_handler))
        .route("/v1/user/catalog/*path", get(station::station_catalog_handler))
        .route("/v1/me/recent/radio-stations", get(station::station_recent_handler))
        .route("/v1/me/storefront", get(station::station_storefront_handler))
        .route("/station/license", post(station::station_license_handler))
        .route("/api/search", get(routes::search))
        .route("/api/parse", get(routes::parse))
        .route("/api/regions", get(routes::regions))
        .route("/api/compat_status", get(routes::compat_status))
        .route("/api/mv_info", get(routes::mv_info))
        .route("/api/featured/:module", get(routes::featured))
        .route("/api/collection", get(routes::collection))
        .route("/api/recommendations", get(routes::recommendations))
        .route("/api/artist/*path", get(routes::artist))
        .route("/api/similar_albums/:sf/:id", get(routes::similar_albums))
        .route("/key", get(routes::key))
        .route("/get-history", get(routes::get_history))
        .route("/api/qobuz_pdf", get(routes::qobuz_pdf))
        .route("/api/proxy_qobuz_pdf", get(proxy::proxy_qobuz_pdf))
        .route("/proxy_seg", get(proxy::proxy_seg))
        .route("/proxy", get(proxy::proxy_m3u8))
        .route("/proxy/*path", get(proxy::proxy_m3u8))
        .route("/mv/license", post(routes::mv_license))
        .route("/parse/mv/:id", get(routes::parse_mv))
        .route("/*path", get(routes::serve_static))
        .route("/", get(routes::serve_index))
        .layer(cors)
        .with_state(state.clone());

    let listener = tokio::net::TcpListener::bind(&bind_addr).await.unwrap();
    
    let amp_clone = state.amp.clone();
    tokio::spawn(async move {
        station::run_warmer(amp_clone, std::time::Duration::from_secs(60)).await;
    });
    tokio::spawn(async {
        rinha::warmup().await;
    });

    axum::serve(listener, app).await.unwrap();
}