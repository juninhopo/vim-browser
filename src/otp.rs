use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use qrcode::{QrCode, render::svg};
use serde::{Deserialize, Serialize};

const KEYCHAIN_SERVICE: &str = "com.juninhopo.vim-browser.otp";
const KEYCHAIN_ACCOUNT: &str = "vim-browser-otp-vault";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OtpAccount {
    pub id: u64,
    pub issuer: String,
    pub account: String,
    pub secret: String, // normalized uppercase base32
    #[serde(default = "default_digits")]
    pub digits: u32,
    #[serde(default = "default_period")]
    pub period: u64,
}

fn default_digits() -> u32 {
    6
}

fn default_period() -> u64 {
    30
}

#[derive(Debug, Clone, Serialize)]
pub struct OtpLiveEntry {
    pub id: u64,
    pub issuer: String,
    pub account: String,
    pub code: String,
    pub remaining: u64,
    pub period: u64,
    pub uri: String,
}

impl OtpAccount {
    pub fn to_otpauth_uri(&self) -> String {
        let label = if self.issuer.is_empty() {
            url_encode(&self.account)
        } else if self.account.is_empty() {
            url_encode(&self.issuer)
        } else {
            format!("{}:{}", url_encode(&self.issuer), url_encode(&self.account))
        };
        let mut uri = format!("otpauth://totp/{label}?secret={}", self.secret);
        if !self.issuer.is_empty() {
            uri.push_str(&format!("&issuer={}", url_encode(&self.issuer)));
        }
        if self.digits != 6 {
            uri.push_str(&format!("&digits={}", self.digits));
        }
        if self.period != 30 {
            uri.push_str(&format!("&period={}", self.period));
        }
        uri
    }

    pub fn qr_svg(&self) -> Result<String, String> {
        let uri = self.to_otpauth_uri();
        let code = QrCode::new(uri.as_bytes()).map_err(|e| format!("QR error: {e}"))?;
        let svg_str = code
            .render::<svg::Color>()
            .min_dimensions(240, 240)
            .dark_color(svg::Color("#0f172a"))
            .light_color(svg::Color("#ffffff"))
            .build();
        Ok(svg_str)
    }

    pub fn generate_live(&self, now_secs: u64) -> Option<OtpLiveEntry> {
        let period = self.period.max(1);
        let digits = self.digits.clamp(6, 8);
        let code = totp_code(&self.secret, now_secs, period, digits)?;
        let remaining = period - (now_secs % period);
        Some(OtpLiveEntry {
            id: self.id,
            issuer: self.issuer.clone(),
            account: self.account.clone(),
            code,
            remaining,
            period,
            uri: self.to_otpauth_uri(),
        })
    }
}

pub struct OtpVault {
    pub accounts: Vec<OtpAccount>,
    undo_stack: Vec<OtpAccount>,
}

impl OtpVault {
    pub fn load() -> Self {
        let accounts = keychain_read()
            .and_then(|json| serde_json::from_str::<Vec<OtpAccount>>(&json).ok())
            .unwrap_or_default();
        Self {
            accounts,
            undo_stack: Vec::new(),
        }
    }

    pub fn save(&self) -> Result<(), String> {
        let json = serde_json::to_string(&self.accounts).map_err(|e| e.to_string())?;
        keychain_write(&json)
    }

    fn next_id(&self) -> u64 {
        self.accounts.iter().map(|a| a.id).max().unwrap_or(0) + 1
    }

    pub fn add_manual(
        &mut self,
        issuer: &str,
        account: &str,
        secret: &str,
    ) -> Result<bool, String> {
        let clean_secret = normalize_secret(secret)?;
        if self.accounts.iter().any(|a| a.secret == clean_secret) {
            return Ok(false);
        }
        let id = self.next_id();
        self.accounts.push(OtpAccount {
            id,
            issuer: issuer.trim().to_string(),
            account: account.trim().to_string(),
            secret: clean_secret,
            digits: 6,
            period: 30,
        });
        self.save()?;
        Ok(true)
    }

    pub fn update(&mut self, id: u64, issuer: &str, account: &str) -> Result<bool, String> {
        let Some(acc) = self.accounts.iter_mut().find(|a| a.id == id) else {
            return Ok(false);
        };
        let clean_issuer = issuer.trim();
        let clean_account = account.trim();
        if clean_issuer.is_empty() && clean_account.is_empty() {
            return Err("name or account cannot both be empty".to_string());
        }
        acc.issuer = clean_issuer.to_string();
        acc.account = clean_account.to_string();
        self.save()?;
        Ok(true)
    }

    pub fn remove(&mut self, id: u64) -> Result<bool, String> {
        if let Some(pos) = self.accounts.iter().position(|a| a.id == id) {
            let removed = self.accounts.remove(pos);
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
        let Some(acc) = self.undo_stack.pop() else {
            return Ok(None);
        };
        let label = if acc.issuer.is_empty() {
            acc.account.clone()
        } else {
            acc.issuer.clone()
        };
        if !self.accounts.iter().any(|a| a.secret == acc.secret) {
            self.accounts.push(acc);
            self.save()?;
        }
        Ok(Some(label))
    }

    pub fn live_entries(&self) -> Vec<OtpLiveEntry> {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        self.accounts
            .iter()
            .filter_map(|a| a.generate_live(now))
            .collect()
    }

    pub fn qr_svg_for(&self, id: u64) -> Result<(String, String, String), String> {
        let acc = self
            .accounts
            .iter()
            .find(|a| a.id == id)
            .ok_or_else(|| "OTP account not found".to_string())?;
        let svg = acc.qr_svg()?;
        let title = if acc.issuer.is_empty() {
            acc.account.clone()
        } else if acc.account.is_empty() {
            acc.issuer.clone()
        } else {
            format!("{} — {}", acc.issuer, acc.account)
        };
        Ok((title, acc.to_otpauth_uri(), svg))
    }

    /// Imports from either a file path or raw text containing:
    /// - `otpauth://totp/...` lines (Authenticator.cc `.txt` export)
    /// - Authenticator.cc JSON backup (object map or array of `{ issuer, account, secret }`)
    pub fn import_text_or_file(&mut self, raw: &str) -> Result<usize, String> {
        let trimmed = raw.trim();
        let expanded = if let Some(rest) = trimmed.strip_prefix("~/") {
            let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
            format!("{home}/{rest}")
        } else {
            trimmed.to_string()
        };

        let content = if !expanded.contains('\n') && Path::new(&expanded).is_file() {
            fs::read_to_string(&expanded).map_err(|e| format!("failed to read file: {e}"))?
        } else {
            trimmed.to_string()
        };

        let parsed = parse_import_payload(&content)?;
        if parsed.is_empty() {
            return Err("no valid OTP entries found".to_string());
        }

        let mut existing: HashSet<String> =
            self.accounts.iter().map(|a| a.secret.clone()).collect();
        let mut added = 0usize;

        for mut item in parsed {
            if existing.insert(item.secret.clone()) {
                item.id = self.next_id();
                self.accounts.push(item);
                added += 1;
            }
        }

        if added > 0 {
            self.save()?;
        }
        Ok(added)
    }

    /// Exports all accounts to `~/Downloads/vim-browser-otp-backup.txt` as standard `otpauth://` lines.
    pub fn export_backup_to_downloads(&self) -> Result<(String, usize), String> {
        if self.accounts.is_empty() {
            return Err("no OTP accounts to export".to_string());
        }
        let lines: Vec<String> = self.accounts.iter().map(|a| a.to_otpauth_uri()).collect();
        let dest = crate::downloads::unique_download_path("vim-browser-otp-backup.txt");
        fs::write(&dest, lines.join("\n") + "\n").map_err(|e| format!("write failed: {e}"))?;
        Ok((dest.display().to_string(), self.accounts.len()))
    }
}

/// Decodes a QR code from raw image bytes (PNG/JPEG/WebP/GIF) and returns the decoded text.
pub fn decode_qr_from_bytes(bytes: &[u8]) -> Result<String, String> {
    let img = image::load_from_memory(bytes)
        .map_err(|e| format!("could not decode image: {e}"))?;
    let gray = img.to_luma8();
    let mut prepared = rqrr::PreparedImage::prepare(gray);
    let grids = prepared.detect_grids();
    for grid in grids {
        if let Ok((_meta, content)) = grid.decode() {
            if !content.trim().is_empty() {
                return Ok(content);
            }
        }
    }
    Err("no QR code detected in image".to_string())
}

pub fn decode_qr_from_data_url(data_url: &str) -> Result<String, String> {
    use base64::Engine as _;
    let (_, encoded) = data_url
        .split_once(',')
        .ok_or_else(|| "invalid data URL".to_string())?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded.trim())
        .map_err(|e| format!("base64 decode failed: {e}"))?;
    decode_qr_from_bytes(&bytes)
}

pub fn decode_qr_from_url(url: &str, referer: Option<&str>) -> Result<String, String> {
    use std::io::Read;
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("only http/https QR image URLs are supported".to_string());
    }
    let mut req = ureq::get(url).header(
        "User-Agent",
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15",
    );
    if let Some(r) = referer {
        if !r.is_empty() {
            req = req.header("Referer", r);
        }
    }
    let resp = req.call().map_err(|e| format!("QR download failed: {e}"))?;
    let mut bytes = Vec::new();
    resp.into_body()
        .into_reader()
        .take(15 * 1024 * 1024)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("read failed: {e}"))?;
    decode_qr_from_bytes(&bytes)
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

pub fn normalize_secret(raw: &str) -> Result<String, String> {
    let clean: String = raw
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-' && *c != '=')
        .map(|c| c.to_ascii_uppercase())
        .collect();
    if clean.len() < 8 {
        return Err("secret is too short".to_string());
    }
    base32_decode(&clean).ok_or_else(|| "invalid Base32 secret".to_string())?;
    Ok(clean)
}

pub fn parse_import_payload(content: &str) -> Result<Vec<OtpAccount>, String> {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    // 1. Try JSON format (Authenticator.cc JSON object map or array).
    if trimmed.starts_with('{') || trimmed.starts_with('[') {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
            let mut out = Vec::new();
            let mut collect_obj = |obj: &serde_json::Map<String, serde_json::Value>| {
                if let Some(secret_s) = obj.get("secret").and_then(|v| v.as_str()) {
                    if let Ok(secret) = normalize_secret(secret_s) {
                        let issuer = obj
                            .get("issuer")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .trim()
                            .to_string();
                        let account = obj
                            .get("account")
                            .or_else(|| obj.get("name"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .trim()
                            .to_string();
                        let digits = obj.get("digits").and_then(|v| v.as_u64()).unwrap_or(6) as u32;
                        let period = obj.get("period").and_then(|v| v.as_u64()).unwrap_or(30);
                        out.push(OtpAccount {
                            id: 0,
                            issuer,
                            account,
                            secret,
                            digits: digits.clamp(6, 8),
                            period: period.max(10),
                        });
                    }
                }
            };
            if let Some(arr) = val.as_array() {
                for item in arr {
                    if let Some(obj) = item.as_object() {
                        collect_obj(obj);
                    }
                }
            } else if let Some(map) = val.as_object() {
                if map.contains_key("secret") {
                    collect_obj(map);
                } else {
                    for (_k, v) in map {
                        if let Some(obj) = v.as_object() {
                            collect_obj(obj);
                        }
                    }
                }
            }
            if !out.is_empty() {
                return Ok(out);
            }
        }
    }

    // 2. Parse `otpauth://totp/...` lines (Authenticator.cc `.txt` export).
    let mut out = Vec::new();
    for line in trimmed.lines() {
        let l = line.trim();
        if let Some(acc) = parse_otpauth_uri(l) {
            out.push(acc);
        }
    }
    Ok(out)
}

pub fn parse_otpauth_uri(uri: &str) -> Option<OtpAccount> {
    let rest = uri.strip_prefix("otpauth://totp/")?;
    let (raw_label, query) = rest.split_once('?')?;
    let decoded_label = url_decode(raw_label);
    let (label_issuer, label_account) = match decoded_label.split_once(':') {
        Some((iss, acc)) => (iss.trim().to_string(), acc.trim().to_string()),
        None => (String::new(), decoded_label.trim().to_string()),
    };

    let mut secret = None;
    let mut issuer = label_issuer;
    let mut digits = 6u32;
    let mut period = 30u64;

    for pair in query.split('&') {
        let Some((k, v)) = pair.split_once('=') else {
            continue;
        };
        let val = url_decode(v);
        match k.to_lowercase().as_str() {
            "secret" => secret = normalize_secret(&val).ok(),
            "issuer" => {
                if !val.trim().is_empty() {
                    issuer = val.trim().to_string();
                }
            }
            "digits" => {
                if let Ok(d) = val.parse::<u32>() {
                    digits = d.clamp(6, 8);
                }
            }
            "period" => {
                if let Ok(p) = val.parse::<u64>() {
                    period = p.max(10);
                }
            }
            _ => {}
        }
    }

    let secret = secret?;
    Some(OtpAccount {
        id: 0,
        issuer,
        account: label_account,
        secret,
        digits,
        period,
    })
}

fn url_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn url_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

// -------------------- PURE RUST RFC 6238 TOTP (HMAC-SHA1 + BASE32) --------------------

fn base32_decode(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut buffer: u32 = 0;
    let mut bits: u32 = 0;

    for ch in input.chars() {
        if ch == '=' || ch.is_whitespace() || ch == '-' {
            continue;
        }
        let val = match ch.to_ascii_uppercase() {
            'A'..='Z' => (ch.to_ascii_uppercase() as u8 - b'A') as u32,
            '2'..='7' => (ch as u8 - b'2' + 26) as u32,
            _ => return None,
        };
        buffer = (buffer << 5) | val;
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            out.push(((buffer >> bits) & 0xff) as u8);
        }
    }
    Some(out)
}

fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x67452301;
    let mut h1: u32 = 0xEFCDAB89;
    let mut h2: u32 = 0x98BADCFE;
    let mut h3: u32 = 0x10325476;
    let mut h4: u32 = 0xC3D2E1F0;

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = data.to_vec();
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }

        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A827999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDCu32),
                _ => (b ^ c ^ d, 0xCA62C1D6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }

        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    out[0..4].copy_from_slice(&h0.to_be_bytes());
    out[4..8].copy_from_slice(&h1.to_be_bytes());
    out[8..12].copy_from_slice(&h2.to_be_bytes());
    out[12..16].copy_from_slice(&h3.to_be_bytes());
    out[16..20].copy_from_slice(&h4.to_be_bytes());
    out
}

fn hmac_sha1(key: &[u8], msg: &[u8]) -> [u8; 20] {
    let mut k_block = [0u8; 64];
    if key.len() > 64 {
        let hashed = sha1(key);
        k_block[..20].copy_from_slice(&hashed);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= k_block[i];
        opad[i] ^= k_block[i];
    }

    let mut inner = Vec::with_capacity(64 + msg.len());
    inner.extend_from_slice(&ipad);
    inner.extend_from_slice(msg);
    let inner_hash = sha1(&inner);

    let mut outer = Vec::with_capacity(64 + 20);
    outer.extend_from_slice(&opad);
    outer.extend_from_slice(&inner_hash);
    sha1(&outer)
}

pub fn totp_code(secret_b32: &str, unix_secs: u64, period: u64, digits: u32) -> Option<String> {
    let key = base32_decode(secret_b32)?;
    let counter = unix_secs / period.max(1);
    let digest = hmac_sha1(&key, &counter.to_be_bytes());
    let offset = (digest[19] & 0x0f) as usize;
    let bin = ((digest[offset] as u32 & 0x7f) << 24)
        | ((digest[offset + 1] as u32) << 16)
        | ((digest[offset + 2] as u32) << 8)
        | (digest[offset + 3] as u32);
    let modulo = 10u32.pow(digits);
    Some(format!("{:0width$}", bin % modulo, width = digits as usize))
}

#[cfg(test)]
mod tests {
    use super::{parse_import_payload, parse_otpauth_uri, totp_code};

    #[test]
    fn rfc6238_totp_sha1_vector() {
        // RFC 6238 test secret "12345678901234567890" in Base32:
        let secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
        assert_eq!(totp_code(secret, 59, 30, 8).as_deref(), Some("94287082"));
        assert_eq!(totp_code(secret, 59, 30, 6).as_deref(), Some("287082"));
    }

    #[test]
    fn parses_otpauth_and_json_and_builds_qr() {
        let uri = "otpauth://totp/GitHub:juninhopo?secret=JBSWY3DPEHPK3PXP&issuer=GitHub";
        let acc = parse_otpauth_uri(uri).expect("valid uri");
        assert_eq!(acc.issuer, "GitHub");
        assert_eq!(acc.account, "juninhopo");
        assert!(acc.qr_svg().unwrap().contains("<svg"));

        let json = r#"{"abc":{"issuer":"AWS","account":"prod","secret":"JBSWY3DPEHPK3PXP"}}"#;
        let list = parse_import_payload(json).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].issuer, "AWS");
    }
}
