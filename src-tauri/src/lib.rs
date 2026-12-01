use std::collections::HashMap;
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

const MAX_BRIDGE_CACHE_BYTES: u64 = 200 * 1024 * 1024;
const TARGET_BRIDGE_CACHE_BYTES: u64 = 150 * 1024 * 1024;
const MAX_BRIDGE_AUDIO_BYTES: usize = 32 * 1024 * 1024;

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
  var timer = setInterval(function () {
    if (apiReady()) { clearInterval(timer); start(); }
  }, 50);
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
    #[serde(skip_serializing_if = "Option::is_none")]
    tempo_sync_enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tempo_multiplier: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    semitones: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    one_shot_repeat_enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    one_shot_repeat_beats: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    audition_playing: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    user_paused: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    artist: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pack: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    key_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    transpose_label: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DawControlPacket {
    source: &'static str,
    version: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    bridge_active: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    audition_playing: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    user_paused: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    retrigger: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tempo_sync_enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tempo_multiplier: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    semitones: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    one_shot_repeat_enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    one_shot_repeat_beats: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    seek_ratio: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    transpose_label: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct DawLoadSampleArgs {
    audio_port: u16,
    uuid: String,
    path: String,
    one_shot: bool,
    duration_ms: f64,
    source_bpm: Option<f64>,
    tempo_sync_enabled: Option<bool>,
    tempo_multiplier: Option<f64>,
    semitones: Option<i32>,
    one_shot_repeat_enabled: Option<bool>,
    one_shot_repeat_beats: Option<f64>,
    audition_playing: Option<bool>,
    user_paused: Option<bool>,
    title: Option<String>,
    artist: Option<String>,
    pack: Option<String>,
    key_label: Option<String>,
    transpose_label: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct DawControlUpdateArgs {
    audio_port: u16,
    bridge_active: Option<bool>,
    audition_playing: Option<bool>,
    user_paused: Option<bool>,
    retrigger: Option<bool>,
    tempo_sync_enabled: Option<bool>,
    tempo_multiplier: Option<f64>,
    semitones: Option<i32>,
    one_shot_repeat_enabled: Option<bool>,
    one_shot_repeat_beats: Option<f64>,
    seek_ratio: Option<f64>,
    transpose_label: Option<String>,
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

fn sanitize_cache_key(uuid: &str) -> String {
    let cleaned: String = uuid
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .take(96)
        .collect();
    if cleaned.is_empty() {
        "sample".into()
    } else {
        cleaned
    }
}

fn prune_bridge_cache(dir: &Path) {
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

    if total_size <= MAX_BRIDGE_CACHE_BYTES {
        return;
    }

    files.sort_by_key(|(_, _, modified)| *modified);
    for (path, len, _) in files {
        if total_size <= TARGET_BRIDGE_CACHE_BYTES {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total_size = total_size.saturating_sub(len);
        }
    }
}

#[tauri::command]
fn set_always_on_top(app: tauri::AppHandle, pinned: bool) -> Result<bool, String> {
    if let Some(window) = app.get_webview_window("main") {
        window
            .set_always_on_top(pinned)
            .map_err(|e| format!("Failed to update always-on-top: {e}"))?;
    }
    Ok(pinned)
}

#[tauri::command]
fn focus_main_window(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    Ok(())
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn validate_audio_clipboard_path(target: &Path) -> Result<(), String> {
    if !target.is_file() {
        return Err(format!("Audio file not found: {}", target.display()));
    }
    let ext = target
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("wav" | "mp3" | "aif" | "aiff" | "flac") => Ok(()),
        _ => Err("Only audio files can be copied to the clipboard.".into()),
    }
}

#[tauri::command]
async fn copy_file_to_clipboard(path: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let target = PathBuf::from(&path);
        validate_audio_clipboard_path(&target)?;
        tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
            let output = Command::new("osascript")
                .args([
                    "-e",
                    "on run argv",
                    "-e",
                    "set the clipboard to (POSIX file (item 1 of argv))",
                    "-e",
                    "end run",
                    "--",
                ])
                .arg(&target)
                .output()
                .map_err(|e| format!("Failed to access macOS clipboard: {e}"))?;
            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                return Err(if stderr.is_empty() {
                    "Failed to copy audio file to clipboard.".into()
                } else {
                    stderr
                });
            }
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let target = PathBuf::from(&path);
        validate_audio_clipboard_path(&target)?;
        let script = "Add-Type -AssemblyName System.Windows.Forms; \
                      $files = New-Object System.Collections.Specialized.StringCollection; \
                      [void]$files.Add($env:SPLICERR_CLIPBOARD_PATH); \
                      [System.Windows.Forms.Clipboard]::SetFileDropList($files)";
        tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
            let output = Command::new("powershell")
                .args([
                    "-NoProfile",
                    "-STA",
                    "-WindowStyle",
                    "Hidden",
                    "-Command",
                    script,
                ])
                .env("SPLICERR_CLIPBOARD_PATH", &target)
                .creation_flags(CREATE_NO_WINDOW)
                .output()
                .map_err(|e| format!("Failed to access Windows clipboard: {e}"))?;
            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                return Err(if stderr.is_empty() {
                    "Failed to copy audio file to clipboard.".into()
                } else {
                    stderr
                });
            }
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = path;
        Err("File clipboard copy is currently supported on macOS and Windows.".into())
    }
}

#[tauri::command]
fn get_bridge_audio_file(app: tauri::AppHandle, uuid: String) -> Result<Option<String>, String> {
    let key = sanitize_cache_key(&uuid);
    let path = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Cache dir unavailable: {e}"))?
        .join("bridge_audio")
        .join(format!("{key}.mp3"));
    if path.is_file() {
        Ok(Some(path.to_string_lossy().into_owned()))
    } else {
        Ok(None)
    }
}

#[tauri::command]
async fn write_bridge_audio_file(
    app: tauri::AppHandle,
    uuid: String,
    bytes: Vec<u8>,
) -> Result<String, String> {
    if bytes.is_empty() {
        return Err("Empty bridge audio payload".into());
    }
    if bytes.len() > MAX_BRIDGE_AUDIO_BYTES {
        return Err(format!(
            "Bridge audio payload exceeds {} MiB limit",
            MAX_BRIDGE_AUDIO_BYTES / (1024 * 1024)
        ));
    }
    let key = sanitize_cache_key(&uuid);
    let bridge_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Cache dir unavailable: {e}"))?
        .join("bridge_audio");
    let target_path = bridge_dir.join(format!("{key}.mp3"));
    let target_clone = target_path.clone();
    let dir_clone = bridge_dir.clone();

    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        std::fs::create_dir_all(&dir_clone).map_err(|e| format!("mkdir failed: {e}"))?;
        let stamp = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp = target_clone.with_extension(format!("{stamp}.tmp"));
        std::fs::write(&tmp, &bytes).map_err(|e| format!("write failed: {e}"))?;
        if let Err(first_err) = std::fs::rename(&tmp, &target_clone) {
            if target_clone.exists() {
                let _ = std::fs::remove_file(&target_clone);
                if let Err(second_err) = std::fs::rename(&tmp, &target_clone) {
                    let _ = std::fs::remove_file(&tmp);
                    return Err(format!("rename failed: {second_err}"));
                }
            } else {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!("rename failed: {first_err}"));
            }
        }
        prune_bridge_cache(&dir_clone);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())??;

    Ok(target_path.to_string_lossy().into_owned())
}

#[tauri::command]
fn daw_load_sample(app: tauri::AppHandle, args: DawLoadSampleArgs) -> Result<(), String> {
    if args.audio_port == 0 {
        return Err("DAW control port is not ready".into());
    }

    let packet = DawSamplePacket {
        source: "splicerr-app",
        version: 3,
        uuid: args.uuid,
        path: args.path,
        one_shot: args.one_shot,
        duration_ms: args.duration_ms,
        source_bpm: args.source_bpm,
        tempo_sync_enabled: args.tempo_sync_enabled,
        tempo_multiplier: args.tempo_multiplier,
        semitones: args.semitones,
        one_shot_repeat_enabled: args.one_shot_repeat_enabled,
        one_shot_repeat_beats: args.one_shot_repeat_beats,
        audition_playing: args.audition_playing,
        user_paused: args.user_paused,
        title: args.title,
        artist: args.artist,
        pack: args.pack,
        key_label: args.key_label,
        transpose_label: args.transpose_label,
    };
    let payload =
        serde_json::to_vec(&packet).map_err(|e| format!("Invalid DAW sample packet: {e}"))?;
    let state = app.state::<DawAudioState>();
    let mut datagram = Vec::with_capacity(4 + payload.len());

    datagram.extend_from_slice(b"SPSM");
    datagram.extend_from_slice(&payload);

    state
        .socket
        .send_to(&datagram, ("127.0.0.1", args.audio_port))
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn daw_update_control(app: tauri::AppHandle, args: DawControlUpdateArgs) -> Result<(), String> {
    if args.audio_port == 0 {
        return Err("DAW control port is not ready".into());
    }

    let packet = DawControlPacket {
        source: "splicerr-app",
        version: 3,
        bridge_active: args.bridge_active,
        audition_playing: args.audition_playing,
        user_paused: args.user_paused,
        retrigger: args.retrigger,
        tempo_sync_enabled: args.tempo_sync_enabled,
        tempo_multiplier: args.tempo_multiplier,
        semitones: args.semitones,
        one_shot_repeat_enabled: args.one_shot_repeat_enabled,
        one_shot_repeat_beats: args.one_shot_repeat_beats,
        seek_ratio: args.seek_ratio,
        transpose_label: args.transpose_label,
    };
    let payload =
        serde_json::to_vec(&packet).map_err(|e| format!("Invalid DAW control packet: {e}"))?;
    let state = app.state::<DawAudioState>();
    let mut datagram = Vec::with_capacity(4 + payload.len());

    datagram.extend_from_slice(b"SPCT");
    datagram.extend_from_slice(&payload);

    state
        .socket
        .send_to(&datagram, ("127.0.0.1", args.audio_port))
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
        format!("chmod -R a+rX {quoted_destination}"),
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
            "(killall -9 AudioComponentRegistrar 2>/dev/null || true)".to_string(),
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
            "(killall -9 AudioComponentRegistrar 2>/dev/null || true)".to_string(),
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
            let mut buf = [0_u8; 4096];
            let mut last_open_seq: Option<u64> = None;
            let mut last_instance_id: Option<u64> = None;
            loop {
                match socket.recv_from(&mut buf) {
                    Ok((len, _addr)) => {
                        if let Ok(text) = std::str::from_utf8(&buf[..len]) {
                            if let Ok(val) = serde_json::from_str::<serde_json::Value>(text) {
                                let inst = val.get("instanceId").and_then(|v| v.as_u64());
                                if inst.is_some() && inst != last_instance_id {
                                    last_instance_id = inst;
                                    last_open_seq = None;
                                }
                                if let Some(seq) = val.get("openAppSeq").and_then(|v| v.as_u64()) {
                                    let is_new = match last_open_seq {
                                        None => {
                                            last_open_seq = Some(seq);
                                            false
                                        }
                                        Some(prev) if seq != prev => {
                                            last_open_seq = Some(seq);
                                            true
                                        }
                                        _ => false,
                                    };
                                    if is_new {
                                        let app_for_main = app.clone();
                                        let _ = app.run_on_main_thread(move || {
                                            let _ = focus_main_window(app_for_main);
                                        });
                                    }
                                }
                            }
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
        .invoke_handler(tauri::generate_handler![
            splice_graphql,
            splice_response,
            splice_bridge_ready,
            set_always_on_top,
            focus_main_window,
            copy_file_to_clipboard,
            get_bridge_audio_file,
            write_bridge_audio_file,
            daw_audio_chunk,
            daw_load_sample,
            daw_update_control,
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
