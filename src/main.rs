mod ipc;
mod metrics;
mod tabs;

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
pub const RUNTIME_JS: &str = include_str!("runtime.js");
pub const INSPECTOR_JS: &str = include_str!("inspector.js");
pub const INSPECTOR_HTML: &str = include_str!("inspector.html");
pub const SIDEBAR_HTML: &str = include_str!("sidebar.html");
pub const DASHBOARD_HTML: &str = include_str!("dashboard.html");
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

#[cfg(not(target_os = "macos"))]
fn setup_macos_edit_menu() {}

pub enum UserEvent {
    Ipc { tab_id: usize, msg: IpcMessage },
    Toast { message: String, is_error: bool },
}

fn main() -> wry::Result<()> {
    let raw_target = std::env::args()
        .nth(1)
        .unwrap_or_else(|| HOME_URL.to_string());
    let start_url = ipc::normalize_target(&raw_target);
    log_line(&format!(
        "startup pid={} url={} log={}",
        std::process::id(),
        start_url,
        LOG_PATH
    ));

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    set_dock_icon(APP_ICON_PNG);
    let proxy = event_loop.create_proxy();

    let window = WindowBuilder::new()
        .with_title("vim-browser")
        .with_inner_size(LogicalSize::new(1440.0, 900.0))
        .with_min_inner_size(LogicalSize::new(800.0, 600.0))
        .build(&event_loop)
        .expect("failed to create window");

    let mut tab_manager = TabManager::new(&window, &proxy)?;
    tab_manager.create_tab(&window, &proxy, &start_url, false)?;

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;

        match event {
            Event::NewEvents(StartCause::Init) => {
                setup_macos_edit_menu();
                set_dock_icon(APP_ICON_PNG);
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                *control_flow = ControlFlow::Exit;
            }
            Event::WindowEvent {
                event: WindowEvent::Resized(_),
                ..
            } => {
                tab_manager.resize_all(&window);
            }
            Event::UserEvent(UserEvent::Toast { message, is_error }) => {
                tab_manager.toast_active(&message, is_error);
            }
            Event::UserEvent(UserEvent::Ipc { tab_id, msg }) => {
                match &msg {
                    IpcMessage::RequestStats
                    | IpcMessage::UpdateMeta { .. }
                    | IpcMessage::InspectorSnapshot { .. } => {}
                    _ => log_line(&format!("ipc tab={tab_id} msg={msg:?}")),
                }
                match msg {
                IpcMessage::Ready => {
                    tab_manager.handle_ready(tab_id);
                }
                IpcMessage::Navigate { url } => {
                    let target = ipc::normalize_target(&url);
                    if let Some(wv) = tab_manager.active_webview() {
                        if let Err(err) = wv.load_url(&target) {
                            eprintln!("failed to navigate to {target}: {err}");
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
                IpcMessage::UpdateMeta { title, url } => {
                    tab_manager.update_meta(&window, tab_id, title, url);
                }
                IpcMessage::NewTab { url, open_cmd } => {
                    let target = url.as_deref().unwrap_or(TabManager::home_url());
                    if let Err(err) = tab_manager.create_tab(&window, &proxy, target, open_cmd) {
                        eprintln!("failed to open new tab: {err}");
                    }
                }
                IpcMessage::CloseTab => {
                    if tab_manager.close_active_tab(&window) || tab_manager.is_empty() {
                        *control_flow = ControlFlow::Exit;
                    }
                }
                IpcMessage::CloseTabAt { index } => {
                    if tab_manager.close_tab_at(&window, index) || tab_manager.is_empty() {
                        *control_flow = ControlFlow::Exit;
                    }
                }
                IpcMessage::ReopenTab => match tab_manager.reopen_last_tab(&window, &proxy) {
                    Ok(true) => {}
                    Ok(false) => tab_manager.toast_active("No recently closed tabs", false),
                    Err(err) => eprintln!("failed to reopen tab: {err}"),
                },
                IpcMessage::NextTab => {
                    tab_manager.next_tab(&window);
                }
                IpcMessage::PrevTab => {
                    tab_manager.prev_tab(&window);
                }
                IpcMessage::SwitchTab { index } => {
                    tab_manager.switch_to(&window, index);
                }
                IpcMessage::MoveTab { from, to } => {
                    tab_manager.move_tab(&window, from, to);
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
                    if let Some(wv) = tab_manager.active_webview() {
                        let _ = wv.evaluate_script("window.history.back()");
                    }
                }
                IpcMessage::GoForward => {
                    if let Some(wv) = tab_manager.active_webview() {
                        let _ = wv.evaluate_script("window.history.forward()");
                    }
                }
                IpcMessage::Quit => {
                    log_line("quit requested");
                    *control_flow = ControlFlow::Exit;
                }
                }
            }
            _ => {}
        }
    });
}
