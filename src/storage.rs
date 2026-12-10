use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

const MAX_HISTORY: usize = 1500;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Bookmark {
    pub url: String,
    pub title: String,
    #[serde(default)]
    pub folder: String,
    pub created_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Quickmark {
    pub url: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HistoryEntry {
    pub url: String,
    pub title: String,
    pub visits: u32,
    pub last_visited: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SavedTab {
    pub url: String,
    pub title: String,
    #[serde(default)]
    pub pinned: bool,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct SavedSession {
    #[serde(default)]
    pub active: usize,
    #[serde(default)]
    pub tabs: Vec<SavedTab>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowserConfig {
    #[serde(default = "default_home_url")]
    pub home_url: String,
    #[serde(default = "default_search_engine")]
    pub search_engine: String,
    #[serde(default = "default_theme")]
    pub theme: String,
    #[serde(default = "default_true")]
    pub sidebar_visible: bool,
    #[serde(default = "default_true")]
    pub block_autofocus: bool,
    #[serde(default = "default_true")]
    pub restore_session: bool,
    #[serde(default = "default_ui_zoom")]
    pub ui_zoom: f64,
    #[serde(default)]
    pub backup_paths: Vec<String>,
    #[serde(default)]
    pub agent_bridge: bool,
    #[serde(default = "default_true")]
    pub notifications_enabled: bool,
    #[serde(default = "default_true")]
    pub adblock_enabled: bool,
}

fn default_ui_zoom() -> f64 {
    1.0
}

fn default_home_url() -> String {
    "https://duckduckgo.com".to_string()
}

fn default_search_engine() -> String {
    "duckduckgo".to_string()
}

fn default_theme() -> String {
    "dark".to_string()
}

fn default_true() -> bool {
    true
}

impl Default for BrowserConfig {
    fn default() -> Self {
        Self {
            home_url: default_home_url(),
            search_engine: default_search_engine(),
            theme: default_theme(),
            sidebar_visible: true,
            block_autofocus: true,
            restore_session: true,
            ui_zoom: 1.0,
            backup_paths: Vec::new(),
            agent_bridge: false,
            notifications_enabled: true,
            adblock_enabled: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DownloadEntry {
    pub id: u64,
    pub filename: String,
    pub url: String,
    pub path: String,
    pub bytes: u64,
    pub status: String, // "downloading" | "done" | "error"
    #[serde(default)]
    pub error: Option<String>,
    pub created_at: u64,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct StoreData {
    #[serde(default)]
    pub config: BrowserConfig,
    #[serde(default)]
    pub session: SavedSession,
    #[serde(default)]
    pub bookmarks: Vec<Bookmark>,
    #[serde(default)]
    pub quickmarks: BTreeMap<String, Quickmark>,
    #[serde(default)]
    pub history: Vec<HistoryEntry>,
    #[serde(default)]
    pub downloads: Vec<DownloadEntry>,
}

#[derive(Debug, Clone)]
pub enum UndoItem {
    Bookmark(Bookmark),
    Quickmark(String, Quickmark),
    History(HistoryEntry),
    Download(DownloadEntry),
}

pub struct Store {
    path: PathBuf,
    pub data: StoreData,
    undo_stack: Vec<UndoItem>,
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn default_store_path() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home)
        .join(".config")
        .join("vim-browser")
        .join("data.json")
}

fn atomic_write(dest: &Path, content: &[u8]) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
    }
    let tmp = dest.with_extension(format!("sync.{}.tmp", std::process::id()));
    fs::write(&tmp, content).map_err(|e| format!("write failed: {e}"))?;
    if let Err(err) = fs::rename(&tmp, dest) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("rename failed: {err}"));
    }
    Ok(())
}

fn file_mtime_secs(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[derive(Debug, Clone)]
pub struct RestoreSummary {
    pub data_restored: bool,
    pub bookmarks_count: usize,
    pub quickmarks_count: usize,
    pub tabs_count: usize,
    pub otp_file: Option<PathBuf>,
    pub passwords_file: Option<PathBuf>,
}

impl Store {
    pub fn load() -> Self {
        let path = default_store_path();
        let mut data = fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<StoreData>(&s).ok())
            .unwrap_or_default();

        // Auto-pull newer synced state from configured Drive/cloud/local sync folders on startup
        // (enables seamless 2-Mac sync when both point to the same Google Drive / iCloud / Dropbox folder).
        let local_mtime = file_mtime_secs(&path);
        let local_paths = data.config.backup_paths.clone();
        let mut best_mtime = local_mtime;
        let mut newer_data: Option<StoreData> = None;
        for raw in &local_paths {
            if !is_backup_path_available(raw) {
                continue;
            }
            let candidate = expand_user_path(raw).join("vim-browser-data.json");
            let mtime = file_mtime_secs(&candidate);
            if mtime > best_mtime.saturating_add(2) {
                if let Ok(raw_json) = fs::read_to_string(&candidate) {
                    if let Ok(parsed) = serde_json::from_str::<StoreData>(&raw_json) {
                        best_mtime = mtime;
                        newer_data = Some(parsed);
                    }
                }
            }
        }
        let pulled_newer = newer_data.is_some();
        if let Some(mut synced) = newer_data {
            // Preserve the union of backup_paths so neither machine loses its local folder paths.
            for p in local_paths {
                if !synced.config.backup_paths.iter().any(|x| x == &p) {
                    synced.config.backup_paths.push(p);
                }
            }
            data = synced;
        }

        let store = Self {
            path,
            data,
            undo_stack: Vec::new(),
        };
        if pulled_newer {
            store.save_local_only();
        }
        store
    }

    fn save_local_only(&self) {
        if let Ok(json) = serde_json::to_string_pretty(&self.data) {
            let _ = atomic_write(&self.path, json.as_bytes());
        }
    }

    pub fn save(&self) {
        if let Ok(json) = serde_json::to_string_pretty(&self.data) {
            let bytes = json.as_bytes();
            let _ = atomic_write(&self.path, bytes);
            // Automatically mirror browser config, bookmarks, quickmarks, session & history
            // atomically to every currently available Sync/Backup folder.
            for p in &self.data.config.backup_paths {
                if is_backup_path_available(p) {
                    let dest = expand_user_path(p).join("vim-browser-data.json");
                    let _ = atomic_write(&dest, bytes);
                }
            }
        }
    }

    pub fn record_visit(&mut self, url: &str, title: &str) {
        if !url.starts_with("http://")
            && !url.starts_with("https://")
            && !url.starts_with("file://")
        {
            return;
        }
        let clean_title = if title.trim().is_empty() { url } else { title.trim() };
        let ts = now_secs();

        if let Some(existing) = self.data.history.iter_mut().find(|h| h.url == url) {
            existing.visits = existing.visits.saturating_add(1);
            existing.last_visited = ts;
            if !title.trim().is_empty() {
                existing.title = clean_title.to_string();
            }
        } else {
            self.data.history.push(HistoryEntry {
                url: url.to_string(),
                title: clean_title.to_string(),
                visits: 1,
                last_visited: ts,
            });
        }

        self.data
            .history
            .sort_by(|a, b| b.last_visited.cmp(&a.last_visited));
        if self.data.history.len() > MAX_HISTORY {
            self.data.history.truncate(MAX_HISTORY);
        }
        self.save();
    }

    pub fn add_bookmark(&mut self, url: &str, title: &str, folder: &str) -> bool {
        let clean_title = if title.trim().is_empty() { url } else { title.trim() };
        let clean_folder = folder.trim().to_string();

        if let Some(existing) = self.data.bookmarks.iter_mut().find(|b| b.url == url) {
            existing.title = clean_title.to_string();
            if !clean_folder.is_empty() {
                existing.folder = clean_folder;
            }
            self.save();
            return false;
        }

        self.data.bookmarks.insert(
            0,
            Bookmark {
                url: url.to_string(),
                title: clean_title.to_string(),
                folder: clean_folder,
                created_at: now_secs(),
            },
        );
        self.save();
        true
    }

    pub fn remove_bookmark(&mut self, url: &str) -> bool {
        if let Some(pos) = self.data.bookmarks.iter().position(|b| b.url == url) {
            let removed = self.data.bookmarks.remove(pos);
            self.push_undo(UndoItem::Bookmark(removed));
            self.save();
            return true;
        }
        false
    }

    pub fn set_quickmark(&mut self, key: &str, url: &str, title: &str) {
        let clean_title = if title.trim().is_empty() { url } else { title.trim() };
        self.data.quickmarks.insert(
            key.to_string(),
            Quickmark {
                url: url.to_string(),
                title: clean_title.to_string(),
            },
        );
        self.save();
    }

    pub fn remove_quickmark(&mut self, key: &str) -> bool {
        if let Some(removed) = self.data.quickmarks.remove(key) {
            self.push_undo(UndoItem::Quickmark(key.to_string(), removed));
            self.save();
            return true;
        }
        false
    }

    pub fn get_quickmark(&self, key: &str) -> Option<&Quickmark> {
        self.data.quickmarks.get(key)
    }

    pub fn remove_history(&mut self, url: &str) -> bool {
        if let Some(pos) = self.data.history.iter().position(|h| h.url == url) {
            let removed = self.data.history.remove(pos);
            self.push_undo(UndoItem::History(removed));
            self.save();
            return true;
        }
        false
    }

    fn push_undo(&mut self, item: UndoItem) {
        self.undo_stack.push(item);
        if self.undo_stack.len() > 50 {
            self.undo_stack.remove(0);
        }
    }

    pub fn undo_last(&mut self) -> Option<(&'static str, String)> {
        let item = self.undo_stack.pop()?;
        let res = match item {
            UndoItem::Bookmark(bm) => {
                let title = bm.title.clone();
                if !self.data.bookmarks.iter().any(|b| b.url == bm.url) {
                    self.data.bookmarks.insert(0, bm);
                }
                ("bookmarks", format!("Restored bookmark: {title}"))
            }
            UndoItem::Quickmark(key, qm) => {
                self.data.quickmarks.insert(key.clone(), qm);
                ("bookmarks", format!("Restored quickmark '{key}"))
            }
            UndoItem::History(h) => {
                let title = h.title.clone();
                if !self.data.history.iter().any(|x| x.url == h.url) {
                    self.data.history.insert(0, h);
                }
                ("history", format!("Restored history: {title}"))
            }
            UndoItem::Download(d) => {
                let name = d.filename.clone();
                if !self.data.downloads.iter().any(|x| x.id == d.id) {
                    self.data.downloads.insert(0, d);
                }
                ("downloads", format!("Restored download entry: {name}"))
            }
        };
        self.save();
        Some(res)
    }

    pub fn clear_history(&mut self) -> usize {
        let count = self.data.history.len();
        self.data.history.clear();
        self.save();
        count
    }

    pub fn update_config(&mut self, config: BrowserConfig) {
        self.data.config = config;
        self.save();
    }

    pub fn save_session(&mut self, session: SavedSession) {
        self.data.session = session;
        self.save();
    }

    pub fn add_download(&mut self, filename: String, url: String, path: String, status: &str) -> u64 {
        let id = self
            .data
            .downloads
            .iter()
            .map(|d| d.id)
            .max()
            .unwrap_or(0)
            + 1;
        self.data.downloads.insert(
            0,
            DownloadEntry {
                id,
                filename,
                url,
                path,
                bytes: 0,
                status: status.to_string(),
                error: None,
                created_at: now_secs(),
            },
        );
        if self.data.downloads.len() > 200 {
            self.data.downloads.truncate(200);
        }
        self.save();
        id
    }

    pub fn complete_download(
        &mut self,
        id: u64,
        path: Option<String>,
        filename: Option<String>,
        bytes: u64,
        err: Option<String>,
    ) {
        if let Some(d) = self.data.downloads.iter_mut().find(|d| d.id == id) {
            if let Some(p) = path {
                d.path = p;
            }
            if let Some(f) = filename {
                d.filename = f;
            }
            d.bytes = bytes;
            if let Some(e) = err {
                d.status = "error".to_string();
                d.error = Some(e);
            } else {
                d.status = "done".to_string();
                d.error = None;
            }
            self.save();
        }
    }

    pub fn complete_download_by_url(&mut self, url: &str, success: bool) -> Option<DownloadEntry> {
        let entry = self
            .data
            .downloads
            .iter_mut()
            .find(|d| d.url == url && d.status == "downloading")?;
        if success {
            entry.status = "done".to_string();
            if let Ok(meta) = fs::metadata(&entry.path) {
                entry.bytes = meta.len();
            }
        } else {
            entry.status = "error".to_string();
            entry.error = Some("download failed".to_string());
        }
        let cloned = entry.clone();
        self.save();
        Some(cloned)
    }

    pub fn remove_download(&mut self, id: u64) -> bool {
        if let Some(pos) = self.data.downloads.iter().position(|d| d.id == id) {
            let removed = self.data.downloads.remove(pos);
            self.push_undo(UndoItem::Download(removed));
            self.save();
            return true;
        }
        false
    }

    pub fn clear_downloads(&mut self) -> usize {
        let before = self.data.downloads.len();
        self.data.downloads.retain(|d| d.status == "downloading");
        let removed = before.saturating_sub(self.data.downloads.len());
        if removed > 0 {
            self.save();
        }
        removed
    }

    pub fn add_backup_path(&mut self, raw: &str) -> bool {
        let clean = raw.trim().to_string();
        if clean.is_empty() || self.data.config.backup_paths.iter().any(|p| p == &clean) {
            return false;
        }
        self.data.config.backup_paths.push(clean);
        self.save();
        true
    }

    pub fn remove_backup_path(&mut self, raw: &str) -> bool {
        let before = self.data.config.backup_paths.len();
        self.data.config.backup_paths.retain(|p| p != raw);
        if self.data.config.backup_paths.len() != before {
            self.save();
            return true;
        }
        false
    }

    pub fn backup_paths_status(&self) -> Vec<BackupPathStatus> {
        self.data
            .config
            .backup_paths
            .iter()
            .map(|p| BackupPathStatus {
                path: p.clone(),
                available: is_backup_path_available(p),
            })
            .collect()
    }

    /// Writes `vim-browser-data.json`, `vim-browser-otp-backup.txt`, and `vim-browser-passwords-backup.csv`
    /// into a single target folder.
    pub fn write_backup_to_path(
        &self,
        raw_path: &str,
        otp_lines: &str,
        pw_csv: &str,
    ) -> Result<String, String> {
        if !is_backup_path_available(raw_path) {
            return Err(format!("path not mounted/available: {raw_path}"));
        }
        let dir = expand_user_path(raw_path);
        fs::create_dir_all(&dir).map_err(|e| format!("mkdir failed ({raw_path}): {e}"))?;

        if let Ok(json) = serde_json::to_string_pretty(&self.data) {
            atomic_write(&dir.join("vim-browser-data.json"), json.as_bytes())
                .map_err(|e| format!("write data failed: {e}"))?;
        }
        if !otp_lines.trim().is_empty() {
            atomic_write(&dir.join("vim-browser-otp-backup.txt"), otp_lines.as_bytes())
                .map_err(|e| format!("write otp failed: {e}"))?;
        }
        if !pw_csv.trim().is_empty() {
            atomic_write(&dir.join("vim-browser-passwords-backup.csv"), pw_csv.as_bytes())
                .map_err(|e| format!("write passwords failed: {e}"))?;
        }
        Ok(dir.display().to_string())
    }

    /// Restores browser config, bookmarks, quickmarks, history, and session from a Sync/Backup folder,
    /// links that folder into `backup_paths`, and returns paths to optional OTP/Password backup files.
    pub fn restore_from_folder(&mut self, raw_path: &str) -> Result<RestoreSummary, String> {
        let clean = raw_path.trim().trim_end_matches('/').to_string();
        if clean.is_empty() {
            return Err("empty folder path".to_string());
        }
        let dir = expand_user_path(&clean);
        if !dir.is_dir() {
            return Err(format!("folder not found: {clean}"));
        }

        let data_file = dir.join("vim-browser-data.json");
        let otp_file = dir.join("vim-browser-otp-backup.txt");
        let pw_file = dir.join("vim-browser-passwords-backup.csv");

        let has_data = data_file.is_file();
        let has_otp = otp_file.is_file();
        let has_pw = pw_file.is_file();

        if !has_data && !has_otp && !has_pw {
            return Err(format!(
                "no VimBrowser backup files found in {clean} (expected vim-browser-data.json)"
            ));
        }

        let mut data_restored = false;
        if has_data {
            let raw = fs::read_to_string(&data_file)
                .map_err(|e| format!("failed to read vim-browser-data.json: {e}"))?;
            let mut restored: StoreData = serde_json::from_str(&raw)
                .map_err(|e| format!("invalid vim-browser-data.json: {e}"))?;
            // Keep any existing backup_paths + ensure this restored folder is linked for auto-sync.
            for p in &self.data.config.backup_paths {
                if !restored.config.backup_paths.iter().any(|x| x == p) {
                    restored.config.backup_paths.push(p.clone());
                }
            }
            if !restored.config.backup_paths.iter().any(|x| x == &clean) {
                restored.config.backup_paths.push(clean.clone());
            }
            self.data = restored;
            self.save_local_only();
            data_restored = true;
        } else if !self.data.config.backup_paths.iter().any(|x| x == &clean) {
            self.data.config.backup_paths.push(clean.clone());
            self.save_local_only();
        }

        Ok(RestoreSummary {
            data_restored,
            bookmarks_count: self.data.bookmarks.len(),
            quickmarks_count: self.data.quickmarks.len(),
            tabs_count: self.data.session.tabs.len(),
            otp_file: if has_otp { Some(otp_file) } else { None },
            passwords_file: if has_pw { Some(pw_file) } else { None },
        })
    }

    /// Runs backup across all currently available configured paths.
    pub fn backup_all_available(
        &self,
        otp_lines: &str,
        pw_csv: &str,
    ) -> (usize, usize, Vec<String>) {
        let mut ok_count = 0usize;
        let mut skipped = 0usize;
        let mut errors = Vec::new();
        for p in &self.data.config.backup_paths {
            if !is_backup_path_available(p) {
                skipped += 1;
                continue;
            }
            match self.write_backup_to_path(p, otp_lines, pw_csv) {
                Ok(_) => ok_count += 1,
                Err(e) => errors.push(e),
            }
        }
        (ok_count, skipped, errors)
    }

    pub fn path_display(&self) -> String {
        self.path.display().to_string()
    }

    /// Imports bookmarks from Google Chrome's Default profile on macOS.
    /// Checks `AccountBookmarks` (Chrome signed-in sync), `Bookmarks`, and `Bookmarks.bak`,
    /// deduplicating by URL so re-importing only adds new entries.
    pub fn import_chrome_bookmarks(&mut self) -> Result<usize, String> {
        let home = std::env::var("HOME").map_err(|_| "HOME not set".to_string())?;
        let profile_dir = PathBuf::from(home)
            .join("Library")
            .join("Application Support")
            .join("Google")
            .join("Chrome")
            .join("Default");

        let candidates = ["AccountBookmarks", "Bookmarks", "Bookmarks.bak"];
        let mut found_any = false;
        let mut total_added = 0usize;

        for name in candidates {
            let path = profile_dir.join(name);
            if path.exists() {
                found_any = true;
                if let Ok(added) = self.import_chrome_bookmarks_from(&path) {
                    total_added += added;
                }
            }
        }

        if !found_any {
            return Err(format!(
                "no Chrome bookmarks file found in {}",
                profile_dir.display()
            ));
        }

        Ok(total_added)
    }

    pub fn import_chrome_bookmarks_from(&mut self, path: &Path) -> Result<usize, String> {
        let content = fs::read_to_string(path)
            .map_err(|e| format!("could not read Chrome bookmarks ({}): {e}", path.display()))?;
        let root: serde_json::Value =
            serde_json::from_str(&content).map_err(|e| format!("invalid JSON: {e}"))?;

        let mut existing: HashSet<String> =
            self.data.bookmarks.iter().map(|b| b.url.clone()).collect();
        let mut added = 0usize;
        let ts = now_secs();

        if let Some(roots) = root.get("roots").and_then(|v| v.as_object()) {
            for (_root_key, node) in roots {
                collect_chrome_node(node, "", &mut existing, &mut self.data.bookmarks, &mut added, ts);
            }
        }

        if added > 0 {
            self.save();
        }
        Ok(added)
    }

    /// Imports recent browsing history from Google Chrome's Default profile on macOS.
    /// Copies the SQLite DB to a temporary file first so it works even while Chrome is running.
    pub fn import_chrome_history(&mut self) -> Result<usize, String> {
        let home = std::env::var("HOME").map_err(|_| "HOME not set".to_string())?;
        let src = PathBuf::from(home)
            .join("Library")
            .join("Application Support")
            .join("Google")
            .join("Chrome")
            .join("Default")
            .join("History");
        if !src.exists() {
            return Err(format!("Chrome History not found ({})", src.display()));
        }

        let tmp = std::env::temp_dir().join(format!("vim-browser-chrome-hist-{}.db", std::process::id()));
        fs::copy(&src, &tmp).map_err(|e| format!("failed to copy Chrome History: {e}"))?;

        let output = std::process::Command::new("sqlite3")
            .args([
                "-separator",
                "\t",
                tmp.to_str().unwrap_or(""),
                "SELECT url, replace(replace(title, char(9), ' '), char(10), ' '), visit_count FROM urls WHERE url LIKE 'http%' ORDER BY last_visit_time DESC LIMIT 500;",
            ])
            .output();
        let _ = fs::remove_file(&tmp);

        let output = output.map_err(|e| format!("sqlite3 failed: {e}"))?;
        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
        }

        let mut existing: HashSet<String> =
            self.data.history.iter().map(|h| h.url.clone()).collect();
        let mut added = 0usize;
        let ts = now_secs();

        let stdout = String::from_utf8_lossy(&output.stdout);
        for line in stdout.lines() {
            let mut parts = line.splitn(3, '\t');
            let (Some(url), Some(title), Some(visits_s)) = (parts.next(), parts.next(), parts.next())
            else {
                continue;
            };
            if (!url.starts_with("http://") && !url.starts_with("https://"))
                || !existing.insert(url.to_string())
            {
                continue;
            }
            let visits = visits_s.trim().parse::<u32>().unwrap_or(1).max(1);
            let clean_title = if title.trim().is_empty() { url } else { title.trim() };
            self.data.history.push(HistoryEntry {
                url: url.to_string(),
                title: clean_title.to_string(),
                visits,
                last_visited: ts.saturating_sub(added as u64),
            });
            added += 1;
        }

        if self.data.history.len() > MAX_HISTORY {
            self.data.history.truncate(MAX_HISTORY);
        }
        if added > 0 {
            self.save();
        }
        Ok(added)
    }
}

fn collect_chrome_node(
    node: &serde_json::Value,
    folder: &str,
    existing: &mut HashSet<String>,
    out: &mut Vec<Bookmark>,
    added: &mut usize,
    ts: u64,
) {
    let kind = node.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let name = node.get("name").and_then(|v| v.as_str()).unwrap_or("").trim();

    if kind == "url" {
        if let Some(url) = node.get("url").and_then(|v| v.as_str()) {
            if (url.starts_with("http://") || url.starts_with("https://"))
                && existing.insert(url.to_string())
            {
                out.push(Bookmark {
                    url: url.to_string(),
                    title: if name.is_empty() { url.to_string() } else { name.to_string() },
                    folder: folder.to_string(),
                    created_at: ts,
                });
                *added += 1;
            }
        }
        return;
    }

    let next_folder = if folder.is_empty() {
        name.to_string()
    } else if name.is_empty() {
        folder.to_string()
    } else {
        format!("{folder}/{name}")
    };

    if let Some(children) = node.get("children").and_then(|v| v.as_array()) {
        for child in children {
            collect_chrome_node(child, &next_folder, existing, out, added, ts);
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct BackupPathStatus {
    pub path: String,
    pub available: bool,
}

pub fn expand_user_path(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("~/") {
        let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
        PathBuf::from(home).join(rest)
    } else {
        PathBuf::from(trimmed)
    }
}

/// Checks if a backup destination is currently reachable:
/// - For external drives (`/Volumes/<DriveName>/...`), requires `/Volumes/<DriveName>` to be mounted.
/// - For local folders, requires the path or an existing parent directory to be present.
pub fn is_backup_path_available(raw: &str) -> bool {
    let p = expand_user_path(raw);
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix("/Volumes/") {
        if let Some(vol_name) = rest.split('/').next() {
            if !vol_name.is_empty() {
                return Path::new("/Volumes").join(vol_name).exists();
            }
        }
        return false;
    }
    p.exists() || p.parent().map(|par| par.exists()).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::{Store, StoreData};

    fn memory_store() -> Store {
        Store {
            path: std::env::temp_dir().join("vim-browser-test-nonexistent-dir/data.json"),
            data: StoreData::default(),
            undo_stack: Vec::new(),
        }
    }

    #[test]
    fn quickmarks_and_bookmarks_deduplicate() {
        let mut store = memory_store();
        assert!(store.add_bookmark("https://github.com", "GitHub", "dev"));
        assert!(!store.add_bookmark("https://github.com", "GitHub Updated", ""));
        assert_eq!(store.data.bookmarks.len(), 1);
        assert_eq!(store.data.bookmarks[0].title, "GitHub Updated");
        assert_eq!(store.data.bookmarks[0].folder, "dev");

        store.set_quickmark("g", "https://github.com", "GitHub");
        assert_eq!(
            store.get_quickmark("g").map(|q| q.url.as_str()),
            Some("https://github.com")
        );
    }

    #[test]
    fn imports_chrome_bookmarks_json() {
        let mut store = memory_store();
        let tmp = std::env::temp_dir().join("vim-browser-chrome-test.json");
        let sample = r#"{
            "roots": {
                "bookmark_bar": {
                    "type": "folder",
                    "name": "Bookmarks Bar",
                    "children": [
                        { "type": "url", "name": "Rust", "url": "https://www.rust-lang.org" },
                        {
                            "type": "folder",
                            "name": "Work",
                            "children": [
                                { "type": "url", "name": "Linear", "url": "https://linear.app" }
                            ]
                        }
                    ]
                }
            }
        }"#;
        std::fs::write(&tmp, sample).unwrap();
        let count = store.import_chrome_bookmarks_from(&tmp).unwrap();
        let _ = std::fs::remove_file(&tmp);
        assert_eq!(count, 2);
        assert_eq!(store.data.bookmarks[1].folder, "Bookmarks Bar/Work");
    }

    #[test]
    fn atomic_backup_and_restore_roundtrip() {
        let sync_dir = std::env::temp_dir().join(format!("vim-browser-sync-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sync_dir);
        std::fs::create_dir_all(&sync_dir).unwrap();
        let sync_str = sync_dir.display().to_string();

        let mut src = Store {
            path: sync_dir.join("local-src.json"),
            data: StoreData::default(),
            undo_stack: Vec::new(),
        };
        src.data.config.theme = "nord".to_string();
        src.data.config.ui_zoom = 1.2;
        src.add_bookmark("https://vimbrowser.com", "VimBrowser", "tools");
        src.set_quickmark("v", "https://vimbrowser.com", "VimBrowser");
        src.write_backup_to_path(&sync_str, "otpauth://totp/Test:a@b.com?secret=JBSWY3DPEHPK3PXP", "name,url,username,password\nSite,https://example.com,me,secret")
            .unwrap();

        let mut dst = Store {
            path: sync_dir.join("local-dst.json"),
            data: StoreData::default(),
            undo_stack: Vec::new(),
        };
        let summary = dst.restore_from_folder(&sync_str).unwrap();
        assert!(summary.data_restored);
        assert_eq!(summary.bookmarks_count, 1);
        assert_eq!(summary.quickmarks_count, 1);
        assert!(summary.otp_file.is_some());
        assert!(summary.passwords_file.is_some());
        assert_eq!(dst.data.config.theme, "nord");
        assert!((dst.data.config.ui_zoom - 1.2).abs() < 0.01);
        assert!(dst.data.config.backup_paths.iter().any(|p| p == &sync_str));

        let _ = std::fs::remove_dir_all(&sync_dir);
    }
}
