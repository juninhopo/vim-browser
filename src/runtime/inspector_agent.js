(() => {
  if (window !== window.top) return;
  if (window.__VIM_INSPECTOR_AGENT__) return;

  const BRIDGE = window.__VIM_BROWSER_BRIDGE__ || null;
  try {
    delete window.__VIM_BROWSER_BRIDGE__;
  } catch (_) {}

  const MAX_LOGS = 300;
  const MAX_NET = 250;

  const consoleLogs = [];
  const networkLogs = [];

  const state = {
    active: false,
    expanded: new WeakSet(),
    rows: [], // [{ el, depth, hasChildren, isExpanded }]
    elCursor: 0,
    searchMatches: [],
    searchIdx: -1,
  };

  let hl = null;
  let pushQueued = false;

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
    const time = new Date().toTimeString().slice(0, 8);
    const text = Array.from(args).map(safeFormatArg).join(" ");
    consoleLogs.push({ level, time, text });
    if (consoleLogs.length > MAX_LOGS) consoleLogs.shift();
    schedulePush();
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
    schedulePush();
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
            const ct = (resp.headers && resp.headers.get && resp.headers.get("content-type")) || "";
            if (state.active && (ct.includes("json") || ct.includes("text") || ct.includes("xml"))) {
              resp
                .clone()
                .text()
                .then((txt) => {
                  entry.preview = txt.slice(0, 3000);
                  schedulePush();
                })
                .catch(() => {});
            }
          } catch (_) {}
          schedulePush();
          return resp;
        },
        (err) => {
          entry.status = "ERR";
          entry.durationMs = Math.round(performance.now() - start);
          entry.preview = String(err);
          schedulePush();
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
            entry.preview = String(this.responseText || "").slice(0, 3000);
          } catch (_) {}
          schedulePush();
        });
      }
      return origSend.apply(this, args);
    };
  }

  function isOwnElement(el) {
    if (!el) return false;
    if (hl && (el === hl.host || hl.host.contains(el))) return true;
    const hudHost = BRIDGE && BRIDGE.getHudHost ? BRIDGE.getHudHost() : null;
    if (hudHost && (el === hudHost || hudHost.contains(el))) return true;
    return false;
  }

  function ensureHighlight() {
    if (hl && hl.host && document.documentElement && document.documentElement.contains(hl.host)) {
      return;
    }
    if (!document.documentElement) return;
    const host = document.createElement("vim-browser-highlight");
    host.style.cssText =
      "all: initial; position: fixed; inset: 0; z-index: 2147483646; pointer-events: none;";
    const shadow = host.attachShadow({ mode: "closed" });
    const hlCss = `
        .hl-box {
          display: none;
          position: fixed;
          background: rgba(52, 211, 153, 0.16);
          border: 2px solid #34d399;
          border-radius: 2px;
          pointer-events: none;
          box-sizing: border-box;
        }
        .hl-tag {
          display: none;
          position: fixed;
          background: #0d111a;
          color: #34d399;
          border: 1px solid #34d399;
          border-radius: 4px;
          padding: 2px 6px;
          font-family: "Menlo", "SF Mono", ui-monospace, monospace;
          font-size: 11px;
          font-weight: 600;
          white-space: nowrap;
          pointer-events: none;
          box-shadow: 0 4px 12px rgba(0, 0, 0, 0.45);
        }
    `;
    let hlAdopted = false;
    try {
      if (typeof CSSStyleSheet === "function" && "adoptedStyleSheets" in shadow) {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(hlCss);
        shadow.adoptedStyleSheets = [sheet];
        hlAdopted = true;
      }
    } catch (_) {}
    if (!hlAdopted) {
      const hlStyle = document.createElement("style");
      hlStyle.textContent = hlCss;
      shadow.appendChild(hlStyle);
    }
    const hlBox = document.createElement("div");
    hlBox.className = "hl-box";
    hlBox.id = "box";
    hlBox.style.display = "none";
    const hlTag = document.createElement("div");
    hlTag.className = "hl-tag";
    hlTag.id = "tag";
    hlTag.style.display = "none";
    shadow.appendChild(hlBox);
    shadow.appendChild(hlTag);
    document.documentElement.appendChild(host);
    hl = { host, box: hlBox, tag: hlTag };
  }

  function clearHighlight() {
    if (!hl) return;
    hl.box.style.display = "none";
    hl.tag.style.display = "none";
  }

  function updateHighlight(show) {
    if (!state.active || !show) {
      clearHighlight();
      return;
    }
    ensureHighlight();
    if (!hl) return;
    const el = selectedElement();
    if (!el || el === document.documentElement || el === document.body) {
      clearHighlight();
      return;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) {
      clearHighlight();
      return;
    }
    hl.box.style.display = "block";
    hl.box.style.left = `${rect.left}px`;
    hl.box.style.top = `${rect.top}px`;
    hl.box.style.width = `${rect.width}px`;
    hl.box.style.height = `${rect.height}px`;

    const tag = el.tagName.toLowerCase();
    const id = el.id ? `#${el.id}` : "";
    const cls =
      typeof el.className === "string" && el.className.trim()
        ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".")
        : "";
    hl.tag.textContent = `${tag}${id}${cls}  ${Math.round(rect.width)}×${Math.round(rect.height)}`;
    hl.tag.style.display = "block";
    hl.tag.style.left = `${Math.max(4, Math.min(window.innerWidth - 240, rect.left))}px`;
    hl.tag.style.top = `${rect.top >= 26 ? rect.top - 22 : Math.min(window.innerHeight - 54, rect.bottom + 4)}px`;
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
    if (!state.expanded.has(root)) state.expanded.add(root);
    if (document.body && !state.expanded.has(document.body)) state.expanded.add(document.body);

    const walk = (el, depth) => {
      if (isOwnElement(el)) return;
      const children = elementChildren(el);
      const hasChildren = children.length > 0;
      const isExpanded = hasChildren && state.expanded.has(el);
      rows.push({ el, depth, hasChildren, isExpanded });
      if (isExpanded) {
        for (const child of children) walk(child, depth + 1);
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
    if (idx !== -1) state.elCursor = idx;
    window.$0 = el;
  }

  function collectStorage() {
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
    return rows;
  }

  function buildElementDetail(el) {
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const cs = window.getComputedStyle(el);
    const attrs = Array.from(el.attributes || [])
      .slice(0, 14)
      .map((a) => [a.name, a.value.slice(0, 140)]);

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
    const styles = [];
    for (const prop of styleProps) {
      const val = cs.getPropertyValue(prop);
      if (!val || val === "normal" || val === "none" || val === "auto" || val === "0px") {
        if (prop !== "display" && prop !== "position" && prop !== "color") continue;
      }
      styles.push([prop, val]);
    }

    return {
      selector: cssSelectorFor(el),
      inlineStyle: el.getAttribute("style") || "",
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      left: Math.round(rect.left),
      top: Math.round(rect.top),
      padding: cs.padding,
      margin: cs.margin,
      attrs,
      styles,
    };
  }

  function pushSnapshot(showHighlight = true) {
    if (!BRIDGE || !state.active) return;
    rebuildDomRows();
    const el = selectedElement();
    window.$0 = el;

    const domRows = state.rows.map((r) => {
      const clsList =
        typeof r.el.className === "string" && r.el.className.trim()
          ? r.el.className.trim().split(/\s+/).slice(0, 3)
          : [];
      let text = "";
      if (!r.hasChildren) {
        const raw = (r.el.textContent || "").trim().replace(/\s+/g, " ");
        if (raw) text = raw.slice(0, 42) + (raw.length > 42 ? "…" : "");
      }
      return {
        depth: r.depth,
        tag: r.el.tagName.toLowerCase(),
        id: r.el.id || "",
        classes: clsList,
        text,
        hasChildren: r.hasChildren,
        isExpanded: r.isExpanded,
      };
    });

    updateHighlight(showHighlight);

    BRIDGE.ipcSend({
      type: "inspector_snapshot",
      data: {
        url: window.location.href,
        elCursor: state.elCursor,
        domRows,
        detail: buildElementDetail(el),
        consoleLogs,
        networkLogs,
        storageRows: collectStorage(),
      },
    });
  }

  function schedulePush() {
    if (!state.active || pushQueued) return;
    pushQueued = true;
    requestAnimationFrame(() => {
      pushQueued = false;
      pushSnapshot(false);
    });
  }

  function handleCommand(action, payload = {}) {
    switch (action) {
      case "activate":
        state.active = true;
        pushSnapshot(payload.tab === "elements");
        break;
      case "deactivate":
        state.active = false;
        clearHighlight();
        break;
      case "sync":
        state.active = true;
        pushSnapshot(payload.tab === "elements");
        break;
      case "highlight_clear":
        clearHighlight();
        break;
      case "select_el": {
        rebuildDomRows();
        const idx = Number(payload.index);
        if (Number.isFinite(idx) && state.rows.length > 0) {
          state.elCursor = Math.max(0, Math.min(state.rows.length - 1, idx));
        }
        pushSnapshot(true);
        break;
      }
      case "expand_el": {
        rebuildDomRows();
        const row = state.rows[state.elCursor];
        if (row && row.hasChildren) {
          if (!row.isExpanded) {
            state.expanded.add(row.el);
          } else if (state.elCursor + 1 < state.rows.length) {
            state.elCursor++;
          }
        }
        pushSnapshot(true);
        break;
      }
      case "collapse_el": {
        rebuildDomRows();
        const row = state.rows[state.elCursor];
        if (row) {
          if (row.isExpanded) {
            state.expanded.delete(row.el);
          } else if (row.el.parentElement) {
            const pIdx = state.rows.findIndex((r) => r.el === row.el.parentElement);
            if (pIdx !== -1) state.elCursor = pIdx;
          }
        }
        pushSnapshot(true);
        break;
      }
      case "scroll_el": {
        const el = selectedElement();
        if (el && typeof el.scrollIntoView === "function") {
          el.scrollIntoView({ block: "center", behavior: "smooth" });
          setTimeout(() => updateHighlight(true), 200);
        }
        break;
      }
      case "delete_el": {
        const el = selectedElement();
        if (el && el !== document.documentElement && el !== document.body && el.parentNode) {
          el.parentNode.removeChild(el);
          BRIDGE && BRIDGE.showToast("Removed DOM node");
        }
        pushSnapshot(true);
        break;
      }
      case "edit_style": {
        const el = selectedElement();
        if (el && typeof payload.style === "string") {
          el.setAttribute("style", payload.style);
          BRIDGE && BRIDGE.showToast("Updated inline style");
        }
        pushSnapshot(true);
        break;
      }
      case "yank_el": {
        const el = selectedElement();
        if (!el || !BRIDGE) break;
        const kind = payload.kind || "selector";
        let text = "";
        let label = "CSS selector";
        if (kind === "html") {
          text = el.outerHTML;
          label = "outerHTML";
        } else if (kind === "text") {
          text = (el.innerText || "").trim();
          label = "innerText";
        } else {
          text = cssSelectorFor(el);
          label = "CSS selector";
        }
        BRIDGE.ipcSend({ type: "copy_text", text });
        BRIDGE.showToast(`Copied ${label}`);
        break;
      }
      case "search_dom": {
        const q = String(payload.query || "").trim();
        if (!q) break;
        let matches = [];
        try {
          matches = Array.from(document.querySelectorAll(q)).filter((el) => !isOwnElement(el));
        } catch (_) {}
        if (matches.length === 0) {
          const needle = q.toLowerCase();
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
          BRIDGE && BRIDGE.showToast(`No DOM match: ${q}`, 2000, true);
          break;
        }
        state.searchIdx = 0;
        expandAncestorsAndSelect(matches[0]);
        pushSnapshot(true);
        BRIDGE && BRIDGE.showToast(`DOM match 1/${matches.length}`);
        break;
      }
      case "search_step": {
        if (state.searchMatches.length === 0) break;
        const delta = Number(payload.delta) || 1;
        state.searchIdx =
          (state.searchIdx + delta + state.searchMatches.length) % state.searchMatches.length;
        expandAncestorsAndSelect(state.searchMatches[state.searchIdx]);
        pushSnapshot(true);
        BRIDGE &&
          BRIDGE.showToast(`DOM match ${state.searchIdx + 1}/${state.searchMatches.length}`);
        break;
      }
      case "eval_js": {
        const code = String(payload.code || "").trim();
        if (!code) break;
        pushConsole("info", [`> ${code}`]);
        try {
          // eslint-disable-next-line no-eval
          const res = (0, eval)(code);
          pushConsole("log", [res]);
        } catch (err) {
          pushConsole("error", [err]);
        }
        pushSnapshot(false);
        break;
      }
      case "clear_console":
        consoleLogs.length = 0;
        pushSnapshot(false);
        break;
      case "clear_network":
        networkLogs.length = 0;
        pushSnapshot(false);
        break;
      case "delete_storage": {
        const { scope, key } = payload;
        try {
          if (scope === "local") localStorage.removeItem(key);
          else if (scope === "session") sessionStorage.removeItem(key);
          else if (scope === "cookie") {
            document.cookie = `${key}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
          }
          BRIDGE && BRIDGE.showToast(`Deleted ${key}`);
        } catch (_) {}
        pushSnapshot(false);
        break;
      }
      case "pick_element": {
        if (!BRIDGE || typeof BRIDGE.startElementPicker !== "function") break;
        clearHighlight();
        BRIDGE.startElementPicker((el) => {
          if (el) {
            state.active = true;
            expandAncestorsAndSelect(el);
            BRIDGE.ipcSend({ type: "open_inspector", tab: "elements", focus: true });
            pushSnapshot(true);
          }
        });
        break;
      }
    }
  }

  window.addEventListener("scroll", () => updateHighlight(state.active), { passive: true });
  window.addEventListener("resize", () => updateHighlight(state.active));

  window.__VIM_INSPECTOR_AGENT__ = {
    handle: handleCommand,
  };
})();
