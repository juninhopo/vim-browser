mod adblock;
mod agent;
mod downloads;
mod files;
mod ipc;
mod metrics;
mod onepassword;
mod otp;
mod passwords;
mod storage;
mod tabs;
mod updater;
mod voice;

use std::fs::OpenOptions;
use std::io::Write;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use ipc::IpcMessage;
use tabs::TabManager;
use tao::{
    dpi::LogicalSize,
    event::{Event, StartCause, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder},
    window::WindowBuilder,
};

pub const HOME_URL: &str = "https://duckduckgo.com";
pub const RUNTIME_JS: &str = concat!(
    include_str!("runtime/core.js"),
    "\n",
    include_str!("runtime/picker.js"),
    "\n",
    include_str!("runtime/find.js"),
    "\n",
    include_str!("runtime/visual.js"),
    "\n",
    include_str!("runtime/hints.js"),
    "\n",
    include_str!("runtime/video.js"),
    "\n",
    include_str!("runtime/vim_input.js"),
    "\n",
    include_str!("runtime/keys.js"),
    "\n",
    include_str!("runtime/hud.js"),
);
pub const INSPECTOR_JS: &str = include_str!("runtime/inspector_agent.js");
pub const SUBFRAME_JS: &str = include_str!("runtime/subframe.js");
pub const INSPECTOR_HTML: &str = include_str!("ui/inspector.html");
pub const SIDEBAR_HTML: &str = include_str!("ui/sidebar.html");
pub const STATUSBAR_HTML: &str = include_str!("ui/statusbar.html");
pub const DASHBOARD_HTML: &str = include_str!("ui/dashboard.html");
pub const SETTINGS_HTML: &str = include_str!("ui/settings.html");
pub const DOWNLOADS_HTML: &str = include_str!("ui/downloads.html");
pub const OTP_HTML: &str = include_str!("ui/otp.html");
pub const PASSWORDS_HTML: &str = include_str!("ui/passwords.html");
const APP_ICON_PNG: &[u8] = include_bytes!("../assets/icon.png");
const LOG_PATH: &str = "/tmp/vim-browser.log";

static LOG_FILE: OnceLock<Mutex<Option<std::fs::File>>> = OnceLock::new();

pub fn log_line(msg: &str) {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let h = (secs / 3600) % 24;
    let m = (secs / 60) % 60;
    let s = secs % 60;
    let line = format!("[{h:02}:{m:02}:{s:02}] {msg}");
    eprintln!("{line}");

    let lock = LOG_FILE.get_or_init(|| {
        let file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(LOG_PATH)
            .ok();
        Mutex::new(file)
    });
    if let Ok(mut guard) = lock.lock() {
        if let Some(file) = guard.as_mut() {
            let _ = writeln!(file, "{line}");
            let _ = file.flush();
        }
    }
}

#[cfg(target_os = "macos")]
fn set_dock_icon(png_bytes: &[u8]) {
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};

    unsafe {
        let data: *mut AnyObject = msg_send![
            class!(NSData),
            dataWithBytes: png_bytes.as_ptr(),
            length: png_bytes.len()
        ];
        if data.is_null() {
            return;
        }
        let alloc: *mut AnyObject = msg_send![class!(NSImage), alloc];
        let image: *mut AnyObject = msg_send![alloc, initWithData: data];
        if image.is_null() {
            return;
        }
        let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
        if !app.is_null() {
            let _: () = msg_send![app, setApplicationIconImage: image];
        }
        let _: () = msg_send![image, release];
    }
}

#[cfg(target_os = "macos")]
fn setup_macos_edit_menu() {
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send, sel};
    use std::ffi::CString;

    unsafe fn ns_string(s: &str) -> *mut AnyObject {
        let c = CString::new(s).unwrap_or_default();
        unsafe { msg_send![class!(NSString), stringWithUTF8String: c.as_ptr()] }
    }

    unsafe fn add_item(
        menu: *mut AnyObject,
        title: &str,
        action: objc2::runtime::Sel,
        key: &str,
        shift: bool,
    ) {
        unsafe {
            let t = ns_string(title);
            let k = ns_string(key);
            let alloc: *mut AnyObject = msg_send![class!(NSMenuItem), alloc];
            let item: *mut AnyObject = msg_send![
                alloc,
                initWithTitle: t,
                action: action,
                keyEquivalent: k
            ];
            if shift {
                // NSEventModifierFlagCommand (1 << 20) | NSEventModifierFlagShift (1 << 17)
                let mask: usize = (1 << 20) | (1 << 17);
                let _: () = msg_send![item, setKeyEquivalentModifierMask: mask];
            }
            let _: () = msg_send![menu, addItem: item];
            let _: () = msg_send![item, release];
        }
    }

    unsafe {
        let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
        if app.is_null() {
            return;
        }

        let main_menu_alloc: *mut AnyObject = msg_send![class!(NSMenu), alloc];
        let main_menu: *mut AnyObject = msg_send![main_menu_alloc, init];

        // App menu (required as first item on macOS).
        let app_menu_item_alloc: *mut AnyObject = msg_send![class!(NSMenuItem), alloc];
        let app_menu_item: *mut AnyObject = msg_send![app_menu_item_alloc, init];
        let app_menu_alloc: *mut AnyObject = msg_send![class!(NSMenu), alloc];
        let app_menu: *mut AnyObject = msg_send![app_menu_alloc, init];
        add_item(app_menu, "Quit vim-browser", sel!(terminate:), "q", false);
        let _: () = msg_send![app_menu_item, setSubmenu: app_menu];
        let _: () = msg_send![main_menu, addItem: app_menu_item];

        // Edit menu — enables Cmd+C, Cmd+V, Cmd+X, Cmd+A, Cmd+Z, Cmd+Shift+Z in all WKWebViews.
        let edit_item_alloc: *mut AnyObject = msg_send![class!(NSMenuItem), alloc];
        let edit_item: *mut AnyObject = msg_send![edit_item_alloc, init];
        let edit_title = ns_string("Edit");
        let edit_menu_alloc: *mut AnyObject = msg_send![class!(NSMenu), alloc];
        let edit_menu: *mut AnyObject = msg_send![edit_menu_alloc, initWithTitle: edit_title];

        add_item(edit_menu, "Undo", sel!(undo:), "z", false);
        add_item(edit_menu, "Redo", sel!(redo:), "z", true);
        add_item(edit_menu, "Cut", sel!(cut:), "x", false);
        add_item(edit_menu, "Copy", sel!(copy:), "c", false);
        add_item(edit_menu, "Paste", sel!(paste:), "v", false);
        add_item(edit_menu, "Select All", sel!(selectAll:), "a", false);

        let _: () = msg_send![edit_item, setSubmenu: edit_menu];
        let _: () = msg_send![main_menu, addItem: edit_item];

        let _: () = msg_send![app, setMainMenu: main_menu];

        let _: () = msg_send![app_menu, release];
        let _: () = msg_send![app_menu_item, release];
        let _: () = msg_send![edit_menu, release];
        let _: () = msg_send![edit_item, release];
        let _: () = msg_send![main_menu, release];
    }
}

#[cfg(not(target_os = "macos"))]
fn set_dock_icon(_png_bytes: &[u8]) {}

fn friendly_origin_label(origin: &str) -> String {
    let host = origin
        .trim()
        .trim_start_matches("www.")
        .to_ascii_lowercase();
    if host.contains("whatsapp.com") {
        "WhatsApp".to_string()
    } else if host.contains("slack.com") {
        "Slack".to_string()
    } else if host == "mail.google.com" {
        "Gmail".to_string()
    } else if host.contains("github.com") {
        "GitHub".to_string()
    } else if host.contains("linear.app") {
        "Linear".to_string()
    } else if host.contains("discord.com") {
        "Discord".to_string()
    } else if host.contains("gemini.google.com") {
        "Gemini".to_string()
    } else if host.contains("calendar.google.com") {
        "Google Calendar".to_string()
    } else {
        host
    }
}

#[cfg(target_os = "macos")]
#[link(name = "UserNotifications", kind = "framework")]
unsafe extern "C" {}

#[cfg(target_os = "macos")]
fn is_running_in_app_bundle() -> bool {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.to_str().map(|s| s.contains(".app/Contents/MacOS/")))
        .unwrap_or(false)
}

#[cfg(target_os = "macos")]
static NOTIF_PROXY: OnceLock<tao::event_loop::EventLoopProxy<UserEvent>> = OnceLock::new();

#[cfg(target_os = "macos")]
fn install_macos_notification_delegate(proxy: tao::event_loop::EventLoopProxy<UserEvent>) {
    use objc2::runtime::{AnyClass, AnyObject, ClassBuilder, Sel};
    use objc2::{class, msg_send, sel};

    let _ = NOTIF_PROXY.set(proxy);

    extern "C" fn will_present(
        _this: *mut AnyObject,
        _cmd: Sel,
        _center: *mut AnyObject,
        _notif: *mut AnyObject,
        completion: *mut AnyObject,
    ) {
        if !completion.is_null() {
            unsafe {
                // UNNotificationPresentationOptionBanner (1<<4) | Sound (1<<1) = 18
                let block = completion as *const block2::Block<dyn Fn(usize)>;
                (*block).call((18usize,));
            }
        }
    }

    extern "C" fn did_receive(
        _this: *mut AnyObject,
        _cmd: Sel,
        _center: *mut AnyObject,
        response: *mut AnyObject,
        completion: *mut AnyObject,
    ) {
        unsafe {
            if !response.is_null() {
                let notif: *mut AnyObject = msg_send![response, notification];
                if !notif.is_null() {
                    let req: *mut AnyObject = msg_send![notif, request];
                    if !req.is_null() {
                        let id_obj: *mut AnyObject = msg_send![req, identifier];
                        if !id_obj.is_null() {
                            let cstr: *const std::ffi::c_char = msg_send![id_obj, UTF8String];
                            if !cstr.is_null() {
                                let id_str = std::ffi::CStr::from_ptr(cstr).to_string_lossy();
                                // Format: "vb-<tab_id>-<notif_id>-<ts>"
                                let parts: Vec<&str> = id_str.splitn(4, '-').collect();
                                if parts.len() >= 3 && parts[0] == "vb" {
                                    if let Ok(tab_id) = parts[1].parse::<usize>() {
                                        let notif_id = parts[2].to_string();
                                        if let Some(p) = NOTIF_PROXY.get() {
                                            let _ = p.send_event(UserEvent::NotificationClicked {
                                                tab_id,
                                                notif_id,
                                            });
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if !completion.is_null() {
                let block = completion as *const block2::Block<dyn Fn()>;
                (*block).call(());
            }
        }
    }

    unsafe {
        let cls_name = c"VimBrowserNotifDelegate";
        let cls: &AnyClass = if let Some(existing) = AnyClass::get(cls_name) {
            existing
        } else {
            let mut builder = ClassBuilder::new(cls_name, class!(NSObject))
                .expect("failed to register VimBrowserNotifDelegate");
            builder.add_method(
                sel!(userNotificationCenter:willPresentNotification:withCompletionHandler:),
                will_present as extern "C" fn(*mut AnyObject, Sel, *mut AnyObject, *mut AnyObject, *mut AnyObject),
            );
            builder.add_method(
                sel!(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:),
                did_receive as extern "C" fn(*mut AnyObject, Sel, *mut AnyObject, *mut AnyObject, *mut AnyObject),
            );
            builder.register()
        };
        let delegate: *mut AnyObject = msg_send![cls, new];
        let center: *mut AnyObject =
            msg_send![class!(UNUserNotificationCenter), currentNotificationCenter];
        if !center.is_null() && !delegate.is_null() {
            let _: () = msg_send![center, setDelegate: delegate];
            // Leak delegate intentionally for the app lifetime (UNUserNotificationCenter holds weak ref).
            let _ = delegate;
        }
    }
}

#[cfg(target_os = "macos")]
fn request_macos_notification_auth(proxy: tao::event_loop::EventLoopProxy<UserEvent>) {
    if !is_running_in_app_bundle() {
        return;
    }
    install_macos_notification_delegate(proxy);
    use block2::RcBlock;
    use objc2::runtime::{AnyObject, Bool};
    use objc2::{class, msg_send};

    // UNAuthorizationOptionBadge (1) | Sound (2) | Alert (4) = 7
    const AUTH_OPTIONS: usize = 1 | 2 | 4;
    let completion = RcBlock::new(|_granted: Bool, _err: *mut AnyObject| {});
    unsafe {
        let center: *mut AnyObject =
            msg_send![class!(UNUserNotificationCenter), currentNotificationCenter];
        if !center.is_null() {
            let _: () = msg_send![
                center,
                requestAuthorizationWithOptions: AUTH_OPTIONS,
                completionHandler: &*completion
            ];
            std::mem::forget(completion);
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn request_macos_notification_auth(_proxy: tao::event_loop::EventLoopProxy<UserEvent>) {}

#[cfg(target_os = "macos")]
fn activate_macos_app() {
    use objc2::runtime::{AnyObject, Bool};
    use objc2::{class, msg_send};
    unsafe {
        let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
        if !app.is_null() {
            let _: () = msg_send![app, activateIgnoringOtherApps: Bool::YES];
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn activate_macos_app() {}

#[cfg(target_os = "macos")]
fn send_macos_notification(tab_id: usize, notif_id: &str, title: &str, body: &str, origin: &str) {
    let t: String = title.trim().chars().take(120).collect();
    let b: String = body.trim().chars().take(240).collect();
    let sub = friendly_origin_label(origin);

    // When running inside VimBrowser.app (has CFBundleIdentifier + AppIcon.icns), deliver via
    // modern macOS UNUserNotificationCenter so banners display VimBrowser's own V icon!
    if is_running_in_app_bundle() {
        use block2::RcBlock;
        use objc2::runtime::AnyObject;
        use objc2::{class, msg_send};

        let completion = RcBlock::new(|_err: *mut AnyObject| {});
        unsafe {
            let center: *mut AnyObject =
                msg_send![class!(UNUserNotificationCenter), currentNotificationCenter];
            let content: *mut AnyObject = msg_send![class!(UNMutableNotificationContent), new];
            if !center.is_null() && !content.is_null() {
                let make_ns = |s: &str| -> *mut AnyObject {
                    let c = std::ffi::CString::new(s.replace('\0', "")).unwrap_or_default();
                    msg_send![class!(NSString), stringWithUTF8String: c.as_ptr()]
                };
                let _: () = msg_send![content, setTitle: make_ns(&t)];
                let _: () = msg_send![content, setBody: make_ns(&b)];
                if !sub.is_empty() {
                    let _: () = msg_send![content, setSubtitle: make_ns(&sub)];
                }
                let sound: *mut AnyObject = msg_send![class!(UNNotificationSound), defaultSound];
                if !sound.is_null() {
                    let _: () = msg_send![content, setSound: sound];
                }
                let ts_ms = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_millis())
                    .unwrap_or(0);
                let safe_nid: String = notif_id
                    .chars()
                    .filter(|c| c.is_ascii_alphanumeric())
                    .take(16)
                    .collect();
                let id_str = format!("vb-{tab_id}-{safe_nid}-{ts_ms}");
                let req: *mut AnyObject = msg_send![
                    class!(UNNotificationRequest),
                    requestWithIdentifier: make_ns(&id_str),
                    content: content,
                    trigger: std::ptr::null::<AnyObject>()
                ];
                if !req.is_null() {
                    let _: () = msg_send![
                        center,
                        addNotificationRequest: req,
                        withCompletionHandler: &*completion
                    ];
                    std::mem::forget(completion);
                    return;
                }
            }
        }
    }

    // Fallback for `cargo run` dev binary (no .app bundle): safe osascript via argv.
    std::thread::spawn(move || {
        let script = r#"on run argv
  set nTitle to item 1 of argv
  set nBody to item 2 of argv
  set nSub to item 3 of argv
  if nSub is not "" then
    display notification nBody with title nTitle subtitle nSub sound name "Glass"
  else
    display notification nBody with title nTitle sound name "Glass"
  end if
end run"#;
        let _ = std::process::Command::new("/usr/bin/osascript")
            .args(["-e", script, "--", &t, &b, &sub])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    });
}

#[cfg(not(target_os = "macos"))]
fn send_macos_notification(_tab_id: usize, _notif_id: &str, _title: &str, _body: &str, _origin: &str) {}

#[cfg(target_os = "macos")]
fn install_macos_key_monitor(proxy: tao::event_loop::EventLoopProxy<UserEvent>) {
    use block2::RcBlock;
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};

    const KEY_DOWN_MASK: u64 = 1 << 10;
    const MOD_SHIFT: usize = 1 << 17;
    const MOD_CTRL: usize = 1 << 18;
    const MOD_OPT: usize = 1 << 19;
    const MOD_CMD: usize = 1 << 20;

    let block = RcBlock::new(move |event: *mut AnyObject| -> *mut AnyObject {
        if event.is_null() {
            return event;
        }
        unsafe {
            let flags: usize = msg_send![event, modifierFlags];
            let has_cmd = (flags & MOD_CMD) != 0;
            let has_ctrl = (flags & MOD_CTRL) != 0;
            let has_opt = (flags & MOD_OPT) != 0;
            let has_shift = (flags & MOD_SHIFT) != 0;

            let chars_obj: *mut AnyObject = msg_send![event, charactersIgnoringModifiers];
            if chars_obj.is_null() {
                return event;
            }
            let cstr: *const std::ffi::c_char = msg_send![chars_obj, UTF8String];
            if cstr.is_null() {
                return event;
            }
            let key = std::ffi::CStr::from_ptr(cstr).to_string_lossy();

            let msg = if has_ctrl && !has_cmd && !has_opt {
                match key.as_ref() {
                    "h" | "H" => Some(IpcMessage::FocusSidebar),
                    "b" | "B" => Some(IpcMessage::ToggleSidebar),
                    _ => None,
                }
            } else if has_cmd && !has_ctrl && !has_opt {
                match key.as_ref() {
                    "w" | "W" => Some(IpcMessage::CloseTab),
                    "t" if !has_shift => Some(IpcMessage::NewTab {
                        url: None,
                        open_cmd: false,
                    }),
                    "T" | "t" if has_shift => Some(IpcMessage::ReopenTab),
                    "r" | "R" => Some(IpcMessage::Reload),
                    "," => Some(IpcMessage::OpenSettings),
                    "[" if !has_shift => Some(IpcMessage::GoBack),
                    "]" if !has_shift => Some(IpcMessage::GoForward),
                    "{" | "[" if has_shift => Some(IpcMessage::PrevTab),
                    "}" | "]" if has_shift => Some(IpcMessage::NextTab),
                    d if d.len() == 1 && d.as_bytes()[0].is_ascii_digit() && d != "0" => {
                        let idx = (d.as_bytes()[0] - b'1') as usize;
                        Some(IpcMessage::SwitchTab { index: idx })
                    }
                    _ => None,
                }
            } else {
                None
            };

            if let Some(m) = msg {
                let _ = proxy.send_event(UserEvent::Ipc {
                    tab_id: tabs::SIDEBAR_TAB_ID,
                    msg: m,
                });
                return std::ptr::null_mut();
            }
        }
        event
    });

    unsafe {
        let monitor: *mut AnyObject = msg_send![
            class!(NSEvent),
            addLocalMonitorForEventsMatchingMask: KEY_DOWN_MASK,
            handler: &*block
        ];
        let _ = monitor;
        std::mem::forget(block);
    }
}

#[cfg(not(target_os = "macos"))]
fn install_macos_key_monitor(_proxy: tao::event_loop::EventLoopProxy<UserEvent>) {}

#[cfg(target_os = "macos")]
pub fn style_macos_window_bg(window: &tao::window::Window, light: bool) {
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    use tao::platform::macos::WindowExtMacOS;

    unsafe {
        let ns_win = window.ns_window() as *mut AnyObject;
        if ns_win.is_null() {
            return;
        }
        // Dark: Obsidian #0d111a | Light: Slate #eef2f6
        let (r, g, b) = if light {
            (238.0_f64 / 255.0, 242.0_f64 / 255.0, 246.0_f64 / 255.0)
        } else {
            (13.0_f64 / 255.0, 17.0_f64 / 255.0, 26.0_f64 / 255.0)
        };
        let color: *mut AnyObject = msg_send![
            class!(NSColor),
            colorWithSRGBRed: r,
            green: g,
            blue: b,
            alpha: 1.0_f64
        ];
        if !color.is_null() {
            let _: () = msg_send![ns_win, setBackgroundColor: color];
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn setup_macos_edit_menu() {}

#[cfg(not(target_os = "macos"))]
pub fn style_macos_window_bg(_window: &tao::window::Window, _light: bool) {}

pub enum UserEvent {
    Ipc { tab_id: usize, msg: IpcMessage },
    Toast { message: String, is_error: bool },
    UpdateChecked {
        res: Result<updater::UpdateInfo, String>,
        silent_if_current: bool,
    },
    UpdateInstalled(Result<String, String>),
    NativeDownloadStarted { url: String, path: String, filename: String },
    NativeDownloadCompleted { url: String, success: bool },
    BgDownloadFinished {
        id: u64,
        res: Result<(std::path::PathBuf, u64), String>,
    },
    QrDecoded(Result<String, String>),
    OpItemsLoaded(Result<Vec<onepassword::OpLoginSummary>, String>),
    OpCredentialsLoaded {
        res: Result<onepassword::OpCredentials, String>,
        auto_submit: bool,
    },
    OpLoginCreated(Result<onepassword::OpCredentials, String>),
    OpEditLoaded(Result<onepassword::OpEditItem, String>),
    OpLoginUpdated(Result<onepassword::OpCredentials, String>),
    BackupFolderPicked(Option<String>),
    RestoreFolderPicked(Option<String>),
    FilesDropped {
        tab_id: usize,
        paths: Vec<std::path::PathBuf>,
        position: (i32, i32),
    },
    CheckExternalDrives,
    AdoptPopupTab,
    AgentRequest {
        req_id: u64,
        cmd: agent::AgentCommand,
        reply: std::sync::mpsc::Sender<agent::AgentResponse>,
    },
    Voice(voice::VoiceUpdate),
    PageLoad {
        tab_id: usize,
        loading: bool,
        url: String,
    },
    NotificationClicked {
        tab_id: usize,
        notif_id: String,
    },
}

fn main() -> wry::Result<()> {
    let mut store = storage::Store::load();
    let mut otp_vault = otp::OtpVault::load();
    let mut pw_vault = passwords::PasswordVault::load();
    let mut mounted_backup_paths: std::collections::HashSet<String> = store
        .backup_paths_status()
        .into_iter()
        .filter(|s| s.available)
        .map(|s| s.path)
        .collect();
    let mut agent_cli = false;
    let mut cli_arg: Option<String> = None;
    for arg in std::env::args().skip(1) {
        if arg == "--agent" {
            agent_cli = true;
        } else if cli_arg.is_none() {
            cli_arg = Some(arg);
        }
    }
    let raw_target = cli_arg
        .clone()
        .unwrap_or_else(|| store.data.config.home_url.clone());
    let start_url = ipc::normalize_target_with_engine(
        &raw_target,
        &store.data.config.search_engine,
        &store.data.config.home_url,
    );
    log_line(&format!(
        "startup pid={} url={} log={}",
        std::process::id(),
        start_url,
        LOG_PATH
    ));

    #[cfg(target_os = "macos")]
    {
        // Prevent macOS App Nap from throttling WebKit audio, WebRTC video encoding, and
        // screen sharing when VimBrowser is in the background (e.g. Google Meet while coding).
        use objc2::runtime::AnyObject;
        use objc2::{class, msg_send};
        unsafe {
            let proc_info: *mut AnyObject = msg_send![class!(NSProcessInfo), processInfo];
            if !proc_info.is_null() {
                let reason_c = std::ffi::CString::new("VimBrowser real-time media and WebRTC").unwrap();
                let reason: *mut AnyObject =
                    msg_send![class!(NSString), stringWithUTF8String: reason_c.as_ptr()];
                // NSActivityUserInitiatedAllowingIdleSystemSleep (0x00FFFFFF) | NSActivityLatencyCritical (0xFF00000000)
                let opts: u64 = 0x00FF_FFFF | 0xFF00_0000_00;
                let activity: *mut AnyObject =
                    msg_send![proc_info, beginActivityWithOptions: opts, reason: reason];
                if !activity.is_null() {
                    let _: *mut AnyObject = msg_send![activity, retain];
                }
            }
        }
    }

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    set_dock_icon(APP_ICON_PNG);
    let proxy = event_loop.create_proxy();

    let mut window_builder = WindowBuilder::new()
        .with_title("vim-browser")
        .with_inner_size(LogicalSize::new(1440.0, 900.0))
        .with_min_inner_size(LogicalSize::new(800.0, 600.0));
    #[cfg(target_os = "macos")]
    {
        use tao::platform::macos::WindowBuilderExtMacOS;
        window_builder = window_builder
            .with_titlebar_transparent(true)
            .with_title_hidden(true)
            .with_fullsize_content_view(true);
    }
    let window = window_builder
        .build(&event_loop)
        .expect("failed to create window");
    let is_light = store.data.config.theme == "light";
    style_macos_window_bg(&window, is_light);

    let mut tab_manager = TabManager::new(
        &window,
        &proxy,
        store.data.config.sidebar_visible,
        &store.data.config.theme,
        store.data.config.ui_zoom,
        store.data.config.adblock_enabled,
    )?;
    let persist_session = cli_arg.is_none() && !agent_cli;
    let restored = if persist_session && store.data.config.restore_session {
        tab_manager
            .restore_session(&window, &proxy, &store.data.session)
            .unwrap_or(false)
    } else {
        false
    };
    if !restored {
        tab_manager.create_tab(&window, &proxy, &start_url, false)?;
    }

    let mut agent_server: Option<agent::AgentServer> =
        if agent_cli || store.data.config.agent_bridge {
            match agent::AgentServer::start(proxy.clone()) {
                Ok(srv) => {
                    log_line(&format!(
                        "AI Agent Bridge listening on {} (token: {})",
                        agent::agent_socket_path().display(),
                        agent::agent_token_path().display()
                    ));
                    Some(srv)
                }
                Err(err) => {
                    log_line(&format!("AI Agent Bridge failed to start: {err}"));
                    None
                }
            }
        } else {
            None
        };
    let mut pending_agent_evals: std::collections::HashMap<
        u64,
        std::sync::mpsc::Sender<agent::AgentResponse>,
    > = std::collections::HashMap::new();
    let mut voice_session: Option<voice::VoiceSession> = None;

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;

        match event {
            Event::NewEvents(StartCause::Init) => {
                setup_macos_edit_menu();
                install_macos_key_monitor(proxy.clone());
                request_macos_notification_auth(proxy.clone());
                set_dock_icon(APP_ICON_PNG);
                tab_manager.focus_current_pane();
                let bg_proxy = proxy.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(2));
                    let _ = bg_proxy.send_event(UserEvent::UpdateChecked {
                        res: updater::check_for_updates(),
                        silent_if_current: true,
                    });
                });
                // Poll every 8s for newly-plugged external HDs (/Volumes/...) configured as backup paths.
                let vol_proxy = proxy.clone();
                std::thread::spawn(move || loop {
                    std::thread::sleep(std::time::Duration::from_secs(8));
                    if vol_proxy.send_event(UserEvent::CheckExternalDrives).is_err() {
                        break;
                    }
                });
            }
            Event::Opened { urls } => {
                for u in urls {
                    let s = u.to_string();
                    if s.starts_with("http://") || s.starts_with("https://") || s.starts_with("file://") {
                        log_line(&format!("opened external url: {s}"));
                        if tab_manager.create_tab(&window, &proxy, &s, false).is_ok()
                            && persist_session
                        {
                            store.save_session(tab_manager.export_session());
                        }
                    }
                }
                window.set_focus();
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                if persist_session {
                    if persist_session {
                    store.save_session(tab_manager.export_session());
                }
                }
                *control_flow = ControlFlow::Exit;
            }
            Event::LoopDestroyed => {
                if persist_session && !tab_manager.is_empty() {
                    if persist_session {
                    store.save_session(tab_manager.export_session());
                }
                }
            }
            Event::WindowEvent {
                event: WindowEvent::Resized(_),
                ..
            } => {
                tab_manager.resize_all(&window);
            }
            Event::WindowEvent {
                event: WindowEvent::Focused(true),
                ..
            } => {
                tab_manager.focus_current_pane();
            }
            Event::UserEvent(UserEvent::Toast { message, is_error }) => {
                tab_manager.toast_active(&message, is_error);
            }
            Event::UserEvent(UserEvent::AdoptPopupTab) => {
                tab_manager.adopt_pending_popups(&window);
            }
            Event::UserEvent(UserEvent::PageLoad {
                tab_id,
                loading,
                url,
            }) => {
                log_line(&format!(
                    "pageload tab={tab_id} state={} url={}",
                    if loading { "started" } else { "finished" },
                    url.chars().take(120).collect::<String>()
                ));
                tab_manager.set_tab_loading(&window, tab_id, loading, url);
            }
            Event::UserEvent(UserEvent::NotificationClicked { tab_id, notif_id }) => {
                log_line(&format!("notification clicked tab={tab_id} id={notif_id}"));
                activate_macos_app();
                window.set_focus();
                if tab_manager.switch_to_tab_id(&window, tab_id) {
                    if persist_session {
                        store.save_session(tab_manager.export_session());
                    }
                    tab_manager.dispatch_notification_click(tab_id, &notif_id);
                }
            }
            Event::UserEvent(UserEvent::Voice(upd)) => match upd {
                voice::VoiceUpdate::Status { status, level, secs } => {
                    tab_manager.push_voice_status_to_active(true, &status, level, secs);
                }
                voice::VoiceUpdate::Done(text) => {
                    voice_session = None;
                    tab_manager.push_voice_status_to_active(false, "", 0.0, 0);
                    let _ = ipc::copy_text(&text);
                    tab_manager.push_voice_insert_to_active(&text);
                }
                voice::VoiceUpdate::Error(err) => {
                    voice_session = None;
                    tab_manager.push_voice_status_to_active(false, "", 0.0, 0);
                    tab_manager.toast_active(&format!("Voice: {err}"), true);
                }
                voice::VoiceUpdate::Cancelled => {
                    voice_session = None;
                    tab_manager.push_voice_status_to_active(false, "", 0.0, 0);
                    tab_manager.toast_active("Voice dictation cancelled", false);
                }
            },
            Event::UserEvent(UserEvent::AgentRequest { req_id, cmd, reply }) => {
                use agent::{AgentCommand, AgentResponse};
                match cmd {
                    AgentCommand::Status => {
                        let _ = reply.send(AgentResponse::json_ok(tab_manager.agent_status_json()));
                    }
                    AgentCommand::Navigate { url, tab_id } => {
                        let target = ipc::normalize_target_with_engine(
                            &url,
                            &store.data.config.search_engine,
                            &store.data.config.home_url,
                        );
                        match tab_manager.agent_navigate(tab_id, &target) {
                            Ok(id) => {
                                let _ = reply.send(AgentResponse::json_ok(
                                    serde_json::json!({ "ok": true, "tab_id": id, "url": target }),
                                ));
                            }
                            Err(err) => {
                                let code = if err.contains("protected") { 403 } else { 404 };
                                let _ = reply.send(AgentResponse::json_err(code, &err));
                            }
                        }
                    }
                    AgentCommand::NewTab { url, background } => {
                        let target = url
                            .map(|u| {
                                ipc::normalize_target_with_engine(
                                    &u,
                                    &store.data.config.search_engine,
                                    &store.data.config.home_url,
                                )
                            })
                            .unwrap_or_else(|| store.data.config.home_url.clone());
                        match tab_manager.create_tab_returning_id(
                            &window,
                            &proxy,
                            &target,
                            !background,
                        ) {
                            Ok(new_id) => {
                                let mut status = tab_manager.agent_status_json();
                                if let Some(obj) = status.as_object_mut() {
                                    obj.insert("tab_id".to_string(), serde_json::json!(new_id));
                                    obj.insert("background".to_string(), serde_json::json!(background));
                                }
                                let _ = reply.send(AgentResponse::json_ok(status));
                            }
                            Err(err) => {
                                let _ = reply.send(AgentResponse::json_err(500, &err.to_string()));
                            }
                        }
                    }
                    AgentCommand::SwitchTab { index } => {
                        tab_manager.switch_to(&window, index);
                        let _ = reply.send(AgentResponse::json_ok(tab_manager.agent_status_json()));
                    }
                    AgentCommand::CloseTab { tab_id } => {
                        if let Some(id) = tab_id {
                            tab_manager.close_tab_by_id(&window, id);
                        } else {
                            tab_manager.close_active_tab(&window);
                        }
                        let _ = reply.send(AgentResponse::json_ok(tab_manager.agent_status_json()));
                    }
                    AgentCommand::Key {
                        key,
                        ctrl,
                        meta,
                        shift,
                        alt,
                        tab_id,
                    } => match tab_manager.agent_dispatch_key(tab_id, &key, ctrl, meta, shift, alt) {
                        Ok(_) => {
                            let _ = reply.send(AgentResponse::json_ok(
                                serde_json::json!({ "ok": true, "key": key, "tab_id": tab_id }),
                            ));
                        }
                        Err(err) => {
                            let _ = reply.send(AgentResponse::json_err(403, &err));
                        }
                    },
                    AgentCommand::Eval { js, tab_id } => {
                        match tab_manager.agent_eval(tab_id, req_id, &js) {
                            Ok(_) => {
                                pending_agent_evals.insert(req_id, reply);
                            }
                            Err(err) => {
                                let _ = reply.send(AgentResponse::json_err(403, &err));
                            }
                        }
                    }
                    AgentCommand::Text { tab_id } => {
                        let js = "return { title: document.title, url: location.href, text: (document.body ? document.body.innerText : '').slice(0, 40000) };";
                        match tab_manager.agent_eval(tab_id, req_id, js) {
                            Ok(_) => {
                                pending_agent_evals.insert(req_id, reply);
                            }
                            Err(err) => {
                                let _ = reply.send(AgentResponse::json_err(403, &err));
                            }
                        }
                    }
                    AgentCommand::Screenshot => match tab_manager.capture_window_png(&window) {
                        Ok(bytes) => {
                            let _ = reply.send(AgentResponse::png_ok(bytes));
                        }
                        Err(err) => {
                            let _ = reply.send(AgentResponse::json_err(500, &err));
                        }
                    },
                }
            }
            Event::UserEvent(UserEvent::UpdateChecked {
                res,
                silent_if_current,
            }) => match res {
                Ok(info) => {
                    if info.update_available {
                        let msg = format!(
                            "Update available: v{} (current v{}) — open Settings (Cmd+,) to install",
                            info.latest, info.current
                        );
                        tab_manager.toast_active(&msg, false);
                        tab_manager.push_update_to_settings(&info, Some(&msg), false);
                    } else if !silent_if_current {
                        let msg = format!("vim-browser v{} is up to date", info.current);
                        tab_manager.toast_active(&msg, false);
                        tab_manager.push_update_to_settings(&info, Some(&msg), false);
                    }
                }
                Err(err) => {
                    if !silent_if_current {
                        let msg = if err.contains("404") {
                            format!(
                                "v{} (no GitHub Release published yet)",
                                updater::CURRENT_VERSION
                            )
                        } else {
                            format!("Update check failed: {err}")
                        };
                        tab_manager.toast_active(&msg, true);
                        tab_manager.push_settings_if_open(&store, Some(&msg), true);
                    }
                }
            },
            Event::UserEvent(UserEvent::UpdateInstalled(res)) => match res {
                Ok(msg) => {
                    log_line(&msg);
                    if persist_session {
                    store.save_session(tab_manager.export_session());
                }
                    *control_flow = ControlFlow::Exit;
                }
                Err(err) => {
                    let msg = format!("Update install failed: {err}");
                    tab_manager.toast_active(&msg, true);
                    tab_manager.push_settings_if_open(&store, Some(&msg), true);
                }
            },
            Event::UserEvent(UserEvent::NativeDownloadStarted {
                url,
                path,
                filename,
            }) => {
                log_line(&format!("download started: {filename} -> {path}"));
                store.add_download(filename.clone(), url, path, "downloading");
                tab_manager.download_card_active(
                    "downloading",
                    &filename,
                    "Downloading to ~/Downloads · gd to view",
                );
                tab_manager.push_downloads_if_open(&store);
            }
            Event::UserEvent(UserEvent::NativeDownloadCompleted { url, success }) => {
                if let Some(entry) = store.complete_download_by_url(&url, success) {
                    if success {
                        tab_manager.download_card_active(
                            "done",
                            &entry.filename,
                            &format!(
                                "Saved ({}) · press gd or click to open",
                                downloads::format_bytes(entry.bytes)
                            ),
                        );
                    } else {
                        tab_manager.download_card_active(
                            "error",
                            &entry.filename,
                            "Download failed",
                        );
                    }
                    tab_manager.push_downloads_if_open(&store);
                }
            }
            Event::UserEvent(UserEvent::BgDownloadFinished { id, res }) => {
                match res {
                    Ok((path, bytes)) => {
                        let filename = path
                            .file_name()
                            .and_then(|s| s.to_str())
                            .unwrap_or("download")
                            .to_string();
                        let path_s = path.display().to_string();
                        store.complete_download(
                            id,
                            Some(path_s),
                            Some(filename.clone()),
                            bytes,
                            None,
                        );
                        tab_manager.download_card_active(
                            "done",
                            &filename,
                            &format!(
                                "Saved ({}) · press gd or click to open",
                                downloads::format_bytes(bytes)
                            ),
                        );
                    }
                    Err(err) => {
                        store.complete_download(id, None, None, 0, Some(err.clone()));
                        tab_manager.download_card_active("error", "Download failed", &err);
                    }
                }
                tab_manager.push_downloads_if_open(&store);
            }
            Event::UserEvent(UserEvent::QrDecoded(res)) => match res {
                Ok(decoded) => {
                    if decoded.starts_with("otpauth://") {
                        match otp_vault.import_text_or_file(&decoded) {
                            Ok(added) => {
                                let otp_lines = otp_vault
                                    .accounts
                                    .iter()
                                    .map(|a| a.to_otpauth_uri())
                                    .collect::<Vec<_>>()
                                    .join("\n");
                                let pw_csv = if pw_vault.entries.is_empty() {
                                    String::new()
                                } else {
                                    pw_vault.to_csv()
                                };
                                let (backed, _, _) = store.backup_all_available(&otp_lines, &pw_csv);
                                let msg = if added > 0 {
                                    if backed > 0 {
                                        format!("Added 2FA from QR & backed up to {backed} path(s) — press g2")
                                    } else {
                                        "Added 2FA account from QR to Keychain — press g2".to_string()
                                    }
                                } else {
                                    "2FA account from QR already exists in Keychain".to_string()
                                };
                                tab_manager.toast_active(&msg, false);
                                tab_manager.push_otp_if_open(
                                    &otp_vault,
                                    &store.backup_paths_status(),
                                    Some(&msg),
                                    false,
                                );
                            }
                            Err(err) => {
                                tab_manager.toast_active(&format!("QR OTP error: {err}"), true);
                            }
                        }
                    } else {
                        let _ = ipc::copy_text(&decoded);
                        tab_manager.toast_active(
                            &format!("QR copied: {}", decoded.chars().take(60).collect::<String>()),
                            false,
                        );
                    }
                }
                Err(err) => {
                    tab_manager.toast_active(&format!("QR scan failed: {err}"), true);
                }
            },
            Event::UserEvent(UserEvent::OpItemsLoaded(res)) => match res {
                Ok(items) => {
                    tab_manager.push_op_overlay_to_active(&items);
                }
                Err(err) => {
                    tab_manager.toast_active(&err, true);
                }
            },
            Event::UserEvent(UserEvent::OpCredentialsLoaded { res, auto_submit }) => match res {
                Ok(creds) => {
                    if let Some(ref totp) = creds.totp {
                        let _ = ipc::copy_text(totp);
                    }
                    tab_manager.push_op_fill_to_active(&creds, auto_submit);
                }
                Err(err) => {
                    tab_manager.toast_active(&format!("1Password error: {err}"), true);
                }
            },
            Event::UserEvent(UserEvent::OpLoginCreated(res)) => match res {
                Ok(creds) => {
                    let _ = ipc::copy_text(&creds.password);
                    tab_manager.push_op_fill_to_active(&creds, false);
                    tab_manager.toast_active(
                        &format!("1Password: saved \"{}\" · filled & copied!", creds.title),
                        false,
                    );
                }
                Err(err) => {
                    tab_manager.toast_active(&format!("1Password save error: {err}"), true);
                }
            },
            Event::UserEvent(UserEvent::OpEditLoaded(res)) => match res {
                Ok(item) => {
                    tab_manager.push_op_edit_to_active(&item);
                }
                Err(err) => {
                    tab_manager.toast_active(&format!("1Password load error: {err}"), true);
                }
            },
            Event::UserEvent(UserEvent::OpLoginUpdated(res)) => match res {
                Ok(creds) => {
                    if !creds.password.is_empty() {
                        let _ = ipc::copy_text(&creds.password);
                    }
                    tab_manager.toast_active(
                        &format!("1Password: updated \"{}\"!", creds.title),
                        false,
                    );
                }
                Err(err) => {
                    tab_manager.toast_active(&format!("1Password update error: {err}"), true);
                }
            },
            Event::UserEvent(UserEvent::BackupFolderPicked(Some(raw_path))) => {
                let path = raw_path.trim().trim_end_matches('/').to_string();
                if !path.is_empty() {
                    let added = store.add_backup_path(&path);
                    let otp_lines = otp_vault
                        .accounts
                        .iter()
                        .map(|a| a.to_otpauth_uri())
                        .collect::<Vec<_>>()
                        .join("\n");
                    let pw_csv = if pw_vault.entries.is_empty() {
                        String::new()
                    } else {
                        pw_vault.to_csv()
                    };
                    mounted_backup_paths.insert(path.clone());
                    let msg = match store.write_backup_to_path(&path, &otp_lines, &pw_csv) {
                        Ok(dest) => {
                            if added {
                                format!("Sync folder added & synced everything to {dest}")
                            } else {
                                format!("Synced everything to {dest}")
                            }
                        }
                        Err(e) => format!("Sync error: {e}"),
                    };
                    let statuses = store.backup_paths_status();
                    tab_manager.push_settings_if_open(&store, Some(&msg), false);
                    tab_manager.push_otp_if_open(&otp_vault, &statuses, Some(&msg), false);
                    tab_manager.push_passwords_if_open(&pw_vault, &statuses, Some(&msg), false);
                }
            }
            Event::UserEvent(UserEvent::BackupFolderPicked(None)) => {}
            Event::UserEvent(UserEvent::RestoreFolderPicked(Some(raw_path))) => {
                let path = raw_path.trim().trim_end_matches('/').to_string();
                if !path.is_empty() {
                    match store.restore_from_folder(&path) {
                        Ok(summary) => {
                            let mut parts: Vec<String> = Vec::new();
                            if summary.data_restored {
                                parts.push(format!(
                                    "configs, {} bookmarks, {} quickmarks, {} tabs",
                                    summary.bookmarks_count,
                                    summary.quickmarks_count,
                                    summary.tabs_count
                                ));
                                tab_manager.set_theme(&window, &store.data.config.theme);
                                tab_manager.set_adblock(store.data.config.adblock_enabled);
                                if tab_manager.is_sidebar_visible()
                                    != store.data.config.sidebar_visible
                                {
                                    tab_manager.toggle_sidebar(&window);
                                }
                            }
                            if let Some(ref otp_path) = summary.otp_file {
                                if let Ok(n) = otp_vault
                                    .import_text_or_file(&otp_path.display().to_string())
                                {
                                    parts.push(format!("{n} OTP accounts"));
                                }
                            }
                            if let Some(ref pw_path) = summary.passwords_file {
                                if let Ok(n) =
                                    pw_vault.import_csv_or_file(&pw_path.display().to_string())
                                {
                                    parts.push(format!("{n} passwords"));
                                }
                            }
                            mounted_backup_paths.insert(path.clone());
                            let msg = format!(
                                "Restored from {path}: {} (folder linked for auto-sync!)",
                                if parts.is_empty() {
                                    "all up to date".to_string()
                                } else {
                                    parts.join(" · ")
                                }
                            );
                            let statuses = store.backup_paths_status();
                            tab_manager.push_settings_if_open(&store, Some(&msg), false);
                            tab_manager.push_otp_if_open(&otp_vault, &statuses, Some(&msg), false);
                            tab_manager.push_passwords_if_open(
                                &pw_vault,
                                &statuses,
                                Some(&msg),
                                false,
                            );
                        }
                        Err(err) => {
                            tab_manager.push_settings_if_open(&store, Some(&err), true);
                        }
                    }
                }
            }
            Event::UserEvent(UserEvent::RestoreFolderPicked(None)) => {}
            Event::UserEvent(UserEvent::FilesDropped {
                tab_id,
                paths,
                position,
            }) => {
                log_line(&format!(
                    "files_dropped tab={tab_id} count={} pos={position:?}",
                    paths.len()
                ));
                tab_manager.dispatch_dropped_files(tab_id, &paths, position);
            }
            Event::UserEvent(UserEvent::CheckExternalDrives) => {
                let statuses = store.backup_paths_status();
                let otp_lines = otp_vault
                    .accounts
                    .iter()
                    .map(|a| a.to_otpauth_uri())
                    .collect::<Vec<_>>()
                    .join("\n");
                let pw_csv = if pw_vault.entries.is_empty() {
                    String::new()
                } else {
                    pw_vault.to_csv()
                };

                let mut newly_backed = Vec::new();
                for st in &statuses {
                    if st.available && !mounted_backup_paths.contains(&st.path) {
                        mounted_backup_paths.insert(st.path.clone());
                        if store.write_backup_to_path(&st.path, &otp_lines, &pw_csv).is_ok() {
                            newly_backed.push(st.path.clone());
                        }
                    } else if !st.available {
                        mounted_backup_paths.remove(&st.path);
                    }
                }
                if !newly_backed.is_empty() {
                    let msg = format!("HD connected — auto-backed up to {}", newly_backed.join(", "));
                    log_line(&msg);
                    tab_manager.toast_active(&msg, false);
                    tab_manager.push_otp_if_open(&otp_vault, &statuses, Some(&msg), false);
                    tab_manager.push_passwords_if_open(&pw_vault, &statuses, Some(&msg), false);
                }
            }
            Event::UserEvent(UserEvent::Ipc { tab_id, msg }) => {
                match &msg {
                    IpcMessage::RequestStats
                    | IpcMessage::RequestOtp
                    | IpcMessage::RequestOtpOverlay
                    | IpcMessage::RequestCmdSuggestions
                    | IpcMessage::StatusUpdate { .. }
                    | IpcMessage::UpdateMeta { .. }
                    | IpcMessage::UpdateAudio { .. }
                    | IpcMessage::InspectorSnapshot { .. } => {}
                    IpcMessage::AddOtp { .. }
                    | IpcMessage::UpdateOtp { .. }
                    | IpcMessage::ImportOtp { .. }
                    | IpcMessage::AddPassword { .. }
                    | IpcMessage::UpdatePassword { .. }
                    | IpcMessage::ImportPasswords { .. }
                    | IpcMessage::CreateOnePasswordLogin { .. }
                    | IpcMessage::UpdateOnePasswordLogin { .. } => {
                        // Never log OTP or password secrets to terminal or /tmp/vim-browser.log.
                        log_line(&format!("ipc tab={tab_id} msg=VaultWrite(redacted)"));
                    }
                    _ => log_line(&format!("ipc tab={tab_id} msg={msg:?}")),
                }
                match msg {
                IpcMessage::Ready => {
                    tab_manager.handle_ready(tab_id);
                }
                IpcMessage::Navigate { url } => {
                    let target = ipc::normalize_target_with_engine(
                        &url,
                        &store.data.config.search_engine,
                        &store.data.config.home_url,
                    );
                    if let Some(local_path) = files::resolve_local_path(&target) {
                        match files::build_local_view(&local_path, tab_manager.session_token()) {
                            Ok(files::LocalView::Html { title, html }) => {
                                if let Some(wv) = tab_manager.active_webview() {
                                    if let Err(err) = wv.load_html(&html) {
                                        eprintln!("failed to load local view: {err}");
                                    } else {
                                        store.record_visit(&target, &title);
                                        tab_manager.update_meta(&window, tab_id, title, target);
                                    }
                                }
                            }
                            Ok(files::LocalView::OpenExternal(path_s)) => {
                                downloads::open_file(&path_s);
                                tab_manager.toast_active(&format!("Opened externally: {path_s}"), false);
                            }
                            Err(err) => {
                                tab_manager.toast_active(&format!("Cannot open: {err}"), true);
                            }
                        }
                    } else {
                        tab_manager.set_tab_loading(&window, tab_id, true, target.clone());
                        if let Some(wv) = tab_manager.active_webview() {
                            if let Err(err) = tabs::load_url_or_file(wv, &target) {
                                eprintln!("failed to navigate to {target}: {err}");
                                tab_manager.set_tab_loading(&window, tab_id, false, String::new());
                            }
                        }
                    }
                }
                IpcMessage::CopyText { text } => {
                    if let Err(err) = ipc::copy_text(&text) {
                        eprintln!("failed to copy text: {err}");
                    }
                }
                IpcMessage::CopyImage { url, referer } => {
                    let toast_proxy = proxy.clone();
                    std::thread::spawn(move || {
                        let event = match ipc::copy_image_from_url(&url, referer.as_deref()) {
                            Ok((w, h)) => UserEvent::Toast {
                                message: format!("Copied image ({w}x{h})"),
                                is_error: false,
                            },
                            Err(err) => UserEvent::Toast {
                                message: format!("Copy image failed: {err}"),
                                is_error: true,
                            },
                        };
                        let _ = toast_proxy.send_event(event);
                    });
                }
                IpcMessage::CopyImageBase64 { data_url } => {
                    let toast_proxy = proxy.clone();
                    std::thread::spawn(move || {
                        let event = match ipc::copy_image_from_data_url(&data_url) {
                            Ok((w, h)) => UserEvent::Toast {
                                message: format!("Copied image ({w}x{h})"),
                                is_error: false,
                            },
                            Err(err) => UserEvent::Toast {
                                message: format!("Copy image failed: {err}"),
                                is_error: true,
                            },
                        };
                        let _ = toast_proxy.send_event(event);
                    });
                }
                IpcMessage::SaveImage { url, referer } => {
                    let fname = downloads::filename_from_url(&url, "png");
                    let id = store.add_download(fname.clone(), url.clone(), String::new(), "downloading");
                    tab_manager.download_card_active("downloading", &fname, "Saving to ~/Downloads...");
                    tab_manager.push_downloads_if_open(&store);
                    let dl_proxy = proxy.clone();
                    std::thread::spawn(move || {
                        let res = downloads::download_url_to_disk(&url, referer.as_deref());
                        let _ = dl_proxy.send_event(UserEvent::BgDownloadFinished { id, res });
                    });
                }
                IpcMessage::SaveImageBase64 { data_url } => {
                    let id = store.add_download(
                        "image.png".to_string(),
                        "data:image".to_string(),
                        String::new(),
                        "downloading",
                    );
                    tab_manager.download_card_active("downloading", "image.png", "Saving to ~/Downloads...");
                    tab_manager.push_downloads_if_open(&store);
                    let dl_proxy = proxy.clone();
                    std::thread::spawn(move || {
                        let res = downloads::save_data_url_to_disk(&data_url);
                        let _ = dl_proxy.send_event(UserEvent::BgDownloadFinished { id, res });
                    });
                }
                IpcMessage::DownloadUrl { url } => {
                    let target = ipc::normalize_target_with_engine(
                        &url,
                        &store.data.config.search_engine,
                        &store.data.config.home_url,
                    );
                    let fname = downloads::filename_from_url(&target, "");
                    let id = store.add_download(fname.clone(), target.clone(), String::new(), "downloading");
                    tab_manager.download_card_active("downloading", &fname, "Downloading to ~/Downloads...");
                    tab_manager.push_downloads_if_open(&store);
                    let dl_proxy = proxy.clone();
                    std::thread::spawn(move || {
                        let res = downloads::download_url_to_disk(&target, None);
                        let _ = dl_proxy.send_event(UserEvent::BgDownloadFinished { id, res });
                    });
                }
                IpcMessage::OpenDownloads => {
                    if let Err(err) = tab_manager.open_downloads_tab(&window, &proxy) {
                        eprintln!("failed to open downloads: {err}");
                    } else {
                        tab_manager.push_downloads_if_open(&store);
                    }
                }
                IpcMessage::RequestDownloads => {
                    tab_manager.push_downloads_if_open(&store);
                }
                IpcMessage::OpenDownloadedFile { path } => {
                    downloads::open_file(&path);
                }
                IpcMessage::RevealDownloadedFile { path } => {
                    downloads::reveal_in_finder(&path);
                }
                IpcMessage::RemoveDownload { id } => {
                    if store.remove_download(id) {
                        tab_manager.push_downloads_if_open(&store);
                    }
                }
                IpcMessage::ClearDownloads => {
                    store.clear_downloads();
                    tab_manager.push_downloads_if_open(&store);
                }
                IpcMessage::OpenOtp => {
                    if let Err(err) = tab_manager.open_otp_tab(&window, &proxy) {
                        eprintln!("failed to open otp: {err}");
                    } else {
                        tab_manager.push_otp_if_open(
                            &otp_vault,
                            &store.backup_paths_status(),
                            None,
                            false,
                        );
                    }
                }
                IpcMessage::RequestOtp => {
                    tab_manager.push_otp_if_open(
                        &otp_vault,
                        &store.backup_paths_status(),
                        None,
                        false,
                    );
                }
                IpcMessage::RequestOtpOverlay => {
                    tab_manager.push_otp_overlay_to_active(&otp_vault);
                }
                IpcMessage::RequestOnePassword => {
                    tab_manager.toast_active("1Password: loading logins (Touch ID)...", false);
                    let op_proxy = proxy.clone();
                    std::thread::spawn(move || {
                        let res = onepassword::list_logins();
                        let _ = op_proxy.send_event(UserEvent::OpItemsLoaded(res));
                    });
                }
                IpcMessage::FillOnePassword { id, auto_submit } => {
                    tab_manager.toast_active("1Password: fetching credentials...", false);
                    let op_proxy = proxy.clone();
                    std::thread::spawn(move || {
                        let res = onepassword::get_credentials(&id);
                        let _ = op_proxy.send_event(UserEvent::OpCredentialsLoaded {
                            res,
                            auto_submit,
                        });
                    });
                }
                IpcMessage::CreateOnePasswordLogin {
                    title,
                    url,
                    username,
                    password,
                } => {
                    tab_manager.toast_active("1Password: saving new login (Touch ID)...", false);
                    let op_proxy = proxy.clone();
                    std::thread::spawn(move || {
                        let res = onepassword::create_login(&title, &url, &username, &password);
                        let _ = op_proxy.send_event(UserEvent::OpLoginCreated(res));
                    });
                }
                IpcMessage::RequestOnePasswordEdit { id } => {
                    tab_manager.toast_active("1Password: loading login to edit...", false);
                    let op_proxy = proxy.clone();
                    std::thread::spawn(move || {
                        let res = onepassword::get_edit_item(&id);
                        let _ = op_proxy.send_event(UserEvent::OpEditLoaded(res));
                    });
                }
                IpcMessage::UpdateOnePasswordLogin {
                    id,
                    title,
                    url,
                    username,
                    password,
                } => {
                    tab_manager.toast_active("1Password: updating login (Touch ID)...", false);
                    let op_proxy = proxy.clone();
                    std::thread::spawn(move || {
                        let res =
                            onepassword::update_login(&id, &title, &url, &username, &password);
                        let _ = op_proxy.send_event(UserEvent::OpLoginUpdated(res));
                    });
                }
                IpcMessage::OpenPasswords => {
                    if let Err(err) = tab_manager.open_passwords_tab(&window, &proxy) {
                        eprintln!("failed to open passwords: {err}");
                    } else {
                        tab_manager.push_passwords_if_open(
                            &pw_vault,
                            &store.backup_paths_status(),
                            None,
                            false,
                        );
                    }
                }
                IpcMessage::RequestPasswords => {
                    tab_manager.push_passwords_if_open(
                        &pw_vault,
                        &store.backup_paths_status(),
                        None,
                        false,
                    );
                }
                IpcMessage::RequestPasswordsOverlay => {
                    tab_manager.push_passwords_overlay_to_active(&pw_vault);
                }
                IpcMessage::FillSavedPassword { id, auto_submit } => {
                    if let Some(entry) = pw_vault.get(id) {
                        let creds = onepassword::OpCredentials {
                            title: entry.title.clone(),
                            username: entry.username.clone(),
                            password: entry.password.clone(),
                            totp: None,
                        };
                        tab_manager.push_op_fill_to_active(&creds, auto_submit);
                    }
                }
                IpcMessage::AddPassword {
                    title,
                    url,
                    username,
                    password,
                    notes,
                } => match pw_vault.add(&title, &url, &username, &password, &notes) {
                    Ok(_) => {
                        let otp_lines = otp_vault
                            .accounts
                            .iter()
                            .map(|a| a.to_otpauth_uri())
                            .collect::<Vec<_>>()
                            .join("\n");
                        let (backed, _, _) = store.backup_all_available(&otp_lines, &pw_vault.to_csv());
                        let msg = if backed > 0 {
                            format!("Saved login to Keychain & auto-backed up to {backed} path(s)")
                        } else {
                            "Saved login to macOS Keychain".to_string()
                        };
                        tab_manager.push_passwords_if_open(
                            &pw_vault,
                            &store.backup_paths_status(),
                            Some(&msg),
                            false,
                        );
                    }
                    Err(err) => tab_manager.push_passwords_if_open(
                        &pw_vault,
                        &store.backup_paths_status(),
                        Some(&err),
                        true,
                    ),
                },
                IpcMessage::UpdatePassword {
                    id,
                    title,
                    url,
                    username,
                    password,
                    notes,
                } => match pw_vault.update(id, &title, &url, &username, &password, &notes) {
                    Ok(true) => {
                        let otp_lines = otp_vault
                            .accounts
                            .iter()
                            .map(|a| a.to_otpauth_uri())
                            .collect::<Vec<_>>()
                            .join("\n");
                        let _ = store.backup_all_available(&otp_lines, &pw_vault.to_csv());
                        tab_manager.push_passwords_if_open(
                            &pw_vault,
                            &store.backup_paths_status(),
                            Some("Updated login in macOS Keychain"),
                            false,
                        );
                    }
                    Ok(false) => {}
                    Err(err) => tab_manager.push_passwords_if_open(
                        &pw_vault,
                        &store.backup_paths_status(),
                        Some(&err),
                        true,
                    ),
                },
                IpcMessage::RequestPasswordEdit { id } => {
                    if let Some(entry) = pw_vault.get(id) {
                        tab_manager.push_password_edit(entry);
                    }
                }
                IpcMessage::CopyPassword { id } => {
                    if let Some(entry) = pw_vault.get(id) {
                        let _ = ipc::copy_text(&entry.password);
                        tab_manager.push_passwords_if_open(
                            &pw_vault,
                            &store.backup_paths_status(),
                            Some(&format!("Copied password for {}", entry.title)),
                            false,
                        );
                    }
                }
                IpcMessage::RemovePassword { id } => match pw_vault.remove(id) {
                    Ok(true) => {
                        let otp_lines = otp_vault
                            .accounts
                            .iter()
                            .map(|a| a.to_otpauth_uri())
                            .collect::<Vec<_>>()
                            .join("\n");
                        let pw_csv = if pw_vault.entries.is_empty() {
                            String::new()
                        } else {
                            pw_vault.to_csv()
                        };
                        let _ = store.backup_all_available(&otp_lines, &pw_csv);
                        tab_manager.push_passwords_if_open(
                            &pw_vault,
                            &store.backup_paths_status(),
                            Some("Removed login (press u to undo)"),
                            false,
                        );
                    }
                    Ok(false) => {}
                    Err(err) => tab_manager.push_passwords_if_open(
                        &pw_vault,
                        &store.backup_paths_status(),
                        Some(&err),
                        true,
                    ),
                },
                IpcMessage::UndoPassword => match pw_vault.undo_remove() {
                    Ok(Some(label)) => {
                        let otp_lines = otp_vault
                            .accounts
                            .iter()
                            .map(|a| a.to_otpauth_uri())
                            .collect::<Vec<_>>()
                            .join("\n");
                        let _ = store.backup_all_available(&otp_lines, &pw_vault.to_csv());
                        tab_manager.push_passwords_if_open(
                            &pw_vault,
                            &store.backup_paths_status(),
                            Some(&format!("Restored login: {label}")),
                            false,
                        );
                    }
                    Ok(None) => tab_manager.push_passwords_if_open(
                        &pw_vault,
                        &store.backup_paths_status(),
                        Some("Nothing to undo"),
                        true,
                    ),
                    Err(err) => tab_manager.push_passwords_if_open(
                        &pw_vault,
                        &store.backup_paths_status(),
                        Some(&err),
                        true,
                    ),
                },
                IpcMessage::ImportPasswords { input } => match pw_vault.import_csv_or_file(&input) {
                    Ok(n) => {
                        let otp_lines = otp_vault
                            .accounts
                            .iter()
                            .map(|a| a.to_otpauth_uri())
                            .collect::<Vec<_>>()
                            .join("\n");
                        let (backed, _, _) = store.backup_all_available(&otp_lines, &pw_vault.to_csv());
                        let msg = if backed > 0 {
                            format!("Imported {n} logins & auto-backed up to {backed} path(s)")
                        } else {
                            format!("Imported {n} new logins into macOS Keychain")
                        };
                        tab_manager.push_passwords_if_open(
                            &pw_vault,
                            &store.backup_paths_status(),
                            Some(&msg),
                            false,
                        );
                    }
                    Err(err) => tab_manager.push_passwords_if_open(
                        &pw_vault,
                        &store.backup_paths_status(),
                        Some(&format!("Import failed: {err}")),
                        true,
                    ),
                },
                IpcMessage::ExportPasswords => match pw_vault.export_csv_to_downloads() {
                    Ok((path, n)) => tab_manager.push_passwords_if_open(
                        &pw_vault,
                        &store.backup_paths_status(),
                        Some(&format!("Exported {n} logins to {path}")),
                        false,
                    ),
                    Err(err) => tab_manager.push_passwords_if_open(
                        &pw_vault,
                        &store.backup_paths_status(),
                        Some(&err),
                        true,
                    ),
                },
                IpcMessage::GeneratePassword => {
                    let pw = passwords::generate_strong_password(20);
                    tab_manager.push_generated_password(&pw);
                }
                IpcMessage::AddOtp {
                    issuer,
                    account,
                    secret,
                } => match otp_vault.add_manual(&issuer, &account, &secret) {
                    Ok(true) => {
                        let otp_lines = otp_vault
                            .accounts
                            .iter()
                            .map(|a| a.to_otpauth_uri())
                            .collect::<Vec<_>>()
                            .join("\n");
                        let pw_csv = if pw_vault.entries.is_empty() {
                            String::new()
                        } else {
                            pw_vault.to_csv()
                        };
                        let (backed, _, _) = store.backup_all_available(&otp_lines, &pw_csv);
                        let msg = if backed > 0 {
                            format!("Saved to Keychain & auto-backed up to {backed} path(s)")
                        } else {
                            "Saved 2FA account to macOS Keychain".to_string()
                        };
                        tab_manager.push_otp_if_open(
                            &otp_vault,
                            &store.backup_paths_status(),
                            Some(&msg),
                            false,
                        );
                    }
                    Ok(false) => tab_manager.push_otp_if_open(
                        &otp_vault,
                        &store.backup_paths_status(),
                        Some("Account with this secret already exists"),
                        true,
                    ),
                    Err(err) => tab_manager.push_otp_if_open(
                        &otp_vault,
                        &store.backup_paths_status(),
                        Some(&err),
                        true,
                    ),
                },
                IpcMessage::UpdateOtp {
                    id,
                    issuer,
                    account,
                } => match otp_vault.update(id, &issuer, &account) {
                    Ok(true) => {
                        let otp_lines = otp_vault
                            .accounts
                            .iter()
                            .map(|a| a.to_otpauth_uri())
                            .collect::<Vec<_>>()
                            .join("\n");
                        let pw_csv = if pw_vault.entries.is_empty() {
                            String::new()
                        } else {
                            pw_vault.to_csv()
                        };
                        let _ = store.backup_all_available(&otp_lines, &pw_csv);
                        tab_manager.push_otp_if_open(
                            &otp_vault,
                            &store.backup_paths_status(),
                            Some("Updated OTP account in macOS Keychain"),
                            false,
                        );
                    }
                    Ok(false) => tab_manager.push_otp_if_open(
                        &otp_vault,
                        &store.backup_paths_status(),
                        Some("OTP account not found"),
                        true,
                    ),
                    Err(err) => tab_manager.push_otp_if_open(
                        &otp_vault,
                        &store.backup_paths_status(),
                        Some(&err),
                        true,
                    ),
                },
                IpcMessage::ImportOtp { input } => match otp_vault.import_text_or_file(&input) {
                    Ok(n) => {
                        let otp_lines = otp_vault
                            .accounts
                            .iter()
                            .map(|a| a.to_otpauth_uri())
                            .collect::<Vec<_>>()
                            .join("\n");
                        let pw_csv = if pw_vault.entries.is_empty() {
                            String::new()
                        } else {
                            pw_vault.to_csv()
                        };
                        let (backed, _, _) = store.backup_all_available(&otp_lines, &pw_csv);
                        let msg = if backed > 0 {
                            format!("Imported {n} 2FA accounts & auto-backed up to {backed} path(s)")
                        } else {
                            format!("Imported {n} new 2FA accounts into macOS Keychain")
                        };
                        tab_manager.push_otp_if_open(
                            &otp_vault,
                            &store.backup_paths_status(),
                            Some(&msg),
                            false,
                        );
                    }
                    Err(err) => {
                        let msg = format!("Import failed: {err}");
                        tab_manager.push_otp_if_open(
                            &otp_vault,
                            &store.backup_paths_status(),
                            Some(&msg),
                            true,
                        );
                    }
                },
                IpcMessage::RemoveOtp { id } => match otp_vault.remove(id) {
                    Ok(true) => {
                        let otp_lines = otp_vault
                            .accounts
                            .iter()
                            .map(|a| a.to_otpauth_uri())
                            .collect::<Vec<_>>()
                            .join("\n");
                        let pw_csv = if pw_vault.entries.is_empty() {
                            String::new()
                        } else {
                            pw_vault.to_csv()
                        };
                        let _ = store.backup_all_available(&otp_lines, &pw_csv);
                        tab_manager.push_otp_if_open(
                            &otp_vault,
                            &store.backup_paths_status(),
                            Some("Removed 2FA account (press u to undo)"),
                            false,
                        );
                    }
                    Ok(false) => {}
                    Err(err) => tab_manager.push_otp_if_open(
                        &otp_vault,
                        &store.backup_paths_status(),
                        Some(&err),
                        true,
                    ),
                },
                IpcMessage::UndoOtp => match otp_vault.undo_remove() {
                    Ok(Some(label)) => {
                        let otp_lines = otp_vault
                            .accounts
                            .iter()
                            .map(|a| a.to_otpauth_uri())
                            .collect::<Vec<_>>()
                            .join("\n");
                        let pw_csv = if pw_vault.entries.is_empty() {
                            String::new()
                        } else {
                            pw_vault.to_csv()
                        };
                        let _ = store.backup_all_available(&otp_lines, &pw_csv);
                        tab_manager.push_otp_if_open(
                            &otp_vault,
                            &store.backup_paths_status(),
                            Some(&format!("Restored 2FA account: {label}")),
                            false,
                        );
                    }
                    Ok(None) => tab_manager.push_otp_if_open(
                        &otp_vault,
                        &store.backup_paths_status(),
                        Some("Nothing to undo"),
                        true,
                    ),
                    Err(err) => tab_manager.push_otp_if_open(
                        &otp_vault,
                        &store.backup_paths_status(),
                        Some(&err),
                        true,
                    ),
                },
                IpcMessage::UndoStore => match store.undo_last() {
                    Some((kind, msg)) => {
                        if kind == "downloads" {
                            tab_manager.push_downloads_if_open(&store);
                        } else {
                            tab_manager.push_library_to_active(kind, &store.data);
                        }
                        tab_manager.toast_active(&msg, false);
                    }
                    None => {
                        tab_manager.toast_active("Nothing to undo", true);
                    }
                },
                IpcMessage::ShowOtpQr { id } => match otp_vault.qr_svg_for(id) {
                    Ok((title, uri, svg)) => tab_manager.push_otp_qr(&title, &uri, &svg),
                    Err(err) => tab_manager.push_otp_if_open(
                        &otp_vault,
                        &store.backup_paths_status(),
                        Some(&err),
                        true,
                    ),
                },
                IpcMessage::ExportOtpBackup => match otp_vault.export_backup_to_downloads() {
                    Ok((path, count)) => {
                        let msg = format!("Exported {count} accounts to {path}");
                        tab_manager.push_otp_if_open(
                            &otp_vault,
                            &store.backup_paths_status(),
                            Some(&msg),
                            false,
                        );
                    }
                    Err(err) => tab_manager.push_otp_if_open(
                        &otp_vault,
                        &store.backup_paths_status(),
                        Some(&err),
                        true,
                    ),
                },
                IpcMessage::ScanQrImage { url, referer } => {
                    tab_manager.toast_active("Scanning QR code...", false);
                    let qr_proxy = proxy.clone();
                    std::thread::spawn(move || {
                        let res = otp::decode_qr_from_url(&url, referer.as_deref());
                        let _ = qr_proxy.send_event(UserEvent::QrDecoded(res));
                    });
                }
                IpcMessage::ScanQrBase64 { data_url } => {
                    tab_manager.toast_active("Scanning QR code...", false);
                    let qr_proxy = proxy.clone();
                    std::thread::spawn(move || {
                        let res = otp::decode_qr_from_data_url(&data_url);
                        let _ = qr_proxy.send_event(UserEvent::QrDecoded(res));
                    });
                }
                IpcMessage::AddBackupPath { path } => {
                    if store.add_backup_path(&path) {
                        let otp_lines = otp_vault
                            .accounts
                            .iter()
                            .map(|a| a.to_otpauth_uri())
                            .collect::<Vec<_>>()
                            .join("\n");
                        let pw_csv = if pw_vault.entries.is_empty() {
                            String::new()
                        } else {
                            pw_vault.to_csv()
                        };
                        let msg = if storage::is_backup_path_available(&path) {
                            mounted_backup_paths.insert(path.trim().to_string());
                            match store.write_backup_to_path(&path, &otp_lines, &pw_csv) {
                                Ok(dest) => format!("Added & backed up immediately to {dest}"),
                                Err(e) => format!("Added path, backup error: {e}"),
                            }
                        } else {
                            format!("Added {path} (disconnected — will auto-backup when mounted)")
                        };
                        let statuses = store.backup_paths_status();
                        tab_manager.push_settings_if_open(&store, Some(&msg), false);
                        tab_manager.push_otp_if_open(&otp_vault, &statuses, Some(&msg), false);
                        tab_manager.push_passwords_if_open(&pw_vault, &statuses, Some(&msg), false);
                    } else {
                        let statuses = store.backup_paths_status();
                        tab_manager.push_settings_if_open(
                            &store,
                            Some("Path already added or empty"),
                            true,
                        );
                        tab_manager.push_otp_if_open(
                            &otp_vault,
                            &statuses,
                            Some("Path already added or empty"),
                            true,
                        );
                        tab_manager.push_passwords_if_open(
                            &pw_vault,
                            &statuses,
                            Some("Path already added or empty"),
                            true,
                        );
                    }
                }
                IpcMessage::RemoveBackupPath { path } => {
                    store.remove_backup_path(&path);
                    mounted_backup_paths.remove(&path);
                    let statuses = store.backup_paths_status();
                    let msg = format!("Removed sync/backup folder: {path}");
                    tab_manager.push_settings_if_open(&store, Some(&msg), false);
                    tab_manager.push_otp_if_open(&otp_vault, &statuses, Some(&msg), false);
                    tab_manager.push_passwords_if_open(&pw_vault, &statuses, Some(&msg), false);
                }
                IpcMessage::PickBackupFolder => {
                    let pick_proxy = proxy.clone();
                    std::thread::spawn(move || {
                        let out = std::process::Command::new("osascript")
                            .args([
                                "-e",
                                "POSIX path of (choose folder with prompt \"Select Sync & Backup Folder for VimBrowser (Google Drive, iCloud, Dropbox, or External HD)\")",
                            ])
                            .output();
                        let picked = out.ok().and_then(|o| {
                            if o.status.success() {
                                let s = String::from_utf8_lossy(&o.stdout).trim().to_string();
                                if s.is_empty() { None } else { Some(s) }
                            } else {
                                None
                            }
                        });
                        let _ = pick_proxy.send_event(UserEvent::BackupFolderPicked(picked));
                    });
                }
                IpcMessage::RestoreFromFolder => {
                    let pick_proxy = proxy.clone();
                    std::thread::spawn(move || {
                        let out = std::process::Command::new("osascript")
                            .args([
                                "-e",
                                "POSIX path of (choose folder with prompt \"Select VimBrowser Sync / Backup Folder to Restore\")",
                            ])
                            .output();
                        let picked = out.ok().and_then(|o| {
                            if o.status.success() {
                                let s = String::from_utf8_lossy(&o.stdout).trim().to_string();
                                if s.is_empty() { None } else { Some(s) }
                            } else {
                                None
                            }
                        });
                        let _ = pick_proxy.send_event(UserEvent::RestoreFolderPicked(picked));
                    });
                }
                IpcMessage::RunBackupNow => {
                    let statuses = store.backup_paths_status();
                    if store.data.config.backup_paths.is_empty() {
                        let msg = "Add at least one sync/backup folder first";
                        tab_manager.push_settings_if_open(&store, Some(msg), true);
                        tab_manager.push_otp_if_open(&otp_vault, &statuses, Some(msg), true);
                        tab_manager.push_passwords_if_open(&pw_vault, &statuses, Some(msg), true);
                    } else {
                        let otp_lines = otp_vault
                            .accounts
                            .iter()
                            .map(|a| a.to_otpauth_uri())
                            .collect::<Vec<_>>()
                            .join("\n");
                        let pw_csv = if pw_vault.entries.is_empty() {
                            String::new()
                        } else {
                            pw_vault.to_csv()
                        };
                        let (ok, skipped, errs) = store.backup_all_available(&otp_lines, &pw_csv);
                        let (msg, is_err) = if !errs.is_empty() && ok == 0 {
                            (format!("Backup failed: {}", errs.join("; ")), true)
                        } else if ok == 0 {
                            (
                                format!("No backup destinations mounted right now ({skipped} disconnected)"),
                                true,
                            )
                        } else if skipped > 0 {
                            (
                                format!("Backed up to {ok} location(s) ({skipped} disconnected HD skipped)"),
                                false,
                            )
                        } else {
                            (format!("Backed up to all {ok} location(s)!"), false)
                        };
                        tab_manager.toast_active(&msg, is_err);
                        tab_manager.push_settings_if_open(&store, Some(&msg), is_err);
                        tab_manager.push_otp_if_open(&otp_vault, &statuses, Some(&msg), is_err);
                        tab_manager.push_passwords_if_open(&pw_vault, &statuses, Some(&msg), is_err);
                    }
                }
                IpcMessage::UpdateMeta { title, url } => {
                    store.record_visit(&url, &title);
                    tab_manager.update_meta(&window, tab_id, title, url);
                    if persist_session {
                    store.save_session(tab_manager.export_session());
                }
                }
                IpcMessage::NewTab { url, open_cmd } => {
                    let target = url
                        .as_deref()
                        .unwrap_or(store.data.config.home_url.as_str());
                    if let Err(err) = tab_manager.create_tab(&window, &proxy, target, open_cmd) {
                        eprintln!("failed to open new tab: {err}");
                    } else {
                        if persist_session {
                    store.save_session(tab_manager.export_session());
                }
                    }
                }
                IpcMessage::CloseTab => {
                    if tab_manager.close_active_tab(&window) || tab_manager.is_empty() {
                        if persist_session {
                    store.save_session(tab_manager.export_session());
                }
                        *control_flow = ControlFlow::Exit;
                    } else {
                        if persist_session {
                    store.save_session(tab_manager.export_session());
                }
                    }
                }
                IpcMessage::CloseTabAt { index } => {
                    if tab_manager.close_tab_at(&window, index) || tab_manager.is_empty() {
                        if persist_session {
                    store.save_session(tab_manager.export_session());
                }
                        *control_flow = ControlFlow::Exit;
                    } else {
                        if persist_session {
                    store.save_session(tab_manager.export_session());
                }
                    }
                }
                IpcMessage::ReopenTab => match tab_manager.reopen_last_tab(&window, &proxy) {
                    Ok(true) => {
                        if persist_session {
                    store.save_session(tab_manager.export_session());
                }
                    }
                    Ok(false) => tab_manager.toast_active("No recently closed tabs", false),
                    Err(err) => eprintln!("failed to reopen tab: {err}"),
                },
                IpcMessage::NextTab => {
                    tab_manager.next_tab(&window);
                    if persist_session {
                    store.save_session(tab_manager.export_session());
                }
                }
                IpcMessage::PrevTab => {
                    tab_manager.prev_tab(&window);
                    if persist_session {
                    store.save_session(tab_manager.export_session());
                }
                }
                IpcMessage::SwitchTab { index } => {
                    tab_manager.switch_to(&window, index);
                    if persist_session {
                    store.save_session(tab_manager.export_session());
                }
                }
                IpcMessage::MoveTab { from, to } => {
                    tab_manager.move_tab(&window, from, to);
                    if persist_session {
                    store.save_session(tab_manager.export_session());
                }
                }
                IpcMessage::TogglePinTab { index } => {
                    tab_manager.toggle_pin_tab(&window, index);
                    if persist_session {
                    store.save_session(tab_manager.export_session());
                }
                }
                IpcMessage::ToggleMuteTab { index } => {
                    tab_manager.toggle_mute_tab(index);
                }
                IpcMessage::UpdateAudio { playing, muted } => {
                    tab_manager.update_audio(tab_id, playing, muted);
                }
                IpcMessage::FocusSidebar => {
                    tab_manager.focus_sidebar(&window);
                }
                IpcMessage::FocusPage => {
                    tab_manager.focus_page();
                }
                IpcMessage::ToggleSidebar => {
                    tab_manager.toggle_sidebar(&window);
                }
                IpcMessage::ResizeSidebar { delta } => {
                    tab_manager.resize_sidebar(&window, delta);
                }
                IpcMessage::DragWindow => {
                    let _ = window.drag_window();
                }
                IpcMessage::NativeClick { x, y } => {
                    tab_manager.native_click(&window, x, y);
                }
                IpcMessage::NativeHover { x, y } => {
                    tab_manager.native_hover(&window, x, y);
                }
                IpcMessage::OpenInspector { tab, focus } => {
                    tab_manager.open_inspector(&window, tab, focus);
                }
                IpcMessage::CloseInspector => {
                    tab_manager.close_inspector(&window);
                }
                IpcMessage::FocusInspector => {
                    tab_manager.focus_inspector();
                }
                IpcMessage::ResizeInspector { delta_pct } => {
                    tab_manager.resize_inspector(&window, delta_pct);
                }
                IpcMessage::StartElementPicker => {
                    tab_manager.start_element_picker();
                }
                IpcMessage::InspectorCommand { action, payload } => {
                    tab_manager.forward_inspector_command(&action, &payload);
                }
                IpcMessage::InspectorSnapshot { data } => {
                    tab_manager.forward_inspector_snapshot(tab_id, &data);
                }
                IpcMessage::AddBookmark { url, title, folder } => {
                    let added = store.add_bookmark(&url, &title, &folder);
                    let msg = if added {
                        if folder.is_empty() {
                            format!("Bookmarked: {title}")
                        } else {
                            format!("Bookmarked in [{folder}]: {title}")
                        }
                    } else {
                        format!("Updated bookmark: {title}")
                    };
                    tab_manager.toast_active(&msg, false);
                }
                IpcMessage::RemoveBookmark { url } => {
                    if store.remove_bookmark(&url) {
                        tab_manager.push_library_to_active("bookmarks", &store.data);
                        tab_manager.toast_active("Removed bookmark", false);
                    }
                }
                IpcMessage::SetQuickmark { key, url, title } => {
                    store.set_quickmark(&key, &url, &title);
                    tab_manager.toast_active(&format!("Quickmark '{key} -> {url}"), false);
                }
                IpcMessage::RemoveQuickmark { key } => {
                    if store.remove_quickmark(&key) {
                        tab_manager.push_library_to_active("bookmarks", &store.data);
                        tab_manager.toast_active(&format!("Removed quickmark '{key}"), false);
                    }
                }
                IpcMessage::JumpQuickmark { key, new_tab } => {
                    if let Some(qm) = store.get_quickmark(&key).cloned() {
                        if new_tab {
                            if let Err(err) =
                                tab_manager.create_tab(&window, &proxy, &qm.url, false)
                            {
                                eprintln!("failed to open quickmark in new tab: {err}");
                            }
                        } else if let Some(wv) = tab_manager.active_webview() {
                            let _ = wv.load_url(&qm.url);
                        }
                    } else {
                        tab_manager.toast_active(&format!("Quickmark '{key} not set"), true);
                    }
                }
                IpcMessage::RemoveHistory { url } => {
                    if store.remove_history(&url) {
                        tab_manager.push_library_to_active("history", &store.data);
                        tab_manager.toast_active("Removed history item", false);
                    }
                }
                IpcMessage::RequestLibrary { kind } => {
                    tab_manager.push_library_to_active(&kind, &store.data);
                }
                IpcMessage::RequestCmdSuggestions => {
                    tab_manager.push_cmd_suggestions_to_active(&store.data);
                }
                IpcMessage::VoiceToggle => {
                    if let Some(sess) = &voice_session {
                        sess.stop_and_transcribe();
                        tab_manager.push_voice_status_to_active(true, "Transcribing (PT/EN)...", 0.0, 0);
                    } else {
                        voice_session = Some(voice::VoiceSession::start(proxy.clone()));
                        tab_manager.push_voice_status_to_active(true, "Starting microphone...", 0.0, 0);
                    }
                }
                IpcMessage::VoiceStop => {
                    if let Some(sess) = &voice_session {
                        sess.stop_and_transcribe();
                        tab_manager.push_voice_status_to_active(true, "Transcribing (PT/EN)...", 0.0, 0);
                    }
                }
                IpcMessage::VoiceCancel => {
                    if let Some(sess) = voice_session.take() {
                        sess.cancel();
                    }
                    tab_manager.push_voice_status_to_active(false, "", 0.0, 0);
                }
                IpcMessage::WebNotification {
                    title,
                    body,
                    origin,
                    notif_id,
                } => {
                    if store.data.config.notifications_enabled {
                        send_macos_notification(tab_id, &notif_id, &title, &body, &origin);
                    }
                }
                IpcMessage::ToggleAdblock => {
                    let next = !store.data.config.adblock_enabled;
                    store.data.config.adblock_enabled = next;
                    store.save();
                    tab_manager.set_adblock(next);
                    let msg = if next {
                        "Ad & Tracker Blocker: ON (reload tab to clear existing ads)"
                    } else {
                        "Ad & Tracker Blocker: OFF"
                    };
                    tab_manager.toast_active(msg, false);
                    tab_manager.push_settings_if_open(&store, Some(msg), false);
                }
                IpcMessage::StatusUpdate {
                    mode,
                    mode_label,
                    scroll,
                    keys,
                    find_count,
                    toast,
                    toast_err,
                    toast_ms,
                } => {
                    tab_manager.update_statusbar_from_tab(
                        tab_id,
                        serde_json::json!({
                            "mode": mode,
                            "modeLabel": mode_label,
                            "scroll": scroll,
                            "keys": keys,
                            "findCount": find_count,
                            "toast": toast,
                            "toastErr": toast_err,
                            "toastMs": toast_ms,
                        }),
                    );
                }
                IpcMessage::AgentEvalResult { req_id, ok, value } => {
                    if let Some(reply) = pending_agent_evals.remove(&req_id) {
                        let resp = if ok {
                            let parsed: serde_json::Value =
                                serde_json::from_str(&value).unwrap_or(serde_json::Value::String(value));
                            agent::AgentResponse::json_ok(serde_json::json!({ "ok": true, "result": parsed }))
                        } else {
                            agent::AgentResponse::json_err(400, &value)
                        };
                        let _ = reply.send(resp);
                    }
                }
                IpcMessage::ImportChromeBookmarks => match store.import_chrome_bookmarks() {
                    Ok(count) => {
                        let msg = format!("Imported {count} Chrome bookmarks");
                        tab_manager.toast_active(&msg, false);
                        tab_manager.push_settings_if_open(&store, Some(&msg), false);
                    }
                    Err(err) => {
                        let msg = format!("Import failed: {err}");
                        tab_manager.toast_active(&msg, true);
                        tab_manager.push_settings_if_open(&store, Some(&msg), true);
                    }
                },
                IpcMessage::ImportChrome { bookmarks, history } => {
                    let mut parts = Vec::new();
                    let mut errs = Vec::new();
                    if bookmarks {
                        match store.import_chrome_bookmarks() {
                            Ok(n) => parts.push(format!("{n} bookmarks")),
                            Err(e) => errs.push(format!("bookmarks: {e}")),
                        }
                    }
                    if history {
                        match store.import_chrome_history() {
                            Ok(n) => parts.push(format!("{n} history")),
                            Err(e) => errs.push(format!("history: {e}")),
                        }
                    }
                    let (msg, is_err) = if !errs.is_empty() && parts.is_empty() {
                        (format!("Import failed: {}", errs.join("; ")), true)
                    } else if parts.is_empty() {
                        ("Nothing selected to import".to_string(), true)
                    } else if !errs.is_empty() {
                        (
                            format!("Imported {} (errors: {})", parts.join(", "), errs.join("; ")),
                            false,
                        )
                    } else {
                        (format!("Imported {} from Chrome", parts.join(" + ")), false)
                    };
                    tab_manager.toast_active(&msg, is_err);
                    tab_manager.push_settings_if_open(&store, Some(&msg), is_err);
                }
                IpcMessage::OpenSettings => {
                    if let Err(err) = tab_manager.open_settings_tab(&window, &proxy) {
                        eprintln!("failed to open settings: {err}");
                    } else {
                        tab_manager.push_settings_if_open(&store, None, false);
                    }
                }
                IpcMessage::RequestSettings => {
                    tab_manager.push_settings_if_open(&store, None, false);
                }
                IpcMessage::UpdateConfig { config } => {
                    let theme = config.theme.clone();
                    let want_agent = agent_cli || config.agent_bridge;
                    let adblock_on = config.adblock_enabled;
                    store.update_config(config);
                    tab_manager.set_theme(&window, &theme);
                    tab_manager.set_adblock(adblock_on);
                    let notice = if want_agent && agent_server.is_none() {
                        match agent::AgentServer::start(proxy.clone()) {
                            Ok(srv) => {
                                agent_server = Some(srv);
                                Some("AI Agent Bridge enabled (~/.config/vim-browser/agent.sock)")
                            }
                            Err(_) => Some("Failed to start AI Agent Bridge"),
                        }
                    } else if !want_agent && agent_server.is_some() {
                        agent_server = None;
                        Some("AI Agent Bridge disabled")
                    } else {
                        None
                    };
                    tab_manager.push_settings_if_open(&store, notice, false);
                }
                IpcMessage::ClearHistory => {
                    let removed = store.clear_history();
                    let msg = format!("Cleared {removed} history entries");
                    tab_manager.toast_active(&msg, false);
                    tab_manager.push_settings_if_open(&store, Some(&msg), false);
                }
                IpcMessage::CheckUpdate => {
                    tab_manager.toast_active("Checking GitHub Releases for updates...", false);
                    let upd_proxy = proxy.clone();
                    std::thread::spawn(move || {
                        let _ = upd_proxy.send_event(UserEvent::UpdateChecked {
                            res: updater::check_for_updates(),
                            silent_if_current: false,
                        });
                    });
                }
                IpcMessage::InstallUpdate { download_url } => {
                    tab_manager.toast_active("Downloading & installing update...", false);
                    let upd_proxy = proxy.clone();
                    std::thread::spawn(move || {
                        let _ = upd_proxy.send_event(UserEvent::UpdateInstalled(
                            updater::install_update(&download_url),
                        ));
                    });
                }
                IpcMessage::Zoom { delta } => {
                    let next_zoom = tab_manager.zoom_all(delta);
                    store.data.config.ui_zoom = next_zoom;
                    store.save();
                }
                IpcMessage::OpenDashboard => {
                    if let Err(err) = tab_manager.open_dashboard_tab(&window, &proxy) {
                        eprintln!("failed to open dashboard: {err}");
                    }
                }
                IpcMessage::RequestStats => {
                    tab_manager.push_stats_to_tab(tab_id);
                }
                IpcMessage::Reload => {
                    if let Some(wv) = tab_manager.active_webview() {
                        let _ = wv.evaluate_script("window.location.reload()");
                    }
                }
                IpcMessage::GoBack => {
                    tab_manager.go_back();
                }
                IpcMessage::GoForward => {
                    tab_manager.go_forward();
                }
                IpcMessage::Quit => {
                    log_line("quit requested");
                    if persist_session {
                    store.save_session(tab_manager.export_session());
                }
                    *control_flow = ControlFlow::Exit;
                }
                }
            }
            _ => {}
        }
    });
}
