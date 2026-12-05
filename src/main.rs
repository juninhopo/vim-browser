mod ipc;
mod metrics;
mod tabs;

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
pub const SIDEBAR_HTML: &str = include_str!("sidebar.html");
pub const DASHBOARD_HTML: &str = include_str!("dashboard.html");
const APP_ICON_PNG: &[u8] = include_bytes!("../assets/icon.png");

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

#[cfg(not(target_os = "macos"))]
fn set_dock_icon(_png_bytes: &[u8]) {}

pub enum UserEvent {
    Ipc { tab_id: usize, msg: IpcMessage },
    Toast { message: String, is_error: bool },
}

fn main() -> wry::Result<()> {
    let raw_target = std::env::args()
        .nth(1)
        .unwrap_or_else(|| HOME_URL.to_string());
    let start_url = ipc::normalize_target(&raw_target);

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
            Event::UserEvent(UserEvent::Ipc { tab_id, msg }) => match msg {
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
                    *control_flow = ControlFlow::Exit;
                }
            },
            _ => {}
        }
    });
}
