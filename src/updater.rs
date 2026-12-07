use std::fs;
use std::io::Read;
use std::path::PathBuf;
use std::process::Command;

use serde::Serialize;

pub const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");
const LATEST_RELEASE_WEB: &str = "https://github.com/juninhopo/vim-browser/releases/latest";
const MAX_ARCHIVE_BYTES: u64 = 120 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
pub struct UpdateInfo {
    pub current: String,
    pub latest: String,
    pub update_available: bool,
    pub download_url: Option<String>,
    pub release_url: String,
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

/// Checks the latest release via GitHub's web redirect (`releases/latest -> releases/tag/vX.Y.Z`)
/// instead of `api.github.com`, avoiding GitHub's 60 req/hour unauthenticated API rate limit (403).
pub fn check_for_updates() -> Result<UpdateInfo, String> {
    let agent = ureq::Agent::config_builder()
        .max_redirects(0)
        .http_status_as_error(false)
        .build()
        .new_agent();

    let resp = agent
        .head(LATEST_RELEASE_WEB)
        .header("User-Agent", format!("vim-browser/{CURRENT_VERSION}"))
        .call()
        .map_err(|e| format!("GitHub check failed: {e}"))?;

    let location = resp
        .headers()
        .get("location")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| format!("no release redirect found (HTTP {})", resp.status()))?
        .to_string();

    let tag = location
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty() && *s != "releases")
        .ok_or_else(|| format!("could not parse release tag from {location}"))?;

    let latest = tag.trim_start_matches('v').to_string();
    let arch = if std::env::consts::ARCH == "aarch64" {
        "arm64"
    } else {
        std::env::consts::ARCH
    };
    let download_url = Some(format!(
        "https://github.com/juninhopo/vim-browser/releases/download/{tag}/VimBrowser-macos-{arch}.tar.gz"
    ));

    let update_available = is_newer(&latest, CURRENT_VERSION);

    Ok(UpdateInfo {
        current: CURRENT_VERSION.to_string(),
        latest,
        update_available,
        download_url,
        release_url: location,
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
