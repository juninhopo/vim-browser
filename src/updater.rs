use std::fs;
use std::io::Read;
use std::path::PathBuf;
use std::process::Command;

use serde::{Deserialize, Serialize};

pub const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");
const LATEST_RELEASE_API: &str = "https://api.github.com/repos/juninhopo/vim-browser/releases/latest";
const MAX_ARCHIVE_BYTES: u64 = 120 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
pub struct UpdateInfo {
    pub current: String,
    pub latest: String,
    pub update_available: bool,
    pub download_url: Option<String>,
    pub release_url: String,
}

#[derive(Debug, Deserialize)]
struct GhAsset {
    name: String,
    browser_download_url: String,
}

#[derive(Debug, Deserialize)]
struct GhRelease {
    tag_name: String,
    html_url: String,
    #[serde(default)]
    assets: Vec<GhAsset>,
}

fn parse_semver(s: &str) -> (u64, u64, u64) {
    let clean = s.trim().trim_start_matches('v');
    let mut parts = clean.split('.');
    let major = parts.next().and_then(|p| p.parse().ok()).unwrap_or(0);
    let minor = parts.next().and_then(|p| p.parse().ok()).unwrap_or(0);
    let patch = parts
        .next()
        .and_then(|p| p.split('-').next())
        .and_then(|p| p.parse().ok())
        .unwrap_or(0);
    (major, minor, patch)
}

pub fn is_newer(latest: &str, current: &str) -> bool {
    parse_semver(latest) > parse_semver(current)
}

pub fn check_for_updates() -> Result<UpdateInfo, String> {
    let resp = ureq::get(LATEST_RELEASE_API)
        .header("User-Agent", format!("vim-browser/{CURRENT_VERSION}"))
        .header("Accept", "application/vnd.github+json")
        .call()
        .map_err(|e| format!("GitHub check failed: {e}"))?;

    let body = resp
        .into_body()
        .read_to_string()
        .map_err(|e| format!("read failed: {e}"))?;
    let release: GhRelease =
        serde_json::from_str(&body).map_err(|e| format!("invalid release JSON: {e}"))?;

    let arch = std::env::consts::ARCH; // "aarch64" or "x86_64"
    let arch_alias = if arch == "aarch64" { "arm64" } else { arch };

    let download_url = release
        .assets
        .iter()
        .find(|a| {
            a.name.ends_with(".tar.gz")
                && (a.name.contains(arch_alias) || a.name.contains(arch))
        })
        .or_else(|| release.assets.iter().find(|a| a.name.ends_with(".tar.gz")))
        .map(|a| a.browser_download_url.clone());

    let latest = release.tag_name.trim_start_matches('v').to_string();
    let update_available = is_newer(&latest, CURRENT_VERSION);

    Ok(UpdateInfo {
        current: CURRENT_VERSION.to_string(),
        latest,
        update_available,
        download_url,
        release_url: release.html_url,
    })
}

/// Downloads the macOS `.tar.gz` bundle, atomically replaces `/Applications/VimBrowser.app`,
/// and spawns `open -n /Applications/VimBrowser.app`.
pub fn install_update(download_url: &str) -> Result<String, String> {
    if !download_url.starts_with("https://") {
        return Err("refusing non-HTTPS update URL".to_string());
    }

    let resp = ureq::get(download_url)
        .header("User-Agent", format!("vim-browser/{CURRENT_VERSION}"))
        .call()
        .map_err(|e| format!("download failed: {e}"))?;

    let mut bytes = Vec::new();
    resp.into_body()
        .into_reader()
        .take(MAX_ARCHIVE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("read archive failed: {e}"))?;

    if bytes.len() as u64 > MAX_ARCHIVE_BYTES {
        return Err("update archive too large".to_string());
    }

    let work_dir = std::env::temp_dir().join(format!("vim-browser-update-{}", std::process::id()));
    let _ = fs::remove_dir_all(&work_dir);
    fs::create_dir_all(&work_dir).map_err(|e| format!("mkdir failed: {e}"))?;

    let archive_path = work_dir.join("update.tar.gz");
    fs::write(&archive_path, &bytes).map_err(|e| format!("write archive failed: {e}"))?;

    let status = Command::new("tar")
        .args([
            "-xzf",
            archive_path.to_str().unwrap_or(""),
            "-C",
            work_dir.to_str().unwrap_or(""),
        ])
        .status()
        .map_err(|e| format!("tar failed: {e}"))?;
    if !status.success() {
        let _ = fs::remove_dir_all(&work_dir);
        return Err("failed to extract update archive".to_string());
    }

    let extracted_app = work_dir.join("VimBrowser.app");
    if !extracted_app.exists() {
        let _ = fs::remove_dir_all(&work_dir);
        return Err("archive did not contain VimBrowser.app".to_string());
    }

    let dest = PathBuf::from("/Applications/VimBrowser.app");
    let backup = PathBuf::from("/Applications/VimBrowser.app.old");
    let _ = fs::remove_dir_all(&backup);

    if dest.exists() {
        fs::rename(&dest, &backup)
            .map_err(|e| format!("failed to move existing app: {e}"))?;
    }

    if let Err(err) = fs::rename(&extracted_app, &dest) {
        // Fallback: copy across filesystems if /tmp and /Applications are on different mounts.
        let copy_ok = Command::new("cp")
            .args([
                "-R",
                extracted_app.to_str().unwrap_or(""),
                dest.to_str().unwrap_or(""),
            ])
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if !copy_ok {
            if backup.exists() {
                let _ = fs::rename(&backup, &dest);
            }
            let _ = fs::remove_dir_all(&work_dir);
            return Err(format!("failed to install app: {err}"));
        }
    }

    let _ = fs::remove_dir_all(&backup);
    let _ = fs::remove_dir_all(&work_dir);

    let _ = Command::new("open").args(["-n", dest.to_str().unwrap_or("")]).spawn();
    Ok("Updated /Applications/VimBrowser.app — relaunching!".to_string())
}

#[cfg(test)]
mod tests {
    use super::is_newer;

    #[test]
    fn compares_semver_versions() {
        assert!(is_newer("v0.2.0", "0.1.0"));
        assert!(is_newer("1.0.0", "0.9.9"));
        assert!(!is_newer("0.1.0", "0.1.0"));
        assert!(!is_newer("0.0.9", "0.1.0"));
    }
}
