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
  };

  const HINT_ALPHABET = "sadfjklewcmpgh";

  const HINT_ACTION_LABELS = {
    click: "HINTS: CLICK",
    open_new_tab: "HINTS: NEW TAB",
    copy_image: "HINTS: COPY IMG",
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

  window.__VIM_BROWSER_PICKER__ = (kind, data) => {
    openLibraryPicker(kind, data);
  };

  // -------------------- BOOKMARKS, QUICKMARKS & HISTORY PICKER (PHASE 5) --------------------

  function openLibraryPicker(kind, data) {
    if (!hud) mountHud();
    toggleHelp(false);
    cancelHints(false);

    const items = [];
    if (kind === "bookmarks") {
      const qms = (data && data.quickmarks) || {};
      for (const key of Object.keys(qms)) {
        const q = qms[key];
        items.push({
          kind: "quickmark",
          key,
          title: q.title || q.url,
          url: q.url,
          badge: `'${key}`,
        });
      }
      for (const bm of (data && data.bookmarks) || []) {
        items.push({
          kind: "bookmark",
          title: bm.title || bm.url,
          url: bm.url,
          folder: bm.folder || "",
          badge: bm.folder || "BM",
        });
      }
    } else {
      for (const h of (data && data.history) || []) {
        items.push({
          kind: "history",
          title: h.title || h.url,
          url: h.url,
          visits: h.visits || 1,
          badge: `${h.visits || 1}×`,
        });
      }
    }

    const prevQuery = state.picker && state.picker.kind === kind ? hud.pickerInput.value : "";
    const prevCursor = state.picker && state.picker.kind === kind ? state.picker.cursor : 0;

    state.picker = {
      kind,
      items,
      filtered: items,
      cursor: prevCursor,
    };

    hud.pickerTitle.textContent =
      kind === "bookmarks" ? "BOOKMARKS & QUICKMARKS" : "BROWSING HISTORY";
    hud.pickerInput.placeholder =
      kind === "bookmarks"
        ? "Fuzzy search bookmarks or quickmarks..."
        : "Fuzzy search browsing history...";
    hud.pickerInput.value = prevQuery;
    hud.pickerWrap.style.display = "flex";
    setMode(MODES.PICKER);

    try {
      if (typeof hud.host.showPopover === "function") {
        if (hud.host.matches(":popover-open")) hud.host.hidePopover();
        hud.host.showPopover();
      }
    } catch (_) {}

    filterPicker(prevQuery);
    hud.pickerInput.focus();
  }

  function closeLibraryPicker() {
    if (!hud) return;
    hud.pickerWrap.style.display = "none";
    hud.pickerInput.value = "";
    hud.pickerInput.blur();
    state.picker = null;
    setMode(MODES.NORMAL);
  }

  function fuzzyScore(haystack, query) {
    if (!query) return 1;
    const h = haystack.toLowerCase();
    const q = query.toLowerCase();
    const idx = h.indexOf(q);
    if (idx !== -1) return 1000 - idx;
    let hi = 0;
    let score = 0;
    for (let qi = 0; qi < q.length; qi++) {
      const ch = q[qi];
      const found = h.indexOf(ch, hi);
      if (found === -1) return -1;
      score += found === hi ? 12 : 4;
      hi = found + 1;
    }
    return score;
  }

  function filterPicker(query) {
    if (!state.picker) return;
    const q = (query || "").trim();
    const scored = [];
    for (const item of state.picker.items) {
      const hay = `${item.badge || ""} ${item.title || ""} ${item.url || ""}`;
      const score = fuzzyScore(hay, q);
      if (score >= 0) scored.push({ item, score });
    }
    if (q) scored.sort((a, b) => b.score - a.score);
    state.picker.filtered = scored.map((s) => s.item);
    if (state.picker.cursor >= state.picker.filtered.length) {
      state.picker.cursor = Math.max(0, state.picker.filtered.length - 1);
    }
    renderPicker();
  }

  function openPickedItem(newTab) {
    if (!state.picker) return;
    const item = state.picker.filtered[state.picker.cursor];
    if (!item) return;
    closeLibraryPicker();
    if (newTab) {
      ipcSend({ type: "new_tab", url: item.url, open_cmd: false });
    } else {
      ipcSend({ type: "navigate", url: item.url });
    }
  }

  function deletePickedItem() {
    if (!state.picker) return;
    const item = state.picker.filtered[state.picker.cursor];
    if (!item) return;
    if (item.kind === "quickmark") {
      ipcSend({ type: "remove_quickmark", key: item.key });
    } else if (item.kind === "bookmark") {
      ipcSend({ type: "remove_bookmark", url: item.url });
    } else if (item.kind === "history") {
      ipcSend({ type: "remove_history", url: item.url });
    }
  }

  function renderPicker() {
    if (!hud || !state.picker) return;
    const list = state.picker.filtered;
    hud.pickerCount.textContent = `${list.length} items`;
    hud.pickerList.innerHTML = "";

    if (list.length === 0) {
      const empty = document.createElement("div");
      empty.className = "picker-empty";
      empty.textContent =
        state.picker.kind === "bookmarks"
          ? "No bookmarks yet. Press B to bookmark this page, m<key> for quickmark, or :import-chrome."
          : "No matching history entries.";
      hud.pickerList.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    list.slice(0, 120).forEach((item, idx) => {
      const row = document.createElement("div");
      row.className = idx === state.picker.cursor ? "picker-row selected" : "picker-row";

      const badge = document.createElement("span");
      badge.className =
        item.kind === "quickmark"
          ? "picker-badge picker-badge-qm"
          : item.kind === "history"
            ? "picker-badge picker-badge-hist"
            : "picker-badge";
      badge.textContent = item.badge || "";

      const meta = document.createElement("div");
      meta.className = "picker-meta";
      const title = document.createElement("div");
      title.className = "picker-title";
      title.textContent = item.title;
      const url = document.createElement("div");
      url.className = "picker-url";
      url.textContent = item.url;
      meta.appendChild(title);
      meta.appendChild(url);

      row.appendChild(badge);
      row.appendChild(meta);
      row.addEventListener("click", (ev) => {
        state.picker.cursor = idx;
        openPickedItem(ev.metaKey || ev.shiftKey);
      });
      frag.appendChild(row);
    });
    hud.pickerList.appendChild(frag);
    const active = hud.pickerList.children[state.picker.cursor];
    if (active) active.scrollIntoView({ block: "nearest" });
  }

  function yankUrl() {
    const url = window.location.href;
    ipcSend({ type: "copy_text", text: url });
    showToast(`Copied: ${url}`);
  }

  // -------------------- IN-PAGE FIND (PHASE 3) --------------------

  function ensureFindHighlightStyles() {
    if (document.querySelector("style[data-vim-browser-find]")) return;
    const style = document.createElement("style");
    style.setAttribute("data-vim-browser-find", "1");
    style.textContent = `
      ::highlight(vim-search) {
        background-color: rgba(250, 204, 21, 0.42);
        color: inherit;
      }
      ::highlight(vim-search-current) {
        background-color: rgba(249, 115, 22, 0.85);
        color: #111827;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function clearFindHighlights() {
    if (typeof CSS !== "undefined" && CSS.highlights) {
      CSS.highlights.delete("vim-search");
      CSS.highlights.delete("vim-search-current");
    }
    state.find.ranges = [];
    state.find.index = -1;
    renderFindIndicator();
  }

  function applyFindHighlights() {
    const { ranges, index } = state.find;
    if (typeof CSS !== "undefined" && CSS.highlights && typeof Highlight !== "undefined") {
      ensureFindHighlightStyles();
      if (ranges.length === 0) {
        CSS.highlights.delete("vim-search");
        CSS.highlights.delete("vim-search-current");
      } else {
        CSS.highlights.set("vim-search", new Highlight(...ranges));
        if (index >= 0 && index < ranges.length) {
          CSS.highlights.set("vim-search-current", new Highlight(ranges[index]));
        } else {
          CSS.highlights.delete("vim-search-current");
        }
      }
    }
    renderFindIndicator();
  }

  function scrollRangeIntoView(range) {
    if (!range) return;
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;
    const margin = 80;
    if (rect.top < margin || rect.bottom > window.innerHeight - margin) {
      const targetY = window.scrollY + rect.top - window.innerHeight * 0.35;
      window.scrollTo({ top: Math.max(0, targetY), behavior: "auto" });
      updateScrollIndicator();
    }
  }

  function runFind(query, jumpToFirst = true) {
    state.find.query = query;
    const needle = query.toLowerCase();
    if (!needle) {
      clearFindHighlights();
      return;
    }

    const ranges = [];
    const root = document.body || document.documentElement;
    if (!root) return;

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (hud && hud.host.contains(parent)) return NodeFilter.FILTER_REJECT;
        const tag = parent.tagName;
        if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEMPLATE") {
          return NodeFilter.FILTER_REJECT;
        }
        const style = window.getComputedStyle(parent);
        if (style.display === "none" || style.visibility === "hidden") {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    const MAX_MATCHES = 1000;
    let node;
    while ((node = walker.nextNode()) && ranges.length < MAX_MATCHES) {
      const text = node.nodeValue.toLowerCase();
      let pos = 0;
      while (ranges.length < MAX_MATCHES) {
        const idx = text.indexOf(needle, pos);
        if (idx === -1) break;
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + needle.length);
        const rect = range.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          ranges.push(range);
        }
        pos = idx + needle.length;
      }
    }

    state.find.ranges = ranges;
    if (ranges.length === 0) {
      state.find.index = -1;
      applyFindHighlights();
      return;
    }

    if (jumpToFirst) {
      // Pick first match at or below current viewport top.
      let bestIdx = 0;
      for (let i = 0; i < ranges.length; i++) {
        if (ranges[i].getBoundingClientRect().top >= 0) {
          bestIdx = i;
          break;
        }
      }
      state.find.index = bestIdx;
      scrollRangeIntoView(ranges[bestIdx]);
    } else {
      state.find.index = 0;
    }
    applyFindHighlights();
  }

  function stepFind(delta) {
    if (state.find.ranges.length === 0) {
      if (state.find.query) {
        runFind(state.find.query, true);
      } else {
        showToast("No active search (press /)");
      }
      return;
    }
    const len = state.find.ranges.length;
    state.find.index = (state.find.index + delta + len) % len;
    const range = state.find.ranges[state.find.index];
    scrollRangeIntoView(range);
    applyFindHighlights();
  }

  function renderFindIndicator() {
    if (!hud) return;
    if (state.find.query && (state.find.ranges.length > 0 || state.mode === MODES.FIND)) {
      const total = state.find.ranges.length;
      const cur = total > 0 ? state.find.index + 1 : 0;
      hud.findEl.textContent = `${cur}/${total}`;
      hud.findEl.style.display = "inline-block";
    } else {
      hud.findEl.style.display = "none";
    }
  }

  // -------------------- VISUAL / CARET MODE (PHASE 3) --------------------

  function findFirstVisibleTextNode() {
    const root = document.body || document.documentElement;
    if (!root) return null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (hud && hud.host.contains(parent)) return NodeFilter.FILTER_REJECT;
        const tag = parent.tagName;
        if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT") {
          return NodeFilter.FILTER_REJECT;
        }
        return isVisible(parent, 4) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      },
    });
    return walker.nextNode();
  }

  function enterVisualMode(lineMode = false) {
    const sel = window.getSelection();
    if (!sel) {
      showToast("Selection unavailable", 2000, true);
      return;
    }

    state.visual.lineMode = lineMode;

    // 1. Reuse active search match if present and nothing is selected.
    if (
      sel.isCollapsed &&
      state.find.ranges.length > 0 &&
      state.find.index >= 0 &&
      state.find.index < state.find.ranges.length
    ) {
      const matchRange = state.find.ranges[state.find.index];
      sel.removeAllRanges();
      sel.addRange(matchRange.cloneRange());
    } else if (sel.rangeCount === 0 || sel.isCollapsed) {
      // 2. Otherwise start at the first visible text node in the viewport.
      const textNode = findFirstVisibleTextNode();
      if (!textNode) {
        showToast("No visible text found");
        return;
      }
      const text = textNode.nodeValue || "";
      const startOffset = text.search(/\S/);
      const offset = startOffset === -1 ? 0 : startOffset;
      const range = document.createRange();
      range.setStart(textNode, offset);
      range.setEnd(textNode, Math.min(text.length, offset + 1));
      sel.removeAllRanges();
      sel.addRange(range);
      if (lineMode) {
        try {
          sel.modify("extend", "forward", "lineboundary");
        } catch (_) {}
      } else {
        try {
          sel.modify("extend", "forward", "word");
        } catch (_) {}
      }
    }

    setMode(MODES.VISUAL);
  }

  function exitVisualMode() {
    const sel = window.getSelection();
    if (sel) sel.removeAllRanges();
    state.visual.lineMode = false;
    resetBuffers();
    setMode(MODES.NORMAL);
  }

  function scrollSelectionFocusIntoView() {
    const sel = window.getSelection();
    if (!sel || !sel.focusNode) return;
    try {
      const range = document.createRange();
      range.setStart(sel.focusNode, sel.focusOffset);
      range.collapse(true);
      scrollRangeIntoView(range);
    } catch (_) {}
  }

  function handleVisualKey(e) {
    if (e.metaKey || e.altKey || e.ctrlKey) {
      if (e.ctrlKey && e.key === "[") {
        e.preventDefault();
        e.stopImmediatePropagation();
        exitVisualMode();
      }
      return;
    }

    const key = e.key;
    if (key === "Shift") return;

    e.preventDefault();
    e.stopImmediatePropagation();

    if (key === "Escape" || key === "v") {
      exitVisualMode();
      return;
    }

    if (/^[0-9]$/.test(key) && (key !== "0" || state.countBuffer !== "")) {
      state.countBuffer += key;
      scheduleBufferReset();
      renderBuffers();
      return;
    }

    const sel = window.getSelection();
    if (!sel) {
      exitVisualMode();
      return;
    }

    const count = consumeCount(1);
    resetBuffers();

    const extend = (direction, granularity) => {
      for (let i = 0; i < count; i++) {
        sel.modify("extend", direction, granularity);
      }
      scrollSelectionFocusIntoView();
    };

    switch (key) {
      case "l":
        extend("forward", "character");
        break;
      case "h":
        extend("backward", "character");
        break;
      case "j":
        extend("forward", "line");
        break;
      case "k":
        extend("backward", "line");
        break;
      case "w":
      case "e":
        extend("forward", "word");
        break;
      case "b":
        extend("backward", "word");
        break;
      case "$":
        extend("forward", "lineboundary");
        break;
      case "0":
      case "^":
        extend("backward", "lineboundary");
        break;
      case "o": {
        // Swap anchor and focus ends of selection.
        const { anchorNode, anchorOffset, focusNode, focusOffset } = sel;
        if (anchorNode && focusNode) {
          sel.setBaseAndExtent(focusNode, focusOffset, anchorNode, anchorOffset);
        }
        break;
      }
      case "y": {
        const text = sel.toString();
        exitVisualMode();
        if (text) {
          ipcSend({ type: "copy_text", text });
          showToast(`Copied ${text.length} chars`);
        } else {
          showToast("Empty selection");
        }
        break;
      }
      default:
        break;
    }
  }

  // -------------------- HINTS ENGINE (PHASE 2 + NEW TAB) --------------------

  function generateHintCodes(count) {
    if (count <= 0) return [];
    const chars = HINT_ALPHABET.split("");
    const codes = chars.slice();
    while (codes.length < count) {
      const prefix = codes.shift();
      for (const c of chars) {
        codes.push(prefix + c);
      }
    }
    return codes.slice(0, count);
  }

  function extractBgImageUrl(el) {
    const bg = window.getComputedStyle(el).backgroundImage;
    if (!bg || bg === "none") return null;
    const match = bg.match(/url\(["']?([^"')]+)["']?\)/);
    if (!match || !match[1]) return null;
    try {
      return new URL(match[1], window.location.href).href;
    } catch (_) {
      return match[1];
    }
  }

  function getHintAnchorRect(el) {
    const off = el.__vimOffset;
    let r = el.getBoundingClientRect();
    if (el.tagName === "A") {
      const heading = el.querySelector("h1, h2, h3, h4");
      if (heading && isVisible(heading, 4)) {
        r = heading.getBoundingClientRect();
      }
    }
    if (!off) return r;
    return {
      left: r.left + off.x,
      top: r.top + off.y,
      right: r.right + off.x,
      bottom: r.bottom + off.y,
      width: r.width,
      height: r.height,
    };
  }

  function collectClickableTargets() {
    const selector = [
      "a[href]",
      "button:not([disabled])",
      'input:not([type="hidden"]):not([disabled])',
      "textarea:not([disabled])",
      "select:not([disabled])",
      "summary",
      "label[for]",
      '[role="button"]',
      '[role="link"]',
      '[role="tab"]',
      '[role="menuitem"]',
      "[onclick]",
      '[tabindex]:not([tabindex="-1"])',
    ].join(",");

    const nodes = queryAllDeep(selector);

    // Also include non-semantic clickable buttons (e.g. <div style="cursor:pointer">)
    // inside Shadow DOMs and dialogs (cookie banners like AdOpt / OneTrust / chat modals).
    const modalCandidates = queryAllDeep(
      'dialog div, dialog span, [role="dialog"] div, [role="dialog"] span'
    );
    for (const el of modalCandidates) {
      if (el.children.length === 0 && (el.textContent || "").trim().length > 0) {
        if (window.getComputedStyle(el).cursor === "pointer") {
          nodes.push(el);
        }
      }
    }
    for (const host of document.querySelectorAll("*")) {
      if (hud && host === hud.host) continue;
      const sr = host.shadowRoot || trackedShadowRoots.get(host);
      if (!sr) continue;
      for (const el of sr.querySelectorAll("div, span")) {
        if (el.children.length <= 1 && (el.textContent || "").trim().length > 0) {
          if (window.getComputedStyle(el).cursor === "pointer") {
            nodes.push(el);
          }
        }
      }
    }

    const seen = [];
    const targets = [];

    for (const el of nodes) {
      if (hud && el === hud.host) continue;
      if (!isVisible(el, 4)) continue;
      const rect = getHintAnchorRect(el);

      const duplicate = seen.some(
        (r) =>
          Math.abs(r.left - rect.left) < 4 &&
          Math.abs(r.top - rect.top) < 4 &&
          Math.abs(r.width - rect.width) < 8 &&
          Math.abs(r.height - rect.height) < 8
      );
      if (duplicate) continue;

      seen.push(rect);
      targets.push({ el, rect, meta: { kind: "click" } });
    }
    return targets;
  }

  function collectLinkTargets() {
    const nodes = queryAllDeep("a[href]");
    const targets = [];
    for (const el of nodes) {
      if (hud && el === hud.host) continue;
      if (!isVisible(el, 4)) continue;
      const href = el.href;
      if (!href || href.startsWith("javascript:")) continue;
      targets.push({ el, rect: getHintAnchorRect(el), meta: { kind: "link", url: href } });
    }
    return targets;
  }

  function collectImageTargets() {
    const targets = [];
    const seenRects = [];

    const addIfUnique = (el, rect, meta) => {
      const duplicate = seenRects.some(
        (r) =>
          Math.abs(r.left - rect.left) < 6 &&
          Math.abs(r.top - rect.top) < 6 &&
          Math.abs(r.width - rect.width) < 10 &&
          Math.abs(r.height - rect.height) < 10
      );
      if (duplicate) return;
      seenRects.push(rect);
      targets.push({ el, rect, meta });
    };

    for (const img of queryAllDeep("img")) {
      if (!isVisible(img, 20)) continue;
      const src = img.currentSrc || img.src;
      if (!src) continue;
      addIfUnique(img, img.getBoundingClientRect(), { kind: "img", url: src });
    }

    for (const svg of queryAllDeep("svg")) {
      if (hud && hud.host.contains(svg)) continue;
      if (!isVisible(svg, 28)) continue;
      addIfUnique(svg, svg.getBoundingClientRect(), { kind: "svg" });
    }

    const all = queryAllDeep("div, figure, section, article, span, a, picture");
    for (const el of all) {
      if (hud && el === hud.host) continue;
      if (!isVisible(el, 40)) continue;
      const url = extractBgImageUrl(el);
      if (!url) continue;
      addIfUnique(el, el.getBoundingClientRect(), { kind: "bg", url });
    }

    return targets;
  }

  function collectInspectableTargets() {
    const selector = [
      "h1, h2, h3, h4, h5, h6",
      "p, li, blockquote, pre, code, table",
      "a[href], button, input, textarea, select, form",
      "img, svg, video, canvas, iframe",
      "header, nav, main, section, article, aside, footer",
      "div[id], div[class]",
    ].join(",");

    const nodes = queryAllDeep(selector);
    const seen = [];
    const targets = [];

    for (const el of nodes) {
      if (hud && (el === hud.host || hud.host.contains(el))) continue;
      if (el.tagName && el.tagName.toLowerCase() === "vim-browser-inspector") continue;
      if (!isVisible(el, 12)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width >= window.innerWidth * 0.98 && rect.height >= window.innerHeight * 0.98) {
        continue;
      }

      const duplicate = seen.some(
        (r) =>
          Math.abs(r.left - rect.left) < 10 &&
          Math.abs(r.top - rect.top) < 10 &&
          Math.abs(r.width - rect.width) < 16 &&
          Math.abs(r.height - rect.height) < 16
      );
      if (duplicate) continue;

      seen.push(rect);
      targets.push({ el, rect, meta: { kind: "inspect" } });
      if (targets.length >= 160) break;
    }
    return targets;
  }

  function svgToPngDataUrl(svgEl) {
    return new Promise((resolve, reject) => {
      try {
        const rect = svgEl.getBoundingClientRect();
        const width = Math.max(1, Math.round(rect.width));
        const height = Math.max(1, Math.round(rect.height));

        const clone = svgEl.cloneNode(true);
        if (!clone.getAttribute("xmlns")) {
          clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
        }
        clone.setAttribute("width", String(width));
        clone.setAttribute("height", String(height));

        const xml = new XMLSerializer().serializeToString(clone);
        const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`;

        const img = new Image();
        img.onload = () => {
          const scale = Math.min(window.devicePixelRatio || 2, 2);
          const canvas = document.createElement("canvas");
          canvas.width = Math.round(width * scale);
          canvas.height = Math.round(height * scale);
          const ctx = canvas.getContext("2d");
          ctx.scale(scale, scale);
          ctx.drawImage(img, 0, 0, width, height);
          resolve(canvas.toDataURL("image/png"));
        };
        img.onerror = () => reject(new Error("SVG rasterization failed"));
        img.src = svgDataUrl;
      } catch (err) {
        reject(err);
      }
    });
  }

  function blobImgToPngDataUrl(imgEl) {
    const width = imgEl.naturalWidth || Math.round(imgEl.getBoundingClientRect().width);
    const height = imgEl.naturalHeight || Math.round(imgEl.getBoundingClientRect().height);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, width);
    canvas.height = Math.max(1, height);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(imgEl, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png");
  }

  function executeHintTarget(action, item) {
    const { el, meta } = item;

    if (action === "inspect_pick") {
      const cb = state.inspectPickCb;
      state.inspectPickCb = null;
      if (cb) cb(el);
      else if (window.__VIM_INSPECTOR__) window.__VIM_INSPECTOR__.open(el);
      return;
    }

    if (action === "click") {
      if (isEditable(el)) {
        state.allowInsert = true;
        el.focus();
        setMode(MODES.INSERT);
        return;
      }
      const link = el.closest ? el.closest("a[href]") : null;
      if (link && link.target === "_blank" && link.href && !link.href.startsWith("javascript:")) {
        ipcSend({ type: "new_tab", url: link.href });
        return;
      }
      el.focus && el.focus();
      el.click();
      return;
    }

    if (action === "open_new_tab") {
      ipcSend({ type: "new_tab", url: meta.url });
      return;
    }

    if (action === "copy_link_url") {
      ipcSend({ type: "copy_text", text: meta.url });
      showToast(`Copied link: ${meta.url}`);
      return;
    }

    if (action === "open_image") {
      if (meta.kind === "svg") {
        const clone = el.cloneNode(true);
        if (!clone.getAttribute("xmlns")) {
          clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
        }
        const xml = new XMLSerializer().serializeToString(clone);
        const svgUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`;
        const html = `<!doctype html><html><head><title>SVG Image</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f1117;}img{max-width:95vw;max-height:90vh;}</style></head><body><img src="${svgUrl}"/></body></html>`;
        window.location.href = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
        return;
      }
      if (meta.url.startsWith("http://") || meta.url.startsWith("https://")) {
        ipcSend({ type: "navigate", url: meta.url });
      } else {
        window.location.href = meta.url;
      }
      return;
    }

    if (action === "copy_image_url") {
      if (meta.kind === "svg" || !meta.url) {
        showToast("Inline SVG has no URL (use yi to copy image)", 2600, true);
        return;
      }
      ipcSend({ type: "copy_text", text: meta.url });
      showToast(`Copied image URL: ${meta.url}`);
      return;
    }

    if (action === "copy_image") {
      showToast("Copying image...", 1500);
      if (meta.kind === "svg") {
        svgToPngDataUrl(el)
          .then((dataUrl) => ipcSend({ type: "copy_image_base64", data_url: dataUrl }))
          .catch((err) => showToast(`Copy SVG failed: ${err.message}`, 3000, true));
        return;
      }

      const url = meta.url;
      if (url.startsWith("data:")) {
        ipcSend({ type: "copy_image_base64", data_url: url });
        return;
      }
      if (url.startsWith("blob:")) {
        try {
          const dataUrl = blobImgToPngDataUrl(el);
          ipcSend({ type: "copy_image_base64", data_url: dataUrl });
        } catch (err) {
          showToast(`Copy blob image failed: ${err.message}`, 3000, true);
        }
        return;
      }
      ipcSend({ type: "copy_image", url, referer: window.location.href });
    }
  }

  function startHints(action) {
    if (!hud) mountHud();
    toggleHelp(false);
    cancelHints(false);

    let rawTargets = [];
    if (action === "click") rawTargets = collectClickableTargets();
    else if (action === "copy_link_url" || action === "open_new_tab") rawTargets = collectLinkTargets();
    else if (action === "inspect_pick") rawTargets = collectInspectableTargets();
    else rawTargets = collectImageTargets();

    if (rawTargets.length === 0) {
      const label =
        action === "click"
          ? "clickable elements"
          : action === "copy_link_url" || action === "open_new_tab"
            ? "links"
            : action === "inspect_pick"
              ? "inspectable elements"
              : "images";
      showToast(`No visible ${label} found`);
      if (action === "inspect_pick" && state.inspectPickCb) {
        const cb = state.inspectPickCb;
        state.inspectPickCb = null;
        cb(null);
      }
      return;
    }

    const codes = generateHintCodes(rawTargets.length);
    const isImageAction =
      action === "copy_image" ||
      action === "open_image" ||
      action === "copy_image_url" ||
      action === "inspect_pick";

    const frag = document.createDocumentFragment();
    const items = rawTargets.map((target, idx) => {
      const code = codes[idx];
      const { rect } = target;

      let boxEl = null;
      if (isImageAction) {
        boxEl = document.createElement("div");
        boxEl.className = "hint-box";
        boxEl.style.left = `${Math.max(0, rect.left)}px`;
        boxEl.style.top = `${Math.max(0, rect.top)}px`;
        boxEl.style.width = `${rect.width}px`;
        boxEl.style.height = `${rect.height}px`;
        frag.appendChild(boxEl);
      }

      const badgeEl = document.createElement("div");
      badgeEl.className = isImageAction ? "hint-badge hint-badge-img" : "hint-badge";
      badgeEl.style.left = `${Math.max(2, Math.min(window.innerWidth - 36, rect.left))}px`;
      badgeEl.style.top = `${Math.max(2, Math.min(window.innerHeight - 48, rect.top))}px`;
      badgeEl.textContent = code.toUpperCase();
      frag.appendChild(badgeEl);

      return { code, el: target.el, rect, badgeEl, boxEl, meta: target.meta };
    });

    hud.hintsLayer.innerHTML = "";
    hud.hintsLayer.appendChild(frag);
    hud.hintsLayer.style.display = "block";
    try {
      if (typeof hud.host.showPopover === "function") {
        if (hud.host.matches(":popover-open")) hud.host.hidePopover();
        hud.host.showPopover();
      }
    } catch (_) {}

    state.hints = { action, typed: "", items };
    setMode(MODES.HINTS);
  }

  function updateHintsFilter() {
    if (!state.hints) return;
    const { typed, items, action } = state.hints;
    let exactMatch = null;
    let visibleCount = 0;

    for (const item of items) {
      const matches = item.code.startsWith(typed);
      item.badgeEl.style.display = matches ? "block" : "none";
      if (item.boxEl) item.boxEl.style.display = matches ? "block" : "none";

      if (matches) {
        visibleCount++;
        const matchedPart = item.code.slice(0, typed.length).toUpperCase();
        const restPart = item.code.slice(typed.length).toUpperCase();
        item.badgeEl.innerHTML = `<span class="hint-matched">${matchedPart}</span>${restPart}`;
        if (item.code === typed) {
          exactMatch = item;
        }
      }
    }

    renderBuffers();

    if (exactMatch) {
      cancelHints(true);
      executeHintTarget(action, exactMatch);
    } else if (visibleCount === 0) {
      cancelHints(true);
    }
  }

  function cancelHints(returnToNormal = true) {
    const wasInspectPick = state.hints && state.hints.action === "inspect_pick";
    if (hud && hud.hintsLayer) {
      hud.hintsLayer.innerHTML = "";
      hud.hintsLayer.style.display = "none";
    }
    state.hints = null;
    if (returnToNormal && state.mode === MODES.HINTS) {
      setMode(MODES.NORMAL);
    }
    if (wasInspectPick && returnToNormal && state.inspectPickCb) {
      const cb = state.inspectPickCb;
      state.inspectPickCb = null;
      cb(null);
    }
  }

  function handleHintsKey(e) {
    e.preventDefault();
    e.stopImmediatePropagation();

    if (e.key === "Escape" || (e.ctrlKey && e.key === "[")) {
      cancelHints(true);
      return;
    }

    if (e.key === "Backspace") {
      if (state.hints.typed.length > 0) {
        state.hints.typed = state.hints.typed.slice(0, -1);
        updateHintsFilter();
      } else {
        cancelHints(true);
      }
      return;
    }

    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const ch = e.key.toLowerCase();
    if (ch.length === 1 && HINT_ALPHABET.includes(ch)) {
      state.hints.typed += ch;
      updateHintsFilter();
    }
  }

  // -------------------- COMMANDS & NORMAL MODE --------------------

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
      e.preventDefault();
      e.stopImmediatePropagation();
      toggleHelp(false);
      clearFindHighlights();
      state.find.query = "";
      resetBuffers();
      const active = getDeepActiveElement();
      if (active && typeof active.blur === "function" && active !== document.body) {
        active.blur();
      }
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
      } else {
        showToast(`Unbound: ${seq}`, 1200);
      }
      return;
    }

    if (key === "g" || key === "y" || key === "m" || key === "'" || key === '"') {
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
        ipcSend({ type: "prev_tab" });
        break;
      case "K":
        e.preventDefault();
        e.stopImmediatePropagation();
        resetBuffers();
        ipcSend({ type: "next_tab" });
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
    }

    // Global macOS shortcuts that work in every mode.
    if (e.metaKey && !e.altKey && !e.ctrlKey) {
      if (e.key === ",") {
        e.preventDefault();
        e.stopImmediatePropagation();
        ipcSend({ type: "open_settings" });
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

    if (state.mode === MODES.PICKER) {
      return;
    }

    if (state.helpOpen && hud && document.activeElement === hud.host) {
      // Allow typing directly inside the Help modal's `/` search input.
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
    if (isEditable(active)) {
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
          state.allowInsert = false;
          if (typeof active.blur === "function") active.blur();
          setMode(MODES.NORMAL);
        }
        return;
      }
    } else if (state.mode === MODES.INSERT) {
      state.allowInsert = false;
      setMode(MODES.NORMAL);
    }

    handleNormalKey(e);
  }

  function updateScrollIndicator() {
    if (!hud) return;
    const root = document.scrollingElement || document.documentElement;
    if (!root) {
      hud.scrollEl.textContent = "ALL";
      return;
    }
    const maxScroll = root.scrollHeight - window.innerHeight;
    if (maxScroll <= 1) {
      hud.scrollEl.textContent = "ALL";
    } else if (root.scrollTop <= 1) {
      hud.scrollEl.textContent = "TOP";
    } else if (root.scrollTop >= maxScroll - 1) {
      hud.scrollEl.textContent = "BOT";
    } else {
      const pct = Math.round((root.scrollTop / maxScroll) * 100);
      hud.scrollEl.textContent = `${pct}%`;
    }
  }

  function renderBuffers() {
    if (!hud) return;
    if (state.mode === MODES.HINTS && state.hints) {
      hud.keysEl.textContent = state.hints.typed.toUpperCase();
    } else {
      hud.keysEl.textContent = state.countBuffer + state.keyBuffer;
    }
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
    if (state.mode === MODES.HINTS && state.hints) {
      hud.modeEl.textContent = HINT_ACTION_LABELS[state.hints.action] || "HINTS";
    } else if (state.mode === MODES.VISUAL && state.visual.lineMode) {
      hud.modeEl.textContent = "V-LINE";
    } else {
      hud.modeEl.textContent = state.mode;
    }
    hud.modeEl.dataset.mode = state.mode;
    hud.urlEl.textContent = window.location.href;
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

  function mountHud() {
    if (hud && hud.host && document.documentElement && document.documentElement.contains(hud.host)) {
      return;
    }
    if (!document.documentElement) return;

    const host = document.createElement("vim-browser-hud");
    host.setAttribute("popover", "manual");
    host.style.cssText =
      "all: initial; position: fixed; inset: 0; width: 100vw; height: 100vh; margin: 0; padding: 0; border: none; background: transparent; overflow: visible; z-index: 2147483647; pointer-events: none;";
    const shadow = host.attachShadow({ mode: "closed" });

    shadow.innerHTML = `
      <style>
        *, *::before, *::after {
          box-sizing: border-box;
          font-family: "JetBrains Mono", "JetBrainsMono Nerd Font", "SF Mono", ui-monospace, Menlo, Monaco, Consolas, monospace;
          -webkit-font-smoothing: antialiased;
          -moz-osx-font-smoothing: grayscale;
        }
        .hud-root {
          font-size: 12px;
          line-height: 1.4;
          color: #e5e7eb;
        }
        .hints-layer {
          display: none;
          position: fixed;
          inset: 0;
          pointer-events: none;
        }
        .hint-box {
          position: fixed;
          border: 2px solid rgba(56, 189, 248, 0.85);
          background: rgba(56, 189, 248, 0.08);
          border-radius: 3px;
          pointer-events: none;
        }
        .hint-badge {
          position: fixed;
          background: #facc15;
          color: #111827;
          border: 1px solid #a16207;
          border-radius: 3px;
          padding: 1px 5px;
          font-size: 11px;
          font-weight: 700;
          line-height: 1.25;
          letter-spacing: 0.03em;
          box-shadow: 0 2px 6px rgba(0, 0, 0, 0.45);
          pointer-events: none;
        }
        .hint-badge-img {
          background: #38bdf8;
          color: #082f49;
          border-color: #0284c7;
        }
        .hint-matched {
          opacity: 0.38;
        }
        .dock {
          position: fixed;
          left: 0;
          right: 0;
          bottom: 0;
          display: flex;
          flex-direction: column;
          pointer-events: none;
        }
        .tab-strip {
          display: none;
          pointer-events: auto;
          align-items: center;
          gap: 4px;
          height: 24px;
          padding: 0 8px;
          background: rgba(11, 13, 18, 0.96);
          border-top: 1px solid #232834;
          overflow-x: auto;
          scrollbar-width: none;
          user-select: none;
        }
        .tab-strip::-webkit-scrollbar { display: none; }
        .tab-item {
          appearance: none;
          border: 1px solid transparent;
          background: transparent;
          color: #9ca3af;
          font: inherit;
          font-size: 11px;
          padding: 2px 8px;
          border-radius: 3px;
          max-width: 210px;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          cursor: pointer;
          flex-shrink: 0;
        }
        .tab-item:hover {
          color: #e5e7eb;
          background: rgba(255, 255, 255, 0.06);
        }
        .tab-active {
          color: #f9fafb;
          background: #1f2937;
          border-color: #374151;
          font-weight: 600;
        }
        .bar {
          pointer-events: auto;
          display: flex;
          align-items: center;
          gap: 10px;
          height: 28px;
          padding: 0 10px;
          background: rgba(13, 17, 26, 0.97);
          border-top: 1px solid #1e2636;
          user-select: none;
        }
        .mode {
          font-size: 11px;
          font-weight: 700;
          letter-spacing: 0.05em;
          padding: 3px 7px;
          border-radius: 3px;
          line-height: 1;
          flex-shrink: 0;
        }
        .mode[data-mode="NORMAL"] { background: #059669; color: #ecfdf5; }
        .mode[data-mode="INSERT"] { background: #b45309; color: #fffbeb; }
        .mode[data-mode="COMMAND"] { background: #0284c7; color: #f0f9ff; }
        .mode[data-mode="HINTS"] { background: #10b981; color: #052e16; }
        .mode[data-mode="FIND"] { background: #0e7490; color: #ecfeff; }
        .mode[data-mode="VISUAL"] { background: #be185d; color: #fdf2f8; }
        .mode[data-mode="INSPECT"] { background: #14b8a6; color: #042f2e; }
        .mode[data-mode="PICKER"] { background: #0284c7; color: #f0f9ff; }
        .picker-wrap {
          display: none;
          pointer-events: auto;
          position: fixed;
          inset: 0;
          background: rgba(9, 12, 18, 0.62);
          align-items: flex-start;
          justify-content: center;
          padding-top: 10vh;
        }
        .picker-box {
          width: min(680px, 88vw);
          max-height: 70vh;
          background: #0d111a;
          border: 1px solid #26354d;
          border-radius: 10px;
          display: flex;
          flex-direction: column;
          overflow: hidden;
          box-shadow: 0 20px 56px rgba(0, 0, 0, 0.72);
        }
        .picker-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 10px 14px;
          background: #101521;
          border-bottom: 1px solid #1e2738;
        }
        .picker-title-head {
          font-size: 11px;
          font-weight: 700;
          color: #34d399;
          letter-spacing: 0.05em;
        }
        .picker-count {
          font-size: 11px;
          color: #64748b;
        }
        .picker-input-wrap {
          display: flex;
          align-items: center;
          gap: 8px;
          padding: 9px 14px;
          background: #090c12;
          border-bottom: 1px solid #1e2738;
        }
        .picker-prefix {
          color: #38bdf8;
          font-weight: 700;
        }
        .picker-input {
          flex: 1;
          background: transparent;
          border: none;
          outline: none;
          color: #f9fafb;
          font: inherit;
          font-size: 13px;
        }
        .picker-list {
          flex: 1;
          min-height: 0;
          overflow-y: auto;
          padding: 6px;
        }
        .picker-row {
          display: flex;
          align-items: center;
          gap: 10px;
          padding: 7px 10px;
          border-radius: 6px;
          cursor: pointer;
          border: 1px solid transparent;
        }
        .picker-row:hover {
          background: rgba(255, 255, 255, 0.04);
        }
        .picker-row.selected {
          background: rgba(16, 185, 129, 0.16);
          border-color: rgba(52, 211, 153, 0.55);
        }
        .picker-badge {
          font-size: 10px;
          font-weight: 700;
          padding: 2px 6px;
          border-radius: 4px;
          background: #182233;
          color: #93c5fd;
          max-width: 110px;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          flex-shrink: 0;
        }
        .picker-badge-qm {
          background: #064e3b;
          color: #34d399;
        }
        .picker-badge-hist {
          background: #16222c;
          color: #38bdf8;
        }
        .picker-meta {
          flex: 1;
          min-width: 0;
        }
        .picker-title {
          font-size: 12px;
          color: #f3f4f6;
          font-weight: 500;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .picker-url {
          font-size: 10px;
          color: #64748b;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          margin-top: 1px;
        }
        .picker-empty {
          padding: 20px 14px;
          text-align: center;
          color: #64748b;
          font-size: 12px;
        }
        .picker-foot {
          display: flex;
          justify-content: space-between;
          padding: 7px 14px;
          background: #101521;
          border-top: 1px solid #1e2738;
          font-size: 10px;
          color: #64748b;
        }
        .picker-foot kbd {
          color: #34d399;
          font-family: inherit;
          font-weight: 600;
        }
        .tab-count {
          display: none;
          color: #34d399;
          font-size: 11px;
          font-weight: 600;
          flex-shrink: 0;
        }
        .url {
          flex: 1;
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          color: #94a3b8;
        }
        .cmd-wrap {
          display: none;
          flex: 1;
          align-items: center;
          gap: 4px;
          min-width: 0;
        }
        .cmd-prefix {
          color: #34d399;
          font-weight: 700;
        }
        .cmd-prefix[data-mode="FIND"] {
          color: #38bdf8;
        }
        .cmd-input {
          flex: 1;
          min-width: 0;
          background: transparent;
          border: none;
          outline: none;
          color: #f9fafb;
          font: inherit;
          padding: 0;
        }
        .toast {
          display: none;
          color: #34d399;
          max-width: 42vw;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          flex-shrink: 0;
        }
        .toast[data-error="true"] {
          color: #f87171;
        }
        .find-count {
          display: none;
          color: #22d3ee;
          font-size: 11px;
          flex-shrink: 0;
        }
        .keys {
          color: #fbbf24;
          min-width: 24px;
          text-align: right;
          flex-shrink: 0;
        }
        .scroll {
          color: #9ca3af;
          min-width: 36px;
          text-align: right;
          flex-shrink: 0;
        }
        .help {
          display: none;
          flex-direction: column;
          pointer-events: auto;
          position: fixed;
          right: 14px;
          bottom: 42px;
          width: 520px;
          max-height: 75vh;
          background: #0d111a;
          border: 1px solid #233044;
          border-radius: 8px;
          color: #e5e7eb;
          box-shadow: 0 16px 42px rgba(0, 0, 0, 0.72);
          overflow: hidden;
        }
        .help-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 12px 16px 8px 16px;
          border-bottom: 1px solid #1b2333;
          flex-shrink: 0;
        }
        .help h3 {
          margin: 0;
          font-size: 12px;
          font-weight: 700;
          color: #34d399;
          letter-spacing: 0.05em;
        }
        .help-hint {
          font-size: 10px;
          color: #64748b;
        }
        .help-body {
          flex: 1;
          min-height: 0;
          overflow-y: auto;
          padding: 10px 16px;
        }
        .help table {
          width: 100%;
          border-collapse: collapse;
          font-size: 12px;
          line-height: 1.5;
        }
        .help td {
          padding: 4px 0;
          vertical-align: top;
        }
        .help td:first-child {
          width: 172px;
          padding-right: 18px;
          color: #38bdf8;
          font-weight: 600;
          white-space: nowrap;
        }
        .help td:last-child {
          color: #d1d5db;
        }
        .help-empty {
          display: none;
          padding: 14px 0;
          text-align: center;
          color: #64748b;
          font-size: 11px;
        }
        .help-search-wrap {
          display: flex;
          align-items: center;
          gap: 6px;
          padding: 8px 12px;
          background: #090c12;
          border-top: 1px solid #1e2738;
          flex-shrink: 0;
        }
        .help-search-prefix {
          color: #34d399;
          font-weight: 700;
        }
        .help-search {
          flex: 1;
          background: transparent;
          border: none;
          outline: none;
          color: #f9fafb;
          font: inherit;
          font-size: 12px;
        }
      </style>
      <div class="hud-root">
        <div class="hints-layer" id="hintsLayer"></div>
        <div class="picker-wrap" id="pickerWrap">
          <div class="picker-box">
            <div class="picker-head">
              <span class="picker-title-head" id="pickerTitle">BOOKMARKS</span>
              <span class="picker-count" id="pickerCount">0 items</span>
            </div>
            <div class="picker-input-wrap">
              <span class="picker-prefix">&gt;</span>
              <input class="picker-input" id="pickerInput" type="text" spellcheck="false" autocomplete="off" />
            </div>
            <div class="picker-list" id="pickerList"></div>
            <div class="picker-foot">
              <span><kbd>Enter</kbd> open · <kbd>Shift+Enter</kbd> new tab · <kbd>Ctrl+d</kbd> delete</span>
              <span><kbd>Ctrl+n/p</kbd> or <kbd>↑/↓</kbd> move · <kbd>Esc</kbd> close</span>
            </div>
          </div>
        </div>
        <div class="help" id="help">
          <div class="help-head">
            <h3>VIM-BROWSER — KEYBINDINGS</h3>
            <span class="help-hint">/ search · Esc close</span>
          </div>
          <div class="help-body" id="helpBody">
            <table id="helpTable">
              <tr><td>f / F</td><td>Hint click / open link in new tab</td></tr>
              <tr><td>yi / I / yI</td><td>Copy image / open image / copy image URL</td></tr>
              <tr><td>yl / yy</td><td>Copy link URL / copy current page URL</td></tr>
              <tr><td>Ctrl-h / Ctrl-l</td><td>Focus left tab sidebar / back to page</td></tr>
              <tr><td>Ctrl-j / Ctrl-k</td><td>Focus bottom Inspector / back up to page</td></tr>
              <tr><td>Ctrl-b / :sb</td><td>Toggle left tab sidebar</td></tr>
              <tr><td>&lt; / &gt; / =</td><td>Resize sidebar or Inspector (shrink / grow / reset)</td></tr>
              <tr><td>gm / :stats</td><td>Open System Monitor (RAM/CPU per tab)</td></tr>
              <tr><td>g, / Cmd+, / :config</td><td>Open Settings (search engine, homepage, Chrome import)</td></tr>
              <tr><td>b / B / gh</td><td>Bookmarks picker / bookmark page / history picker</td></tr>
              <tr><td>m&lt;k&gt; / '&lt;k&gt; / "&lt;k&gt;</td><td>Set quickmark / jump / jump in new tab</td></tr>
              <tr><td>:import-chrome</td><td>Import bookmarks from Google Chrome</td></tr>
              <tr><td>gD / :net / :con</td><td>Open Inspector (or directly Network/Console)</td></tr>
              <tr><td>gP / :pick</td><td>Inspect any element via hints</td></tr>
              <tr><td>t / x / X</td><td>New tab / close tab / reopen closed tab</td></tr>
              <tr><td>J / K (gT/gt)</td><td>Prev / next tab (in sidebar: reorder tabs)</td></tr>
              <tr><td>/  n  N</td><td>Find in page / next / prev match</td></tr>
              <tr><td>v / V</td><td>Visual mode (h/j/k/l/w/b/$/0/o, y=copy)</td></tr>
              <tr><td>j / k / h / l</td><td>Scroll (supports count, e.g. 5j)</td></tr>
              <tr><td>d / u / gg / G</td><td>Half-page down/up / top / bottom</td></tr>
              <tr><td>H / Ctrl-o</td><td>History back (also Cmd+[)</td></tr>
              <tr><td>L / Ctrl-i</td><td>History forward (also Cmd+])</td></tr>
              <tr><td>r / o / O / :</td><td>Reload / open / edit URL / command bar</td></tr>
              <tr><td>gi / Esc / ?</td><td>Focus input / NORMAL mode / toggle help</td></tr>
            </table>
            <div class="help-empty" id="helpEmpty">No matching keybindings</div>
          </div>
          <div class="help-search-wrap">
            <span class="help-search-prefix">/</span>
            <input class="help-search" id="helpSearch" type="text" placeholder="Press / to search commands..." spellcheck="false" autocomplete="off" />
          </div>
        </div>
        <div class="dock">
          <div class="tab-strip" id="tabStrip"></div>
          <div class="bar">
            <span class="mode" id="mode" data-mode="NORMAL">NORMAL</span>
            <span class="tab-count" id="tabCount"></span>
            <span class="url" id="url"></span>
            <div class="cmd-wrap" id="cmdWrap">
              <span class="cmd-prefix" id="cmdPrefix">:</span>
              <input class="cmd-input" id="cmdInput" type="text" spellcheck="false" autocomplete="off" />
            </div>
            <span class="toast" id="toast"></span>
            <span class="find-count" id="findCount"></span>
            <span class="keys" id="keys"></span>
            <span class="scroll" id="scroll">TOP</span>
          </div>
        </div>
      </div>
    `;

    const pickerWrap = shadow.getElementById("pickerWrap");
    const pickerInput = shadow.getElementById("pickerInput");
    pickerWrap.addEventListener("click", (e) => {
      if (e.target === pickerWrap) closeLibraryPicker();
    });
    pickerInput.addEventListener("input", () => {
      filterPicker(pickerInput.value);
    });
    pickerInput.addEventListener("keydown", (e) => {
      e.stopImmediatePropagation();
      if (e.key === "Escape" || (e.ctrlKey && e.key === "[")) {
        e.preventDefault();
        closeLibraryPicker();
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        openPickedItem(e.shiftKey || e.metaKey || e.ctrlKey);
        return;
      }
      if (e.key === "ArrowDown" || (e.ctrlKey && (e.key === "n" || e.key === "j")) || (e.key === "Tab" && !e.shiftKey)) {
        e.preventDefault();
        if (state.picker && state.picker.filtered.length > 0) {
          state.picker.cursor = (state.picker.cursor + 1) % state.picker.filtered.length;
          renderPicker();
        }
        return;
      }
      if (e.key === "ArrowUp" || (e.ctrlKey && (e.key === "p" || e.key === "k")) || (e.key === "Tab" && e.shiftKey)) {
        e.preventDefault();
        if (state.picker && state.picker.filtered.length > 0) {
          state.picker.cursor =
            (state.picker.cursor - 1 + state.picker.filtered.length) % state.picker.filtered.length;
          renderPicker();
        }
        return;
      }
      if (e.ctrlKey && (e.key === "d" || e.key === "D")) {
        e.preventDefault();
        deletePickedItem();
      }
    });

    const helpSearch = shadow.getElementById("helpSearch");
    helpSearch.addEventListener("input", () => {
      filterHelpRows(helpSearch.value);
    });
    helpSearch.addEventListener("keydown", (e) => {
      e.stopImmediatePropagation();
      if (e.key === "Escape" || (e.ctrlKey && e.key === "[")) {
        e.preventDefault();
        if (helpSearch.value) {
          helpSearch.value = "";
          filterHelpRows("");
          helpSearch.blur();
        } else {
          helpSearch.blur();
          toggleHelp(false);
        }
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        helpSearch.blur();
      }
    });

    const cmdInput = shadow.getElementById("cmdInput");

    cmdInput.addEventListener("blur", () => {
      if (state.mode !== MODES.COMMAND && state.mode !== MODES.FIND) return;
      // Guard against pages (like DuckDuckGo) auto-focusing their search input right after
      // a new tab opens `:open `. Reclaim focus briefly; otherwise close the prompt cleanly.
      if (Date.now() - (state.promptOpenedAt || 0) < 600) {
        setTimeout(() => {
          if (state.mode === MODES.COMMAND || state.mode === MODES.FIND) {
            cmdInput.focus();
            const len = cmdInput.value.length;
            cmdInput.setSelectionRange(len, len);
          }
        }, 0);
        return;
      }
      closePromptBar();
    });

    cmdInput.addEventListener("input", () => {
      if (state.mode === MODES.FIND) {
        runFind(cmdInput.value, true);
      }
    });

    cmdInput.addEventListener("keydown", (e) => {
      e.stopImmediatePropagation();
      if (e.key === "Escape" || (e.ctrlKey && e.key === "[")) {
        e.preventDefault();
        if (state.mode === MODES.FIND) {
          clearFindHighlights();
          state.find.query = "";
        }
        closePromptBar();
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        if (state.mode === MODES.FIND) {
          const q = cmdInput.value;
          closePromptBar();
          if (q) {
            runFind(q, true);
            if (state.find.ranges.length === 0) {
              showToast(`Pattern not found: ${q}`, 2200, true);
            }
          }
        } else {
          executeCommand(cmdInput.value);
        }
        return;
      }
      if (state.mode === MODES.COMMAND) {
        if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
          if (state.cmdHistory.length === 0) return;
          e.preventDefault();
          if (state.cmdHistoryIdx === -1) {
            state.cmdHistoryIdx = state.cmdHistory.length - 1;
          } else if (state.cmdHistoryIdx > 0) {
            state.cmdHistoryIdx--;
          }
          cmdInput.value = state.cmdHistory[state.cmdHistoryIdx];
          cmdInput.setSelectionRange(cmdInput.value.length, cmdInput.value.length);
          return;
        }
        if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
          if (state.cmdHistoryIdx === -1) return;
          e.preventDefault();
          if (state.cmdHistoryIdx < state.cmdHistory.length - 1) {
            state.cmdHistoryIdx++;
            cmdInput.value = state.cmdHistory[state.cmdHistoryIdx];
          } else {
            state.cmdHistoryIdx = -1;
            cmdInput.value = "";
          }
          cmdInput.setSelectionRange(cmdInput.value.length, cmdInput.value.length);
        }
      }
    });

    document.documentElement.appendChild(host);
    try {
      if (typeof host.showPopover === "function") host.showPopover();
    } catch (_) {}
    hud = {
      host,
      hintsLayer: shadow.getElementById("hintsLayer"),
      tabStrip: shadow.getElementById("tabStrip"),
      tabCountEl: shadow.getElementById("tabCount"),
      modeEl: shadow.getElementById("mode"),
      urlEl: shadow.getElementById("url"),
      cmdWrap: shadow.getElementById("cmdWrap"),
      cmdPrefix: shadow.getElementById("cmdPrefix"),
      cmdInput,
      toastEl: shadow.getElementById("toast"),
      findEl: shadow.getElementById("findCount"),
      keysEl: shadow.getElementById("keys"),
      scrollEl: shadow.getElementById("scroll"),
      helpEl: shadow.getElementById("help"),
      helpBody: shadow.getElementById("helpBody"),
      helpTable: shadow.getElementById("helpTable"),
      helpEmpty: shadow.getElementById("helpEmpty"),
      helpSearch,
      pickerWrap,
      pickerTitle: shadow.getElementById("pickerTitle"),
      pickerCount: shadow.getElementById("pickerCount"),
      pickerInput,
      pickerList: shadow.getElementById("pickerList"),
    };
    renderHud();
    renderTabs();
  }

  function hookHistory() {
    const origPush = history.pushState;
    const origReplace = history.replaceState;
    history.pushState = function (...args) {
      const res = origPush.apply(this, args);
      syncTitleAndUrl();
      return res;
    };
    history.replaceState = function (...args) {
      const res = origReplace.apply(this, args);
      syncTitleAndUrl();
      return res;
    };
    window.addEventListener("popstate", syncTitleAndUrl);
    window.addEventListener("hashchange", syncTitleAndUrl);
  }

  function ensureHudOnTop() {
    if (!hud || !hud.host || !document.documentElement) return;
    if (document.documentElement.lastElementChild !== hud.host) {
      document.documentElement.appendChild(hud.host);
    }
  }

  window.addEventListener("message", (ev) => {
    const data = ev.data;
    if (!data || data.__vimBrowserKey !== true) return;
    window.focus();
    handleKeyDown({
      key: data.key,
      ctrlKey: Boolean(data.ctrlKey),
      metaKey: Boolean(data.metaKey),
      altKey: Boolean(data.altKey),
      shiftKey: Boolean(data.shiftKey),
      preventDefault() {},
      stopImmediatePropagation() {},
    });
  });

  window.addEventListener("keydown", handleKeyDown, true);
  window.addEventListener(
    "scroll",
    () => {
      if (state.mode === MODES.HINTS) cancelHints(true);
      updateScrollIndicator();
    },
    { passive: true }
  );
  window.addEventListener("resize", () => {
    if (state.mode === MODES.HINTS) cancelHints(true);
  });
  window.addEventListener(
    "pointerdown",
    (e) => {
      // Allow any input focus triggered by a user click (including wrapper divs that
      // programmatically focus an inner <input>/<textarea>, like Google Search).
      const target = e.composedPath ? e.composedPath()[0] : e.target;
      if (hud && (target === hud.host || hud.host.contains(target))) return;
      state.allowInsert = true;
      state.lastClickAt = Date.now();
    },
    true
  );
  window.addEventListener(
    "focusin",
    () => {
      if (
        state.mode === MODES.COMMAND ||
        state.mode === MODES.FIND ||
        state.mode === MODES.HINTS ||
        state.mode === MODES.VISUAL ||
        state.mode === MODES.INSPECT ||
        state.mode === MODES.PICKER
      ) {
        return;
      }
      const active = getDeepActiveElement();
      if (isEditable(active)) {
        if (!state.allowInsert) {
          // Block page autofocus on load: user must explicitly pick an input (f, gi, or click).
          if (typeof active.blur === "function") active.blur();
          setMode(MODES.NORMAL);
        } else {
          setMode(MODES.INSERT);
        }
      } else {
        setMode(MODES.NORMAL);
      }
    },
    true
  );
  window.addEventListener(
    "focusout",
    () => {
      if (
        state.mode === MODES.COMMAND ||
        state.mode === MODES.FIND ||
        state.mode === MODES.HINTS ||
        state.mode === MODES.VISUAL ||
        state.mode === MODES.INSPECT ||
        state.mode === MODES.PICKER
      ) {
        return;
      }
      setTimeout(() => {
        if (
          state.mode === MODES.COMMAND ||
          state.mode === MODES.FIND ||
          state.mode === MODES.HINTS ||
          state.mode === MODES.VISUAL ||
          state.mode === MODES.INSPECT
        ) {
          return;
        }
        const active = getDeepActiveElement();
        if (isEditable(active) && state.allowInsert) {
          setMode(MODES.INSERT);
        } else {
          if (Date.now() - (state.lastClickAt || 0) > 250) {
            state.allowInsert = false;
          }
          setMode(MODES.NORMAL);
        }
      }, 0);
    },
    true
  );

  hookHistory();

  function onReady() {
    mountHud();
    syncTitleAndUrl();
    ipcSend({ type: "ready" });

    // Blur any HTML autofocus input so every page always starts in NORMAL mode.
    if (!state.allowInsert) {
      const active = getDeepActiveElement();
      if (isEditable(active) && typeof active.blur === "function") {
        active.blur();
      }
      setMode(MODES.NORMAL);
    }

    // Keep HUD last in documentElement so sticky banners cannot paint over our status bar.
    if (document.documentElement && typeof MutationObserver !== "undefined") {
      const obs = new MutationObserver(() => ensureHudOnTop());
      obs.observe(document.documentElement, { childList: true });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", onReady, { once: true });
  } else {
    onReady();
  }
})();
