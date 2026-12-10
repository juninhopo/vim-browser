use std::borrow::Cow;
use std::io::Read;

use base64::Engine as _;
use serde::{Deserialize, Serialize};

const MAX_IMAGE_BYTES: u64 = 25 * 1024 * 1024;
const USER_AGENT: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

#[derive(Debug, Deserialize)]
struct IpcEnvelope {
    token: String,
    #[serde(flatten)]
    msg: IpcMessage,
}

/// Generates a random 128-bit hex token for authenticating IPC messages in this session.
pub fn generate_session_token() -> String {
    let mut bytes = [0u8; 16];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        if f.read_exact(&mut bytes).is_ok() {
            return bytes.iter().map(|b| format!("{b:02x}")).collect();
        }
    }
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{:032x}", nanos ^ (std::process::id() as u128))
}

/// Parses and authenticates an IPC JSON payload against the current session token.
pub fn parse_ipc(body: &str, expected_token: &str) -> Result<IpcMessage, String> {
    let env: IpcEnvelope = serde_json::from_str(body).map_err(|e| e.to_string())?;
    if env.token != expected_token {
        return Err("unauthorized ipc token".to_string());
    }
    Ok(env.msg)
}

/// Messages sent from the injected JS runtime to the Rust host via `window.ipc.postMessage`.
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum IpcMessage {
    Ready,
    Navigate { url: String },
    CopyText { text: String },
    CopyImage { url: String, referer: Option<String> },
    CopyImageBase64 { data_url: String },
    SaveImage { url: String, referer: Option<String> },
    SaveImageBase64 { data_url: String },
    DownloadUrl { url: String },
    OpenDownloads,
    RequestDownloads,
    OpenDownloadedFile { path: String },
    RevealDownloadedFile { path: String },
    RemoveDownload { id: u64 },
    ClearDownloads,
    OpenOtp,
    RequestOtp,
    RequestOtpOverlay,
    RequestOnePassword,
    FillOnePassword {
        id: String,
        #[serde(default)]
        auto_submit: bool,
    },
    CreateOnePasswordLogin {
        title: String,
        url: String,
        username: String,
        password: String,
    },
    RequestOnePasswordEdit {
        id: String,
    },
    UpdateOnePasswordLogin {
        id: String,
        title: String,
        url: String,
        username: String,
        password: String,
    },
    OpenPasswords,
    RequestPasswords,
    RequestPasswordsOverlay,
    FillSavedPassword {
        id: u64,
        #[serde(default)]
        auto_submit: bool,
    },
    AddPassword {
        title: String,
        url: String,
        username: String,
        password: String,
        #[serde(default)]
        notes: String,
    },
    UpdatePassword {
        id: u64,
        title: String,
        url: String,
        username: String,
        password: String,
        #[serde(default)]
        notes: String,
    },
    RequestPasswordEdit { id: u64 },
    CopyPassword { id: u64 },
    RemovePassword { id: u64 },
    UndoPassword,
    ImportPasswords { input: String },
    ExportPasswords,
    GeneratePassword,
    AddOtp {
        issuer: String,
        account: String,
        secret: String,
    },
    UpdateOtp {
        id: u64,
        issuer: String,
        account: String,
    },
    ImportOtp { input: String },
    RemoveOtp { id: u64 },
    UndoOtp,
    UndoStore,
    ShowOtpQr { id: u64 },
    ExportOtpBackup,
    ScanQrImage { url: String, referer: Option<String> },
    ScanQrBase64 { data_url: String },
    AddBackupPath { path: String },
    RemoveBackupPath { path: String },
    RunBackupNow,
    PickBackupFolder,
    RestoreFromFolder,
    UpdateMeta { title: String, url: String },
    NewTab {
        url: Option<String>,
        #[serde(default)]
        open_cmd: bool,
    },
    CloseTab,
    CloseTabAt { index: usize },
    ReopenTab,
    NextTab,
    PrevTab,
    SwitchTab { index: usize },
    MoveTab { from: usize, to: usize },
    TogglePinTab {
        #[serde(default)]
        index: Option<usize>,
    },
    ToggleMuteTab {
        #[serde(default)]
        index: Option<usize>,
    },
    UpdateAudio {
        playing: bool,
        muted: bool,
    },
    FocusSidebar,
    FocusPage,
    ToggleSidebar,
    ResizeSidebar { delta: i32 },
    DragWindow,
    NativeClick { x: f64, y: f64 },
    NativeHover { x: f64, y: f64 },
    OpenInspector {
        tab: Option<String>,
        #[serde(default = "default_true")]
        focus: bool,
    },
    CloseInspector,
    FocusInspector,
    ResizeInspector { delta_pct: i32 },
    StartElementPicker,
    InspectorCommand {
        action: String,
        #[serde(default)]
        payload: serde_json::Value,
    },
    InspectorSnapshot {
        data: serde_json::Value,
    },
    AddBookmark {
        url: String,
        title: String,
        #[serde(default)]
        folder: String,
    },
    RemoveBookmark { url: String },
    SetQuickmark {
        key: String,
        url: String,
        title: String,
    },
    RemoveQuickmark { key: String },
    JumpQuickmark {
        key: String,
        #[serde(default)]
        new_tab: bool,
    },
    RemoveHistory { url: String },
    RequestLibrary { kind: String },
    RequestCmdSuggestions,
    AgentEvalResult {
        req_id: u64,
        ok: bool,
        value: String,
    },
    VoiceToggle,
    VoiceStop,
    VoiceCancel,
    WebNotification {
        title: String,
        body: String,
        origin: String,
        #[serde(default)]
        notif_id: String,
    },
    ToggleAdblock,
    StatusUpdate {
        #[serde(default)]
        mode: Option<String>,
        #[serde(default)]
        mode_label: Option<String>,
        #[serde(default)]
        scroll: Option<String>,
        #[serde(default)]
        keys: Option<String>,
        #[serde(default)]
        find_count: Option<String>,
        #[serde(default)]
        toast: Option<String>,
        #[serde(default)]
        toast_err: Option<bool>,
        #[serde(default)]
        toast_ms: Option<u64>,
    },
    ImportChromeBookmarks,
    ImportChrome {
        #[serde(default)]
        bookmarks: bool,
        #[serde(default)]
        history: bool,
    },
    OpenSettings,
    RequestSettings,
    UpdateConfig { config: crate::storage::BrowserConfig },
    ClearHistory,
    CheckUpdate,
    InstallUpdate { download_url: String },
    Zoom { delta: f64 },
    OpenDashboard,
    RequestStats,
    Reload,
    GoBack,
    GoForward,
    Quit,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize)]
pub struct TabSummary {
    pub title: String,
    pub url: String,
    pub pinned: bool,
    pub playing_audio: bool,
    pub muted: bool,
    pub loading: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct TabsSnapshot {
    pub active: usize,
    pub tabs: Vec<TabSummary>,
}

/// Converts user input from `:open` into a navigable URL using the chosen search engine.
pub fn normalize_target_with_engine(raw: &str, search_engine: &str, home_url: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return if home_url.trim().is_empty() {
            "https://duckduckgo.com".to_string()
        } else {
            home_url.trim().to_string()
        };
    }

    if trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
        || trimmed.starts_with("file://")
        || trimmed.starts_with("about:")
    {
        return trimmed.to_string();
    }

    if trimmed == "~" || trimmed.starts_with("~/") || trimmed.starts_with('/') {
        let expanded = if trimmed == "~" {
            std::env::var("HOME").unwrap_or_else(|_| "/".to_string())
        } else if let Some(rest) = trimmed.strip_prefix("~/") {
            let home = std::env::var("HOME").unwrap_or_else(|_| "/".to_string());
            format!("{home}/{rest}")
        } else {
            trimmed.to_string()
        };
        return format!("file://{expanded}");
    }

    let has_whitespace = trimmed.chars().any(char::is_whitespace);
    let is_localhost = trimmed == "localhost"
        || trimmed.starts_with("localhost:")
        || trimmed.starts_with("localhost/");
    let looks_like_domain = !has_whitespace && trimmed.contains('.');

    if is_localhost {
        return format!("http://{trimmed}");
    }

    if looks_like_domain {
        return format!("https://{trimmed}");
    }

    let q = url_encode(trimmed);
    match search_engine.to_lowercase().as_str() {
        "google" => format!("https://www.google.com/search?q={q}"),
        "brave" => format!("https://search.brave.com/search?q={q}"),
        "kagi" => format!("https://kagi.com/search?q={q}"),
        "perplexity" => format!("https://www.perplexity.ai/search?q={q}"),
        _ => format!("https://duckduckgo.com/?q={q}"),
    }
}

pub fn normalize_target(raw: &str) -> String {
    normalize_target_with_engine(raw, "duckduckgo", "https://duckduckgo.com")
}

fn url_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            b' ' => out.push('+'),
            _ => {
                out.push('%');
                out.push_str(&format!("{byte:02X}"));
            }
        }
    }
    out
}

/// Copies UTF-8 text to the system clipboard.
pub fn copy_text(text: &str) -> Result<(), String> {
    let mut clipboard = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    clipboard
        .set_text(text.to_string())
        .map_err(|e| e.to_string())
}

/// Downloads an image from an HTTP(S) URL, decodes it, and copies the bitmap to the system clipboard.
/// Returns `(width, height)` on success.
pub fn copy_image_from_url(url: &str, referer: Option<&str>) -> Result<(usize, usize), String> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("only http/https image URLs are supported".to_string());
    }

    let mut req = ureq::get(url).header("User-Agent", USER_AGENT);
    if let Some(ref_url) = referer {
        if !ref_url.is_empty() {
            req = req.header("Referer", ref_url);
        }
    }

    let resp = req.call().map_err(|e| format!("download failed: {e}"))?;
    let mut bytes = Vec::new();
    resp.into_body()
        .into_reader()
        .take(MAX_IMAGE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("read failed: {e}"))?;

    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err("image exceeds 25 MB limit".to_string());
    }

    copy_image_bytes(&bytes)
}

/// Decodes a `data:image/...;base64,...` URI and copies the bitmap to the system clipboard.
/// Returns `(width, height)` on success.
pub fn copy_image_from_data_url(data_url: &str) -> Result<(usize, usize), String> {
    let (_, encoded) = data_url
        .split_once(",")
        .ok_or_else(|| "invalid data URL".to_string())?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded.trim())
        .map_err(|e| format!("base64 decode failed: {e}"))?;
    copy_image_bytes(&bytes)
}

fn copy_image_bytes(bytes: &[u8]) -> Result<(usize, usize), String> {
    let img = image::load_from_memory(bytes)
        .map_err(|e| format!("unsupported or corrupt image: {e}"))?;
    let rgba = img.to_rgba8();
    let (width, height) = (rgba.width() as usize, rgba.height() as usize);

    let mut clipboard = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    clipboard
        .set_image(arboard::ImageData {
            width,
            height,
            bytes: Cow::Owned(rgba.into_raw()),
        })
        .map_err(|e| e.to_string())?;

    Ok((width, height))
}

#[cfg(test)]
mod tests {
    use super::{IpcMessage, normalize_target, parse_ipc};

    #[test]
    fn normalizes_urls_and_queries() {
        assert_eq!(normalize_target("https://rust-lang.org"), "https://rust-lang.org");
        assert_eq!(normalize_target("github.com/rust-lang"), "https://github.com/rust-lang");
        assert_eq!(normalize_target("localhost:3000"), "http://localhost:3000");
        assert_eq!(
            normalize_target("rust wry webview"),
            "https://duckduckgo.com/?q=rust+wry+webview"
        );
    }

    #[test]
    fn rejects_invalid_ipc_token() {
        let ok = parse_ipc(r#"{"token":"secret123","type":"quit"}"#, "secret123");
        assert!(matches!(ok, Ok(IpcMessage::Quit)));

        let bad = parse_ipc(r#"{"token":"wrong","type":"quit"}"#, "secret123");
        assert!(bad.is_err());

        let missing = parse_ipc(r#"{"type":"quit"}"#, "secret123");
        assert!(missing.is_err());
    }
}
