use std::collections::{HashMap, VecDeque};
use std::net::UdpSocket;
use std::path::{Path, PathBuf};
#[cfg(any(target_os = "macos", target_os = "windows"))]
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use base64::Engine;
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tokio::sync::{oneshot, Notify};

/// The Splice GraphQL endpoint. The hidden bridge webview is parked on this exact
/// URL so that its in-page `fetch("/graphql")` is same-origin.
const SPLICE_GRAPHQL_URL: &str = "https://surfaces-graphql.splice.com/graphql";

/// Label of the hidden webview that proxies requests through a real browser engine.
const BRIDGE_LABEL: &str = "splice-bridge";

/// Injected into the remote Splice page. It waits for the Tauri API to be present,
/// then relays `splice-request` events into a same-origin `fetch` and invokes
/// `splice_response` with the raw response text. Running the request from *inside*
/// the page's origin is what defeats Cloudflare: the request carries the page's
/// `__cf_bm` cookie and the real engine's TLS fingerprint, so it is never
/// challenged. (A native HTTP client — reqwest/curl/undici — always gets a 403
/// `cf-mitigated: challenge` regardless of headers.)
const BRIDGE_INIT_JS: &str = r#"
(function () {
  function apiReady() {
    return window.__TAURI__ && window.__TAURI__.event && window.__TAURI__.core;
  }
  function start() {
    var event = window.__TAURI__.event;
    var core = window.__TAURI__.core;
    event.listen("splice-request", async function (e) {
      var id = e.payload.id;
      var body = e.payload.body;
      var op = "SamplesSearch";
      try { op = JSON.parse(body).operationName || op; } catch (_) {}
      try {
        var r = await fetch("/graphql", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "apollo-require-preflight": "true",
            "x-apollo-operation-name": op,
          },
          body: body,
        });
        var text = await r.text();
        if (!r.ok) {
          text = JSON.stringify({ errors: [{ message: "HTTP " + r.status + ": " + text.slice(0, 200) }] });
        }
        core.invoke("splice_response", { id: id, text: text });
      } catch (err) {
        core.invoke("splice_response", {
          id: id,
          text: JSON.stringify({ errors: [{ message: String(err) }] }),
        });
      }
    });
    core.invoke("splice_bridge_ready");
  }
  if (apiReady()) {
    start();
  } else {
    var timer = setInterval(function () {
      if (apiReady()) { clearInterval(timer); start(); }
    }, 10);
  }
})();
"#;

/// Local UDP port used by the DAW bridge plugin. The plugin sends small JSON
/// packets here with host transport and tempo data.
const DAW_SYNC_PORT: u16 = 37651;
#[cfg(any(target_os = "macos", target_os = "windows"))]
const BRIDGE_VST3_RESOURCE: &str = "resources/plugins/Splicerr Bridge.vst3";
#[cfg(target_os = "windows")]
const BRIDGE_VST3_BUNDLE: &str = "Splicerr Bridge.vst3";
#[cfg(target_os = "macos")]
const BRIDGE_COMPONENT_RESOURCE: &str = "resources/plugins/Splicerr Bridge.component";
#[cfg(target_os = "macos")]
const SYSTEM_COMPONENTS_DIR: &str = "/Library/Audio/Plug-Ins/Components";
#[cfg(target_os = "macos")]
const SYSTEM_VST3_DIR: &str = "/Library/Audio/Plug-Ins/VST3";

/// Shared state correlating in-flight requests with the bridge webview's replies.
#[derive(Default)]
struct BridgeState {
    pending: Mutex<HashMap<u64, oneshot::Sender<String>>>,
    counter: AtomicU64,
    ready: AtomicBool,
    ready_notify: Notify,
}

struct DawAudioState {
    socket: UdpSocket,
    counter: AtomicU64,
}

const MAX_MEM_CACHE_BYTES: usize = 64 * 1024 * 1024;
const MAX_DISK_CACHE_BYTES: u64 = 200 * 1024 * 1024;
const TARGET_DISK_CACHE_BYTES: u64 = 160 * 1024 * 1024;
const MAX_CACHEABLE_ITEM_BYTES: usize = 8 * 1024 * 1024;
const MAX_MEDIA_RESPONSE_BYTES: usize = 32 * 1024 * 1024;

#[derive(Default)]
struct LruByteCache {
    entries: HashMap<String, Vec<u8>>,
    order: VecDeque<String>,
    total_bytes: usize,
}

impl LruByteCache {
    fn get(&mut self, key: &str) -> Option<Vec<u8>> {
        let data = self.entries.get(key)?.clone();
        if let Some(pos) = self.order.iter().position(|k| k == key) {
            self.order.remove(pos);
        }
        self.order.push_back(key.to_string());
        Some(data)
    }

    fn insert(&mut self, key: String, value: Vec<u8>) {
        if value.len() > MAX_CACHEABLE_ITEM_BYTES {
            return;
        }
        if let Some(old) = self.entries.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(old.len());
            if let Some(pos) = self.order.iter().position(|k| k == &key) {
                self.order.remove(pos);
            }
        }
        self.total_bytes += value.len();
        self.entries.insert(key.clone(), value);
        self.order.push_back(key);

        while self.total_bytes > MAX_MEM_CACHE_BYTES {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(removed) = self.entries.remove(&oldest) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.len());
            }
        }
    }
}

/// Shared persistent HTTP client with connection pooling, TCP keep-alive, and
/// a two-tier (64 MiB RAM + 200 MiB appCacheDir SSD) content-addressed cache
/// for Splice S3/CDN audio previews and waveforms.
struct FastHttpState {
    client: reqwest::Client,
    mem_cache: Mutex<LruByteCache>,
    disk_cache_dir: Mutex<Option<PathBuf>>,
    disk_write_counter: AtomicU64,
}

impl FastHttpState {
    fn new() -> Result<Self, String> {
        let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 5 {
                attempt.stop()
            } else if is_allowed_media_url(attempt.url()) {
                attempt.follow()
            } else {
                attempt.error("Redirect target host not allowed")
            }
        });

        let client = reqwest::Client::builder()
            .pool_max_idle_per_host(16)
            .pool_idle_timeout(Duration::from_secs(90))
            .tcp_keepalive(Duration::from_secs(30))
            .tcp_nodelay(true)
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(25))
            .redirect(redirect_policy)
            .build()
            .map_err(|e| format!("Failed to initialize fast HTTP client: {e}"))?;

        Ok(Self {
            client,
            mem_cache: Mutex::new(LruByteCache::default()),
            disk_cache_dir: Mutex::new(None),
            disk_write_counter: AtomicU64::new(0),
        })
    }

    fn set_disk_cache_dir(&self, dir: PathBuf) {
        if std::fs::create_dir_all(&dir).is_ok() {
            if let Ok(mut guard) = self.disk_cache_dir.lock() {
                *guard = Some(dir);
            }
        }
    }

    fn disk_cache_path(&self, key: &str) -> Option<PathBuf> {
        let guard = self.disk_cache_dir.lock().ok()?;
        guard.as_ref().map(|dir| dir.join(key))
    }
}

/// Deterministic 128-bit dual FNV-1a key of `host + path` (ignoring expiring
/// S3 presigned query signatures so cached previews survive restarts/rotations).
fn media_cache_key(url: &reqwest::Url) -> String {
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    let path = url.path();
    let mut h1: u64 = 0xcbf29ce484222325;
    let mut h2: u64 = 0x84222325cbf29ce4;
    for &b in host.as_bytes().iter().chain(b"/".iter()).chain(path.as_bytes()) {
        h1 ^= b as u64;
        h1 = h1.wrapping_mul(0x100000001b3);
        h2 = h2.wrapping_mul(0x100000001b3);
        h2 ^= b as u64;
    }
    format!("{h1:016x}{h2:016x}")
}

fn prune_disk_cache(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(PathBuf, u64, SystemTime)> = Vec::new();
    let mut total_size: u64 = 0;

    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) == Some("tmp") {
            let _ = std::fs::remove_file(&path);
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() {
                let len = meta.len();
                let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
                total_size = total_size.saturating_add(len);
                files.push((path, len, modified));
            }
        }
    }

    if total_size <= MAX_DISK_CACHE_BYTES {
        return;
    }

    // Remove oldest files first until below TARGET_DISK_CACHE_BYTES.
    files.sort_by_key(|(_, _, modified)| *modified);
    for (path, len, _) in files {
        if total_size <= TARGET_DISK_CACHE_BYTES {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total_size = total_size.saturating_sub(len);
        }
    }
}

/// Strict HTTPS allowlist restricting `fast_fetch_bytes` (and any HTTP redirects)
/// exclusively to Splice-owned media CDN hosts and S3 buckets.
fn is_allowed_media_url(url: &reqwest::Url) -> bool {
    if url.scheme() != "https" || url.port().is_some() {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.to_ascii_lowercase();
    if host == "splice.com" || host.ends_with(".splice.com") {
        return true;
    }
    if host == "splice-res.cloudinary.com" {
        return true;
    }
    if host == "spliceproduction.s3.amazonaws.com"
        || (host.starts_with("spliceproduction.s3.") && host.ends_with(".amazonaws.com"))
    {
        return true;
    }
    if (host == "s3.amazonaws.com"
        || (host.starts_with("s3-") && host.ends_with(".amazonaws.com"))
        || (host.starts_with("s3.") && host.ends_with(".amazonaws.com")))
        && url.path().starts_with("/spliceblob.splice.com/")
    {
        return true;
    }
    false
}

/// Feature: Instant media fetcher with two-tier caching (L1 64 MiB RAM LRU +
/// L2 200 MiB appCacheDir SSD LRU) and a shared L3 keep-alive HTTP connection
/// pool. Returns raw bytes in a single IPC call without writing to Samples Dir.
#[tauri::command]
async fn fast_fetch_bytes(
    app: tauri::AppHandle,
    url: String,
) -> Result<tauri::ipc::Response, String> {
    let parsed = reqwest::Url::parse(&url).map_err(|e| format!("Invalid URL: {e}"))?;
    if !is_allowed_media_url(&parsed) {
        return Err(format!("Host not allowed: {}", parsed.host_str().unwrap_or("")));
    }

    let key = media_cache_key(&parsed);
    let state = app.state::<FastHttpState>();

    // L1: In-memory LRU hit (~0.05ms)
    if let Ok(mut cache) = state.mem_cache.lock() {
        if let Some(hit) = cache.get(&key) {
            return Ok(tauri::ipc::Response::new(hit));
        }
    }

    // L2: Local SSD cache hit (~0.5-1.5ms, survives app restarts & URL rotation)
    if let Some(disk_path) = state.disk_cache_path(&key) {
        let read_path = disk_path.clone();
        if let Ok(Ok(bytes)) =
            tauri::async_runtime::spawn_blocking(move || std::fs::read(&read_path)).await
        {
            if !bytes.is_empty() && bytes.len() <= MAX_CACHEABLE_ITEM_BYTES {
                if let Ok(mut cache) = state.mem_cache.lock() {
                    cache.insert(key, bytes.clone());
                }
                return Ok(tauri::ipc::Response::new(bytes));
            }
        }
    }

    // L3: Warm keep-alive pooled HTTP fetch
    let client = state.client.clone();
    let response = client
        .get(parsed)
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;

    let status = response.status();
    if !status.is_success() {
        return Err(format!(
            "HTTP {} {}",
            status.as_u16(),
            status.canonical_reason().unwrap_or("")
        ));
    }

    if let Some(len) = response.content_length() {
        if len > MAX_MEDIA_RESPONSE_BYTES as u64 {
            return Err("Media response exceeds maximum allowed size".into());
        }
    }

    let bytes = response
        .bytes()
        .await
        .map_err(|e| format!("Failed reading response body: {e}"))?
        .to_vec();

    if bytes.len() > MAX_MEDIA_RESPONSE_BYTES {
        return Err("Media response exceeds maximum allowed size".into());
    }

    if bytes.len() <= MAX_CACHEABLE_ITEM_BYTES && !bytes.is_empty() {
        if let Ok(mut cache) = state.mem_cache.lock() {
            cache.insert(key.clone(), bytes.clone());
        }

        if let Some(disk_path) = state.disk_cache_path(&key) {
            let seq = state.disk_write_counter.fetch_add(1, Ordering::Relaxed);
            let write_bytes = bytes.clone();
            let cache_dir = disk_path.parent().map(|p| p.to_path_buf());
            tauri::async_runtime::spawn_blocking(move || {
                let tmp_path = disk_path.with_extension(format!("{seq}.tmp"));
                if std::fs::write(&tmp_path, &write_bytes).is_ok() {
                    if std::fs::rename(&tmp_path, &disk_path).is_err() {
                        let _ = std::fs::remove_file(&tmp_path);
                    }
                }
                if seq % 60 == 59 {
                    if let Some(dir) = cache_dir {
                        prune_disk_cache(&dir);
                    }
                }
            });
        }
    }

    Ok(tauri::ipc::Response::new(bytes))
}

/// Feature: Startup TLS pre-warming.
/// Opens two warm keep-alive sockets per primary Splice S3 host during app
/// setup so the first waveforms and sample auditions skip cold TLS handshakes.
fn prewarm_media_connections(client: reqwest::Client) {
    let hosts = [
        "https://spliceproduction.s3.us-west-1.amazonaws.com/",
        "https://s3-us-west-1.amazonaws.com/spliceblob.splice.com/",
        "https://spliceblob.splice.com/",
    ];
    for url in hosts {
        let client = client.clone();
        tauri::async_runtime::spawn(async move {
            // Establish two warm keep-alive sockets per primary S3 host in
            // parallel while the hidden GraphQL bridge initializes.
            let _ = tokio::join!(client.head(url).send(), client.head(url).send());
        });
    }
}

impl DawAudioState {
    fn new() -> Result<Self, String> {
        let socket = UdpSocket::bind(("127.0.0.1", 0))
            .map_err(|e| format!("Failed to bind DAW audio UDP sender: {e}"))?;

        Ok(Self {
            socket,
            counter: AtomicU64::new(0),
        })
    }
}

#[derive(Clone, serde::Serialize)]
struct SpliceRequest {
    id: u64,
    body: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DawSamplePacket {
    source: &'static str,
    version: u8,
    uuid: String,
    path: String,
    one_shot: bool,
    duration_ms: f64,
    source_bpm: Option<f64>,
    rendered_bpm: Option<f64>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DawControlPacket {
    source: &'static str,
    version: u8,
    playback_enabled: bool,
}

/// Sends a GraphQL request to Splice by relaying it through the hidden bridge
/// webview (a real browser engine). Keeps the same name/signature the frontend
/// already invokes, so callers are unchanged.
#[tauri::command]
async fn splice_graphql(app: tauri::AppHandle, body: String) -> Result<String, String> {
    let state = app.state::<BridgeState>();

    // Wait for the bridge page to finish loading on first use. Build the
    // `notified()` future before re-checking the flag to avoid a lost wakeup.
    if !state.ready.load(Ordering::SeqCst) {
        let notified = state.ready_notify.notified();
        if !state.ready.load(Ordering::SeqCst) {
            tokio::time::timeout(Duration::from_secs(30), notified)
                .await
                .map_err(|_| "Splice bridge webview did not become ready".to_string())?;
        }
    }

    let id = state.counter.fetch_add(1, Ordering::SeqCst);
    let (tx, rx) = oneshot::channel();
    state.pending.lock().unwrap().insert(id, tx);

    app.emit_to(BRIDGE_LABEL, "splice-request", SpliceRequest { id, body })
        .map_err(|e| {
            state.pending.lock().unwrap().remove(&id);
            e.to_string()
        })?;

    match tokio::time::timeout(Duration::from_secs(30), rx).await {
        Ok(Ok(text)) => Ok(text),
        Ok(Err(_)) => Err("Splice bridge dropped the response".into()),
        Err(_) => {
            state.pending.lock().unwrap().remove(&id);
            Err("Splice request timed out".into())
        }
    }
}

/// Called by the bridge webview with the raw response text for a request `id`.
#[tauri::command]
fn splice_response(app: tauri::AppHandle, id: u64, text: String) {
    let state = app.state::<BridgeState>();
    let sender = state.pending.lock().unwrap().remove(&id);
    if let Some(tx) = sender {
        let _ = tx.send(text);
    }
}

/// Opens the webview devtools for the main window. The `devtools` Cargo feature
/// keeps `open_devtools` available in release builds too, not just debug.
#[tauri::command]
fn open_devtools(app: tauri::AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "main window not found".to_string())?;
    window.open_devtools();
    Ok(())
}

/// Called once by the bridge webview after it has loaded and wired up its listener.
#[tauri::command]
fn splice_bridge_ready(app: tauri::AppHandle) {
    let state = app.state::<BridgeState>();
    state.ready.store(true, Ordering::SeqCst);
    state.ready_notify.notify_waiters();
}

#[tauri::command]
fn daw_audio_chunk(
    app: tauri::AppHandle,
    audio_port: u16,
    channels: u8,
    frames: u16,
    samples_base64: String,
) -> Result<(), String> {
    if audio_port == 0 {
        return Err("DAW audio port is not ready".into());
    }

    if channels == 0 || channels > 2 {
        return Err("DAW audio packets support one or two channels".into());
    }

    let sample_bytes = base64::engine::general_purpose::STANDARD
        .decode(samples_base64)
        .map_err(|e| format!("Invalid DAW audio base64 packet: {e}"))?;

    let expected = channels as usize * frames as usize * std::mem::size_of::<f32>();
    if sample_bytes.len() != expected {
        return Err(format!(
            "Invalid DAW audio packet: expected {expected} bytes, got {}",
            sample_bytes.len()
        ));
    }

    let state = app.state::<DawAudioState>();
    let sequence = state.counter.fetch_add(1, Ordering::Relaxed);
    let mut packet = Vec::with_capacity(16 + sample_bytes.len());

    packet.extend_from_slice(b"SPAU");
    packet.extend_from_slice(&sequence.to_le_bytes());
    packet.push(channels);
    packet.push(0);
    packet.extend_from_slice(&frames.to_le_bytes());
    packet.extend_from_slice(&sample_bytes);

    state
        .socket
        .send_to(&packet, ("127.0.0.1", audio_port))
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn daw_load_sample(
    app: tauri::AppHandle,
    audio_port: u16,
    uuid: String,
    path: String,
    one_shot: bool,
    duration_ms: f64,
    source_bpm: Option<f64>,
    rendered_bpm: Option<f64>,
) -> Result<(), String> {
    if audio_port == 0 {
        return Err("DAW audio/control port is not ready".into());
    }

    let packet = DawSamplePacket {
        source: "splicerr-app",
        version: 1,
        uuid,
        path,
        one_shot,
        duration_ms,
        source_bpm,
        rendered_bpm,
    };
    let payload =
        serde_json::to_vec(&packet).map_err(|e| format!("Invalid DAW sample packet: {e}"))?;
    let state = app.state::<DawAudioState>();
    let mut datagram = Vec::with_capacity(4 + payload.len());

    datagram.extend_from_slice(b"SPSM");
    datagram.extend_from_slice(&payload);

    state
        .socket
        .send_to(&datagram, ("127.0.0.1", audio_port))
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn daw_set_playback_enabled(
    app: tauri::AppHandle,
    audio_port: u16,
    playback_enabled: bool,
) -> Result<(), String> {
    if audio_port == 0 {
        return Err("DAW audio/control port is not ready".into());
    }

    let packet = DawControlPacket {
        source: "splicerr-app",
        version: 1,
        playback_enabled,
    };
    let payload =
        serde_json::to_vec(&packet).map_err(|e| format!("Invalid DAW control packet: {e}"))?;
    let state = app.state::<DawAudioState>();
    let mut datagram = Vec::with_capacity(4 + payload.len());

    datagram.extend_from_slice(b"SPCT");
    datagram.extend_from_slice(&payload);

    state
        .socket
        .send_to(&datagram, ("127.0.0.1", audio_port))
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn shell_quote(path: &Path) -> String {
    format!("'{}'", path.to_string_lossy().replace('\'', "'\\''"))
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn bridge_resource_path(app: &tauri::AppHandle, resource: &str) -> Result<PathBuf, String> {
    let resource_dir = app
        .path()
        .resource_dir()
        .map_err(|e| format!("Failed to locate app resources: {e}"))?;
    let path = resource_dir.join(resource);

    if !path.exists() {
        return Err(format!("Bridge resource not found: {}", path.display()));
    }

    Ok(path)
}

/// System-wide VST3 directory on Windows (`%CommonProgramFiles%\VST3`, i.e.
/// `C:\Program Files\Common Files\VST3`). Every Windows DAW (Ableton Live, FL
/// Studio, Cubase, Reaper) scans this location by default, so installing here
/// makes the bridge appear without any per-host folder configuration. Writing
/// here requires administrator rights, so installs go through a UAC prompt —
/// mirroring the macOS install into the system Audio Plug-Ins folders.
#[cfg(target_os = "windows")]
fn windows_vst3_dir() -> Result<PathBuf, String> {
    let common_program_files = std::env::var_os("CommonProgramFiles")
        .ok_or_else(|| "CommonProgramFiles is not set".to_string())?;
    Ok(PathBuf::from(common_program_files).join("VST3"))
}

/// Quotes a path as a PowerShell single-quoted string literal (doubling any
/// embedded single quote). Used to safely embed app-controlled paths into the
/// elevated installer script.
#[cfg(target_os = "windows")]
fn ps_single_quote(path: &Path) -> String {
    format!("'{}'", path.to_string_lossy().replace('\'', "''"))
}

/// Runs `script` in an elevated PowerShell (UAC prompt) and waits for it.
///
/// The script body is passed via `-EncodedCommand` (UTF-16LE base64) rather
/// than a temp `.ps1` file. A temp script would live in the user-writable
/// `%TEMP%` yet execute elevated, making it a local privilege-escalation
/// hijack target (an attacker racing the UAC prompt could overwrite it).
/// Base64 is a single quote-free token, so it also needs no command-line
/// escaping.
#[cfg(target_os = "windows")]
fn run_elevated_powershell(script: &str) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    // Suppresses the console window of the (non-elevated) launcher process. The
    // elevated child is hidden via `-WindowStyle Hidden` below. The UAC consent
    // dialog still appears — that prompt is the security boundary and must not
    // be suppressed.
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let utf16: Vec<u8> = script
        .encode_utf16()
        .flat_map(|unit| unit.to_le_bytes())
        .collect();
    let encoded = base64::engine::general_purpose::STANDARD.encode(utf16);

    let launcher = format!(
        "$ErrorActionPreference='Stop'; \
         $p = Start-Process -FilePath 'powershell' \
         -ArgumentList @('-NoProfile','-WindowStyle','Hidden','-EncodedCommand','{encoded}') \
         -Verb RunAs -WindowStyle Hidden -Wait -PassThru; exit $p.ExitCode"
    );

    let status = Command::new("powershell")
        .args([
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            &launcher,
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .map_err(|e| format!("Failed to launch elevated installer: {e}"))?;

    if !status.success() {
        return Err(
            "Bridge operation failed or was not approved (administrator rights are required)."
                .into(),
        );
    }

    Ok(())
}

#[cfg(target_os = "macos")]
fn plugin_install_script(source: &Path, destination_dir: &str) -> String {
    let destination = Path::new(destination_dir).join(
        source
            .file_name()
            .expect("bridge plugin resource must have a file name"),
    );
    let quoted_source = shell_quote(source);
    let quoted_destination = shell_quote(&destination);
    let quoted_destination_dir = shell_quote(Path::new(destination_dir));

    [
        format!("mkdir -p {quoted_destination_dir}"),
        format!("rm -rf {quoted_destination}"),
        format!("ditto {quoted_source} {quoted_destination}"),
        format!("xattr -cr {quoted_destination}"),
        format!("xattr -r -d com.apple.quarantine {quoted_destination} 2>/dev/null || true"),
        format!("codesign --force --deep --sign - {quoted_destination}"),
    ]
    .join(" && ")
}

#[cfg(target_os = "macos")]
fn plugin_remove_script(destination_dir: &str, bundle_name: &str) -> String {
    let destination = Path::new(destination_dir).join(bundle_name);
    format!("rm -rf {}", shell_quote(&destination))
}

#[cfg(target_os = "macos")]
fn bridge_plugins_installed_paths() -> bool {
    Path::new(SYSTEM_COMPONENTS_DIR)
        .join("Splicerr Bridge.component")
        .exists()
        && Path::new(SYSTEM_VST3_DIR)
            .join("Splicerr Bridge.vst3")
            .exists()
}

#[tauri::command]
fn bridge_plugins_installed() -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        Ok(bridge_plugins_installed_paths())
    }

    #[cfg(target_os = "windows")]
    {
        Ok(windows_vst3_dir()?.join(BRIDGE_VST3_BUNDLE).exists())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Ok(false)
    }
}

/// Path to the installed bridge `.vst3` bundle in the system plug-in folder,
/// for revealing it in the OS file manager. `None` on unsupported platforms.
#[tauri::command]
fn bridge_install_path() -> Result<Option<String>, String> {
    #[cfg(target_os = "macos")]
    {
        Ok(Some(
            Path::new(SYSTEM_VST3_DIR)
                .join("Splicerr Bridge.vst3")
                .to_string_lossy()
                .into_owned(),
        ))
    }

    #[cfg(target_os = "windows")]
    {
        Ok(Some(
            windows_vst3_dir()?
                .join(BRIDGE_VST3_BUNDLE)
                .to_string_lossy()
                .into_owned(),
        ))
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Ok(None)
    }
}

#[tauri::command]
fn bridge_install_paths() -> Result<Vec<String>, String> {
    #[cfg(target_os = "macos")]
    {
        return Ok(vec![
            Path::new(SYSTEM_COMPONENTS_DIR)
                .join("Splicerr Bridge.component")
                .to_string_lossy()
                .into_owned(),
            Path::new(SYSTEM_VST3_DIR)
                .join("Splicerr Bridge.vst3")
                .to_string_lossy()
                .into_owned(),
        ]);
    }

    #[cfg(target_os = "windows")]
    {
        return Ok(vec![
            windows_vst3_dir()?
                .join(BRIDGE_VST3_BUNDLE)
                .to_string_lossy()
                .into_owned(),
        ]);
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Ok(Vec::new())
    }
}

#[tauri::command]
fn install_bridge_plugins(app: tauri::AppHandle) -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        let vst3 = bridge_resource_path(&app, BRIDGE_VST3_RESOURCE)?;
        let destination_dir = windows_vst3_dir()?;
        let destination = destination_dir.join(BRIDGE_VST3_BUNDLE);

        let script = format!(
            "$ErrorActionPreference = 'Stop'\n\
             $dest = {dest}\n\
             if (Test-Path -LiteralPath $dest) {{ Remove-Item -LiteralPath $dest -Recurse -Force }}\n\
             New-Item -ItemType Directory -Force -Path {dest_dir} | Out-Null\n\
             Copy-Item -LiteralPath {src} -Destination {dest_dir} -Recurse -Force\n",
            dest = ps_single_quote(&destination),
            dest_dir = ps_single_quote(&destination_dir),
            src = ps_single_quote(&vst3),
        );
        run_elevated_powershell(&script)?;

        return Ok("Installed Splicerr Bridge.".into());
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = app;
        return Err(
            "Bridge plugin installation is only supported on macOS and Windows".into(),
        );
    }

    #[cfg(target_os = "macos")]
    {
        let component = bridge_resource_path(&app, BRIDGE_COMPONENT_RESOURCE)?;
        let vst3 = bridge_resource_path(&app, BRIDGE_VST3_RESOURCE)?;
        let script = [
            plugin_install_script(&component, SYSTEM_COMPONENTS_DIR),
            plugin_install_script(&vst3, SYSTEM_VST3_DIR),
        ]
        .join(" && ");
        let osascript = format!(
            "do shell script {:?} with administrator privileges",
            script
        );
        let output = Command::new("osascript")
            .arg("-e")
            .arg(osascript)
            .output()
            .map_err(|e| format!("Failed to launch installer: {e}"))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let stdout = String::from_utf8_lossy(&output.stdout);
            return Err(format!(
                "Bridge installation failed: {}{}",
                stderr,
                stdout
            ));
        }

        Ok("Installed Splicerr Bridge.".into())
    }
}

#[tauri::command]
fn uninstall_bridge_plugins() -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        let destination = windows_vst3_dir()?.join(BRIDGE_VST3_BUNDLE);
        let script = format!(
            "$ErrorActionPreference = 'Stop'\n\
             $dest = {dest}\n\
             if (Test-Path -LiteralPath $dest) {{ Remove-Item -LiteralPath $dest -Recurse -Force }}\n",
            dest = ps_single_quote(&destination),
        );
        run_elevated_powershell(&script)?;
        return Ok("Removed Splicerr Bridge from the system VST3 folder".into());
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        return Err(
            "Bridge plugin uninstallation is only supported on macOS and Windows".into(),
        );
    }

    #[cfg(target_os = "macos")]
    {
        let script = [
            plugin_remove_script(SYSTEM_COMPONENTS_DIR, "Splicerr Bridge.component"),
            plugin_remove_script(SYSTEM_VST3_DIR, "Splicerr Bridge.vst3"),
        ]
        .join(" && ");
        let osascript = format!(
            "do shell script {:?} with administrator privileges",
            script
        );
        let output = Command::new("osascript")
            .arg("-e")
            .arg(osascript)
            .output()
            .map_err(|e| format!("Failed to launch uninstaller: {e}"))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let stdout = String::from_utf8_lossy(&output.stdout);
            return Err(format!(
                "Bridge uninstallation failed: {}{}",
                stderr,
                stdout
            ));
        }

        Ok("Removed Splicerr Bridge from the system Audio Plug-Ins folders".into())
    }
}

fn start_daw_sync_listener(app: tauri::AppHandle) -> Result<(), String> {
    let socket = UdpSocket::bind(("127.0.0.1", DAW_SYNC_PORT))
        .map_err(|e| format!("Failed to bind DAW sync UDP port {DAW_SYNC_PORT}: {e}"))?;

    std::thread::Builder::new()
        .name("splicerr-daw-sync".into())
        .spawn(move || {
            let mut buf = [0_u8; 2048];
            loop {
                match socket.recv_from(&mut buf) {
                    Ok((len, _addr)) => {
                        if let Ok(text) = std::str::from_utf8(&buf[..len]) {
                            let _ = app.emit_to("main", "daw-sync", text.to_string());
                        }
                    }
                    Err(err) => {
                        eprintln!("DAW sync UDP listener stopped: {err}");
                        break;
                    }
                }
            }
        })
        .map_err(|e| e.to_string())?;

    Ok(())
}

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Exclude the hidden bridge from window-state, otherwise the plugin
        // restores it as a visible window showing the parked GraphQL page.
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_denylist(&[BRIDGE_LABEL])
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_drag::init())
        .manage(BridgeState::default())
        .manage(DawAudioState::new().expect("failed to initialize DAW audio sender"))
        .manage(FastHttpState::new().expect("failed to initialize fast HTTP client"))
        .invoke_handler(tauri::generate_handler![
            splice_graphql,
            splice_response,
            splice_bridge_ready,
            fast_fetch_bytes,
            daw_audio_chunk,
            daw_load_sample,
            daw_set_playback_enabled,
            bridge_plugins_installed,
            bridge_install_path,
            bridge_install_paths,
            install_bridge_plugins,
            uninstall_bridge_plugins,
            open_devtools
        ])
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .setup(|app| {
            start_daw_sync_listener(app.handle().clone())?;
            let fast_http = app.state::<FastHttpState>();
            if let Ok(cache_dir) = app.path().app_cache_dir() {
                fast_http.set_disk_cache_dir(cache_dir.join("media_cache"));
            }
            prewarm_media_connections(fast_http.client.clone());

            // Hidden webview parked on the Splice GraphQL host. Navigating here
            // (a 400 JSON page) makes Cloudflare hand out a `__cf_bm` cookie for
            // the host without an interactive challenge, after which same-origin
            // fetches from this page succeed.
            WebviewWindowBuilder::new(
                app,
                BRIDGE_LABEL,
                WebviewUrl::External(SPLICE_GRAPHQL_URL.parse().unwrap()),
            )
            .title("Splice bridge")
            .visible(false)
            .skip_taskbar(true)
            .initialization_script(BRIDGE_INIT_JS)
            .build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                show_main_window(app);
            }
        });
}
