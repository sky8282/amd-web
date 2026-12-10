use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RinhaKeyResult {
    pub mode: String,
    pub key: String,
    pub iv: String,
    pub skd_uri: String,
    #[serde(default)]
    pub selector: i32,
    #[serde(default)]
    pub is_prefetch: bool,
}

#[derive(Deserialize)]
struct WorkerResp {
    id: Option<u64>,
    ok: bool,
    mode: Option<String>,
    key: Option<String>,
    iv: Option<String>,
    skd_uri: Option<String>,
    selector: Option<i32>,
    is_prefetch: Option<bool>,
    error: Option<String>,
}

struct WorkerProc {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

const WORKER_POOL_SIZE: usize = 3;
static WORKER_POOL: Lazy<Vec<Mutex<Option<WorkerProc>>>> =
    Lazy::new(|| (0..WORKER_POOL_SIZE).map(|_| Mutex::new(None)).collect());
static POOL_RR: AtomicUsize = AtomicUsize::new(0);
static REQ_ID: AtomicU64 = AtomicU64::new(1);

fn locate_worker_script() -> Result<PathBuf, String> {
    if let Ok(p) = std::env::var("RINHA_WORKER_SCRIPT") {
        let pb = PathBuf::from(p.trim());
        if pb.is_file() {
            return Ok(pb);
        }
    }
    for cand in ["rinha_worker.py", "rinha/rinha_worker.py"] {
        let pb = PathBuf::from(cand);
        if pb.is_file() {
            return Ok(pb);
        }
    }
    Err("找不到 rinha_worker.py（已检查 ./rinha_worker.py 和 ./rinha/rinha_worker.py）".to_string())
}

async fn spawn_worker() -> Result<WorkerProc, String> {
    let script = locate_worker_script()?;
    let python = std::env::var("RINHA_PYTHON").unwrap_or_else(|_| "python3".to_string());

    let mut cmd = Command::new(&python);
    cmd.arg(&script)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 {} 失败: {}", script.display(), e))?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "获取 rinha_worker stdin 失败".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "获取 rinha_worker stdout 失败".to_string())?;

    Ok(WorkerProc {
        child,
        stdin,
        stdout: BufReader::new(stdout),
    })
}

async fn roundtrip(proc: &mut WorkerProc, payload: &str) -> Result<String, String> {
    proc.stdin
        .write_all(payload.as_bytes())
        .await
        .map_err(|e| format!("写入 rinha_worker 失败: {}", e))?;
    proc.stdin
        .write_all(b"\n")
        .await
        .map_err(|e| format!("写入换行失败: {}", e))?;
    proc.stdin
        .flush()
        .await
        .map_err(|e| format!("flush rinha_worker 失败: {}", e))?;

    let mut line = String::new();
    let n = tokio::time::timeout(Duration::from_secs(10), proc.stdout.read_line(&mut line))
        .await
        .map_err(|_| "rinha_worker 响应超时".to_string())?
        .map_err(|e| format!("读取 rinha_worker 失败: {}", e))?;

    if n == 0 {
        return Err("rinha_worker 已退出 (EOF)".to_string());
    }
    Ok(line)
}

pub async fn derive_key(
    content_key: &str,
    device_id: &str,
    skd_uri: &str,
) -> Result<RinhaKeyResult, String> {
    let id = REQ_ID.fetch_add(1, Ordering::Relaxed);
    let req_json = serde_json::json!({
        "id": id,
        "content_key": content_key,
        "device_id": device_id,
        "skd_uri": skd_uri,
    })
    .to_string();

    let slot = POOL_RR.fetch_add(1, Ordering::Relaxed) % WORKER_POOL.len();
    let mut guard = WORKER_POOL[slot].lock().await;
    for attempt in 0..2 {
        if guard.is_none() {
            *guard = Some(spawn_worker().await?);
        }
        let proc = guard.as_mut().unwrap();
        match roundtrip(proc, &req_json).await {
            Ok(line) => {
                let resp: WorkerResp = serde_json::from_str(line.trim())
                    .map_err(|e| format!("解析 rinha_worker 返回失败: {} (raw={})", e, line.trim()))?;
                if resp.id != Some(id) {
                    *guard = None;
                    if attempt == 0 {
                        continue;
                    }
                    return Err("rinha_worker 响应 id 不匹配".to_string());
                }
                if !resp.ok {
                    return Err(resp.error.unwrap_or_else(|| "rinha 派生密钥失败".to_string()));
                }
                return Ok(RinhaKeyResult {
                    mode: resp.mode.unwrap_or_else(|| "cbcs".to_string()),
                    key: resp.key.unwrap_or_default(),
                    iv: resp.iv.unwrap_or_default(),
                    skd_uri: resp.skd_uri.unwrap_or_else(|| skd_uri.to_string()),
                    selector: resp.selector.unwrap_or(0),
                    is_prefetch: resp.is_prefetch.unwrap_or(false),
                });
            }
            Err(e) => {
                if let Some(mut dead) = guard.take() {
                    let _ = dead.child.kill().await;
                }
                if attempt == 0 {
                    continue;
                }
                return Err(e);
            }
        }
    }
    Err("rinha_worker 调用失败".to_string())
}