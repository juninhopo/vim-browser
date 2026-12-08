//! Embedded Kitty-Graphics (`PIXEL_EMBED`) guest bridge so `vim-browser` can run
//! inside terminal multiplexers like `paty` (offscreen WKWebView -> POSIX shm RGBA32).

use std::ffi::CString;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tao::event_loop::EventLoopProxy;

use crate::UserEvent;

#[derive(Debug, Clone, Default, Deserialize)]
pub struct EmbedMods {
    #[serde(default)]
    pub shift: bool,
    #[serde(default)]
    pub alt: bool,
    #[serde(default)]
    pub ctrl: bool,
    #[serde(default, rename = "super")]
    pub super_key: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum EmbedCommand {
    Init {
        cols: u16,
        rows: u16,
        width: u32,
        height: u32,
        #[serde(default)]
        focused: bool,
    },
    Size {
        cols: u16,
        rows: u16,
        width: u32,
        height: u32,
    },
    Key {
        key: String,
        #[serde(default)]
        text: String,
        #[serde(default)]
        mods: EmbedMods,
    },
    Paste {
        text: String,
    },
    Mouse {
        kind: String,
        #[serde(default)]
        button: String,
        x: u32,
        y: u32,
    },
    Focus {
        focused: bool,
    },
    Visible {
        value: bool,
    },
    #[serde(other)]
    Other,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum GuestMessage<'a> {
    Join {},
    Frame {
        shm: &'a str,
        width: u32,
        height: u32,
        cols: u16,
        rows: u16,
        generation: u64,
    },
    Title {
        text: &'a str,
    },
    Clipboard {
        text: &'a str,
    },
}

pub struct EmbedClient {
    writer: Arc<Mutex<UnixStream>>,
    frame_gen: Arc<AtomicU64>,
    pub visible: Arc<AtomicBool>,
    pub cols: u16,
    pub rows: u16,
    pub width: u32,
    pub height: u32,
}

impl EmbedClient {
    pub fn connect(sock_path: &str, proxy: EventLoopProxy<UserEvent>) -> Result<Self, String> {
        let stream = UnixStream::connect(sock_path)
            .map_err(|e| format!("PIXEL_EMBED connect failed ({sock_path}): {e}"))?;
        let reader_stream = stream
            .try_clone()
            .map_err(|e| format!("PIXEL_EMBED stream clone failed: {e}"))?;
        let writer = Arc::new(Mutex::new(stream));

        let visible = Arc::new(AtomicBool::new(true));
        let vis_bg = Arc::clone(&visible);

        // Send initial join handshake immediately so paty sends `init`.
        if let Ok(mut w) = writer.lock() {
            let line = serde_json::to_string(&GuestMessage::Join {}).unwrap_or_default();
            let _ = writeln!(w, "{line}");
            let _ = w.flush();
        }

        // Reader thread: forward incoming ToGuest commands to the main event loop.
        let p_read = proxy.clone();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(reader_stream);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => {
                        let _ = p_read.send_event(UserEvent::EmbedClosed);
                        break;
                    }
                    Ok(_) => {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        if let Ok(cmd) = serde_json::from_str::<EmbedCommand>(trimmed) {
                            if let EmbedCommand::Visible { value } = &cmd {
                                vis_bg.store(*value, Ordering::Relaxed);
                            }
                            if p_read.send_event(UserEvent::Embed(cmd)).is_err() {
                                break;
                            }
                        }
                    }
                }
            }
        });

        // Periodic frame tick (~6 FPS when visible, 0 FPS when hidden) so dynamic pages update.
        let p_tick = proxy;
        let vis_tick = Arc::clone(&visible);
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_millis(160));
            if vis_tick.load(Ordering::Relaxed) {
                if p_tick.send_event(UserEvent::EmbedTick).is_err() {
                    break;
                }
            }
        });

        Ok(Self {
            writer,
            frame_gen: Arc::new(AtomicU64::new(0)),
            visible,
            cols: 120,
            rows: 36,
            width: 960,
            height: 640,
        })
    }

    pub fn send_title(&self, title: &str) {
        if let Ok(mut w) = self.writer.lock() {
            if let Ok(line) = serde_json::to_string(&GuestMessage::Title { text: title }) {
                let _ = writeln!(w, "{line}");
                let _ = w.flush();
            }
        }
    }

    pub fn send_clipboard(&self, text: &str) {
        if let Ok(mut w) = self.writer.lock() {
            if let Ok(line) = serde_json::to_string(&GuestMessage::Clipboard { text }) {
                let _ = writeln!(w, "{line}");
                let _ = w.flush();
            }
        }
    }

    /// Captures the active WKWebView into RGBA32 POSIX shared memory and pushes a `frame` message.
    #[cfg(target_os = "macos")]
    pub fn capture_and_send_frame(&self, webview: &wry::WebView) {
        if !self.visible.load(Ordering::Relaxed) || self.width < 16 || self.height < 16 {
            return;
        }
        use block2::RcBlock;
        use objc2::runtime::AnyObject;
        use objc2::{class, msg_send};
        use wry::WebViewExtMacOS;

        let target_w = self.width;
        let target_h = self.height;
        let cols = self.cols;
        let rows = self.rows;
        let writer = Arc::clone(&self.writer);
        let gen_counter = Arc::clone(&self.frame_gen);

        let completion = RcBlock::new(move |ns_image: *mut AnyObject, _err: *mut AnyObject| {
            if ns_image.is_null() {
                return;
            }
            if let Some(rgba) = ns_image_to_rgba32(ns_image, target_w, target_h) {
                let fgen = gen_counter.fetch_add(1, Ordering::Relaxed) + 1;
                let shm_name = format!("/vb-{}-{}", std::process::id(), fgen);
                if write_posix_shm(&shm_name, &rgba).is_ok() {
                    if let Ok(mut w) = writer.lock() {
                        if let Ok(line) = serde_json::to_string(&GuestMessage::Frame {
                            shm: &shm_name,
                            width: target_w,
                            height: target_h,
                            cols,
                            rows,
                            generation: fgen,
                        }) {
                            let _ = writeln!(w, "{line}");
                            let _ = w.flush();
                        }
                    }
                }
            }
        });

        let wk = webview.webview();
        unsafe {
            let cfg: *mut AnyObject = msg_send![class!(WKSnapshotConfiguration), new];
            if cfg.is_null() {
                return;
            }
            let _: () = msg_send![
                &*wk,
                takeSnapshotWithConfiguration: cfg,
                completionHandler: &*completion
            ];
            std::mem::forget(completion);
        }
    }

    #[cfg(not(target_os = "macos"))]
    pub fn capture_and_send_frame(&self, _webview: &wry::WebView) {}
}

#[cfg(target_os = "macos")]
pub fn set_macos_accessory_policy() {
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    unsafe {
        let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
        if !app.is_null() {
            // NSApplicationActivationPolicyAccessory = 1 (no Dock icon, doesn't steal focus from paty)
            let _: bool = msg_send![app, setActivationPolicy: 1isize];
        }
    }
}

#[cfg(target_os = "macos")]
pub fn hide_window_offscreen(window: &tao::window::Window) {
    use objc2::runtime::AnyObject;
    use objc2::msg_send;
    use tao::platform::macos::WindowExtMacOS;
    unsafe {
        let ns_win = window.ns_window() as *mut AnyObject;
        if !ns_win.is_null() {
            let _: () = msg_send![ns_win, setAlphaValue: 0.0f64];
            let _: () = msg_send![ns_win, setIgnoresMouseEvents: true];
            let _: () = msg_send![ns_win, orderBack: std::ptr::null::<AnyObject>()];
        }
    }
}

#[cfg(target_os = "macos")]
fn ns_image_to_rgba32(ns_image: *mut objc2::runtime::AnyObject, width: u32, height: u32) -> Option<Vec<u8>> {
    use objc2::msg_send;
    use std::ffi::c_void;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CGPoint { x: f64, y: f64 }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CGSize { width: f64, height: f64 }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CGRect { origin: CGPoint, size: CGSize }

    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGColorSpaceCreateDeviceRGB() -> *mut c_void;
        fn CGColorSpaceRelease(space: *mut c_void);
        fn CGBitmapContextCreate(
            data: *mut c_void,
            width: usize,
            height: usize,
            bits_per_component: usize,
            bytes_per_row: usize,
            space: *mut c_void,
            bitmap_info: u32,
        ) -> *mut c_void;
        fn CGContextDrawImage(ctx: *mut c_void, rect: CGRect, image: *mut c_void);
        fn CGContextRelease(ctx: *mut c_void);
    }

    let w = width as usize;
    let h = height as usize;
    if w == 0 || h == 0 || w > 8192 || h > 8192 {
        return None;
    }

    unsafe {
        let cg_img: *mut c_void = msg_send![
            ns_image,
            CGImageForProposedRect: std::ptr::null_mut::<c_void>(),
            context: std::ptr::null_mut::<c_void>(),
            hints: std::ptr::null_mut::<c_void>()
        ];
        if cg_img.is_null() {
            return None;
        }
        let mut buf = vec![0u8; w * h * 4];
        let space = CGColorSpaceCreateDeviceRGB();
        if space.is_null() {
            return None;
        }
        // kCGImageAlphaPremultipliedLast (1) | kCGBitmapByteOrder32Big (4 << 12) => RGBA8888
        const BITMAP_INFO: u32 = 1 | (4 << 12);
        let ctx = CGBitmapContextCreate(
            buf.as_mut_ptr() as *mut c_void,
            w,
            h,
            8,
            w * 4,
            space,
            BITMAP_INFO,
        );
        if ctx.is_null() {
            CGColorSpaceRelease(space);
            return None;
        }
        let rect = CGRect {
            origin: CGPoint { x: 0.0, y: 0.0 },
            size: CGSize {
                width: w as f64,
                height: h as f64,
            },
        };
        CGContextDrawImage(ctx, rect, cg_img);
        CGContextRelease(ctx);
        CGColorSpaceRelease(space);
        Some(buf)
    }
}

#[cfg(unix)]
fn write_posix_shm(name: &str, bytes: &[u8]) -> Result<(), String> {
    let cname = CString::new(name).map_err(|e| e.to_string())?;
    unsafe {
        let fd = libc::shm_open(
            cname.as_ptr(),
            libc::O_CREAT | libc::O_RDWR,
            0o600,
        );
        if fd < 0 {
            return Err(format!("shm_open failed for {name}"));
        }
        if libc::ftruncate(fd, bytes.len() as libc::off_t) != 0 {
            libc::close(fd);
            return Err("ftruncate failed".into());
        }
        let ptr = libc::mmap(
            std::ptr::null_mut(),
            bytes.len(),
            libc::PROT_WRITE,
            libc::MAP_SHARED,
            fd,
            0,
        );
        if ptr == libc::MAP_FAILED {
            libc::close(fd);
            return Err("mmap failed".into());
        }
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr as *mut u8, bytes.len());
        libc::munmap(ptr, bytes.len());
        libc::close(fd);
    }
    Ok(())
}

/// Maps `paty`'s `ToGuest::Key` name into standard DOM `KeyboardEvent.key`.
pub fn map_embed_key_to_dom(key: &str, text: &str) -> String {
    match key {
        "Return" | "Enter" => "Enter".to_string(),
        "Esc" | "Escape" => "Escape".to_string(),
        "BackSpace" | "Backspace" => "Backspace".to_string(),
        "Tab" => "Tab".to_string(),
        "Space" => " ".to_string(),
        "Up" => "ArrowUp".to_string(),
        "Down" => "ArrowDown".to_string(),
        "Left" => "ArrowLeft".to_string(),
        "Right" => "ArrowRight".to_string(),
        "Home" => "Home".to_string(),
        "End" => "End".to_string(),
        "Page_Up" | "PageUp" => "PageUp".to_string(),
        "Page_Down" | "PageDown" => "PageDown".to_string(),
        "Delete" => "Delete".to_string(),
        _ if !text.is_empty() => text.to_string(),
        other => other.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_paty_embed_keys_to_dom() {
        assert_eq!(map_embed_key_to_dom("Return", ""), "Enter");
        assert_eq!(map_embed_key_to_dom("Esc", ""), "Escape");
        assert_eq!(map_embed_key_to_dom("Space", " "), " ");
        assert_eq!(map_embed_key_to_dom("j", "j"), "j");
    }
}
