(() => {
  if (window !== window.top || window.__VIM_BROWSER_INIT__) return;
  window.__VIM_BROWSER_INIT__ = true;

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
    hover: "HINTS: HOVER",
    open_new_tab: "HINTS: NEW TAB",
    copy_image: "HINTS: COPY IMG",
    save_image: "HINTS: SAVE IMG",
    scan_qr: "HINTS: SCAN QR",
    open_image: "HINTS: OPEN IMG",
    copy_image_url: "HINTS: IMG URL",
    copy_link_url: "HINTS: LINK URL",
    copy_text: "HINTS: COPY TEXT",
    visual_pick: "HINTS: VISUAL",
    scroll_pick: "HINTS: SCROLL AREA",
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
    cmdSuggestions: {
      all: [],
      filtered: [],
      cursor: -1,
    },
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
    activeScrollEl: null,
    voiceOpen: false,
    voiceTarget: null,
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

  // Bridge Web Notifications (Slack, Gmail, WhatsApp Web, etc.) to macOS Notification Center.
  try {
    const activeNotifications = new Map();
    let notifSeq = 0;

    window.__VIM_NOTIF_CLICK__ = (token, notifId) => {
      if (token !== IPC_TOKEN) return;
      const n = activeNotifications.get(String(notifId || ""));
      if (!n) return;
      const ev = new Event("click");
      if (typeof n.onclick === "function") {
        try { n.onclick(ev); } catch (_) {}
      }
      try { n.dispatchEvent(ev); } catch (_) {}
    };

    class VimNotification extends EventTarget {
      constructor(title, options = {}) {
        super();
        this.title = String(title || "Notification");
        this.body = String((options && options.body) || "");
        this.tag = String((options && options.tag) || "");
        this.silent = Boolean(options && options.silent);
        this.onclick = null;
        this.onclose = null;
        this.onerror = null;
        this.onshow = null;
        const notifId = `n${++notifSeq}`;
        activeNotifications.set(notifId, this);
        if (activeNotifications.size > 40) {
          const oldest = activeNotifications.keys().next().value;
          activeNotifications.delete(oldest);
        }
        ipcSend({
          type: "web_notification",
          title: this.title,
          body: this.body,
          origin: window.location.host || window.location.href,
          notif_id: notifId,
        });
        setTimeout(() => {
          const ev = new Event("show");
          if (typeof this.onshow === "function") {
            try { this.onshow(ev); } catch (_) {}
          }
          this.dispatchEvent(ev);
        }, 0);
      }
      close() {
        const ev = new Event("close");
        if (typeof this.onclose === "function") {
          try { this.onclose(ev); } catch (_) {}
        }
        this.dispatchEvent(ev);
      }
      static get permission() {
        return "granted";
      }
      static requestPermission(cb) {
        if (typeof cb === "function") {
          try { cb("granted"); } catch (_) {}
        }
        return Promise.resolve("granted");
      }
    }
    Object.defineProperty(window, "Notification", {
      value: VimNotification,
      writable: true,
      configurable: true,
    });
    if (
      typeof ServiceWorkerRegistration !== "undefined" &&
      ServiceWorkerRegistration.prototype
    ) {
      ServiceWorkerRegistration.prototype.showNotification = function (title, options = {}) {
        new VimNotification(title, options);
        return Promise.resolve();
      };
    }
  } catch (_) {}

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
  let updateCmdSuggestions = null;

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

  let scrollProbeActive = false;

  function canActuallyScroll(el, isRoot, axis) {
    if (!el || (!isRoot && !el.isConnected)) return false;
    if (hud && (el === hud.host || hud.host.contains(el))) return false;
    if (isRoot) {
      const hasOverflow =
        axis === "y"
          ? el.scrollHeight > window.innerHeight + 2
          : el.scrollWidth > window.innerWidth + 2;
      if (!hasOverflow) return false;
      const prop = axis === "y" ? "overflowY" : "overflowX";
      const htmlOv = document.documentElement
        ? window.getComputedStyle(document.documentElement)[prop]
        : "visible";
      const bodyOv = document.body ? window.getComputedStyle(document.body)[prop] : "visible";
      if (htmlOv === "hidden" || htmlOv === "clip") return false;
      if (htmlOv === "visible" && (bodyOv === "hidden" || bodyOv === "clip")) return false;
      // Avoid mutating scrollTop if CSS already clearly allows root scrolling (prevents
      // synthetic `scroll` events from dismissing popups like WhatsApp's `+` and `⌄` menus).
      if (htmlOv === "auto" || htmlOv === "scroll" || htmlOv === "overlay") return true;
      if (htmlOv === "visible" && (bodyOv === "visible" || bodyOv === "auto" || bodyOv === "scroll")) {
        return true;
      }
      return false;
    }
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    const ov = axis === "y" ? style.overflowY : style.overflowX;
    if (ov !== "auto" && ov !== "scroll" && ov !== "overlay") return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) return false;
    if (
      rect.bottom <= 0 ||
      rect.right <= 0 ||
      rect.top >= window.innerHeight ||
      rect.left >= window.innerWidth
    ) {
      return false;
    }
    return axis === "y"
      ? el.scrollHeight > el.clientHeight + 2
      : el.scrollWidth > el.clientWidth + 2;
  }

  function isRootScrollable(axis) {
    const root = document.scrollingElement || document.documentElement || document.body;
    return canActuallyScroll(root, true, axis);
  }

  function isElementScrollable(el, axis) {
    return canActuallyScroll(el, false, axis);
  }

  function visibleRectArea(rect) {
    const x1 = Math.max(0, rect.left);
    const y1 = Math.max(0, rect.top);
    const x2 = Math.min(window.innerWidth, rect.right);
    const y2 = Math.min(window.innerHeight, rect.bottom);
    return Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  }

  function collectScrollableContainers(axis) {
    const list = [];
    const seen = new Set();
    const root = document.scrollingElement || document.documentElement || document.body;
    if (isRootScrollable(axis) && root) {
      seen.add(root);
      list.push({ el: root, area: window.innerWidth * window.innerHeight, isRoot: true });
    }
    const nodes = queryAllDeep("*");
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      if (seen.has(el)) continue;
      if (!isElementScrollable(el, axis)) continue;
      seen.add(el);
      const isRootLike = el === document.documentElement || el === document.body;
      const area = isRootLike
        ? window.innerWidth * window.innerHeight
        : visibleRectArea(el.getBoundingClientRect());
      list.push({ el, area, isRoot: isRootLike });
    }
    list.sort((a, b) => b.area - a.area);
    return list;
  }

  let scrollFlashTimer = null;

  function flashScrollTarget(el) {
    if (!el || !el.style) return;
    const prevOutline = el.style.outline;
    const prevOffset = el.style.outlineOffset;
    el.style.outline = "2px solid #34d399";
    el.style.outlineOffset = "-2px";
    if (scrollFlashTimer) clearTimeout(scrollFlashTimer);
    scrollFlashTimer = setTimeout(() => {
      try {
        el.style.outline = prevOutline;
        el.style.outlineOffset = prevOffset;
      } catch (_) {}
    }, 850);
  }

  function cycleScrollTarget() {
    const list = collectScrollableContainers("y");
    if (list.length === 0) {
      showToast("No scrollable areas on this page", 1800);
      return;
    }
    const curIdx = list.findIndex((it) => it.el === state.activeScrollEl);
    const nextIdx = (curIdx + 1) % list.length;
    const picked = list[nextIdx];
    state.activeScrollEl = picked.el;
    if (!picked.isRoot) flashScrollTarget(picked.el);
    const tag = (picked.el.tagName || "page").toLowerCase();
    const role = picked.el.getAttribute && (picked.el.getAttribute("aria-label") || picked.el.getAttribute("role"));
    const desc = picked.isRoot ? "page" : role ? `<${tag} ${role}>` : `<${tag}>`;
    showToast(`Scroll area ${nextIdx + 1}/${list.length}: ${desc}`, 1800);
    updateScrollIndicator();
  }

  function collectAllScrollPanes() {
    const out = [];
    const seen = new Set();
    const root = document.scrollingElement || document.documentElement || document.body;
    const rootY = isRootScrollable("y");
    const rootX = isRootScrollable("x");
    if ((rootY || rootX) && root) {
      seen.add(root);
      out.push({
        el: root,
        isRoot: true,
        canY: rootY,
        canX: rootX,
        rect: {
          left: 4,
          top: 4,
          right: window.innerWidth - 4,
          bottom: window.innerHeight - 36,
          width: window.innerWidth - 8,
          height: window.innerHeight - 40,
        },
        area: window.innerWidth * window.innerHeight,
      });
    }
    const nodes = queryAllDeep("*");
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      if (seen.has(el)) continue;
      const canY = isElementScrollable(el, "y");
      const canX = isElementScrollable(el, "x");
      if (!canY && !canX) continue;
      seen.add(el);
      const isRootLike = el === document.documentElement || el === document.body;
      const rawRect = el.getBoundingClientRect();
      const rect = isRootLike
        ? {
            left: 4,
            top: 4,
            right: window.innerWidth - 4,
            bottom: window.innerHeight - 36,
            width: window.innerWidth - 8,
            height: window.innerHeight - 40,
          }
        : {
            left: Math.max(2, rawRect.left),
            top: Math.max(2, rawRect.top),
            right: Math.min(window.innerWidth - 2, rawRect.right),
            bottom: Math.min(window.innerHeight - 34, rawRect.bottom),
            width: Math.max(
              20,
              Math.min(window.innerWidth - 2, rawRect.right) - Math.max(2, rawRect.left)
            ),
            height: Math.max(
              20,
              Math.min(window.innerHeight - 34, rawRect.bottom) - Math.max(2, rawRect.top)
            ),
          };
      const area = isRootLike ? window.innerWidth * window.innerHeight : visibleRectArea(rawRect);
      out.push({ el, isRoot: isRootLike, canY, canX, rect, area });
    }
    out.sort((a, b) => b.area - a.area);
    return out;
  }

  function scrollPaneLabel(pane) {
    const arrows = pane.canY && pane.canX ? "↕↔" : pane.canY ? "↕" : "↔";
    if (pane.isRoot) return `page (${arrows})`;
    const tag = (pane.el.tagName || "div").toLowerCase();
    const role =
      pane.el.getAttribute &&
      (pane.el.getAttribute("aria-label") || pane.el.getAttribute("role") || pane.el.id);
    return role ? `<${tag} ${role}> (${arrows})` : `<${tag}> (${arrows})`;
  }

  function findScrollTarget(axis) {
    const root = document.scrollingElement || document.documentElement || document.body;

    // 1. Respect user-selected scroll pane (via `gs` or last click inside a pane).
    if (state.activeScrollEl) {
      if (state.activeScrollEl === root && isRootScrollable(axis)) return root;
      if (isElementScrollable(state.activeScrollEl, axis)) return state.activeScrollEl;
    }

    // 2. If root document itself is genuinely scrollable (not overflow:hidden), use it.
    if (isRootScrollable(axis) && root) return root;

    // 3. Otherwise pick the largest visible scrollable container (e.g. Next.js/Shadcn <main>, Gmail list).
    const list = collectScrollableContainers(axis);
    return list.length > 0 ? list[0].el : root;
  }

  function findLargeCrossOriginIframe() {
    let best = null;
    let bestArea = 0;
    for (const f of document.querySelectorAll("iframe")) {
      const r = f.getBoundingClientRect();
      if (r.width < window.innerWidth * 0.45 || r.height < window.innerHeight * 0.45) continue;
      const st = window.getComputedStyle(f);
      if (st.display === "none" || st.visibility === "hidden") continue;
      let crossOrigin = false;
      try {
        void f.contentDocument.body;
      } catch (_) {
        crossOrigin = true;
      }
      if (crossOrigin && f.contentWindow) {
        const area = r.width * r.height;
        if (area > bestArea) {
          bestArea = area;
          best = f;
        }
      }
    }
    return best;
  }

  function scrollByDelta(dx, dy) {
    const axis = dy !== 0 ? "y" : "x";
    const target = findScrollTarget(axis);
    const isRoot = !target || target === document.scrollingElement;
    const targetCanScroll = isRoot
      ? isRootScrollable(axis)
      : isElementScrollable(target, axis);

    if (!targetCanScroll) {
      const frame = findLargeCrossOriginIframe();
      if (frame && frame.contentWindow) {
        try {
          frame.contentWindow.postMessage({ __vimBrowserScroll: true, dx, dy }, "*");
          return;
        } catch (_) {}
      }
    }

    if (isRoot) {
      window.scrollBy({ left: dx, top: dy, behavior: "instant" });
    } else {
      target.scrollBy({ left: dx, top: dy, behavior: "instant" });
    }
    updateScrollIndicator();
  }

  function scrollToEdge(edge) {
    const target = findScrollTarget("y");
    const isRoot = !target || target === document.scrollingElement;
    const targetCanScroll = isRoot
      ? isRootScrollable("y")
      : isElementScrollable(target, "y");

    if (!targetCanScroll) {
      const frame = findLargeCrossOriginIframe();
      if (frame && frame.contentWindow) {
        try {
          frame.contentWindow.postMessage({ __vimBrowserScroll: true, edge }, "*");
          return;
        } catch (_) {}
      }
    }

    if (edge === "top") {
      if (isRoot) window.scrollTo({ top: 0, behavior: "instant" });
      else target.scrollTo({ top: 0, behavior: "instant" });
    } else {
      const maxY = isRoot
        ? Math.max(
            document.documentElement.scrollHeight,
            document.body ? document.body.scrollHeight : 0
          )
        : target.scrollHeight;
      if (isRoot) window.scrollTo({ top: maxY, behavior: "instant" });
      else target.scrollTo({ top: maxY, behavior: "instant" });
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

  function yankUrl() {
    const url = window.location.href;
    ipcSend({ type: "copy_text", text: url });
    showToast(`Copied URL: ${url}`);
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
    if (hud.dockEl) {
      hud.dockEl.style.display = "flex";
    }
    hud.cmdWrap.style.display = "flex";
    hud.urlEl.style.display = "none";
    hud.cmdInput.focus();
    hud.cmdInput.setSelectionRange(prefill.length, prefill.length);
  }

  function closePromptBar() {
    if (!hud) return;
    hud.cmdWrap.style.display = "none";
    if (hud.dockEl && !state.inlineDock) {
      hud.dockEl.style.display = "none";
    }
    if (hud.cmdSuggest) {
      hud.cmdSuggest.style.display = "none";
      hud.cmdSuggest.replaceChildren();
    }
    state.cmdSuggestions.filtered = [];
    state.cmdSuggestions.cursor = -1;
    hud.urlEl.style.display = "block";
    hud.cmdInput.blur();
    setMode(MODES.NORMAL);
  }

  function openCommandBar(prefill = "") {
    openPromptBar(MODES.COMMAND, ":", prefill);
    ipcSend({ type: "request_cmd_suggestions" });
    if (typeof updateCmdSuggestions === "function") updateCmdSuggestions();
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
    if (hud && hud.toastEl) {
      hud.toastEl.textContent = msg;
      hud.toastEl.dataset.error = isError ? "true" : "false";
      hud.toastEl.style.display = "inline-block";
    }
    ipcSend({
      type: "status_update",
      toast: String(msg || ""),
      toast_err: Boolean(isError),
      toast_ms: durationMs,
    });
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      if (hud && hud.toastEl) hud.toastEl.style.display = "none";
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

  window.__VIM_EMBED_CLICK__ = (token, x, y) => {
    if (token !== IPC_TOKEN) return false;
    const hit = document.elementFromPoint(x, y);
    if (!hit) return false;
    const target =
      (hit.closest && hit.closest("a[href], button, [role='button'], [role='link'], input, textarea, select, label")) ||
      hit;
    state.allowInsert = true;
    if (typeof target.focus === "function") target.focus();
    const opts = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y };
    try {
      if (typeof PointerEvent === "function") {
        target.dispatchEvent(new PointerEvent("pointerdown", opts));
        target.dispatchEvent(new PointerEvent("pointerup", opts));
      }
      target.dispatchEvent(new MouseEvent("mousedown", opts));
      target.dispatchEvent(new MouseEvent("mouseup", opts));
      if (typeof target.click === "function") target.click();
      else target.dispatchEvent(new MouseEvent("click", opts));
    } catch (_) {}
    return true;
  };

  window.__VIM_AGENT_KEY__ = (token, key, opts) => {
    if (token !== IPC_TOKEN) return;
    const o = opts || {};
    const k = String(key || "");
    // Resolve inputs inside our closed Shadow DOM HUD (cmdInput, helpSearch, pickerInput)
    // since document.activeElement retargets them to `hud.host`.
    let active = getDeepActiveElement();
    if (hud && active === hud.host) {
      if ((state.mode === MODES.COMMAND || state.mode === MODES.FIND) && hud.cmdInput) {
        active = hud.cmdInput;
      } else if (state.mode === MODES.PICKER && hud.pickerInput) {
        active = hud.pickerInput;
      } else if (state.helpOpen && hud.helpSearch) {
        active = hud.helpSearch;
      }
    }
    const target = active && active !== document.body ? active : window;
    const ev = new KeyboardEvent("keydown", {
      key: k,
      bubbles: true,
      cancelable: true,
      composed: true,
      ctrlKey: Boolean(o.ctrl),
      metaKey: Boolean(o.meta),
      shiftKey: Boolean(o.shift),
      altKey: Boolean(o.alt),
    });
    target.dispatchEvent(ev);
    // In offscreen embed mode, synthetic KeyboardEvents do not insert characters into focused
    // inputs natively; apply printable text & Backspace directly when not prevented by our HUD.
    if (!ev.defaultPrevented && !o.ctrl && !o.meta && !o.alt && isEditable(active)) {
      const tag = (active.tagName || "").toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA") {
        const start = typeof active.selectionStart === "number" ? active.selectionStart : active.value.length;
        const end = typeof active.selectionEnd === "number" ? active.selectionEnd : active.value.length;
        const proto = tag === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        const setVal = (v, pos) => {
          if (setter) setter.call(active, v);
          else active.value = v;
          try { active.setSelectionRange(pos, pos); } catch (_) {}
          active.dispatchEvent(new Event("input", { bubbles: true }));
        };
        if (k === "Backspace") {
          if (start !== end) setVal(active.value.slice(0, start) + active.value.slice(end), start);
          else if (start > 0) setVal(active.value.slice(0, start - 1) + active.value.slice(end), start - 1);
        } else if (k.length === 1) {
          setVal(active.value.slice(0, start) + k + active.value.slice(end), start + 1);
        }
      } else if (active.isContentEditable) {
        if (k === "Backspace") {
          try { document.execCommand("delete"); } catch (_) {}
        } else if (k.length === 1) {
          try { document.execCommand("insertText", false, k); } catch (_) {}
        }
      }
    }
  };

  window.__VIM_AGENT_REPLY__ = (token, reqId, ok, val) => {
    if (token !== IPC_TOKEN) return;
    let serialized = "null";
    if (ok) {
      try {
        serialized = JSON.stringify(val === undefined ? null : val);
      } catch (_) {
        serialized = JSON.stringify(String(val));
      }
    } else {
      serialized = String(val);
    }
    ipcSend({ type: "agent_eval_result", req_id: reqId, ok: Boolean(ok), value: serialized });
  };

  let pageLoadingTimer = null;

  function setPageLoading(loading) {
    if (!hud || !hud.loadBar) return;
    if (pageLoadingTimer) {
      clearTimeout(pageLoadingTimer);
      pageLoadingTimer = null;
    }
    if (loading) {
      hud.loadBar.classList.remove("done");
      hud.loadBar.classList.add("active");
      if (hud.loadSpin) hud.loadSpin.style.display = "inline-block";
    } else {
      hud.loadBar.classList.remove("active");
      hud.loadBar.classList.add("done");
      if (hud.loadSpin) hud.loadSpin.style.display = "none";
      pageLoadingTimer = setTimeout(() => {
        if (hud && hud.loadBar) hud.loadBar.classList.remove("done");
      }, 320);
    }
  }

  window.__VIM_SET_LOADING__ = (loading) => {
    setPageLoading(Boolean(loading));
  };

  window.addEventListener("beforeunload", () => {
    setPageLoading(true);
  });

  window.__VIM_VOICE_STATUS__ = (open, status, level, secs) => {
    if (!hud) mountHud();
    state.voiceOpen = Boolean(open);
    if (!hud || !hud.voicePill) return;
    hud.voicePill.style.display = open ? "flex" : "none";
    if (open) {
      const m = Math.floor((secs || 0) / 60);
      const s = String((secs || 0) % 60).padStart(2, "0");
      hud.voiceTimer.textContent = `${m}:${s}`;
      hud.voiceStatus.textContent = status || "Listening...";
      const lv = Math.max(0, Math.min(1, Number(level) || 0));
      const bars = hud.voiceBars.children;
      const weights = [0.45, 0.75, 1.0, 0.85, 0.95, 0.65, 0.4];
      for (let i = 0; i < bars.length; i++) {
        const hPx = Math.max(3, Math.round(3 + lv * 16 * (weights[i % weights.length] || 0.7)));
        bars[i].style.height = `${hPx}px`;
      }
    }
  };

  window.__VIM_VOICE_INSERT__ = (text) => {
    const clean = String(text || "").trim();
    if (!clean) return;
    const candidate =
      (state.voiceTarget && state.voiceTarget.isConnected && isEditable(state.voiceTarget)
        ? state.voiceTarget
        : null) ||
      (isEditable(getDeepActiveElement()) ? getDeepActiveElement() : null);
    state.voiceTarget = null;

    if (!candidate) {
      const preview = clean.slice(0, 56);
      showToast(`Voice copied: "${preview}${clean.length > 56 ? "…" : ""}"`, 3000);
      return;
    }

    state.allowInsert = true;
    candidate.focus && candidate.focus();
    const tag = (candidate.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA") {
      const start = typeof candidate.selectionStart === "number" ? candidate.selectionStart : candidate.value.length;
      const end = typeof candidate.selectionEnd === "number" ? candidate.selectionEnd : candidate.value.length;
      const before = candidate.value.slice(0, start);
      const after = candidate.value.slice(end);
      const sep = before.length > 0 && !/\s$/.test(before) ? " " : "";
      const nextVal = before + sep + clean + after;
      const proto = tag === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(candidate, nextVal);
      else candidate.value = nextVal;
      const nextPos = before.length + sep.length + clean.length;
      try { candidate.setSelectionRange(nextPos, nextPos); } catch (_) {}
      candidate.dispatchEvent(new Event("input", { bubbles: true }));
      candidate.dispatchEvent(new Event("change", { bubbles: true }));
      setMode(MODES.INSERT);
      showToast(`Voice inserted (${clean.length} chars)`, 2000);
      return;
    }

    // ContentEditable (Slack, Gmail compose, Notion, Linear, WhatsApp Web)
    try {
      const ok = document.execCommand("insertText", false, clean);
      if (!ok) {
        candidate.textContent = (candidate.textContent || "") + (candidate.textContent ? " " : "") + clean;
        candidate.dispatchEvent(new Event("input", { bubbles: true }));
      }
      setMode(MODES.INSERT);
      showToast(`Voice inserted (${clean.length} chars)`, 2000);
    } catch (_) {
      showToast(`Voice copied to clipboard`, 2400);
    }
  };

  window.__VIM_SHOW_INLINE_DOCK__ = () => {
    state.inlineDock = true;
    if (hud && hud.dockEl) {
      hud.dockEl.style.display = "flex";
    }
  };

  window.__VIM_CMD_SUGGESTIONS__ = (items) => {
    state.cmdSuggestions.all = Array.isArray(items) ? items : [];
    if (state.mode === MODES.COMMAND && typeof updateCmdSuggestions === "function") {
      updateCmdSuggestions();
    }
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

