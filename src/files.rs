use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use base64::Engine as _;
use serde::Serialize;

use crate::downloads::format_bytes;

#[derive(Debug, Clone, Serialize)]
struct DirEntryInfo {
    name: String,
    path: String,
    is_dir: bool,
    hidden: bool,
    size_label: String,
    ext: String,
    modified_secs: u64,
}

pub fn resolve_local_path(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    let candidate = if let Some(rest) = trimmed.strip_prefix("file://") {
        PathBuf::from(rest)
    } else if trimmed == "~" {
        let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
        PathBuf::from(home)
    } else if let Some(rest) = trimmed.strip_prefix("~/") {
        let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
        PathBuf::from(home).join(rest)
    } else if trimmed.starts_with('/') {
        PathBuf::from(trimmed)
    } else {
        return None;
    };

    if candidate.exists() {
        Some(candidate)
    } else {
        None
    }
}

pub enum LocalView {
    Html { title: String, html: String },
    OpenExternal(String),
}

pub fn build_local_view(path: &Path, ipc_token: &str) -> Result<LocalView, String> {
    if path.is_dir() {
        let html = render_directory_html(path, ipc_token)?;
        let title = path
            .file_name()
            .and_then(|s| s.to_str())
            .map(|s| format!("{s}/"))
            .unwrap_or_else(|| path.display().to_string());
        return Ok(LocalView::Html { title, html });
    }

    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_lowercase();
    let title = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("File")
        .to_string();

    if ext == "html" || ext == "htm" {
        let html = fs::read_to_string(path).map_err(|e| format!("read failed: {e}"))?;
        return Ok(LocalView::Html { title, html });
    }

    if matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif" | "svg") {
        let bytes = fs::read(path).map_err(|e| format!("read failed: {e}"))?;
        let mime = match ext.as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "webp" => "image/webp",
            "gif" => "image/gif",
            "svg" => "image/svg+xml",
            _ => "application/octet-stream",
        };
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        let html = format!(
            r#"<!doctype html><html><head><meta charset="utf-8"><title>{title}</title>
<style>body{{margin:0;min-height:100vh;display:grid;place-items:center;background:#090c12;padding:24px;box-sizing:border-box;}}
img{{max-width:95vw;max-height:92vh;border-radius:8px;box-shadow:0 16px 48px rgba(0,0,0,0.6);}}</style></head>
<body><img src="data:{mime};base64,{b64}" alt="{title}"/></body></html>"#,
            title = escape_html(&title),
        );
        return Ok(LocalView::Html { title, html });
    }

    if ext == "md" || ext == "markdown" {
        let text = fs::read_to_string(path).map_err(|e| format!("read failed: {e}"))?;
        let html = render_markdown_html(&title, &path.display().to_string(), &text);
        return Ok(LocalView::Html { title, html });
    }

    if matches!(
        ext.as_str(),
        "txt" | "json" | "toml" | "yaml" | "yml" | "rs" | "js" | "ts" | "tsx" | "jsx"
            | "css" | "py" | "sh" | "zsh" | "log" | "csv" | "xml" | "sql" | "rb" | "go" | "c"
            | "h" | "cpp" | "env" | "gitignore" | ""
    ) {
        let meta = fs::metadata(path).map_err(|e| e.to_string())?;
        if meta.len() <= 2 * 1024 * 1024 {
            if let Ok(text) = fs::read_to_string(path) {
                let html = format!(
                    r#"<!doctype html><html><head><meta charset="utf-8"><title>{title}</title>
<style>html,body{{margin:0;background:#090c12;color:#e5e7eb;font-family:"Menlo","DejaVu Sans Mono",ui-monospace,monospace;}}
.head{{position:sticky;top:0;padding:12px 20px;background:#0f141f;border-bottom:1px solid #1e2738;font-size:12px;color:#34d399;font-weight:700;}}
pre{{margin:0;padding:18px 20px 48px 20px;font-size:12px;line-height:1.6;white-space:pre-wrap;word-break:break-word;}}</style></head>
<body><div class="head">{path_disp}</div><pre>{body}</pre></body></html>"#,
                    title = escape_html(&title),
                    path_disp = escape_html(&path.display().to_string()),
                    body = escape_html(&text),
                );
                return Ok(LocalView::Html { title, html });
            }
        }
    }

    Ok(LocalView::OpenExternal(path.display().to_string()))
}

fn render_directory_html(dir: &Path, ipc_token: &str) -> Result<String, String> {
    let read_dir = fs::read_dir(dir).map_err(|e| format!("cannot read directory: {e}"))?;
    let mut entries = Vec::new();

    for entry in read_dir.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        let hidden = name.starts_with('.');
        let meta = entry.metadata().ok();
        let is_dir = meta.as_ref().map(|m| m.is_dir()).unwrap_or(false);
        let size_label = if is_dir {
            "DIR".to_string()
        } else {
            meta.as_ref()
                .map(|m| format_bytes(m.len()))
                .unwrap_or_else(|| "—".to_string())
        };
        let ext = if is_dir {
            String::new()
        } else {
            path.extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_lowercase()
        };
        let modified_secs = meta
            .as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);

        entries.push(DirEntryInfo {
            name,
            path: path.display().to_string(),
            is_dir,
            hidden,
            size_label,
            ext,
            modified_secs,
        });
    }

    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    let entries_json = serde_json::to_string(&entries).unwrap_or_else(|_| "[]".to_string());
    let dir_str = dir.display().to_string();
    let parent_str = dir
        .parent()
        .map(|p| p.display().to_string())
        .unwrap_or_default();
    let dir_json = serde_json::to_string(&dir_str).unwrap_or_else(|_| "\"\"".to_string());
    let parent_json = serde_json::to_string(&parent_str).unwrap_or_else(|_| "\"\"".to_string());

    let template = include_str!("ui/files.html");
    Ok(template
        .replace("__VIM_IPC_TOKEN__", ipc_token)
        .replace("__VIM_DIR_PATH__", &dir_json)
        .replace("__VIM_PARENT_PATH__", &parent_json)
        .replace("__VIM_DIR_ENTRIES__", &entries_json))
}

fn render_markdown_html(title: &str, path_disp: &str, raw: &str) -> String {
    use pulldown_cmark::{Options, Parser, html};

    // Split optional YAML frontmatter (`--- ... ---`) at top of document.
    let (frontmatter, body_md) = if let Some(rest) = raw.strip_prefix("---\n") {
        if let Some(end_idx) = rest.find("\n---\n") {
            (Some(&rest[..end_idx]), &rest[end_idx + 5..])
        } else {
            (None, raw)
        }
    } else {
        (None, raw)
    };

    let mut opts = Options::empty();
    opts.insert(Options::ENABLE_TABLES);
    opts.insert(Options::ENABLE_STRIKETHROUGH);
    opts.insert(Options::ENABLE_TASKLISTS);
    opts.insert(Options::ENABLE_FOOTNOTES);
    opts.insert(Options::ENABLE_SMART_PUNCTUATION);

    let parser = Parser::new_ext(body_md, opts);
    let mut rendered = String::new();
    html::push_html(&mut rendered, parser);

    let fm_html = if let Some(fm) = frontmatter {
        let rows: String = fm
            .lines()
            .filter_map(|line| line.split_once(':'))
            .map(|(k, v)| {
                format!(
                    r#"<div class="fm-row"><span class="fm-k">{}</span><span class="fm-v">{}</span></div>"#,
                    escape_html(k.trim()),
                    escape_html(v.trim())
                )
            })
            .collect();
        if rows.is_empty() {
            String::new()
        } else {
            format!(r#"<div class="fm-card">{rows}</div>"#)
        }
    } else {
        String::new()
    };

    format!(
        r#"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>{title}</title>
  <style>
    *, *::before, *::after {{ box-sizing: border-box; }}
    html, body {{
      margin: 0;
      padding: 0;
      background: #090c12;
      color: #e5e7eb;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      -webkit-font-smoothing: antialiased;
      line-height: 1.7;
    }}
    .top {{
      position: sticky;
      top: 0;
      z-index: 10;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 24px;
      background: rgba(15, 20, 31, 0.96);
      border-bottom: 1px solid #1e2738;
      font-family: "Menlo", "DejaVu Sans Mono", ui-monospace, monospace;
      font-size: 11px;
    }}
    .top-path {{
      color: #34d399;
      font-weight: 700;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }}
    .toggle-btn {{
      appearance: none;
      border: 1px solid #26354d;
      background: #101521;
      color: #cbd5e1;
      font: inherit;
      padding: 3px 10px;
      border-radius: 5px;
      cursor: pointer;
      flex-shrink: 0;
    }}
    .toggle-btn:hover {{ border-color: #34d399; color: #34d399; }}
    .article {{
      max-width: 860px;
      margin: 0 auto;
      padding: 28px 28px 64px 28px;
      font-size: 15px;
    }}
    .fm-card {{
      background: #0f141f;
      border: 1px solid #1e2738;
      border-radius: 8px;
      padding: 12px 14px;
      margin-bottom: 24px;
      font-family: "Menlo", "DejaVu Sans Mono", ui-monospace, monospace;
      font-size: 11px;
      display: grid;
      gap: 4px;
    }}
    .fm-row {{ display: flex; gap: 10px; }}
    .fm-k {{ color: #38bdf8; min-width: 110px; font-weight: 700; flex-shrink: 0; }}
    .fm-v {{ color: #cbd5e1; word-break: break-all; }}
    h1, h2, h3, h4 {{
      color: #f9fafb;
      line-height: 1.3;
      margin-top: 1.6em;
      margin-bottom: 0.6em;
    }}
    h1 {{ font-size: 28px; border-bottom: 1px solid #1e2738; padding-bottom: 10px; color: #34d399; }}
    h2 {{ font-size: 21px; border-bottom: 1px solid #182030; padding-bottom: 6px; }}
    h3 {{ font-size: 17px; color: #93c5fd; }}
    a {{ color: #38bdf8; text-decoration: none; }}
    a:hover {{ text-decoration: underline; }}
    p {{ margin: 0 0 14px 0; }}
    ul, ol {{ padding-left: 24px; margin: 0 0 16px 0; }}
    li {{ margin-bottom: 5px; }}
    blockquote {{
      margin: 16px 0;
      padding: 10px 16px;
      border-left: 3px solid #34d399;
      background: rgba(52, 211, 153, 0.06);
      border-radius: 0 6px 6px 0;
      color: #cbd5e1;
    }}
    blockquote p:last-child {{ margin-bottom: 0; }}
    code {{
      font-family: "Menlo", "DejaVu Sans Mono", ui-monospace, monospace;
      font-size: 0.86em;
      background: #141c2b;
      color: #6ee7b7;
      padding: 2px 5px;
      border-radius: 4px;
    }}
    pre {{
      background: #0d111a;
      border: 1px solid #1e2738;
      border-radius: 8px;
      padding: 14px 16px;
      overflow-x: auto;
      line-height: 1.55;
    }}
    pre code {{
      background: transparent;
      color: #e5e7eb;
      padding: 0;
      font-size: 12.5px;
    }}
    table {{
      width: 100%;
      border-collapse: collapse;
      margin: 18px 0;
      font-size: 13px;
    }}
    th, td {{
      border: 1px solid #1e2738;
      padding: 8px 12px;
      text-align: left;
    }}
    th {{
      background: #111726;
      color: #34d399;
      font-weight: 700;
    }}
    tr:nth-child(even) td {{ background: rgba(255, 255, 255, 0.015); }}
    hr {{ border: none; border-top: 1px solid #1e2738; margin: 24px 0; }}
    img {{ max-width: 100%; border-radius: 6px; }}
    .raw-view {{
      display: none;
      max-width: 960px;
      margin: 0 auto;
      padding: 20px 24px 64px 24px;
      font-family: "Menlo", "DejaVu Sans Mono", ui-monospace, monospace;
      font-size: 12.5px;
      line-height: 1.6;
      white-space: pre-wrap;
      word-break: break-word;
    }}
    html[data-theme="light"], html[data-theme="light"] body {{
      background: #ffffff;
      color: #1e293b;
    }}
    html[data-theme="light"] .top {{
      background: rgba(241, 245, 249, 0.96);
      border-color: #cbd5e1;
    }}
    html[data-theme="light"] .top-path,
    html[data-theme="light"] h1,
    html[data-theme="light"] th {{ color: #059669; }}
    html[data-theme="light"] h2, html[data-theme="light"] h3, html[data-theme="light"] h4 {{ color: #0f172a; }}
    html[data-theme="light"] .fm-card,
    html[data-theme="light"] pre,
    html[data-theme="light"] th {{ background: #f8fafc; border-color: #cbd5e1; }}
    html[data-theme="light"] td {{ border-color: #cbd5e1; }}
    html[data-theme="light"] code {{ background: #f1f5f9; color: #047857; }}
    html[data-theme="light"] pre code {{ color: #0f172a; }}
    html[data-theme="light"] blockquote {{ background: #ecfdf5; color: #334155; }}
    html[data-theme="light"] .fm-v {{ color: #334155; }}
    html[data-theme="light"] .toggle-btn {{ background: #ffffff; border-color: #cbd5e1; color: #0f172a; }}
  </style>
</head>
<body>
  <div class="top">
    <span class="top-path">{path_disp}</span>
    <button class="toggle-btn" id="toggleBtn" type="button">Raw</button>
  </div>
  <article class="article" id="renderedView">{fm_html}{rendered}</article>
  <pre class="raw-view" id="rawView">{raw_escaped}</pre>
  <script>
    (() => {{
      const btn = document.getElementById("toggleBtn");
      const rendered = document.getElementById("renderedView");
      const raw = document.getElementById("rawView");
      let isRaw = false;
      btn.addEventListener("click", () => {{
        isRaw = !isRaw;
        rendered.style.display = isRaw ? "none" : "block";
        raw.style.display = isRaw ? "block" : "none";
        btn.textContent = isRaw ? "Rendered" : "Raw";
      }});
      window.__SET_THEME__ = (theme) => {{
        document.documentElement.dataset.theme = theme === "light" ? "light" : "dark";
      }};
    }})();
  </script>
</body>
</html>"#,
        title = escape_html(title),
        path_disp = escape_html(path_disp),
        fm_html = fm_html,
        rendered = rendered,
        raw_escaped = escape_html(raw),
    )
}

fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}
