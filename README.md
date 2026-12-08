<p align="center">
  <img src="assets/icon.png" alt="vim-browser icon" width="128" height="128" />
</p>

<h1 align="center">vim-browser</h1>

<p align="center">
  <strong>A native macOS web browser built from the ground up around Vim mode.</strong><br/>
  No extension sandbox limits. Keyboard-first navigation, real image clipboard copy, vertical Vim tabs, and live per-tab RAM/CPU monitoring.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-34d399?style=flat-square" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Rust-tao%20%2B%20wry-orange?style=flat-square" alt="Rust tao + wry" />
  <img src="https://img.shields.io/badge/Platform-macOS-black?style=flat-square" alt="macOS" />
  <img src="https://img.shields.io/badge/Mode-100%25%20Keyboard-10b981?style=flat-square" alt="Keyboard-first" />
</p>

<p align="center">
  <img src="docs/screenshot-main.png" alt="vim-browser showing vertical Vim tab sidebar, prefix-free f hints, and Obsidian HUD" width="100%" />
</p>

---

## Why vim-browser?

Chrome + Vim extensions hit hard browser walls: extension sandboxes, CORS-blocked image copy, hijacked shortcuts, ad iframes stealing focus, and mouse-only DevTools.

`vim-browser` owns the whole stack (Rust + native WKWebView):

- **Full Vim Modal Engine** — `NORMAL`, `INSERT`, `COMMAND`, `HINTS`, `FIND`, and `VISUAL` modes with an isolated Shadow DOM HUD and subframe key bridging.
- **Native Image Actions** — Hint any image (`<img>`, `<svg>`, or CSS `background-image`) to copy the **real bitmap** straight to the macOS clipboard via Rust, or open it directly.
- **Paty-Style Vertical Tab Sidebar** — Dedicated side-by-side WebView (`Ctrl+h` / `Ctrl+l`) with Vim navigation, live `/` filtering, and `Shift+j` / `Shift+k` tab reordering.
- **Built-in Vim DevTools Inspector** — Press `gD` / `Cmd+Option+I` (or `gP` to pick any element by hint!) for a keyboard-only DOM tree, computed styles, live inline style editing, console REPL (`$0`), network monitor, and storage viewer.
- **Bookmarks, Quickmarks & Searchable History** — Save bookmarks (`B`, `:bm <folder>`), bind instant Vim quickmarks (`m<key>` / `'<key>` / `"<key>`), fuzzy-search bookmarks (`b`) and browsing history (`gh`), or import all your Chrome bookmarks with `:import-chrome`.
- **Built-in System Monitor** — Press `gm` or run `:stats` to inspect live RAM (RSS) and CPU usage per tab and kill heavy tabs on the spot.

---

## Download & Install (macOS)

### Install via Homebrew (recommended)

```bash
brew install --cask juninhopo/tap/vim-browser
```

*(Automatically installs `/Applications/VimBrowser.app` and clears macOS quarantine — no Gatekeeper warning.)*

### Or download prebuilt app directly

1. Download the latest `VimBrowser-macos-arm64.tar.gz` from [**vimbrowser.com**](https://vimbrowser.com) or [**GitHub Releases**](https://github.com/juninhopo/vim-browser/releases/latest).
2. Extract it into `/Applications`:

```bash
tar -xzf VimBrowser-macos-arm64.tar.gz -C /Applications
xattr -dr com.apple.quarantine /Applications/VimBrowser.app
open /Applications/VimBrowser.app
```

### Build & install from source

```bash
git clone https://github.com/juninhopo/vim-browser.git
cd vim-browser
./scripts/bundle-macos.sh --install
open /Applications/VimBrowser.app
```

Or run directly in dev mode:

```bash
cargo run -- https://news.ycombinator.com
```

### Auto-Updates

`vim-browser` checks GitHub Releases silently on startup and notifies you whenever a newer version is available. Run `:update` or open **Settings (`Cmd+,`) → App & Updates** to download and install updates automatically.

---

## Keybindings

### Hints & Media

| Key | Action |
| --- | --- |
| `f` | Hint click (links, buttons, inputs) |
| `F` | Hint open link in a new tab |
| `yi` | Hint **copy image** (real bitmap to macOS clipboard) |
| `si` | Hint **save image** directly to `~/Downloads` |
| `I` / `gI` | Hint **open image** directly |
| `yI` | Hint copy image URL |
| `yl` | Hint copy link URL |
| `gd` / `:downloads` | Open Vim Downloads Manager (`:dl <url>` downloads any URL) |
| `g2` / `:otp` | Open OTP / 2FA Vault (macOS Keychain, Authenticator backup import, offline QR code & export) |

### Tabs & Left Sidebar

| Key | Action |
| --- | --- |
| `Ctrl+h` | Focus left tab sidebar |
| `Ctrl+l` | Return focus from sidebar to page |
| `Ctrl+b` / `:sb` | Toggle left sidebar visibility |
| `t` / `Cmd+t` | Open new tab |
| `x` / `Cmd+w` | Close current tab |
| `X` / `Cmd+Shift+t` | Reopen last closed tab |
| `J` / `gT` | Previous tab (in page) |
| `K` / `gt` | Next tab (`2gt` jumps to tab 2; `Cmd+1..9` also works) |
| `gm` / `:stats` | Open live System Monitor (RAM/CPU per tab) |

**Inside the Left Sidebar (`Ctrl+h`):** `j`/`k` navigate · `J`/`K` reorder tabs · `p` pin/unpin · `m` mute/unmute tab · `<`/`>`/`=` resize sidebar · `gg`/`G` top/bottom · `/` filter tabs · `x`/`d` close · `t` new tab · `Enter`/`l`/`Ctrl+l` jump to page.

### Find & Visual Mode

| Key | Action |
| --- | --- |
| `/` / `Cmd+f` | Find in page with live highlights & match counter |
| `n` / `N` | Next / previous match (`Esc` clears highlights) |
| `v` / `V` | Enter `VISUAL` / `V-LINE` mode (anchors on search match or visible text) |
| `h`/`j`/`k`/`l`/`w`/`b`/`0`/`$` | Extend selection in `VISUAL` mode (supports counts) |
| `o` | Swap selection anchor/focus in `VISUAL` mode |
| `y` | Yank selection to clipboard |

### Bookmarks, Quickmarks & History

| Key | Action |
| --- | --- |
| `B` / `:bm [folder]` | Bookmark current page (persisted in `~/.config/vim-browser/data.json`) |
| `b` / `:bookmarks` | Open fuzzy Bookmarks & Quickmarks picker (`Enter` open, `Shift+Enter` new tab, `Ctrl+d` delete) |
| `gh` / `:history` | Open fuzzy Browsing History picker |
| `m<a-z0-9>` | Set Vim quickmark for current page (e.g. `mg` on GitHub) |
| `'<a-z0-9>` / `"<a-z0-9>` | Jump to quickmark in current tab / open quickmark in new tab |
| `g,` / `Cmd+,` / `:settings` | Open Settings (`vim-browser://settings` — homepage, search engine, Chrome import) |
| `:import-chrome` | Import bookmarks from Google Chrome's Default profile on macOS |

### Built-in Vim DevTools Inspector

| Key | Action |
| --- | --- |
| `gD` / `Cmd+Option+I` / `:inspect` | Toggle bottom Vim DevTools Inspector |
| `Ctrl+j` / `Ctrl+k` | Move focus between Page (top) and Inspector (bottom) when open |
| `:net` / `:con` / `:storage` / `:dom` | Open Inspector directly on Network / Console / Storage / Elements |
| `gP` / `:pick` | Pick any visible element on the page via hints and inspect it |
| `1` / `2` / `3` / `4` (`Tab`) | Switch tabs: Elements · Console · Network · Storage |
| `j` / `k` / `h` / `l` (`gg` / `G`) | Navigate & expand/collapse DOM tree (with live page highlight box) |
| `p` / `s` / `/` (`n`/`N`) | Hint-pick element / scroll into view / search DOM by CSS selector |
| `ys` / `yh` / `yt` | Yank CSS selector / `outerHTML` / `innerText` |
| `e` / `dd` | Live-edit inline `style` / delete DOM node |
| `i` (in Console) | JS REPL (`$0` = currently inspected element) |
| `<` / `>` / `=` (`z`) | Shrink / grow / reset drawer height (or quick toggle `z`) |
| `q` / `Esc` | Close Inspector |

### Navigation, Scroll & Commands

| Key | Action |
| --- | --- |
| `j` / `k` / `h` / `l` | Scroll (supports counts, e.g. `5j`) |
| `d` / `u` (`Ctrl+d` / `Ctrl+u`) | Half-page down / up |
| `zi` / `zo` / `zz` (`Cmd+`/`-`/`0`) | Zoom in / zoom out / reset zoom (`100%`) |
| `Space` / `←` / `→` | Video play/pause / seek ±5s (`Shift`: ±15s) even when player UI is hidden |
| `M` / `[` / `]` / `\` | Mute video / speed `-0.25x` / `+0.25x` / reset `1x` (`:speed 1.5`) |
| `gv` / `gV` (`:pip`) | Toggle video fullscreen / native macOS Picture-in-Picture |
| `i` / `Shift+Esc` | Enter `PASS` mode (all keys go straight to site/player; `Esc` returns to `NORMAL`) |
| `gg` / `G` | Scroll to top / bottom |
| `H` / `Ctrl+o` / `Cmd+[` | History back |
| `L` / `Ctrl+i` / `Cmd+]` | History forward |
| `r` | Reload page |
| `o` / `O` | Open URL or search / edit current URL |
| `:` | Command bar (`:open`, `:stats`, `:sb`, `:tabnew`, `:reload`, `:yank`, `:q`) |
| `yy` | Copy current page URL |
| `gi` | Focus first visible text input (`INSERT` mode) |
| `Esc` | Cancel / return to `NORMAL` mode |
| `?` | Toggle keybindings help overlay |

---

## Roadmap

- [x] **Phase 1** — Core Vim modal engine, Shadow DOM HUD, command bar, Rust ↔ JS IPC
- [x] **Phase 2** — Prefix-free hints for links + native image open & real bitmap clipboard copy
- [x] **Phase 3** — Native multi-tab manager, vertical Vim sidebar, in-page `/` find, `VISUAL` mode, System Monitor (`:stats`)
- [x] **Phase 4** — Built-in Vim DevTools / Inspector (DOM tree, computed styles, console, network, element picker via hints)
- [x] **Phase 5** — Bookmarks, Quickmarks & History (persistent bookmarks with folders/tags, Vim quickmarks `m<key>` / `'<key>`, searchable history, fuzzy picker, Chrome bookmarks import)
- [ ] **Phase 6** — Daily-Driver Browser Essentials
  - [x] Session persistence & restore on restart + pinned tabs (`p` in sidebar / `gp` / `:pin`)
  - [x] Page zoom (`zi` / `zo` / `zz` and `Cmd+` / `Cmd-` / `Cmd+0`)
  - [x] Downloads manager (`:downloads` / `gd`, save images via `si` hint, native WebView downloads, reveal in Finder)
  - [x] Video sites support (YouTube, Twitch, streaming players: native fullscreen, `PASS` mode, direct Vim play/seek/mute/speed & native macOS Picture-in-Picture)
  - [x] Audio indicator & mute per tab (`🔊`/`🔇` + `m` in sidebar, works on background tabs)
  - [ ] Audio indicator & mute per tab (`🔊`/`🔇` + `m` in sidebar) — done; remaining: private / incognito windows, multiple profiles, and Passkeys / WebAuthn support (requires Apple Developer ID signing + entitlements)
  - [x] Native macOS `.app` bundle (`/Applications/VimBrowser.app`) & auto-update via GitHub Releases (`:update` / Settings + release workflow)
- [ ] **Phase 7** — Extensions & Plugins
  - [x] Built-in Vim-first OTP / 2FA Vault (`g2` / `:otp` — macOS Keychain storage, Authenticator `.txt`/JSON import, offline QR code for phone sync, `otpauth://` export)
  - [x] Multi-path local & external HD backup (add multiple folders or `/Volumes/YourHD/...` paths; auto-backs up OTP + bookmarks + config the moment your HD is plugged in, zero cloud)
  - [x] Screen QR Code Scanner (`gq` / `:scan-qr` — pick any QR code on screen via hints to auto-add 2FA account into Keychain + auto-backup!)
  - [x] Compact right-side OTP Quick-Fill Overlay (`go` / `Ctrl+2` from `NORMAL` or `INSERT` — auto-matches site domain, `Enter` fills 2FA input, `Shift+Enter` fills & submits without leaving the page!)
  - [x] Built-in Passwords Vault (`g3` / `:pass` + `gl` / `Ctrl+3` quick-fill — macOS Keychain, password generator, Chrome/1Password CSV import, confirm delete + `u` undo)
  - [x] Native 1Password autofill integration (`g1` / `Ctrl+1` / `:1p` via `op` CLI + Touch ID — domain-matched login picker, auto-fills username + password + copies TOTP)
  - [ ] 1Password create & update logins directly from `vim-browser` (`op item create` / `op item edit`)
  - [x] Native WebKit Ad & Tracker Blocker (`WKContentRuleList` — blocks ad networks, trackers & cosmetic ad slots natively with zero JS overhead; toggleable live in `Settings → Security & Vaults` or `:adblock`)
  - [ ] Built-in in-place page translator (`:translate` — translates page text nodes without breaking Next.js/React SPAs like `.translate.goog` proxies do)
  - [ ] Userscripts (`~/.config/vim-browser/scripts/*.js`) and WebExtension compatibility layer
- [ ] **Phase 8** — Opt-in AI Agent / MCP Browser Bridge & Native Voice Dictation
  - [x] Local opt-in Unix socket bridge (`--agent` CLI flag or `Settings → Security & Vaults → AI Agent Bridge`, off by default, `0600` socket + Bearer token in `~/.config/vim-browser/agent.sock` & `agent.token`) allowing AI assistants (Claude Code, Codex, OpenCode, OpenClaw) to drive your live `vim-browser` session (`/status`, `/navigate`, `/new_tab`, `/switch_tab`, `/close_tab`, `/key`, `/eval`, `/text`, `/screenshot` via `CGWindowID` without stealing focus; OTP/Passwords/Settings tabs always blocked)
  - [x] Native offline Speech-to-Text voice dictation (`Ctrl+Space` / `:voice` — Parakeet TDT v3 local PT-BR & EN model, floating audio-level pill, inserts directly into any `<input>`, `<textarea>`, or `contenteditable` like Slack/Gmail/Notion, or copies to clipboard)
