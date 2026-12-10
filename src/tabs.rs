use std::collections::{HashMap, HashSet};
use std::time::Instant;

use tao::{event_loop::EventLoopProxy, window::Window};
use wry::{
    NewWindowResponse, Rect, WebView, WebViewBuilder,
    dpi::{PhysicalPosition, PhysicalSize},
};

use crate::{
    DASHBOARD_HTML, DOWNLOADS_HTML, INSPECTOR_HTML, INSPECTOR_JS, OTP_HTML, PASSWORDS_HTML,
    RUNTIME_JS, SETTINGS_HTML, SIDEBAR_HTML, STATUSBAR_HTML, SUBFRAME_JS, UserEvent,
    downloads,
    ipc::{TabSummary, TabsSnapshot, generate_session_token, normalize_target, parse_ipc},
    metrics::{self, ProcessMetric, SystemMetrics, TabMetric},
    otp::OtpVault,
    passwords::PasswordVault,
    storage::{SavedSession, SavedTab, Store},
};

pub const SIDEBAR_TAB_ID: usize = 0;
pub const INSPECTOR_TAB_ID: usize = usize::MAX;

const SIDEBAR_WIDTH_DEFAULT: f64 = 240.0;
const SIDEBAR_WIDTH_MIN: f64 = 160.0;
const SIDEBAR_WIDTH_MAX: f64 = 520.0;
const FRAME_INSET_LOGICAL: f64 = 6.0;
const STATUSBAR_HEIGHT_LOGICAL: f64 = 28.0;
const WEBVIEW_CORNER_RADIUS: f64 = 10.0;
const INSPECTOR_PCT_DEFAULT: f64 = 42.0;
const INSPECTOR_PCT_MIN: f64 = 20.0;
const INSPECTOR_PCT_MAX: f64 = 80.0;
const IPC_TOKEN_PLACEHOLDER: &str = "__VIM_IPC_TOKEN__";
fn detect_browser_user_agent() -> &'static str {
    use std::sync::OnceLock;
    static UA: OnceLock<String> = OnceLock::new();
    UA.get_or_init(|| {
        #[cfg(target_os = "macos")]
        let safari_ver = std::process::Command::new("/usr/libexec/PlistBuddy")
            .args([
                "-c",
                "Print :CFBundleShortVersionString",
                "/Applications/Safari.app/Contents/Info.plist",
            ])
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "26.0".to_string());
        #[cfg(not(target_os = "macos"))]
        let safari_ver = "26.0".to_string();

        // Trim patch segment if present (e.g. "26.6.2" -> "26.6") to match real Safari UA format.
        let mut parts = safari_ver.split('.');
        let short_ver = match (parts.next(), parts.next()) {
            (Some(maj), Some(min)) => format!("{maj}.{min}"),
            (Some(maj), None) => format!("{maj}.0"),
            _ => "26.0".to_string(),
        };
        format!(
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/{short_ver} Safari/605.1.15"
        )
    })
}

#[cfg(target_os = "macos")]
fn enable_webview_fullscreen(webview: &WebView) {
    use objc2::runtime::AnyObject;
    use objc2::{msg_send, sel};
    use wry::WebViewExtMacOS;

    let wk = webview.webview();
    unsafe {
        let config: *mut AnyObject = msg_send![&*wk, configuration];
        if config.is_null() {
            return;
        }
        let responds_media: bool =
            msg_send![config, respondsToSelector: sel!(setMediaTypesRequiringUserActionForPlayback:)];
        if responds_media {
            // WKAudiovisualMediaTypeNone = 0 (prevents WebRTC/Meet incoming audio from stalling)
            let _: () = msg_send![config, setMediaTypesRequiringUserActionForPlayback: 0usize];
        }
        let prefs: *mut AnyObject = msg_send![config, preferences];
        if prefs.is_null() {
            return;
        }
        let responds: bool =
            msg_send![prefs, respondsToSelector: sel!(setElementFullscreenEnabled:)];
        if responds {
            let _: () = msg_send![prefs, setElementFullscreenEnabled: true];
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn enable_webview_fullscreen(_webview: &WebView) {}

/// Installs native macOS `NSAlert` handlers for `window.alert()`, `window.confirm()`, and
/// `window.prompt()` on `wry`'s `WryWebViewUIDelegate` class (once per process), then
/// refreshes the webview's `UIDelegate` so WebKit sees the newly added selectors.
#[cfg(target_os = "macos")]
fn enable_js_dialogs(webview: &WebView) {
    use block2::Block;
    use objc2::ffi::{class_addMethod, object_getClass};
    use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
    use objc2::{Encode, Encoding, class, msg_send, sel};
    use std::ffi::CStr;
    use std::sync::Once;
    use wry::WebViewExtMacOS;

    #[repr(C)]
    #[derive(Copy, Clone)]
    struct CGPoint {
        x: f64,
        y: f64,
    }
    unsafe impl Encode for CGPoint {
        const ENCODING: Encoding = Encoding::Struct("CGPoint", &[f64::ENCODING, f64::ENCODING]);
    }
    #[repr(C)]
    #[derive(Copy, Clone)]
    struct CGSize {
        width: f64,
        height: f64,
    }
    unsafe impl Encode for CGSize {
        const ENCODING: Encoding = Encoding::Struct("CGSize", &[f64::ENCODING, f64::ENCODING]);
    }
    #[repr(C)]
    #[derive(Copy, Clone)]
    struct CGRect {
        origin: CGPoint,
        size: CGSize,
    }
    unsafe impl Encode for CGRect {
        const ENCODING: Encoding = Encoding::Struct("CGRect", &[CGPoint::ENCODING, CGSize::ENCODING]);
    }

    static REGISTER_JS_DIALOGS: Once = Once::new();

    unsafe fn make_ns_string(s: &str) -> *mut AnyObject {
        let c = std::ffi::CString::new(s).unwrap_or_default();
        unsafe { msg_send![class!(NSString), stringWithUTF8String: c.as_ptr()] }
    }

    unsafe fn frame_host_title(frame: *mut AnyObject) -> *mut AnyObject {
        unsafe {
            if !frame.is_null() {
                let req: *mut AnyObject = msg_send![frame, request];
                if !req.is_null() {
                    let url: *mut AnyObject = msg_send![req, URL];
                    if !url.is_null() {
                        let host: *mut AnyObject = msg_send![url, host];
                        if !host.is_null() {
                            return host;
                        }
                    }
                }
            }
            make_ns_string("VimBrowser")
        }
    }

    extern "C" fn js_alert_panel(
        _this: *mut AnyObject,
        _cmd: Sel,
        _wv: *mut AnyObject,
        message: *mut AnyObject,
        frame: *mut AnyObject,
        completion: *const Block<dyn Fn()>,
    ) {
        unsafe {
            let alert: *mut AnyObject = msg_send![class!(NSAlert), alloc];
            let alert: *mut AnyObject = msg_send![alert, init];
            let title = frame_host_title(frame);
            let _: () = msg_send![alert, setMessageText: title];
            if !message.is_null() {
                let _: () = msg_send![alert, setInformativeText: message];
            }
            let ok_str = make_ns_string("OK");
            let _: *mut AnyObject = msg_send![alert, addButtonWithTitle: ok_str];
            let _: isize = msg_send![alert, runModal];
            let _: () = msg_send![alert, release];
            if !completion.is_null() {
                (*completion).call(());
            }
        }
    }

    extern "C" fn js_confirm_panel(
        _this: *mut AnyObject,
        _cmd: Sel,
        _wv: *mut AnyObject,
        message: *mut AnyObject,
        frame: *mut AnyObject,
        completion: *const Block<dyn Fn(Bool)>,
    ) {
        unsafe {
            let alert: *mut AnyObject = msg_send![class!(NSAlert), alloc];
            let alert: *mut AnyObject = msg_send![alert, init];
            let title = frame_host_title(frame);
            let _: () = msg_send![alert, setMessageText: title];
            if !message.is_null() {
                let _: () = msg_send![alert, setInformativeText: message];
            }
            let ok_str = make_ns_string("OK");
            let cancel_str = make_ns_string("Cancel");
            let _: *mut AnyObject = msg_send![alert, addButtonWithTitle: ok_str];
            let _: *mut AnyObject = msg_send![alert, addButtonWithTitle: cancel_str];
            // NSAlertFirstButtonReturn == 1000
            let resp: isize = msg_send![alert, runModal];
            let _: () = msg_send![alert, release];
            if !completion.is_null() {
                (*completion).call((Bool::new(resp == 1000),));
            }
        }
    }

    extern "C" fn js_prompt_panel(
        _this: *mut AnyObject,
        _cmd: Sel,
        _wv: *mut AnyObject,
        prompt: *mut AnyObject,
        default_text: *mut AnyObject,
        frame: *mut AnyObject,
        completion: *const Block<dyn Fn(*mut AnyObject)>,
    ) {
        unsafe {
            let alert: *mut AnyObject = msg_send![class!(NSAlert), alloc];
            let alert: *mut AnyObject = msg_send![alert, init];
            let title = frame_host_title(frame);
            let _: () = msg_send![alert, setMessageText: title];
            if !prompt.is_null() {
                let _: () = msg_send![alert, setInformativeText: prompt];
            }
            let ok_str = make_ns_string("OK");
            let cancel_str = make_ns_string("Cancel");
            let _: *mut AnyObject = msg_send![alert, addButtonWithTitle: ok_str];
            let _: *mut AnyObject = msg_send![alert, addButtonWithTitle: cancel_str];

            let rect = CGRect {
                origin: CGPoint { x: 0.0, y: 0.0 },
                size: CGSize { width: 300.0, height: 24.0 },
            };
            let field: *mut AnyObject = msg_send![class!(NSTextField), alloc];
            let field: *mut AnyObject = msg_send![field, initWithFrame: rect];
            if !default_text.is_null() {
                let _: () = msg_send![field, setStringValue: default_text];
            }
            let _: () = msg_send![alert, setAccessoryView: field];
            let alert_win: *mut AnyObject = msg_send![alert, window];
            if !alert_win.is_null() {
                let _: () = msg_send![alert_win, setInitialFirstResponder: field];
            }

            let resp: isize = msg_send![alert, runModal];
            let result: *mut AnyObject = if resp == 1000 {
                msg_send![field, stringValue]
            } else {
                std::ptr::null_mut()
            };
            let _: () = msg_send![field, release];
            let _: () = msg_send![alert, release];
            if !completion.is_null() {
                (*completion).call((result,));
            }
        }
    }

    let wk = webview.webview();
    unsafe {
        let ui_delegate: *mut AnyObject = msg_send![&*wk, UIDelegate];
        if ui_delegate.is_null() {
            return;
        }
        let mut added_now = false;
        REGISTER_JS_DIALOGS.call_once(|| {
            let cls: *mut AnyClass = object_getClass(ui_delegate as *const AnyObject) as *mut AnyClass;
            if cls.is_null() {
                return;
            }
            let enc4 = CStr::from_bytes_with_nul_unchecked(b"v@:@@@@\0").as_ptr();
            let enc5 = CStr::from_bytes_with_nul_unchecked(b"v@:@@@@@\0").as_ptr();

            let alert_imp: Imp = std::mem::transmute(js_alert_panel as *const ());
            let confirm_imp: Imp = std::mem::transmute(js_confirm_panel as *const ());
            let prompt_imp: Imp = std::mem::transmute(js_prompt_panel as *const ());

            let _ = class_addMethod(
                cls,
                sel!(webView:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:),
                alert_imp,
                enc4,
            );
            let _ = class_addMethod(
                cls,
                sel!(webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:),
                confirm_imp,
                enc4,
            );
            let _ = class_addMethod(
                cls,
                sel!(webView:runJavaScriptTextInputPanelWithPrompt:defaultText:initiatedByFrame:completionHandler:),
                prompt_imp,
                enc5,
            );
            added_now = true;
        });
        // WKWebView caches which optional WKUIDelegate selectors the delegate responds to when
        // setUIDelegate: is called. Re-assigning refreshes WebKit's cached flags immediately.
        if added_now {
            let _: () = msg_send![&*wk, setUIDelegate: std::ptr::null_mut::<AnyObject>()];
            let _: () = msg_send![&*wk, setUIDelegate: ui_delegate];
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn enable_js_dialogs(_webview: &WebView) {}

fn percent_decode_path(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(b) = u8::from_str_radix(hex, 16) {
                    out.push(b);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| raw.to_string())
}

/// Loads an `http(s)://` URL normally or a local `file://` path via WKWebView's native
/// `loadFileURL:allowingReadAccessToURL:` (granting read access to its parent directory so
/// local PDFs, images, and HTML files render natively even when opened from an `https://` tab).
pub fn load_url_or_file(webview: &WebView, target: &str) -> wry::Result<()> {
    #[cfg(target_os = "macos")]
    if let Some(raw_path) = target.strip_prefix("file://") {
        let decoded = percent_decode_path(raw_path);
        let file_path = std::path::Path::new(&decoded);
        if file_path.is_file() {
            use objc2::runtime::AnyObject;
            use objc2::{class, msg_send};
            use wry::WebViewExtMacOS;

            let dir_path = file_path
                .parent()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_else(|| "/".to_string());
            let wk = webview.webview();
            unsafe {
                let make_ns = |s: &str| -> *mut AnyObject {
                    let c = std::ffi::CString::new(s).unwrap_or_default();
                    msg_send![class!(NSString), stringWithUTF8String: c.as_ptr()]
                };
                let ns_file = make_ns(&decoded);
                let ns_dir = make_ns(&dir_path);
                let file_url: *mut AnyObject =
                    msg_send![class!(NSURL), fileURLWithPath: ns_file];
                let dir_url: *mut AnyObject =
                    msg_send![class!(NSURL), fileURLWithPath: ns_dir, isDirectory: true];
                if !file_url.is_null() && !dir_url.is_null() {
                    let _: *mut AnyObject = msg_send![
                        &*wk,
                        loadFileURL: file_url,
                        allowingReadAccessToURL: dir_url
                    ];
                    return Ok(());
                }
            }
        }
    }
    webview.load_url(target)
}

#[cfg(target_os = "macos")]
fn teardown_webview(webview: &WebView) {
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send, sel};
    use wry::WebViewExtMacOS;

    let _ = webview.evaluate_script(
        "try { document.querySelectorAll('video,audio').forEach(m => { m.pause(); m.muted = true; m.removeAttribute('src'); m.load && m.load(); }); } catch(_) {}",
    );

    let wk = webview.webview();
    unsafe {
        let _: () = msg_send![&*wk, stopLoading];
        let pause_sel = sel!(pauseAllMediaPlaybackWithCompletionHandler:);
        let can_pause: bool = msg_send![&*wk, respondsToSelector: pause_sel];
        if can_pause {
            let _: () = msg_send![&*wk, pauseAllMediaPlaybackWithCompletionHandler: std::ptr::null::<AnyObject>()];
        }
        let empty = std::ffi::CString::new("").unwrap_or_default();
        let ns_empty: *mut AnyObject =
            msg_send![class!(NSString), stringWithUTF8String: empty.as_ptr()];
        let _: *mut AnyObject = msg_send![
            &*wk,
            loadHTMLString: ns_empty,
            baseURL: std::ptr::null::<AnyObject>()
        ];
        let _: () = msg_send![&*wk, removeFromSuperview];
    }
}

#[cfg(not(target_os = "macos"))]
fn teardown_webview(webview: &WebView) {
    let _ = webview.evaluate_script(
        "try { document.querySelectorAll('video,audio').forEach(m => { m.pause(); m.muted = true; }); } catch(_) {}",
    );
}

#[cfg(target_os = "macos")]
fn round_webview_corners(webview: &WebView, radius: f64) {
    use objc2::msg_send;
    use objc2::runtime::AnyObject;
    use wry::WebViewExtMacOS;

    let wk = webview.webview();
    unsafe {
        let _: () = msg_send![&*wk, setWantsLayer: true];
        let layer: *mut AnyObject = msg_send![&*wk, layer];
        if !layer.is_null() {
            let _: () = msg_send![layer, setCornerRadius: radius];
            let _: () = msg_send![layer, setMasksToBounds: true];
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn round_webview_corners(_webview: &WebView, _radius: f64) {}

thread_local! {
    static PENDING_POPUPS: std::cell::RefCell<Vec<(WebView, String, usize)>> =
        const { std::cell::RefCell::new(Vec::new()) };
}

#[cfg(target_os = "macos")]
fn adopt_popup_webview(
    opener: &wry::NewWindowOpener,
    bounds: Rect,
) -> Option<(WebView, NewWindowResponse)> {
    use std::ffi::c_void;
    use std::ptr::NonNull;
    use objc2::msg_send;
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use tao::rwh_06::{AppKitWindowHandle, HandleError, HasWindowHandle, RawWindowHandle, WindowHandle};
    use wry::{WebViewBuilderExtMacos, WebViewExtMacOS};

    struct ParentNsView(NonNull<c_void>);
    impl HasWindowHandle for ParentNsView {
        fn window_handle(&self) -> Result<WindowHandle<'_>, HandleError> {
            let handle = AppKitWindowHandle::new(self.0);
            Ok(unsafe { WindowHandle::borrow_raw(RawWindowHandle::AppKit(handle)) })
        }
    }

    let ns_view_ptr: *mut c_void = unsafe {
        let opener_obj: &AnyObject = &opener.webview;
        let ns_window: *mut AnyObject = msg_send![opener_obj, window];
        if ns_window.is_null() {
            return None;
        }
        let content_view: *mut AnyObject = msg_send![ns_window, contentView];
        content_view as *mut c_void
    };
    let parent = ParentNsView(NonNull::new(ns_view_ptr)?);

    let wv = WebViewBuilder::new()
        .with_webview_configuration(opener.target_configuration.clone())
        .with_user_agent(detect_browser_user_agent())
        .with_bounds(bounds)
        .with_visible(true)
        .build_as_child(&parent)
        .ok()?;

    round_webview_corners(&wv, WEBVIEW_CORNER_RADIUS);
    enable_webview_fullscreen(&wv);
    let resp = NewWindowResponse::Create {
        webview: Retained::into_super(wv.webview()),
    };
    Some((wv, resp))
}

pub struct Tab {
    pub id: usize,
    pub webview: WebView,
    pub title: String,
    pub url: String,
    pub open_cmd_on_load: bool,
    pub is_dashboard: bool,
    pub is_settings: bool,
    pub is_downloads: bool,
    pub is_otp: bool,
    pub is_passwords: bool,
    pub is_popup: bool,
    pub popup_opener_id: Option<usize>,
    pub pinned: bool,
    pub playing_audio: bool,
    pub muted: bool,
    pub loading: bool,
    pub zoom: f64,
}

pub struct TabManager {
    session_token: String,
    theme: String,
    adblock_enabled: bool,
    sidebar: WebView,
    statusbar: WebView,
    sidebar_visible: bool,
    sidebar_focused: bool,
    sidebar_width: f64,
    ui_zoom: f64,
    inspector: WebView,
    inspector_open: bool,
    inspector_focused: bool,
    inspector_height_pct: f64,
    inspector_tab: String,
    tabs: Vec<Tab>,
    active: usize,
    closed_urls: Vec<String>,
    next_id: usize,
    started_at: Instant,
}

impl TabManager {
    pub fn new(
        window: &Window,
        proxy: &EventLoopProxy<UserEvent>,
        sidebar_visible: bool,
        theme: &str,
        ui_zoom: f64,
        adblock_enabled: bool,
    ) -> wry::Result<Self> {
        let ui_zoom = ui_zoom.clamp(0.7, 2.5);
        let session_token = generate_session_token();

        let sidebar_token = session_token.clone();
        let sidebar_proxy = proxy.clone();
        let sidebar_bounds = Self::sidebar_rect_with_width(window, SIDEBAR_WIDTH_DEFAULT);
        let sidebar_html = SIDEBAR_HTML.replace(IPC_TOKEN_PLACEHOLDER, &session_token);

        let sidebar = WebViewBuilder::new()
            .with_html(sidebar_html)
            .with_bounds(sidebar_bounds)
            .with_visible(sidebar_visible)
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

        let insp_token = session_token.clone();
        let insp_proxy = proxy.clone();
        let insp_html = INSPECTOR_HTML.replace(IPC_TOKEN_PLACEHOLDER, &session_token);

        let inspector = WebViewBuilder::new()
            .with_html(insp_html)
            .with_bounds(Rect {
                position: PhysicalPosition::new(0, 0).into(),
                size: PhysicalSize::new(1, 1).into(),
            })
            .with_visible(false)
            .with_ipc_handler(move |req| {
                let body = req.body();
                match parse_ipc(body, &insp_token) {
                    Ok(msg) => {
                        let _ = insp_proxy.send_event(UserEvent::Ipc {
                            tab_id: INSPECTOR_TAB_ID,
                            msg,
                        });
                    }
                    Err(err) => {
                        eprintln!("rejected inspector ipc message: {err}");
                    }
                }
            })
            .build_as_child(window)?;
        round_webview_corners(&inspector, WEBVIEW_CORNER_RADIUS);

        let sb_bounds = Self::statusbar_rect_for(window, sidebar_visible, SIDEBAR_WIDTH_DEFAULT);
        let statusbar = WebViewBuilder::new()
            .with_html(STATUSBAR_HTML)
            .with_bounds(sb_bounds)
            .with_visible(true)
            .build_as_child(window)?;
        round_webview_corners(&statusbar, 8.0);
        let _ = statusbar.zoom(ui_zoom);

        let tm = Self {
            session_token,
            theme: if theme == "light" {
                "light".to_string()
            } else {
                "dark".to_string()
            },
            adblock_enabled,
            sidebar,
            statusbar,
            sidebar_visible,
            sidebar_focused: false,
            sidebar_width: SIDEBAR_WIDTH_DEFAULT,
            ui_zoom,
            inspector,
            inspector_open: false,
            inspector_focused: false,
            inspector_height_pct: INSPECTOR_PCT_DEFAULT,
            inspector_tab: "elements".to_string(),
            tabs: Vec::new(),
            active: 0,
            closed_urls: Vec::new(),
            next_id: 1,
            started_at: Instant::now(),
        };
        tm.apply_theme_to_webview(&tm.statusbar);
        Ok(tm)
    }

    pub fn is_empty(&self) -> bool {
        self.tabs.is_empty()
    }

    pub fn session_token(&self) -> &str {
        &self.session_token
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

    fn frame_inset_phys(window: &Window) -> u32 {
        (FRAME_INSET_LOGICAL * window.scale_factor()).round() as u32
    }

    fn statusbar_phys_height(window: &Window) -> u32 {
        (STATUSBAR_HEIGHT_LOGICAL * window.scale_factor()).round() as u32
    }

    fn statusbar_rect_for(window: &Window, sidebar_visible: bool, sidebar_width: f64) -> Rect {
        let size = window.inner_size();
        let inset = Self::frame_inset_phys(window);
        let sb_h = Self::statusbar_phys_height(window);
        let left = if sidebar_visible {
            Self::sidebar_phys_width_for(window, sidebar_width).min(size.width)
        } else {
            inset
        };
        let w = size.width.saturating_sub(left + inset);
        let y = size.height.saturating_sub(inset + sb_h);
        Rect {
            position: PhysicalPosition::new(left as i32, y as i32).into(),
            size: PhysicalSize::new(w, sb_h).into(),
        }
    }

    fn statusbar_rect(&self, window: &Window) -> Rect {
        Self::statusbar_rect_for(window, self.sidebar_visible, self.sidebar_width)
    }

    fn content_area(&self, window: &Window) -> (i32, i32, u32, u32) {
        let size = window.inner_size();
        let inset = Self::frame_inset_phys(window);
        let sb_h = Self::statusbar_phys_height(window);
        let left = if self.sidebar_visible {
            Self::sidebar_phys_width_for(window, self.sidebar_width).min(size.width)
        } else {
            inset
        };
        let top = inset;
        let w = size.width.saturating_sub(left + inset);
        // Reserve STATUSBAR_HEIGHT_LOGICAL + small gap at the bottom for the native statusbar
        // so 100vh/fixed-bottom web apps (Google Meet, WhatsApp, Slack) are NEVER clipped!
        let h = size.height.saturating_sub(inset * 2 + sb_h + inset / 2);
        (left as i32, top as i32, w, h)
    }

    fn page_rect(&self, window: &Window) -> Rect {
        let (x, y, w, h) = self.content_area(window);
        let gap = Self::frame_inset_phys(window);
        let page_h = if self.inspector_open {
            let insp_h = ((h as f64) * (self.inspector_height_pct / 100.0)).round() as u32;
            h.saturating_sub(insp_h.min(h.saturating_sub(120)) + gap)
        } else {
            h
        };
        Rect {
            position: PhysicalPosition::new(x, y).into(),
            size: PhysicalSize::new(w, page_h).into(),
        }
    }

    fn inspector_rect(&self, window: &Window) -> Rect {
        let (x, y, w, h) = self.content_area(window);
        let insp_h = ((h as f64) * (self.inspector_height_pct / 100.0)).round() as u32;
        let clamped_h = insp_h.min(h.saturating_sub(120));
        let insp_y = y + h.saturating_sub(clamped_h) as i32;
        Rect {
            position: PhysicalPosition::new(x, insp_y).into(),
            size: PhysicalSize::new(w, clamped_h).into(),
        }
    }

    pub fn create_tab(
        &mut self,
        window: &Window,
        proxy: &EventLoopProxy<UserEvent>,
        url: &str,
        open_cmd_on_load: bool,
    ) -> wry::Result<()> {
        self.create_tab_with_options(window, proxy, url, open_cmd_on_load, false, true)
    }

    pub fn create_tab_with_options(
        &mut self,
        window: &Window,
        proxy: &EventLoopProxy<UserEvent>,
        url: &str,
        open_cmd_on_load: bool,
        pinned: bool,
        activate: bool,
    ) -> wry::Result<()> {
        let id = self.next_id;
        self.next_id += 1;

        let target = normalize_target(url);
        let bounds = self.page_rect(window);
        let tab_proxy = proxy.clone();
        let popup_proxy = proxy.clone();
        let dl_start_proxy = proxy.clone();
        let dl_done_proxy = proxy.clone();
        let load_proxy = proxy.clone();
        let nav_proxy = proxy.clone();
        let drop_proxy = proxy.clone();
        let dragging_files = std::rc::Rc::new(std::cell::Cell::new(false));
        let tab_token = self.session_token.clone();
        let runtime_js = RUNTIME_JS.replace(IPC_TOKEN_PLACEHOLDER, &self.session_token);

        let mut builder = WebViewBuilder::new()
            .with_user_agent(detect_browser_user_agent())
            .with_bounds(bounds)
            .with_visible(activate)
            .with_initialization_script(runtime_js)
            .with_initialization_script(INSPECTOR_JS)
            .with_initialization_script_for_main_only(SUBFRAME_JS, false)
            .with_on_page_load_handler(move |event, url| {
                let loading = matches!(event, wry::PageLoadEvent::Started);
                let _ = load_proxy.send_event(UserEvent::PageLoad {
                    tab_id: id,
                    loading,
                    url,
                });
            })
            .with_navigation_handler(move |url| {
                let lower = url.to_ascii_lowercase();
                let allowed = lower.starts_with("http://")
                    || lower.starts_with("https://")
                    || lower.starts_with("file://")
                    || lower.starts_with("about:")
                    || lower.starts_with("data:")
                    || lower.starts_with("blob:")
                    || lower.starts_with("javascript:");
                if !allowed {
                    let scheme = url.split(':').next().unwrap_or("app");
                    let _ = nav_proxy.send_event(UserEvent::PageLoad {
                        tab_id: id,
                        loading: false,
                        url: String::new(),
                    });
                    let _ = nav_proxy.send_event(UserEvent::Toast {
                        message: format!(
                            "Blocked external app redirect ({scheme}://) — staying in browser"
                        ),
                        is_error: false,
                    });
                    return false;
                }
                true
            })
            .with_new_window_req_handler(move |url, features| {
                // NEVER allow external floating windows. Every new window request becomes an
                // internal tab inside vim-browser:
                // - Popups / auth / checkout / blank window.open() flows adopt the opener's
                //   WKWebViewConfiguration via NewWindowResponse::Create so window.opener +
                //   postMessage + window.close() work 100% natively inside an internal tab.
                // - Plain target="_blank" links open as independent internal tabs with their own tab_id.
                let lower = url.to_lowercase();
                let needs_opener = features.size.is_some()
                    || url.is_empty()
                    || lower == "about:blank"
                    || lower.contains("oauth")
                    || lower.contains("signin")
                    || lower.contains("sign-in")
                    || lower.contains("login")
                    || lower.contains("log-in")
                    || lower.contains("auth")
                    || lower.contains("sso")
                    || lower.contains("authorize")
                    || lower.contains("consent")
                    || lower.contains("checkout")
                    || lower.contains("/gsi/")
                    || lower.contains("accounts.")
                    || lower.contains("appleid.")
                    || lower.contains("popup");

                #[cfg(target_os = "macos")]
                if needs_opener {
                    if let Some((wv, resp)) = adopt_popup_webview(&features.opener, bounds) {
                        PENDING_POPUPS.with(|q| q.borrow_mut().push((wv, url.clone(), id)));
                        let _ = popup_proxy.send_event(UserEvent::AdoptPopupTab);
                        return resp;
                    }
                }

                if url.starts_with("http://") || url.starts_with("https://") {
                    let _ = popup_proxy.send_event(UserEvent::Ipc {
                        tab_id: id,
                        msg: crate::ipc::IpcMessage::NewTab {
                            url: Some(url),
                            open_cmd: false,
                        },
                    });
                }
                NewWindowResponse::Deny
            });

        if let Some(local_path) = crate::files::resolve_local_path(&target) {
            if let Ok(crate::files::LocalView::Html { html, .. }) =
                crate::files::build_local_view(&local_path, &self.session_token)
            {
                builder = builder.with_html(html);
            } else {
                builder = builder.with_url(&target);
            }
        } else {
            builder = builder.with_url(&target);
        }

        let webview = builder
            .with_download_started_handler(move |url, dest| {
                let suggested = dest
                    .file_name()
                    .and_then(|s| s.to_str())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| downloads::filename_from_url(&url, ""));
                let target_path = downloads::unique_download_path(&suggested);
                let filename = target_path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("download")
                    .to_string();
                *dest = target_path.clone();
                let _ = dl_start_proxy.send_event(UserEvent::NativeDownloadStarted {
                    url,
                    path: target_path.display().to_string(),
                    filename,
                });
                true
            })
            .with_download_completed_handler(move |url, _path, success| {
                let _ = dl_done_proxy.send_event(UserEvent::NativeDownloadCompleted {
                    url,
                    success,
                });
            })
            .with_drag_drop_handler(move |ev| {
                match ev {
                    wry::DragDropEvent::Enter { paths, .. } => {
                        let has_files = !paths.is_empty();
                        dragging_files.set(has_files);
                        has_files
                    }
                    wry::DragDropEvent::Over { .. } => dragging_files.get(),
                    wry::DragDropEvent::Leave => {
                        dragging_files.set(false);
                        false
                    }
                    wry::DragDropEvent::Drop { paths, position } => {
                        dragging_files.set(false);
                        if !paths.is_empty() {
                            let _ = drop_proxy.send_event(UserEvent::FilesDropped {
                                tab_id: id,
                                paths,
                                position,
                            });
                            true
                        } else {
                            false
                        }
                    }
                    _ => false,
                }
            })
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
        round_webview_corners(&webview, WEBVIEW_CORNER_RADIUS);
        enable_webview_fullscreen(&webview);
        enable_js_dialogs(&webview);
        crate::adblock::sync_webview_adblock(&webview, self.adblock_enabled);
        if let Some(raw_p) = target.strip_prefix("file://") {
            if std::path::Path::new(&percent_decode_path(raw_p)).is_file() {
                let _ = load_url_or_file(&webview, &target);
            }
        }

        if activate {
            if let Some(prev) = self.tabs.get(self.active) {
                let _ = prev.webview.set_visible(false);
            }
        }

        let insert_idx = if pinned {
            self.tabs.iter().take_while(|t| t.pinned).count()
        } else {
            self.tabs.len()
        };

        self.tabs.insert(
            insert_idx,
            Tab {
                id,
                webview,
                title: target.clone(),
                url: target,
                open_cmd_on_load,
                is_dashboard: false,
                is_settings: false,
                is_downloads: false,
                is_otp: false,
                is_passwords: false,
            is_popup: false,
            popup_opener_id: None,
                pinned,
                playing_audio: false,
                muted: false,
                loading: true,
                zoom: self.ui_zoom,
            },
        );

        if activate || self.tabs.len() == 1 {
            self.active = insert_idx;
            self.sidebar_focused = false;
            self.inspector_focused = false;
            if let Some(tab) = self.tabs.get(self.active) {
                let _ = tab.webview.set_visible(true);
                let _ = tab.webview.focus();
            }
        } else if insert_idx <= self.active {
            self.active += 1;
        }

        self.sync_window_title(window);
        self.broadcast_tabs();
        self.sync_inspector_focus();
        Ok(())
    }

    pub fn adopt_pending_popups(&mut self, window: &Window) {
        let items: Vec<(WebView, String, usize)> =
            PENDING_POPUPS.with(|q| q.borrow_mut().drain(..).collect());
        if items.is_empty() {
            return;
        }
        let bounds = self.page_rect(window);
        for (webview, url, opener_id) in items {
            if let Some(prev) = self.tabs.get(self.active) {
                let _ = prev.webview.set_visible(false);
            }
            let _ = webview.set_bounds(bounds);
            let _ = webview.zoom(1.0);
        let z = self.ui_zoom;
        let _ = webview.evaluate_script(&format!(
            "window.__VIM_SET_ZOOM__ && window.__VIM_SET_ZOOM__({z});"
        ));
            self.apply_theme_to_webview(&webview);
            let _ = webview.set_visible(true);
            let _ = webview.focus();

            let id = self.next_id;
            self.next_id += 1;
            let insert_idx = self.tabs.len();
            self.tabs.push(Tab {
                id,
                webview,
                title: if url.trim().is_empty() {
                    "Sign in".to_string()
                } else {
                    url.clone()
                },
                url,
                open_cmd_on_load: false,
                is_dashboard: false,
                is_settings: false,
                is_downloads: false,
                is_otp: false,
                is_passwords: false,
                is_popup: true,
                popup_opener_id: Some(opener_id),
                pinned: false,
                playing_audio: false,
                muted: false,
                loading: true,
                zoom: self.ui_zoom,
            });
            self.active = insert_idx;
            self.sidebar_focused = false;
            self.inspector_focused = false;
        }
        self.sync_window_title(window);
        self.broadcast_tabs();
        self.sync_inspector_focus();
    }

    pub fn restore_session(
        &mut self,
        window: &Window,
        proxy: &EventLoopProxy<UserEvent>,
        session: &SavedSession,
    ) -> wry::Result<bool> {
        if session.tabs.is_empty() {
            return Ok(false);
        }
        let target_active = session.active.min(session.tabs.len() - 1);
        for (idx, saved) in session.tabs.iter().enumerate() {
            let is_active = idx == target_active;
            self.create_tab_with_options(
                window,
                proxy,
                &saved.url,
                false,
                saved.pinned,
                is_active,
            )?;
            if let Some(tab) = self.tabs.iter_mut().find(|t| t.url == saved.url && t.pinned == saved.pinned) {
                if !saved.title.trim().is_empty() {
                    tab.title = saved.title.clone();
                }
            }
        }
        for (idx, tab) in self.tabs.iter().enumerate() {
            let _ = tab.webview.set_visible(idx == target_active);
        }
        self.active = target_active;
        if let Some(wv) = self.active_webview() {
            let _ = wv.focus();
        }
        self.sync_window_title(window);
        self.broadcast_tabs();
        Ok(true)
    }

    pub fn export_session(&self) -> SavedSession {
        let mut saved_tabs = Vec::new();
        let mut saved_active = 0usize;

        for (idx, tab) in self.tabs.iter().enumerate() {
            if tab.is_dashboard || tab.is_settings || tab.is_downloads || tab.is_otp || tab.is_passwords || tab.is_popup {
                continue;
            }
            if !tab.url.starts_with("http://") && !tab.url.starts_with("https://") {
                continue;
            }
            if idx == self.active {
                saved_active = saved_tabs.len();
            }
            saved_tabs.push(SavedTab {
                url: tab.url.clone(),
                title: tab.title.clone(),
                pinned: tab.pinned,
            });
        }

        SavedSession {
            active: saved_active,
            tabs: saved_tabs,
        }
    }

    pub fn switch_to_tab_id(&mut self, window: &Window, tab_id: usize) -> bool {
        if let Some(idx) = self.tabs.iter().position(|t| t.id == tab_id) {
            self.sidebar_focused = false;
            self.inspector_focused = false;
            self.switch_to(window, idx);
            if let Some(wv) = self.active_webview() {
                let _ = wv.focus();
            }
            return true;
        }
        false
    }

    pub fn dispatch_notification_click(&self, tab_id: usize, notif_id: &str) {
        let Some(tab) = self.tabs.iter().find(|t| t.id == tab_id) else {
            return;
        };
        if let (Ok(t_json), Ok(n_json)) = (
            serde_json::to_string(&self.session_token),
            serde_json::to_string(notif_id),
        ) {
            let script = format!(
                "window.__VIM_NOTIF_CLICK__ && window.__VIM_NOTIF_CLICK__({t_json}, {n_json});"
            );
            let _ = tab.webview.evaluate_script(&script);
        }
    }

    pub fn switch_to(&mut self, window: &Window, index: usize) {
        if self.tabs.is_empty() || index >= self.tabs.len() || index == self.active {
            return;
        }
        if let Some(prev) = self.tabs.get(self.active) {
            let _ = prev.webview.evaluate_script(
                "window.__VIM_FORCE_NORMAL__ && window.__VIM_FORCE_NORMAL__();",
            );
            let _ = prev.webview.set_visible(false);
            if self.inspector_open {
                let _ = prev.webview.evaluate_script(
                    r#"window.__VIM_INSPECTOR_AGENT__ && window.__VIM_INSPECTOR_AGENT__.handle("deactivate", {});"#,
                );
            }
        }
        self.active = index;
        if let Some(next) = self.tabs.get(self.active) {
            let _ = next.webview.set_visible(true);
            if !self.sidebar_focused && !self.inspector_focused {
                let _ = next.webview.focus();
            }
            let _ = next.webview.evaluate_script(
                "window.__VIM_FORCE_NORMAL__ && window.__VIM_FORCE_NORMAL__();",
            );
        }
        self.sync_window_title(window);
        self.broadcast_tabs();
        if self.inspector_open {
            self.activate_agent_on_active_tab();
        }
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
        // Keep pinned tabs grouped at the top and unpinned tabs below them.
        if self.tabs[from].pinned != self.tabs[to].pinned {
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

    pub fn toggle_pin_tab(&mut self, window: &Window, index: Option<usize>) {
        let idx = index.unwrap_or(self.active);
        if idx >= self.tabs.len() {
            return;
        }
        if self.tabs[idx].is_dashboard
            || self.tabs[idx].is_settings
            || self.tabs[idx].is_downloads
            || self.tabs[idx].is_otp
            || self.tabs[idx].is_passwords
        {
            self.toast_active("System tabs cannot be pinned", true);
            return;
        }

        let new_pinned = !self.tabs[idx].pinned;
        let active_id = self.tabs[self.active].id;
        let mut tab = self.tabs.remove(idx);
        tab.pinned = new_pinned;

        let pinned_end = self.tabs.iter().take_while(|t| t.pinned).count();
        let dest = pinned_end;
        self.tabs.insert(dest, tab);

        if let Some(new_active) = self.tabs.iter().position(|t| t.id == active_id) {
            self.active = new_active;
        }

        self.sync_window_title(window);
        self.broadcast_tabs();
        self.toast_active(
            if new_pinned { "Pinned tab" } else { "Unpinned tab" },
            false,
        );
    }

    pub fn close_active_tab(&mut self, window: &Window) -> bool {
        self.close_tab_at(window, self.active)
    }

    pub fn close_tab_at(&mut self, window: &Window, index: usize) -> bool {
        if self.tabs.is_empty() || index >= self.tabs.len() {
            return self.tabs.is_empty();
        }
        if self.tabs[index].pinned {
            self.toast_active("Tab is pinned — unpin with p (sidebar) or gp first", true);
            return false;
        }

        let was_active = index == self.active;
        let removed = self.tabs.remove(index);
        let _ = removed.webview.set_visible(false);
        teardown_webview(&removed.webview);
        if !removed.is_dashboard
            && !removed.is_settings
            && !removed.is_downloads
            && !removed.is_otp
            && !removed.is_passwords
            && !removed.url.is_empty()
        {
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
                if !self.sidebar_focused && !self.inspector_focused {
                    let _ = tab.webview.focus();
                }
            }
        }

        self.sync_window_title(window);
        self.broadcast_tabs();
        if self.inspector_open {
            self.activate_agent_on_active_tab();
        }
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

    // -------------------- SIDEBAR & INSPECTOR SPLIT CONTROLS --------------------

    pub fn focus_sidebar(&mut self, window: &Window) {
        if !self.sidebar_visible {
            self.sidebar_visible = true;
            let _ = self.sidebar.set_visible(true);
            self.resize_all(window);
        }
        self.sidebar_focused = true;
        self.inspector_focused = false;
        let _ = self.sidebar.focus();
        self.broadcast_tabs();
        self.sync_inspector_focus();
    }

    pub fn focus_page(&mut self) {
        self.sidebar_focused = false;
        self.inspector_focused = false;
        if let Some(wv) = self.active_webview() {
            let _ = wv.focus();
        }
        self.broadcast_tabs();
        self.sync_inspector_focus();
    }

    pub fn is_sidebar_visible(&self) -> bool {
        self.sidebar_visible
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

    pub fn open_inspector(&mut self, window: &Window, tab: Option<String>, focus: bool) {
        let forced_tab = tab.clone();
        if let Some(t) = tab {
            self.inspector_tab = t;
        }

        // Toggle off if already open, focused, and no specific tab was requested.
        if self.inspector_open && forced_tab.is_none() && self.inspector_focused && focus {
            self.close_inspector(window);
            return;
        }

        self.inspector_open = true;
        self.sidebar_focused = false;
        self.inspector_focused = focus;

        let _ = self.inspector.set_bounds(self.inspector_rect(window));
        let _ = self.inspector.set_visible(true);
        self.resize_all(window);

        if focus {
            let _ = self.inspector.focus();
        }

        if let Some(t) = forced_tab {
            if let Ok(t_json) = serde_json::to_string(&t) {
                let script = format!(
                    "window.__INSPECTOR_UI__ && window.__INSPECTOR_UI__.update(null, {}, {t_json});",
                    self.inspector_focused
                );
                let _ = self.inspector.evaluate_script(&script);
            }
        } else {
            self.sync_inspector_focus();
        }

        self.broadcast_tabs();
        self.activate_agent_on_active_tab();
    }

    pub fn close_inspector(&mut self, window: &Window) {
        if !self.inspector_open {
            return;
        }
        self.inspector_open = false;
        self.inspector_focused = false;
        let _ = self.inspector.set_visible(false);

        if let Some(wv) = self.active_webview() {
            let _ = wv.evaluate_script(
                r#"window.__VIM_INSPECTOR_AGENT__ && window.__VIM_INSPECTOR_AGENT__.handle("deactivate", {});"#,
            );
            let _ = wv.focus();
        }
        self.resize_all(window);
        self.broadcast_tabs();
    }

    pub fn focus_inspector(&mut self) {
        if !self.inspector_open {
            return;
        }
        self.sidebar_focused = false;
        self.inspector_focused = true;
        let _ = self.inspector.focus();
        self.broadcast_tabs();
        self.sync_inspector_focus();
    }

    pub fn resize_inspector(&mut self, window: &Window, delta_pct: i32) {
        if !self.inspector_open {
            return;
        }
        if delta_pct == 0 {
            self.inspector_height_pct = INSPECTOR_PCT_DEFAULT;
        } else {
            self.inspector_height_pct = (self.inspector_height_pct + delta_pct as f64)
                .clamp(INSPECTOR_PCT_MIN, INSPECTOR_PCT_MAX);
        }
        self.resize_all(window);
    }

    pub fn start_element_picker(&mut self) {
        self.sidebar_focused = false;
        self.inspector_focused = false;
        self.sync_inspector_focus();
        self.broadcast_tabs();
        if let Some(wv) = self.active_webview() {
            let _ = wv.focus();
            let _ = wv.evaluate_script(
                r#"window.__VIM_INSPECTOR_AGENT__ && window.__VIM_INSPECTOR_AGENT__.handle("pick_element", {});"#,
            );
        }
    }

    pub fn forward_inspector_command(&mut self, action: &str, payload: &serde_json::Value) {
        if action == "sync" {
            if let Some(t) = payload.get("tab").and_then(|v| v.as_str()) {
                self.inspector_tab = t.to_string();
            }
        }
        let Some(wv) = self.active_webview() else {
            return;
        };
        if let (Ok(a_json), Ok(p_json)) = (
            serde_json::to_string(action),
            serde_json::to_string(payload),
        ) {
            let script = format!(
                "window.__VIM_INSPECTOR_AGENT__ && window.__VIM_INSPECTOR_AGENT__.handle({a_json}, {p_json});"
            );
            let _ = wv.evaluate_script(&script);
        }
    }

    pub fn forward_inspector_snapshot(&self, tab_id: usize, data: &serde_json::Value) {
        if !self.inspector_open {
            return;
        }
        let is_active = self.active_tab().map(|t| t.id == tab_id).unwrap_or(false);
        if !is_active {
            return;
        }
        if let Ok(json) = serde_json::to_string(data) {
            let script = format!(
                "window.__INSPECTOR_UI__ && window.__INSPECTOR_UI__.update({json}, {}, null);",
                self.inspector_focused
            );
            let _ = self.inspector.evaluate_script(&script);
        }
    }

    fn activate_agent_on_active_tab(&self) {
        let Some(wv) = self.active_webview() else {
            return;
        };
        if let Ok(t_json) = serde_json::to_string(&self.inspector_tab) {
            let script = format!(
                r#"window.__VIM_INSPECTOR_AGENT__ && window.__VIM_INSPECTOR_AGENT__.handle("activate", {{ tab: {t_json} }});"#
            );
            let _ = wv.evaluate_script(&script);
        }
    }

    fn sync_inspector_focus(&self) {
        let script = format!(
            "window.__INSPECTOR_UI__ && window.__INSPECTOR_UI__.setFocused({});",
            self.inspector_focused
        );
        let _ = self.inspector.evaluate_script(&script);
    }

    pub fn resize_all(&self, window: &Window) {
        if self.sidebar_visible {
            let _ = self.sidebar.set_bounds(self.sidebar_rect(window));
        }
        let _ = self.statusbar.set_bounds(self.statusbar_rect(window));
        if self.inspector_open {
            let _ = self.inspector.set_bounds(self.inspector_rect(window));
        }
        let page_bounds = self.page_rect(window);
        for tab in &self.tabs {
            let _ = tab.webview.set_bounds(page_bounds);
        }
    }

    pub fn push_statusbar(&self, payload: serde_json::Value) {
        if let Ok(json) = serde_json::to_string(&payload) {
            let script = format!(
                "window.__STATUSBAR_UPDATE__ && window.__STATUSBAR_UPDATE__({json});"
            );
            let _ = self.statusbar.evaluate_script(&script);
        }
    }

    pub fn update_statusbar_from_tab(&self, tab_id: usize, payload: serde_json::Value) {
        let is_active = self.active_tab().map(|t| t.id == tab_id).unwrap_or(false);
        if is_active {
            self.push_statusbar(payload);
        }
    }

    pub fn set_tab_loading(&mut self, window: &Window, tab_id: usize, loading: bool, url: String) {
        let Some(tab) = self.tabs.iter_mut().find(|t| t.id == tab_id) else {
            return;
        };
        tab.loading = loading;
        if loading && (url.starts_with("http://") || url.starts_with("https://")) {
            tab.url = url;
        }
        let script = format!("window.__VIM_SET_LOADING__ && window.__VIM_SET_LOADING__({loading});");
        let _ = tab.webview.evaluate_script(&script);
        self.sync_window_title(window);
        self.broadcast_tabs();
    }

    pub fn update_meta(&mut self, window: &Window, tab_id: usize, title: String, url: String) {
        let target_id = if let Some(active) = self.tabs.get(self.active) {
            if active.is_popup && active.popup_opener_id == Some(tab_id) {
                active.id
            } else {
                tab_id
            }
        } else {
            tab_id
        };
        if let Some(tab) = self.tabs.iter_mut().find(|t| t.id == target_id) {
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

    fn apply_theme_to_webview(&self, wv: &WebView) {
        if let Ok(t_json) = serde_json::to_string(&self.theme) {
            let script = format!("window.__SET_THEME__ && window.__SET_THEME__({t_json});");
            let _ = wv.evaluate_script(&script);
        }
    }

    pub fn set_adblock(&mut self, enabled: bool) {
        if self.adblock_enabled == enabled {
            return;
        }
        self.adblock_enabled = enabled;
        for tab in &self.tabs {
            if !tab.is_dashboard && !tab.is_settings && !tab.is_downloads && !tab.is_otp && !tab.is_passwords {
                crate::adblock::sync_webview_adblock(&tab.webview, enabled);
            }
        }
    }

    pub fn set_theme(&mut self, window: &Window, theme: &str) {
        self.theme = if theme == "light" {
            "light".to_string()
        } else {
            "dark".to_string()
        };
        crate::style_macos_window_bg(window, self.theme == "light");
        self.apply_theme_to_webview(&self.sidebar);
        self.apply_theme_to_webview(&self.statusbar);
        self.apply_theme_to_webview(&self.inspector);
        for tab in &self.tabs {
            self.apply_theme_to_webview(&tab.webview);
        }
    }

    pub fn focus_current_pane(&self) {
        if self.sidebar_focused && self.sidebar_visible {
            let _ = self.sidebar.focus();
        } else if self.inspector_focused && self.inspector_open {
            let _ = self.inspector.focus();
        } else if let Some(wv) = self.active_webview() {
            let _ = wv.focus();
        }
    }

    fn is_internal_tab(tab: &Tab) -> bool {
        tab.is_dashboard || tab.is_settings || tab.is_downloads || tab.is_otp || tab.is_passwords
    }

    fn apply_tab_zoom(tab: &Tab, z: f64) {
        if Self::is_internal_tab(tab) {
            let _ = tab.webview.zoom(z);
        } else {
            // Keep WKWebView.pageZoom at 1.0 on web pages to avoid macOS WebKit's GPU-compositor
            // scroll/hit-test desync bug when pageZoom != 1.0, and apply CSS zoom instead.
            let _ = tab.webview.zoom(1.0);
            let script = format!("window.__VIM_SET_ZOOM__ && window.__VIM_SET_ZOOM__({z});");
            let _ = tab.webview.evaluate_script(&script);
        }
    }

    pub fn handle_ready(&mut self, tab_id: usize) {
        if tab_id == SIDEBAR_TAB_ID {
            let _ = self.sidebar.zoom(self.ui_zoom);
            self.apply_theme_to_webview(&self.sidebar);
            self.broadcast_tabs();
            return;
        }
        if tab_id == INSPECTOR_TAB_ID {
            let _ = self.inspector.zoom(self.ui_zoom);
            self.apply_theme_to_webview(&self.inspector);
            self.sync_inspector_focus();
            if self.inspector_open {
                self.activate_agent_on_active_tab();
            }
            return;
        }

        if let Some(tab) = self.tabs.iter().find(|t| t.id == tab_id) {
            Self::apply_tab_zoom(tab, self.ui_zoom);
            self.apply_theme_to_webview(&tab.webview);
        }

        let mut should_open_cmd = false;
        let is_active = self.active_tab().map(|t| t.id == tab_id).unwrap_or(false);

        if let Some(tab) = self.tabs.iter_mut().find(|t| t.id == tab_id) {
            if tab.open_cmd_on_load {
                tab.open_cmd_on_load = false;
                should_open_cmd = true;
            }
        }

        if is_active {
            self.broadcast_tabs();
            if !self.sidebar_focused && !self.inspector_focused {
                if let Some(wv) = self.active_webview() {
                    let _ = wv.focus();
                }
            }
            if self.inspector_open {
                self.activate_agent_on_active_tab();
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

    pub fn native_click(&self, window: &Window, page_x: f64, page_y: f64) {
        #[cfg(target_os = "macos")]
        {
            use objc2::encode::{Encode, Encoding, RefEncode};
            use objc2::runtime::AnyObject;
            use objc2::{class, msg_send};
            use tao::platform::macos::WindowExtMacOS;

            #[repr(C)]
            #[derive(Clone, Copy)]
            struct NSPoint {
                x: f64,
                y: f64,
            }
            unsafe impl Encode for NSPoint {
                const ENCODING: Encoding = Encoding::Struct("CGPoint", &[f64::ENCODING, f64::ENCODING]);
            }
            unsafe impl RefEncode for NSPoint {
                const ENCODING_REF: Encoding = Encoding::Pointer(&Self::ENCODING);
            }

            let scale = window.scale_factor();
            let win_h = window.inner_size().height as f64 / scale;
            let page_left = if self.sidebar_visible {
                self.sidebar_width
            } else {
                FRAME_INSET_LOGICAL
            };
            let page_top = FRAME_INSET_LOGICAL;
            let z = self
                .tabs
                .get(self.active)
                .map(|t| if Self::is_internal_tab(t) { t.zoom } else { 1.0 })
                .unwrap_or(1.0);

            let loc = NSPoint {
                x: page_left + page_x * z,
                y: win_h - (page_top + page_y * z),
            };

            unsafe {
                let ns_win = window.ns_window() as *mut AnyObject;
                if ns_win.is_null() {
                    return;
                }
                let win_num: isize = msg_send![ns_win, windowNumber];
                let null_ctx: *mut AnyObject = std::ptr::null_mut();

                // NSEventTypeLeftMouseDown = 1, NSEventTypeLeftMouseUp = 2
                let down: *mut AnyObject = msg_send![
                    class!(NSEvent),
                    mouseEventWithType: 1usize,
                    location: loc,
                    modifierFlags: 0usize,
                    timestamp: 0.0f64,
                    windowNumber: win_num,
                    context: null_ctx,
                    eventNumber: 0isize,
                    clickCount: 1isize,
                    pressure: 1.0f32
                ];
                let up: *mut AnyObject = msg_send![
                    class!(NSEvent),
                    mouseEventWithType: 2usize,
                    location: loc,
                    modifierFlags: 0usize,
                    timestamp: 0.0f64,
                    windowNumber: win_num,
                    context: null_ctx,
                    eventNumber: 0isize,
                    clickCount: 1isize,
                    pressure: 0.0f32
                ];
                if !down.is_null() {
                    let _: () = msg_send![ns_win, sendEvent: down];
                }
                if !up.is_null() {
                    let _: () = msg_send![ns_win, sendEvent: up];
                }
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (window, page_x, page_y);
        }
    }

    pub fn native_hover(&self, window: &Window, page_x: f64, page_y: f64) {
        #[cfg(target_os = "macos")]
        {
            use objc2::encode::{Encode, Encoding, RefEncode};
            use objc2::runtime::AnyObject;
            use objc2::{class, msg_send};
            use tao::platform::macos::WindowExtMacOS;

            #[repr(C)]
            #[derive(Clone, Copy)]
            struct NSPoint {
                x: f64,
                y: f64,
            }
            unsafe impl Encode for NSPoint {
                const ENCODING: Encoding = Encoding::Struct("CGPoint", &[f64::ENCODING, f64::ENCODING]);
            }
            unsafe impl RefEncode for NSPoint {
                const ENCODING_REF: Encoding = Encoding::Pointer(&Self::ENCODING);
            }

            let scale = window.scale_factor();
            let win_h = window.inner_size().height as f64 / scale;
            let page_left = if self.sidebar_visible {
                self.sidebar_width
            } else {
                FRAME_INSET_LOGICAL
            };
            let page_top = FRAME_INSET_LOGICAL;
            let z = self
                .tabs
                .get(self.active)
                .map(|t| if Self::is_internal_tab(t) { t.zoom } else { 1.0 })
                .unwrap_or(1.0);

            let loc = NSPoint {
                x: page_left + page_x * z,
                y: win_h - (page_top + page_y * z),
            };

            unsafe {
                let ns_win = window.ns_window() as *mut AnyObject;
                if ns_win.is_null() {
                    return;
                }
                let win_num: isize = msg_send![ns_win, windowNumber];
                let null_ctx: *mut AnyObject = std::ptr::null_mut();
                // NSEventTypeMouseMoved = 5
                let mv: *mut AnyObject = msg_send![
                    class!(NSEvent),
                    mouseEventWithType: 5usize,
                    location: loc,
                    modifierFlags: 0usize,
                    timestamp: 0.0f64,
                    windowNumber: win_num,
                    context: null_ctx,
                    eventNumber: 0isize,
                    clickCount: 0isize,
                    pressure: 0.0f32
                ];
                if !mv.is_null() {
                    let _: () = msg_send![ns_win, sendEvent: mv];
                }
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (window, page_x, page_y);
        }
    }

    pub fn go_back(&self) {
        let Some(wv) = self.active_webview() else {
            return;
        };
        #[cfg(target_os = "macos")]
        {
            use objc2::msg_send;
            use objc2::runtime::{AnyObject, Bool};
            use wry::WebViewExtMacOS;

            let wk = wv.webview();
            unsafe {
                let can: Bool = msg_send![&*wk, canGoBack];
                if can.as_bool() {
                    let _: *mut AnyObject = msg_send![&*wk, goBack];
                    return;
                }
            }
        }
        let _ = wv.evaluate_script("window.history.back()");
    }

    pub fn go_forward(&self) {
        let Some(wv) = self.active_webview() else {
            return;
        };
        #[cfg(target_os = "macos")]
        {
            use objc2::msg_send;
            use objc2::runtime::{AnyObject, Bool};
            use wry::WebViewExtMacOS;

            let wk = wv.webview();
            unsafe {
                let can: Bool = msg_send![&*wk, canGoForward];
                if can.as_bool() {
                    let _: *mut AnyObject = msg_send![&*wk, goForward];
                    return;
                }
            }
        }
        let _ = wv.evaluate_script("window.history.forward()");
    }

    pub fn zoom_all(&mut self, delta: f64) -> f64 {
        if delta == 0.0 {
            self.ui_zoom = 1.0;
        } else {
            self.ui_zoom = ((self.ui_zoom + delta) * 10.0).round() / 10.0;
            self.ui_zoom = self.ui_zoom.clamp(0.7, 2.5);
        }
        let z = self.ui_zoom;
        let _ = self.sidebar.zoom(z);
        let _ = self.statusbar.zoom(z);
        let _ = self.inspector.zoom(z);
        for tab in &mut self.tabs {
            tab.zoom = z;
            Self::apply_tab_zoom(tab, z);
        }
        let pct = (z * 100.0).round() as u32;
        self.toast_active(&format!("App Zoom: {pct}%"), false);
        z
    }

    pub fn toast_active(&self, message: &str, is_error: bool) {
        self.push_statusbar(serde_json::json!({
            "toast": message,
            "toastErr": is_error,
            "toastMs": 2600,
        }));
        if let Some(wv) = self.active_webview() {
            if let Ok(encoded) = serde_json::to_string(message) {
                let script = format!(
                    "window.__VIM_BROWSER_TOAST__ && window.__VIM_BROWSER_TOAST__({encoded}, {is_error});"
                );
                let _ = wv.evaluate_script(&script);
            }
        }
    }

    pub fn download_card_active(&self, status: &str, title: &str, subtitle: &str) {
        let Some(wv) = self.active_webview() else {
            return;
        };
        if let (Ok(s), Ok(t), Ok(sub)) = (
            serde_json::to_string(status),
            serde_json::to_string(title),
            serde_json::to_string(subtitle),
        ) {
            let script = format!(
                "window.__VIM_BROWSER_DOWNLOAD_CARD__ && window.__VIM_BROWSER_DOWNLOAD_CARD__({s}, {t}, {sub});"
            );
            let _ = wv.evaluate_script(&script);
        }
    }

    pub fn push_library_to_active(&self, kind: &str, data: &crate::storage::StoreData) {
        let Some(wv) = self.active_webview() else {
            return;
        };
        if let (Ok(k_json), Ok(d_json)) = (serde_json::to_string(kind), serde_json::to_string(data))
        {
            let script = format!(
                "window.__VIM_BROWSER_PICKER__ && window.__VIM_BROWSER_PICKER__({k_json}, {d_json});"
            );
            let _ = wv.evaluate_script(&script);
        }
    }

    pub fn push_cmd_suggestions_to_active(&self, data: &crate::storage::StoreData) {
        let Some(wv) = self.active_webview() else {
            return;
        };
        #[derive(serde::Serialize)]
        struct Suggestion<'a> {
            kind: &'static str,
            key: Option<&'a str>,
            title: &'a str,
            url: &'a str,
            visits: u32,
        }
        let mut items: Vec<Suggestion<'_>> = Vec::new();
        let mut seen: HashSet<&str> = HashSet::new();

        for (k, qm) in &data.quickmarks {
            if seen.insert(qm.url.as_str()) {
                items.push(Suggestion {
                    kind: "qm",
                    key: Some(k.as_str()),
                    title: if qm.title.trim().is_empty() {
                        qm.url.as_str()
                    } else {
                        qm.title.as_str()
                    },
                    url: qm.url.as_str(),
                    visits: 0,
                });
            }
        }
        for bm in &data.bookmarks {
            if seen.insert(bm.url.as_str()) {
                items.push(Suggestion {
                    kind: "bm",
                    key: None,
                    title: if bm.title.trim().is_empty() {
                        bm.url.as_str()
                    } else {
                        bm.title.as_str()
                    },
                    url: bm.url.as_str(),
                    visits: 0,
                });
            }
        }
        let mut hist: Vec<_> = data.history.iter().collect();
        hist.sort_by(|a, b| b.last_visited.cmp(&a.last_visited));
        for h in hist {
            if seen.insert(h.url.as_str()) {
                items.push(Suggestion {
                    kind: "hist",
                    key: None,
                    title: if h.title.trim().is_empty() {
                        h.url.as_str()
                    } else {
                        h.title.as_str()
                    },
                    url: h.url.as_str(),
                    visits: h.visits,
                });
            }
        }
        if let Ok(json) = serde_json::to_string(&items) {
            let script = format!(
                "window.__VIM_CMD_SUGGESTIONS__ && window.__VIM_CMD_SUGGESTIONS__({json});"
            );
            let _ = wv.evaluate_script(&script);
        }
    }

    pub fn update_audio(&mut self, tab_id: usize, playing: bool, muted: bool) {
        if let Some(tab) = self.tabs.iter_mut().find(|t| t.id == tab_id) {
            if tab.playing_audio != playing || tab.muted != muted {
                tab.playing_audio = playing;
                tab.muted = muted;
                self.broadcast_tabs();
            }
        }
    }

    pub fn toggle_mute_tab(&mut self, index: Option<usize>) {
        let idx = index.unwrap_or(self.active);
        let Some(tab) = self.tabs.get_mut(idx) else {
            return;
        };
        tab.muted = !tab.muted;
        let muted = tab.muted;
        let script = format!("window.__VIM_SET_MUTED__ && window.__VIM_SET_MUTED__({muted});");
        let _ = tab.webview.evaluate_script(&script);
        self.broadcast_tabs();
        self.toast_active(if muted { "Tab muted" } else { "Tab unmuted" }, false);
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
                    pinned: t.pinned,
                    playing_audio: t.playing_audio,
                    muted: t.muted,
                    loading: t.loading,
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

        if let Some(tab) = self.active_tab() {
            let tab_count = if self.tabs.len() > 1 {
                format!("[{}/{}]", self.active + 1, self.tabs.len())
            } else {
                String::new()
            };
            self.push_statusbar(serde_json::json!({
                "tabCount": tab_count,
                "url": tab.url,
                "loading": tab.loading,
            }));
        }

        if let Some(wv) = self.active_webview() {
            let page_script = format!(
                "window.__VIM_BROWSER_TABS__ && window.__VIM_BROWSER_TABS__({json}, {});",
                self.inspector_open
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
            self.inspector_focused = false;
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
        round_webview_corners(&webview, WEBVIEW_CORNER_RADIUS);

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
            is_settings: false,
            is_downloads: false,
            is_otp: false,
            is_passwords: false,
            is_popup: false,
            popup_opener_id: None,
            pinned: false,
            playing_audio: false,
            muted: false,
            loading: false,
            zoom: self.ui_zoom,
        });
        self.active = self.tabs.len() - 1;
        self.sidebar_focused = false;
        self.inspector_focused = false;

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
        if let Some(ip) = metrics::webview_pid(&self.inspector) {
            all_pids.push(ip);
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
            let shared_pid = pid
                .map(|p| pid_counts.get(&p).copied().unwrap_or(0) > 1)
                .unwrap_or(false);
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

    pub fn open_settings_tab(
        &mut self,
        window: &Window,
        proxy: &EventLoopProxy<UserEvent>,
    ) -> wry::Result<()> {
        if let Some(existing_idx) = self.tabs.iter().position(|t| t.is_settings) {
            self.sidebar_focused = false;
            self.inspector_focused = false;
            self.switch_to(window, existing_idx);
            if let Some(tab) = self.tabs.get(existing_idx) {
                let _ = tab.webview.focus();
            }
            return Ok(());
        }

        let id = self.next_id;
        self.next_id += 1;

        let bounds = self.page_rect(window);
        let tab_proxy = proxy.clone();
        let settings_token = self.session_token.clone();
        let settings_html = SETTINGS_HTML.replace(IPC_TOKEN_PLACEHOLDER, &self.session_token);

        let webview = WebViewBuilder::new()
            .with_html(settings_html)
            .with_bounds(bounds)
            .with_ipc_handler(move |req| {
                let body = req.body();
                match parse_ipc(body, &settings_token) {
                    Ok(msg) => {
                        let _ = tab_proxy.send_event(UserEvent::Ipc { tab_id: id, msg });
                    }
                    Err(err) => {
                        eprintln!("rejected settings ipc message: {err}");
                    }
                }
            })
            .build_as_child(window)?;
        round_webview_corners(&webview, WEBVIEW_CORNER_RADIUS);

        if let Some(prev) = self.tabs.get(self.active) {
            let _ = prev.webview.set_visible(false);
        }

        self.tabs.push(Tab {
            id,
            webview,
            title: "Settings".to_string(),
            url: "vim-browser://settings".to_string(),
            open_cmd_on_load: false,
            is_dashboard: false,
            is_settings: true,
            is_downloads: false,
            is_otp: false,
            is_passwords: false,
            is_popup: false,
            popup_opener_id: None,
            pinned: false,
            playing_audio: false,
            muted: false,
            loading: false,
            zoom: self.ui_zoom,
        });
        self.active = self.tabs.len() - 1;
        self.sidebar_focused = false;
        self.inspector_focused = false;

        if let Some(tab) = self.tabs.get(self.active) {
            let _ = tab.webview.set_visible(true);
            let _ = tab.webview.focus();
        }

        self.sync_window_title(window);
        self.broadcast_tabs();
        Ok(())
    }

    pub fn dispatch_dropped_files(
        &self,
        tab_id: usize,
        paths: &[std::path::PathBuf],
        position: (i32, i32),
    ) {
        use base64::Engine;
        let Some(tab) = self.tabs.iter().find(|t| t.id == tab_id) else {
            return;
        };
        const MAX_FILE_BYTES: u64 = 30 * 1024 * 1024;
        let mut payload = Vec::new();
        for p in paths {
            let Ok(meta) = std::fs::metadata(p) else {
                continue;
            };
            if !meta.is_file() || meta.len() > MAX_FILE_BYTES {
                continue;
            }
            let Ok(bytes) = std::fs::read(p) else {
                continue;
            };
            let name = p
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("file")
                .to_string();
            let ext = p
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let mime = match ext.as_str() {
                "pdf" => "application/pdf",
                "png" => "image/png",
                "jpg" | "jpeg" => "image/jpeg",
                "webp" => "image/webp",
                "gif" => "image/gif",
                "svg" => "image/svg+xml",
                "txt" | "log" => "text/plain",
                "md" => "text/markdown",
                "csv" => "text/csv",
                "json" => "application/json",
                "html" | "htm" => "text/html",
                "xml" => "application/xml",
                "zip" => "application/zip",
                "mp4" => "video/mp4",
                "mov" => "video/quicktime",
                "mp3" => "audio/mpeg",
                "wav" => "audio/wav",
                "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                _ => "application/octet-stream",
            };
            let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
            payload.push(serde_json::json!({
                "name": name,
                "mime": mime,
                "b64": b64,
            }));
        }
        if payload.is_empty() {
            return;
        }
        if let Ok(json) = serde_json::to_string(&payload) {
            // wry reports DragDropEvent position in NSWindow coordinates (including sidebar width
            // on the left and statusbar height at the bottom). Convert to WebView-local CSS pixels.
            let page_left = if self.sidebar_visible {
                self.sidebar_width.round() as i32
            } else {
                FRAME_INSET_LOGICAL.round() as i32
            };
            let local_x = (position.0 - page_left).max(0);
            let local_y = (position.1 - FRAME_INSET_LOGICAL.round() as i32).max(0);
            let script = format!(
                "window.__VIM_DROP_FILES__ && window.__VIM_DROP_FILES__({json}, {local_x}, {local_y});"
            );
            let _ = tab.webview.evaluate_script(&script);
        }
    }

    pub fn push_settings_if_open(&self, store: &Store, notice: Option<&str>, is_err: bool) {
        let Some(tab) = self.tabs.iter().find(|t| t.is_settings) else {
            return;
        };
        let payload = serde_json::json!({
            "version": crate::updater::CURRENT_VERSION,
            "config": store.data.config,
            "path": store.path_display(),
            "bookmarks_count": store.data.bookmarks.len(),
            "quickmarks_count": store.data.quickmarks.len(),
            "history_count": store.data.history.len(),
            "backup_paths": store.backup_paths_status(),
        });
        if let (Ok(p_json), Ok(n_json)) = (
            serde_json::to_string(&payload),
            serde_json::to_string(&notice),
        ) {
            let script = format!(
                "window.__SETTINGS_UPDATE__ && window.__SETTINGS_UPDATE__({p_json}, {n_json}, {is_err});"
            );
            let _ = tab.webview.evaluate_script(&script);
        }
    }

    pub fn push_update_to_settings(
        &self,
        info: &crate::updater::UpdateInfo,
        notice: Option<&str>,
        is_err: bool,
    ) {
        let Some(tab) = self.tabs.iter().find(|t| t.is_settings) else {
            return;
        };
        if let (Ok(i_json), Ok(n_json)) = (
            serde_json::to_string(info),
            serde_json::to_string(&notice),
        ) {
            let script = format!(
                "window.__SETTINGS_UPDATE_INFO__ && window.__SETTINGS_UPDATE_INFO__({i_json}, {n_json}, {is_err});"
            );
            let _ = tab.webview.evaluate_script(&script);
        }
    }

    pub fn open_downloads_tab(
        &mut self,
        window: &Window,
        proxy: &EventLoopProxy<UserEvent>,
    ) -> wry::Result<()> {
        if let Some(existing_idx) = self.tabs.iter().position(|t| t.is_downloads) {
            self.sidebar_focused = false;
            self.inspector_focused = false;
            self.switch_to(window, existing_idx);
            if let Some(tab) = self.tabs.get(existing_idx) {
                let _ = tab.webview.focus();
            }
            return Ok(());
        }

        let id = self.next_id;
        self.next_id += 1;

        let bounds = self.page_rect(window);
        let tab_proxy = proxy.clone();
        let dl_token = self.session_token.clone();
        let dl_html = DOWNLOADS_HTML.replace(IPC_TOKEN_PLACEHOLDER, &self.session_token);

        let webview = WebViewBuilder::new()
            .with_html(dl_html)
            .with_bounds(bounds)
            .with_ipc_handler(move |req| {
                let body = req.body();
                match parse_ipc(body, &dl_token) {
                    Ok(msg) => {
                        let _ = tab_proxy.send_event(UserEvent::Ipc { tab_id: id, msg });
                    }
                    Err(err) => {
                        eprintln!("rejected downloads ipc message: {err}");
                    }
                }
            })
            .build_as_child(window)?;
        round_webview_corners(&webview, WEBVIEW_CORNER_RADIUS);

        if let Some(prev) = self.tabs.get(self.active) {
            let _ = prev.webview.set_visible(false);
        }

        self.tabs.push(Tab {
            id,
            webview,
            title: "Downloads".to_string(),
            url: "vim-browser://downloads".to_string(),
            open_cmd_on_load: false,
            is_dashboard: false,
            is_settings: false,
            is_downloads: true,
            is_otp: false,
            is_passwords: false,
            is_popup: false,
            popup_opener_id: None,
            pinned: false,
            playing_audio: false,
            muted: false,
            loading: false,
            zoom: self.ui_zoom,
        });
        self.active = self.tabs.len() - 1;
        self.sidebar_focused = false;
        self.inspector_focused = false;

        if let Some(tab) = self.tabs.get(self.active) {
            let _ = tab.webview.set_visible(true);
            let _ = tab.webview.focus();
        }

        self.sync_window_title(window);
        self.broadcast_tabs();
        Ok(())
    }

    pub fn push_downloads_if_open(&self, store: &Store) {
        let Some(tab) = self.tabs.iter().find(|t| t.is_downloads) else {
            return;
        };
        if let Ok(json) = serde_json::to_string(&store.data.downloads) {
            let script = format!(
                "window.__DOWNLOADS_UPDATE__ && window.__DOWNLOADS_UPDATE__({json});"
            );
            let _ = tab.webview.evaluate_script(&script);
        }
    }

    pub fn open_otp_tab(
        &mut self,
        window: &Window,
        proxy: &EventLoopProxy<UserEvent>,
    ) -> wry::Result<()> {
        if let Some(existing_idx) = self.tabs.iter().position(|t| t.is_otp) {
            self.sidebar_focused = false;
            self.inspector_focused = false;
            self.switch_to(window, existing_idx);
            if let Some(tab) = self.tabs.get(existing_idx) {
                let _ = tab.webview.focus();
            }
            return Ok(());
        }

        let id = self.next_id;
        self.next_id += 1;

        let bounds = self.page_rect(window);
        let tab_proxy = proxy.clone();
        let otp_token = self.session_token.clone();
        let otp_html = OTP_HTML.replace(IPC_TOKEN_PLACEHOLDER, &self.session_token);

        let webview = WebViewBuilder::new()
            .with_html(otp_html)
            .with_bounds(bounds)
            .with_ipc_handler(move |req| {
                let body = req.body();
                match parse_ipc(body, &otp_token) {
                    Ok(msg) => {
                        let _ = tab_proxy.send_event(UserEvent::Ipc { tab_id: id, msg });
                    }
                    Err(err) => {
                        eprintln!("rejected otp ipc message: {err}");
                    }
                }
            })
            .build_as_child(window)?;
        round_webview_corners(&webview, WEBVIEW_CORNER_RADIUS);

        if let Some(prev) = self.tabs.get(self.active) {
            let _ = prev.webview.set_visible(false);
        }

        self.tabs.push(Tab {
            id,
            webview,
            title: "OTP / 2FA".to_string(),
            url: "vim-browser://otp".to_string(),
            open_cmd_on_load: false,
            is_dashboard: false,
            is_settings: false,
            is_downloads: false,
            is_otp: true,
            is_passwords: false,
            is_popup: false,
            popup_opener_id: None,
            pinned: false,
            playing_audio: false,
            muted: false,
            loading: false,
            zoom: self.ui_zoom,
        });
        self.active = self.tabs.len() - 1;
        self.sidebar_focused = false;
        self.inspector_focused = false;

        if let Some(tab) = self.tabs.get(self.active) {
            let _ = tab.webview.set_visible(true);
            let _ = tab.webview.focus();
        }

        self.sync_window_title(window);
        self.broadcast_tabs();
        Ok(())
    }

    pub fn push_otp_if_open(
        &self,
        vault: &OtpVault,
        backup_paths: &[crate::storage::BackupPathStatus],
        notice: Option<&str>,
        is_err: bool,
    ) {
        let Some(tab) = self.tabs.iter().find(|t| t.is_otp) else {
            return;
        };
        let entries = vault.live_entries();
        if let (Ok(e_json), Ok(b_json), Ok(n_json)) = (
            serde_json::to_string(&entries),
            serde_json::to_string(backup_paths),
            serde_json::to_string(&notice),
        ) {
            let script = format!(
                "window.__OTP_UPDATE__ && window.__OTP_UPDATE__({e_json}, {b_json}, {n_json}, {is_err});"
            );
            let _ = tab.webview.evaluate_script(&script);
        }
    }

    pub fn push_otp_overlay_to_active(&self, vault: &OtpVault) {
        let Some(wv) = self.active_webview() else {
            return;
        };
        let entries = vault.live_entries();
        if let Ok(json) = serde_json::to_string(&entries) {
            let script = format!(
                "window.__VIM_BROWSER_OTP_OVERLAY__ && window.__VIM_BROWSER_OTP_OVERLAY__({json});"
            );
            let _ = wv.evaluate_script(&script);
        }
    }

    pub fn push_op_overlay_to_active(&self, items: &[crate::onepassword::OpLoginSummary]) {
        let Some(wv) = self.active_webview() else {
            return;
        };
        if let Ok(json) = serde_json::to_string(items) {
            let script = format!(
                "window.__VIM_BROWSER_OP_OVERLAY__ && window.__VIM_BROWSER_OP_OVERLAY__({json});"
            );
            let _ = wv.evaluate_script(&script);
        }
    }

    pub fn push_op_fill_to_active(
        &self,
        creds: &crate::onepassword::OpCredentials,
        auto_submit: bool,
    ) {
        let Some(wv) = self.active_webview() else {
            return;
        };
        if let Ok(json) = serde_json::to_string(creds) {
            let script = format!(
                "window.__VIM_BROWSER_OP_FILL__ && window.__VIM_BROWSER_OP_FILL__({json}, {auto_submit});"
            );
            let _ = wv.evaluate_script(&script);
        }
    }

    pub fn push_op_edit_to_active(&self, item: &crate::onepassword::OpEditItem) {
        let Some(wv) = self.active_webview() else {
            return;
        };
        if let Ok(json) = serde_json::to_string(item) {
            let script = format!(
                "window.__VIM_BROWSER_OP_EDIT__ && window.__VIM_BROWSER_OP_EDIT__({json});"
            );
            let _ = wv.evaluate_script(&script);
        }
    }

    pub fn push_otp_qr(&self, title: &str, uri: &str, svg: &str) {
        let Some(tab) = self.tabs.iter().find(|t| t.is_otp) else {
            return;
        };
        if let (Ok(t_json), Ok(u_json), Ok(s_json)) = (
            serde_json::to_string(title),
            serde_json::to_string(uri),
            serde_json::to_string(svg),
        ) {
            let script = format!(
                "window.__OTP_QR__ && window.__OTP_QR__({t_json}, {u_json}, {s_json});"
            );
            let _ = tab.webview.evaluate_script(&script);
        }
    }

    pub fn open_passwords_tab(
        &mut self,
        window: &Window,
        proxy: &EventLoopProxy<UserEvent>,
    ) -> wry::Result<()> {
        if let Some(existing_idx) = self.tabs.iter().position(|t| t.is_passwords) {
            self.sidebar_focused = false;
            self.inspector_focused = false;
            self.switch_to(window, existing_idx);
            if let Some(tab) = self.tabs.get(existing_idx) {
                let _ = tab.webview.focus();
            }
            return Ok(());
        }

        let id = self.next_id;
        self.next_id += 1;

        let bounds = self.page_rect(window);
        let tab_proxy = proxy.clone();
        let pw_token = self.session_token.clone();
        let pw_html = PASSWORDS_HTML.replace(IPC_TOKEN_PLACEHOLDER, &self.session_token);

        let webview = WebViewBuilder::new()
            .with_html(pw_html)
            .with_bounds(bounds)
            .with_ipc_handler(move |req| {
                let body = req.body();
                match parse_ipc(body, &pw_token) {
                    Ok(msg) => {
                        let _ = tab_proxy.send_event(UserEvent::Ipc { tab_id: id, msg });
                    }
                    Err(err) => {
                        eprintln!("rejected passwords ipc message: {err}");
                    }
                }
            })
            .build_as_child(window)?;
        round_webview_corners(&webview, WEBVIEW_CORNER_RADIUS);

        if let Some(prev) = self.tabs.get(self.active) {
            let _ = prev.webview.set_visible(false);
        }

        self.tabs.push(Tab {
            id,
            webview,
            title: "Passwords".to_string(),
            url: "vim-browser://passwords".to_string(),
            open_cmd_on_load: false,
            is_dashboard: false,
            is_settings: false,
            is_downloads: false,
            is_otp: false,
            is_passwords: true,
            is_popup: false,
            popup_opener_id: None,
            pinned: false,
            playing_audio: false,
            muted: false,
            loading: false,
            zoom: self.ui_zoom,
        });
        self.active = self.tabs.len() - 1;
        self.sidebar_focused = false;
        self.inspector_focused = false;

        if let Some(tab) = self.tabs.get(self.active) {
            let _ = tab.webview.set_visible(true);
            let _ = tab.webview.focus();
        }

        self.sync_window_title(window);
        self.broadcast_tabs();
        Ok(())
    }

    pub fn push_passwords_if_open(
        &self,
        vault: &PasswordVault,
        backup_paths: &[crate::storage::BackupPathStatus],
        notice: Option<&str>,
        is_err: bool,
    ) {
        let Some(tab) = self.tabs.iter().find(|t| t.is_passwords) else {
            return;
        };
        let list = vault.summaries();
        if let (Ok(l_json), Ok(b_json), Ok(n_json)) = (
            serde_json::to_string(&list),
            serde_json::to_string(backup_paths),
            serde_json::to_string(&notice),
        ) {
            let script = format!(
                "window.__PASSWORDS_UPDATE__ && window.__PASSWORDS_UPDATE__({l_json}, {b_json}, {n_json}, {is_err});"
            );
            let _ = tab.webview.evaluate_script(&script);
        }
    }

    pub fn push_password_edit(&self, entry: &crate::passwords::PasswordEntry) {
        let Some(tab) = self.tabs.iter().find(|t| t.is_passwords) else {
            return;
        };
        if let Ok(json) = serde_json::to_string(entry) {
            let script = format!("window.__PASSWORDS_EDIT__ && window.__PASSWORDS_EDIT__({json});");
            let _ = tab.webview.evaluate_script(&script);
        }
    }

    pub fn push_generated_password(&self, pw: &str) {
        let Some(tab) = self.tabs.iter().find(|t| t.is_passwords) else {
            return;
        };
        if let Ok(json) = serde_json::to_string(pw) {
            let script =
                format!("window.__PASSWORDS_GENERATED__ && window.__PASSWORDS_GENERATED__({json});");
            let _ = tab.webview.evaluate_script(&script);
        }
    }

    pub fn push_passwords_overlay_to_active(&self, vault: &PasswordVault) {
        let Some(wv) = self.active_webview() else {
            return;
        };
        let list = vault.summaries();
        if let Ok(json) = serde_json::to_string(&list) {
            let script = format!(
                "window.__VIM_BROWSER_PW_OVERLAY__ && window.__VIM_BROWSER_PW_OVERLAY__({json});"
            );
            let _ = wv.evaluate_script(&script);
        }
    }

    pub fn push_voice_status_to_active(&self, open: bool, status: &str, level: f32, secs: u64) {
        let Some(wv) = self.active_webview() else {
            return;
        };
        if let Ok(s_json) = serde_json::to_string(status) {
            let script = format!(
                "window.__VIM_VOICE_STATUS__ && window.__VIM_VOICE_STATUS__({open}, {s_json}, {level:.3}, {secs});"
            );
            let _ = wv.evaluate_script(&script);
        }
    }

    pub fn push_voice_insert_to_active(&self, text: &str) {
        let Some(wv) = self.active_webview() else {
            return;
        };
        if let Ok(t_json) = serde_json::to_string(text) {
            let script = format!(
                "window.__VIM_VOICE_INSERT__ && window.__VIM_VOICE_INSERT__({t_json});"
            );
            let _ = wv.evaluate_script(&script);
        }
    }

    pub fn agent_status_json(&self) -> serde_json::Value {
        let tabs: Vec<serde_json::Value> = self
            .tabs
            .iter()
            .enumerate()
            .map(|(index, t)| {
                serde_json::json!({
                    "index": index,
                    "id": t.id,
                    "title": t.title,
                    "url": t.url,
                    "pinned": t.pinned,
                    "protected": t.is_otp || t.is_passwords || t.is_settings,
                })
            })
            .collect();
        serde_json::json!({
            "ok": true,
            "version": env!("CARGO_PKG_VERSION"),
            "pid": std::process::id(),
            "active_tab": self.active,
            "tabs": tabs,
        })
    }

    pub fn create_tab_returning_id(
        &mut self,
        window: &Window,
        proxy: &EventLoopProxy<UserEvent>,
        url: &str,
        activate: bool,
    ) -> wry::Result<usize> {
        let new_id = self.next_id;
        self.create_tab_with_options(window, proxy, url, false, false, activate)?;
        Ok(new_id)
    }

    pub fn close_tab_by_id(&mut self, window: &Window, tab_id: usize) -> bool {
        if let Some(idx) = self.tabs.iter().position(|t| t.id == tab_id) {
            self.close_tab_at(window, idx)
        } else {
            false
        }
    }

    pub fn agent_tab(&self, tab_id: Option<usize>) -> Option<&Tab> {
        match tab_id {
            Some(id) => self.tabs.iter().find(|t| t.id == id),
            None => self.active_tab(),
        }
    }

    pub fn agent_is_protected_tab(&self, tab_id: Option<usize>) -> bool {
        self.agent_tab(tab_id)
            .map(|t| t.is_otp || t.is_passwords || t.is_settings)
            .unwrap_or(false)
    }

    pub fn agent_navigate(&self, tab_id: Option<usize>, url: &str) -> Result<usize, String> {
        if self.agent_is_protected_tab(tab_id) {
            return Err("blocked on protected vault/settings tab".to_string());
        }
        let Some(tab) = self.agent_tab(tab_id) else {
            return Err("tab not found".to_string());
        };
        let id = tab.id;
        load_url_or_file(&tab.webview, url).map_err(|e| e.to_string())?;
        Ok(id)
    }

    pub fn agent_dispatch_key(
        &self,
        tab_id: Option<usize>,
        key: &str,
        ctrl: bool,
        meta: bool,
        shift: bool,
        alt: bool,
    ) -> Result<(), String> {
        if self.agent_is_protected_tab(tab_id) {
            return Err("blocked on protected vault/settings tab".to_string());
        }
        let Some(tab) = self.agent_tab(tab_id) else {
            return Err("tab not found".to_string());
        };
        let t_json = serde_json::to_string(&self.session_token).map_err(|e| e.to_string())?;
        let k_json = serde_json::to_string(key).map_err(|e| e.to_string())?;
        let opts = serde_json::json!({
            "ctrl": ctrl,
            "meta": meta,
            "shift": shift,
            "alt": alt,
        });
        let script = format!(
            "window.__VIM_AGENT_KEY__ && window.__VIM_AGENT_KEY__({t_json}, {k_json}, {opts});"
        );
        tab.webview.evaluate_script(&script).map_err(|e| e.to_string())
    }

    pub fn agent_eval(&self, tab_id: Option<usize>, req_id: u64, js: &str) -> Result<(), String> {
        if self.agent_is_protected_tab(tab_id) {
            return Err("blocked on protected vault/settings tab".to_string());
        }
        let Some(tab) = self.agent_tab(tab_id) else {
            return Err("tab not found".to_string());
        };
        let t_json = serde_json::to_string(&self.session_token).map_err(|e| e.to_string())?;
        // Execute directly via WKWebView evaluate_script (exempt from page script-src / unsafe-eval CSP)
        // and send the result back through the token-authenticated __VIM_AGENT_REPLY__ hook.
        let script = format!(
            "(async () => {{ try {{ const __r = await (async () => {{ {js} }})(); window.__VIM_AGENT_REPLY__ && window.__VIM_AGENT_REPLY__({t_json}, {req_id}, true, __r); }} catch (__e) {{ window.__VIM_AGENT_REPLY__ && window.__VIM_AGENT_REPLY__({t_json}, {req_id}, false, (__e && __e.message) || String(__e)); }} }})();"
        );
        tab.webview.evaluate_script(&script).map_err(|e| e.to_string())
    }

    pub fn capture_window_png(&self, window: &Window) -> Result<Vec<u8>, String> {
        #[cfg(target_os = "macos")]
        {
            use objc2::msg_send;
            use objc2::runtime::AnyObject;
            use tao::platform::macos::WindowExtMacOS;

            let wid: isize = unsafe {
                let ns_win = window.ns_window() as *mut AnyObject;
                if ns_win.is_null() {
                    return Err("window handle unavailable".to_string());
                }
                msg_send![ns_win, windowNumber]
            };
            let shot_dir = crate::agent::agent_socket_path()
                .parent()
                .map(|p| p.to_path_buf())
                .unwrap_or_else(std::env::temp_dir);
            let _ = std::fs::create_dir_all(&shot_dir);
            let out_path = shot_dir.join(format!(".shot-{}.png", std::process::id()));
            let status = std::process::Command::new("/usr/sbin/screencapture")
                .args(["-l", &wid.to_string(), "-o", "-x"])
                .arg(&out_path)
                .status()
                .map_err(|e| format!("screencapture spawn failed: {e}"))?;
            if !status.success() {
                let _ = std::fs::remove_file(&out_path);
                return Err("screencapture returned non-zero (check Screen Recording permission)".to_string());
            }
            let bytes = std::fs::read(&out_path).map_err(|e| format!("read screenshot failed: {e}"))?;
            let _ = std::fs::remove_file(&out_path);
            Ok(bytes)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = window;
            Err("screenshot only supported on macOS".to_string())
        }
    }
}
