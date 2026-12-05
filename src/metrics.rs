use std::collections::{HashMap, HashSet};
use std::process::Command;

use serde::Serialize;
use wry::WebView;

#[derive(Debug, Clone, Copy, Default)]
pub struct ProcStat {
    pub rss_mb: f64,
    pub cpu_pct: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProcessMetric {
    pub pid: u32,
    pub rss_mb: f64,
    pub cpu_pct: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct TabMetric {
    pub index: usize,
    pub id: usize,
    pub title: String,
    pub url: String,
    pub pid: Option<u32>,
    pub rss_mb: f64,
    pub cpu_pct: f64,
    pub is_active: bool,
    pub is_dashboard: bool,
    pub shared_pid: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct SystemMetrics {
    pub uptime_secs: u64,
    pub total_rss_mb: f64,
    pub total_cpu_pct: f64,
    pub tabs_rss_mb: f64,
    pub unique_web_processes: usize,
    pub closed_tabs_count: usize,
    pub host: ProcessMetric,
    pub sidebar: Option<ProcessMetric>,
    pub tabs: Vec<TabMetric>,
}

/// Returns the macOS `com.apple.WebKit.WebContent` process PID backing a `WKWebView`.
#[cfg(target_os = "macos")]
pub fn webview_pid(webview: &WebView) -> Option<u32> {
    use objc2::{msg_send, sel};
    use wry::WebViewExtMacOS;

    let wk = webview.webview();
    unsafe {
        let responds: bool = msg_send![&*wk, respondsToSelector: sel!(_webProcessIdentifier)];
        if !responds {
            return None;
        }
        let pid: i32 = msg_send![&*wk, _webProcessIdentifier];
        if pid > 0 { Some(pid as u32) } else { None }
    }
}

#[cfg(not(target_os = "macos"))]
pub fn webview_pid(_webview: &WebView) -> Option<u32> {
    None
}

/// Queries live RSS (MB) and CPU (%) for a list of PIDs via `ps`.
pub fn read_process_stats(pids: &[u32]) -> HashMap<u32, ProcStat> {
    let mut map = HashMap::new();
    let unique: Vec<u32> = pids
        .iter()
        .copied()
        .filter(|&p| p > 0)
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();

    if unique.is_empty() {
        return map;
    }

    let pid_arg = unique
        .iter()
        .map(u32::to_string)
        .collect::<Vec<_>>()
        .join(",");

    let Ok(output) = Command::new("ps")
        .args(["-o", "pid=,rss=,%cpu=", "-p", &pid_arg])
        .output()
    else {
        return map;
    };

    if !output.status.success() {
        return map;
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    for line in stdout.lines() {
        let mut parts = line.split_whitespace();
        let (Some(pid_s), Some(rss_s), Some(cpu_s)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        if let (Ok(pid), Ok(rss_kb), Ok(cpu_pct)) = (
            pid_s.parse::<u32>(),
            rss_s.parse::<f64>(),
            cpu_s.parse::<f64>(),
        ) {
            map.insert(
                pid,
                ProcStat {
                    rss_mb: (rss_kb / 1024.0 * 10.0).round() / 10.0,
                    cpu_pct: (cpu_pct * 10.0).round() / 10.0,
                },
            );
        }
    }

    map
}
