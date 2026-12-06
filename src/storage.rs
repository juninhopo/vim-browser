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

pub struct Store {
    path: PathBuf,
    pub data: StoreData,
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

impl Store {
    pub fn load() -> Self {
        let path = default_store_path();
        let data = fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<StoreData>(&s).ok())
            .unwrap_or_default();
        Self { path, data }
    }

    pub fn save(&self) {
        if let Some(parent) = self.path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(&self.data) {
            let _ = fs::write(&self.path, json);
        }
    }

    pub fn record_visit(&mut self, url: &str, title: &str) {
        if !url.starts_with("http://") && !url.starts_with("https://") {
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
        let before = self.data.bookmarks.len();
        self.data.bookmarks.retain(|b| b.url != url);
        if self.data.bookmarks.len() != before {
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
        if self.data.quickmarks.remove(key).is_some() {
            self.save();
            return true;
        }
        false
    }

    pub fn get_quickmark(&self, key: &str) -> Option<&Quickmark> {
        self.data.quickmarks.get(key)
    }

    pub fn remove_history(&mut self, url: &str) -> bool {
        let before = self.data.history.len();
        self.data.history.retain(|h| h.url != url);
        if self.data.history.len() != before {
            self.save();
            return true;
        }
        false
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
        let before = self.data.downloads.len();
        self.data.downloads.retain(|d| d.id != id);
        if self.data.downloads.len() != before {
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

#[cfg(test)]
mod tests {
    use super::{Store, StoreData};

    fn memory_store() -> Store {
        Store {
            path: std::env::temp_dir().join("vim-browser-test-nonexistent-dir/data.json"),
            data: StoreData::default(),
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
}
