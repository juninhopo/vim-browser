use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;

use base64::Engine as _;

const MAX_DOWNLOAD_BYTES: u64 = 250 * 1024 * 1024;
const USER_AGENT: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15";

pub fn downloads_dir() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
    let dir = PathBuf::from(home).join("Downloads");
    let _ = fs::create_dir_all(&dir);
    dir
}

pub fn sanitize_filename(raw: &str) -> String {
    let base = Path::new(raw)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("download");
    let cleaned: String = base
        .chars()
        .map(|c| match c {
            '/' | '\\' | '\0' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "download".to_string()
    } else {
        trimmed.chars().take(160).collect()
    }
}

pub fn unique_path_in(dir: &Path, filename: &str) -> PathBuf {
    let clean = sanitize_filename(filename);
    let candidate = dir.join(&clean);
    if !candidate.exists() {
        return candidate;
    }

    let path = Path::new(&clean);
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("download");
    let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");

    for i in 1..1000 {
        let next_name = if ext.is_empty() {
            format!("{stem} ({i})")
        } else {
            format!("{stem} ({i}).{ext}")
        };
        let next = dir.join(next_name);
        if !next.exists() {
            return next;
        }
    }
    dir.join(format!("{stem}-{}", std::process::id()))
}

pub fn unique_download_path(filename: &str) -> PathBuf {
    unique_path_in(&downloads_dir(), filename)
}

pub fn filename_from_url(url: &str, fallback_ext: &str) -> String {
    let no_query = url.split(&['?', '#'][..]).next().unwrap_or(url);
    let last_seg = no_query.rsplit('/').next().unwrap_or("");
    let clean = sanitize_filename(last_seg);
    if clean == "download" || !clean.contains('.') {
        if fallback_ext.is_empty() {
            clean
        } else {
            format!("{clean}.{fallback_ext}")
        }
    } else {
        clean
    }
}

fn ext_from_content_type(ct: &str) -> &'static str {
    let lower = ct.to_lowercase();
    if lower.contains("image/png") {
        "png"
    } else if lower.contains("image/jpeg") || lower.contains("image/jpg") {
        "jpg"
    } else if lower.contains("image/webp") {
        "webp"
    } else if lower.contains("image/gif") {
        "gif"
    } else if lower.contains("image/svg") {
        "svg"
    } else if lower.contains("application/pdf") {
        "pdf"
    } else if lower.contains("application/zip") {
        "zip"
    } else if lower.contains("application/gzip") {
        "tar.gz"
    } else {
        ""
    }
}

pub fn download_url_to_disk(url: &str, referer: Option<&str>) -> Result<(PathBuf, u64), String> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("only http/https URLs are supported".to_string());
    }

    let mut req = ureq::get(url).header("User-Agent", USER_AGENT);
    if let Some(r) = referer {
        if !r.is_empty() {
            req = req.header("Referer", r);
        }
    }

    let resp = req.call().map_err(|e| format!("download failed: {e}"))?;
    let ct = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let fallback_ext = ext_from_content_type(&ct);

    let mut bytes = Vec::new();
    resp.into_body()
        .into_reader()
        .take(MAX_DOWNLOAD_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("read failed: {e}"))?;

    if bytes.len() as u64 > MAX_DOWNLOAD_BYTES {
        return Err("file exceeds 250 MB limit".to_string());
    }

    let name = filename_from_url(url, fallback_ext);
    let dest = unique_download_path(&name);
    fs::write(&dest, &bytes).map_err(|e| format!("write failed: {e}"))?;
    Ok((dest, bytes.len() as u64))
}

pub fn save_data_url_to_disk(data_url: &str) -> Result<(PathBuf, u64), String> {
    let (header, encoded) = data_url
        .split_once(',')
        .ok_or_else(|| "invalid data URL".to_string())?;
    let ext = ext_from_content_type(header);
    let ext = if ext.is_empty() { "png" } else { ext };

    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded.trim())
        .map_err(|e| format!("base64 decode failed: {e}"))?;

    let dest = unique_download_path(&format!("image.{ext}"));
    fs::write(&dest, &bytes).map_err(|e| format!("write failed: {e}"))?;
    Ok((dest, bytes.len() as u64))
}

pub fn open_file(path: &str) {
    let _ = Command::new("open").arg(path).spawn();
}

pub fn reveal_in_finder(path: &str) {
    let _ = Command::new("open").args(["-R", path]).spawn();
}

pub fn format_bytes(bytes: u64) -> String {
    if bytes >= 1024 * 1024 {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    } else if bytes >= 1024 {
        format!("{:.0} KB", bytes as f64 / 1024.0)
    } else {
        format!("{bytes} B")
    }
}

#[cfg(test)]
mod tests {
    use super::{filename_from_url, sanitize_filename};

    #[test]
    fn sanitizes_and_extracts_filenames() {
        assert_eq!(sanitize_filename("../../evil:file?.png"), "evil_file_.png");
        assert_eq!(
            filename_from_url("https://example.com/img/cat.webp?w=800", "png"),
            "cat.webp"
        );
        assert_eq!(
            filename_from_url("https://example.com/photo", "jpg"),
            "photo.jpg"
        );
    }
}
