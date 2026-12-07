(() => {
  if (window.__VIM_BROWSER_INIT__) return;
  window.__VIM_BROWSER_INIT__ = true;

  // Subframe bridge: forward non-editable keys to the top frame so ad/embed iframes
  // cannot steal keyboard focus and break Vim navigation.
  if (window !== window.top) {
    window.addEventListener(
      "keydown",
      (e) => {
        const el = document.activeElement;
        const tag = el ? (el.tagName || "").toUpperCase() : "";
        const nonText = new Set([
          "button",
          "submit",
          "reset",
          "checkbox",
          "radio",
          "file",
          "image",
          "hidden",
        ]);
        const editable =
          tag === "TEXTAREA" ||
          tag === "SELECT" ||
          (tag === "INPUT" && !nonText.has((el.type || "text").toLowerCase())) ||
          Boolean(el && el.isContentEditable);

        if (editable && e.key !== "Escape" && !(e.ctrlKey && e.key === "[")) {
          return;
        }
        if (editable && el && typeof el.blur === "function") {
          el.blur();
        }
        e.preventDefault();
        e.stopImmediatePropagation();
        try {
          window.top.postMessage(
            {
              __vimBrowserKey: true,
              key: e.key,
              ctrlKey: e.ctrlKey,
              metaKey: e.metaKey,
              altKey: e.altKey,
              shiftKey: e.shiftKey,
            },
            "*"
          );
        } catch (_) {}
      },
      true
    );
    return;
  }

  const MODES = {
    NORMAL: "NORMAL",
    INSERT: "INSERT",
    COMMAND: "COMMAND",
    HINTS: "HINTS",
    FIND: "FIND",
    VISUAL: "VISUAL",
    INSPECT: "INSPECT",
    PICKER: "PICKER",
    PASSTHROUGH: "PASS",
  };

  const HINT_ALPHABET = "sadfjklewcmpgh";

  const HINT_ACTION_LABELS = {
    click: "HINTS: CLICK",
    open_new_tab: "HINTS: NEW TAB",
    copy_image: "HINTS: COPY IMG",
    save_image: "HINTS: SAVE IMG",
    scan_qr: "HINTS: SCAN QR",
    open_image: "HINTS: OPEN IMG",
    copy_image_url: "HINTS: IMG URL",
    copy_link_url: "HINTS: LINK URL",
    inspect_pick: "HINTS: INSPECT",
  };

  const state = {
    mode: MODES.NORMAL,
    countBuffer: "",
    keyBuffer: "",
    keyTimer: null,
    toastTimer: null,
    helpOpen: false,
    cmdHistory: [],
    cmdHistoryIdx: -1,
    hints: null,
    tabs: { active: 0, tabs: [] },
    find: {
      query: "",
      ranges: [],
      index: -1,
    },
    visual: {
      lineMode: false,
    },
    inspectPickCb: null,
    allowInsert: false,
    picker: null, // { kind: "bookmarks"|"history", items: [...], filtered: [...], cursor: 0 }
  };

  const IPC_TOKEN = "__VIM_IPC_TOKEN__";
  const nativeIpc = window.ipc;
  try {
    Object.defineProperty(window, "ipc", {
      value: undefined,
      writable: false,
      configurable: false,
    });
  } catch (_) {}

  // When running inside an adopted OAuth popup tab (window.opener !== null),
  // intercept window.close() so the popup tab closes itself automatically after login.
  if (window.opener) {
    try {
      const origClose = window.close.bind(window);
      window.close = function () {
        ipcSend({ type: "close_tab" });
        try {
          origClose();
        } catch (_) {}
      };
    } catch (_) {}
  }

  // Track closed Shadow DOM roots created by page scripts (cookie modals, widgets, etc.)
  // so hints (`f`, `yi`, `gP`) can click buttons even inside closed Shadow DOMs.
  const trackedShadowRoots = new WeakMap();
  if (typeof Element !== "undefined" && Element.prototype && Element.prototype.attachShadow) {
    const origAttachShadow = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (init) {
      const root = origAttachShadow.call(this, init);
      const tag = (this.tagName || "").toLowerCase();
      if (tag !== "vim-browser-hud" && tag !== "vim-browser-highlight") {
        trackedShadowRoots.set(this, root);
      }
      return root;
    };
  }

  let hud = null;

  function ipcSend(payload) {
    try {
      if (nativeIpc && typeof nativeIpc.postMessage === "function") {
        nativeIpc.postMessage(JSON.stringify({ ...payload, token: IPC_TOKEN }));
      }
    } catch (_) {
      // Ignore IPC errors during early document teardown.
    }
  }

  function getDeepActiveElement() {
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) {
      el = el.shadowRoot.activeElement;
    }
    return el;
  }

  function isEditable(el) {
    if (!el || el === document.body || el === document.documentElement) {
      return false;
    }
    if (hud && el === hud.host) return false;

    const tag = (el.tagName || "").toUpperCase();
    if (tag === "TEXTAREA" || tag === "SELECT") return true;
    if (tag === "INPUT") {
      const type = (el.type || "text").toLowerCase();
      const nonTextTypes = new Set([
        "button",
        "submit",
        "reset",
        "checkbox",
        "radio",
        "file",
        "image",
        "hidden",
      ]);
      return !nonTextTypes.has(type);
    }
    if (el.isContentEditable) return true;

    const role = (el.getAttribute && el.getAttribute("role")) || "";
    if (role === "textbox" || role === "searchbox" || role === "combobox") {
      return true;
    }
    return false;
  }

  function isVisible(el, minSize = 1) {
    if (!el) return false;
    const off = el.__vimOffset;
    const raw = el.getBoundingClientRect();
    const rect = off
      ? {
          left: raw.left + off.x,
          top: raw.top + off.y,
          right: raw.right + off.x,
          bottom: raw.bottom + off.y,
          width: raw.width,
          height: raw.height,
        }
      : raw;
    if (rect.width < minSize || rect.height < minSize) return false;
    if (
      rect.bottom <= 0 ||
      rect.right <= 0 ||
      rect.top >= window.innerHeight ||
      rect.left >= window.innerWidth
    ) {
      return false;
    }
    const view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    const style = view.getComputedStyle(el);
    return style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0";
  }

  function findScrollTarget(axis) {
    const root = document.scrollingElement || document.documentElement || document.body;
    if (root) {
      if (axis === "y" && root.scrollHeight > window.innerHeight + 2) return root;
      if (axis === "x" && root.scrollWidth > window.innerWidth + 2) return root;
    }

    let best = root;
    let bestArea = 0;
    const nodes = document.querySelectorAll("*");
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      if (hud && el === hud.host) continue;
      const canScroll =
        axis === "y"
          ? el.scrollHeight > el.clientHeight + 4
          : el.scrollWidth > el.clientWidth + 4;
      if (!canScroll) continue;

      const style = window.getComputedStyle(el);
      const overflow = axis === "y" ? style.overflowY : style.overflowX;
      if (overflow !== "auto" && overflow !== "scroll") continue;

      const rect = el.getBoundingClientRect();
      const area = rect.width * rect.height;
      if (area > bestArea) {
        bestArea = area;
        best = el;
      }
    }
    return best;
  }

  function scrollByDelta(dx, dy) {
    const target = findScrollTarget(dy !== 0 ? "y" : "x");
    if (
      !target ||
      target === document.scrollingElement ||
      target === document.documentElement ||
      target === document.body
    ) {
      window.scrollBy({ left: dx, top: dy, behavior: "auto" });
    } else {
      target.scrollBy({ left: dx, top: dy, behavior: "auto" });
    }
    updateScrollIndicator();
  }

  function scrollToEdge(edge) {
    const target = findScrollTarget("y");
    const isRoot =
      !target ||
      target === document.scrollingElement ||
      target === document.documentElement ||
      target === document.body;

    if (edge === "top") {
      if (isRoot) window.scrollTo({ top: 0, behavior: "auto" });
      else target.scrollTo({ top: 0, behavior: "auto" });
    } else {
      const maxY = isRoot
        ? Math.max(
            document.documentElement.scrollHeight,
            document.body ? document.body.scrollHeight : 0
          )
        : target.scrollHeight;
      if (isRoot) window.scrollTo({ top: maxY, behavior: "auto" });
      else target.scrollTo({ top: maxY, behavior: "auto" });
    }
    updateScrollIndicator();
  }

  function queryAllDeep(selector, root = document, offsetX = 0, offsetY = 0) {
    const results = [];
    const seen = new Set();
    const visit = (scope, ox, oy) => {
      if (!scope || typeof scope.querySelectorAll !== "function") return;
      for (const el of scope.querySelectorAll(selector)) {
        if (hud && (el === hud.host || hud.host.contains(el))) continue;
        if (el.tagName && el.tagName.toLowerCase() === "vim-browser-highlight") continue;
        if (!seen.has(el)) {
          seen.add(el);
          el.__vimOffset = ox || oy ? { x: ox, y: oy } : null;
          results.push(el);
        }
      }
      for (const el of scope.querySelectorAll("*")) {
        if (hud && el === hud.host) continue;
        if (el.tagName && el.tagName.toLowerCase() === "vim-browser-highlight") continue;
        const sr = el.shadowRoot || trackedShadowRoots.get(el);
        if (sr) visit(sr, ox, oy);
        if (el.tagName === "IFRAME") {
          try {
            if (el.contentDocument) {
              const r = el.getBoundingClientRect();
              if (r.width > 0 && r.height > 0) {
                visit(el.contentDocument, ox + r.left, oy + r.top);
              }
            }
          } catch (_) {}
        }
      }
    };
    visit(root, offsetX, offsetY);
    return results;
  }

  function focusFirstInput() {
    const candidates = queryAllDeep(
      'input:not([type="hidden"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="checkbox"]):not([type="radio"]):not([disabled]), textarea:not([disabled]), [contenteditable="true"], [role="textbox"], [role="searchbox"]'
    );
    for (const el of candidates) {
      if (isVisible(el)) {
        state.allowInsert = true;
        el.focus();
        if (typeof el.select === "function") {
          try {
            el.select();
          } catch (_) {}
        }
        setMode(MODES.INSERT);
        return;
      }
    }
    showToast("No visible input found");
  }

  function resetBuffers() {
    state.countBuffer = "";
    state.keyBuffer = "";
    if (state.keyTimer) {
      clearTimeout(state.keyTimer);
      state.keyTimer = null;
    }
    renderBuffers();
  }

  function scheduleBufferReset() {
    if (state.keyTimer) clearTimeout(state.keyTimer);
    state.keyTimer = setTimeout(resetBuffers, 1000);
  }

  function consumeCount(defaultValue = 1) {
    const n = state.countBuffer ? parseInt(state.countBuffer, 10) : defaultValue;
    return Number.isFinite(n) && n > 0 ? Math.min(n, 50) : defaultValue;
  }

  function setMode(nextMode) {
    state.mode = nextMode;
    if (nextMode !== MODES.NORMAL && nextMode !== MODES.VISUAL) {
      resetBuffers();
    }
    renderHud();
  }

  function openPromptBar(mode, prefix, prefill = "") {
    if (!hud) mountHud();
    cancelHints(false);
    setMode(mode);
    if (mode === MODES.COMMAND) {
      state.cmdHistoryIdx = -1;
    }
    state.promptOpenedAt = Date.now();
    hud.cmdPrefix.textContent = prefix;
    hud.cmdPrefix.dataset.mode = mode;
    hud.cmdInput.value = prefill;
    hud.cmdWrap.style.display = "flex";
    hud.urlEl.style.display = "none";
    hud.cmdInput.focus();
    hud.cmdInput.setSelectionRange(prefill.length, prefill.length);
  }

  function closePromptBar() {
    if (!hud) return;
    hud.cmdWrap.style.display = "none";
    hud.urlEl.style.display = "block";
    hud.cmdInput.blur();
    setMode(MODES.NORMAL);
  }

  function openCommandBar(prefill = "") {
    openPromptBar(MODES.COMMAND, ":", prefill);
  }

  function openFindBar() {
    openPromptBar(MODES.FIND, "/", state.find.query);
    if (state.find.query) {
      hud.cmdInput.select();
    }
  }

  function filterHelpRows(query) {
    if (!hud || !hud.helpTable) return;
    const needle = (query || "").trim().toLowerCase();
    const rows = hud.helpTable.querySelectorAll("tr");
    let visible = 0;
    for (const row of rows) {
      const match = !needle || row.textContent.toLowerCase().includes(needle);
      row.style.display = match ? "" : "none";
      if (match) visible++;
    }
    if (hud.helpEmpty) {
      hud.helpEmpty.style.display = visible === 0 ? "block" : "none";
    }
  }

  function toggleHelp(forceState) {
    state.helpOpen = typeof forceState === "boolean" ? forceState : !state.helpOpen;
    if (hud) {
      hud.helpEl.style.display = state.helpOpen ? "flex" : "none";
      if (!state.helpOpen && hud.helpSearch) {
        hud.helpSearch.value = "";
        hud.helpSearch.blur();
        filterHelpRows("");
      }
    }
  }

  function showToast(msg, durationMs = 2200, isError = false) {
    if (!hud) mountHud();
    hud.toastEl.textContent = msg;
    hud.toastEl.dataset.error = isError ? "true" : "false";
    hud.toastEl.style.display = "inline-block";
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      if (hud) hud.toastEl.style.display = "none";
    }, durationMs);
  }

  function promoteHudTopLayer() {
    if (!hud || !hud.host) return;
    if (document.activeElement === hud.host) return;
    try {
      if (typeof hud.host.showPopover === "function") {
        if (hud.host.matches(":popover-open")) hud.host.hidePopover();
        hud.host.showPopover();
      }
    } catch (_) {}
  }

  let topLayerTimer = null;
  function scheduleTopLayerPromote() {
    if (topLayerTimer) return;
    topLayerTimer = setTimeout(() => {
      topLayerTimer = null;
      if (window.__VIM_INSPECTOR__ && window.__VIM_INSPECTOR__.isOpen()) {
        window.__VIM_INSPECTOR__.promote();
      }
      promoteHudTopLayer();
    }, 120);
  }

  // Bridge exposed to src/inspector.js.
  window.__VIM_BROWSER_BRIDGE__ = {
    ipcSend,
    showToast,
    setMode,
    getMode: () => state.mode,
    getHudHost: () => (hud ? hud.host : null),
    promoteHud: promoteHudTopLayer,
    startElementPicker: (cb) => {
      state.inspectPickCb = cb;
      startHints("inspect_pick");
    },
  };

  // Exposed hooks called by the Rust host.
  window.__VIM_BROWSER_TOAST__ = (msg, isError) => {
    showToast(msg, isError ? 3500 : 2200, Boolean(isError));
  };

  window.__VIM_BROWSER_TABS__ = (snapshot, inspectorOpen) => {
    state.tabs = snapshot || { active: 0, tabs: [] };
    if (typeof inspectorOpen === "boolean") {
      state.inspectorOpen = inspectorOpen;
    }
    renderTabs();
  };

  window.__VIM_BROWSER_OPEN_CMD__ = (prefill) => {
    openCommandBar(typeof prefill === "string" ? prefill : "open ");
  };

  let dlCardTimer = null;

  window.__VIM_BROWSER_DOWNLOAD_CARD__ = (status, title, subtitle) => {
    if (!hud) mountHud();
    if (!hud || !hud.dlCard) return;
    hud.dlCard.classList.remove("downloading", "done", "error", "show");
    hud.dlCard.style.display = "block";
    hud.dlIcon.textContent = status === "done" ? "✓" : status === "error" ? "✕" : "↓";
    hud.dlTitle.textContent = title || "Download";
    hud.dlSub.textContent = subtitle || "Press gd to open Downloads";
    hud.dlCard.classList.add(status || "downloading");
    requestAnimationFrame(() => {
      if (hud && hud.dlCard) hud.dlCard.classList.add("show");
    });
    if (dlCardTimer) clearTimeout(dlCardTimer);
    if (status === "done" || status === "error") {
      dlCardTimer = setTimeout(() => {
        if (!hud || !hud.dlCard) return;
        hud.dlCard.classList.remove("show");
        setTimeout(() => {
          if (hud && hud.dlCard && !hud.dlCard.classList.contains("show")) {
            hud.dlCard.style.display = "none";
          }
        }, 260);
      }, 4200);
    }
  };

  window.__SET_THEME__ = (theme) => {
    state.theme = theme === "light" ? "light" : "dark";
    if (hud && hud.rootEl) {
      hud.rootEl.dataset.theme = state.theme;
    }
  };

  window.__VIM_BROWSER_PICKER__ = (kind, data) => {
    openLibraryPicker(kind, data);
  };

  window.__VIM_BROWSER_OTP_OVERLAY__ = (entries) => {
    openOtpOverlay(entries);
  };

  window.__VIM_BROWSER_OP_OVERLAY__ = (items) => {
    openOnePasswordOverlay(items);
  };

  window.__VIM_BROWSER_OP_FILL__ = (creds, autoSubmit) => {
    fillOnePasswordCredentials(creds, autoSubmit);
  };

  window.__VIM_BROWSER_PW_OVERLAY__ = (entries) => {
    openSavedPasswordsOverlay(entries);
  };

