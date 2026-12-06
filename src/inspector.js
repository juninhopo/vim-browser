(() => {
  if (window !== window.top) return;
  if (window.__VIM_INSPECTOR__) return;

  // -------------------- EARLY CONSOLE & NETWORK HOOKS --------------------
  // Installed at document start so logs and requests during page load are captured.

  const MAX_LOGS = 300;
  const MAX_NET = 250;

  const consoleLogs = [];
  const networkLogs = [];

  function safeFormatArg(arg) {
    if (arg === null) return "null";
    if (arg === undefined) return "undefined";
    if (typeof arg === "string") return arg;
    if (typeof arg === "number" || typeof arg === "boolean" || typeof arg === "bigint") {
      return String(arg);
    }
    if (arg instanceof Error) {
      return arg.stack || `${arg.name}: ${arg.message}`;
    }
    if (arg instanceof Element) {
      const id = arg.id ? `#${arg.id}` : "";
      const cls =
        typeof arg.className === "string" && arg.className.trim()
          ? "." + arg.className.trim().split(/\s+/).slice(0, 2).join(".")
          : "";
      return `<${arg.tagName.toLowerCase()}${id}${cls}>`;
    }
    try {
      const seen = new WeakSet();
      return JSON.stringify(
        arg,
        (_k, v) => {
          if (typeof v === "object" && v !== null) {
            if (seen.has(v)) return "[Circular]";
            seen.add(v);
          }
          return v;
        },
        2
      );
    } catch (_) {
      return Object.prototype.toString.call(arg);
    }
  }

  function pushConsole(level, args) {
    const now = new Date();
    const time = now.toTimeString().slice(0, 8);
    const text = Array.from(args).map(safeFormatArg).join(" ");
    consoleLogs.push({ level, time, text });
    if (consoleLogs.length > MAX_LOGS) consoleLogs.shift();
    scheduleRender();
  }

  for (const level of ["log", "info", "warn", "error"]) {
    const orig = console[level];
    if (typeof orig === "function") {
      console[level] = function (...args) {
        pushConsole(level, args);
        return orig.apply(this, args);
      };
    }
  }

  window.addEventListener("error", (ev) => {
    pushConsole("error", [`Uncaught: ${ev.message} (${ev.filename || ""}:${ev.lineno || 0})`]);
  });

  window.addEventListener("unhandledrejection", (ev) => {
    pushConsole("error", ["UnhandledPromiseRejection:", ev.reason]);
  });

  function pushNetwork(entry) {
    networkLogs.push(entry);
    if (networkLogs.length > MAX_NET) networkLogs.shift();
    scheduleRender();
    return entry;
  }

  if (typeof window.fetch === "function") {
    const origFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      const method = ((init && init.method) || (input && input.method) || "GET").toUpperCase();
      const rawUrl = typeof input === "string" ? input : (input && input.url) || String(input);
      let url = rawUrl;
      try {
        url = new URL(rawUrl, window.location.href).href;
      } catch (_) {}
      const start = performance.now();
      const entry = pushNetwork({
        kind: "fetch",
        method,
        url,
        status: "…",
        durationMs: null,
        preview: "",
      });

      return origFetch(input, init).then(
        (resp) => {
          entry.status = resp.status;
          entry.durationMs = Math.round(performance.now() - start);
          try {
            resp
              .clone()
              .text()
              .then((txt) => {
                entry.preview = txt.slice(0, 2000);
                scheduleRender();
              })
              .catch(() => {});
          } catch (_) {}
          scheduleRender();
          return resp;
        },
        (err) => {
          entry.status = "ERR";
          entry.durationMs = Math.round(performance.now() - start);
          entry.preview = String(err);
          scheduleRender();
          throw err;
        }
      );
    };
  }

  if (typeof XMLHttpRequest !== "undefined") {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      this.__vimNet = { method: String(method || "GET").toUpperCase(), url: String(url || "") };
      return origOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function (...args) {
      const meta = this.__vimNet;
      if (meta) {
        let fullUrl = meta.url;
        try {
          fullUrl = new URL(meta.url, window.location.href).href;
        } catch (_) {}
        const start = performance.now();
        const entry = pushNetwork({
          kind: "xhr",
          method: meta.method,
          url: fullUrl,
          status: "…",
          durationMs: null,
          preview: "",
        });
        this.addEventListener("loadend", () => {
          entry.status = this.status || "ERR";
          entry.durationMs = Math.round(performance.now() - start);
          try {
            entry.preview = String(this.responseText || "").slice(0, 2000);
          } catch (_) {}
          scheduleRender();
        });
      }
      return origSend.apply(this, args);
    };
  }

  // -------------------- INSPECTOR STATE & UI --------------------

  const TABS = ["elements", "console", "network", "storage"];

  const state = {
    open: false,
    heightVh: 42,
    tab: "elements",
    pane: "left", // "left" | "right"
    expanded: new WeakSet(),
    rows: [], // flattened visible DOM tree rows: [{ el, depth, hasChildren, isExpanded }]
    elCursor: 0,
    consoleCursor: 0,
    netCursor: 0,
    storageCursor: 0,
    storageRows: [],
    pendingKey: "",
    pendingTimer: null,
    promptMode: null, // null | "search" | "style" | "repl"
    searchMatches: [],
    searchIdx: -1,
  };

  let ui = null;
  let renderQueued = false;

  const BRIDGE = window.__VIM_BROWSER_BRIDGE__ || null;
  try {
    delete window.__VIM_BROWSER_BRIDGE__;
  } catch (_) {}

  function bridge() {
    return BRIDGE;
  }

  function isOwnElement(el) {
    if (!el) return false;
    if (ui && (el === ui.host || ui.host.contains(el))) return true;
    const b = bridge();
    const hudHost = b && b.getHudHost ? b.getHudHost() : null;
    if (hudHost && (el === hudHost || hudHost.contains(el))) return true;
    return false;
  }

  function scheduleRender() {
    if (!state.open || renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      render();
    });
  }

  function cssSelectorFor(el) {
    if (!el || el.nodeType !== 1) return "";
    if (el.id) return `#${CSS.escape(el.id)}`;
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && parts.length < 5) {
      let part = cur.tagName.toLowerCase();
      if (cur.id) {
        parts.unshift(`#${CSS.escape(cur.id)}`);
        break;
      }
      const cls =
        typeof cur.className === "string"
          ? cur.className
              .trim()
              .split(/\s+/)
              .filter(Boolean)
              .slice(0, 2)
          : [];
      if (cls.length > 0) {
        part += "." + cls.map((c) => CSS.escape(c)).join(".");
      } else if (cur.parentElement) {
        const siblings = Array.from(cur.parentElement.children).filter(
          (c) => c.tagName === cur.tagName
        );
        if (siblings.length > 1) {
          part += `:nth-of-type(${siblings.indexOf(cur) + 1})`;
        }
      }
      parts.unshift(part);
      cur = cur.parentElement;
    }
    return parts.join(" > ");
  }

  function elementChildren(el) {
    if (!el || !el.children) return [];
    const out = [];
    for (const child of el.children) {
      if (isOwnElement(child)) continue;
      if (child.tagName === "SCRIPT" || child.tagName === "STYLE" || child.tagName === "NOSCRIPT") {
        continue;
      }
      out.push(child);
    }
    return out;
  }

  function rebuildDomRows() {
    const rows = [];
    const root = document.documentElement;
    if (!root) {
      state.rows = rows;
      return;
    }

    const walk = (el, depth) => {
      if (isOwnElement(el)) return;
      const children = elementChildren(el);
      const hasChildren = children.length > 0;
      const isExpanded = hasChildren && state.expanded.has(el);
      rows.push({ el, depth, hasChildren, isExpanded });
      if (isExpanded) {
        for (const child of children) {
          walk(child, depth + 1);
        }
      }
    };

    walk(root, 0);
    state.rows = rows;
    if (state.elCursor >= rows.length) {
      state.elCursor = Math.max(0, rows.length - 1);
    }
  }

  function selectedElement() {
    const row = state.rows[state.elCursor];
    return row ? row.el : null;
  }

  function expandAncestorsAndSelect(el) {
    if (!el || el.nodeType !== 1 || isOwnElement(el)) return;
    let cur = el.parentElement;
    while (cur) {
      state.expanded.add(cur);
      cur = cur.parentElement;
    }
    rebuildDomRows();
    const idx = state.rows.findIndex((r) => r.el === el);
    if (idx !== -1) {
      state.elCursor = idx;
    }
    window.$0 = el;
  }

  function updateHighlightBox() {
    if (!ui) return;
    if (!state.open || state.tab !== "elements") {
      ui.hlBox.style.display = "none";
      ui.hlTag.style.display = "none";
      return;
    }
    const el = selectedElement();
    if (!el || el === document.documentElement || el === document.body) {
      ui.hlBox.style.display = "none";
      ui.hlTag.style.display = "none";
      return;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) {
      ui.hlBox.style.display = "none";
      ui.hlTag.style.display = "none";
      return;
    }

    ui.hlBox.style.display = "block";
    ui.hlBox.style.left = `${rect.left}px`;
    ui.hlBox.style.top = `${rect.top}px`;
    ui.hlBox.style.width = `${rect.width}px`;
    ui.hlBox.style.height = `${rect.height}px`;

    const tag = el.tagName.toLowerCase();
    const id = el.id ? `#${el.id}` : "";
    const cls =
      typeof el.className === "string" && el.className.trim()
        ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".")
        : "";
    ui.hlTag.textContent = `${tag}${id}${cls}  ${Math.round(rect.width)}×${Math.round(rect.height)}`;
    ui.hlTag.style.display = "block";
    ui.hlTag.style.left = `${Math.max(4, Math.min(window.innerWidth - 240, rect.left))}px`;
    ui.hlTag.style.top = `${rect.top >= 26 ? rect.top - 22 : Math.min(window.innerHeight - 60, rect.bottom + 4)}px`;
  }

  function renderElementsTab() {
    rebuildDomRows();
    const el = selectedElement();
    window.$0 = el;

    // Left pane: DOM tree.
    ui.leftPane.innerHTML = "";
    const frag = document.createDocumentFragment();

    state.rows.forEach((row, idx) => {
      const div = document.createElement("div");
      div.className = idx === state.elCursor ? "tree-row selected" : "tree-row";
      div.style.paddingLeft = `${8 + row.depth * 14}px`;

      const arrow = row.hasChildren ? (row.isExpanded ? "▾" : "▸") : " ";
      const tag = row.el.tagName.toLowerCase();
      const id = row.el.id ? `<span class="t-id">#${escapeHtml(row.el.id)}</span>` : "";
      const clsList =
        typeof row.el.className === "string" && row.el.className.trim()
          ? row.el.className.trim().split(/\s+/).slice(0, 3)
          : [];
      const cls = clsList.length
        ? `<span class="t-cls">.${escapeHtml(clsList.join("."))}</span>`
        : "";

      let textPreview = "";
      if (!row.hasChildren) {
        const raw = (row.el.textContent || "").trim().replace(/\s+/g, " ");
        if (raw) {
          textPreview = ` <span class="t-txt">"${escapeHtml(raw.slice(0, 36))}${raw.length > 36 ? "…" : ""}"</span>`;
        }
      }

      div.innerHTML = `<span class="t-arrow">${arrow}</span><span class="t-tag">&lt;${tag}&gt;</span>${id}${cls}${textPreview}`;
      div.addEventListener("click", () => {
        state.elCursor = idx;
        render();
      });
      frag.appendChild(div);
    });

    ui.leftPane.appendChild(frag);
    const activeRow = ui.leftPane.children[state.elCursor];
    if (activeRow) activeRow.scrollIntoView({ block: "nearest" });

    // Right pane: Box model + Attributes + Computed styles.
    if (!el) {
      ui.rightPane.innerHTML = `<div class="empty">No element selected</div>`;
      updateHighlightBox();
      return;
    }

    const rect = el.getBoundingClientRect();
    const cs = window.getComputedStyle(el);
    const selector = cssSelectorFor(el);

    const attrs = Array.from(el.attributes || [])
      .slice(0, 12)
      .map(
        (a) =>
          `<div class="kv"><span class="k">${escapeHtml(a.name)}</span><span class="v">${escapeHtml(a.value.slice(0, 120))}</span></div>`
      )
      .join("");

    const styleProps = [
      "display",
      "position",
      "width",
      "height",
      "margin",
      "padding",
      "color",
      "background-color",
      "font-family",
      "font-size",
      "font-weight",
      "line-height",
      "z-index",
      "overflow",
      "flex-direction",
      "justify-content",
      "align-items",
      "gap",
    ];
    const stylesHtml = styleProps
      .map((prop) => {
        const val = cs.getPropertyValue(prop);
        if (!val || val === "normal" || val === "none" || val === "auto" || val === "0px") {
          if (prop !== "display" && prop !== "position" && prop !== "color") return "";
        }
        return `<div class="kv"><span class="k">${prop}</span><span class="v">${escapeHtml(val)}</span></div>`;
      })
      .filter(Boolean)
      .join("");

    ui.rightPane.innerHTML = `
      <div class="detail-section">
        <div class="detail-head">SELECTOR <span class="hint-tag">ys copy · e edit style · dd delete</span></div>
        <div class="mono-box">${escapeHtml(selector)}</div>
      </div>
      <div class="detail-section">
        <div class="detail-head">BOX MODEL</div>
        <div class="box-grid">
          <span>size <b>${Math.round(rect.width)}×${Math.round(rect.height)}</b></span>
          <span>pos <b>${Math.round(rect.left)},${Math.round(rect.top)}</b></span>
          <span>pad <b>${escapeHtml(cs.padding)}</b></span>
          <span>mgn <b>${escapeHtml(cs.margin)}</b></span>
        </div>
      </div>
      ${
        attrs
          ? `<div class="detail-section"><div class="detail-head">ATTRIBUTES</div>${attrs}</div>`
          : ""
      }
      <div class="detail-section">
        <div class="detail-head">COMPUTED STYLES</div>
        ${stylesHtml}
      </div>
    `;

    updateHighlightBox();
  }

  function renderConsoleTab() {
    updateHighlightBox();
    ui.leftPane.innerHTML = "";
    if (state.consoleCursor >= consoleLogs.length) {
      state.consoleCursor = Math.max(0, consoleLogs.length - 1);
    }

    if (consoleLogs.length === 0) {
      ui.leftPane.innerHTML = `<div class="empty">No console output yet. Press <b>i</b> to run JS (use <b>$0</b> for selected element).</div>`;
      ui.rightPane.innerHTML = `<div class="empty">Console details</div>`;
      return;
    }

    const frag = document.createDocumentFragment();
    consoleLogs.forEach((entry, idx) => {
      const div = document.createElement("div");
      div.className = `log-row log-${entry.level}${idx === state.consoleCursor ? " selected" : ""}`;
      div.innerHTML = `<span class="log-time">${entry.time}</span><span class="log-lvl">${entry.level.toUpperCase()}</span><span class="log-msg">${escapeHtml(entry.text.split("\n")[0].slice(0, 140))}</span>`;
      div.addEventListener("click", () => {
        state.consoleCursor = idx;
        render();
      });
      frag.appendChild(div);
    });
    ui.leftPane.appendChild(frag);
    const active = ui.leftPane.children[state.consoleCursor];
    if (active) active.scrollIntoView({ block: "nearest" });

    const cur = consoleLogs[state.consoleCursor];
    ui.rightPane.innerHTML = cur
      ? `<div class="detail-section"><div class="detail-head">${cur.level.toUpperCase()} · ${cur.time} <span class="hint-tag">y copy · i repl · c clear</span></div><pre class="code-pre">${escapeHtml(cur.text)}</pre></div>`
      : "";
  }

  function renderNetworkTab() {
    updateHighlightBox();
    ui.leftPane.innerHTML = "";
    if (state.netCursor >= networkLogs.length) {
      state.netCursor = Math.max(0, networkLogs.length - 1);
    }

    if (networkLogs.length === 0) {
      ui.leftPane.innerHTML = `<div class="empty">No fetch/XHR requests captured yet.</div>`;
      ui.rightPane.innerHTML = `<div class="empty">Request details</div>`;
      return;
    }

    const frag = document.createDocumentFragment();
    networkLogs.forEach((entry, idx) => {
      const div = document.createElement("div");
      div.className = `net-row${idx === state.netCursor ? " selected" : ""}`;
      const stNum = Number(entry.status);
      const stCls =
        entry.status === "…"
          ? "st-pending"
          : entry.status === "ERR" || stNum >= 500
            ? "st-err"
            : stNum >= 400
              ? "st-warn"
              : stNum >= 300
                ? "st-redir"
                : "st-ok";
      const dur = entry.durationMs != null ? `${entry.durationMs}ms` : "…";
      let shortPath = entry.url;
      try {
        const u = new URL(entry.url);
        shortPath = u.pathname + u.search;
      } catch (_) {}
      div.innerHTML = `<span class="net-m">${entry.method}</span><span class="net-st ${stCls}">${entry.status}</span><span class="net-url">${escapeHtml(shortPath)}</span><span class="net-dur">${dur}</span>`;
      div.addEventListener("click", () => {
        state.netCursor = idx;
        render();
      });
      frag.appendChild(div);
    });
    ui.leftPane.appendChild(frag);
    const active = ui.leftPane.children[state.netCursor];
    if (active) active.scrollIntoView({ block: "nearest" });

    const cur = networkLogs[state.netCursor];
    ui.rightPane.innerHTML = cur
      ? `
        <div class="detail-section">
          <div class="detail-head">${cur.method} · ${cur.status} · ${cur.kind.toUpperCase()} <span class="hint-tag">y copy URL · c clear</span></div>
          <div class="mono-box">${escapeHtml(cur.url)}</div>
        </div>
        <div class="detail-section">
          <div class="detail-head">RESPONSE PREVIEW</div>
          <pre class="code-pre">${escapeHtml(cur.preview || "(empty or opaque)")}</pre>
        </div>
      `
      : "";
  }

  function collectStorageRows() {
    const rows = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        rows.push({ scope: "local", key, value: localStorage.getItem(key) || "" });
      }
    } catch (_) {}
    try {
      for (let i = 0; i < sessionStorage.length; i++) {
        const key = sessionStorage.key(i);
        rows.push({ scope: "session", key, value: sessionStorage.getItem(key) || "" });
      }
    } catch (_) {}
    try {
      if (document.cookie) {
        for (const pair of document.cookie.split(";")) {
          const [k, ...rest] = pair.trim().split("=");
          if (k) rows.push({ scope: "cookie", key: k, value: rest.join("=") });
        }
      }
    } catch (_) {}
    state.storageRows = rows;
  }

  function renderStorageTab() {
    updateHighlightBox();
    collectStorageRows();
    ui.leftPane.innerHTML = "";

    if (state.storageCursor >= state.storageRows.length) {
      state.storageCursor = Math.max(0, state.storageRows.length - 1);
    }

    if (state.storageRows.length === 0) {
      ui.leftPane.innerHTML = `<div class="empty">No localStorage, sessionStorage, or cookies found.</div>`;
      ui.rightPane.innerHTML = `<div class="empty">Storage details</div>`;
      return;
    }

    const frag = document.createDocumentFragment();
    state.storageRows.forEach((row, idx) => {
      const div = document.createElement("div");
      div.className = `log-row${idx === state.storageCursor ? " selected" : ""}`;
      div.innerHTML = `<span class="st-scope">${row.scope}</span><span class="log-msg">${escapeHtml(row.key)}</span>`;
      div.addEventListener("click", () => {
        state.storageCursor = idx;
        render();
      });
      frag.appendChild(div);
    });
    ui.leftPane.appendChild(frag);
    const active = ui.leftPane.children[state.storageCursor];
    if (active) active.scrollIntoView({ block: "nearest" });

    const cur = state.storageRows[state.storageCursor];
    ui.rightPane.innerHTML = cur
      ? `<div class="detail-section"><div class="detail-head">${cur.scope.toUpperCase()} · ${escapeHtml(cur.key)} <span class="hint-tag">y copy · dd delete</span></div><pre class="code-pre">${escapeHtml(cur.value)}</pre></div>`
      : "";
  }

  function render() {
    if (!ui || !state.open) return;

    ui.drawer.style.height = `${state.heightVh}vh`;
    ui.leftPane.classList.toggle("pane-active", state.pane === "left");
    ui.rightPane.classList.toggle("pane-active", state.pane === "right");
    for (const btn of ui.tabBtns) {
      btn.classList.toggle("active", btn.dataset.tab === state.tab);
    }

    if (state.tab === "elements") renderElementsTab();
    else if (state.tab === "console") renderConsoleTab();
    else if (state.tab === "network") renderNetworkTab();
    else if (state.tab === "storage") renderStorageTab();
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function openPrompt(mode, prefix, placeholder, initialValue = "") {
    state.promptMode = mode;
    ui.promptPrefix.textContent = prefix;
    ui.promptInput.placeholder = placeholder;
    ui.promptInput.value = initialValue;
    ui.promptWrap.style.display = "flex";
    ui.promptInput.focus();
    ui.promptInput.setSelectionRange(initialValue.length, initialValue.length);
  }

  function closePrompt() {
    state.promptMode = null;
    ui.promptWrap.style.display = "none";
    ui.promptInput.blur();
  }

  function submitPrompt(raw) {
    const mode = state.promptMode;
    const val = raw.trim();
    closePrompt();
    if (!val) return;

    const b = bridge();
    if (mode === "search") {
      let matches = [];
      try {
        matches = Array.from(document.querySelectorAll(val)).filter((el) => !isOwnElement(el));
      } catch (_) {}
      if (matches.length === 0) {
        const needle = val.toLowerCase();
        for (const el of document.querySelectorAll("*")) {
          if (isOwnElement(el)) continue;
          if (
            el.tagName.toLowerCase().includes(needle) ||
            (el.id && el.id.toLowerCase().includes(needle)) ||
            (typeof el.className === "string" && el.className.toLowerCase().includes(needle))
          ) {
            matches.push(el);
            if (matches.length >= 100) break;
          }
        }
      }
      state.searchMatches = matches;
      if (matches.length === 0) {
        b && b.showToast(`No DOM match: ${val}`, 2000, true);
        return;
      }
      state.searchIdx = 0;
      expandAncestorsAndSelect(matches[0]);
      render();
      b && b.showToast(`DOM match 1/${matches.length}`);
    } else if (mode === "style") {
      const el = selectedElement();
      if (el) {
        el.setAttribute("style", val);
        render();
        b && b.showToast("Updated inline style");
      }
    } else if (mode === "repl") {
      pushConsole("info", [`> ${val}`]);
      try {
        // eslint-disable-next-line no-eval
        const result = (0, eval)(val);
        pushConsole("log", [result]);
      } catch (err) {
        pushConsole("error", [err]);
      }
      state.consoleCursor = Math.max(0, consoleLogs.length - 1);
      render();
    }
  }

  function resetPending() {
    state.pendingKey = "";
    if (state.pendingTimer) {
      clearTimeout(state.pendingTimer);
      state.pendingTimer = null;
    }
  }

  function copyWithToast(text, label) {
    const b = bridge();
    if (!b) return;
    b.ipcSend({ type: "copy_text", text });
    b.showToast(`Copied ${label}`);
  }

  function scrollRightPane(dy, edge = null) {
    if (!ui) return;
    // Prefer scrolling an inner scrollable <pre class="code-pre"> if it overflows;
    // otherwise scroll the right pane itself.
    const pre = ui.rightPane.querySelector(".code-pre");
    const target = pre && pre.scrollHeight > pre.clientHeight + 4 ? pre : ui.rightPane;
    if (edge === "top") target.scrollTop = 0;
    else if (edge === "bottom") target.scrollTop = target.scrollHeight;
    else target.scrollBy(0, dy);
  }

  function yankRightPane() {
    if (state.tab === "network") {
      const cur = networkLogs[state.netCursor];
      if (cur) copyWithToast(cur.preview || cur.url, cur.preview ? "response body" : "request URL");
    } else if (state.tab === "console") {
      const cur = consoleLogs[state.consoleCursor];
      if (cur) copyWithToast(cur.text, "console output");
    } else if (state.tab === "storage") {
      const cur = state.storageRows[state.storageCursor];
      if (cur) copyWithToast(cur.value, "storage value");
    } else if (state.tab === "elements") {
      const el = selectedElement();
      if (el) copyWithToast(cssSelectorFor(el), "CSS selector");
    }
  }

  function handleKey(e) {
    if (!state.open) return false;
    if (state.promptMode) return false;

    if (e.metaKey && e.altKey && (e.key === "i" || e.key === "I")) {
      e.preventDefault();
      e.stopImmediatePropagation();
      close();
      return true;
    }

    if (e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.key === "k" || e.key === "K") {
        // Jump focus UP to the page while keeping Inspector open at the bottom.
        e.preventDefault();
        e.stopImmediatePropagation();
        blurDrawer();
        return true;
      }
      if (e.key === "l" || e.key === "L") {
        // Jump focus RIGHT from left pane to right detail pane.
        e.preventDefault();
        e.stopImmediatePropagation();
        if (state.pane !== "right") {
          state.pane = "right";
          render();
        }
        return true;
      }
      if (e.key === "h" || e.key === "H") {
        // If on right pane, jump LEFT back to left pane; if already on left pane,
        // return false so runtime.js moves focus to the Left Tab Sidebar.
        if (state.pane === "right") {
          e.preventDefault();
          e.stopImmediatePropagation();
          state.pane = "left";
          render();
          return true;
        }
        return false;
      }
      return false;
    }

    if (e.metaKey || e.altKey) return false;

    const key = e.key;
    if (key === "Shift" || key === "Control") return true;

    e.preventDefault();
    e.stopImmediatePropagation();

    if (key === "Escape" || key === "q") {
      resetPending();
      close();
      return true;
    }

    if (key === "1" || key === "2" || key === "3" || key === "4") {
      resetPending();
      state.tab = TABS[parseInt(key, 10) - 1];
      state.pane = "left";
      syncStateToHost();
      render();
      return true;
    }

    if (key === "Tab") {
      resetPending();
      const idx = TABS.indexOf(state.tab);
      state.tab = TABS[(idx + (e.shiftKey ? -1 : 1) + TABS.length) % TABS.length];
      state.pane = "left";
      syncStateToHost();
      render();
      return true;
    }

    if (key === "z") {
      resetPending();
      state.heightVh = state.heightVh >= 65 ? 42 : 70;
      syncStateToHost();
      render();
      return true;
    }

    if (key === ">" || key === "+" || (e.shiftKey && e.code === "Period")) {
      resetPending();
      state.heightVh = Math.min(88, state.heightVh + 8);
      syncStateToHost();
      render();
      updateHighlightBox();
      return true;
    }

    if (key === "<" || key === "-" || (e.shiftKey && e.code === "Comma")) {
      resetPending();
      state.heightVh = Math.max(20, state.heightVh - 8);
      syncStateToHost();
      render();
      updateHighlightBox();
      return true;
    }

    if (key === "=") {
      resetPending();
      state.heightVh = 42;
      syncStateToHost();
      render();
      updateHighlightBox();
      return true;
    }

    if (key === "p") {
      resetPending();
      pickElement();
      return true;
    }

    // Right-pane scrolling & yanking when focused on the detail pane.
    if (state.pane === "right") {
      if (state.pendingKey === "g" && key === "g") {
        resetPending();
        scrollRightPane(0, "top");
        return true;
      }
      resetPending();
      switch (key) {
        case "g":
          state.pendingKey = "g";
          state.pendingTimer = setTimeout(resetPending, 900);
          break;
        case "G":
          scrollRightPane(0, "bottom");
          break;
        case "j":
        case "ArrowDown":
          scrollRightPane(64);
          break;
        case "k":
        case "ArrowUp":
          scrollRightPane(-64);
          break;
        case "d":
          scrollRightPane(220);
          break;
        case "u":
          scrollRightPane(-220);
          break;
        case "h":
        case "ArrowLeft":
          state.pane = "left";
          render();
          break;
        case "y":
          yankRightPane();
          break;
      }
      return true;
    }

    // Two-key sequences: gg, dd, yy, ys, yh, yt.
    if (state.pendingKey) {
      const seq = state.pendingKey + key;
      resetPending();

      if (seq === "gg") {
        if (state.tab === "elements") state.elCursor = 0;
        else if (state.tab === "console") state.consoleCursor = 0;
        else if (state.tab === "network") state.netCursor = 0;
        else if (state.tab === "storage") state.storageCursor = 0;
        render();
        return true;
      }

      if (seq === "dd") {
        if (state.tab === "elements") {
          const el = selectedElement();
          if (el && el !== document.documentElement && el !== document.body && el.parentNode) {
            el.parentNode.removeChild(el);
            render();
            bridge() && bridge().showToast("Removed DOM node");
          }
        } else if (state.tab === "storage") {
          const row = state.storageRows[state.storageCursor];
          if (row) {
            try {
              if (row.scope === "local") localStorage.removeItem(row.key);
              else if (row.scope === "session") sessionStorage.removeItem(row.key);
              else if (row.scope === "cookie") {
                document.cookie = `${row.key}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
              }
              render();
              bridge() && bridge().showToast(`Deleted ${row.key}`);
            } catch (_) {}
          }
        }
        return true;
      }

      if (state.tab === "elements") {
        const el = selectedElement();
        if (!el) return true;
        if (seq === "ys" || seq === "yy") copyWithToast(cssSelectorFor(el), "CSS selector");
        else if (seq === "yh") copyWithToast(el.outerHTML, "outerHTML");
        else if (seq === "yt") copyWithToast((el.innerText || "").trim(), "innerText");
      }
      return true;
    }

    if (key === "g" || key === "d" || (key === "y" && state.tab === "elements")) {
      state.pendingKey = key;
      state.pendingTimer = setTimeout(resetPending, 900);
      return true;
    }

    // Tab-specific single keys.
    if (state.tab === "elements") {
      switch (key) {
        case "j":
        case "ArrowDown":
          if (state.rows.length > 0) state.elCursor = Math.min(state.rows.length - 1, state.elCursor + 1);
          render();
          break;
        case "k":
        case "ArrowUp":
          if (state.rows.length > 0) state.elCursor = Math.max(0, state.elCursor - 1);
          render();
          break;
        case "G":
          if (state.rows.length > 0) state.elCursor = state.rows.length - 1;
          render();
          break;
        case "l":
        case "Enter":
        case "ArrowRight": {
          const row = state.rows[state.elCursor];
          if (row && row.hasChildren) {
            if (!row.isExpanded) {
              state.expanded.add(row.el);
              render();
            } else if (state.elCursor + 1 < state.rows.length) {
              state.elCursor++;
              render();
            }
          }
          break;
        }
        case "h":
        case "ArrowLeft": {
          const row = state.rows[state.elCursor];
          if (row) {
            if (row.isExpanded) {
              state.expanded.delete(row.el);
              render();
            } else if (row.el.parentElement) {
              const pIdx = state.rows.findIndex((r) => r.el === row.el.parentElement);
              if (pIdx !== -1) {
                state.elCursor = pIdx;
                render();
              }
            }
          }
          break;
        }
        case "s": {
          const el = selectedElement();
          if (el && typeof el.scrollIntoView === "function") {
            el.scrollIntoView({ block: "center", behavior: "smooth" });
            setTimeout(updateHighlightBox, 180);
          }
          break;
        }
        case "e": {
          const el = selectedElement();
          if (el) {
            openPrompt("style", "style=", "e.g. color: #34d399; display: none;", el.getAttribute("style") || "");
          }
          break;
        }
        case "/":
          openPrompt("search", "/", "CSS selector or tag/id/class...");
          break;
        case "n":
          if (state.searchMatches.length > 0) {
            state.searchIdx = (state.searchIdx + 1) % state.searchMatches.length;
            expandAncestorsAndSelect(state.searchMatches[state.searchIdx]);
            render();
            bridge() &&
              bridge().showToast(`DOM match ${state.searchIdx + 1}/${state.searchMatches.length}`);
          }
          break;
        case "N":
          if (state.searchMatches.length > 0) {
            state.searchIdx =
              (state.searchIdx - 1 + state.searchMatches.length) % state.searchMatches.length;
            expandAncestorsAndSelect(state.searchMatches[state.searchIdx]);
            render();
            bridge() &&
              bridge().showToast(`DOM match ${state.searchIdx + 1}/${state.searchMatches.length}`);
          }
          break;
      }
      return true;
    }

    if (state.tab === "console") {
      switch (key) {
        case "j":
        case "ArrowDown":
          if (consoleLogs.length > 0) state.consoleCursor = Math.min(consoleLogs.length - 1, state.consoleCursor + 1);
          render();
          break;
        case "k":
        case "ArrowUp":
          if (consoleLogs.length > 0) state.consoleCursor = Math.max(0, state.consoleCursor - 1);
          render();
          break;
        case "G":
          state.consoleCursor = Math.max(0, consoleLogs.length - 1);
          render();
          break;
        case "i":
        case ":":
          openPrompt("repl", ">", "Evaluate JS ($0 = selected element)...");
          break;
        case "c":
          consoleLogs.length = 0;
          state.consoleCursor = 0;
          render();
          break;
        case "y":
          if (consoleLogs[state.consoleCursor]) {
            copyWithToast(consoleLogs[state.consoleCursor].text, "console log");
          }
          break;
        case "l":
        case "Enter":
        case "ArrowRight":
          state.pane = "right";
          render();
          break;
      }
      return true;
    }

    if (state.tab === "network") {
      switch (key) {
        case "j":
        case "ArrowDown":
          if (networkLogs.length > 0) state.netCursor = Math.min(networkLogs.length - 1, state.netCursor + 1);
          render();
          break;
        case "k":
        case "ArrowUp":
          if (networkLogs.length > 0) state.netCursor = Math.max(0, state.netCursor - 1);
          render();
          break;
        case "G":
          state.netCursor = Math.max(0, networkLogs.length - 1);
          render();
          break;
        case "c":
          networkLogs.length = 0;
          state.netCursor = 0;
          render();
          break;
        case "y":
          if (networkLogs[state.netCursor]) {
            copyWithToast(networkLogs[state.netCursor].url, "request URL");
          }
          break;
        case "l":
        case "Enter":
        case "ArrowRight":
          state.pane = "right";
          render();
          break;
      }
      return true;
    }

    if (state.tab === "storage") {
      switch (key) {
        case "j":
        case "ArrowDown":
          if (state.storageRows.length > 0) {
            state.storageCursor = Math.min(state.storageRows.length - 1, state.storageCursor + 1);
          }
          render();
          break;
        case "k":
        case "ArrowUp":
          if (state.storageRows.length > 0) {
            state.storageCursor = Math.max(0, state.storageCursor - 1);
          }
          render();
          break;
        case "G":
          state.storageCursor = Math.max(0, state.storageRows.length - 1);
          render();
          break;
        case "y":
          if (state.storageRows[state.storageCursor]) {
            copyWithToast(state.storageRows[state.storageCursor].value, "storage value");
          }
          break;
        case "l":
        case "Enter":
        case "ArrowRight":
          state.pane = "right";
          render();
          break;
      }
      return true;
    }

    return true;
  }

  function mountUi() {
    if (ui && ui.host && document.documentElement && document.documentElement.contains(ui.host)) {
      return;
    }
    if (!document.documentElement) return;

    const host = document.createElement("vim-browser-inspector");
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
        }
        .hl-box {
          display: none;
          position: fixed;
          background: rgba(52, 211, 153, 0.16);
          border: 2px solid #34d399;
          border-radius: 2px;
          pointer-events: none;
        }
        .hl-tag {
          display: none;
          position: fixed;
          background: #0d111a;
          color: #34d399;
          border: 1px solid #34d399;
          border-radius: 4px;
          padding: 2px 6px;
          font-size: 11px;
          font-weight: 600;
          white-space: nowrap;
          pointer-events: none;
          box-shadow: 0 4px 12px rgba(0,0,0,0.45);
        }
        .drawer {
          display: none;
          pointer-events: auto;
          position: fixed;
          left: 0;
          right: 0;
          bottom: 28px;
          height: 42vh;
          background: #0d111a;
          border-top: 2px solid #1f2b3a;
          color: #d1d5db;
          font-size: 12px;
          line-height: 1.45;
          flex-direction: column;
          box-shadow: 0 -12px 32px rgba(0, 0, 0, 0.55);
          transition: border-color 120ms ease;
        }
        .drawer.focused {
          border-top-color: #34d399;
        }
        .head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 0 10px;
          height: 30px;
          background: #101521;
          border-bottom: 1px solid #1e2738;
          flex-shrink: 0;
          user-select: none;
        }
        .tabs {
          display: flex;
          gap: 4px;
          align-items: center;
        }
        .tab-btn {
          appearance: none;
          border: none;
          background: transparent;
          color: #94a3b8;
          font: inherit;
          font-size: 11px;
          font-weight: 600;
          padding: 4px 9px;
          border-radius: 4px;
          cursor: pointer;
        }
        .tab-btn:hover { color: #e5e7eb; background: rgba(255,255,255,0.05); }
        .tab-btn.active { background: #16222c; color: #34d399; }
        .head-keys {
          font-size: 10px;
          color: #64748b;
        }
        .head-keys kbd {
          color: #38bdf8;
          font-family: inherit;
        }
        .body {
          flex: 1;
          min-height: 0;
          display: grid;
          grid-template-columns: 1.15fr 1fr;
        }
        .pane {
          overflow-y: auto;
          padding: 6px 0;
          border-top: 2px solid transparent;
        }
        .pane-active {
          border-top-color: rgba(52, 211, 153, 0.55);
          background: rgba(52, 211, 153, 0.025);
        }
        .pane-left {
          border-right: 1px solid #1e2738;
        }
        .pane-right {
          padding: 8px 12px;
        }
        .tree-row, .log-row, .net-row {
          padding: 2px 10px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          cursor: pointer;
        }
        .tree-row:hover, .log-row:hover, .net-row:hover {
          background: rgba(255,255,255,0.04);
        }
        .selected {
          background: rgba(16, 185, 129, 0.2) !important;
          color: #ffffff;
        }
        .t-arrow { display: inline-block; width: 12px; color: #64748b; }
        .t-tag { color: #38bdf8; }
        .t-id { color: #fbbf24; }
        .t-cls { color: #34d399; }
        .t-txt { color: #94a3b8; font-style: italic; }
        .detail-section { margin-bottom: 10px; }
        .detail-head {
          font-size: 10px;
          font-weight: 700;
          color: #34d399;
          letter-spacing: 0.05em;
          margin-bottom: 4px;
          display: flex;
          justify-content: space-between;
        }
        .hint-tag { color: #64748b; font-weight: 400; }
        .mono-box {
          background: #090c12;
          border: 1px solid #1e2738;
          border-radius: 4px;
          padding: 5px 8px;
          color: #e5e7eb;
          word-break: break-all;
          font-size: 11px;
        }
        .box-grid {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 4px 10px;
          font-size: 11px;
          color: #94a3b8;
        }
        .box-grid b { color: #e5e7eb; font-weight: 600; }
        .kv {
          display: flex;
          gap: 8px;
          font-size: 11px;
          padding: 1.5px 0;
          border-bottom: 1px solid rgba(255,255,255,0.03);
        }
        .kv .k { color: #38bdf8; min-width: 128px; flex-shrink: 0; }
        .kv .v { color: #d1d5db; word-break: break-all; }
        .log-row { display: flex; gap: 8px; font-size: 11px; }
        .log-time { color: #64748b; flex-shrink: 0; }
        .log-lvl { font-weight: 700; width: 42px; flex-shrink: 0; }
        .log-log .log-lvl { color: #94a3b8; }
        .log-info .log-lvl { color: #38bdf8; }
        .log-warn .log-lvl { color: #fbbf24; }
        .log-error .log-lvl { color: #f87171; }
        .log-msg { overflow: hidden; text-overflow: ellipsis; }
        .net-row { display: flex; gap: 8px; font-size: 11px; align-items: center; }
        .net-m { color: #38bdf8; font-weight: 700; width: 44px; flex-shrink: 0; }
        .net-st { font-weight: 700; width: 34px; flex-shrink: 0; }
        .st-ok { color: #34d399; }
        .st-redir { color: #38bdf8; }
        .st-warn { color: #fbbf24; }
        .st-err { color: #f87171; }
        .st-pending { color: #94a3b8; }
        .net-url { flex: 1; overflow: hidden; text-overflow: ellipsis; }
        .net-dur { color: #64748b; flex-shrink: 0; }
        .st-scope { color: #34d399; font-weight: 700; width: 56px; flex-shrink: 0; text-transform: uppercase; }
        .code-pre {
          margin: 0;
          padding: 8px;
          background: #090c12;
          border: 1px solid #1e2738;
          border-radius: 4px;
          color: #e5e7eb;
          font-size: 11px;
          white-space: pre-wrap;
          word-break: break-word;
          max-height: 28vh;
          overflow-y: auto;
        }
        .empty {
          padding: 14px 12px;
          color: #64748b;
          font-size: 11px;
        }
        .prompt {
          display: none;
          align-items: center;
          gap: 6px;
          padding: 5px 10px;
          background: #090c12;
          border-top: 1px solid #233044;
          flex-shrink: 0;
        }
        .prompt-prefix {
          color: #34d399;
          font-weight: 700;
        }
        .prompt-input {
          flex: 1;
          background: transparent;
          border: none;
          outline: none;
          color: #f9fafb;
          font: inherit;
          font-size: 12px;
        }
      </style>
      <div class="hl-box" id="hlBox"></div>
      <div class="hl-tag" id="hlTag"></div>
      <div class="drawer" id="drawer">
        <div class="head">
          <div class="tabs">
            <button class="tab-btn active" data-tab="elements">1 Elements</button>
            <button class="tab-btn" data-tab="console">2 Console</button>
            <button class="tab-btn" data-tab="network">3 Network</button>
            <button class="tab-btn" data-tab="storage">4 Storage</button>
          </div>
          <div class="head-keys">
            <kbd>Ctrl+k</kbd> page · <kbd>j/k/h/l</kbd> nav · <kbd>p</kbd> pick · <kbd>&lt;/&gt;/=</kbd> resize · <kbd>q</kbd> close
          </div>
        </div>
        <div class="body">
          <div class="pane pane-left" id="leftPane"></div>
          <div class="pane pane-right" id="rightPane"></div>
        </div>
        <div class="prompt" id="promptWrap">
          <span class="prompt-prefix" id="promptPrefix">&gt;</span>
          <input class="prompt-input" id="promptInput" type="text" spellcheck="false" autocomplete="off" />
        </div>
      </div>
    `;

    const drawer = shadow.getElementById("drawer");
    drawer.addEventListener("pointerdown", () => {
      if (state.open) focusDrawer();
    });

    const tabBtns = Array.from(shadow.querySelectorAll(".tab-btn"));
    for (const btn of tabBtns) {
      btn.addEventListener("click", () => {
        state.tab = btn.dataset.tab;
        render();
      });
    }

    const promptInput = shadow.getElementById("promptInput");
    promptInput.addEventListener("keydown", (e) => {
      e.stopImmediatePropagation();
      if (e.key === "Escape" || (e.ctrlKey && e.key === "[")) {
        e.preventDefault();
        closePrompt();
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        submitPrompt(promptInput.value);
      }
    });

    const leftPane = shadow.getElementById("leftPane");
    const rightPane = shadow.getElementById("rightPane");
    leftPane.addEventListener("pointerdown", () => {
      state.pane = "left";
      if (state.open) render();
    });
    rightPane.addEventListener("pointerdown", () => {
      state.pane = "right";
      if (state.open) render();
    });

    document.documentElement.appendChild(host);
    ui = {
      host,
      hlBox: shadow.getElementById("hlBox"),
      hlTag: shadow.getElementById("hlTag"),
      drawer: shadow.getElementById("drawer"),
      tabBtns,
      leftPane,
      rightPane,
      promptWrap: shadow.getElementById("promptWrap"),
      promptPrefix: shadow.getElementById("promptPrefix"),
      promptInput,
    };
  }

  function syncStateToHost() {
    const b = bridge();
    if (!b) return;
    b.ipcSend({
      type: "set_inspector_state",
      open: state.open,
      tab: state.tab,
      height_vh: state.heightVh,
    });
  }

  function open(targetEl = null, initialTab = null, focusNow = true) {
    mountUi();
    if (!ui) return;
    state.open = true;
    try {
      if (typeof ui.host.showPopover === "function") {
        if (ui.host.matches(":popover-open")) ui.host.hidePopover();
        ui.host.showPopover();
      }
    } catch (_) {}
    ui.drawer.style.display = "flex";
    ui.drawer.classList.toggle("focused", focusNow);
    const b0 = bridge();
    b0 && b0.promoteHud && b0.promoteHud();

    if (document.documentElement) state.expanded.add(document.documentElement);
    if (document.body) state.expanded.add(document.body);

    if (initialTab && TABS.includes(initialTab)) {
      state.tab = initialTab;
    }

    if (targetEl) {
      state.tab = "elements";
      expandAncestorsAndSelect(targetEl);
    } else if (state.rows.length === 0 && document.body) {
      expandAncestorsAndSelect(document.body);
    }

    const b = bridge();
    if (focusNow) {
      b && b.setMode("INSPECT");
    }
    syncStateToHost();
    render();
  }

  function restore(tab, heightVh) {
    if (Number.isFinite(heightVh)) {
      state.heightVh = Math.max(20, Math.min(88, heightVh));
    }
    open(null, tab || "elements", false);
  }

  function focusDrawer() {
    if (!state.open) {
      return;
    }
    if (ui) ui.drawer.classList.add("focused");
    const b = bridge();
    b && b.setMode("INSPECT");
    render();
  }

  function blurDrawer() {
    if (ui) ui.drawer.classList.remove("focused");
    closePrompt();
    resetPending();
    const b = bridge();
    if (b && b.getMode() === "INSPECT") {
      b.setMode("NORMAL");
    }
  }

  function close() {
    state.open = false;
    closePrompt();
    resetPending();
    if (ui) {
      ui.drawer.style.display = "none";
      ui.hlBox.style.display = "none";
      ui.hlTag.style.display = "none";
      try {
        if (typeof ui.host.hidePopover === "function" && ui.host.matches(":popover-open")) {
          ui.host.hidePopover();
        }
      } catch (_) {}
    }
    syncStateToHost();
    const b = bridge();
    if (b && b.getMode() === "INSPECT") {
      b.setMode("NORMAL");
    }
  }

  function toggle() {
    if (state.open) {
      const b = bridge();
      if (b && b.getMode() !== "INSPECT") {
        b.setMode("INSPECT");
        render();
      } else {
        close();
      }
    } else {
      open();
    }
  }

  function pickElement() {
    const b = bridge();
    if (!b || typeof b.startElementPicker !== "function") return;
    // Temporarily hide drawer while showing full-page element hints.
    if (ui && state.open) {
      ui.drawer.style.display = "none";
      ui.hlBox.style.display = "none";
      ui.hlTag.style.display = "none";
    }
    b.startElementPicker((el) => {
      if (el) {
        open(el);
      } else if (state.open && ui) {
        ui.drawer.style.display = "flex";
        b.setMode("INSPECT");
        render();
      }
    });
  }

  window.addEventListener("scroll", updateHighlightBox, { passive: true });
  window.addEventListener("resize", updateHighlightBox);

  function resizeBy(deltaVh) {
    if (!state.open) return;
    if (deltaVh === 0) {
      state.heightVh = 42;
    } else {
      state.heightVh = Math.max(20, Math.min(88, state.heightVh + deltaVh));
    }
    syncStateToHost();
    render();
    updateHighlightBox();
  }

  function promote() {
    if (!ui || !state.open) return;
    if (document.activeElement === ui.host) return;
    try {
      if (typeof ui.host.showPopover === "function") {
        if (ui.host.matches(":popover-open")) ui.host.hidePopover();
        ui.host.showPopover();
      }
    } catch (_) {}
  }

  window.__VIM_INSPECTOR__ = {
    open,
    openTab: (tab) => open(null, tab, true),
    restore,
    promote,
    focus: focusDrawer,
    blur: blurDrawer,
    resizeBy,
    close,
    toggle,
    pickElement,
    handleKey,
    isOpen: () => state.open,
  };
})();
