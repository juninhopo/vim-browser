(() => {
  if (window === window.top || window.__VIM_BROWSER_SUBFRAME__) return;
  window.__VIM_BROWSER_SUBFRAME__ = true;

  // Subframe bridge: forward non-editable keys from cross-origin & same-origin iframes
  // (e.g. Gmail account menu, Google Calendar sidebar, embeds, payment widgets) to the
  // top frame so iframes can never steal keyboard focus and break Vim navigation.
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

      // Always allow global pane/vault shortcuts (Ctrl+h/j/k/l/b/1/2/3) and Cmd shortcuts
      // even when an input inside an iframe is focused.
      const isGlobalCtrl =
        e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        (["h", "j", "k", "l", "b", "1", "2", "3", "["].includes(e.key.toLowerCase()) ||
          e.key === " " ||
          e.code === "Space");
      const isGlobalMeta =
        e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        ["=", "+", "-", "0", ",", "[", "]", "ArrowLeft", "ArrowRight"].includes(e.key);

      if (editable && e.key !== "Escape" && !isGlobalCtrl && !isGlobalMeta) {
        return;
      }
      if (editable && el && typeof el.blur === "function") {
        el.blur();
      }
      if (e.key !== "Escape" || editable) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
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
  // Cross-origin iframe scroll bridge: allows top-frame Vim motions (j/k/d/u/gg/G)
  // to scroll full-page cross-origin iframes like Claude Artifacts, CodePen, Sandboxes.
  window.addEventListener("message", (ev) => {
    const data = ev.data;
    if (!data || data.__vimBrowserScroll !== true) return;
    if (data.edge === "top") {
      window.scrollTo({ top: 0, behavior: "auto" });
      return;
    }
    if (data.edge === "bottom") {
      const maxY = Math.max(
        document.documentElement ? document.documentElement.scrollHeight : 0,
        document.body ? document.body.scrollHeight : 0
      );
      window.scrollTo({ top: maxY, behavior: "auto" });
      return;
    }
    window.scrollBy({ left: Number(data.dx) || 0, top: Number(data.dy) || 0, behavior: "auto" });
  });

  // Cross-origin iframe hint scanner: when top frame presses `f`, report visible clickable
  // rects (relative to this iframe's viewport) so top frame can place hint badges directly
  // on buttons inside cross-origin widgets (Gmail "Não trocar"/"Quero", account menu, etc.).
  window.addEventListener("message", (ev) => {
    const data = ev.data;
    if (!data || data.__vimBrowserHintReq !== true) return;
    const selector = [
      "a[href]",
      "button",
      "input:not([type='hidden'])",
      "select",
      "textarea",
      "[role='button']",
      "[role='link']",
      "[role='menuitem']",
      "[role='tab']",
      "[role='option']",
      "[onclick]",
      "[tabindex]:not([tabindex='-1'])",
    ].join(",");
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const rects = [];
    const seen = new Set();
    try {
      const nodes = [...document.querySelectorAll(selector)];
      for (const el of document.querySelectorAll("a:not([href])")) {
        if (window.getComputedStyle(el).cursor === "pointer") nodes.push(el);
      }
      for (const el of nodes) {
        if (el.disabled) continue;
        const st = window.getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) {
          continue;
        }
        const r = el.getBoundingClientRect();
        if (r.width < 6 || r.height < 6) continue;
        if (r.bottom < 0 || r.right < 0 || r.top > vh || r.left > vw) continue;
        const key = `${Math.round(r.left / 4)}:${Math.round(r.top / 4)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        rects.push({
          left: r.left,
          top: r.top,
          width: r.width,
          height: r.height,
        });
        if (rects.length >= 80) break;
      }
    } catch (_) {}
    try {
      window.top.postMessage(
        {
          __vimBrowserHintRes: true,
          reqId: data.reqId,
          rects,
        },
        "*"
      );
    } catch (_) {}
  });
})();
