use std::collections::{HashMap, HashSet};
use std::time::Instant;

use tao::{event_loop::EventLoopProxy, window::Window};
use wry::{
    Rect, WebView, WebViewBuilder,
    dpi::{PhysicalPosition, PhysicalSize},
};

use crate::{
    DASHBOARD_HTML, HOME_URL, INSPECTOR_JS, RUNTIME_JS, SIDEBAR_HTML, UserEvent,
    ipc::{TabSummary, TabsSnapshot, generate_session_token, normalize_target, parse_ipc},
    metrics::{self, ProcessMetric, SystemMetrics, TabMetric},
};

pub const SIDEBAR_TAB_ID: usize = 0;
const SIDEBAR_WIDTH_DEFAULT: f64 = 240.0;
const SIDEBAR_WIDTH_MIN: f64 = 160.0;
const SIDEBAR_WIDTH_MAX: f64 = 520.0;
const IPC_TOKEN_PLACEHOLDER: &str = "__VIM_IPC_TOKEN__";
const BROWSER_USER_AGENT: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15";

pub struct InspectorState {
    pub open: bool,
    pub tab: String,
    pub height_vh: u32,
}

pub struct Tab {
    pub id: usize,
    pub webview: WebView,
    pub title: String,
    pub url: String,
    pub open_cmd_on_load: bool,
    pub is_dashboard: bool,
    pub inspector: InspectorState,
}

pub struct TabManager {
    session_token: String,
    sidebar: WebView,
    sidebar_visible: bool,
    sidebar_focused: bool,
    sidebar_width: f64,
    tabs: Vec<Tab>,
    active: usize,
    closed_urls: Vec<String>,
    next_id: usize,
    started_at: Instant,
}

impl TabManager {
    pub fn new(window: &Window, proxy: &EventLoopProxy<UserEvent>) -> wry::Result<Self> {
        let session_token = generate_session_token();
        let sidebar_token = session_token.clone();
        let sidebar_proxy = proxy.clone();
        let bounds = Self::sidebar_rect_with_width(window, SIDEBAR_WIDTH_DEFAULT);
        let sidebar_html = SIDEBAR_HTML.replace(IPC_TOKEN_PLACEHOLDER, &session_token);

        let sidebar = WebViewBuilder::new()
            .with_html(sidebar_html)
            .with_bounds(bounds)
            .with_ipc_handler(move |req| {
                let body = req.body();
                match parse_ipc(body, &sidebar_token) {
                    Ok(msg) => {
                        let _ = sidebar_proxy.send_event(UserEvent::Ipc {
                            tab_id: SIDEBAR_TAB_ID,
                            msg,
                        });
                    }
                    Err(err) => {
                        eprintln!("rejected sidebar ipc message: {err}");
                    }
                }
            })
            .build_as_child(window)?;

        Ok(Self {
            session_token,
            sidebar,
            sidebar_visible: true,
            sidebar_focused: false,
            sidebar_width: SIDEBAR_WIDTH_DEFAULT,
            tabs: Vec::new(),
            active: 0,
            closed_urls: Vec::new(),
            next_id: 1,
            started_at: Instant::now(),
        })
    }

    pub fn is_empty(&self) -> bool {
        self.tabs.is_empty()
    }

    pub fn active_webview(&self) -> Option<&WebView> {
        self.tabs.get(self.active).map(|t| &t.webview)
    }

    pub fn active_tab(&self) -> Option<&Tab> {
        self.tabs.get(self.active)
    }

    fn sidebar_phys_width_for(window: &Window, logical_w: f64) -> u32 {
        (logical_w * window.scale_factor()).round() as u32
    }

    fn sidebar_rect_with_width(window: &Window, logical_w: f64) -> Rect {
        let size = window.inner_size();
        let w = Self::sidebar_phys_width_for(window, logical_w).min(size.width);
        Rect {
            position: PhysicalPosition::new(0, 0).into(),
            size: PhysicalSize::new(w, size.height).into(),
        }
    }

    fn sidebar_rect(&self, window: &Window) -> Rect {
        Self::sidebar_rect_with_width(window, self.sidebar_width)
    }

    fn page_rect(&self, window: &Window) -> Rect {
        let size = window.inner_size();
        if self.sidebar_visible {
            let sw = Self::sidebar_phys_width_for(window, self.sidebar_width).min(size.width);
            Rect {
                position: PhysicalPosition::new(sw as i32, 0).into(),
                size: PhysicalSize::new(size.width.saturating_sub(sw), size.height).into(),
            }
        } else {
            Rect {
                position: PhysicalPosition::new(0, 0).into(),
                size: PhysicalSize::new(size.width, size.height).into(),
            }
        }
    }

    pub fn create_tab(
        &mut self,
        window: &Window,
        proxy: &EventLoopProxy<UserEvent>,
        url: &str,
        open_cmd_on_load: bool,
    ) -> wry::Result<()> {
        let id = self.next_id;
        self.next_id += 1;

        let target = normalize_target(url);
        let bounds = self.page_rect(window);
        let tab_proxy = proxy.clone();
        let tab_token = self.session_token.clone();
        let runtime_js = RUNTIME_JS.replace(IPC_TOKEN_PLACEHOLDER, &self.session_token);

        let webview = WebViewBuilder::new()
            .with_url(&target)
            .with_user_agent(BROWSER_USER_AGENT)
            .with_bounds(bounds)
            .with_initialization_script(runtime_js)
            .with_initialization_script(INSPECTOR_JS)
            .with_ipc_handler(move |req| {
                let body = req.body();
                match parse_ipc(body, &tab_token) {
                    Ok(msg) => {
                        let _ = tab_proxy.send_event(UserEvent::Ipc { tab_id: id, msg });
                    }
                    Err(err) => {
                        eprintln!("rejected ipc message (tab {id}): {err}");
                    }
                }
            })
            .build_as_child(window)?;

        if let Some(prev) = self.tabs.get(self.active) {
            let _ = prev.webview.set_visible(false);
        }

        self.tabs.push(Tab {
            id,
            webview,
            title: target.clone(),
            url: target,
            open_cmd_on_load,
            is_dashboard: false,
            inspector: InspectorState {
                open: false,
                tab: "elements".to_string(),
                height_vh: 42,
            },
        });
        self.active = self.tabs.len() - 1;
        self.sidebar_focused = false;

        if let Some(tab) = self.tabs.get(self.active) {
            let _ = tab.webview.set_visible(true);
            let _ = tab.webview.focus();
        }

        self.sync_window_title(window);
        self.broadcast_tabs();
        Ok(())
    }

    pub fn switch_to(&mut self, window: &Window, index: usize) {
        if self.tabs.is_empty() || index >= self.tabs.len() || index == self.active {
            return;
        }
        if let Some(prev) = self.tabs.get(self.active) {
            let _ = prev.webview.set_visible(false);
        }
        self.active = index;
        if let Some(next) = self.tabs.get(self.active) {
            let _ = next.webview.set_visible(true);
            if !self.sidebar_focused {
                let _ = next.webview.focus();
            }
        }
        self.sync_window_title(window);
        self.broadcast_tabs();
    }

    pub fn next_tab(&mut self, window: &Window) {
        if self.tabs.len() <= 1 {
            return;
        }
        let next = (self.active + 1) % self.tabs.len();
        self.switch_to(window, next);
    }

    pub fn prev_tab(&mut self, window: &Window) {
        if self.tabs.len() <= 1 {
            return;
        }
        let prev = if self.active == 0 {
            self.tabs.len() - 1
        } else {
            self.active - 1
        };
        self.switch_to(window, prev);
    }

    pub fn move_tab(&mut self, window: &Window, from: usize, to: usize) {
        if from >= self.tabs.len() || to >= self.tabs.len() || from == to {
            return;
        }
        let tab = self.tabs.remove(from);
        self.tabs.insert(to, tab);

        if self.active == from {
            self.active = to;
        } else if from < self.active && to >= self.active {
            self.active -= 1;
        } else if from > self.active && to <= self.active {
            self.active += 1;
        }

        self.sync_window_title(window);
        self.broadcast_tabs();
    }

    /// Closes the active tab. Returns `true` if no tabs remain (caller should exit).
    pub fn close_active_tab(&mut self, window: &Window) -> bool {
        self.close_tab_at(window, self.active)
    }

    /// Closes the tab at `index`. Returns `true` if no tabs remain (caller should exit).
    pub fn close_tab_at(&mut self, window: &Window, index: usize) -> bool {
        if self.tabs.is_empty() || index >= self.tabs.len() {
            return self.tabs.is_empty();
        }

        let was_active = index == self.active;
        let removed = self.tabs.remove(index);
        let _ = removed.webview.set_visible(false);
        if !removed.is_dashboard && !removed.url.is_empty() {
            self.closed_urls.push(removed.url);
            if self.closed_urls.len() > 30 {
                self.closed_urls.remove(0);
            }
        }
        drop(removed.webview);

        if self.tabs.is_empty() {
            return true;
        }

        if index < self.active {
            self.active -= 1;
        } else if self.active >= self.tabs.len() {
            self.active = self.tabs.len() - 1;
        }

        if was_active {
            if let Some(tab) = self.tabs.get(self.active) {
                let _ = tab.webview.set_visible(true);
                if !self.sidebar_focused {
                    let _ = tab.webview.focus();
                }
            }
        }

        self.sync_window_title(window);
        self.broadcast_tabs();
        false
    }

    pub fn reopen_last_tab(
        &mut self,
        window: &Window,
        proxy: &EventLoopProxy<UserEvent>,
    ) -> wry::Result<bool> {
        let Some(url) = self.closed_urls.pop() else {
            return Ok(false);
        };
        self.create_tab(window, proxy, &url, false)?;
        Ok(true)
    }

    pub fn focus_sidebar(&mut self, window: &Window) {
        if !self.sidebar_visible {
            self.sidebar_visible = true;
            let _ = self.sidebar.set_visible(true);
            self.resize_all(window);
        }
        self.sidebar_focused = true;
        let _ = self.sidebar.focus();
        self.broadcast_tabs();
    }

    pub fn focus_page(&mut self) {
        self.sidebar_focused = false;
        if let Some(wv) = self.active_webview() {
            let _ = wv.focus();
        }
        self.broadcast_tabs();
    }

    pub fn toggle_sidebar(&mut self, window: &Window) {
        self.sidebar_visible = !self.sidebar_visible;
        let _ = self.sidebar.set_visible(self.sidebar_visible);
        if !self.sidebar_visible && self.sidebar_focused {
            self.sidebar_focused = false;
            if let Some(wv) = self.active_webview() {
                let _ = wv.focus();
            }
        }
        self.resize_all(window);
        self.broadcast_tabs();
    }

    pub fn resize_sidebar(&mut self, window: &Window, delta: i32) {
        if delta == 0 {
            self.sidebar_width = SIDEBAR_WIDTH_DEFAULT;
        } else {
            self.sidebar_width = (self.sidebar_width + delta as f64)
                .clamp(SIDEBAR_WIDTH_MIN, SIDEBAR_WIDTH_MAX);
        }
        self.resize_all(window);
    }

    pub fn resize_all(&self, window: &Window) {
        if self.sidebar_visible {
            let _ = self.sidebar.set_bounds(self.sidebar_rect(window));
        }
        let page_bounds = self.page_rect(window);
        for tab in &self.tabs {
            let _ = tab.webview.set_bounds(page_bounds);
        }
    }

    pub fn update_meta(&mut self, window: &Window, tab_id: usize, title: String, url: String) {
        if let Some(tab) = self.tabs.iter_mut().find(|t| t.id == tab_id) {
            tab.title = if title.trim().is_empty() {
                url.clone()
            } else {
                title
            };
            tab.url = url;
        }
        self.sync_window_title(window);
        self.broadcast_tabs();
    }

    pub fn set_inspector_state(&mut self, tab_id: usize, open: bool, tab: String, height_vh: u32) {
        if let Some(t) = self.tabs.iter_mut().find(|t| t.id == tab_id) {
            t.inspector.open = open;
            t.inspector.tab = tab;
            t.inspector.height_vh = height_vh.clamp(20, 88);
        }
    }

    pub fn handle_ready(&mut self, tab_id: usize) {
        if tab_id == SIDEBAR_TAB_ID {
            self.broadcast_tabs();
            return;
        }

        let mut should_open_cmd = false;
        let mut restore_inspector: Option<(String, u32)> = None;
        let is_active = self.active_tab().map(|t| t.id == tab_id).unwrap_or(false);

        if let Some(tab) = self.tabs.iter_mut().find(|t| t.id == tab_id) {
            if tab.open_cmd_on_load {
                tab.open_cmd_on_load = false;
                should_open_cmd = true;
            }
            if tab.inspector.open {
                restore_inspector = Some((tab.inspector.tab.clone(), tab.inspector.height_vh));
            }
        }

        if is_active {
            self.broadcast_tabs();
            if let Some((insp_tab, height_vh)) = restore_inspector {
                if let Some(wv) = self.active_webview() {
                    if let Ok(tab_json) = serde_json::to_string(&insp_tab) {
                        let script = format!(
                            "window.__VIM_INSPECTOR__ && window.__VIM_INSPECTOR__.restore({tab_json}, {height_vh});"
                        );
                        let _ = wv.evaluate_script(&script);
                    }
                }
            }
            if should_open_cmd {
                if let Some(wv) = self.active_webview() {
                    let _ = wv.evaluate_script(
                        r#"window.__VIM_BROWSER_OPEN_CMD__ && window.__VIM_BROWSER_OPEN_CMD__("open ");"#,
                    );
                }
            }
        }
    }

    pub fn toast_active(&self, message: &str, is_error: bool) {
        if let Some(wv) = self.active_webview() {
            if let Ok(encoded) = serde_json::to_string(message) {
                let script = format!(
                    "window.__VIM_BROWSER_TOAST__ && window.__VIM_BROWSER_TOAST__({encoded}, {is_error});"
                );
                let _ = wv.evaluate_script(&script);
            }
        }
    }

    pub fn snapshot(&self) -> TabsSnapshot {
        TabsSnapshot {
            active: self.active,
            tabs: self
                .tabs
                .iter()
                .map(|t| TabSummary {
                    title: t.title.clone(),
                    url: t.url.clone(),
                })
                .collect(),
        }
    }

    pub fn broadcast_tabs(&self) {
        let Ok(json) = serde_json::to_string(&self.snapshot()) else {
            return;
        };

        let sidebar_script = format!(
            "window.__SIDEBAR_UPDATE__ && window.__SIDEBAR_UPDATE__({json}, {});",
            self.sidebar_focused
        );
        let _ = self.sidebar.evaluate_script(&sidebar_script);

        if let Some(wv) = self.active_webview() {
            let page_script = format!(
                "window.__VIM_BROWSER_TABS__ && window.__VIM_BROWSER_TABS__({json});"
            );
            let _ = wv.evaluate_script(&page_script);
        }
    }

    fn sync_window_title(&self, window: &Window) {
        if let Some(tab) = self.active_tab() {
            let prefix = if self.tabs.len() > 1 {
                format!("[{}/{}] ", self.active + 1, self.tabs.len())
            } else {
                String::new()
            };
            window.set_title(&format!("{prefix}{} — vim-browser", tab.title));
        } else {
            window.set_title("vim-browser");
        }
    }

    pub fn open_dashboard_tab(
        &mut self,
        window: &Window,
        proxy: &EventLoopProxy<UserEvent>,
    ) -> wry::Result<()> {
        if let Some(existing_idx) = self.tabs.iter().position(|t| t.is_dashboard) {
            self.sidebar_focused = false;
            self.switch_to(window, existing_idx);
            if let Some(tab) = self.tabs.get(existing_idx) {
                let _ = tab.webview.focus();
                self.push_stats_to_tab(tab.id);
            }
            return Ok(());
        }

        let id = self.next_id;
        self.next_id += 1;

        let bounds = self.page_rect(window);
        let tab_proxy = proxy.clone();
        let dash_token = self.session_token.clone();
        let dashboard_html = DASHBOARD_HTML.replace(IPC_TOKEN_PLACEHOLDER, &self.session_token);

        let webview = WebViewBuilder::new()
            .with_html(dashboard_html)
            .with_bounds(bounds)
            .with_ipc_handler(move |req| {
                let body = req.body();
                match parse_ipc(body, &dash_token) {
                    Ok(msg) => {
                        let _ = tab_proxy.send_event(UserEvent::Ipc { tab_id: id, msg });
                    }
                    Err(err) => {
                        eprintln!("rejected dashboard ipc message: {err}");
                    }
                }
            })
            .build_as_child(window)?;

        if let Some(prev) = self.tabs.get(self.active) {
            let _ = prev.webview.set_visible(false);
        }

        self.tabs.push(Tab {
            id,
            webview,
            title: "System Monitor".to_string(),
            url: "vim-browser://monitor".to_string(),
            open_cmd_on_load: false,
            is_dashboard: true,
            inspector: InspectorState {
                open: false,
                tab: "elements".to_string(),
                height_vh: 42,
            },
        });
        self.active = self.tabs.len() - 1;
        self.sidebar_focused = false;

        if let Some(tab) = self.tabs.get(self.active) {
            let _ = tab.webview.set_visible(true);
            let _ = tab.webview.focus();
        }

        self.sync_window_title(window);
        self.broadcast_tabs();
        Ok(())
    }

    pub fn collect_metrics(&self) -> SystemMetrics {
        let host_pid = std::process::id();
        let sidebar_pid = metrics::webview_pid(&self.sidebar);

        let mut pid_counts: HashMap<u32, usize> = HashMap::new();
        let mut tab_pids: Vec<Option<u32>> = Vec::with_capacity(self.tabs.len());
        let mut all_pids = vec![host_pid];

        if let Some(sp) = sidebar_pid {
            all_pids.push(sp);
        }

        for tab in &self.tabs {
            let pid = metrics::webview_pid(&tab.webview);
            if let Some(p) = pid {
                *pid_counts.entry(p).or_insert(0) += 1;
                all_pids.push(p);
            }
            tab_pids.push(pid);
        }

        let stats = metrics::read_process_stats(&all_pids);
        let host_stat = stats.get(&host_pid).copied().unwrap_or_default();
        let sidebar_metric = sidebar_pid.map(|pid| {
            let st = stats.get(&pid).copied().unwrap_or_default();
            ProcessMetric {
                pid,
                rss_mb: st.rss_mb,
                cpu_pct: st.cpu_pct,
            }
        });

        let mut unique_tab_pids = HashSet::new();
        let mut tabs_rss_mb = 0.0;
        let mut tab_metrics = Vec::with_capacity(self.tabs.len());

        for (index, tab) in self.tabs.iter().enumerate() {
            let pid = tab_pids[index];
            let st = pid.and_then(|p| stats.get(&p).copied()).unwrap_or_default();
            let shared_pid = pid.map(|p| pid_counts.get(&p).copied().unwrap_or(0) > 1).unwrap_or(false);
            if let Some(p) = pid {
                if unique_tab_pids.insert(p) {
                    tabs_rss_mb += st.rss_mb;
                }
            }
            tab_metrics.push(TabMetric {
                index,
                id: tab.id,
                title: tab.title.clone(),
                url: tab.url.clone(),
                pid,
                rss_mb: st.rss_mb,
                cpu_pct: st.cpu_pct,
                is_active: index == self.active,
                is_dashboard: tab.is_dashboard,
                shared_pid,
            });
        }

        let mut unique_all = HashSet::new();
        let mut total_rss_mb = 0.0;
        let mut total_cpu_pct = 0.0;
        for pid in all_pids {
            if unique_all.insert(pid) {
                if let Some(st) = stats.get(&pid) {
                    total_rss_mb += st.rss_mb;
                    total_cpu_pct += st.cpu_pct;
                }
            }
        }

        SystemMetrics {
            uptime_secs: self.started_at.elapsed().as_secs(),
            total_rss_mb: (total_rss_mb * 10.0).round() / 10.0,
            total_cpu_pct: (total_cpu_pct * 10.0).round() / 10.0,
            tabs_rss_mb: (tabs_rss_mb * 10.0).round() / 10.0,
            unique_web_processes: unique_tab_pids.len(),
            closed_tabs_count: self.closed_urls.len(),
            host: ProcessMetric {
                pid: host_pid,
                rss_mb: host_stat.rss_mb,
                cpu_pct: host_stat.cpu_pct,
            },
            sidebar: sidebar_metric,
            tabs: tab_metrics,
        }
    }

    pub fn push_stats_to_tab(&self, tab_id: usize) {
        let Some(tab) = self.tabs.iter().find(|t| t.id == tab_id && t.is_dashboard) else {
            return;
        };
        let metrics = self.collect_metrics();
        if let Ok(json) = serde_json::to_string(&metrics) {
            let script = format!(
                "window.__DASHBOARD_UPDATE__ && window.__DASHBOARD_UPDATE__({json});"
            );
            let _ = tab.webview.evaluate_script(&script);
        }
    }

    pub fn home_url() -> &'static str {
        HOME_URL
    }
}
