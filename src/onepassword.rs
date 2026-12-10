use std::path::Path;
use std::process::Command;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize)]
pub struct OpLoginSummary {
    pub id: String,
    pub title: String,
    pub username: String,
    pub urls: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct OpCredentials {
    pub title: String,
    pub username: String,
    pub password: String,
    pub totp: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct OpEditItem {
    pub id: String,
    pub title: String,
    pub url: String,
    pub username: String,
    pub password: String,
}

#[derive(Debug, Deserialize)]
struct RawOpUrl {
    #[serde(default)]
    href: String,
}

#[derive(Debug, Deserialize)]
struct RawOpListItem {
    id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    additional_information: String,
    #[serde(default)]
    urls: Vec<RawOpUrl>,
}

fn find_op_binary() -> Result<String, String> {
    for candidate in ["/opt/homebrew/bin/op", "/usr/local/bin/op", "/usr/bin/op"] {
        if Path::new(candidate).exists() {
            return Ok(candidate.to_string());
        }
    }
    if let Ok(out) = Command::new("which").arg("op").output() {
        if out.status.success() {
            let p = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !p.is_empty() {
                return Ok(p);
            }
        }
    }
    Err("1Password CLI (`op`) not found. Install with: brew install --cask 1password-cli".to_string())
}

pub fn list_logins() -> Result<Vec<OpLoginSummary>, String> {
    let op = find_op_binary()?;
    let output = Command::new(&op)
        .args(["item", "list", "--categories", "Login", "--format", "json"])
        .output()
        .map_err(|e| format!("failed to run op: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if stderr.contains("not signed in") || stderr.contains("integrate") || stderr.is_empty() {
            return Err(
                "1Password CLI not connected. Open 1Password → Settings → Developer → enable 'Integrate with 1Password CLI'."
                    .to_string(),
            );
        }
        return Err(stderr);
    }

    let raw: Vec<RawOpListItem> =
        serde_json::from_slice(&output.stdout).map_err(|e| format!("invalid op JSON: {e}"))?;

    Ok(raw
        .into_iter()
        .map(|item| OpLoginSummary {
            id: item.id,
            title: item.title,
            username: item.additional_information,
            urls: item
                .urls
                .into_iter()
                .map(|u| u.href)
                .filter(|u| !u.is_empty())
                .collect(),
        })
        .collect())
}

pub fn get_credentials(item_id: &str) -> Result<OpCredentials, String> {
    let op = find_op_binary()?;
    let output = Command::new(&op)
        .args(["item", "get", item_id, "--format", "json", "--reveal"])
        .output()
        .map_err(|e| format!("failed to run op: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "1Password item fetch failed".to_string()
        } else {
            stderr
        });
    }

    let val: serde_json::Value =
        serde_json::from_slice(&output.stdout).map_err(|e| format!("invalid op JSON: {e}"))?;

    let title = val
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("Login")
        .to_string();

    let mut username = String::new();
    let mut password = String::new();
    let mut totp = None;

    if let Some(fields) = val.get("fields").and_then(|v| v.as_array()) {
        for f in fields {
            let purpose = f.get("purpose").and_then(|v| v.as_str()).unwrap_or("");
            let ftype = f.get("type").and_then(|v| v.as_str()).unwrap_or("");
            let id = f.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let label = f
                .get("label")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_lowercase();
            let value = f.get("value").and_then(|v| v.as_str()).unwrap_or("");

            if purpose == "USERNAME" || id == "username" || (username.is_empty() && (label == "username" || label == "email")) {
                if !value.is_empty() {
                    username = value.to_string();
                }
            } else if purpose == "PASSWORD" || id == "password" || (password.is_empty() && label == "password") {
                if !value.is_empty() {
                    password = value.to_string();
                }
            } else if ftype == "OTP" {
                if let Some(code) = f.get("totp").and_then(|v| v.as_str()) {
                    if !code.is_empty() {
                        totp = Some(code.to_string());
                    }
                }
            }
        }
    }

    Ok(OpCredentials {
        title,
        username,
        password,
        totp,
    })
}

pub fn create_login(
    title: &str,
    url: &str,
    username: &str,
    password: &str,
) -> Result<OpCredentials, String> {
    let op = find_op_binary()?;
    let final_password = if password.trim().is_empty() {
        crate::passwords::generate_strong_password(20)
    } else {
        password.to_string()
    };
    let clean_url = url.trim();
    let clean_username = username.trim();
    let clean_title = if title.trim().is_empty() {
        if !clean_url.is_empty() {
            clean_url
        } else if !clean_username.is_empty() {
            clean_username
        } else {
            "New Login"
        }
    } else {
        title.trim()
    };

    let mut args: Vec<String> = vec![
        "item".to_string(),
        "create".to_string(),
        "--category".to_string(),
        "Login".to_string(),
        "--title".to_string(),
        clean_title.to_string(),
        "--format".to_string(),
        "json".to_string(),
    ];
    if !clean_url.is_empty() {
        args.push("--url".to_string());
        args.push(clean_url.to_string());
    }
    if !clean_username.is_empty() {
        args.push(format!("username={clean_username}"));
    }
    args.push(format!("password={final_password}"));

    let output = Command::new(&op)
        .args(&args)
        .output()
        .map_err(|e| format!("failed to run op: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if stderr.contains("not signed in") || stderr.contains("integrate") || stderr.is_empty() {
            return Err(
                "1Password CLI not connected. Open 1Password → Settings → Developer → enable 'Integrate with 1Password CLI'."
                    .to_string(),
            );
        }
        return Err(stderr);
    }

    Ok(OpCredentials {
        title: clean_title.to_string(),
        username: clean_username.to_string(),
        password: final_password,
        totp: None,
    })
}

pub fn get_edit_item(item_id: &str) -> Result<OpEditItem, String> {
    let op = find_op_binary()?;
    let output = Command::new(&op)
        .args(["item", "get", item_id, "--format", "json", "--reveal"])
        .output()
        .map_err(|e| format!("failed to run op: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "1Password item fetch failed".to_string()
        } else {
            stderr
        });
    }

    let val: serde_json::Value =
        serde_json::from_slice(&output.stdout).map_err(|e| format!("invalid op JSON: {e}"))?;

    let title = val
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("Login")
        .to_string();
    let url = val
        .get("urls")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first())
        .and_then(|u| u.get("href"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let mut username = String::new();
    let mut password = String::new();

    if let Some(fields) = val.get("fields").and_then(|v| v.as_array()) {
        for f in fields {
            let purpose = f.get("purpose").and_then(|v| v.as_str()).unwrap_or("");
            let id = f.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let label = f
                .get("label")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_lowercase();
            let value = f.get("value").and_then(|v| v.as_str()).unwrap_or("");

            if purpose == "USERNAME" || id == "username" || (username.is_empty() && (label == "username" || label == "email")) {
                if !value.is_empty() {
                    username = value.to_string();
                }
            } else if purpose == "PASSWORD" || id == "password" || (password.is_empty() && label == "password") {
                if !value.is_empty() {
                    password = value.to_string();
                }
            }
        }
    }

    Ok(OpEditItem {
        id: item_id.to_string(),
        title,
        url,
        username,
        password,
    })
}

pub fn update_login(
    item_id: &str,
    title: &str,
    url: &str,
    username: &str,
    password: &str,
) -> Result<OpCredentials, String> {
    let op = find_op_binary()?;
    let clean_title = title.trim();
    let clean_url = url.trim();
    let clean_username = username.trim();

    let mut args: Vec<String> = vec![
        "item".to_string(),
        "edit".to_string(),
        item_id.to_string(),
        "--format".to_string(),
        "json".to_string(),
    ];
    if !clean_title.is_empty() {
        args.push("--title".to_string());
        args.push(clean_title.to_string());
    }
    if !clean_url.is_empty() {
        args.push("--url".to_string());
        args.push(clean_url.to_string());
    }
    args.push(format!("username={clean_username}"));
    if !password.is_empty() {
        args.push(format!("password={password}"));
    }

    let output = Command::new(&op)
        .args(&args)
        .output()
        .map_err(|e| format!("failed to run op: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "1Password item update failed".to_string()
        } else {
            stderr
        });
    }

    Ok(OpCredentials {
        title: if clean_title.is_empty() {
            "Login".to_string()
        } else {
            clean_title.to_string()
        },
        username: clean_username.to_string(),
        password: password.to_string(),
        totp: None,
    })
}
