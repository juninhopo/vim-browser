use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, mpsc};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tao::event_loop::EventLoopProxy;

use crate::UserEvent;

pub fn agent_socket_path() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
    PathBuf::from(home)
        .join(".config")
        .join("vim-browser")
        .join("agent.sock")
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
pub enum AgentCommand {
    Status,
    Navigate {
        url: String,
    },
    NewTab {
        url: Option<String>,
    },
    SwitchTab {
        index: usize,
    },
    CloseTab,
    Key {
        key: String,
        #[serde(default)]
        ctrl: bool,
        #[serde(default)]
        meta: bool,
        #[serde(default)]
        shift: bool,
        #[serde(default)]
        alt: bool,
    },
    Eval {
        js: String,
    },
    Text,
    Screenshot,
}

#[derive(Debug, Clone, Serialize)]
pub struct AgentResponse {
    pub status: u16,
    pub content_type: &'static str,
    pub body: Vec<u8>,
}

impl AgentResponse {
    pub fn json_ok(value: serde_json::Value) -> Self {
        Self {
            status: 200,
            content_type: "application/json",
            body: serde_json::to_vec(&value).unwrap_or_else(|_| b"{}".to_vec()),
        }
    }

    pub fn json_err(status: u16, message: &str) -> Self {
        let body = serde_json::json!({ "ok": false, "error": message });
        Self {
            status,
            content_type: "application/json",
            body: serde_json::to_vec(&body).unwrap_or_default(),
        }
    }

    pub fn png_ok(bytes: Vec<u8>) -> Self {
        Self {
            status: 200,
            content_type: "image/png",
            body: bytes,
        }
    }
}

pub struct AgentServer {
    stop: Arc<AtomicBool>,
    socket_path: PathBuf,
    token_path: PathBuf,
}

impl Drop for AgentServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = fs::remove_file(&self.socket_path);
        let _ = fs::remove_file(&self.token_path);
    }
}

pub fn agent_token_path() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
    PathBuf::from(home)
        .join(".config")
        .join("vim-browser")
        .join("agent.token")
}

impl AgentServer {
    pub fn start(proxy: EventLoopProxy<UserEvent>) -> Result<Self, String> {
        let socket_path = agent_socket_path();
        if let Some(parent) = socket_path.parent() {
            let _ = fs::create_dir_all(parent);
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
        let _ = fs::remove_file(&socket_path);

        let token = crate::ipc::generate_session_token();
        let token_path = agent_token_path();
        fs::write(&token_path, &token).map_err(|e| format!("write agent token failed: {e}"))?;
        let _ = fs::set_permissions(&token_path, fs::Permissions::from_mode(0o600));

        let listener =
            UnixListener::bind(&socket_path).map_err(|e| format!("bind agent socket failed: {e}"))?;
        let _ = fs::set_permissions(&socket_path, fs::Permissions::from_mode(0o600));
        listener
            .set_nonblocking(true)
            .map_err(|e| format!("nonblocking socket failed: {e}"))?;

        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = stop.clone();
        let next_req = Arc::new(AtomicU64::new(1));

        std::thread::spawn(move || {
            while !stop_flag.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let p = proxy.clone();
                        let tok = token.clone();
                        let req_id = next_req.fetch_add(1, Ordering::Relaxed);
                        std::thread::spawn(move || {
                            handle_connection(stream, &tok, req_id, &p);
                        });
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(40));
                    }
                    Err(_) => break,
                }
            }
        });

        Ok(Self {
            stop,
            socket_path,
            token_path,
        })
    }
}

fn handle_connection(
    mut stream: UnixStream,
    expected_token: &str,
    req_id: u64,
    proxy: &EventLoopProxy<UserEvent>,
) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));

    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });

    let mut req_line = String::new();
    if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
        return;
    }
    let parts: Vec<&str> = req_line.split_whitespace().collect();
    if parts.len() < 2 {
        write_http(&mut stream, AgentResponse::json_err(400, "malformed request"));
        return;
    }
    let method = parts[0];
    let path = parts[1].split('?').next().unwrap_or(parts[1]);

    let mut content_length: usize = 0;
    let mut auth_ok = false;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let kl = k.trim().to_ascii_lowercase();
            let val = v.trim();
            if kl == "content-length" {
                content_length = val.parse().unwrap_or(0).min(1024 * 1024);
            } else if kl == "authorization" {
                let bearer = val.strip_prefix("Bearer ").unwrap_or(val);
                if constant_time_eq(bearer.as_bytes(), expected_token.as_bytes()) {
                    auth_ok = true;
                }
            }
        }
    }

    if !auth_ok {
        write_http(
            &mut stream,
            AgentResponse::json_err(401, "missing or invalid Bearer token (~/.config/vim-browser/agent.token)"),
        );
        return;
    }

    let mut body_bytes = vec![0u8; content_length];
    if content_length > 0 && reader.read_exact(&mut body_bytes).is_err() {
        write_http(&mut stream, AgentResponse::json_err(400, "incomplete body"));
        return;
    }

    let cmd = match parse_http_command(method, path, &body_bytes) {
        Ok(c) => c,
        Err(msg) => {
            write_http(&mut stream, AgentResponse::json_err(400, &msg));
            return;
        }
    };

    let (reply_tx, reply_rx) = mpsc::channel::<AgentResponse>();
    if proxy
        .send_event(UserEvent::AgentRequest {
            req_id,
            cmd,
            reply: reply_tx,
        })
        .is_err()
    {
        write_http(&mut stream, AgentResponse::json_err(503, "browser event loop unavailable"));
        return;
    }

    let resp = reply_rx
        .recv_timeout(Duration::from_secs(8))
        .unwrap_or_else(|_| AgentResponse::json_err(504, "agent request timed out"));
    write_http(&mut stream, resp);
}

fn parse_http_command(method: &str, path: &str, body: &[u8]) -> Result<AgentCommand, String> {
    let json_body: serde_json::Value = if body.is_empty() {
        serde_json::json!({})
    } else {
        serde_json::from_slice(body).map_err(|e| format!("invalid json body: {e}"))?
    };

    match (method, path) {
        ("GET", "/status") | ("GET", "/") => Ok(AgentCommand::Status),
        ("GET", "/text") => Ok(AgentCommand::Text),
        ("GET", "/screenshot") => Ok(AgentCommand::Screenshot),
        ("POST", "/navigate") => {
            let url = json_body
                .get("url")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "missing 'url'".to_string())?
                .to_string();
            Ok(AgentCommand::Navigate { url })
        }
        ("POST", "/new_tab") => {
            let url = json_body
                .get("url")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            Ok(AgentCommand::NewTab { url })
        }
        ("POST", "/switch_tab") => {
            let index = json_body
                .get("index")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| "missing 'index'".to_string())? as usize;
            Ok(AgentCommand::SwitchTab { index })
        }
        ("POST", "/close_tab") => Ok(AgentCommand::CloseTab),
        ("POST", "/key") => {
            let key = json_body
                .get("key")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "missing 'key'".to_string())?
                .to_string();
            Ok(AgentCommand::Key {
                key,
                ctrl: json_body.get("ctrl").and_then(|v| v.as_bool()).unwrap_or(false),
                meta: json_body.get("meta").and_then(|v| v.as_bool()).unwrap_or(false),
                shift: json_body.get("shift").and_then(|v| v.as_bool()).unwrap_or(false),
                alt: json_body.get("alt").and_then(|v| v.as_bool()).unwrap_or(false),
            })
        }
        ("POST", "/eval") => {
            let js = json_body
                .get("js")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "missing 'js'".to_string())?
                .to_string();
            Ok(AgentCommand::Eval { js })
        }
        _ => Err(format!("unknown endpoint: {method} {path}")),
    }
}

fn write_http(stream: &mut UnixStream, resp: AgentResponse) {
    let reason = match resp.status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "Error",
    };
    let header = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        resp.status,
        reason,
        resp.content_type,
        resp.body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(&resp.body);
    let _ = stream.flush();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_agent_http_endpoints() {
        assert!(matches!(
            parse_http_command("GET", "/status", b"").unwrap(),
            AgentCommand::Status
        ));
        assert!(matches!(
            parse_http_command("POST", "/navigate", br#"{"url":"https://example.com"}"#).unwrap(),
            AgentCommand::Navigate { url } if url == "https://example.com"
        ));
        assert!(matches!(
            parse_http_command("POST", "/key", br#"{"key":"j","ctrl":true}"#).unwrap(),
            AgentCommand::Key { key, ctrl: true, .. } if key == "j"
        ));
        assert!(parse_http_command("POST", "/unknown", b"{}").is_err());
    }
}
