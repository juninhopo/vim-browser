use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::Path;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

const KEYCHAIN_SERVICE: &str = "com.juninhopo.vim-browser.passwords";
const KEYCHAIN_ACCOUNT: &str = "vim-browser-passwords-vault";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PasswordEntry {
    pub id: u64,
    pub title: String,
    pub url: String,
    pub username: String,
    pub password: String,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct PasswordSummary {
    pub id: u64,
    pub title: String,
    pub url: String,
    pub username: String,
    pub password_len: usize,
}

pub struct PasswordVault {
    pub entries: Vec<PasswordEntry>,
    undo_stack: Vec<PasswordEntry>,
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

impl PasswordVault {
    pub fn load() -> Self {
        let entries = keychain_read()
            .and_then(|json| serde_json::from_str::<Vec<PasswordEntry>>(&json).ok())
            .unwrap_or_default();
        Self {
            entries,
            undo_stack: Vec::new(),
        }
    }

    pub fn save(&self) -> Result<(), String> {
        let json = serde_json::to_string(&self.entries).map_err(|e| e.to_string())?;
        keychain_write(&json)
    }

    fn next_id(&self) -> u64 {
        self.entries.iter().map(|e| e.id).max().unwrap_or(0) + 1
    }

    pub fn summaries(&self) -> Vec<PasswordSummary> {
        self.entries
            .iter()
            .map(|e| PasswordSummary {
                id: e.id,
                title: e.title.clone(),
                url: e.url.clone(),
                username: e.username.clone(),
                password_len: e.password.chars().count(),
            })
            .collect()
    }

    pub fn get(&self, id: u64) -> Option<&PasswordEntry> {
        self.entries.iter().find(|e| e.id == id)
    }

    pub fn add(
        &mut self,
        title: &str,
        url: &str,
        username: &str,
        password: &str,
        notes: &str,
    ) -> Result<u64, String> {
        if password.is_empty() {
            return Err("password cannot be empty".to_string());
        }
        let clean_url = url.trim().to_string();
        let clean_title = if title.trim().is_empty() {
            if !clean_url.is_empty() {
                clean_url.clone()
            } else {
                username.trim().to_string()
            }
        } else {
            title.trim().to_string()
        };

        let id = self.next_id();
        self.entries.insert(
            0,
            PasswordEntry {
                id,
                title: clean_title,
                url: clean_url,
                username: username.trim().to_string(),
                password: password.to_string(),
                notes: notes.trim().to_string(),
                updated_at: now_secs(),
            },
        );
        self.save()?;
        Ok(id)
    }

    pub fn update(
        &mut self,
        id: u64,
        title: &str,
        url: &str,
        username: &str,
        password: &str,
        notes: &str,
    ) -> Result<bool, String> {
        if password.is_empty() {
            return Err("password cannot be empty".to_string());
        }
        let Some(entry) = self.entries.iter_mut().find(|e| e.id == id) else {
            return Ok(false);
        };
        entry.title = if title.trim().is_empty() {
            url.trim().to_string()
        } else {
            title.trim().to_string()
        };
        entry.url = url.trim().to_string();
        entry.username = username.trim().to_string();
        entry.password = password.to_string();
        entry.notes = notes.trim().to_string();
        entry.updated_at = now_secs();
        self.save()?;
        Ok(true)
    }

    pub fn remove(&mut self, id: u64) -> Result<bool, String> {
        if let Some(pos) = self.entries.iter().position(|e| e.id == id) {
            let removed = self.entries.remove(pos);
            self.undo_stack.push(removed);
            if self.undo_stack.len() > 30 {
                self.undo_stack.remove(0);
            }
            self.save()?;
            return Ok(true);
        }
        Ok(false)
    }

    pub fn undo_remove(&mut self) -> Result<Option<String>, String> {
        let Some(entry) = self.undo_stack.pop() else {
            return Ok(None);
        };
        let label = entry.title.clone();
        self.entries.insert(0, entry);
        self.save()?;
        Ok(Some(label))
    }

    pub fn to_csv(&self) -> String {
        let mut out = String::from("name,url,username,password,note\n");
        for e in &self.entries {
            out.push_str(&format!(
                "{},{},{},{},{}\n",
                csv_escape(&e.title),
                csv_escape(&e.url),
                csv_escape(&e.username),
                csv_escape(&e.password),
                csv_escape(&e.notes),
            ));
        }
        out
    }

    pub fn export_csv_to_downloads(&self) -> Result<(String, usize), String> {
        if self.entries.is_empty() {
            return Err("no passwords to export".to_string());
        }
        let dest = crate::downloads::unique_download_path("vim-browser-passwords-backup.csv");
        fs::write(&dest, self.to_csv()).map_err(|e| format!("write failed: {e}"))?;
        Ok((dest.display().to_string(), self.entries.len()))
    }

    /// Imports logins from a Chrome or 1Password CSV file path or pasted CSV text.
    /// Deduplicates by `(url, username)` so re-importing only adds new logins.
    pub fn import_csv_or_file(&mut self, raw: &str) -> Result<usize, String> {
        let trimmed = raw.trim();
        let expanded = if let Some(rest) = trimmed.strip_prefix("~/") {
            let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
            format!("{home}/{rest}")
        } else {
            trimmed.to_string()
        };

        let content = if !expanded.contains('\n') && Path::new(&expanded).is_file() {
            fs::read_to_string(&expanded).map_err(|e| format!("failed to read CSV: {e}"))?
        } else {
            trimmed.to_string()
        };

        let rows = parse_csv(&content);
        if rows.len() < 2 {
            return Err("CSV must have a header row and at least one login".to_string());
        }

        let headers: Vec<String> = rows[0].iter().map(|h| h.trim().to_lowercase()).collect();
        let col = |names: &[&str]| -> Option<usize> {
            headers
                .iter()
                .position(|h| names.iter().any(|n| h == n))
        };

        let title_col = col(&["name", "title"]);
        let url_col = col(&["url", "website", "login_uri"]);
        let user_col = col(&["username", "login_username", "email"]);
        let pass_col = col(&["password", "login_password"])
            .ok_or_else(|| "CSV missing 'password' column".to_string())?;
        let note_col = col(&["note", "notes"]);

        let mut existing: HashSet<(String, String)> = self
            .entries
            .iter()
            .map(|e| (e.url.to_lowercase(), e.username.to_lowercase()))
            .collect();

        let mut added = 0usize;
        let ts = now_secs();
        for row in &rows[1..] {
            let password = row.get(pass_col).cloned().unwrap_or_default();
            if password.is_empty() {
                continue;
            }
            let url = url_col
                .and_then(|i| row.get(i))
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
            let username = user_col
                .and_then(|i| row.get(i))
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
            let title = title_col
                .and_then(|i| row.get(i))
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| {
                    if !url.is_empty() {
                        url.clone()
                    } else {
                        username.clone()
                    }
                });
            let notes = note_col
                .and_then(|i| row.get(i))
                .map(|s| s.trim().to_string())
                .unwrap_or_default();

            let key = (url.to_lowercase(), username.to_lowercase());
            if existing.insert(key) {
                let id = self.next_id();
                self.entries.push(PasswordEntry {
                    id,
                    title,
                    url,
                    username,
                    password,
                    notes,
                    updated_at: ts,
                });
                added += 1;
            }
        }

        if added > 0 {
            self.save()?;
        }
        Ok(added)
    }
}

pub fn generate_strong_password(len: usize) -> String {
    const CHARSET: &[u8] =
        b"ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*-_+=";
    let mut buf = vec![0u8; len.max(12)];
    if let Ok(mut f) = fs::File::open("/dev/urandom") {
        let _ = f.read_exact(&mut buf);
    }
    buf.into_iter()
        .map(|b| CHARSET[(b as usize) % CHARSET.len()] as char)
        .collect()
}

fn csv_escape(s: &str) -> String {
    if s.contains(',') || s.contains('"') || s.contains('\n') || s.contains('\r') {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s.to_string()
    }
}

fn parse_csv(input: &str) -> Vec<Vec<String>> {
    let mut rows = Vec::new();
    let mut row = Vec::new();
    let mut field = String::new();
    let mut in_quotes = false;
    let mut chars = input.chars().peekable();

    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    field.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                field.push(c);
            }
        } else {
            match c {
                '"' => in_quotes = true,
                ',' => {
                    row.push(std::mem::take(&mut field));
                }
                '\n' => {
                    row.push(std::mem::take(&mut field));
                    if row.iter().any(|f| !f.trim().is_empty()) {
                        rows.push(std::mem::take(&mut row));
                    } else {
                        row.clear();
                    }
                }
                '\r' => {}
                _ => field.push(c),
            }
        }
    }
    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        if row.iter().any(|f| !f.trim().is_empty()) {
            rows.push(row);
        }
    }
    rows
}

fn keychain_read() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let out = Command::new("security")
            .args([
                "find-generic-password",
                "-a",
                KEYCHAIN_ACCOUNT,
                "-s",
                KEYCHAIN_SERVICE,
                "-w",
            ])
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if s.is_empty() { None } else { Some(s) }
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

fn keychain_write(payload: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let status = Command::new("security")
            .args([
                "add-generic-password",
                "-U",
                "-a",
                KEYCHAIN_ACCOUNT,
                "-s",
                KEYCHAIN_SERVICE,
                "-w",
                payload,
            ])
            .status()
            .map_err(|e| format!("keychain command failed: {e}"))?;
        if status.success() {
            Ok(())
        } else {
            Err("macOS Keychain refused write".to_string())
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = payload;
        Err("Keychain storage is only supported on macOS".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::{generate_strong_password, parse_csv};

    #[test]
    fn parses_chrome_and_1password_csv() {
        let csv = "name,url,username,password,note\nGitHub,https://github.com,juninhopo,\"s3cr,et\"\"1\",dev\n";
        let rows = parse_csv(csv);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1][0], "GitHub");
        assert_eq!(rows[1][3], "s3cr,et\"1");
    }

    #[test]
    fn generates_strong_password() {
        let pw = generate_strong_password(20);
        assert_eq!(pw.len(), 20);
    }
}
