  // -------------------- COMMANDS & NORMAL MODE --------------------

  const swallowKeyUp = new Set();

  function swallowNextKeyUp(key) {
    swallowKeyUp.add(key);
  }

  window.addEventListener(
    "keyup",
    (e) => {
      if (swallowKeyUp.has(e.key)) {
        swallowKeyUp.delete(e.key);
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    },
    true
  );

  function executeCommand(raw) {
    const trimmed = raw.trim();
    closePromptBar();
    if (!trimmed) return;

    if (state.cmdHistory[state.cmdHistory.length - 1] !== trimmed) {
      state.cmdHistory.push(trimmed);
      if (state.cmdHistory.length > 50) state.cmdHistory.shift();
    }

    const spaceIdx = trimmed.indexOf(" ");
    const cmd = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
    const arg = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

    switch (cmd) {
      case "o":
      case "open":
        if (!arg) {
          showToast("Usage: :open <url or query>");
          return;
        }
        ipcSend({ type: "navigate", url: arg });
        break;
      case "tabnew":
      case "tn":
      case "t":
        ipcSend({ type: "new_tab", url: arg || null, open_cmd: false });
        break;
      case "tabclose":
      case "tc":
        ipcSend({ type: "close_tab" });
        break;
      case "tabnext":
        ipcSend({ type: "next_tab" });
        break;
      case "tabprev":
        ipcSend({ type: "prev_tab" });
        break;
      case "pin":
        ipcSend({ type: "toggle_pin_tab", index: null });
        break;
      case "sidebar":
      case "sb":
        ipcSend({ type: "toggle_sidebar" });
        break;
      case "stats":
      case "mem":
      case "top":
      case "monitor":
      case "dashboard":
        ipcSend({ type: "open_dashboard" });
        break;
      case "inspect":
      case "dev":
      case "devtools":
        if (state.inspectorOpen) ipcSend({ type: "close_inspector" });
        else ipcSend({ type: "open_inspector", tab: null, focus: true });
        break;
      case "elements":
      case "dom":
        ipcSend({ type: "open_inspector", tab: "elements", focus: true });
        break;
      case "console":
      case "con":
        ipcSend({ type: "open_inspector", tab: "console", focus: true });
        break;
      case "network":
      case "net":
        ipcSend({ type: "open_inspector", tab: "network", focus: true });
        break;
      case "storage":
        ipcSend({ type: "open_inspector", tab: "storage", focus: true });
        break;
      case "pick":
        ipcSend({ type: "start_element_picker" });
        break;
      case "bm":
      case "bookmark":
        ipcSend({
          type: "add_bookmark",
          url: window.location.href,
          title: document.title || window.location.href,
          folder: arg,
        });
        break;
      case "bookmarks":
        ipcSend({ type: "request_library", kind: "bookmarks" });
        break;
      case "history":
      case "hist":
        ipcSend({ type: "request_library", kind: "history" });
        break;
      case "import-chrome":
      case "import_chrome":
        ipcSend({ type: "import_chrome_bookmarks" });
        break;
      case "settings":
      case "config":
      case "prefs":
        ipcSend({ type: "open_settings" });
        break;
      case "update":
      case "check-update":
        ipcSend({ type: "check_update" });
        break;
      case "downloads":
      case "dl":
        if (arg) {
          ipcSend({ type: "download_url", url: arg });
        } else {
          ipcSend({ type: "open_downloads" });
        }
        break;
      case "adblock":
      case "ads":
        ipcSend({ type: "toggle_adblock" });
        break;
      case "voice":
      case "dictate": {
        const active = getDeepActiveElement();
        if (isEditable(active)) state.voiceTarget = active;
        ipcSend({ type: "voice_toggle" });
        break;
      }
      case "otp":
      case "2fa":
      case "totp":
        ipcSend({ type: "open_otp" });
        break;
      case "1p":
      case "1password":
        ipcSend({ type: "request_one_password" });
        break;
      case "passwords":
      case "pass":
      case "pw":
        ipcSend({ type: "open_passwords" });
        break;
      case "scan-qr":
      case "qr":
        startHints("scan_qr");
        break;
      case "download":
        if (!arg) {
          ipcSend({ type: "open_downloads" });
        } else {
          ipcSend({ type: "download_url", url: arg });
        }
        break;
      case "pip":
        videoTogglePip();
        break;
      case "mute":
        videoToggleMute();
        break;
      case "fullscreen":
      case "fs":
        videoToggleFullscreen();
        break;
      case "speed": {
        const rate = parseFloat(arg);
        if (Number.isFinite(rate)) {
          videoAdjustSpeed(0, rate);
        } else {
          showToast("Usage: :speed <0.25..4.0> (e.g. :speed 1.5)");
        }
        break;
      }
      case "r":
      case "reload":
        ipcSend({ type: "reload" });
        break;
      case "back":
        ipcSend({ type: "go_back" });
        break;
      case "forward":
        ipcSend({ type: "go_forward" });
        break;
      case "y":
      case "yank":
        yankUrl();
        break;
      case "h":
      case "help":
        toggleHelp(true);
        break;
      case "q":
      case "quit":
        ipcSend({ type: "quit" });
        break;
      default:
        showToast(`Unknown command: :${cmd}`, 2200, true);
    }
  }

  function handleNormalKey(e) {
    if (e.altKey || e.metaKey) return;

    if (e.ctrlKey) {
      if (e.key === "o") {
        e.preventDefault();
        e.stopImmediatePropagation();
        ipcSend({ type: "go_back" });
        resetBuffers();
        return;
      }
      if (e.key === "i") {
        e.preventDefault();
        e.stopImmediatePropagation();
        ipcSend({ type: "go_forward" });
        resetBuffers();
        return;
      }
      if (e.key === "d") {
        e.preventDefault();
        e.stopImmediatePropagation();
        scrollByDelta(0, Math.round(window.innerHeight * 0.5));
        resetBuffers();
        return;
      }
      if (e.key === "u") {
        e.preventDefault();
        e.stopImmediatePropagation();
        scrollByDelta(0, -Math.round(window.innerHeight * 0.5));
        resetBuffers();
        return;
      }
      if (e.key === "[") {
        e.preventDefault();
        e.stopImmediatePropagation();
        toggleHelp(false);
        clearFindHighlights();
        resetBuffers();
        return;
      }
      return;
    }

    const key = e.key;
    if (key === "Shift" || key === "Control" || key === "Alt" || key === "Meta") {
      return;
    }

    if (key === "Escape") {
      const hadHudState =
        state.helpOpen ||
        state.find.ranges.length > 0 ||
        Boolean(state.find.query) ||
        Boolean(state.keyBuffer) ||
        Boolean(state.countBuffer);
      const active = getDeepActiveElement();
      const hadFocusedEl =
        active && typeof active.blur === "function" && active !== document.body && active !== document.documentElement;

      if (hadHudState || hadFocusedEl) {
        e.preventDefault();
        e.stopImmediatePropagation();
        toggleHelp(false);
        clearFindHighlights();
        state.find.query = "";
        resetBuffers();
        if (hadFocusedEl) active.blur();
      }
      // If nothing in our HUD needed dismissing, let Escape pass through to the page
      // so site modals/drawers (like YouTube's sidebar drawer) close naturally.
      return;
    }

    if (state.helpOpen) {
      if (key === "?") {
        e.preventDefault();
        e.stopImmediatePropagation();
        toggleHelp(false);
        return;
      }
      if (key === "/") {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (hud && hud.helpSearch) {
          state.allowInsert = true;
          hud.helpSearch.focus();
          hud.helpSearch.select();
        }
        return;
      }
      if (key === "j" && hud && hud.helpBody) {
        e.preventDefault();
        e.stopImmediatePropagation();
        hud.helpBody.scrollBy(0, 48);
        return;
      }
      if (key === "k" && hud && hud.helpBody) {
        e.preventDefault();
        e.stopImmediatePropagation();
        hud.helpBody.scrollBy(0, -48);
        return;
      }
    }

    // Count prefix digits (1-9 to start, 0-9 to continue).
    if (/^[0-9]$/.test(key) && state.keyBuffer === "") {
      if (key !== "0" || state.countBuffer !== "") {
        e.preventDefault();
        e.stopImmediatePropagation();
        state.countBuffer += key;
        scheduleBufferReset();
        renderBuffers();
        return;
      }
    }

    // Multi-key sequences.
    if (state.keyBuffer) {
      const prefix = state.keyBuffer;
      const seq = prefix + key;
      const explicitCount = state.countBuffer ? parseInt(state.countBuffer, 10) : null;
      e.preventDefault();
      e.stopImmediatePropagation();
      resetBuffers();

      if (prefix === "m") {
        if (/^[a-zA-Z0-9]$/.test(key)) {
          ipcSend({
            type: "set_quickmark",
            key: key.toLowerCase(),
            url: window.location.href,
            title: document.title || window.location.href,
          });
        } else {
          showToast("Quickmark key must be a-z or 0-9", 1800, true);
        }
        return;
      }

      if (prefix === "'" || prefix === '"') {
        if (/^[a-zA-Z0-9]$/.test(key)) {
          ipcSend({
            type: "jump_quickmark",
            key: key.toLowerCase(),
            new_tab: prefix === '"',
          });
        } else {
          showToast("Quickmark key must be a-z or 0-9", 1800, true);
        }
        return;
      }

      if (seq === "gg") {
        scrollToEdge("top");
      } else if (seq === "gi") {
        focusFirstInput();
      } else if (seq === "gh") {
        ipcSend({ type: "request_library", kind: "history" });
      } else if (seq === "gd") {
        ipcSend({ type: "open_downloads" });
      } else if (seq === "g1") {
        ipcSend({ type: "request_one_password" });
      } else if (seq === "g2") {
        ipcSend({ type: "open_otp" });
      } else if (seq === "g3") {
        ipcSend({ type: "open_passwords" });
      } else if (seq === "gl") {
        ipcSend({ type: "request_passwords_overlay" });
      } else if (seq === "go") {
        ipcSend({ type: "request_otp_overlay" });
      } else if (seq === "gq") {
        startHints("scan_qr");
      } else if (seq === "gv") {
        videoToggleFullscreen();
      } else if (seq === "gV") {
        videoTogglePip();
      } else if (seq === "si") {
        startHints("save_image");
      } else if (seq === "gI") {
        startHints("open_image");
      } else if (seq === "gm") {
        ipcSend({ type: "open_dashboard" });
      } else if (seq === "g,") {
        ipcSend({ type: "open_settings" });
      } else if (seq === "gD") {
        if (state.inspectorOpen) ipcSend({ type: "close_inspector" });
        else ipcSend({ type: "open_inspector", tab: null, focus: true });
      } else if (seq === "gP") {
        ipcSend({ type: "start_element_picker" });
      } else if (seq === "gp") {
        ipcSend({ type: "toggle_pin_tab", index: null });
      } else if (seq === "gs") {
        startHints("scroll_pick");
      } else if (seq === "gf") {
        startHints("hover");
      } else if (seq === "gt") {
        if (explicitCount && explicitCount >= 1) {
          ipcSend({ type: "switch_tab", index: explicitCount - 1 });
        } else {
          ipcSend({ type: "next_tab" });
        }
      } else if (seq === "gT") {
        ipcSend({ type: "prev_tab" });
      } else if (seq === "yy") {
        yankUrl();
      } else if (seq === "yi") {
        startHints("copy_image");
      } else if (seq === "yI") {
        startHints("copy_image_url");
      } else if (seq === "yl") {
        startHints("copy_link_url");
      } else if (seq === "yt") {
        startHints("copy_text");
      } else if (seq === "yv") {
        startHints("visual_pick");
      } else if (seq === "zi") {
        ipcSend({ type: "zoom", delta: 0.1 });
      } else if (seq === "zo") {
        ipcSend({ type: "zoom", delta: -0.1 });
      } else if (seq === "zz") {
        ipcSend({ type: "zoom", delta: 0.0 });
      } else {
        showToast(`Unbound: ${seq}`, 1200);
      }
      return;
    }

    if (key === "g" || key === "y" || key === "z" || key === "s" || key === "m" || key === "'" || key === '"') {
      e.preventDefault();
      e.stopImmediatePropagation();
      state.keyBuffer = key;
      scheduleBufferReset();
      renderBuffers();
      return;
    }

    const count = consumeCount(1);
    const step = 80 * count;

    switch (key) {
      case "i":
        e.preventDefault();
        e.stopImmediatePropagation();
        resetBuffers();
        setMode(MODES.PASSTHROUGH);
        showToast("PASS mode — keys go directly to page (Esc to return)", 2200);
        break;
      case " ":
        if (videoTogglePlay()) {
          swallowNextKeyUp(" ");
          e.preventDefault();
          e.stopImmediatePropagation();
          resetBuffers();
        }
        break;
      case "ArrowLeft":
        if (videoSeek(e.shiftKey ? -15 : -5)) {
          swallowNextKeyUp("ArrowLeft");
          e.preventDefault();
          e.stopImmediatePropagation();
          resetBuffers();
        }
        break;
      case "ArrowRight":
        if (videoSeek(e.shiftKey ? 15 : 5)) {
          swallowNextKeyUp("ArrowRight");
          e.preventDefault();
          e.stopImmediatePropagation();
          resetBuffers();
        }
        break;
      case "M":
        swallowNextKeyUp("M");
        swallowNextKeyUp("m");
        e.preventDefault();
        e.stopImmediatePropagation();
        resetBuffers();
        videoToggleMute();
        break;
      case "[":
        e.preventDefault();
        e.stopImmediatePropagation();
        resetBuffers();
        videoAdjustSpeed(-0.25);
        break;
      case "]":
        e.preventDefault();
        e.stopImmediatePropagation();
        resetBuffers();
        videoAdjustSpeed(0.25);
        break;
      case "\\":
        e.preventDefault();
        e.stopImmediatePropagation();
        resetBuffers();
        videoAdjustSpeed(0, 1.0);
        break;
      case "f":
        e.preventDefault();
        e.stopImmediatePropagation();
        resetBuffers();
        startHints("click");
        break;
      case "F":
        e.preventDefault();
        e.stopImmediatePropagation();
        resetBuffers();
        startHints("open_new_tab");
        break;
      case "I":
        e.preventDefault();
        e.stopImmediatePropagation();
        resetBuffers();
        startHints("open_image");
        break;
      case "b":
        e.preventDefault();
        e.stopImmediatePropagation();
        resetBuffers();
        ipcSend({ type: "request_library", kind: "bookmarks" });
        break;
      case "B":
        e.preventDefault();
        e.stopImmediatePropagation();
        resetBuffers();
        ipcSend({
          type: "add_bookmark",
          url: window.location.href,
          title: document.title || window.location.href,
          folder: "",
        });
        break;
      case "t":
        e.preventDefault();
        e.stopImmediatePropagation();
        resetBuffers();
        ipcSend({ type: "new_tab", url: null, open_cmd: false });
        break;
      case "x":
        e.preventDefault();
        e.stopImmediatePropagation();
        resetBuffers();
        ipcSend({ type: "close_tab" });
        break;
      case "X":
        e.preventDefault();
        e.stopImmediatePropagation();
        resetBuffers();
        ipcSend({ type: "reopen_tab" });
        break;
      case "J":
        e.preventDefault();
        e.stopImmediatePropagation();
        resetBuffers();
        ipcSend({ type: "next_tab" });
        break;
      case "K":
        e.preventDefault();
        e.stopImmediatePropagation();
        resetBuffers();
        ipcSend({ type: "prev_tab" });
        break;
      case "/":
        e.preventDefault();
        e.stopImmediatePropagation();
        resetBuffers();
        openFindBar();
        break;
      case "n":
        e.preventDefault();
        e.stopImmediatePropagation();
        resetBuffers();
        stepFind(1);
        break;
      case "N":
        e.preventDefault();
        e.stopImmediatePropagation();
        resetBuffers();
        stepFind(-1);
        break;
      case "v":
        e.preventDefault();
        e.stopImmediatePropagation();
        resetBuffers();
        enterVisualMode(false);
        break;
      case "V":
        e.preventDefault();
        e.stopImmediatePropagation();
        resetBuffers();
        enterVisualMode(true);
        break;
      case "j":
        e.preventDefault();
        e.stopImmediatePropagation();
        scrollByDelta(0, step);
        resetBuffers();
        break;
      case "k":
        e.preventDefault();
        e.stopImmediatePropagation();
        scrollByDelta(0, -step);
        resetBuffers();
        break;
      case "h":
        e.preventDefault();
        e.stopImmediatePropagation();
        scrollByDelta(-step, 0);
        resetBuffers();
        break;
      case "l":
        e.preventDefault();
        e.stopImmediatePropagation();
        scrollByDelta(step, 0);
        resetBuffers();
        break;
      case "d":
        e.preventDefault();
        e.stopImmediatePropagation();
        scrollByDelta(0, Math.round(window.innerHeight * 0.5) * count);
        resetBuffers();
        break;
      case "u":
        e.preventDefault();
        e.stopImmediatePropagation();
        scrollByDelta(0, -Math.round(window.innerHeight * 0.5) * count);
        resetBuffers();
        break;
      case "G":
        e.preventDefault();
        e.stopImmediatePropagation();
        scrollToEdge("bottom");
        resetBuffers();
        break;
      case "H":
        e.preventDefault();
        e.stopImmediatePropagation();
        ipcSend({ type: "go_back" });
        resetBuffers();
        break;
      case "L":
        e.preventDefault();
        e.stopImmediatePropagation();
        ipcSend({ type: "go_forward" });
        resetBuffers();
        break;
      case "r":
        e.preventDefault();
        e.stopImmediatePropagation();
        ipcSend({ type: "reload" });
        resetBuffers();
        break;
      case "o":
        e.preventDefault();
        e.stopImmediatePropagation();
        openCommandBar("open ");
        break;
      case "O":
        e.preventDefault();
        e.stopImmediatePropagation();
        openCommandBar(`open ${window.location.href}`);
        break;
      case ":":
        e.preventDefault();
        e.stopImmediatePropagation();
        openCommandBar("");
        break;
      case ">":
        e.preventDefault();
        e.stopImmediatePropagation();
        resetBuffers();
        if (state.inspectorOpen) {
          // Grow page = shrink bottom Inspector split.
          ipcSend({ type: "resize_inspector", delta_pct: -8 });
        } else {
          // Grow page = shrink left sidebar.
          ipcSend({ type: "resize_sidebar", delta: -30 });
        }
        break;
      case "<":
        e.preventDefault();
        e.stopImmediatePropagation();
        resetBuffers();
        if (state.inspectorOpen) {
          // Shrink page = grow bottom Inspector split.
          ipcSend({ type: "resize_inspector", delta_pct: 8 });
        } else {
          // Shrink page = grow left sidebar.
          ipcSend({ type: "resize_sidebar", delta: 30 });
        }
        break;
      case "=":
        e.preventDefault();
        e.stopImmediatePropagation();
        resetBuffers();
        if (state.inspectorOpen) {
          ipcSend({ type: "resize_inspector", delta_pct: 0 });
        } else {
          ipcSend({ type: "resize_sidebar", delta: 0 });
        }
        break;
      case "?":
        e.preventDefault();
        e.stopImmediatePropagation();
        toggleHelp();
        resetBuffers();
        break;
      default:
        resetBuffers();
        break;
    }
  }

  function handleKeyDown(e) {
    // Toggle Vim Inspector via Cmd+Option+I or F12 from any mode.
    if ((e.metaKey && e.altKey && (e.key === "i" || e.key === "I")) || e.key === "F12") {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (state.inspectorOpen) ipcSend({ type: "close_inspector" });
      else ipcSend({ type: "open_inspector", tab: null, focus: true });
      return;
    }

    // Global Ctrl pane shortcuts (Paty / tmux style) that work in every mode.
    if (e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.key === "h" || e.key === "H") {
        e.preventDefault();
        e.stopImmediatePropagation();
        ipcSend({ type: "focus_sidebar" });
        return;
      }
      if (e.key === "j" || e.key === "J") {
        if (state.inspectorOpen) {
          e.preventDefault();
          e.stopImmediatePropagation();
          ipcSend({ type: "focus_inspector" });
          return;
        }
      }
      if (e.key === "b" || e.key === "B") {
        e.preventDefault();
        e.stopImmediatePropagation();
        ipcSend({ type: "toggle_sidebar" });
        return;
      }
      if (e.key === "1") {
        e.preventDefault();
        e.stopImmediatePropagation();
        ipcSend({ type: "request_one_password" });
        return;
      }
      if (e.key === "2") {
        e.preventDefault();
        e.stopImmediatePropagation();
        ipcSend({ type: "request_otp_overlay" });
        return;
      }
      if (e.key === "3") {
        e.preventDefault();
        e.stopImmediatePropagation();
        ipcSend({ type: "request_passwords_overlay" });
        return;
      }
      if (e.key === " " || e.code === "Space") {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!state.voiceOpen) {
          const active = getDeepActiveElement();
          state.voiceTarget = isEditable(active) ? active : null;
        }
        ipcSend({ type: "voice_toggle" });
        return;
      }
    }

    if (state.voiceOpen) {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopImmediatePropagation();
        ipcSend({ type: "voice_stop" });
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        ipcSend({ type: "voice_cancel" });
        return;
      }
    }

    // Global macOS shortcuts that work in every mode.
    if (e.metaKey && !e.altKey && !e.ctrlKey) {
      if (e.key === "=" || e.key === "+") {
        e.preventDefault();
        e.stopImmediatePropagation();
        ipcSend({ type: "zoom", delta: 0.1 });
        return;
      }
      if (e.key === "-") {
        e.preventDefault();
        e.stopImmediatePropagation();
        ipcSend({ type: "zoom", delta: -0.1 });
        return;
      }
      if (e.key === "0") {
        e.preventDefault();
        e.stopImmediatePropagation();
        ipcSend({ type: "zoom", delta: 0.0 });
        return;
      }
      if (e.key === ",") {
        e.preventDefault();
        e.stopImmediatePropagation();
        ipcSend({ type: "open_settings" });
        return;
      }
      if (e.key === "l" || e.key === "L") {
        e.preventDefault();
        e.stopImmediatePropagation();
        openCommandBar(`open ${window.location.href}`);
        if (hud && hud.cmdInput) {
          hud.cmdInput.setSelectionRange(5, hud.cmdInput.value.length);
        }
        return;
      }
      if (e.key === "[" || e.key === "ArrowLeft") {
        e.preventDefault();
        e.stopImmediatePropagation();
        ipcSend({ type: "go_back" });
        return;
      }
      if (e.key === "]" || e.key === "ArrowRight") {
        e.preventDefault();
        e.stopImmediatePropagation();
        ipcSend({ type: "go_forward" });
        return;
      }
      if (e.key === "t" && !e.shiftKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        ipcSend({ type: "new_tab", url: null, open_cmd: false });
        return;
      }
      if (e.key === "T" && e.shiftKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        ipcSend({ type: "reopen_tab" });
        return;
      }
      if (e.key === "w") {
        e.preventDefault();
        e.stopImmediatePropagation();
        ipcSend({ type: "close_tab" });
        return;
      }
      if (e.key === "f") {
        e.preventDefault();
        e.stopImmediatePropagation();
        openFindBar();
        return;
      }
      if (/^[1-9]$/.test(e.key)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        ipcSend({ type: "switch_tab", index: parseInt(e.key, 10) - 1 });
        return;
      }
    }

    if (state.mode === MODES.PASSTHROUGH) {
      if (e.key === "Escape" || (e.ctrlKey && e.key === "[")) {
        e.preventDefault();
        e.stopImmediatePropagation();
        setMode(MODES.NORMAL);
        showToast("NORMAL mode", 1200);
      }
      return;
    }

    if (e.shiftKey && e.key === "Escape") {
      e.preventDefault();
      e.stopImmediatePropagation();
      setMode(MODES.PASSTHROUGH);
      showToast("PASS mode — keys go directly to page (Esc to return)", 2200);
      return;
    }

    if (state.mode === MODES.PICKER) {
      handlePickerKey(e);
      return;
    }

    if (state.helpOpen && hud && document.activeElement === hud.host) {
      // Stop propagation at window capture phase (WITHOUT preventDefault for normal typing)
      // so Gmail/GitHub/Slack document-level capture shortcuts can never steal keys from helpSearch.
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (e.key === "Escape" || (e.ctrlKey && e.key === "[")) {
        e.preventDefault();
        if (hud.helpSearch && hud.helpSearch.value) {
          hud.helpSearch.value = "";
          filterHelpRows("");
          hud.helpSearch.blur();
        } else {
          if (hud.helpSearch) hud.helpSearch.blur();
          toggleHelp(false);
        }
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        if (hud.helpSearch) hud.helpSearch.blur();
        return;
      }
      return;
    }

    if (state.mode === MODES.COMMAND || state.mode === MODES.FIND) {
      // If the page stole focus away from our Shadow DOM prompt input, exit prompt mode
      // so Escape and Normal/Insert keys never get stuck.
      if (!hud || document.activeElement !== hud.host) {
        closePromptBar();
      } else {
        return;
      }
    }

    if (state.mode === MODES.HINTS) {
      handleHintsKey(e);
      return;
    }

    if (state.mode === MODES.VISUAL) {
      handleVisualKey(e);
      return;
    }

    if (state.mode === MODES.INSPECT) {
      if (window.__VIM_INSPECTOR__ && window.__VIM_INSPECTOR__.handleKey(e)) {
        return;
      }
      return;
    }

    const active = getDeepActiveElement();
    const isInputVimMode =
      state.mode === MODES.INPUT_NORMAL ||
      state.mode === MODES.INPUT_VISUAL ||
      state.mode === MODES.INPUT_VLINE;
    if (isEditable(active)) {
      if (isInputVimMode) {
        if (handleVimInputKey(e, active)) {
          return;
        }
        return;
      }
      if (!state.allowInsert) {
        if (typeof active.blur === "function") active.blur();
        setMode(MODES.NORMAL);
      } else {
        if (state.mode !== MODES.INSERT) {
          setMode(MODES.INSERT);
        }
        if (e.key === "Escape" || (e.ctrlKey && e.key === "[")) {
          e.preventDefault();
          e.stopImmediatePropagation();
          // 1st Escape inside any editable input enters INPUT NORMAL (Vim motions/visual inside the input);
          // 2nd Escape blurs back to Page NORMAL!
          enterInputNormal(active);
        }
        return;
      }
    } else if (state.mode === MODES.INSERT || isInputVimMode) {
      state.allowInsert = false;
      vimInput.el = null;
      vimInput.mode = "normal";
      setMode(MODES.NORMAL);
    }

    if (
      state.mode === MODES.NORMAL &&
      typeof window.__VIM_FILES_HANDLE_KEY__ === "function"
    ) {
      if (e.key === "/") state.allowInsert = true;
      if (window.__VIM_FILES_HANDLE_KEY__(e, ipcSend)) {
        return;
      }
    }

    handleNormalKey(e);
  }

  let scrollGlowTimer = null;

  function updateScrollIndicator() {
    if (!hud) return;
    const root = document.scrollingElement || document.documentElement;
    const target = findScrollTarget("y") || root;
    if (!target) {
      hud.scrollEl.textContent = "ALL";
      if (hud.scrollTrack) hud.scrollTrack.style.display = "none";
      return;
    }
    const isRoot =
      target === document.scrollingElement ||
      target === document.documentElement ||
      target === document.body;
    const viewH = isRoot ? window.innerHeight : target.clientHeight;
    const maxScroll = target.scrollHeight - viewH;
    if (maxScroll <= 1) {
      hud.scrollEl.textContent = "ALL";
      if (hud.scrollTrack) hud.scrollTrack.style.display = "none";
    } else {
      if (target.scrollTop <= 1) {
        hud.scrollEl.textContent = "TOP";
      } else if (target.scrollTop >= maxScroll - 1) {
        hud.scrollEl.textContent = "BOT";
      } else {
        const pct = Math.round((target.scrollTop / maxScroll) * 100);
        hud.scrollEl.textContent = `${pct}%`;
      }
      if (hud.scrollTrack && hud.scrollThumb) {
        hud.scrollTrack.style.display = "block";
        const trackH = Math.max(1, window.innerHeight - 40);
        const thumbH = Math.max(28, Math.round((viewH / target.scrollHeight) * trackH));
        const ratio = Math.max(0, Math.min(1, target.scrollTop / maxScroll));
        const thumbTop = Math.round(ratio * (trackH - thumbH));
        hud.scrollThumb.style.height = `${thumbH}px`;
        hud.scrollThumb.style.transform = `translateY(${thumbTop}px)`;
        hud.scrollThumb.classList.add("active");
        if (scrollGlowTimer) clearTimeout(scrollGlowTimer);
        scrollGlowTimer = setTimeout(() => {
          if (hud && hud.scrollThumb) hud.scrollThumb.classList.remove("active");
        }, 500);
      }
    }
    ipcSend({ type: "status_update", scroll: hud.scrollEl.textContent });
  }

  function renderBuffers() {
    if (!hud) return;
    const keys =
      state.mode === MODES.HINTS && state.hints
        ? state.hints.typed.toUpperCase()
        : state.countBuffer + state.keyBuffer;
    hud.keysEl.textContent = keys;
    ipcSend({ type: "status_update", keys });
  }

  function renderTabs() {
    if (!hud) return;
    const { tabs, active } = state.tabs;
    if (!tabs || tabs.length <= 1) {
      hud.tabCountEl.style.display = "none";
      return;
    }

    hud.tabCountEl.textContent = `[${active + 1}/${tabs.length}]`;
    hud.tabCountEl.style.display = "inline-block";
  }

  function renderHud() {
    if (!hud) return;
    let modeLabel = state.mode;
    if (state.mode === MODES.HINTS && state.hints) {
      modeLabel = HINT_ACTION_LABELS[state.hints.action] || "HINTS";
    } else if (state.mode === MODES.VISUAL && state.visual.lineMode) {
      modeLabel = "V-LINE";
    }
    hud.modeEl.textContent = modeLabel;
    hud.modeEl.dataset.mode = state.mode;
    hud.urlEl.textContent = window.location.href;
    ipcSend({
      type: "status_update",
      mode: state.mode,
      mode_label: modeLabel,
    });
    renderBuffers();
    renderFindIndicator();
    updateScrollIndicator();
  }

  function syncTitleAndUrl() {
    if (hud) {
      hud.urlEl.textContent = window.location.href;
    }
    ipcSend({
      type: "update_meta",
      title: document.title || window.location.hostname || window.location.href,
      url: window.location.href,
    });
  }

